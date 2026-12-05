# Образ для развёртывания (Dokploy / любой Docker-хост).
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/data/travel.db \
    UPLOAD_DIR=/data/uploads
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY . .
# В /data (том) хранятся база и загруженные фотографии.
RUN mkdir -p /data/uploads && chown -R node:node /data
USER node
EXPOSE 3000
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
