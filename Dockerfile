FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production
ENV PORT=4317
ENV DATA_DIR=/app/data

RUN mkdir -p /app/data
VOLUME /app/data
EXPOSE 4317

CMD ["node", "server/index.js"]
