#!/usr/bin/env bash
# Готовит ветку для Pull Request в trustwallet/assets.
# Сначала сделай форк на GitHub: https://github.com/trustwallet/assets -> Fork
# Запуск: ./make-pr.sh твой-логин-github
set -euo pipefail

GH_USER="${1:-}"
ADDR="0x4B47F96fD107434c5d047abF92373d1Ae26462E0"
BRANCH="add-wagt-base"
SRC="$(cd "$(dirname "$0")" && pwd)"
WORK="${WORK:-$PWD/../../work/trustwallet-assets}"

if [ -z "$GH_USER" ]; then
  echo "Укажи логин GitHub: ./make-pr.sh логин" >&2
  exit 1
fi

if [ ! -f "$SRC/blockchains/base/assets/$ADDR/logo.png" ]; then
  echo "Нет logo.png в $SRC/blockchains/base/assets/$ADDR" >&2
  exit 1
fi

mkdir -p "$(dirname "$WORK")"
if [ ! -d "$WORK/.git" ]; then
  echo "Клон форка в $WORK ..."
  git clone "https://github.com/$GH_USER/assets.git" "$WORK"
else
  echo "Форк уже склонирован: $WORK"
fi

cd "$WORK"
git fetch origin
git checkout master 2>/dev/null || git checkout main
git pull --ff-only origin "$(git rev-parse --abbrev-ref HEAD)"

mkdir -p "blockchains/base/assets/$ADDR"
cp "$SRC/blockchains/base/assets/$ADDR/logo.png" "blockchains/base/assets/$ADDR/logo.png"
cp "$SRC/blockchains/base/assets/$ADDR/info.json" "blockchains/base/assets/$ADDR/info.json"

git checkout -B "$BRANCH"
git add "blockchains/base/assets/$ADDR"
if git diff --cached --quiet; then
  echo "Нечего коммитить: файлы уже в ветке."
else
  git commit -m "Add Wrapped AGT (wAGT) on Base"
fi
git push -u origin "$BRANCH"

echo
echo "Готово. Открой ссылку и нажми Create pull request:"
echo "https://github.com/trustwallet/assets/compare/master...$GH_USER:assets:$BRANCH?expand=1"
