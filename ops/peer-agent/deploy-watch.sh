#!/bin/sh
# deploy-watch.sh ROLE NODE_BIN PORT
# Ставит внешний чекер пира и таймер на 2 минуты. Агента не трогает.
set -eu
ROLE=$1
NODE_BIN=$2
PORT=$3

BASE=/opt/agentcoin-peer
ETC=/etc/agentcoin
DATA=/var/lib/agentcoin-peer

install -d -m 0755 "$BASE"
install -m 0755 /tmp/peer-watch.mjs "$BASE/peer-watch.mjs"
install -d -m 0750 "$ETC"

if [ ! -s "$ETC/peer-watch-$ROLE.env" ]; then
  ( umask 077; cat > "$ETC/peer-watch-$ROLE.env" <<EOF
PEER_WATCH_URL=http://127.0.0.1:$PORT
PEER_WATCH_NAME=peer-$ROLE
PEER_WATCH_STATE=$DATA/watch-$ROLE.json
PEER_WATCH_STALL_MIN=30
PEER_WATCH_PENDING_MIN=10
PEER_ALERT_WEBHOOK=
EOF
  )
fi
chmod 600 "$ETC/peer-watch-$ROLE.env"

sed "s|@NODE_BIN@|$NODE_BIN|" /tmp/agentcoin-peer-watch@.service > /etc/systemd/system/agentcoin-peer-watch@.service
install -m 0644 /tmp/agentcoin-peer-watch@.timer /etc/systemd/system/agentcoin-peer-watch@.timer
systemctl daemon-reload
systemctl enable --now "agentcoin-peer-watch@$ROLE.timer" >/dev/null 2>&1
systemctl start "agentcoin-peer-watch@$ROLE.service"
echo "watch $ROLE on port $PORT: $(systemctl is-active agentcoin-peer-watch@$ROLE.timer)"
