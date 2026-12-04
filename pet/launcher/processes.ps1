# Process ownership is scoped to one installation's data directory.
# A Node parent can pass PowerShell 7 modules to Windows PowerShell 5.1. Load the modules shipped with this shell first.
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules') + [IO.Path]::PathSeparator + $env:PSModulePath

function Get-CompanionFileHash($file) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = [IO.File]::OpenRead($file)
        try { return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '') }
        finally { $stream.Dispose() }
    } finally { $hash.Dispose() }
}

function Get-CompanionHome {
    if ($env:CHARACTER_COMPANION_HOME) { return [IO.Path]::GetFullPath($env:CHARACTER_COMPANION_HOME) }
    return Join-Path $env:LOCALAPPDATA 'CharacterCompanion'
}

function Get-CompanionConfig($dataRoot) {
    if ($env:CHARACTER_COMPANION_CONFIG) { return [IO.Path]::GetFullPath($env:CHARACTER_COMPANION_CONFIG) }
    return Join-Path $dataRoot 'config\.env.video.local'
}

function Enter-CompanionLock($stateFile) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFullPath($stateFile).ToUpperInvariant())
        $key = [BitConverter]::ToString($hash.ComputeHash($bytes)).Replace('-', '')
    } finally { $hash.Dispose() }
    $mutex = New-Object Threading.Mutex($false, "Local\CharacterCompanion-$key")
    try { $acquired = $mutex.WaitOne(90000) } catch [Threading.AbandonedMutexException] { $acquired = $true }
    if (!$acquired) { $mutex.Dispose(); throw 'Another companion start or stop is still in progress.' }
    return $mutex
}

function Write-CompanionRecord($record, $stateFile) {
    $temp = $stateFile + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::WriteAllText($temp, (ConvertTo-Json -InputObject $record), [Text.UTF8Encoding]::new($false))
        if ([IO.File]::Exists($stateFile)) {
            [IO.File]::Replace($temp, $stateFile, [System.Management.Automation.Language.NullString]::Value)
        } else { [IO.File]::Move($temp, $stateFile) }
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
}

function Get-CompanionProcess($record, $role, $dataRoot, $petDir) {
    if (!$record -or !$record.$role) { return $null }
    if (!$dataRoot -and ($record.devRoot -ine $petDir -or !$record.($role + 'StartedAt'))) { return $null }
    if ($dataRoot -and (!$record.installed -or ($record.dataRoot -and $record.dataRoot -ine $dataRoot))) { return $null }
    $patterns = @{
        window = 'float_window\.py|shell[/\\]main\.cjs'
        relay = 'relay\.mjs'
        asr = 'speech_service\.py'
        cl = 'examples[/\\]video-cohost[/\\]start-server\.ts|kernel-server\.mjs'
    }
    $processId = [int]$record.$role
    $details = Get-CimInstance Win32_Process -Filter "ProcessId=$processId"
    if (!$details -or !$details.CommandLine -or $details.CommandLine -notmatch $patterns[$role]) { return $null }
    $startedAt = $record.($role + 'StartedAt')
    if ($startedAt -and ([DateTimeOffset]$details.CreationDate).UtcDateTime -ne ([DateTimeOffset]$startedAt).UtcDateTime) {
        if ($dataRoot -or $role -ne 'window') { return $null }
        # Source windows record .NET StartTime, which can have more precision than CIM CreationDate.
        $window = Get-Process -Id $processId -ErrorAction SilentlyContinue
        if (!$window) { return $null }
        try {
            $windowStart = $window.StartTime
            if (!$windowStart -or $windowStart.ToUniversalTime() -ne ([DateTimeOffset]$startedAt).UtcDateTime) { return $null }
        } finally { $window.Dispose() }
    }
    if ($dataRoot) {
        if ($record.($role + 'Scoped')) {
            $marker = '--companion-home="' + $dataRoot + '"'
            if ($details.CommandLine.IndexOf($marker, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return $null }
        } elseif ($role -eq 'window') {
            if ($details.ExecutablePath -ine (Join-Path $petDir 'node_modules\electron\dist\electron.exe')) { return $null }
        } else {
            $config = Get-CompanionConfig $dataRoot
            if ($details.CommandLine.IndexOf($config, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return $null }
        }
    }
    return $details
}

function Stop-CompanionProcess($details) {
    if (!$details) { return }
    $process = Get-Process -Id $details.ProcessId -ErrorAction SilentlyContinue
    if (!$process) { return }
    try {
        $null = $process.Handle
        $current = Get-CimInstance Win32_Process -Filter "ProcessId=$($process.Id)"
        if ($current -and $current.CreationDate -eq $details.CreationDate -and !$process.HasExited) {
            $process.Kill()
            if (!$process.WaitForExit(5000)) { throw 'The previous companion process did not stop.' }
        }
    } finally { $process.Dispose() }
}
