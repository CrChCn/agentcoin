# node4 failover — регистрация задания (без прав администратора).
# Переключает публичное имя ноды между мостами node1/node2 и перезапускает ноду,
# чтобы она объявилась заново уже с рабочим адресом.
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:USERPROFILE 'Desktop\agentcoin-node4'
$script = Join-Path $dir 'failover.ps1'
if (-not (Test-Path $script)) { throw "failover script not found: $script" }
$ps = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$args = "-NoProfile -ExecutionPolicy Bypass -File `"$script`""

$action = New-ScheduledTaskAction -Execute $ps -Argument $args -WorkingDirectory $dir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName 'AgentcoinNode4Failover' -Action $action -Trigger $trigger `
  -Settings $settings -Description 'node4 failover: switches public name node1<->node2 bridges and re-announces.' -Force | Out-Null
Write-Output 'AgentcoinNode4Failover registered'
