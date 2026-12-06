param([switch]$Observe, [uint32]$OwnPid = 0)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class CompanionForeground
{
    [StructLayout(LayoutKind.Sequential)]
    public struct Rect
    {
        public int left, top, right, bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MonitorInfo
    {
        public int size;
        public Rect monitor, work;
        public uint flags;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry
    {
        public uint size, usage, processId;
        public UIntPtr heapId;
        public uint moduleId, threads, parentId;
        public int priority;
        public uint flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string exe;
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    public static string[] ReadProcessChain(uint processId)
    {
        var names = new List<string>();
        var snapshot = CreateToolhelp32Snapshot(2, 0); // TH32CS_SNAPPROCESS
        if (snapshot == new IntPtr(-1)) return names.ToArray();
        try {
            // Keep only the foreground executable and its ancestors.
            var entry = new ProcessEntry { size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
            while (processId != 0 && names.Count < 10) {
                bool found = Process32First(snapshot, ref entry);
                while (found && entry.processId != processId) found = Process32Next(snapshot, ref entry);
                if (!found) break;
                names.Add(entry.exe);
                processId = entry.parentId;
            }
            return names.ToArray();
        } finally {
            CloseHandle(snapshot);
        }
    }

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("kernel32.dll")]
    private static extern void SetLastError(uint error);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int GetWindowText(IntPtr window, StringBuilder title, int length);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr window, out Rect rect);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr window, uint flags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder name, int length);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

    [DllImport("user32.dll")]
    private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);

    // The first real top-level window under ours in Z order, on the same monitor: what the owner sees behind her.
    private static IntPtr Behind(IntPtr own, uint ownPid)
    {
        IntPtr monitor = MonitorFromWindow(own, 2);
        IntPtr window = own;
        for (int i = 0; i < 512; i++) {
            window = GetWindow(window, 2);
            if (window == IntPtr.Zero) return IntPtr.Zero;
            uint processId;
            int cloaked;
            Rect rect;
            if (!IsWindowVisible(window) || IsIconic(window) || (GetWindowLong(window, -20) & 0x80) != 0) continue;
            if (DwmGetWindowAttribute(window, 14, out cloaked, 4) == 0 && cloaked != 0) continue;
            if (GetWindowThreadProcessId(window, out processId) == 0 || processId == ownPid) continue;
            if (!GetWindowRect(window, out rect) || rect.right <= rect.left || rect.bottom <= rect.top) continue;
            if (MonitorFromWindow(window, 2) != monitor) continue;
            return window;
        }
        return IntPtr.Zero;
    }

    public static object Read(bool observe)
    {
        return Read(observe, 0);
    }

    public static object Read(bool observe, uint ownPid)
    {
        // Use physical pixels for both rectangles, including on mixed-DPI desktops.
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        IntPtr window = GetForegroundWindow();
        if (window == IntPtr.Zero) return null;
        bool behindOwn = false;
        uint foregroundId;
        if (observe && ownPid != 0 && GetWindowThreadProcessId(window, out foregroundId) != 0 && foregroundId == ownPid) {
            IntPtr behind = Behind(window, ownPid);
            if (behind != IntPtr.Zero) {
                window = behind;
                behindOwn = true;
            }
        }
        Rect bounds;
        uint processId;
        var className = new StringBuilder(256);
        var monitor = new MonitorInfo { size = Marshal.SizeOf(typeof(MonitorInfo)) };
        if (!GetWindowRect(window, out bounds) ||
            !GetMonitorInfo(MonitorFromWindow(window, 2), ref monitor) ||
            GetClassName(window, className, className.Capacity) == 0 ||
            GetWindowThreadProcessId(window, out processId) == 0) return null;
        if (!observe) return new { processId, className = className.ToString(), bounds, monitor = monitor.monitor };
        var title = new StringBuilder(32768);
        SetLastError(0);
        if (GetWindowText(window, title, title.Capacity) == 0 && Marshal.GetLastWin32Error() != 0) return null;
        return new { processId, windowId = window.ToInt64().ToString(), title = title.ToString(),
            className = className.ToString(), bounds, monitor = monitor.monitor, behindOwn };
    }
}
'@

function Get-ProcessInfo([uint32]$foregroundId) {
    $names = [CompanionForeground]::ReadProcessChain($foregroundId)
    if ($names.Length -eq 0) {
        $process = Get-Process -Id $foregroundId -ErrorAction Stop
        return @{ processName = "$($process.ProcessName).exe"; parentNames = @() }
    }
    return @{ processName = $names[0]; parentNames = @($names | Select-Object -Skip 1) }
}

# The password-field check runs in the observe worker right before a capture, never per sample:
# UI Automation calls into the foreground app and can stutter games and editors.

$lastId = $null
while ($true) {
    $elapsed = [System.Diagnostics.Stopwatch]::StartNew()
    $sample = [CompanionForeground]::Read([bool]$Observe, $OwnPid)
    if ($Observe -and $null -ne $sample) {
        try {
            if ($sample.processId -ne $lastId) {
                $info = Get-ProcessInfo $sample.processId
                $lastId = $sample.processId
            }
            $isPassword = $null
            # Process lookups may outlast a tab or foreground change.
            $current = [CompanionForeground]::Read($true, $OwnPid)
            if ($null -ne $current -and $current.windowId -eq $sample.windowId -and
                $current.processId -eq $sample.processId -and $current.title -ceq $sample.title) {
                $sample = [ordered]@{
                    processId = $sample.processId
                    processName = $info.processName
                    parentNames = $info.parentNames
                    title = $sample.title
                    windowId = $sample.windowId
                    className = $sample.className
                    bounds = $current.bounds
                    monitor = $current.monitor
                    isPassword = $isPassword
                    behindOwn = [bool]$current.behindOwn
                }
            } else { $sample = $null }
        } catch { $sample = $null }
    }
    if ($null -eq $sample) { $lastId = $null }
    $line = ConvertTo-Json -InputObject $sample -Compress
    [Console]::WriteLine($line)
    $intervalMs = if ($Observe) { 2000 } else { 1500 }
    Start-Sleep -Milliseconds ([Math]::Max(1, $intervalMs - $elapsed.ElapsedMilliseconds))
}
