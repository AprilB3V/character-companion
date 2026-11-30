# Point every local VideoCohost checkout at the single CharacterLife kernel in CL\core.
# Dev-only: the vendor/characterlife submodule stays as the release pin (build-release.mjs).
# Re-run after `npm install` in a cohost checkout, since npm recreates the junction to vendor/.
# Pass -Vendor to switch back to the pinned submodule copy.
param(
    [string]$CoreDir,
    [string[]]$CohostDirs,
    [switch]$Vendor
)
$ErrorActionPreference = 'Stop'

$companionDir = Split-Path $PSScriptRoot -Parent
$clRoot = Resolve-Path (Join-Path $companionDir '..\..')
if (!$CoreDir) { $CoreDir = Join-Path $clRoot 'core\CharacterLife' }
if (!$CohostDirs) {
    $CohostDirs = @(
        (Join-Path $companionDir 'vendor\CharacterLife-VideoCohost'),
        (Join-Path $clRoot 'apps\CharacterLife-VideoCohost')
    )
}
$CoreDir = (Resolve-Path $CoreDir).Path
if (!(Test-Path (Join-Path $CoreDir 'package.json'))) { throw "Not a CharacterLife checkout: $CoreDir" }

foreach ($cohost in $CohostDirs) {
    if (!(Test-Path $cohost)) { Write-Host "skip (missing): $cohost"; continue }
    $target = if ($Vendor) { Join-Path $cohost 'vendor\characterlife' } else { $CoreDir }
    $link = Join-Path $cohost 'node_modules\characterlife'
    New-Item -ItemType Directory -Force (Split-Path $link -Parent) | Out-Null
    if (Test-Path $link) {
        $item = Get-Item $link -Force
        if (!($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Refusing to replace a real directory: $link"
        }
        # Removes only the junction, never the target contents.
        cmd /c rmdir "$link" | Out-Null
    }
    New-Item -ItemType Junction -Path $link -Target $target | Out-Null
    Write-Host "$link -> $target"
}
