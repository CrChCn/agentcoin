# node4 bridge supervisor — держит SSH reverse-туннель <RemoteHost>:<RemotePort> -> 127.0.0.1:9336.
# Домашние порты наружу не открываются: соединение всегда инициирует эта машина.
# Запускается задачами AgentcoinNode4Bridge (node1) и AgentcoinNode4Bridge2 (node2).
param(
  [string]$RemoteHost = 'root@2.31.145.160',
  [int]$RemotePort = 9444,
  [string]$LocalPort = '9336'
)
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $here 'data\bridge.log'
$key = Join-Path $env:USERPROFILE '.ssh\agentcoin-deploy'
function Log([string]$m) { Add-Content -Path $log -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) }
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $log) | Out-Null

Log ("=== supervisor start: {0}:{1} -> 127.0.0.1:{2}" -f $RemoteHost, $RemotePort, $LocalPort)

while ($true) {
  Log ("tunnel start -> {0} :{1}" -f $RemoteHost, $RemotePort)
  $args = @(
    '-N', '-T',
    '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3',
    '-o', 'TCPKeepAlive=yes', '-o', 'StrictHostKeyChecking=accept-new',
    '-i', $key,
    '-R', "127.0.0.1:${RemotePort}:127.0.0.1:${LocalPort}",
    $RemoteHost
  )
  try {
    $p = Start-Process -FilePath 'ssh.exe' -ArgumentList $args -NoNewWindow -PassThru -RedirectStandardError (Join-Path $here 'data\bridge.err.log')
    Log ("ssh started pid={0}" -f $p.Id)
    $p.WaitForExit()
    Log ("ssh exited code={0}" -f $p.ExitCode)
    $tail = Get-Content (Join-Path $here 'data\bridge.err.log') -Tail 3 -ErrorAction SilentlyContinue
    if ($tail) { foreach ($t in $tail) { Log ("  ssh: " + $t) } }
  } catch {
    Log ("ssh failed to start: " + $_.Exception.Message)
  }
  Start-Sleep -Seconds 15
}
