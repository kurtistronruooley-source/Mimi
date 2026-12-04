param([string]$DisplayVersion = '1.3.3.1')
$ErrorActionPreference = 'Stop'
if ($DisplayVersion -notmatch '^\d+\.\d+\.\d+(\.\d+)?$') { throw 'Invalid version' }
$repo = Split-Path $PSScriptRoot -Parent
. (Join-Path $PSScriptRoot 'teacher-cui-build-env.ps1')
Set-Location $repo

Write-Host "==> 1. Running npm run build"
npm run build
if ($LASTEXITCODE -ne 0) {
    throw "Frontend build failed with exit code $LASTEXITCODE"
}

Write-Host "==> 2. Running tauri build for NSIS"
npx --no-install tauri build `
  --config "$repo\src-tauri\tauri.windows.conf.json" `
  --bundles nsis `
  --no-sign

if ($LASTEXITCODE -ne 0) {
    throw "Tauri build failed with exit code $LASTEXITCODE"
}

$bundleDir = Join-Path $env:CARGO_TARGET_DIR 'release\bundle\nsis'
$installer = Get-ChildItem -LiteralPath $bundleDir -Filter "*-setup.exe" -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $installer) {
    throw "NSIS installer matching *-setup.exe was not produced under $bundleDir"
}

$outputDir = Join-Path $repo 'output'
New-Item -ItemType Directory -Force -Path $outputDir | Out-Null
$fileName = "TeacherCui-Translate_${DisplayVersion}-google_x64-setup.exe"
$targetSetup = Join-Path $outputDir $fileName
$targetSha = Join-Path $outputDir "$fileName.sha256"

Copy-Item -LiteralPath $installer.FullName -Destination $targetSetup -Force
$hash = (Get-FileHash -LiteralPath $targetSetup -Algorithm SHA256).Hash.ToLower()
"$hash  $fileName" | Set-Content -LiteralPath $targetSha -Encoding utf8

Write-Host "==> Packaging complete!"
Write-Host "Installer: $targetSetup"
Write-Host "SHA256: $hash"
