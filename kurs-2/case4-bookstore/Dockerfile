# Образ для развёртывания (Dokploy / любой Docker-хост).
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/data/bookstore.db
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY . .
# Каталог /data монтируется как том, чтобы база не терялась при пересборке.
RUN mkdir -p /data && chown -R node:node /data
USER node
EXPOSE 3000
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
