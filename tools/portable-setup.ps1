param([switch]$NonInteractive, [switch]$Shortcut)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\pet\launcher\processes.ps1')
$configPath = Get-CompanionConfig (Get-CompanionHome)
$configDir = Split-Path $configPath -Parent
$rootDir = Split-Path $PSScriptRoot -Parent
$launcher = Join-Path $rootDir 'CharacterCompanion.cmd'
try {
    New-Item -ItemType Directory -Path $configDir -Force | Out-Null
    if (!(Test-Path -LiteralPath $configPath -PathType Leaf)) {
        $randomBytes = New-Object byte[] 32
        $generator = [Security.Cryptography.RandomNumberGenerator]::Create()
        try { $generator.GetBytes($randomBytes) } finally { $generator.Dispose() }
        $randomHex = [BitConverter]::ToString($randomBytes).Replace('-', '').ToLowerInvariant()
        $tokenLine = 'CHARACTERLIFE_API_TOKEN' + '=' + $randomHex
        $content = ((@('# Open Configure.cmd for the CL Console. These legacy fallback variables are optional.', $tokenLine) + @('DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_MODEL' | ForEach-Object { $_ + '=' }) + '') -join "`n")
        $tempPath = Join-Path $configDir ([guid]::NewGuid().ToString() + '.tmp')
        try {
            [IO.File]::WriteAllText($tempPath, $content, (New-Object Text.UTF8Encoding($false)))
            try { [IO.File]::Move($tempPath, $configPath) } catch [IO.IOException] {
                if (!(Test-Path -LiteralPath $configPath -PathType Leaf)) { throw }
            }
        } finally { [IO.File]::Delete($tempPath) }
    }
    Write-Host "SETUP_OK. Configuration: $configPath"
    if ($Shortcut) {
        $desktop = if ($env:CHARACTER_COMPANION_DESKTOP) { $env:CHARACTER_COMPANION_DESKTOP } else { [Environment]::GetFolderPath('DesktopDirectory') }
        $shell = New-Object -ComObject WScript.Shell
        $shortcutPath = Join-Path $desktop 'CharacterCompanion.lnk'
        $link = $shell.CreateShortcut($shortcutPath)
        $link.TargetPath = $launcher
        $link.Arguments = ''
        $link.WindowStyle = 7
        $link.WorkingDirectory = $rootDir
        $link.Save()
    }
    if (!$NonInteractive) { Start-Process -FilePath $launcher -WindowStyle Hidden }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
