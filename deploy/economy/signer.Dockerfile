# Кошелёк только для локальной подписи challenge из кабинета.
# В образ попадают только core.mjs, vclock.mjs и tools/cabinet-sign.mjs.
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY core.mjs vclock.mjs ./
COPY tools/cabinet-sign.mjs tools/
USER node
CMD ["node", "tools/cabinet-sign.mjs"]
