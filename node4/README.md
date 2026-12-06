# node4 — публичный вход через мосты и failover (Windows)

Домашняя нода (`node4`, `127.0.0.1:9336`) не открывает порты наружу: входящий трафик
приходит через два **reverse-SSH-туннеля** на серверы node1/node2, где Caddy терминирует TLS.
Скрипты держат туннели живыми и переключают публичное имя ноды, когда один из серверов
или весь интернет недоступен.

```
node4 :9336 --ssh -R--> node1 127.0.0.1:9444 --Caddy--> https://node4.<ip-node1>.sslip.io   (primary)
node4 :9336 --ssh -R--> node2 127.0.0.1:9444 --Caddy--> https://node4.<ip-node2>.sslip.io   (backup)
```

Имя через `sslip.io`, потому что A-записи `node4.agentcoin.work` нет; при появлении ключей
Porkbun меняется только `data\public-url.txt` и блок Caddy на серверах.

## Файлы

| файл | роль |
| --- | --- |
| `bridge-supervisor.ps1` | держит один SSH-туннель `-R <RemotePort> -> 127.0.0.1:9336`, перезапускает ssh через 15 с после выхода |
| `failover.ps1` | опрашивает оба публичных имени и переключает `data\public-url.txt`, перезапуская ноду для нового объявления |
| `register-bridge-task.ps1` | регистрирует задания `AgentcoinNode4Bridge` (node1) и `AgentcoinNode4Bridge2` (node2) |
| `register-failover-task.ps1` | регистрирует задание `AgentcoinNode4Failover` |
| `node4-start.cmd` | запускает `node node.mjs 9336` в цикле, берёт имя из `data\public-url.txt`, объявляет оба sslip-имени через `AGT_SELF_URL` |

## Установка

Нужны: клиент OpenSSH, ключ `~\.ssh\agentcoin-deploy` с доступом `root@node1` и `root@node2`,
Caddy на обоих серверах (`reverse_proxy 127.0.0.1:9444`), открытые 443/tcp.

```powershell
# положить файлы в %USERPROFILE%\Desktop\agentcoin-node4 (пути в register-*.ps1)
powershell -ExecutionPolicy Bypass -File register-bridge-task.ps1
powershell -ExecutionPolicy Bypass -File register-failover-task.ps1
schtasks /run /tn AgentcoinNode4
```

Задания стартуют при входе пользователя, права администратора не нужны.

## Поведение failover

Опрос каждые 30 с: `GET <имя>/health`, проверка `ok` и `service=agt-node`.

- текущее имя мертво **2 проверки подряд**, второе живо → `FAILOVER`: новое имя в
  `data\public-url.txt`, перезапуск ноды → при старте `announceSelf` с рабочим адресом;
- **оба имени мертвы** (нет интернета или упали оба сервера) → одна строка
  `both bridges down ... waiting`, нода **не перезапускается** — за офлайн ноду не наказывают;
  переключения на резерв в этом состоянии тоже нет: оба имени ведут в одну и ту же ноду,
  поэтому возврат связи даёт ровно один перезапуск, а не цепочку FAILOVER → restart → FAILBACK;
  «ждать» действует только пока мертво и второе имя: если связь вернулась, а текущее имя
  осталось мёртвым (упал именно его сервер), сразу `FAILOVER` на живой резерв — иначе нода
  застряла бы на мёртвом имени до возвращения primary;
- связь вернулась → **один** перезапуск и новое объявление;
- сидим на резерве, а primary жив 3 проверки подряд → `FAILBACK`.

Чтобы переключение применилось, `Restart-Node` сначала гасит задание: `node4-start.cmd`
крутит ноду в цикле и иначе поднимет процесс со старым окружением (старым именем).

## Логи и состояние

`data\bridge.log`, `data\bridge.err.log` (вывод ssh), `data\failover.log`,
`data\node4.log`, текущее имя — `data\public-url.txt`.
