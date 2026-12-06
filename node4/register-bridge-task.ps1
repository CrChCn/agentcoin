# Agentcoin node4 bridges — регистрация заданий (без прав администратора).
# Два моста, чтобы публичный вход не висел на одном узле:
#   AgentcoinNode4Bridge  -> node1 (2.31.145.160), имя node4.2-31-145-160.sslip.io
#   AgentcoinNode4Bridge2 -> node2 (91.99.191.236), резерв, node4.91-99-191-236.sslip.io
# Повторный запуск безопасен: задания перезаписываются.
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:USERPROFILE 'Desktop\agentcoin-node4'
$sup = Join-Path $dir 'bridge-supervisor.ps1'
if (-not (Test-Path $sup)) { throw "supervisor not found: $sup" }
$ps = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'

$settings = New-ScheduledTaskSettingsSet -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME

$common = "-NoProfile -ExecutionPolicy Bypass -File `"$sup`""

$primaryArgs = "$common -RemoteHost root@2.31.145.160 -RemotePort 9444"
$backupArgs  = "$common -RemoteHost root@91.99.191.236 -RemotePort 9444"

$b = New-ScheduledTaskAction -Execute $ps -Argument $primaryArgs -WorkingDirectory $dir
Register-ScheduledTask -TaskName 'AgentcoinNode4Bridge' -Action $b -Trigger $trigger `
  -Settings $settings -Description 'node4 bridge (primary, node1) -> https://node4.2-31-145-160.sslip.io' -Force | Out-Null

$a = New-ScheduledTaskAction -Execute $ps -Argument $backupArgs -WorkingDirectory $dir
Register-ScheduledTask -TaskName 'AgentcoinNode4Bridge2' -Action $a -Trigger $trigger `
  -Settings $settings -Description 'node4 bridge (backup, node2) -> https://node4.91-99-191-236.sslip.io' -Force | Out-Null

Write-Output 'AgentcoinNode4Bridge (node1) + AgentcoinNode4Bridge2 (node2) registered'
