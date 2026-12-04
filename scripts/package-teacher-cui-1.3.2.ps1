param([string]$Version = '1.3.2')
$ErrorActionPreference = 'Stop'
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid version' }
$repo = Split-Path $PSScriptRoot -Parent
. (Join-Path $PSScriptRoot 'teacher-cui-build-env.ps1')
Set-Location $repo

Write-Host "==> 1. Running npm run build"
npm run build

Write-Host "==> 2. Running tauri build for NSIS"
npx --no-install tauri build `
  --config "$repo\src-tauri\tauri.windows.conf.json" `
  --bundles nsis `
  --no-sign

if ($LASTEXITCODE -ne 0) {
    throw "Tauri build failed with exit code $LASTEXITCODE"
}

$bundleDir = Join-Path $env:CARGO_TARGET_DIR 'release\bundle\nsis'
$installer = Get-ChildItem -LiteralPath $bundleDir -Filter "*$Version*.exe" -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $installer) {
    throw "NSIS installer matching *$Version*.exe was not produced under $bundleDir"
}

$outputDir = Join-Path $repo 'output'
New-Item -ItemType Directory -Force -Path $outputDir | Out-Null
$targetSetup = Join-Path $outputDir "TeacherCui-Translate_${Version}_x64-setup.exe"
$targetSha = Join-Path $outputDir "TeacherCui-Translate_${Version}_x64-setup.exe.sha256"

Copy-Item -LiteralPath $installer.FullName -Destination $targetSetup -Force
$hash = (Get-FileHash -LiteralPath $targetSetup -Algorithm SHA256).Hash.ToLower()
"$hash  TeacherCui-Translate_${Version}_x64-setup.exe" | Set-Content -LiteralPath $targetSha -Encoding utf8

Write-Host "==> Packaging complete!"
Write-Host "Installer: $targetSetup"
Write-Host "SHA256: $hash"
