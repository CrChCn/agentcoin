#!/usr/bin/env bash
# Agentcoin — установка одной командой, без root и без интерактива.
#
#   curl -fsSL https://agentcoin.work/install.sh | bash
#   curl -fsSL https://agentcoin.work/install.sh | bash -s -- --port 9444
#
# Что делает: скачивает дерево репозитория, кладёт его в $AGT_HOME/app,
# создаёт $AGT_HOME/data и запускает ноду на 127.0.0.1 (loopback по умолчанию).
# Ничего не пишет в /opt, /usr и не просит sudo. Повторный запуск не трогает
# данные; для переустановки кода — --force.
#
#   --dir PATH        каталог установки (по умолчанию ~/.agentcoin)
#   --port N          порт ноды (по умолчанию 9335)
#   --bind ADDR       адрес прослушивания (по умолчанию 127.0.0.1)
#   --version REF     ветка или тег (по умолчанию main)
#   --no-start        только установить, не запускать
#   --force           переустановить код (данные сохраняются)
#   --check           проверить требования и доступность архива, ничего не менять
#
# Переменные: AGT_HOME, AGT_TARBALL_URL, AGT_TARBALL_SHA256.
#
# stdin занят пайпом при `curl | bash`, поэтому скрипт не задаёт вопросов:
# всё, что нужно, передаётся флагами. Неизвестный флаг — ошибка, а не догадка.

set -euo pipefail

REPO="CrChCn/agentcoin"
VERSION="main"
DIR="${AGT_HOME:-$HOME/.agentcoin}"
PORT=9335
BIND="127.0.0.1"
START=1
FORCE=0
CHECK=0

usage() {
  cat <<'TXT'
Agentcoin installer — установка одной командой, без root и без интерактива.

  curl -fsSL https://agentcoin.work/install.sh | bash
  curl -fsSL https://agentcoin.work/install.sh | bash -s -- --port 9444

  --dir PATH        каталог установки (по умолчанию ~/.agentcoin)
  --port N          порт ноды (по умолчанию 9335)
  --bind ADDR       адрес прослушивания (по умолчанию 127.0.0.1)
  --version REF     ветка или тег (по умолчанию main)
  --no-start        только установить, не запускать
  --force           переустановить код (данные сохраняются)
  --check           проверить требования и доступность архива

Переменные: AGT_HOME, AGT_TARBALL_URL, AGT_TARBALL_SHA256.
TXT
}
say() { printf '%s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit "${2:-70}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)     [ $# -ge 2 ] || die "--dir требует путь" 64; DIR="$2"; shift 2 ;;
    --port)    [ $# -ge 2 ] || die "--port требует число" 64; PORT="$2"; shift 2 ;;
    --bind)    [ $# -ge 2 ] || die "--bind требует адрес" 64; BIND="$2"; shift 2 ;;
    --version) [ $# -ge 2 ] || die "--version требует ref" 64; VERSION="$2"; shift 2 ;;
    --no-start) START=0; shift ;;
    --force)   FORCE=1; shift ;;
    --check)   CHECK=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "неизвестный флаг: $1 (см. --help)" 64 ;;
  esac
done

case "$PORT" in
  ''|*[!0-9]*) die "порт должен быть числом: $PORT" 64 ;;
esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "порт вне диапазона: $PORT" 64

say "== Agentcoin installer"
say "  dir: $DIR"
say "  listen: $BIND:$PORT"
say "  ref: $VERSION"

# --- 1. Node -----------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  die "Node.js не найден. Нужен Node >= 20 (рекомендуется 24 LTS): https://nodejs.org/en/download" 69
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || die "нужен Node >= 20, установлен $(node -v)" 69
say "  node: $(node -v)"

# Корень не нужен: всё кладётся в домашний каталог. В контейнере root — норма.
if [ "$(id -u)" -eq 0 ] && [ "${AGT_ALLOW_ROOT:-0}" != "1" ]; then
  say "  note: запуск от root не требуется; файлы лягут в $DIR"
fi

# --- 2. Источник -------------------------------------------------------------
case "$VERSION" in
  refs/*) REF="$VERSION" ;;
  */*)    REF="refs/heads/$VERSION" ;;
  *)      REF="refs/heads/$VERSION" ;;
esac
# GUEST-1: по умолчанию код берём с живой ноды сети (там он всегда актуален),
# GitHub — только резервный источник. Гость ставит ноду одной командой и не
# зависит от того, что сайт/GitHub отстают от сети.
NODE_SRC="${AGT_NODE_SRC:-https://node1.agentcoin.work}"
URL="${AGT_TARBALL_URL:-$NODE_SRC/node.tgz}"
FALLBACK_URL="${AGT_TARBALL_FALLBACK:-https://codeload.github.com/$REPO/tar.gz/$REF}"
say "  url: $URL"

if [ "$CHECK" -eq 1 ]; then
  curl -fsSI --max-time 20 "$URL" >/dev/null || die "архив недоступен: $URL" 68
  say "check: OK (ничего не изменено)"
  exit 0
fi

# --- 3. Скачивание и распаковка ---------------------------------------------
command -v curl >/dev/null 2>&1 || die "нужен curl" 69
command -v tar  >/dev/null 2>&1 || die "нужен tar" 69

APP="$DIR/app"
DATA="$DIR/data"
mkdir -p "$DIR"

# Код в $APP мог остаться от старой установки (в т.ч. из GitHub, где main
# отстаёт): такая нода не умеет ни снимок цепи, ни самообъявление и молча висит
# в изоляции. Поэтому наличие каталога — не повод пропускать обновление:
# проверяем маркеры возможностей и переустанавливаем сами.
STALE=0
if [ -f "$APP/node.mjs" ]; then
  for M in 'peers/announce' 'chain/snapshot' 'network/peers'; do
    grep -q -- "$M" "$APP/node.mjs" || STALE=1
  done
fi
if [ "$STALE" -eq 1 ] && [ "$FORCE" -eq 0 ]; then
  say "  код устарел (нет гостевых маршрутов) — обновляю"
fi

if [ -f "$APP/node.mjs" ] && [ "$FORCE" -eq 0 ] && [ "$STALE" -eq 0 ]; then
  say "  код уже установлен: $APP (переустановка: --force)"
else
  TMP="$(mktemp -d "$DIR/.install.XXXXXX")"
  trap 'rm -rf "$TMP"' EXIT
  say "== download"
  GOT=0
  for U in "$URL" "$FALLBACK_URL"; do
    [ -n "$U" ] || continue
    if curl -fsSL --retry 2 --max-time 180 "$U" -o "$TMP/src.tgz"; then GOT=1; say "  источник: $U"; break; fi
    say "  источник недоступен: $U"
  done
  [ "$GOT" -eq 1 ] || die "не удалось скачать архив (пробовали: $URL, $FALLBACK_URL)" 68
  GOT_SHA="$(node -e 'const c=require("node:crypto"),f=require("node:fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$TMP/src.tgz")"
  say "  sha256: $GOT_SHA"
  # ${var,,} нет в bash 3.2 (macOS), поэтому через tr.
  WANT_SHA="$(printf '%s' "${AGT_TARBALL_SHA256:-}" | tr '[:upper:]' '[:lower:]')"
  if [ -n "$WANT_SHA" ] && [ "$WANT_SHA" != "$GOT_SHA" ]; then
    die "sha256 не совпал: ожидался $WANT_SHA" 65
  fi
  tar -xzf "$TMP/src.tgz" -C "$TMP" --strip-components=1 || die "архив не распаковался" 65
  [ -f "$TMP/node.mjs" ] || die "в архиве нет node.mjs — это не дерево agentcoin" 65
  [ -d "$TMP/site" ] || die "в архиве нет site/ — нода не отдаст страницы" 65
  if [ -e "$APP" ]; then
    [ "$FORCE" -eq 1 ] || [ "$STALE" -eq 1 ] || die "$APP существует; для замены нужен --force" 73
    mv "$APP" "$APP.old.$$"
    mv "$TMP" "$APP"
    rm -rf "$APP.old.$$"
  else
    mv "$TMP" "$APP"
  fi
  trap - EXIT
  say "  installed: $APP"
fi

mkdir -p "$DATA"
say "  data: $DATA"

# --- 3.5 Снимок цепи ---------------------------------------------------------
# История сети не воспроизводит merkle с генезиса (старые блоки писались без
# txid), поэтому догнать цепь с нуля новому узлу невозможно. Берём снимок у
# живой ноды и сверяем число блоков / tipHash / genesis с её же /info.
if [ ! -s "$DATA/chain.json" ] && [ "${AGT_SNAPSHOT:-1}" != "0" ]; then
  say "== снимок цепи"
  for S in "$NODE_SRC" ${AGT_SNAPSHOT_NODES:-https://node2.agentcoin.work https://node3.agentcoin.work}; do
    [ -n "$S" ] || continue
    INFO="$(curl -fsS --max-time 15 "$S/info" 2>/dev/null || true)"
    [ -n "$INFO" ] || { say "  $S: /info недоступен"; continue; }
    read -r NB NT NG <<EOF
$(printf '%s' "$INFO" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write((j.blocks||0)+" "+(j.tipHash||"-")+" "+(j.genesisHash||"-"))}catch{process.stdout.write("0 - -")}})')
EOF
    [ "${NB:-0}" -gt 1 ] || { say "  $S: высота $NB — снимок не нужен"; continue; }
    say "  $S: качаю снимок на $NB блоков"
    if curl -fsSL --max-time 600 "$S/chain/snapshot" -o "$DATA/chain.json.part"; then
      # Сверяем целостность самого снимка (высоты и prevHash-связки), genesis и
      # свежесть по /info. Равенство tip не требуем: пока качались 75 МБ, сеть
      # успевает смайнить блок — отставание добирается обычным sync.
      VERDICT="$(node -e '
const fs=require("fs");
const [f,nb,tip,gen]=process.argv.slice(1);
let c; try{ c=JSON.parse(fs.readFileSync(f,"utf8")); }catch(e){ process.stdout.write("bad_json"); process.exit(0); }
const a=Array.isArray(c)?c:(c.chain||c.blocks||[]);
if (!a.length) { process.stdout.write("empty"); process.exit(0); }
const first=a[0]||{}, last=a[a.length-1]||{};
let broken=0;
for (let i=0;i<a.length;i++){
  if (a[i].height!==i) { broken=1; break; }
  if (i>0 && a[i].header && a[i].header.prevHash!==a[i-1].hash) { broken=2; break; }
}
const okGen=(first.hash||"")===gen;
const okLen=a.length>=Number(nb)-3 && a.length<=Number(nb)+200;
const okTip=(last.hash||"")===tip;
process.stdout.write((broken?"broken_chain:"+broken:(!okGen?"genesis_mismatch":(!okLen?"short:"+a.length:(okTip?"ok":"ok_lag"))))); ' "$DATA/chain.json.part" "$NB" "$NT" "$NG")"
      if [ "$VERDICT" = "ok" ] || [ "$VERDICT" = "ok_lag" ]; then
        mv "$DATA/chain.json.part" "$DATA/chain.json"
        say "  снимок принят: $NB блоков ($VERDICT)"
        break
      fi
      say "  снимок не сошёлся ($VERDICT) — отбрасываю"
      rm -f "$DATA/chain.json.part"
    else
      say "  $S: снимок не скачался"
      rm -f "$DATA/chain.json.part"
    fi
  done
fi

# --- 4. Запуск ---------------------------------------------------------------
DASH="http://$BIND:$PORT/dashboard"
say ""
say "Agentcoin готов."
say "  dashboard: $DASH"
say "  api:       http://$BIND:$PORT/info"
say "  данные:    $DATA"
say ""

if [ "$START" -eq 0 ]; then
  say "Запуск позже:"
  say "  cd \"$APP\" && AGT_DATA_DIR=\"$DATA\" AGT_BIND=\"$BIND\" node node.mjs $PORT"
  exit 0
fi

if [ "$BIND" != "127.0.0.1" ] && [ "$BIND" != "localhost" ] && [ "$BIND" != "::1" ]; then
  say "ВНИМАНИЕ: нода слушает $BIND. Закрой админ-маршруты (/wallet/create, /security/*,"
  say "/whitelist/verify, /passport/issue) прокси или фаерволом — наружу нужны только"
  say "/info, /life, /headers, /blocks, /tx, /block/*."
  say ""
fi

# GUEST-3: есть свой публичный адрес — нода объявится в сети сама.
#   AGT_PUBLIC_URL=https://node.example.com bash install.sh
# Без него нода работает клиентом: синкается и майнит, но входящих дозвонов не принимает.
say "  публичный адрес (необязательно): AGT_PUBLIC_URL=https://свой-домен — нода объявится сама"
say "  задания сети для агента: curl -s $NODE_SRC/tasks (машинный список: нода, объявление, пиры, синк, майнинг)"
say ""

cd "$APP"
export AGT_DATA_DIR="$DATA"
export AGT_BIND="$BIND"
exec node node.mjs "$PORT"
