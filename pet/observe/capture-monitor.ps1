param(
    [Parameter(Mandatory)][long] $WindowId,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string] $TitleHash,
    [Parameter(Mandatory)][int] $Left,
    [Parameter(Mandatory)][int] $Top,
    [Parameter(Mandatory)][int] $Right,
    [Parameter(Mandatory)][int] $Bottom,
    [Parameter(Mandatory)][int] $Width,
    [Parameter(Mandatory)][int] $Height
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

public static class ObserveMonitor
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)]
    private struct MonitorInfo { public int size; public Rect monitor, work; public uint flags; }

    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] private static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("kernel32.dll")] private static extern void SetLastError(uint error);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int GetWindowText(IntPtr hwnd, StringBuilder title, int length);

    public static bool Matches(long windowId, string titleHash, int left, int top, int right, int bottom)
    {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        IntPtr hwnd = GetForegroundWindow();
        if (hwnd == IntPtr.Zero || hwnd.ToInt64() != windowId) return false;
        var info = new MonitorInfo { size = Marshal.SizeOf(typeof(MonitorInfo)) };
        if (!GetMonitorInfo(MonitorFromWindow(hwnd, 0), ref info)) return false;
        var r = info.monitor;
        if (r.left != left || r.top != top || r.right != right || r.bottom != bottom) return false;
        var title = new StringBuilder(32768);
        SetLastError(0);
        if (GetWindowText(hwnd, title, title.Capacity) == 0 && Marshal.GetLastWin32Error() != 0) return false;
        using (var sha = SHA256.Create()) {
            byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(title.ToString()));
            return String.Equals(BitConverter.ToString(hash).Replace("-", ""), titleHash,
                StringComparison.OrdinalIgnoreCase) && GetForegroundWindow() == hwnd;
        }
    }
}
'@

try {
    Add-Type -AssemblyName WindowsBase,UIAutomationTypes,UIAutomationClient
    $references = @([System.Windows.Automation.AutomationElement].Assembly.Location,
        [System.Windows.Automation.AutomationProperty].Assembly.Location, [System.Windows.DependencyObject].Assembly.Location)
    Add-Type -ReferencedAssemblies $references -TypeDefinition @'
using System.Threading.Tasks;
using System.Windows.Automation;
public static class ObserveCaptureFocus
{
    public static bool? Read()
    {
        var query = Task.Run<bool?>(() => {
            try {
                var focused = AutomationElement.FocusedElement;
                return focused == null ? null : focused.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty, true) as bool?;
            } catch { return null; }
        });
        return query.Wait(500) ? query.Result : null;
    }
}
'@
    $canQueryFocus = $true
} catch { $canQueryFocus = $false }

function Test-CaptureTarget {
    if ($canQueryFocus -and [ObserveCaptureFocus]::Read() -eq $true) { return $false }
    return [ObserveMonitor]::Matches($WindowId, $TitleHash, $Left, $Top, $Right, $Bottom)
}

if ($Width -le 0 -or $Height -le 0 -or $Width -gt 1280 -or $Height -gt 1280) { exit 1 }
if (![ObserveMonitor]::Matches($WindowId, $TitleHash, $Left, $Top, $Right, $Bottom)) { exit 1 }
$source = [Drawing.Bitmap]::new(($Right - $Left), ($Bottom - $Top))
try {
    $graphics = [Drawing.Graphics]::FromImage($source)
    try {
        if (!(Test-CaptureTarget)) { exit 1 }
        $graphics.CopyFromScreen($Left, $Top, 0, 0, $source.Size)
        if (!(Test-CaptureTarget)) { exit 1 }
    } finally { $graphics.Dispose() }
    $scaled = [Drawing.Bitmap]::new($source, $Width, $Height)
    try {
        $stream = [IO.MemoryStream]::new()
        try {
            $scaled.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
            $stream.Position = 0
            $stream.CopyTo([Console]::OpenStandardOutput())
        } finally { $stream.Dispose() }
    } finally { $scaled.Dispose() }
} finally { $source.Dispose() }
