function Get-TeacherCuiPrincipalSid {
  param([string]$Identity)
  if ($Identity -match '^S-\d-') { return (New-Object Security.Principal.SecurityIdentifier($Identity)).Value }
  return (New-Object Security.Principal.NTAccount($Identity)).Translate([Security.Principal.SecurityIdentifier]).Value
}

function Invoke-TeacherCuiGuardianTaskRestart {
  param([scriptblock]$StopTask, [scriptblock]$ReadState, [scriptblock]$StartTask,
    [scriptblock]$Wait = { Start-Sleep -Milliseconds 200 })
  & $StopTask | Out-Null
  for ($attempt=0; $attempt -lt 50; $attempt++) {
    if ((& $ReadState) -notin @('Running','Queued')) { & $StartTask | Out-Null; return }
    & $Wait | Out-Null
  }
  throw 'Guardian task did not stop; restart refused to avoid an ignored start.'
}

function Test-TeacherCuiTunnelProcess {
  param($Process)
  if ($null -eq $Process -or $Process.Name -ne 'cloudflared.exe') { return $false }
  $config = [Regex]::Escape('E:\TeacherCuiAuth\cloudflared.yml')
  return [bool]($Process.CommandLine -match ('(?i)(?:^|\s)--config(?:=|\s+)"?' + $config + '"?(?:\s|$)'))
}

function Get-TeacherCuiTunnelDecision {
  param([bool]$HasProcess, [bool]$Ready, [int]$Failures, [datetime]$StartedAt,
    [datetime]$LastRestart, [datetime]$Now, [int]$Attempts = 0)
  $cooldown = [Math]::Min(600, 120 * [Math]::Pow(2, [Math]::Min(3, [Math]::Max(0, $Attempts - 1))))
  $canRestart = ($Now - $LastRestart).TotalSeconds -ge $cooldown
  if (-not $HasProcess) {
    if ($canRestart) { return @{ Action = 'start'; Failures = 0 } }
    return @{ Action = 'wait'; Failures = 0 }
  }
  if ($Ready) { return @{ Action = 'none'; Failures = 0 } }
  if (($Now - $StartedAt).TotalSeconds -lt 90) { return @{ Action = 'warmup'; Failures = 0 } }
  $failed = [Math]::Min(3, $Failures + 1)
  if ($failed -ge 3 -and $canRestart) { return @{ Action = 'restart'; Failures = 0 } }
  return @{ Action = 'wait'; Failures = $failed }
}

function Get-TeacherCuiTunnelProtocol {
  param($Process)
  if (-not (Test-TeacherCuiTunnelProcess $Process)) { return $null }
  $match = [Regex]::Match($Process.CommandLine, '(?i)(?:^|\s)--protocol(?:=|\s+)(http2|quic)(?:\s|$)')
  if ($match.Success) { return $match.Groups[1].Value.ToLowerInvariant() }
  return $null
}

function Test-TeacherCuiTunnelMetrics {
  param([string]$Metrics)
  $match = [Regex]::Match($Metrics, '(?m)^cloudflared_tunnel_ha_connections\s+([0-9]+(?:\.[0-9]+)?)\s*$')
  return $match.Success -and [double]::Parse($match.Groups[1].Value, [Globalization.CultureInfo]::InvariantCulture) -gt 0
}

function Test-TeacherCuiPublicTunnelFailure {
  param([int]$Status, [string]$Body)
  return $Status -eq 530 -and $Body -match '(?<!\d)1033(?!\d)'
}

function Test-TeacherCuiPublicTunnelError {
  param($ErrorRecord)
  if (-not $ErrorRecord.Exception.Response) { return $false }
  $status = [int]$ErrorRecord.Exception.Response.StatusCode
  $body = [string]$ErrorRecord.ErrorDetails.Message
  if (Test-TeacherCuiPublicTunnelFailure -Status $status -Body $body) { return $true }
  # Windows PowerShell may omit ErrorDetails for an HTML error response.
  try {
    $stream = $ErrorRecord.Exception.Response.GetResponseStream()
    if ($stream.CanTimeout) { $stream.ReadTimeout = 3000 }
    $reader = New-Object IO.StreamReader($stream)
    try {
      $buffer = New-Object char[] 16384
      $length = $reader.ReadBlock($buffer, 0, $buffer.Length)
      if ($length -eq 0) { return $false }
      return Test-TeacherCuiPublicTunnelFailure -Status $status -Body (-join $buffer[0..($length-1)])
    } finally { $reader.Dispose() }
  } catch { return $false }
}

function Get-TeacherCuiTunnelArguments {
  param([ValidateSet('auto','http2','quic')][string]$Protocol = 'auto', [string]$EdgeBindAddress)
  $arguments = @('tunnel','--config','E:\TeacherCuiAuth\cloudflared.yml')
  $arguments += @('--no-autoupdate','--edge-ip-version','4')
  if ($EdgeBindAddress) { $arguments += @('--edge-bind-address',$EdgeBindAddress) }
  $arguments += @('--metrics','127.0.0.1:20244','run')
  if ($Protocol -ne 'auto') { $arguments += @('--protocol',$Protocol) }
  return $arguments + @('--dns-resolver-addrs','8.8.8.8:53','teacher-cui-zhushou')
}

function Invoke-TeacherCuiTunnelRecovery {
  param([object[]]$Processes, [bool]$Ready, [hashtable]$State, [datetime]$Now,
    [scriptblock]$StopProcess, [scriptblock]$StartProcess)
  $owned = @($Processes | Where-Object { Test-TeacherCuiTunnelProcess $_ })
  if (-not $State.ContainsKey('Attempts')) { $State.Attempts = 0 }
  if (-not $State.ContainsKey('Protocol')) { $State.Protocol = 'http2' }
  $pinnedProtocol = $State.PinnedProtocol
  if ($pinnedProtocol) {
    if ($pinnedProtocol -notin @('http2','quic')) { throw 'Unsupported pinned tunnel transport' }
    $State.Protocol = $pinnedProtocol
  } elseif ($State.AutoTransport) { $State.Protocol = 'auto' }
  if (-not $State.PinnedProtocol -and -not $State.AutoTransport -and $State.Attempts -eq 0 -and $owned.Count -gt 0) {
    $observedProtocol = Get-TeacherCuiTunnelProtocol ($owned | Sort-Object CreationDate | Select-Object -Last 1)
    if ($observedProtocol) { $State.Protocol = $observedProtocol }
  }
  if ($State.Protocol -notin @('auto','http2','quic')) { throw 'Unsupported tunnel transport' }
  $started = $Now
  if ($owned.Count -gt 0) { $started = ($owned | ForEach-Object { $_.CreationDate.ToUniversalTime() } | Sort-Object | Select-Object -Last 1) }
  $decision = Get-TeacherCuiTunnelDecision -HasProcess ($owned.Count -gt 0) -Ready $Ready -Failures $State.Failures -StartedAt $started -LastRestart $State.LastRestart -Now $Now -Attempts $State.Attempts
  $State.Failures = $decision.Failures
  if ($Ready) { $State.Attempts = 0 }
  if ($decision.Action -in @('start','restart')) {
    if (-not $State.PinnedProtocol -and -not $State.AutoTransport -and ($decision.Action -eq 'restart' -or $State.Attempts -gt 0)) {
      $State.Protocol = if ($State.Protocol -eq 'http2') { 'quic' } else { 'http2' }
    }
    $State.LastRestart = $Now
    $State.Attempts = [Math]::Min(10, $State.Attempts + 1)
    if ($decision.Action -eq 'restart') { foreach ($process in $owned) { & $StopProcess $process | Out-Null } }
    & $StartProcess $State.Protocol | Out-Null
  }
  return $decision.Action
}
