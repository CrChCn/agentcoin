#!/bin/sh
# Бэкап данных Agentcoin Gateway из Docker-тома.
# Копирует только каталоги gateway/ и agora/. Остальные данные ноды не трогает.
# Архив содержит приватный ключ receipt-key.pem — храните его с правами 600.
set -eu
umask 077
# В Git Bash отключаем преобразование POSIX-путей вида /data в пути Windows.
export MSYS_NO_PATHCONV=1
export MSYS2_ARG_CONV_EXCL='*'

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
VOLUME="${AGENTCOIN_GATEWAY_VOLUME:-agentcoin-economy-gateway-data}"
OUTPUT=""
IMAGE="${AGENTCOIN_BACKUP_IMAGE:-}"

usage() {
  cat <<'EOF'
Usage: backup-gateway.sh [--volume NAME] [--output FILE] [--image IMAGE]

  --volume NAME   Docker-том с данными gateway (по умолчанию agentcoin-economy-gateway-data)
  --output FILE   путь к архиву .tar.gz (по умолчанию backups/gateway-backup-ДАТА.tar.gz)
  --image IMAGE   локальный образ с sh/tar (по умолчанию выбирается автоматически)

Архив содержит gateway/receipt-key.pem — не публикуйте его.
EOF
}

die() { echo "backup-gateway: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --volume) [ $# -ge 2 ] || die "--volume требует значение"; VOLUME=$2; shift 2 ;;
    --output) [ $# -ge 2 ] || die "--output требует значение"; OUTPUT=$2; shift 2 ;;
    --image) [ $# -ge 2 ] || die "--image требует значение"; IMAGE=$2; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "неизвестный аргумент: $1" ;;
  esac
done

DOCKER_BIN="${AGENTCOIN_DOCKER:-}"
if [ -z "$DOCKER_BIN" ]; then
  if command -v docker.exe >/dev/null 2>&1; then
    DOCKER_BIN=docker.exe
  elif command -v docker >/dev/null 2>&1; then
    DOCKER_BIN=docker
  else
    die "docker не найден"
  fi
fi

"$DOCKER_BIN" volume inspect "$VOLUME" >/dev/null 2>&1 || die "том $VOLUME не найден"

if [ -z "$IMAGE" ]; then
  for candidate in \
    agentcoin-gateway-economy:local \
    legion7777/agentcoin-node:0.1.0 \
    agentcoin-node:0.1.0 \
    agentcoin-signer-economy:local \
    agentcoin-x402-mock-facilitator:local \
    node:24-alpine
  do
    if "$DOCKER_BIN" image inspect "$candidate" >/dev/null 2>&1; then IMAGE=$candidate; break; fi
  done
fi
[ -n "$IMAGE" ] || die "не найден локальный образ с tar; соберите gateway или задайте --image"

if [ -z "$OUTPUT" ]; then
  mkdir -p "$SCRIPT_DIR/backups"
  chmod 700 "$SCRIPT_DIR/backups" 2>/dev/null || true
  OUTPUT="$SCRIPT_DIR/backups/gateway-backup-$(date +%Y%m%d-%H%M%S).tar.gz"
else
  mkdir -p "$(dirname -- "$OUTPUT")"
fi

tmp="${OUTPUT}.tmp.$$"
trap 'rm -f "$tmp"' EXIT INT TERM

if ! "$DOCKER_BIN" run --rm --network none --cap-drop ALL --read-only --tmpfs /tmp \
  -v "$VOLUME:/data:ro" --entrypoint sh "$IMAGE" -c '
    set -eu
    cd /data
    dirs=""
    for d in gateway agora; do
      if [ -d "$d" ]; then dirs="$dirs $d"; fi
    done
    if [ -z "$dirs" ]; then
      echo "в томе нет каталогов gateway или agora" >&2
      exit 1
    fi
    tar -czf - $dirs
  ' > "$tmp"; then
  die "не удалось прочитать данные из тома $VOLUME (образ $IMAGE)"
fi
[ -s "$tmp" ] || die "получился пустой архив"

listing=$("$DOCKER_BIN" run --rm -i --network none --cap-drop ALL --read-only --entrypoint sh "$IMAGE" -c 'tar -tzf -' < "$tmp") \
  || die "архив повреждён"

if printf '%s\n' "$listing" | grep -Eq '(^|/)\.\.(/|$)'; then
  die "в архиве есть недопустимые пути"
fi
if printf '%s\n' "$listing" | grep -Ev '^(gateway|agora)(/.*)?$' | grep -q .; then
  die "в архиве есть посторонние пути"
fi
if ! printf '%s\n' "$listing" | grep -qx 'gateway/receipt-key.pem'; then
  die "в томе нет gateway/receipt-key.pem — запустите gateway хотя бы один раз"
fi

chmod 600 "$tmp"
mv "$tmp" "$OUTPUT"
trap - EXIT INT TERM
chmod 600 "$OUTPUT"

echo "Архив создан: $OUTPUT"
echo "Содержимое: gateway/ (ключ квитанций и журнал оплат) и agora/ (доска, если есть)."
echo "Внимание: в архиве приватный ключ подписи квитанций gateway/receipt-key.pem."
echo "Не публикуйте архив и храните его с правами 600."
