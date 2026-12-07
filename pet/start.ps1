param([switch]$NoWindow, [switch]$LegacyWindow, [switch]$Installed, [switch]$Demo)

$ErrorActionPreference = 'Stop'
$overlayDir = $PSScriptRoot
. (Join-Path $overlayDir 'launcher\processes.ps1')
$workspaceDir = Split-Path $overlayDir -Parent
# Optional machine-specific overrides (gitignored); see local.example.ps1.
$localConfig = Join-Path $overlayDir 'local.ps1'
if (!$Installed -and (Test-Path -LiteralPath $localConfig)) { . $localConfig }
$clDir = if ($env:CHARACTERLIFE_DIR) { $env:CHARACTERLIFE_DIR } else { Join-Path $workspaceDir '..\CLResearch\CharacterLife' }
$envPath = Join-Path $clDir '.env.video.local'
# The video cohost (start-server, adapter, season) is the vendor/CharacterLife-VideoCohost submodule.
$cohostDir = if ($env:JINGJING_COHOST_DIR) { $env:JINGJING_COHOST_DIR } else { Join-Path $workspaceDir 'vendor\CharacterLife-VideoCohost' }
# .env.video.local names the database relative to the CL folder; pin it so starting from the cohost folder keeps the same memories.
if (!$env:CHARACTERLIFE_VIDEO_DB) { $env:CHARACTERLIFE_VIDEO_DB = Join-Path $clDir 'data\jingjing-video\characterlife.db' }
$asrPython = if ($env:JINGJING_ASR_PYTHON) { $env:JINGJING_ASR_PYTHON } else { Join-Path $workspaceDir 'Open-LLM-VTuber\.venv\Scripts\python.exe' }
$windowPython = if ($env:JINGJING_WINDOW_PYTHON) { $env:JINGJING_WINDOW_PYTHON } else { 'pythonw.exe' }
# Default window is the Electron shell (transparent panel, resize, tray); -LegacyWindow keeps the old pywebview window.
$electronExe = Join-Path $overlayDir 'node_modules\electron\dist\electron.exe'
$installData = $null
$statePath = Join-Path $overlayDir 'running-processes.json'
$logDir = $overlayDir
$useSpeech = !$Installed -and $env:JINGJING_TEXT_ONLY -ne '1'
$clPort = if ($env:CHARACTERLIFE_PORT) { [int]$env:CHARACTERLIFE_PORT } else { 8787 }
$consolePort = if ($env:CHARACTERLIFE_CONSOLE_PORT) { [int]$env:CHARACTERLIFE_CONSOLE_PORT } else { 8788 }
$relayPort = if ($env:PORT) { [int]$env:PORT } else { 8790 }
$expectedId = 'jingjing'
$expectedTemplate = 'jingjing'
$custom = $env:CL_COMPANION_PACK -or $env:CL_COMPANION_CHARACTER_ID -or $env:CL_COMPANION_TEMPLATE_ID
$entry = $env:CL_COMPANION_ENTRY
if ($entry -and (!$custom -or ($entry -ceq 'probably-stolen' -and $env:CL_COMPANION_CHARACTER_ID -cne 'jingjing') -or !$env:CL_COMPANION_SAVE_ID -or
        $entry -cnotin @('desktop', 'probably-stolen'))) { throw 'Invalid named character entry.' }
if ($custom -and !$Installed) { throw 'A desktop character pack requires -Installed.' }
if ($Installed) {
    $installData = Get-CompanionHome
    $env:CL_COMPANION_INSTALLED = '1'
    $statePath = Join-Path $installData 'running-processes.json'
    $logDir = Join-Path $installData 'logs'
    $envPath = Get-CompanionConfig $installData
    $cohostDir = Join-Path $workspaceDir 'vendor\CharacterLife-VideoCohost'
    if ($custom) {
        if (!$env:CL_COMPANION_PACK -or !$env:CL_COMPANION_TEMPLATE_ID -or
            $env:CL_COMPANION_CHARACTER_ID -cnotmatch '^[a-z0-9]+(-[a-z0-9]+)*$') {
            throw 'Invalid desktop character binding.'
        }
        $expectedId = $env:CL_COMPANION_CHARACTER_ID
        $expectedTemplate = $env:CL_COMPANION_TEMPLATE_ID
        $manifestPath = Join-Path $env:CL_COMPANION_PACK 'character.json'
        $packHash = Get-CompanionFileHash $manifestPath
        $characterData = Join-Path $installData "data\characters\$expectedId"
        if ($env:CL_COMPANION_SAVE_ID) {
            if ($env:CL_COMPANION_SAVE_ID -cnotmatch '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$') {
                throw 'Invalid desktop save ID.'
            }
            $characterData = Join-Path $characterData "instances\$env:CL_COMPANION_SAVE_ID"
        }
        $env:JINGJING_ELECTRON_DATA = Join-Path $characterData 'electron'
    } else {
        $env:CHARACTERLIFE_VIDEO_DB = Join-Path $installData 'data\characterlife.db'
        $env:JINGJING_DATA_DIR = Join-Path $installData 'data'
        $env:JINGJING_OVERLAY_DIR = $installData
        $env:JINGJING_KNOWLEDGE_PATH = (Get-ChildItem -LiteralPath (Join-Path $overlayDir 'knowledge') -Filter 'Probably-Stolen-*-v2.md' -File | Select-Object -First 1).FullName
        $env:JINGJING_ELECTRON_DATA = Join-Path $installData 'electron'
    }
    $homeMarker = '--companion-home="{0}"' -f $installData
    Remove-Item Env:HISTORY_DB -ErrorAction SilentlyContinue
    $env:JINGJING_TEXT_ONLY = '1'
    Remove-Item Env:CHARACTERLIFE_API_TOKEN -ErrorAction SilentlyContinue
    if ($LegacyWindow) { throw 'The installed companion requires the Electron window.' }
    if (!$NoWindow -and !(Test-Path -LiteralPath $electronExe)) { throw 'Run install.cmd before starting the companion.' }
} elseif ($Demo) {
    $env:JINGJING_ALLOW_MOCK = '1'
    $env:JINGJING_THINKING = '0'
}
if (!$custom -and !(Test-Path -LiteralPath (Join-Path $cohostDir 'examples/video-cohost/start-server.ts'))) { throw "Missing video cohost repository: $cohostDir" }
$env:PYTHONUTF8 = '1'
$env:NO_PROXY = 'localhost,127.0.0.1'
$env:no_proxy = $env:NO_PROXY
$env:PORT = "$relayPort"
$env:CHARACTERLIFE_PORT = "$clPort"
$env:CHARACTERLIFE_CONSOLE_PORT = "$consolePort"
$env:CHARACTERLIFE_CONSOLE_URL = "http://127.0.0.1:$consolePort"
$env:CL_URL = "http://127.0.0.1:$clPort"
# Natural voice was retired on 2026-12-06 (docs/voice-ab-2026-12-05.md); the desktop uses the QQ voice.
Remove-Item Env:CHARACTERLIFE_VOICE, Env:CHARACTERLIFE_VOICE_SAMPLES -ErrorAction SilentlyContinue
$relayUrl = "http://127.0.0.1:$relayPort"
$env:JINGJING_RELAY_ORIGIN = $relayUrl
$env:ASR_URL = 'http://127.0.0.1:8791'
# User-level DEEPSEEK_* variables would override .env.video.local (node --env-file never overrides),
# so drop them from this process; CL and the relay then read the video configuration file only.
Remove-Item Env:DEEPSEEK_API_KEY, Env:DEEPSEEK_BASE_URL, Env:DEEPSEEK_MODEL -ErrorAction SilentlyContinue

function Get-ListenerProcess($port) {
    # Most ports are free on a fresh start. netstat also works without access to the CIM provider.
    $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    if ($listeners.Port -notcontains [int]$port) { return }
    $rows = & "$env:SystemRoot\System32\netstat.exe" -ano
    if ($LASTEXITCODE -ne 0) { throw "Cannot inspect TCP port $port." }
    # Listening endpoints have a remote port of zero in both IPv4 and IPv6 output.
    $ownerIds = foreach ($row in $rows) {
        if ($row -match "^\s*TCP\s+\S+:${port}\s+\S+:0\s+\S+\s+(\d+)\s*$") { [int]$Matches[1] }
    }
    $ownerIds | Sort-Object -Unique
}

function Wait-Service($url, $process, $seconds = 30) {
    $deadline = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $deadline) {
        if ($process -and $process.HasExited) { throw "Service exited. Check logs in $logDir" }
        try {
            $result = Invoke-RestMethod -Uri $url -TimeoutSec 2
            return $result
        } catch { Start-Sleep -Milliseconds 400 }
    }
    throw "Service did not become ready: $url"
}

function Start-Background($executable, $arguments, $directory, $logName) {
    $child = Start-Process -FilePath $executable -ArgumentList $arguments -WorkingDirectory $directory -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir "$logName.stdout.log") -RedirectStandardError (Join-Path $logDir "$logName.stderr.log")
    try {
        $details = Get-CimInstance Win32_Process -Filter "ProcessId=$($child.Id)"
        if (!$details) { throw "Process exited before registration: $logName" }
        $state[$logName] = $child.Id
        $state[$logName + 'StartedAt'] = $details.CreationDate.ToUniversalTime().ToString('o')
        if ($Installed) { $state[$logName + 'Scoped'] = $true }
        Write-CompanionRecord $state $statePath
        return $child
    } catch {
        if (!$child.HasExited) { $child.Kill() }
        throw
    }
}

$transitionLock = Enter-CompanionLock $statePath
$previousState = if (Test-Path -LiteralPath $statePath) { Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json } else { $null }
if ($Installed -and !$custom -and $env:CL_COMPANION_FROM_MENU -ne '1') {
    $menuPath = Join-Path $installData 'launcher\state.json'
    $menu = if (Test-Path -LiteralPath $menuPath) { Get-Content -Raw -Encoding UTF8 -LiteralPath $menuPath | ConvertFrom-Json }
    if ($previousState.saveId -or $menu.last.saveId -or ($menu.last -and ($menu.last.worldId -cne 'probably-stolen' -or $menu.last.characterId -cne 'jingjing'))) {
        throw 'A named life is selected. Open CharacterCompanion.cmd, or use start to resume that selection.'
    }
}
if ($env:CL_COMPANION_SAVE_ID -and !$custom) { throw 'A named save requires an explicit character pack and template.' }
$state = [ordered]@{}
$startedProcesses = @()
trap {
    foreach ($process in $startedProcesses) {
        if (!$process.HasExited) { Stop-Process -InputObject $process -ErrorAction SilentlyContinue }
    }
    if ($transitionLock) { $transitionLock.ReleaseMutex(); $transitionLock.Dispose() }
    break
}
$roles = @('cl', 'relay', 'window')
if (!$Installed) { $roles += 'asr' }
$owned = @{}
foreach ($role in $roles) {
    $owned[$role] = Get-CompanionProcess $previousState $role $installData $overlayDir
}
$ownedIds = @($owned.Values | Where-Object { $_ } | ForEach-Object { $_.ProcessId })
$services = @(
    @{ role = 'cl'; port = $clPort; setting = 'CHARACTERLIFE_PORT' },
    @{ role = 'cl'; port = $consolePort; setting = 'CHARACTERLIFE_CONSOLE_PORT' },
    @{ role = 'relay'; port = $relayPort; setting = 'PORT' }
)
if ($useSpeech) { $services += @{ role = 'asr'; port = 8791; setting = 'JINGJING_TEXT_ONLY=1' } }
$portSettings = @{}
$changedPorts = $false
if ($previousState.relayPort) {
    $changedPorts = $previousState.relayPort -ne $relayPort -or $previousState.clPort -ne $clPort -or $previousState.consolePort -ne $consolePort
} elseif ($previousState -and !$Installed) {
    # Older source records used fixed ports; a surviving relay or window still points to them.
    $changedPorts = $clPort -ne 8787 -or $consolePort -ne 8788 -or $relayPort -ne 8790
}
foreach ($service in $services) {
    $port = $service.port
    if ($port -lt 1 -or $port -gt 65535) { throw "请将 $($service.setting) 设为 1 到 65535 之间的端口号。" }
    if ($portSettings.ContainsKey($port)) { throw "端口 $port 分配重复，请调整 $($portSettings[$port]) 或 $($service.setting)。" }
    $portSettings[$port] = $service.setting
    $listeners = @(Get-ListenerProcess $port)
    foreach ($listener in $listeners) {
        if ($ownedIds -notcontains $listener) {
            $processName = (Get-Process -Id $listener -ErrorAction SilentlyContinue).ProcessName
            throw "端口 $port 已由 $processName (PID $listener) 占用。请调整环境变量 $($service.setting) 后重试。"
        }
    }
    $details = $owned[$service.role]
    if ($details -and $listeners -notcontains $details.ProcessId) { $changedPorts = $true }
}
if (!(Test-Path -LiteralPath $envPath)) { throw 'Missing CL video configuration.' }
if ($useSpeech -and !(Test-Path -LiteralPath $asrPython)) { throw 'Missing installed speech-recognition Python environment.' }
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$nodePath = (Get-Command node -ErrorAction Stop).Source
$envFileArgument = '--env-file="{0}"' -f $envPath
$restart = $changedPorts
if ($Installed) {
    Get-ChildItem Env: | Where-Object Name -like 'CHARACTERLIFE_THINK_*' | ForEach-Object {
        Remove-Item -LiteralPath ('Env:' + $_.Name)
    }
    Remove-Item Env:JINGJING_THINKING -ErrorAction SilentlyContinue
    $env:JINGJING_ALLOW_MOCK = if ($Demo) { '1' } else { '0' }
    $modelStatusJson = & $nodePath "--env-file=$envPath" (Join-Path $overlayDir 'installed-model-status.mjs')
    if ($LASTEXITCODE -ne 0) {
        throw 'Model configuration is required. Run Configure.cmd (or CharacterCompanion.cmd setup) to open the settings page, save the API key, base URL and model name, then start again. Use CharacterCompanion.cmd -Demo only for offline fixed-response testing.'
    }
    $modelStatus = $modelStatusJson | ConvertFrom-Json
    $configHash = Get-CompanionFileHash $envPath
    $previousId = if ($previousState.characterId) { $previousState.characterId } else { 'jingjing' }
    $restart = $restart -or $previousId -cne $expectedId -or $previousState.packHash -ne $packHash -or
        $previousState.saveId -cne $env:CL_COMPANION_SAVE_ID -or $previousState.entry -cne $entry -or
        $previousState.configHash -ne $configHash -or $previousState.modelMode -ne $modelStatus.mode
    $state.installed = $true
    $state.dataRoot = $installData
    $state.characterId = $expectedId
    $state.saveId = $env:CL_COMPANION_SAVE_ID
    $state.entry = $entry
    $state.packHash = $packHash
    $state.configHash = $configHash
    $state.modelMode = $modelStatus.mode
} else {
    $state.devRoot = $overlayDir
    $state.textOnly = !$useSpeech
    $state.demo = $env:JINGJING_ALLOW_MOCK -eq '1'
    $restart = $restart -or $state.demo -ne [bool]$previousState.demo -or $state.textOnly -ne [bool]$previousState.textOnly
}
if ($previousState -and $restart) {
    foreach ($role in @('window', 'relay', 'cl', 'asr')) { Stop-CompanionProcess $owned[$role] }
    $owned = @{}
}
# The observation token lives only in the relay and the shell started with it. A new Electron window cannot pair
# with a relay that is still running from an earlier launch, so restart that relay (not the kernel) to share a fresh token.
if (!$NoWindow -and !$owned.window -and $owned.relay -and !$LegacyWindow -and (Test-Path -LiteralPath $electronExe)) {
    Stop-CompanionProcess $owned.relay
    $owned.relay = $null
}
$state.relayPort = $relayPort
$state.clPort = $clPort
$state.consolePort = $consolePort
foreach ($role in $roles) {
    if ($owned[$role]) {
        foreach ($suffix in @('', 'StartedAt')) { $state[$role + $suffix] = $previousState.($role + $suffix) }
        if ($Installed) { $state[$role + 'Scoped'] = $previousState.($role + 'Scoped') }
    }
}

if (!(Get-ListenerProcess $clPort)) {
    $kernelEntry = if ($Installed) { '"{0}"' -f (Join-Path $overlayDir 'kernel-server.mjs') } else { 'examples/video-cohost/start-server.ts' }
    $kernelArgs = @($envFileArgument, $kernelEntry)
    if ($Installed) { $kernelArgs += $homeMarker }
    $kernelDir = if ($custom) { $overlayDir } else { $cohostDir }
    $clProcess = Start-Background $nodePath $kernelArgs $kernelDir 'cl'
    $startedProcesses += $clProcess
    $null = Wait-Service "$env:CL_URL/healthz" $clProcess
}
if (!$state.cl -or (Get-ListenerProcess $clPort) -ne $state.cl) { throw "Unexpected cl listener." }

if ($useSpeech -and !(Get-ListenerProcess 8791)) {
    $asrProcess = Start-Background $asrPython @('speech_service.py') $overlayDir 'asr'
    $startedProcesses += $asrProcess
    $null = Wait-Service 'http://127.0.0.1:8791/health' $asrProcess 45
}
if ($useSpeech) { if (!$state.asr -or (Get-ListenerProcess 8791) -ne $state.asr) { throw "Unexpected asr listener." } }

# Lives created before the named-life host still run on the generic API, which cannot observe the screen.
# Tell the shell so its menu explains that instead of offering a switch that can never work.
Remove-Item Env:CL_COMPANION_LIFE_LEGACY -ErrorAction SilentlyContinue
if ($entry) {
    $kernelHealth = Invoke-RestMethod -Uri "$env:CL_URL/healthz" -TimeoutSec 15
    if ($kernelHealth.namedLife -ne $true) { $env:CL_COMPANION_LIFE_LEGACY = '1' }
}
Remove-Item Env:JINGJING_OBSERVE_TOKEN -ErrorAction SilentlyContinue
if (!(Get-ListenerProcess $relayPort)) {
    # The relay and its shell inherit one launch-scoped token. Never persist it in the process record.
    $observeBytes = New-Object byte[] 32
    $observeRng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $observeRng.GetBytes($observeBytes) } finally { $observeRng.Dispose() }
    $observeHex = [BitConverter]::ToString($observeBytes).Replace('-', '').ToLowerInvariant()
    $env:JINGJING_OBSERVE_TOKEN = $observeHex
    $relayArgs = @($envFileArgument, 'relay.mjs')
    if ($Installed) { $relayArgs += $homeMarker }
    $relayProcess = Start-Background $nodePath $relayArgs $overlayDir 'relay'
    $startedProcesses += $relayProcess
    $null = Wait-Service "$relayUrl/api/status" $relayProcess
}
if (!$state.relay -or (Get-ListenerProcess $relayPort) -ne $state.relay) { throw "Unexpected relay listener." }
$health = Invoke-RestMethod -Uri "$relayUrl/api/status" -TimeoutSec 15
if (!$health.cl.connected -or ($useSpeech -and !$health.asr.ready)) { throw 'CL or speech recognition is not ready; check local logs.' }
if ($Installed -and !$health.asr.disabled) { throw 'The running relay is not in installed text mode.' }
if ($Installed -and $health.model.mode -ne $modelStatus.mode) { throw 'The running companion model mode does not match the configuration.' }
if ($Installed -and ($health.cl.character.id -cne $expectedTemplate -or ($custom -and
        ($health.binding.characterId -cne $expectedId -or $health.binding.saveId -cne $env:CL_COMPANION_SAVE_ID -or $health.binding.entry -cne $entry)))) {
    throw 'The running kernel is not bound to the selected character.'
}
if ($custom) { $env:CL_COMPANION_NAME = $health.cl.character.name }

$existingWindow = $owned.window
if ($existingWindow) { $state.window = $existingWindow.ProcessId; $state.windowStartedAt = $existingWindow.CreationDate.ToUniversalTime().ToString('o') }
if (!$NoWindow -and !$state.window) {
    # This is the requested visible interactive overlay, not a background helper.
    $windowLogs = @{ RedirectStandardOutput = (Join-Path $logDir 'window.stdout.log'); RedirectStandardError = (Join-Path $logDir 'window.stderr.log') }
    if ($LegacyWindow -or !(Test-Path -LiteralPath $electronExe)) {
        $windowProcess = Start-Process -FilePath $windowPython -ArgumentList 'float_window.py' -WorkingDirectory $overlayDir -WindowStyle Normal -PassThru @windowLogs
    } else {
        $windowArgs = @('shell\main.cjs')
        if ($Installed) { $windowArgs += $homeMarker }
        $windowProcess = Start-Process -FilePath $electronExe -ArgumentList $windowArgs -WorkingDirectory $overlayDir -PassThru @windowLogs
    }
    $state.window = $windowProcess.Id
    $state.windowStartedAt = $windowProcess.StartTime.ToUniversalTime().ToString('o')
    $startedProcesses += $windowProcess
}
if ($Installed) {
    foreach ($name in @('cl', 'relay', 'window')) {
        if ($state.$name) {
            $details = Get-CimInstance Win32_Process -Filter "ProcessId=$($state.$name)"
            if (!$details) { throw "Companion process exited before startup completed: $name" }
            $state[$name + 'StartedAt'] = $details.CreationDate.ToUniversalTime().ToString('o')
            $state[$name + 'Scoped'] = $details.CommandLine.IndexOf($homeMarker, [StringComparison]::OrdinalIgnoreCase) -ge 0
        }
    }
}
Write-CompanionRecord $state $statePath
$transitionLock.ReleaseMutex()
$transitionLock.Dispose()
if ($custom) { Write-Host ($health.cl.character.name + ' ready.') } else { Write-Host 'Jingjing ready.' }
if ($custom) { Write-Host 'CL memory connected.' } else { Write-Host ('CL memory connected; stored memories: ' + $health.cl.memories) }
