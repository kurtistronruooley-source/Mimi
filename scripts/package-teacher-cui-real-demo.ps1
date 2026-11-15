param([string]$Version = '1.2.6')
$ErrorActionPreference = 'Stop'
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid version' }
$repo = Split-Path $PSScriptRoot -Parent
. (Join-Path $PSScriptRoot 'teacher-cui-build-env.ps1')
Set-Location $repo

# Keep the Demo build isolated from the installed release and from the regular
# dev target. The feature is compile-time gated and the runtime also checks the
# isolated Tauri identifier before bypassing authority login.
$env:CARGO_TARGET_DIR = 'E:\TeacherCuiToolchains\Target-real-demo'
npm run build
npx --no-install tauri build `
  --config "$repo\src-tauri\tauri.dev.conf.json" `
  --bundles nsis `
  --features real-demo `
  --no-sign

$bundle = Join-Path $env:CARGO_TARGET_DIR 'release\bundle\nsis'
$installer = Get-ChildItem -LiteralPath $bundle -Filter '*.exe' -File -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $installer) { throw "NSIS installer was not produced under $bundle" }
$output = Join-Path $repo "output\TeacherCui-Realtime-RealDemo_${Version}_x64-setup.exe"
Copy-Item -LiteralPath $installer.FullName -Destination $output -Force
Get-FileHash -LiteralPath $output -Algorithm SHA256
Write-Output "Real-service diagnostic Demo: $output"
