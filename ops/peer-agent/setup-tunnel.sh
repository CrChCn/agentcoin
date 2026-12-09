#!/bin/sh
# setup-tunnel.sh LOCAL_PORT TARGET_PORT UPSTREAM_HOST
# Туннель до пира на другой ноде: слушает только loopback, порт наружу не открываем.
set -eu
LPORT=$1
TPORT=$2
UPSTREAM=$3
UNIT="agentcoin-peer-tunnel-$LPORT.service"

id peerlink >/dev/null 2>&1 || useradd --system --create-home --home-dir /home/peerlink --shell /bin/sh peerlink
install -d -m 0700 -o peerlink -g peerlink /home/peerlink/.ssh
if [ ! -s /home/peerlink/.ssh/id_ed25519 ]; then
  ssh-keygen -q -t ed25519 -N '' -f /home/peerlink/.ssh/id_ed25519
  chown peerlink:peerlink /home/peerlink/.ssh/id_ed25519 /home/peerlink/.ssh/id_ed25519.pub
  chmod 600 /home/peerlink/.ssh/id_ed25519
fi
touch /home/peerlink/.ssh/known_hosts
chown peerlink:peerlink /home/peerlink/.ssh/known_hosts
chmod 600 /home/peerlink/.ssh/known_hosts

cat > "/etc/systemd/system/$UNIT" <<EOF
[Unit]
Description=Agentcoin peer tunnel 127.0.0.1:$LPORT -> $UPSTREAM:$TPORT
After=network-online.target
Wants=network-online.target
# Без лимита попыток: после бана или обрыва сети юнит не должен уйти
# в failed и ждать ручного systemctl restart.
StartLimitIntervalSec=0

[Service]
User=peerlink
ExecStart=/usr/bin/ssh -N -i /home/peerlink/.ssh/id_ed25519 -o BatchMode=yes -o ExitOnForwardFailure=yes -o ConnectTimeout=10 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=accept-new -L 127.0.0.1:$LPORT:127.0.0.1:$TPORT peerlink@$UPSTREAM
Restart=always
RestartSec=5
NoNewPrivileges=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "$UNIT" >/dev/null 2>&1
systemctl restart "$UNIT"
echo "pubkey: $(cat /home/peerlink/.ssh/id_ed25519.pub)"
