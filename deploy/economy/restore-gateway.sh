#!/bin/sh
# Восстановление данных Agentcoin Gateway из архива backup-gateway.sh.
# По умолчанию требует новый том; для замены существующих gateway/ и agora/
# в томе нужно явно указать --replace. Остальные данные /data не затрагиваются.
set -eu
umask 077
# В Git Bash отключаем преобразование POSIX-путей вида /data в пути Windows.
export MSYS_NO_PATHCONV=1
export MSYS2_ARG_CONV_EXCL='*'

ARCHIVE=""
VOLUME=""
REPLACE=0
IMAGE="${AGENTCOIN_BACKUP_IMAGE:-}"

usage() {
  cat <<'EOF'
Usage: restore-gateway.sh --archive FILE --volume NAME [--replace] [--image IMAGE]

  --archive FILE  архив, созданный backup-gateway.sh
  --volume NAME   целевой Docker-том (например, agentcoin-economy-gateway-data-restore-test)
  --replace       заменить существующие gateway/ и agora/ в томе
  --image IMAGE   локальный образ с sh/tar (по умолчанию выбирается автоматически)

Перед восстановлением в рабочий том остановите gateway.
EOF
}

die() { echo "restore-gateway: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --archive) [ $# -ge 2 ] || die "--archive требует значение"; ARCHIVE=$2; shift 2 ;;
    --volume) [ $# -ge 2 ] || die "--volume требует значение"; VOLUME=$2; shift 2 ;;
    --replace) REPLACE=1; shift ;;
    --image) [ $# -ge 2 ] || die "--image требует значение"; IMAGE=$2; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "неизвестный аргумент: $1" ;;
  esac
done

[ -n "$ARCHIVE" ] || die "--archive обязателен"
[ -n "$VOLUME" ] || die "--volume обязателен (укажите том, куда восстановить)"
[ -f "$ARCHIVE" ] || die "архив не найден: $ARCHIVE"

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

listing=$("$DOCKER_BIN" run --rm -i --network none --cap-drop ALL --read-only --entrypoint sh "$IMAGE" -c 'tar -tzf -' < "$ARCHIVE") \
  || die "не читается архив: $ARCHIVE"

if printf '%s\n' "$listing" | grep -Eq '(^|/)\.\.(/|$)'; then
  die "в архиве есть недопустимые пути"
fi
if printf '%s\n' "$listing" | grep -Ev '^(gateway|agora)(/.*)?$' | grep -q .; then
  die "в архиве есть посторонние пути"
fi
if ! printf '%s\n' "$listing" | grep -qx 'gateway/receipt-key.pem'; then
  die "в архиве нет gateway/receipt-key.pem"
fi

if "$DOCKER_BIN" volume inspect "$VOLUME" >/dev/null 2>&1; then
  has_data=$("$DOCKER_BIN" run --rm --network none --cap-drop ALL --read-only \
    -v "$VOLUME:/data:ro" --entrypoint sh "$IMAGE" -c '
      if [ -e /data/gateway ] || [ -e /data/agora ]; then echo yes; fi
    ') || die "не удалось проверить том $VOLUME"
  if [ "$has_data" = "yes" ] && [ "$REPLACE" != "1" ]; then
    die "в томе $VOLUME уже есть gateway/ или agora/. Укажите новый том или --replace"
  fi
fi

if ! "$DOCKER_BIN" run --rm -i --network none --cap-drop ALL --read-only --tmpfs /tmp \
  -e REPLACE="$REPLACE" -v "$VOLUME:/data" --entrypoint sh "$IMAGE" -c '
    set -eu
    if [ "$REPLACE" = "1" ]; then
      rm -rf /data/gateway /data/agora
    fi
    tar -xzf - -C /data
    [ -f /data/gateway/receipt-key.pem ] || {
      echo "после распаковки нет gateway/receipt-key.pem" >&2
      exit 1
    }
  ' < "$ARCHIVE"; then
  die "не удалось восстановить архив в том $VOLUME"
fi

if ! "$DOCKER_BIN" run --rm -i --network none --cap-drop ALL --read-only --tmpfs /tmp \
  -v "$VOLUME:/data:ro" --entrypoint sh "$IMAGE" -c '
    set -eu
    mkdir -p /tmp/orig
    tar -xzf - -C /tmp/orig
    for d in gateway agora; do
      if [ -d "/tmp/orig/$d" ] || [ -d "/data/$d" ]; then
        if [ ! -d "/tmp/orig/$d" ] || [ ! -d "/data/$d" ]; then
          echo "каталог $d не совпадает с архивом" >&2
          exit 1
        fi
        diff -rq "/tmp/orig/$d" "/data/$d" >/dev/null || {
          echo "файлы $d не совпадают с архивом" >&2
          exit 1
        }
      fi
    done
  ' < "$ARCHIVE"; then
  die "проверка восстановления не прошла"
fi

echo "Восстановлено в том: $VOLUME"
echo "Проверка: файлы gateway/ и agora/ совпадают с архивом."
if [ "$REPLACE" = "1" ]; then
  echo "Старые gateway/ и agora/ заменены. Остальные данные в /data не тронуты."
fi
