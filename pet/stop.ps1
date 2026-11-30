param([switch]$IncludeCl, [switch]$Installed)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'launcher\processes.ps1')
$dataRoot = if ($Installed) { Get-CompanionHome } else { $null }
$stateDir = if ($Installed) { $dataRoot } else { $PSScriptRoot }
$statePath = Join-Path $stateDir 'running-processes.json'
$transitionLock = Enter-CompanionLock $statePath
try {
    if (!(Test-Path -LiteralPath $statePath)) { return }
    $state = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
    $roles = @('window', 'relay', 'asr')
    if ($IncludeCl) { $roles += 'cl' }
    foreach ($role in $roles) {
        $owned = Get-CompanionProcess $state $role $dataRoot $PSScriptRoot
        Stop-CompanionProcess $owned
        foreach ($suffix in @('', 'StartedAt', 'Scoped')) { $state.PSObject.Properties.Remove($role + $suffix) }
    }
    Write-CompanionRecord $state $statePath
    Write-Host 'Companion stopped.'
} finally {
    $transitionLock.ReleaseMutex()
    $transitionLock.Dispose()
}
