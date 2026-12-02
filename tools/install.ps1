param([switch]$NonInteractive)

$ErrorActionPreference = 'Stop'
$rootDir = Split-Path $PSScriptRoot -Parent
$petDir = Join-Path $rootDir 'pet'
$cohostDir = Join-Path $rootDir 'vendor\CharacterLife-VideoCohost'

function Invoke-Checked($executable, [string[]]$arguments) {
    & $executable @arguments
    if ($LASTEXITCODE -ne 0) { throw "$executable failed (exit $LASTEXITCODE)." }
}

try {
    $nodeVersion = & node -p 'process.versions.node'
    if ($LASTEXITCODE -ne 0 -or [version]$nodeVersion -lt [version]'22.18.0') {
        throw 'Install Node.js 22.18 or later with npm, then rerun install.cmd.'
    }
    $npm = (Get-Command npm.cmd).Source
    $git = (Get-Command git.exe).Source
    $env:GIT_TERMINAL_PROMPT = '0'
    $env:GCM_INTERACTIVE = 'never'
    # Update only the revisions pinned by the checked-out repository.
    Invoke-Checked $git @('-C', $rootDir, 'submodule', 'update', '--init', '--recursive', '--checkout')
    foreach ($directory in @($cohostDir, $petDir)) {
        Push-Location -LiteralPath $directory
        try {
            Invoke-Checked $npm @('ci', '--include=dev', '--no-audit', '--no-fund')
        } finally {
            Pop-Location
        }
    }
    $electronDir = Join-Path $petDir 'node_modules\electron'
    if (!(Test-Path -LiteralPath (Join-Path $electronDir 'dist\electron.exe'))) {
        Invoke-Checked node @((Join-Path $electronDir 'install.js'))
    }
    if (!(Test-Path -LiteralPath (Join-Path $electronDir 'dist\electron.exe'))) {
        throw 'Electron is missing after npm ci.'
    }
    & (Join-Path $PSScriptRoot 'portable-setup.ps1') -NonInteractive:$NonInteractive -Shortcut
    if (!$?) { throw 'Launcher setup failed.' }
    Write-Host "INSTALL_OK. Start: $rootDir\CharacterCompanion.cmd"
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
