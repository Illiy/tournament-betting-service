# syntax=docker/dockerfile:1.7
#
# Сборка backend Tournament Betting Service (монорепо pnpm, §4).
#   runtime  — один образ для двух процессов (docker compose: сервисы api и worker):
#                API    — node apps/api/dist/apps/api/src/main.js (по умолчанию)
#                Worker — node apps/worker/dist/apps/worker/src/main.js
#                CLI    — node apps/api/dist/scripts/<name>.js
#   migrator — однократное применение миграций Prisma (docker compose: сервис migrate)
#
# Контекст сборки — корень проекта: docker build -f infrastructure/docker/backend.Dockerfile .

ARG NODE_IMAGE=node:22.24.0-alpine3.25

# pnpm той версии, что указана в package.json (packageManager), через corepack.
FROM ${NODE_IMAGE} AS base
ENV CHECKPOINT_DISABLE=1 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
COPY package.json ./
RUN corepack enable && corepack install

# Все зависимости (включая dev) по lock-файлу и сгенерированный Prisma Client:
# postinstall корневого package.json выполняет `prisma generate`.
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml .npmrc prisma.config.ts ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/worker/package.json ./apps/worker/package.json
COPY prisma ./prisma
RUN pnpm install --frozen-lockfile

# Компиляция обоих приложений (сгенерированный Prisma Client компилируется вместе с кодом):
# apps/api/dist (API и CLI-скрипты) и apps/worker/dist (Worker).
FROM deps AS build
COPY tsconfig.json ./
COPY apps ./apps
COPY scripts ./scripts
RUN pnpm build

# Только production-зависимости: без Prisma CLI, TypeScript, Jest и линтеров. Скрипты пакетов
# не нужны: Prisma Client уже сгенерирован и скомпилирован в dist.
# `pnpm install --prod` ставит и необязательные peer-зависимости, разрешённые из корневых
# devDependencies: у @prisma/client это prisma (CLI с Prisma Studio и React) и typescript.
# prune-runtime-modules.mjs оставляет только пакеты, достижимые из зависимостей apps/api и
# apps/worker, и проверяет, что prisma и typescript в образ не попали (DEC-075).
FROM base AS prod-deps
COPY pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/worker/package.json ./apps/worker/package.json
COPY infrastructure/docker/prune-runtime-modules.mjs /tmp/prune-runtime-modules.mjs
RUN pnpm install --prod --frozen-lockfile --ignore-scripts \
    && node /tmp/prune-runtime-modules.mjs /app apps/api apps/worker --forbid prisma,typescript

# Prisma CLI со всеми его зависимостями — и только они: без TypeScript, тестов и линтеров.
# Список пакетов берётся из установленного по lock-файлу дерева (npm query понимает
# плоский node_modules, который создаёт pnpm с node-linker=hoisted), версии те же. Файлы
# копируются содержимым: pnpm связывает одинаковые файлы жёсткими ссылками со своим хранилищем.
FROM deps AS migrator-modules
RUN npm query '#prisma, #prisma *' > /tmp/prisma-cli-packages.json \
    && node -e ' \
      const fs = require("node:fs"); \
      const path = require("node:path"); \
      const packages = JSON.parse(fs.readFileSync("/tmp/prisma-cli-packages.json", "utf8")); \
      for (const location of new Set(packages.map((p) => p.location))) { \
        fs.cpSync(location, path.join("/migrator", location), { recursive: true, verbatimSymlinks: true }); \
      }'

# Применение миграций владельцем схемы: только Prisma CLI, схема, конфигурация и миграции.
FROM ${NODE_IMAGE} AS migrator
WORKDIR /app
ENV CHECKPOINT_DISABLE=1
COPY --from=migrator-modules /migrator/node_modules ./node_modules
COPY package.json prisma.config.ts ./
COPY prisma/schema.prisma ./prisma/schema.prisma
COPY prisma/migrations ./prisma/migrations
USER node
CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]

# Образ API и Worker: production-зависимости и скомпилированный код обоих приложений.
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps --chown=node:node /app/package.json ./package.json
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/apps/api/package.json ./apps/api/package.json
COPY --from=build --chown=node:node /app/apps/api/dist ./apps/api/dist
COPY --from=build --chown=node:node /app/apps/worker/package.json ./apps/worker/package.json
COPY --from=build --chown=node:node /app/apps/worker/dist ./apps/worker/dist
USER node
# 3000 — HTTP API (API). Внутренние порты не публикуются: health Worker-а — 3002,
# /metrics для Prometheus — 9464 (API) и 9465 (Worker).
EXPOSE 3000
CMD ["node", "apps/api/dist/apps/api/src/main.js"]
