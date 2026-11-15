$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'guardian-policy.ps1')
$taskDirectory = 'E:\TeacherCuiAuth'
$configPath = 'E:\TeacherCuiAuth\cloudflared.yml'
$metricsOrigin = 'http://127.0.0.1:20244'
$cloudflaredPath = (Get-Command cloudflared.exe -ErrorAction Stop).Source
$dockerPath = (Get-Command docker.exe -ErrorAction Stop).Source
$mutex = New-Object System.Threading.Mutex($false, 'Local\TeacherCuiAuthorizationGuardian')
$ownsMutex = $false
try { $ownsMutex = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $ownsMutex = $true }
if (-not $ownsMutex) { $mutex.Dispose(); exit 0 }
$tunnelState = @{ Failures = 0; LastRestart = [datetime]::MinValue; Attempts = 0; Protocol = 'http2'; AutoTransport = $false; PinnedProtocol = 'http2' }
$healthFailures = 0
$lastContainerRestart = [datetime]::MinValue
$lastDesktopAttempt = [datetime]::MinValue
$lastPublicCheck = [datetime]::MinValue
$publicStatus = 'unknown'
$publicTunnelFailures = 0

function Write-GuardianEvent([string]$EventName) {
  # Fixed labels only: no request bodies, credentials or raw exceptions.
  $path = Join-Path $taskDirectory 'guardian.log'
  if ((Test-Path -LiteralPath $path) -and (Get-Item -LiteralPath $path).Length -gt 1MB) {
    Move-Item -LiteralPath $path -Destination ($path + '.previous') -Force
  }
  Add-Content -LiteralPath $path -Value ([datetime]::UtcNow.ToString('o') + ' ' + $EventName) -Encoding UTF8
}

function Invoke-GuardianDocker([string[]]$Arguments, [int]$TimeoutSeconds = 15) {
  # A hung Docker CLI must not indefinitely block tunnel checks.
  foreach ($argument in $Arguments) {
    if ($argument -notmatch '^[a-zA-Z0-9_.{}:/=-]+$') { throw 'Invalid guardian Docker argument' }
  }
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $dockerPath
  $info.Arguments = $Arguments -join ' '
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $info
  try {
    $null = $process.Start()
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
      try { $process.Kill() } catch { }
      return @{ Ok = $false; Output = '' }
    }
    return @{ Ok = ($process.ExitCode -eq 0); Output = $stdout.Result.Trim() }
  } finally { $process.Dispose() }
}

function Start-GuardianTunnel([string]$Protocol) {
  if ($Protocol -notin @('auto','http2','quic')) { throw 'Unsupported tunnel transport' }
  if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { throw 'Dedicated tunnel config missing' }
  $edgeBindAddress = Get-NetIPConfiguration -ErrorAction SilentlyContinue |
    Where-Object { $_.NetAdapter.Status -eq 'Up' -and $_.IPv4DefaultGateway -and $_.InterfaceAlias -notmatch '(?i)Meta|vEthernet|SafeLink|TAP|本地连接' } |
    ForEach-Object { $_.IPv4Address | Where-Object { $_.IPAddress -and $_.IPAddress -notmatch '^169\.254\.' } | Select-Object -First 1 -ExpandProperty IPAddress } |
    Select-Object -First 1
  if (-not $edgeBindAddress) { throw 'No usable IPv4 edge bind address is available' }
  foreach ($log in @('tunnel-connector.out.log','tunnel-connector.err.log')) {
    $path = Join-Path $taskDirectory $log
    if ((Test-Path -LiteralPath $path) -and (Get-Item -LiteralPath $path).Length -gt 5MB) {
      Move-Item -LiteralPath $path -Destination ($path + '.previous') -Force
    }
  }
  $arguments = Get-TeacherCuiTunnelArguments -Protocol $Protocol -EdgeBindAddress $edgeBindAddress
  Start-Process -FilePath $cloudflaredPath -ArgumentList $arguments -WorkingDirectory $taskDirectory -WindowStyle Hidden -RedirectStandardOutput (Join-Path $taskDirectory 'tunnel-connector.out.log') -RedirectStandardError (Join-Path $taskDirectory 'tunnel-connector.err.log') | Out-Null
}

function Stop-GuardianTunnel($ObservedProcess) {
  # Revalidate immediately before stopping: reject PID reuse and other tunnels.
  $current = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$ObservedProcess.ProcessId)
  if ($current -and (Test-TeacherCuiTunnelProcess $current) -and $current.ExecutablePath -eq $cloudflaredPath) {
    Stop-Process -Id $current.ProcessId -ErrorAction Stop
    Wait-Process -Id $current.ProcessId -Timeout 5 -ErrorAction SilentlyContinue
  } elseif ($current) { throw 'Connector identity changed; stop refused' }
}

try {
  Write-GuardianEvent 'guardian_started_automatic_transport'
  while ($true) {
    try {
      $now = [datetime]::UtcNow
      # Tunnel recovery is independent of Docker/authorization availability.
      $connectors = @(Get-CimInstance Win32_Process -Filter "name='cloudflared.exe'" | Where-Object { Test-TeacherCuiTunnelProcess $_ })
      $tunnelReady = $false
      if ($connectors.Count -gt 0) {
        try {
          $ready = Invoke-WebRequest -Uri ($metricsOrigin + '/ready') -UseBasicParsing -TimeoutSec 3
          $metrics = Invoke-WebRequest -Uri ($metricsOrigin + '/metrics') -UseBasicParsing -TimeoutSec 3
          $tunnelReady = $ready.StatusCode -eq 200 -and (Test-TeacherCuiTunnelMetrics $metrics.Content)
        } catch { $tunnelReady = $false }
      }
      if (($now - $lastPublicCheck).TotalSeconds -ge 60) {
        $lastPublicCheck = $now
        $nextPublicStatus = 'unavailable'
        $confirmedTunnelFailure = $false
        try {
          if ((Invoke-RestMethod -Uri 'https://zhushou.aiemail.xin/health' -TimeoutSec 8).status -eq 'ok') { $nextPublicStatus = 'ok' }
        } catch {
          $confirmedTunnelFailure = Test-TeacherCuiPublicTunnelError $_
        }
        if ($confirmedTunnelFailure) { $publicTunnelFailures = [Math]::Min(2, $publicTunnelFailures + 1) } else { $publicTunnelFailures = 0 }
        if ($nextPublicStatus -ne $publicStatus) { Write-GuardianEvent ('public_health_' + $nextPublicStatus) }
        $publicStatus = $nextPublicStatus
      }
      # Two confirmed 1033 responses can recover a stale connector, but a
      # generic public timeout must never restart a healthy local service.
      $effectiveReady = $tunnelReady -and $publicTunnelFailures -lt 2
      $action = Invoke-TeacherCuiTunnelRecovery -Processes $connectors -Ready $effectiveReady -State $tunnelState -Now $now -StopProcess { param($p) Stop-GuardianTunnel $p } -StartProcess { param($protocol) Start-GuardianTunnel $protocol }
      if ($action -in @('start','restart')) { Write-GuardianEvent ('tunnel_' + $action + '_' + $tunnelState.Protocol) }

      $engine = Invoke-GuardianDocker @('info','--format','{{.ServerVersion}}')
      $serviceReady = $false
      if (-not $engine.Ok) {
        $desktop = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
        if (($now - $lastDesktopAttempt).TotalSeconds -ge 120 -and -not (Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $desktop)) {
          $lastDesktopAttempt = $now
          Start-Process -FilePath $desktop -WindowStyle Hidden | Out-Null
          Write-GuardianEvent 'docker_desktop_start_requested'
        }
      } else {
        $running = Invoke-GuardianDocker @('inspect','--format','{{.State.Running}}','teacher-cui-authorization')
        if ($running.Ok -and $running.Output -ne 'true') { $null = Invoke-GuardianDocker @('start','teacher-cui-authorization') }
        try {
          $health = Invoke-RestMethod -Uri 'http://127.0.0.1:18460/health' -TimeoutSec 3
          $serviceReady = $health.status -eq 'ok'
        } catch { $serviceReady = $false }
        if ($serviceReady) { $healthFailures = 0 } else { $healthFailures++ }
        if ($healthFailures -ge 3 -and ($now - $lastContainerRestart).TotalSeconds -ge 120) {
          $lastContainerRestart = $now
          $null = Invoke-GuardianDocker @('restart','--timeout','10','teacher-cui-authorization') -TimeoutSeconds 25
          $healthFailures = 0
          Write-GuardianEvent 'authorization_restart_requested'
        }
      }
      $status = @{ checkedAtUtc = [datetime]::UtcNow.ToString('o'); protocol = $tunnelState.Protocol; tunnelReady = $tunnelReady; tunnelFailures = $tunnelState.Failures; reconnectAttempts = $tunnelState.Attempts; publicTunnelFailures = $publicTunnelFailures; recoveryAction = $action; serviceReady = $serviceReady; publicHealth = $publicStatus }
      $statusPath = Join-Path $taskDirectory 'guardian-status.json'
      [IO.File]::WriteAllText(($statusPath + '.tmp'), ($status | ConvertTo-Json -Compress))
      Move-Item -LiteralPath ($statusPath + '.tmp') -Destination $statusPath -Force
    } catch { Write-GuardianEvent 'guardian_cycle_failed' }
    Start-Sleep -Seconds 15
  }
} finally { $mutex.ReleaseMutex(); $mutex.Dispose() }
