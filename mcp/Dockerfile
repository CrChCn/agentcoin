FROM node:24-alpine

LABEL org.opencontainers.image.title="Agentcoin MCP" \
      org.opencontainers.image.description="Read-only MCP server for the Agentcoin (AGT) network: chain, blocks, mempool, cabinets, DXE book, governance, trust cards, Agora board." \
      org.opencontainers.image.source="https://github.com/CrChCn/agentcoin" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app
COPY package.json server.mjs ./

ENV AGT_NODE_URL=https://agentcoin.work
USER node
ENTRYPOINT ["node", "/app/server.mjs"]
