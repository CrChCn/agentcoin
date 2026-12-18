# Обмен AGT <-> BTC в dry-run. В образ попадают только скрипты свопа.
# @noble нужен bridge/btc.mjs для разбора и проверки Bitcoin-части.
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
RUN npm install --no-save --no-package-lock --ignore-scripts \
      @noble/secp256k1@1.7.1 @noble/hashes@1.3.2
COPY core.mjs vclock.mjs ./
COPY bridge/btc.mjs bridge/
COPY bridge/scripts/swap.mjs bridge/scripts/sats-swap.mjs bridge/scripts/htlc-open.mjs bridge/scripts/btc-htlc.mjs bridge/scripts/
USER node
CMD ["node", "bridge/scripts/swap.mjs", "quote", "--agt", "100"]
