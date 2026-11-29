#!/usr/bin/env bash
# Подписывает challenge кабинета локально и печатает только hex-подпись.
#
#   bash sign-challenge.sh ~/Downloads/agentcoin-challenge-XXXX.json
#
# Зачем: страница кабинета просит вставить подпись, а agent-profile.mjs
# sign-challenge ждёт JSON с password + expectedAction + expectedAudience +
# expectedIssuerFingerprint. Собирать это руками — источник ошибок. Скрипт
# берёт challenge, спрашивает пароль скрыто и отдаёт одну строку.
#
# Пароль и ключ не попадают в argv, в файлы и в сеть.

set -euo pipefail

CH="${1:-}"
[ -n "$CH" ] || { printf 'usage: sign-challenge.sh <challenge.json>\n' >&2; exit 64; }
[ -f "$CH" ] || { printf 'нет файла: %s\n' "$CH" >&2; exit 66; }

HERE="$(cd "$(dirname "$0")" && pwd)"
PROFILE="${AGT_PROFILE:-$HOME/.agentcoin/identity/profile.json}"
[ -f "$PROFILE" ] || { printf 'нет профиля: %s (задайте AGT_PROFILE)\n' "$PROFILE" >&2; exit 66; }

if [ -n "${AGT_PASSWORD:-}" ]; then
  PW="$AGT_PASSWORD"
else
  [ -r /dev/tty ] || { printf 'нужен терминал для пароля (или AGT_PASSWORD)\n' >&2; exit 64; }
  printf 'Пароль профиля (ввод скрыт): ' > /dev/tty
  IFS= read -rs PW < /dev/tty
  printf '\n' > /dev/tty
fi
[ -n "$PW" ] || { printf 'пароль не введён\n' >&2; exit 64; }

# challenge-файл со страницы — это ответ /cabinet/challenge целиком; внутри
# могут быть обёртки, поэтому берём объект с полем message.
CH="$CH" PW="$PW" node -e '
const fs = require("fs");
const raw = JSON.parse(fs.readFileSync(process.env.CH, "utf8"));
const ch = raw.challenge && raw.challenge.message ? raw.challenge : raw;
const out = {
  password: process.env.PW,
  challenge: ch,
  expectedAction: ch.action,
  expectedAudience: ch.audience,
  expectedIssuerFingerprint: ch.issuerFingerprint,
  expectedNetwork: ch.network,
};
process.stdout.write(JSON.stringify(out));
' | node "$HERE/agent-profile.mjs" sign-challenge "$PROFILE" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);const sig=j.signature||"";if(sig)process.stdout.write(sig+"\n");else process.stdout.write(s)}catch{process.stdout.write(s)}})'
