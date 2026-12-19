# Клиент оплаты x402 для локальной песочницы.
# В образе только x402-pay.mjs, keccak256.mjs и обёртка для учебного ключа.
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY tools/x402-pay.mjs tools/keccak256.mjs tools/
COPY deploy/economy/x402-sandbox/pay-client.sh /usr/local/bin/agentcoin-pay
RUN chmod 755 /usr/local/bin/agentcoin-pay && chown -R node:node /app
USER node
ENTRYPOINT ["/usr/local/bin/agentcoin-pay"]
