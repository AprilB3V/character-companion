param([switch]$Launch)
$ErrorActionPreference = 'Stop'
if ($Launch) {
    $logs = Join-Path $env:CHARACTER_COMPANION_HOME 'logs'
    $guardian = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList @(
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $PSCommandPath)
    ) -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logs 'dsh-bridge.stdout.log') -RedirectStandardError (Join-Path $logs 'dsh-bridge.log')
    Write-Output $guardian.Id
    exit 0
}
# Descendants include the DSH command shim. Windows releases the whole tree if the guardian or worker dies.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class BridgeJob {
    [StructLayout(LayoutKind.Sequential)]
    struct Basic {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr Min, Max;
        public uint Processes;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Extended {
        public Basic Limits;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMem, JobMem, PeakProcess, PeakJob;
    }
    [DllImport("kernel32", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Extended data, int length);
    [DllImport("kernel32", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
    public static void OwnTree() {
        var job = CreateJobObject(IntPtr.Zero, null);
        var limits = new Extended();
        limits.Limits.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Extended)))
            || !AssignProcessToJobObject(job, GetCurrentProcess())) throw new Win32Exception();
    }
}
'@
[Console]::Error.WriteLine('Starting DSH process guardian.')
[BridgeJob]::OwnTree()
& $env:CL_BRIDGE_NODE (Join-Path $PSScriptRoot 'bridge-worker.mjs')
$workerCode = $LASTEXITCODE
[Console]::Error.WriteLine("Bridge worker exited ($workerCode).")
exit $workerCode
