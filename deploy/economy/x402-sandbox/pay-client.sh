#!/bin/sh
# Обёртка для x402-pay.mjs в локальной песочнице.
# Без X402_PRIVATE_KEY создаёт одноразовый учебный ключ без средств.
# Ключ не печатается; реальные платежи и блокчейн не используются.
set -eu

if [ "${X402_SANDBOX_TEST:-1}" = "1" ] && [ -z "${X402_PRIVATE_KEY:-}" ]; then
  for arg in "$@"; do
    if [ "$arg" = "--dry-run" ]; then
      exec node /app/tools/x402-pay.mjs "$@"
    fi
  done
  X402_PRIVATE_KEY="0x$(node -e 'const c=require("node:crypto");const N=BigInt("0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141");let k;do{k=BigInt("0x"+c.randomBytes(32).toString("hex"));}while(k===0n||k>=N);process.stdout.write(k.toString(16).padStart(64,"0"));')"
  export X402_PRIVATE_KEY
  echo "x402-pay sandbox: ephemeral test key (no funds; mock facilitator)" >&2
fi

exec node /app/tools/x402-pay.mjs "$@"
