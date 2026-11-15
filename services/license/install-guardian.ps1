param([switch]$Update, [switch]$Restart)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'guardian-policy.ps1')
$taskName = 'TeacherCuiAuthorizationGuardian'
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($Restart -and (-not $Update -or -not $existing)) { throw '-Restart requires -Update and the existing owned task.' }
if ($existing -and -not $Update) { throw 'Guardian task already exists; inspect it, then use -Update for this task only.' }
$scriptPath = Join-Path $PSScriptRoot 'guardian.ps1'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + $scriptPath + '"') -WorkingDirectory $PSScriptRoot
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
if ($existing -and ((Get-TeacherCuiPrincipalSid $existing.Principal.UserId) -ne [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value -or @($existing.Actions).Count -ne 1 -or [IO.Path]::GetFileName($existing.Actions[0].Execute) -ne 'powershell.exe' -or $existing.Actions[0].Arguments -notmatch ('(?i)(?:^|\s)-File\s+"?' + [Regex]::Escape($scriptPath) + '"?(?:\s|$)'))) {
  throw 'Existing task identity/action differs; update refused.'
}
$triggers = @(
  (New-ScheduledTaskTrigger -AtLogOn -User $identity),
  (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 5))
)
$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
if ($existing) {
  Set-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers -Settings $settings | Out-Null
} else {
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Description 'Teacher Cui authorization and isolated tunnel guardian with automatic transport and bounded reconnect. Does not modify other services.' | Out-Null
}
if ($Restart) {
  Invoke-TeacherCuiGuardianTaskRestart -StopTask { Stop-ScheduledTask -TaskName $taskName } -ReadState { [string](Get-ScheduledTask -TaskName $taskName).State } -StartTask { Start-ScheduledTask -TaskName $taskName }
} else { Start-ScheduledTask -TaskName $taskName }
