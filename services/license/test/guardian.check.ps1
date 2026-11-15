$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\guardian-policy.ps1')
$script:checks = 0
function Assert-Guardian($Condition, [string]$Label) {
  if (-not $Condition) { throw ('Guardian regression failed: ' + $Label) }
  $script:checks++
}
$now = [datetime]::UtcNow
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
Assert-Guardian ((Get-TeacherCuiPrincipalSid $identity.Name) -eq $identity.User.Value) 'qualified task principal uses SID identity'
Assert-Guardian ((Get-TeacherCuiPrincipalSid ($identity.Name -split '\\')[-1]) -eq $identity.User.Value) 'unqualified task principal is same user'
Assert-Guardian ((Get-TeacherCuiPrincipalSid $identity.User.Value) -eq $identity.User.Value) 'SID task principal is same user'
$owned = [pscustomobject]@{ Name = 'cloudflared.exe'; ProcessId = 42; CommandLine = 'cloudflared tunnel --config E:\TeacherCuiAuth\cloudflared.yml run teacher-cui-zhushou'; CreationDate = $now.AddMinutes(-10) }
$other = [pscustomobject]@{ Name = 'cloudflared.exe'; ProcessId = 99; CommandLine = 'cloudflared tunnel --config D:\other\cloudflared.yml run other'; CreationDate = $now.AddMinutes(-10) }
Assert-Guardian (Test-TeacherCuiTunnelProcess $owned) 'recognize own exact config'
Assert-Guardian (-not (Test-TeacherCuiTunnelProcess $other)) 'ignore shared tunnel'
Assert-Guardian (-not (Test-TeacherCuiTunnelProcess ([pscustomobject]@{ Name='cloudflared.exe'; CommandLine='cloudflared --config E:\TeacherCuiAuth\cloudflared.yml.backup run other' }))) 'reject config prefix collision'
$state = @{ Failures = 0; LastRestart = [datetime]::MinValue }
Assert-Guardian (-not (Test-TeacherCuiTunnelMetrics "cloudflared_tunnel_ha_connections 0`n")) 'zero connections is not healthy'
Assert-Guardian (Test-TeacherCuiTunnelMetrics "# comment`ncloudflared_tunnel_ha_connections 2`n") 'positive connections is healthy'
Assert-Guardian (-not (Test-TeacherCuiTunnelMetrics 'unrelated_metric 4')) 'missing connections metric fails safely'
$script:stopped = @(); $script:started = 0
$stop = { param($p) $script:stopped += $p.ProcessId }
$start = { $script:started++ }
$actions = @()
for ($i=0; $i -lt 3; $i++) {
  $actions += Invoke-TeacherCuiTunnelRecovery -Processes @($owned,$other) -Ready $false -State $state -Now $now.AddSeconds(15*$i) -StopProcess $stop -StartProcess $start
}
Assert-Guardian ($actions[0] -eq 'wait' -and $actions[1] -eq 'wait' -and $actions[2] -eq 'restart') 'alive but zero-connection connector restarts after three failed probes'
Assert-Guardian ($script:stopped.Count -eq 1 -and $script:stopped[0] -eq 42 -and $script:started -eq 1) 'restart only owned connector'
$cooldown = Get-TeacherCuiTunnelDecision -HasProcess $true -Ready $false -Failures 8 -StartedAt $now.AddMinutes(-10) -LastRestart $now -Now $now.AddSeconds(119)
Assert-Guardian ($cooldown.Action -eq 'wait') 'restart cooldown prevents storms'
$warmup = Get-TeacherCuiTunnelDecision -HasProcess $true -Ready $false -Failures 8 -StartedAt $now -LastRestart ([datetime]::MinValue) -Now $now.AddSeconds(89)
Assert-Guardian ($warmup.Action -eq 'warmup' -and $warmup.Failures -eq 0) 'startup grace protects new connection'
$healthy = Get-TeacherCuiTunnelDecision -HasProcess $true -Ready $true -Failures 2 -StartedAt $now.AddMinutes(-10) -LastRestart $now -Now $now
Assert-Guardian ($healthy.Action -eq 'none' -and $healthy.Failures -eq 0) 'healthy response resets transient failures'
$missing = Get-TeacherCuiTunnelDecision -HasProcess $false -Ready $false -Failures 2 -StartedAt $now -LastRestart ([datetime]::MinValue) -Now $now
Assert-Guardian ($missing.Action -eq 'start') 'missing connector starts'
$missingCooldown = Get-TeacherCuiTunnelDecision -HasProcess $false -Ready $false -Failures 2 -StartedAt $now -LastRestart $now -Now $now.AddSeconds(20)
Assert-Guardian ($missingCooldown.Action -eq 'wait') 'failed start also has backoff'
$state.Failures = 0; $state.LastRestart = [datetime]::MinValue; $script:stopped = @(); $script:started = 0
$null = Invoke-TeacherCuiTunnelRecovery -Processes @($other) -Ready $false -State $state -Now $now -StopProcess $stop -StartProcess $start
Assert-Guardian ($script:stopped.Count -eq 0 -and $script:started -eq 1) 'another tunnel is never stopped or mistaken for this connector'

$retry = @{ Failures=0; LastRestart=[datetime]::MinValue; Attempts=0; Protocol='http2' }
$script:protocols = @()
$startProtocol = { param($protocol) $script:protocols += $protocol }
for ($i=0; $i -lt 3; $i++) { $null = Invoke-TeacherCuiTunnelRecovery -Processes @($owned) -Ready $false -State $retry -Now $now.AddSeconds(15*$i) -StopProcess $stop -StartProcess $startProtocol }
Assert-Guardian ($retry.Protocol -eq 'quic' -and $script:protocols[0] -eq 'quic') 'failed HTTP2 rotates to QUIC'
for ($i=0; $i -lt 3; $i++) { $null = Invoke-TeacherCuiTunnelRecovery -Processes @($owned) -Ready $false -State $retry -Now $now.AddSeconds(180+15*$i) -StopProcess $stop -StartProcess $startProtocol }
Assert-Guardian ($retry.Protocol -eq 'http2' -and $retry.Attempts -eq 2) 'failed QUIC rotates back with bounded retries'
$cool = Get-TeacherCuiTunnelDecision -HasProcess $true -Ready $false -Failures 3 -StartedAt $now.AddMinutes(-10) -LastRestart $now -Now $now.AddSeconds(180) -Attempts 2
Assert-Guardian ($cool.Action -eq 'wait') 'repeated failures increase cooldown'
$null = Invoke-TeacherCuiTunnelRecovery -Processes @($owned) -Ready $true -State $retry -Now $now.AddSeconds(300) -StopProcess $stop -StartProcess $startProtocol
Assert-Guardian ($retry.Attempts -eq 0 -and $retry.Protocol -eq 'http2') 'healthy tunnel clears backoff without changing working transport'
Assert-Guardian (Test-TeacherCuiPublicTunnelFailure -Status 530 -Body '<title>Cloudflare Tunnel error</title>Error 1033') 'recognizes confirmed public tunnel failure'
Assert-Guardian (-not (Test-TeacherCuiPublicTunnelFailure -Status 503 -Body 'unavailable')) 'generic public failures do not restart a healthy tunnel'
Assert-Guardian (-not (Test-TeacherCuiPublicTunnelFailure -Status 530 -Body 'unrelated')) 'non-tunnel Cloudflare errors do not trigger reconnect'
Assert-Guardian (Test-TeacherCuiPublicTunnelFailure -Status 530 -Body 'error code: 1033') 'accepts plain text Cloudflare tunnel response'
Assert-Guardian (-not (Test-TeacherCuiPublicTunnelFailure -Status 530 -Body '110330')) 'rejects unrelated numeric substring'
$response = [pscustomobject]@{ StatusCode=530 }
$response | Add-Member ScriptMethod GetResponseStream { New-Object IO.MemoryStream(,[Text.Encoding]::UTF8.GetBytes('Cloudflare error code: 1033')) }
$emptyDetails = [pscustomobject]@{ Exception=[pscustomobject]@{Response=$response}; ErrorDetails=[pscustomobject]@{Message=''} }
Assert-Guardian (Test-TeacherCuiPublicTunnelError $emptyDetails) 'Windows PowerShell empty ErrorDetails reads bounded response stream'
Assert-Guardian (-not (Test-TeacherCuiPublicTunnelError ([pscustomobject]@{Exception=[pscustomobject]@{Response=$null}}))) 'network exception without response is not a confirmed 1033'
$observedQuic = [pscustomobject]@{ Name='cloudflared.exe'; ProcessId=43; CommandLine='cloudflared tunnel --config E:\TeacherCuiAuth\cloudflared.yml --protocol quic run teacher-cui-zhushou'; CreationDate=$now.AddMinutes(-10) }
$resumed = @{ Failures=0; LastRestart=[datetime]::MinValue; Attempts=0; Protocol='http2' }
$null = Invoke-TeacherCuiTunnelRecovery -Processes @($observedQuic) -Ready $true -State $resumed -Now $now -StopProcess $stop -StartProcess $startProtocol
Assert-Guardian ($resumed.Protocol -eq 'quic' -and $resumed.Attempts -eq 0) 'guardian restart observes healthy existing transport'
$script:taskPolls=0; $script:taskStarted=$false
Invoke-TeacherCuiGuardianTaskRestart -StopTask {} -ReadState { $script:taskPolls++; if($script:taskPolls -lt 3){'Running'}else{'Ready'} } -Wait {} -StartTask { $script:taskStarted=$true }
Assert-Guardian ($script:taskStarted -and $script:taskPolls -eq 3) 'update waits until old task exits before starting IgnoreNew task'
$script:taskStarted=$false; $rejected=$false
try { Invoke-TeacherCuiGuardianTaskRestart -StopTask {} -ReadState {'Running'} -Wait {} -StartTask {$script:taskStarted=$true} } catch {$rejected=$true}
Assert-Guardian ($rejected -and -not $script:taskStarted) 'stuck task does not receive a silently ignored start'
$autoArgs = @(Get-TeacherCuiTunnelArguments -Protocol auto)
Assert-Guardian (($autoArgs -join ' ') -notmatch '--protocol|--edge-ip-version') 'daka-compatible mode leaves transport and IP selection to cloudflared'
Assert-Guardian (($autoArgs -join ' ') -match '--config E:\\TeacherCuiAuth\\cloudflared.yml' -and ($autoArgs -join ' ') -match '--metrics 127.0.0.1:20244') 'automatic mode retains dedicated identity and isolated health endpoint'
$directArgs = @(Get-TeacherCuiTunnelArguments -Protocol http2 -EdgeBindAddress '192.168.82.166')
Assert-Guardian (($directArgs -join ' ') -match '--protocol http2.*--edge-ip-version 4.*--edge-bind-address 192\.168\.82\.166') 'direct tunnel pins HTTP2 to the selected physical interface'
$pinned = @{ Failures=2; LastRestart=[datetime]::MinValue; Attempts=0; Protocol='http2'; AutoTransport=$false; PinnedProtocol='http2' }
$script:protocols=@()
$null = Invoke-TeacherCuiTunnelRecovery -Processes @($observedQuic) -Ready $false -State $pinned -Now $now -StopProcess $stop -StartProcess $startProtocol
Assert-Guardian ($pinned.Protocol -eq 'http2' -and $script:protocols[0] -eq 'http2') 'pinned HTTP2 recovery does not rotate into blocked QUIC'
$automatic = @{ Failures=2; LastRestart=[datetime]::MinValue; Attempts=0; Protocol='auto'; AutoTransport=$true }
$script:protocols=@()
$null = Invoke-TeacherCuiTunnelRecovery -Processes @($observedQuic,$other) -Ready $false -State $automatic -Now $now -StopProcess $stop -StartProcess $startProtocol
Assert-Guardian ($automatic.Protocol -eq 'auto' -and $script:protocols[0] -eq 'auto') 'automatic recovery does not inherit or force old QUIC transport'
'PASS: ' + $script:checks + ' guardian recovery checks including automatic transport.'
