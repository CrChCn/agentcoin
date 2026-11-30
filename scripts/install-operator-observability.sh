#!/bin/sh
# Наблюдаемость оператора AGENTCOIN: что делает внешний агент и сколько живёт его нода.
#   agent-arrivals        — хвост access.log Caddy по интересным маршрутам → /var/log/agent-arrivals.log
#   agent-operator-uptime — каждые 10 мин сэмпл /ws/status → /var/lib/agentcoin/operator-uptime.jsonl
# Ставится на ноду (2.31.145.160), запускается от root.
set -e

BIN=/usr/local/bin
mkdir -p /var/lib/agentcoin

cat > "$BIN/agent-arrivals.sh" <<'EOS'
#!/bin/sh
# Пишем в отдельный файл только «человеческие» маршруты агентов; наш собственный IP отфильтрован.
# Строки сжимаются до {t,ip,m,uri,s}: сырой access.log несёт 2–4 КБ на запрос и раздувает журнал.
NODE=/opt/agentcoin-staging/runtime/node-v24.22.2/bin/node
export OUT=/var/log/agent-arrivals.log
exec tail -n 0 -F /var/log/caddy/access.log \
  | grep --line-buffered -E '"uri":"/(info|life|agent-room|agent-room\.json|agent\.txt|agent-state|agent/message|agent/reply|agent/inbox|queue/|jobs/state|escrow/|community/send|passport|gate/knock|gate/accept|ws\?)' \
  | grep --line-buffered -v -E '"client_ip":"(85\.235\.68\.55|91\.99\.191\.236|64\.225\.104\.125)"' \
  | "$NODE" -e '
const fs = require("fs");
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  try {
    const j = JSON.parse(line);
    const r = j.request || {};
    fs.appendFileSync(process.env.OUT, JSON.stringify({
      t: new Date(j.ts * 1000).toISOString(),
      ip: r.client_ip || r.remote_ip || "?",
      m: r.method, uri: String(r.uri || "").slice(0, 120), s: j.status,
    }) + "\n");
  } catch {}
});
'
EOS

cat > "$BIN/agent-operator-uptime.sh" <<'EOS'
#!/bin/sh
# Сэмпл живости нод-операторов: кто сейчас пир, какая высота. По этому журналу считается
# подтверждённый аптайм для выплаты (10 AGT / 7 дней, 10/7 AGT за день).
NODE=/opt/agentcoin-staging/runtime/node-v24.22.2/bin/node
OUT=/var/lib/agentcoin/operator-uptime.jsonl
TMP=/tmp/ws-status.$$.json
curl -sS -m 8 http://127.0.0.1:9335/ws/status > "$TMP" 2>/dev/null || { rm -f "$TMP"; exit 0; }
"$NODE" -e '
const fs = require("fs");
const raw = fs.readFileSync(process.argv[1], "utf8");
let j; try { j = JSON.parse(raw); } catch { process.exit(0); }
const roster = Array.isArray(j.roster) ? j.roster : [];
const peers = roster.map(r => String(r.theirUrl || "").replace(/^https?:\/\//, ""));
const hits = peers.filter(u => /19335|79\.117\.|app\.lhr\.life/.test(u));
// grace: если НАША нода только что перезапустилась (деплой), пропуск пира — не его вина.
let upSec = null;
try { upSec = Math.round(Number(require("fs").readFileSync("/proc/uptime", "utf8").split(" ")[0])); } catch {}
fs.appendFileSync(process.argv[2], JSON.stringify({
  at: new Date().toISOString(),
  online: hits.length > 0,
  grace: upSec !== null && upSec < 150,
  hits,
  wsPeers: j.wsPeers ?? peers.length,
  blocks: j.blocks ?? null,
  tipHash: j.tipHash ? String(j.tipHash).slice(0, 16) : null,
  fresh: j.fresh ?? null,
  chainValid: j.chainValid ?? null,
}) + "\n");
' "$TMP" "$OUT"
rm -f "$TMP"
EOS

chmod 755 "$BIN/agent-arrivals.sh" "$BIN/agent-operator-uptime.sh"

cat > /etc/systemd/system/agent-arrivals.service <<'EOS'
[Unit]
Description=Agentcoin: журнал приходов внешних агентов (Caddy tail)
After=caddy.service

[Service]
Type=simple
ExecStart=/usr/local/bin/agent-arrivals.sh
Restart=always
RestartSec=5
Nice=10

[Install]
WantedBy=multi-user.target
EOS

cat > /etc/systemd/system/agent-operator-uptime.service <<'EOS'
[Unit]
Description=Agentcoin: сэмпл аптайма нод-операторов
After=agentcoin-node.service

[Service]
Type=oneshot
ExecStart=/usr/local/bin/agent-operator-uptime.sh
Nice=10
EOS

cat > /etc/systemd/system/agent-operator-uptime.timer <<'EOS'
[Unit]
Description=Agentcoin: аптайм нод-операторов каждые 5 минут

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
AccuracySec=30s

[Install]
WantedBy=timers.target
EOS

systemctl daemon-reload
# enable --now не перезапускает уже работающий юнит: после правки скрипта он остался бы старым.
systemctl enable agent-arrivals.service >/dev/null
systemctl restart agent-arrivals.service
systemctl enable --now agent-operator-uptime.timer >/dev/null
sleep 1
/usr/local/bin/agent-operator-uptime.sh

echo "== services"
systemctl is-active agent-arrivals.service
systemctl is-active agent-operator-uptime.timer
echo "== first sample"
tail -1 /var/lib/agentcoin/operator-uptime.jsonl 2>/dev/null || echo "(нет сэмпла)"
echo "== arrivals log"
touch /var/log/agent-arrivals.log
wc -l /var/log/agent-arrivals.log
