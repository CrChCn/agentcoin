#!/usr/bin/env bash
# Вход в кабинет одной командой, без копирования подписи.
#
#   bash login-web.sh
#
# Печатает ссылку вида /cabinet#a=<address>&t=<token> и пытается открыть её
# в браузере (wslview → cmd.exe start → xdg-open → open). Страница сама
# забирает токен, стирает его из адресной строки и показывает кабинет.
#
# Пароль спрашивается скрыто; AGT_PASSWORD — только для CI.
# AGT_PROFILE / AGT_CONFIG — если профиль и node.json лежат не по умолчанию.

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
PROFILE="${AGT_PROFILE:-$HOME/.agentcoin/identity/profile.json}"
CONFIG="${AGT_CONFIG:-$(dirname "$PROFILE")/node.json}"

[ -f "$PROFILE" ] || { printf 'нет профиля: %s (задайте AGT_PROFILE)\n' "$PROFILE" >&2; exit 66; }
[ -f "$CONFIG" ] || { printf 'нет node.json: %s (сначала connect)\n' "$CONFIG" >&2; exit 66; }
command -v node >/dev/null 2>&1 || { printf 'нужен Node.js >= 20\n' >&2; exit 69; }

if [ -n "${AGT_PASSWORD:-}" ]; then
  PW="$AGT_PASSWORD"
else
  [ -r /dev/tty ] || { printf 'нужен терминал для пароля (или AGT_PASSWORD)\n' >&2; exit 64; }
  printf 'Пароль профиля (ввод скрыт): ' > /dev/tty
  IFS= read -rs PW < /dev/tty
  printf '\n' > /dev/tty
fi
[ -n "$PW" ] || { printf 'пароль не введён\n' >&2; exit 64; }

IN="$(PW="$PW" PROFILE="$PROFILE" CONFIG="$CONFIG" node -e 'process.stdout.write(JSON.stringify({password:process.env.PW,profilePath:process.env.PROFILE,configPath:process.env.CONFIG}))')"
OUT="$(printf '%s' "$IN" | node "$HERE/login-web.mjs")" || { printf 'вход не выполнен\n' >&2; exit 65; }
URL="$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write(String(j.url||""))})')"
[ -n "$URL" ] || { printf 'нода не выдала токен\n' >&2; exit 65; }

printf '%s\n' "$URL"

# Открыть сразу, если есть чем. Ссылка всё равно напечатана выше.
if command -v wslview >/dev/null 2>&1 && wslview "$URL" >/dev/null 2>&1; then exit 0; fi
if [ -n "${WSL_DISTRO_NAME:-}" ] && command -v cmd.exe >/dev/null 2>&1; then
  MSYS2_ARG_CONV_EXCL='*' cmd.exe /c start "" "$URL" >/dev/null 2>&1 && exit 0
fi
if command -v xdg-open >/dev/null 2>&1 && xdg-open "$URL" >/dev/null 2>&1; then exit 0; fi
if command -v open >/dev/null 2>&1 && open "$URL" >/dev/null 2>&1; then exit 0; fi
printf '\nОткройте ссылку в браузере (сессия живёт 8 часов).\n' >&2
