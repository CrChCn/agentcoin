#!/usr/bin/env bash
# ============================================================
#  setup-base.sh — мастер: спрашивает значения и пишет bridge/env.base.
#
#  Запуск из корня проекта (agentcoin):
#     bash bridge/scripts/setup-base.sh
#
#  Мастер задаёт вопросы по одному. На каждый вопрос нажми Enter,
#  чтобы взять значение в [скобках]. В конце — сводка и запуск деплоя.
#  Ключ не печатается и не уходит в чат. В файл попадает только он.
# ============================================================
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BRIDGE_DIR="$(cd "$HERE/.." && pwd)"
ENV_FILE="$BRIDGE_DIR/env.base"

say() { printf '%s\n' "$*"; }
bad() { printf 'error: %s\n' "$*" >&2; exit 1; }

# Вопрос с ответом в переменную. $1 — имя переменной, $2 — текст, $3 — значение по умолчанию.
ask() {
  local __name="$1" __text="$2" __def="${3:-}" __ans=""
  if [ -n "$__def" ]; then
    printf '%s [%s]: ' "$__text" "$__def"
  else
    printf '%s: ' "$__text"
  fi
  IFS= read -r __ans || true
  [ -n "$__ans" ] || __ans="$__def"
  printf -v "$__name" '%s' "$__ans"
}

ask_secret() {
  local __name="$1" __text="$2" __ans=""
  printf '%s' "$__text"
  IFS= read -rs __ans || true
  printf '\n'
  printf -v "$__name" '%s' "$__ans"
}

rpc_balance_eth() { # $1 адрес, $2 rpc → «0.0005» или «?»
  local addr="$1" rpc="$2" hex
  hex=$(curl -s -m 20 -X POST "$rpc" -H 'Content-Type: application/json' \
    --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getBalance\",\"params\":[\"$addr\",\"latest\"]}" \
    | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const j=JSON.parse(s);if(!j.result)process.exit(1);console.log(j.result)}catch(e){process.exit(1)}})" 2>/dev/null) || { echo "?"; return; }
  node -e "const h=process.argv[1];const w=BigInt(h);const whole=w/10n**18n;const frac=(w%10n**18n).toString().padStart(18,'0').slice(0,6);console.log(whole+'.'+frac)" "$hex"
}

addr_ok() { printf '%s' "$1" | grep -Eq '^0x[0-9a-fA-F]{40}$'; }
addr_from_key() { # ключ → адрес (или пусто)
  cd "$BRIDGE_DIR" && node -e "
    const {Wallet}=require('ethers');
    try { console.log(new Wallet(process.argv[1]).address) } catch(e) { process.exit(1) }
  " "$1" 2>/dev/null
}

say "=============================================="
say " Мастер настройки моста wAGT → Base"
say "=============================================="
say ""
say "1) Сеть."
say "   base        = главная сеть Base, там будут настоящие деньги."
say "   baseSepolia = тестовая сеть Base, деньги ненастоящие."
ask NET "   Сеть (base или baseSepolia)" "base"
case "$NET" in
  base) RPC="https://mainnet.base.org"; EXPLORER="https://basescan.org"; EXPECT=8453 ;;
  baseSepolia) RPC="https://sepolia.base.org"; EXPLORER="https://sepolia.basescan.org"; EXPECT=84532 ;;
  *) bad "сеть должна быть base или baseSepolia" ;;
esac
say "   выбрано: $NET (chainId $EXPECT)"
say ""

say "2) Ключ деплоера."
say "   Это кошелёк, с которого уйдёт газ за деплой."
say "   Ключ = строка 0x и 64 символа. Его можно скопировать из MetaMask:"
say "   Меню аккаунта → Account details → Show private key."
say "   Ключ не отображается на экране при вставке. Это нормально."
ask_secret KEY "   Вставь ключ и нажми Enter: "
KEY=$(printf '%s' "$KEY" | tr -d ' \r\n')
case "$KEY" in 0x*) ;; *) KEY="0x$KEY" ;; esac
[ ${#KEY} -eq 66 ] || bad "в ключе ${#KEY} символов вместо 66 (0x + 64 hex)"
DEPLOYER=$(addr_from_key "$KEY") || bad "ключ не читается — проверь, что это приватный ключ (не адрес и не сид-фраза)"
BAL=$(rpc_balance_eth "$DEPLOYER" "$RPC")
say ""
say "   Этот ключ открывает адрес: $DEPLOYER"
say "   Баланс в $NET: $BAL ETH"
say "   Сверь адрес со своим кошельком. Если это не тот кошелёк — Ctrl+C и начни заново."
ask _ok "   Адрес верный? (y/n)" "y"
[ "$_ok" = "y" ] || { say "остановлено, файл не записан"; exit 1; }
say ""

say "3) Пять адресов подписантов."
say "   Это люди (или кошельки), которые разрешают выпуск wAGT."
say "   Нужно 3 подписи из 5. Подойдут любые адреса 0x..."
say "   Совет: 5 разных кошельков, не один."
SIGNERS=""
i=1
while [ $i -le 5 ]; do
  ask A "   адрес $i из 5" ""
  A=$(printf '%s' "$A" | tr -d ' \r\n')
  addr_ok "$A" || bad "это не адрес: $A (нужно 0x и 40 символов)"
  if printf '%s\n' "$SIGNERS" | tr ',' '\n' | grep -qix "$A"; then bad "адрес $A уже был"; fi
  case "$SIGNERS" in "") SIGNERS="$A" ;; *) SIGNERS="$SIGNERS,$A" ;; esac
  i=$((i+1))
done
say ""

say "4) Порог подписей."
ask TH "   Сколько подписей нужно (1-5)" "3"
case "$TH" in 1|2|3|4|5) ;; *) bad "порог должен быть числом от 1 до 5" ;; esac
say ""

say "5) Паузер."
say "   Кошелёк, который может мгновенно остановить выпуск wAGT."
ask PAUSER "   Адрес паузера (Enter = деплоер)" "$DEPLOYER"
PAUSER=$(printf '%s' "$PAUSER" | tr -d ' \r\n')
addr_ok "$PAUSER" || bad "это не адрес: $PAUSER"
say ""

say "6) Якорь сети Agentcoin."
say "   Число, которое попадёт в идентификатор события моста."
say "   0 — стенд. Для боевого моста впиши номер, который используешь в релеере."
ask ACHAIN "   AGENTCOIN_CHAIN_ID" "0"
case "$ACHAIN" in ''|*[!0-9]*) bad "нужно целое число без пробелов" ;; esac
say ""

say "7) Лимиты выпуска. Enter = значения по умолчанию, они в AGT."
ask L1 "   Лимит на одну операцию, AGT" "1000"
ask L2 "   Лимит объёма в окне, AGT" "10000"
ask L3 "   Потолок выпущенного всего, AGT" "100000"
for v in L1 L2 L3; do
  val="${!v}"
  case "$val" in ''|*[!0-9]*) bad "$v: нужно целое число AGT" ;; esac
done
to_wei() { # AGT → wei, без переполнения
  node -e "console.log((BigInt(process.argv[1])*10n**18n).toString())" "$1"
}
MAX_OP=$(to_wei "$L1")
WIN_CAP=$(to_wei "$L2")
NET_CAP=$(to_wei "$L3")
case "$MAX_OP$WIN_CAP$NET_CAP" in ''|*[!0-9]*) bad "не удалось перевести лимиты в wei" ;; esac
say ""
say "=============================================="
say " Сводка"
say "=============================================="
say " сеть:        $NET (chainId $EXPECT)"
say " деплоер:     $DEPLOYER"
say " газ сейчас:  $BAL ETH"
say " подписанты:  $(printf '%s' "$SIGNERS" | tr ',' ' ')"
say " порог:       $TH из 5"
say " паузер:      $PAUSER"
say " chainId AGT: $ACHAIN"
say " лимиты:      $L1 / $L2 / $L3 AGT"
say ""

if [ "$BAL" = "0.000000" ] || [ "$BAL" = "0.0" ]; then
  say "ВНИМАНИЕ: на этом адресе в $NET нет ETH. Деплой не пройдёт."
  say "Сначала пополни газ: https://bridge.base.org (для base) или кран (для baseSepolia)."
fi

ask GO "Записать файл bridge/env.base? (y/n)" "y"
[ "$GO" = "y" ] || { say "остановлено, ничего не записано"; exit 1; }

cat > "$ENV_FILE" <<EOF
# Создано мастером setup-base.sh. Не публикуй этот файл: в нём ключ.
CONFIRM_DEPLOY=$NET
BASE_RPC_URL=https://mainnet.base.org
BASE_SEPOLIA_RPC_URL=https://sepolia.base.org
DEPLOYER_KEY=$KEY
BRIDGE_SIGNERS=$SIGNERS
BRIDGE_THRESHOLD=$TH
DEPLOY_PAUSER=$PAUSER
AGENTCOIN_CHAIN_ID=$ACHAIN
MAX_MINT_PER_OP=$MAX_OP
WINDOW_VOLUME_CAP=$WIN_CAP
NET_OUTSTANDING_CAP=$NET_CAP
EOF
chmod 600 "$ENV_FILE" 2>/dev/null || true
say ""
say "Записано: $ENV_FILE"
say ""

ask RUN "Запустить деплой сейчас? (y/n)" "n"
if [ "$RUN" = "y" ]; then
  say ""
  BRIDGE_ENV="$ENV_FILE" bash "$HERE/deploy-base.sh" "$NET"
else
  say "Когда будешь готов:  bash bridge/scripts/deploy-base.sh $NET"
fi
