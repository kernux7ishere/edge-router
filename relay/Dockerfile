FROM node:20-alpine

WORKDIR /app
COPY server.mjs ./server.mjs

ENV PORT=8787
EXPOSE 8787

USER node
CMD ["node", "server.mjs"]
