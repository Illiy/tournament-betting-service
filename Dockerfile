# syntax=docker/dockerfile:1.7
#
# Сборка Tournament Betting Service.
#   runtime  — образ приложения (docker compose: сервис app)
#   migrator — однократное применение миграций Prisma (docker compose: сервис migrate)

ARG NODE_IMAGE=node:22.24.0-alpine3.25

# Зависимости (включая dev) и сгенерированный Prisma Client.
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
ENV CHECKPOINT_DISABLE=1
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
# postinstall выполняет `prisma generate`.
RUN npm ci --no-audit --no-fund

# Компиляция TypeScript (сгенерированный Prisma Client компилируется вместе с кодом).
FROM deps AS build
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build

# Только production-зависимости. Prisma CLI и TypeScript в lock-файле помечены как
# devOptional (dev-зависимости и одновременно необязательные peer @prisma/client),
# поэтому исключаются вместе с optional; единственная прочая optional-зависимость —
# pg-cloudflare (нужна только в Cloudflare Workers).
FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund

# Prisma CLI со всеми его зависимостями — и только они: без TypeScript, тестов и линтеров.
# Список пакетов берётся из установленного по lock-файлу дерева (npm query), версии те же.
FROM deps AS migrator-modules
RUN npm query '#prisma, #prisma *' \
      | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => { for (const l of new Set(JSON.parse(s).map((p) => p.location))) console.log(l); })' \
      > /tmp/prisma-cli-packages.txt \
    && mkdir /migrator \
    && tar -cf - -T /tmp/prisma-cli-packages.txt | tar -xf - -C /migrator

# Применение миграций: только Prisma CLI, схема, конфигурация и миграции.
FROM ${NODE_IMAGE} AS migrator
WORKDIR /app
ENV CHECKPOINT_DISABLE=1
COPY --from=migrator-modules /migrator/node_modules ./node_modules
COPY package.json prisma.config.ts ./
COPY prisma ./prisma
COPY src/infrastructure/database/migrations ./src/infrastructure/database/migrations
USER node
CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]

# Образ приложения: только production-зависимости и скомпилированный код.
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps --chown=node:node /app/package.json ./package.json
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
USER node
# 3000 — HTTP API и health checks; 9464 — /metrics только для Prometheus.
EXPOSE 3000 9464
CMD ["node", "dist/src/main.js"]
