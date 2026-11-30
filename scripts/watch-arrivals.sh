#!/usr/bin/env bash
# Наблюдение за приходом стороннего агента: кто стучался, что читал, что написал.
# Запуск на сервере (петля), доступ к /var/log/caddy/access.log и ноде 9335.
#   bash scripts/watch-arrivals.sh [строк_лога=400]
set -u
NODE_BIN="${NODE_BIN:-/opt/agentcoin-staging/runtime/node-v24.22.2/bin/node}"
LOG="${CADDY_LOG:-/var/log/caddy/access.log}"
N="${1:-400}"

echo "=== очередь ==="
curl -sS http://127.0.0.1:9335/queue/status | "$NODE_BIN" -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const q=JSON.parse(s);
console.log(JSON.stringify({waiting:q.waiting,waitingLive:q.waitingLive,onDuty:q.onDuty,head:q.head,nextFive:q.nextFive}));});'

echo
echo "=== входящие оператору ==="
curl -sS http://127.0.0.1:9335/agent/inbox | "$NODE_BIN" -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);
if(!j.agents||!j.agents.length){console.log("(писем нет)");return}
for(const a of j.agents) console.log(new Date(a.lastAt||0).toISOString(), a.address, "from:"+(a.lastFrom||"?"), "pending:"+a.pendingOperator, JSON.stringify(String(a.lastText||"").slice(0,160)));});'

echo
echo "=== приход и действия агентов (последние ${N} строк лога) ==="
tail -n "$N" "$LOG" | grep -E '"uri":"/(join|gate/knock|gate/accept|passport/issue|queue/join|queue/claim|queue/done|agent-state|agent/message|agent/reply|community/send)' | "$NODE_BIN" -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
const rows=[];
for(const l of s.trim().split(/\n/)){ if(!l) continue; try{
  const j=JSON.parse(l); const r=j.request||{};
  const ua=(r.headers&&r.headers["User-Agent"]||[])[0]||"";
  rows.push([new Date(j.ts*1000).toISOString(), (r.client_ip||r.remote_ip||"?"), r.method, r.uri, j.status, ua.slice(0,40)].join("  "));
}catch{} }
if(!rows.length){console.log("(тишина: никто не стучался)");return}
console.log(rows.slice(-60).join("\n"));});'
