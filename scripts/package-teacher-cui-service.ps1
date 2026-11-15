param([string]$Version = '1.2.6', [string]$Suffix = '')
$ErrorActionPreference = 'Stop'
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid version' }
if ($Suffix -and $Suffix -notmatch '^[a-z][a-z-]{0,39}$') { throw 'Invalid artifact suffix' }
$tcRepo = Split-Path $PSScriptRoot -Parent
$tcService = Join-Path $tcRepo 'services/license'
$tcArtifactName = if ($Suffix) { "${Version}_$Suffix" } else { $Version }
$tcZipPath = Join-Path $tcRepo "delivery/TeacherCui-AuthService_$tcArtifactName.zip"
if (Test-Path -LiteralPath $tcZipPath) { throw 'Existing archive will not be overwritten' }
Add-Type -AssemblyName System.IO.Compression
$tcStream = [System.IO.File]::Open($tcZipPath, [System.IO.FileMode]::CreateNew)
$tcArchive = [System.IO.Compression.ZipArchive]::new($tcStream, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    $tcNames = @('package.json','package-lock.json','tsconfig.json','tsconfig.web.json','vite.config.ts','Dockerfile','.dockerignore','compose.yaml','deploy.ps1','guardian.ps1','guardian-policy.ps1','install-guardian.ps1','README.md','THIRD_PARTY_NOTICES.md')
    $tcFiles = @($tcNames | ForEach-Object { Get-Item -LiteralPath (Join-Path $tcService $_) })
    foreach ($tcFolder in @('server','web','test')) {
        $tcFiles += Get-ChildItem -LiteralPath (Join-Path $tcService $tcFolder) -Recurse -File | Where-Object { $_.Extension -in @('.ts','.tsx','.css','.html','.js','.ps1') }
    }
    foreach ($tcFile in $tcFiles) {
        $tcName = [System.IO.Path]::GetRelativePath($tcService, $tcFile.FullName).Replace('\','/')
        $tcEntry = $tcArchive.CreateEntry($tcName, [System.IO.Compression.CompressionLevel]::Optimal)
        $tcInput = [System.IO.File]::OpenRead($tcFile.FullName)
        $tcOutput = $tcEntry.Open()
        try { $tcInput.CopyTo($tcOutput) } finally { $tcInput.Dispose(); $tcOutput.Dispose() }
    }
    foreach ($tcNotice in @(@('LICENSE','LICENSE'),@('THIRD_PARTY_NOTICES.md','MIMI_THIRD_PARTY_NOTICES.md'))) {
        $tcEntry = $tcArchive.CreateEntry($tcNotice[1])
        $tcInput = [System.IO.File]::OpenRead((Join-Path $tcRepo $tcNotice[0]))
        $tcOutput = $tcEntry.Open()
        try { $tcInput.CopyTo($tcOutput) } finally { $tcInput.Dispose(); $tcOutput.Dispose() }
    }
} finally { $tcArchive.Dispose(); $tcStream.Dispose() }
Get-FileHash -LiteralPath $tcZipPath -Algorithm SHA256
