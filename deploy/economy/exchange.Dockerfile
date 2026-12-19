# Обмен AGT <-> BTC и котировки USDC/WETH в dry-run.
# В образ попадают только скрипты обмена; ключи пользователя не копируются.
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
RUN npm install --no-save --no-package-lock --ignore-scripts \
      @noble/secp256k1@1.7.1 @noble/hashes@1.3.2 ethers@6.17.0
COPY core.mjs vclock.mjs ./
COPY bridge/btc.mjs bridge/
COPY bridge/scripts/swap.mjs bridge/scripts/sats-swap.mjs bridge/scripts/htlc-open.mjs bridge/scripts/btc-htlc.mjs bridge/scripts/
COPY tools/agent-trader.mjs tools/
COPY deploy/economy/swap-client.sh /usr/local/bin/agentcoin-swap
COPY deploy/economy/trader-client.sh /usr/local/bin/agentcoin-trader
RUN chmod 755 /usr/local/bin/agentcoin-swap /usr/local/bin/agentcoin-trader && chown -R node:node /app
USER node
CMD ["node", "bridge/scripts/swap.mjs", "quote", "--agt", "100"]
