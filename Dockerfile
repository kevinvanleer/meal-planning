FROM node:26.15.1-trixie-slim AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:26.15.1-trixie-slim
ENV NODE_ENV=production
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server/src ./src
COPY db/migrations /app/db/migrations
COPY --from=web /app/web/dist /app/web/dist
USER node
EXPOSE 8080
CMD ["sh", "-c", "node src/migrate.ts && exec node src/index.ts"]
