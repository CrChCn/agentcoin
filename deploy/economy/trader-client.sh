#!/bin/sh
# Обёртка для agent-trader.mjs в экономическом контуре.
# Режим только dry-run: --execute запрещён. Для котировки создаётся
# одноразовый учебный кошелёк в /tmp (без средств), если его ещё нет.
set -eu

for arg in "$@"; do
  if [ "$arg" = "--execute" ]; then
    echo "agentcoin-trader sandbox: --execute disabled (dry-run only)" >&2
    exit 2
  fi
done

DIR="${AGENT_TRADER_DIR:-/tmp/agent-trader}"
export AGENT_TRADER_DIR="$DIR"

# selftest создаёт временный каталог рядом со скриптом; в контейнере /app
# только для чтения, поэтому копируем скрипт в /tmp и подключаем node_modules.
if [ "${1:-}" = "selftest" ]; then
  TMP=/tmp/agent-trader-selftest-run
  rm -rf "$TMP"
  mkdir -p "$TMP/tools"
  cp /app/tools/agent-trader.mjs "$TMP/tools/agent-trader.mjs"
  ln -s /app/node_modules "$TMP/node_modules"
  exec node "$TMP/tools/agent-trader.mjs" selftest
fi

case "${1:-}" in
  policy|audit|init|keys)
    ;;
  *)
    if [ ! -f "$DIR/wallet.json" ]; then
      export AGENT_KEYSTORE_PASS="${AGENT_KEYSTORE_PASS:-sandbox-test-only}"
      node /app/tools/agent-trader.mjs init >/dev/null
      node /app/tools/agent-trader.mjs keys new >/dev/null
      echo "agentcoin-trader sandbox: ephemeral test wallet in $DIR (no funds)" >&2
    fi
    ;;
esac

exec node /app/tools/agent-trader.mjs "$@"
