$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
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

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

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

    public static object Read()
    {
        // Use physical pixels for both rectangles, including on mixed-DPI desktops.
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        IntPtr window = GetForegroundWindow();
        if (window == IntPtr.Zero) return null;
        Rect bounds;
        uint processId;
        var className = new StringBuilder(256);
        var monitor = new MonitorInfo { size = Marshal.SizeOf(typeof(MonitorInfo)) };
        if (!GetWindowRect(window, out bounds) ||
            !GetMonitorInfo(MonitorFromWindow(window, 2), ref monitor) ||
            GetClassName(window, className, className.Capacity) == 0 ||
            GetWindowThreadProcessId(window, out processId) == 0) return null;
        return new { processId, className = className.ToString(), bounds, monitor = monitor.monitor };
    }
}
'@

while ($true) {
    $sample = [CompanionForeground]::Read()
    $line = ConvertTo-Json -InputObject $sample -Compress
    [Console]::WriteLine($line)
    Start-Sleep -Milliseconds 1500
}
