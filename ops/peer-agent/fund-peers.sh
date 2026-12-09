#!/bin/sh
# fund-peers.sh — переводит по 1 AGT с кошелька сети на кошельки пиров.
# Кошелёк-источник и его ключ живут на этой же ноде, поэтому подпись идёт через /tx/sign.
set -eu
FROM=${1:?from address}
shift
NODE=/opt/agentcoin-staging/runtime/node-v24.22.2/bin/node
for pair in "$@"; do
  name=${pair%%:*}
  addr=${pair#*:}
  curl -s -m 15 -X POST http://127.0.0.1:9335/tx/sign -H 'content-type: application/json' \
    -d "{\"fromAddress\":\"$FROM\",\"to\":\"$addr\",\"amount\":1,\"memo\":\"peerfund:$name\"}" > "/tmp/sign-$name.json"
  "$NODE" -e "const fs=require('fs');const j=JSON.parse(fs.readFileSync('/tmp/sign-$name.json'));if(!j.signed){console.error('sign_failed',JSON.stringify(j));process.exit(1)}fs.writeFileSync('/tmp/tx-$name.json',JSON.stringify(j.signed))"
  printf '%s ' "$name"
  curl -s -m 15 -X POST http://127.0.0.1:9335/tx -H 'content-type: application/json' -d "@/tmp/tx-$name.json"
  echo
  rm -f "/tmp/sign-$name.json" "/tmp/tx-$name.json"
done
