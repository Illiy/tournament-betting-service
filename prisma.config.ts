import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// Prisma 7 не читает .env сам: подхватываем локальный файл, если он есть.
// В контейнере переменные приходят из docker-compose, файла там нет.
if (!process.env.DATABASE_URL && existsSync('.env')) {
  process.loadEnvFile('.env');
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'src/infrastructure/database/migrations',
  },
  datasource: {
    url: process.env.DATABASE_URL ?? '',
  },
});
