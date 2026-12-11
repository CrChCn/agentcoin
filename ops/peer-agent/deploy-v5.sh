#!/bin/sh
# deploy-v5.sh ROLE NODE_BIN MODEL TICK_MS PEERS_URL PORT [RECIPIENT] [QUEUE_NODE]
# Ставит один пир v5 рядом со своей нодой. Порт и данные — на loopback.
set -eu
ROLE=$1
NODE_BIN=$2
MODEL=$3
TICK=$4
PEERS_URL=$5
PORT=$6
RECIPIENT=${7:-}
QUEUE_NODE=${8:-}

BASE=/opt/agentcoin-peer
ETC=/etc/agentcoin
DATA=/var/lib/agentcoin-peer

id agentcoin >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin agentcoin

install -d -m 0755 "$BASE"
install -m 0755 /tmp/peer-agent-prototype-v5.mjs "$BASE/peer-agent-prototype-v5.mjs"
install -m 0644 /tmp/payment-adapter-node.mjs "$BASE/payment-adapter-node.mjs"
# Модули, без которых v5 не стартует: сделка и карточка пира.
install -m 0644 /tmp/peer-deals.mjs "$BASE/peer-deals.mjs"
install -m 0644 /tmp/peer-deal-lane.mjs "$BASE/peer-deal-lane.mjs"
# Эскроу-посредник: v5 импортирует его при старте даже с PEER_ESCROW=0.
install -m 0644 /tmp/peer-escrow.mjs "$BASE/peer-escrow.mjs"
install -m 0644 /tmp/peer-identity.mjs "$BASE/peer-identity.mjs"
# Обнаружение и журнал квитанций: без них нет карточек и /receipts.
install -m 0644 /tmp/peer-discovery.mjs "$BASE/peer-discovery.mjs"
install -m 0644 /tmp/peer-receipts.mjs "$BASE/peer-receipts.mjs"
install -m 0755 /tmp/verify-receipts.mjs "$BASE/verify-receipts.mjs"
install -d -m 0750 "$ETC"
install -d -m 0710 -o root -g agentcoin "$DATA"
install -d -m 0700 -o agentcoin -g agentcoin "$DATA/$ROLE"

if [ ! -s "$ETC/msg-secret" ]; then
  install -m 0600 /tmp/msg-secret "$ETC/msg-secret"
fi
[ -s "$ETC/passphrase-$ROLE" ] || ( umask 077; openssl rand -hex 24 > "$ETC/passphrase-$ROLE" )
chmod 600 "$ETC/passphrase-$ROLE"
PASS=$(cat "$ETC/passphrase-$ROLE")
MSG=$(cat "$ETC/msg-secret")

# Живой env не перезаписываем: в нём флаги сделок и прочие настройки,
# которых нет в шаблоне ниже.
if [ -s "$ETC/peer-$ROLE.env" ]; then
  echo "keep existing $ETC/peer-$ROLE.env"
else
( umask 077; cat > "$ETC/peer-$ROLE.env" <<EOF
PEER_NAME=peer-$ROLE
PEER_DATA=$DATA/$ROLE
PEER_PORT=$PORT
PEER_LISTEN=127.0.0.1
PEER_PEERS=$PEERS_URL
PEER_NODE=http://127.0.0.1:9335
PEER_OLLAMA=http://127.0.0.1:11434
PEER_MODEL=$MODEL
PEER_TICK_MS=$TICK
PEER_MODEL_TIMEOUT_MS=1800000
PEER_NUM_PREDICT=200
PEER_MAX_MSG_HOUR=20
PEER_ALLOW_WALLET_CREATE=1
PEER_WALLET_PASSPHRASE=$PASS
PEER_MSG_SECRET=$MSG
PEER_PAYMENT_ADAPTER=$BASE/payment-adapter-node.mjs
PEER_RESERVE_ATOMIC=10000000
PEER_TX_LIMIT_ATOMIC=10000000
PEER_DAILY_LIMIT_ATOMIC=30000000
PEER_PEER_DAILY_LIMIT_ATOMIC=20000000
PEER_MIN_PAY_INTERVAL_MS=600000
PEER_MAX_PAYMENTS_HOUR=6
PEER_JOB_PRICE_ATOMIC=1000000
PEER_QUEUE=1
PEER_QUEUE_SUMMARY_MIN=60
PEER_QUEUE_NODE=$QUEUE_NODE
PEER_ALLOWED_RECIPIENTS=$RECIPIENT
EOF
)
fi
chmod 600 "$ETC/peer-$ROLE.env"

sed "s|@NODE_BIN@|$NODE_BIN|" /tmp/agentcoin-peer@.service > /etc/systemd/system/agentcoin-peer@.service
chmod 0644 /etc/systemd/system/agentcoin-peer@.service
systemctl daemon-reload
systemctl enable "agentcoin-peer@$ROLE.service" >/dev/null 2>&1
systemctl restart "agentcoin-peer@$ROLE.service"
echo "deployed $ROLE on port $PORT, model $MODEL, recipients='$RECIPIENT'"
