# node4 failover — держит публичное имя ноды живым через два моста.
#   primary : https://node4.2-31-145-160.sslip.io   (Caddy на node1)
#   backup  : https://node4.91-99-191-236.sslip.io  (Caddy на node2)
# Раз в 30 с проверяет текущее имя. Если оно мертво (2 проверки подряд), а другое живо —
# пишет новое имя в data\public-url.txt и перезапускает ноду: при старте она читает файл
# и заново объявляется уже с рабочим адресом (announceSelf при старте).
# Когда primary снова жив — возвращается на него (3 успешные проверки подряд, без дребезга).
param(
  [string]$Primary = 'https://node4.2-31-145-160.sslip.io',
  [string]$Backup  = 'https://node4.91-99-191-236.sslip.io',
  [int]$IntervalSec = 30
)
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$log  = Join-Path $here 'data\failover.log'
$urlFile = Join-Path $here 'data\public-url.txt'
$taskName = 'AgentcoinNode4'
function Log([string]$m) { Add-Content -Path $log -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) }
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $log) | Out-Null

function Get-Current {
  if (Test-Path $urlFile) {
    $v = (Get-Content $urlFile -Raw -ErrorAction SilentlyContinue)
    if ($v) { return $v.Trim() }
  }
  return $Primary
}
function Test-Url([string]$u) {
  try {
    $r = Invoke-RestMethod -Uri ($u + '/health') -TimeoutSec 8 -ErrorAction Stop
    return ($r.ok -eq $true -and $r.service -eq 'agt-node')
  } catch { return $false }
}
function Set-Current([string]$u) {
  [IO.File]::WriteAllText($urlFile, $u + "`n", (New-Object System.Text.UTF8Encoding($false)))
}
function Restart-Node {
  # ВАЖНО: сначала гасим задачу — node4-start.cmd крутит node в цикле и иначе поднимет
  # процесс заново со СТАРЫМ окружением (старое имя), и переключение не применится.
  & schtasks.exe /end /tn $taskName 2>$null | Out-Null
  Start-Sleep -Seconds 3
  $pid9336 = $null
  try { $pid9336 = (Get-NetTCPConnection -LocalPort 9336 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess } catch {}
  if ($pid9336) {
    Log ("  restart: stopping node pid=" + $pid9336)
    Stop-Process -Id $pid9336 -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 3
  }
  # добить хвост, если cmd успел поднять node между /end и kill
  try {
     $again = (Get-NetTCPConnection -LocalPort 9336 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess
     if ($again) { Log ("  restart: stopping late pid=" + $again); Stop-Process -Id $again -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2 }
  } catch {}
  & schtasks.exe /run /tn $taskName 2>$null | Out-Null
  Log '  restart: task started'
}

Log ("=== failover supervisor start | primary=$Primary | backup=$Backup | every ${IntervalSec}s ===")
$current = Get-Current
Log ("current name: " + $current)
$primaryHealthyStreak = 0
$failStreak = 0
$bothDownLogged = $false
$wasDown = $false

while ($true) {
  $curOk = Test-Url $current
  $other = if ($current -eq $Primary) { $Backup } else { $Primary }
  $otherOk = Test-Url $other

  if ($curOk) {
    $failStreak = 0
    if ($wasDown) {
      # Интернет вернулся после полной потери: нода могла остаться без свежего объявления
      # (announceSelf делается один раз за запуск) — перезапускаем, чтобы объявилась снова.
      Log 'connection restored after full outage -> restarting node to re-announce'
      $wasDown = $false
      Restart-Node
      Start-Sleep -Seconds 25
    }
    if ($bothDownLogged) { $bothDownLogged = $false }
    # failback: вернуться на primary, если сидим на резерве и primary стабильно жив
    if ($current -eq $Backup -and $otherOk) {
      $primaryHealthyStreak++
      Log ("primary healthy streak " + $primaryHealthyStreak + "/3")
      if ($primaryHealthyStreak -ge 3) {
        Log 'FAILBACK -> switching name to primary'
        Set-Current $Primary
        $current = $Primary
        $primaryHealthyStreak = 0
        Restart-Node
        Start-Sleep -Seconds 25
      }
    } else {
      $primaryHealthyStreak = 0
    }
  } else {
    $failStreak++
    $shown = [Math]::Min($failStreak, 2)
    Log ("current name UNHEALTHY (" + $shown + "/2): " + $current)
    if ($failStreak -ge 2) {
      if ($otherOk) {
        # Второе имя живо — переключаемся на него. Эта проверка идёт ПЕРВОЙ и не зависит от
        # $wasDown: после полной потери связи бывает, что вернулся только резерв, а primary
        # так и лежит. Гейт по $wasDown в этом случае запирал ноду на мёртвом имени навсегда.
        Log ("FAILOVER -> switching name to " + $other)
        Set-Current $other
        $current = $other
        $failStreak = 0
        $wasDown = $false
        $bothDownLogged = $false
        Restart-Node
        Start-Sleep -Seconds 25
      } else {
        # Оба имени мертвы (нет интернета или упали оба сервера): переключаться некуда,
        # оба адреса ведут в одну ноду — просто ждём. При возврате связи будет ровно один
        # перезапуск, а не цепочка FAILOVER -> restart -> FAILBACK.
        if (-not $bothDownLogged) { Log 'both bridges down (no internet or both servers dead) - waiting'; $bothDownLogged = $true }
        $wasDown = $true
      }
    }
  }
  Start-Sleep -Seconds $IntervalSec
}
