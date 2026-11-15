param([switch]$Bootstrap)
$ErrorActionPreference = 'Stop'
$dataPath = 'E:\TeacherCuiAuth\data'
if (-not (Test-Path -LiteralPath $dataPath)) { New-Item -ItemType Directory -Path $dataPath | Out-Null }
$resolvedDataPath = (Resolve-Path -LiteralPath $dataPath).Path
if ($resolvedDataPath -ne $dataPath) { throw 'Unexpected data directory; deployment stopped.' }
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
& icacls.exe $resolvedDataPath '/inheritance:r' '/grant:r' "${identity}:(OI)(CI)F" 'SYSTEM:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Private data ACL could not be applied.' }
Push-Location $PSScriptRoot
try {
  docker compose build
  if ($LASTEXITCODE -ne 0) { throw 'Authorization image build failed.' }
  docker compose run --rm --no-deps authorization node dist/server/pre-migration-backup.js
  if ($LASTEXITCODE -ne 0) { throw 'Pre-migration backup failed; existing service was not replaced.' }
  docker compose up -d
  if ($LASTEXITCODE -ne 0) { throw 'Authorization container startup failed.' }
  if ($Bootstrap) {
    docker compose exec -T authorization node dist/server/operator.js bootstrap
    if ($LASTEXITCODE -ne 0) { throw 'Administrator bootstrap failed; existing data preserved.' }
  }
} finally { Pop-Location }
