#!/bin/sh
# Обёртка для swap.mjs: подставляет Blockstream API из BTC_API_URL.
set -eu
if [ -n "${BTC_API_URL:-}" ]; then
  case " $* " in
    *" --btc-api "*) ;;
    *) set -- "$@" --btc-api "$BTC_API_URL" ;;
  esac
fi
exec node /app/bridge/scripts/swap.mjs "$@"
