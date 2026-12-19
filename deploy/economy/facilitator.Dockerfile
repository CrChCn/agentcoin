# Тестовый проверяющий платёж x402 для песочницы.
# Только проверка подписи и возврат фиктивной транзакции; блокчейна нет.
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY tools/keccak256.mjs ./
COPY deploy/economy/x402-sandbox/verify.mjs deploy/economy/x402-sandbox/mock-facilitator.mjs ./
USER node
HEALTHCHECK --interval=5s --timeout=3s --retries=6 \
  CMD wget -q -O /dev/null http://127.0.0.1:4010/health || exit 1
CMD ["node", "mock-facilitator.mjs"]
