# Long-lived observe worker: types are compiled once, then capture/OCR requests arrive as JSON lines on stdin.
# Images stay in memory and travel only through the pipes; nothing is written to disk.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class ObserveWorkerMonitor
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)]
    private struct MonitorInfo { public int size; public Rect monitor, work; public uint flags; }

    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] private static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    // The capture target is still the foreground window, on the same monitor (physical pixels).
    public static bool Matches(long windowId, int left, int top, int right, int bottom)
    {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        IntPtr hwnd = GetForegroundWindow();
        if (hwnd == IntPtr.Zero || hwnd.ToInt64() != windowId) return false;
        var info = new MonitorInfo { size = Marshal.SizeOf(typeof(MonitorInfo)) };
        if (!GetMonitorInfo(MonitorFromWindow(hwnd, 0), ref info)) return false;
        var r = info.monitor;
        return r.left == left && r.top == top && r.right == right && r.bottom == bottom;
    }
}
'@

$canQueryFocus = $false
try {
    Add-Type -AssemblyName WindowsBase,UIAutomationTypes,UIAutomationClient
    $references = @([System.Windows.Automation.AutomationElement].Assembly.Location,
        [System.Windows.Automation.AutomationProperty].Assembly.Location, [System.Windows.DependencyObject].Assembly.Location)
    Add-Type -ReferencedAssemblies $references -TypeDefinition @'
using System.Threading.Tasks;
using System.Windows.Automation;

public static class ObserveWorkerFocus
{
    private static Task<bool?> pending;

    private static bool? Query()
    {
        try {
            var focused = AutomationElement.FocusedElement;
            return focused == null ? null : focused.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty, true) as bool?;
        } catch { return null; }
    }

    // Asked only right before a capture. A blocked provider gets one query at a time and 500 ms at most.
    public static bool? Read()
    {
        if (pending != null && !pending.IsCompleted) return null;
        pending = Task.Run(new System.Func<bool?>(Query));
        return pending.Wait(500) ? pending.Result : null;
    }
}
'@
    $canQueryFocus = $true
} catch { $canQueryFocus = $false }

$ocr = $null
function Get-Ocr {
    if ($null -ne $script:ocr) { return $script:ocr }
    $state = @{ engine = $null }
    try {
        Add-Type -AssemblyName System.Runtime.WindowsRuntime
        $engineType = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
        $state.engineType = $engineType
        $state.decoderType = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
        $state.bitmapType = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType=WindowsRuntime]
        $state.resultType = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
        foreach ($prefix in 'zh', 'en') {
            foreach ($language in $engineType::AvailableRecognizerLanguages) {
                if (($language.LanguageTag -split '-', 2)[0] -ne $prefix) { continue }
                $state.engine = $engineType::TryCreateFromLanguage($language)
                if ($null -ne $state.engine) { break }
            }
            if ($null -ne $state.engine) { break }
        }
        $state.asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
            $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
                $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
        } | Select-Object -First 1
    } catch { $state.engine = $null }
    $script:ocr = $state
    return $state
}

function Wait-Result($state, $operation, [Type]$resultType) {
    $task = $state.asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
    return $task.GetAwaiter().GetResult()
}

function Invoke-Ocr($request) {
    $state = Get-Ocr
    if ($null -eq $state.engine) { return @{ text = $null } }
    $bytes = [Convert]::FromBase64String([string]$request.png)
    $buffer = [System.IO.MemoryStream]::new($bytes)
    $stream = $null; $bitmap = $null
    try {
        $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($buffer)
        $decoder = Wait-Result $state ($state.decoderType::CreateAsync($stream)) $state.decoderType
        if ($decoder.PixelWidth -gt $state.engineType::MaxImageDimension -or
            $decoder.PixelHeight -gt $state.engineType::MaxImageDimension) { return @{ text = $null } }
        $bitmap = Wait-Result $state ($decoder.GetSoftwareBitmapAsync(
            [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
            [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)) $state.bitmapType
        $result = Wait-Result $state ($state.engine.RecognizeAsync($bitmap)) $state.resultType
        return @{ text = $result.Text; language = $state.engine.RecognizerLanguage.LanguageTag }
    } finally {
        if ($bitmap) { $bitmap.Dispose() }
        if ($stream) { $stream.Dispose() }
        $buffer.Dispose()
    }
}

function Invoke-Capture($request) {
    $left = [int]$request.left; $top = [int]$request.top; $right = [int]$request.right; $bottom = [int]$request.bottom
    $width = [int]$request.width; $height = [int]$request.height
    $windowId = [long]$request.windowId
    if ($width -le 0 -or $height -le 0 -or $width -gt 1280 -or $height -gt 1280 -or $right -le $left -or $bottom -le $top) {
        return @{ reason = 'invalid' }
    }
    if (![ObserveWorkerMonitor]::Matches($windowId, $left, $top, $right, $bottom)) { return @{ reason = 'moved' } }
    if ($canQueryFocus -and [ObserveWorkerFocus]::Read() -eq $true) { return @{ reason = 'password' } }
    $source = [Drawing.Bitmap]::new(($right - $left), ($bottom - $top))
    try {
        $graphics = [Drawing.Graphics]::FromImage($source)
        try { $graphics.CopyFromScreen($left, $top, 0, 0, $source.Size) } finally { $graphics.Dispose() }
        # The foreground may have changed during the copy: drop the frame rather than keep another window.
        if (![ObserveWorkerMonitor]::Matches($windowId, $left, $top, $right, $bottom)) { return @{ reason = 'moved' } }
        $scaled = [Drawing.Bitmap]::new($source, $width, $height)
        try {
            $stream = [IO.MemoryStream]::new()
            try {
                $scaled.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
                return @{ png = [Convert]::ToBase64String($stream.ToArray()) }
            } finally { $stream.Dispose() }
        } finally { $scaled.Dispose() }
    } finally { $source.Dispose() }
}

[Console]::WriteLine('{"ready":true}')
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $id = $null
    try {
        $request = ConvertFrom-Json -InputObject $line
        $id = $request.id
        $result = switch ([string]$request.op) {
            'capture' { Invoke-Capture $request }
            'ocr' { Invoke-Ocr $request }
            default { @{ reason = 'unknown' } }
        }
        $result.id = $id
    } catch {
        $result = @{ id = $id; reason = 'error' }
    }
    [Console]::WriteLine((ConvertTo-Json -InputObject $result -Compress))
}
