#!/usr/bin/env bash
# ============================================================
#  deploy-base.sh — один запуск деплоя моста в Base.
#
#  Порядок:
#    1) читает bridge/env.base (или файл из переменной BRIDGE_ENV);
#    2) проверяет, что вставлено: ключ, 5 подписантов, паузер, лимиты;
#    3) собирает контракты;
#    4) запускает scripts/deploy-bridge.mjs в нужной сети;
#    5) печатает, что вышло и что делать дальше.
#
#  Запуск:
#    bash bridge/scripts/deploy-base.sh base
#    bash bridge/scripts/deploy-base.sh baseSepolia
#
#  Ключ не печатается: файл только читается.
# ============================================================
set -euo pipefail

# Hardhat не должен спрашивать про анонимную телеметрию в середине деплоя.
export HARDHAT_DISABLE_TELEMETRY_PROMPT=true

NET="${1:-}"
case "$NET" in
  base) EXPECT_CHAIN=8453 ;;
  baseSepolia) EXPECT_CHAIN=84532 ;;
  *)
    echo "error: укажи сеть: base или baseSepolia" >&2
    exit 1
    ;;
esac

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BRIDGE_DIR="$(cd "$HERE/.." && pwd)"
ENV_FILE="${BRIDGE_ENV:-$BRIDGE_DIR/env.base}"

# Защита от повторного деплоя: если контракты в этой сети уже есть, второй прогон
# создаст НОВЫЕ адреса и сломает ссылки в сайте и документации.
DEPLOY_FILE="$BRIDGE_DIR/deployments/$NET.json"
if [ -f "$DEPLOY_FILE" ] && grep -q '"BridgeGateway"' "$DEPLOY_FILE" && [ "${FORCE_REDEPLOY:-}" != "1" ]; then
  echo "error: мост в сети $NET уже развёрнут — см. $DEPLOY_FILE" >&2
  echo "       Повторный запуск создаст новые контракты, старые останутся без ликвидности." >&2
  echo "       Нужен именно новый деплой? Тогда: FORCE_REDEPLOY=1 bash bridge/scripts/deploy-base.sh $NET" >&2
  exit 1
fi


if [ ! -f "$ENV_FILE" ]; then
  echo "error: нет файла $ENV_FILE" >&2
  echo "       скопируй шаблон: cp bridge/env.base.example bridge/env.base" >&2
  exit 1
fi

# shellcheck disable=SC1090
set -a
. "$ENV_FILE"
set +a

bad() { echo "error: $1" >&2; exit 1; }

# --- проверки заполнения ---
[ -n "${DEPLOYER_KEY:-}" ] || bad "DEPLOYER_KEY пуст — вставь ключ деплоера в $ENV_FILE"
case "$DEPLOYER_KEY" in
  0x*) ;;
  *) bad "DEPLOYER_KEY должен начинаться с 0x" ;;
esac
[ ${#DEPLOYER_KEY} -eq 66 ] || bad "DEPLOYER_KEY: нужно 0x и 64 hex-символа (сейчас ${#DEPLOYER_KEY})"

[ -n "${BRIDGE_SIGNERS:-}" ] || bad "BRIDGE_SIGNERS пуст — нужны 5 адресов через запятую"
COUNT=$(printf '%s' "$BRIDGE_SIGNERS" | awk -F, '{print NF}')
[ "$COUNT" -eq 5 ] || bad "BRIDGE_SIGNERS: нужно ровно 5 адресов (сейчас $COUNT)"
echo "$BRIDGE_SIGNERS" | tr ',' '\n' | while read -r a; do
  case "${a:-}" in
    0x0000000000000000000000000000000000000000) bad "BRIDGE_SIGNERS: адрес-заглушка не заменён";;
    0x*) [ ${#a} -eq 42 ] || bad "BRIDGE_SIGNERS: $a — не адрес (нужно 42 символа)";;
    *) bad "BRIDGE_SIGNERS: $a — не адрес (нужно 0x...)";;
  esac
done

[ -n "${DEPLOY_PAUSER:-}" ] || bad "DEPLOY_PAUSER пуст — вставь адрес паузера"

for v in BRIDGE_THRESHOLD MAX_MINT_PER_OP WINDOW_VOLUME_CAP NET_OUTSTANDING_CAP AGENTCOIN_CHAIN_ID; do
  val="${!v:-}"
  [ -n "$val" ] || bad "$v пуст"
  case "$val" in
    ''|*[!0-9]*) bad "$v: нужно целое число без пробелов";;
  esac
done
[ "${CONFIRM_DEPLOY:-}" = "$NET" ] || bad "CONFIRM_DEPLOY='${CONFIRM_DEPLOY:-}' не равен сети '$NET'"

echo "сеть:      $NET (ожидаемый chainId $EXPECT_CHAIN)"
echo "env:       $ENV_FILE"
echo "подписанты: $(printf '%s' "$BRIDGE_SIGNERS" | awk -F, '{print NF}') шт."
echo "порог:     ${BRIDGE_THRESHOLD}-of-$(printf '%s' "$BRIDGE_SIGNERS" | awk -F, '{print NF}')"
echo

cd "$BRIDGE_DIR"
echo "[сборка]"
node node_modules/hardhat/internal/cli/cli.js compile

echo
echo "[деплой]"
CONFIRM_DEPLOY="$NET" node node_modules/hardhat/internal/cli/cli.js run --network "$NET" scripts/deploy-bridge.mjs

echo
echo "[записано]"
ls -l "deployments/$NET.json"
cat <<'TXT'

Дальше:
  1. base.json → адреса WrappedAGT и BridgeGateway.
  2. Перенеси адреса в site/dex.html (const DEPLOY: wagt, bridge).
  3. Проверь на basescan.org: totalSupply = 0, hasRole(GATEWAY_ROLE, gateway) = true.
  4. Ключ деплоера с ролью админа — в холодное хранение.
  5. До наполнения хранилища AGT выпуск wAGT не обеспечен.
TXT
