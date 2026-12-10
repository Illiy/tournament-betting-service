/**
 * Создание администратора (§23.3.2, §31.2). Администратор создаётся только этой командой:
 * HTTP-регистрация даёт только роль PLAYER. Строка рейтинга (player_scores) не создаётся —
 * администратор в рейтинге не участвует. Действие записывается в admin_audit_log (actor 'cli').
 *
 * Пароль не передаётся аргументом командной строки (он виден в ps и истории shell):
 *
 *   ADMIN_PASSWORD='<пароль>' pnpm create-admin -- --email admin@example.com
 *   printf '%s\n' "$PASSWORD" | pnpm create-admin -- --email admin@example.com
 *   pnpm create-admin -- --email admin@example.com          # спросит пароль без эха (TTY)
 *
 * В Docker Compose — в контейнере api (роль БД API может вставлять users и admin_audit_log):
 *   docker compose exec -e ADMIN_PASSWORD api node apps/api/dist/scripts/create-admin.js \
 *     --email admin@example.com
 *
 * В stdout печатается JSON {id, email, role}; ни пароль, ни хеш не выводятся.
 */
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { isEmail } from 'class-validator';

import {
  CliLogModule,
  parseCliArgs,
  runCli,
  useCliLogLevel,
} from '../apps/api/src/common/utils/cli.util';
import { configModuleOptions } from '../apps/api/src/config/configuration';
import { sqlStateOf } from '../apps/api/src/infrastructure/database/database-errors';
import { PrismaService } from '../apps/api/src/infrastructure/database/prisma.service';
import { LoggerModule } from '../apps/api/src/infrastructure/logger/logger.module';
import { AuditAction, AuditService, CLI_ACTOR } from '../apps/api/src/modules/audit/audit.service';
import { PasswordHasher } from '../apps/api/src/modules/auth/password-hasher.service';
import { IamTransactions } from '../apps/api/src/modules/users/iam-transactions.service';
import { UsersRepository } from '../apps/api/src/modules/users/users.repository';
import {
  EMAIL_MAX_LENGTH,
  normalizeEmail,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from '../apps/api/src/modules/users/user.types';

// Результат CLI печатается в stdout, логи идут в stderr (CliLogModule).
useCliLogLevel();

/** Сколько байт пароля читать из stdin: длиннее пароль быть не может. */
const STDIN_LIMIT_BYTES = 4096;
const UNIQUE_VIOLATION = '23505';

const { values } = parseCliArgs({
  options: {
    email: { type: 'string' },
  },
});

/** Пароль из ADMIN_PASSWORD, иначе из stdin (TTY — без эха). */
async function readPassword(): Promise<string> {
  const fromEnv = process.env.ADMIN_PASSWORD;
  if (fromEnv !== undefined && fromEnv !== '') {
    return fromEnv;
  }
  return process.stdin.isTTY ? readHiddenLine() : readPipedLine();
}

function readHiddenLine(): Promise<string> {
  const stdin = process.stdin;
  process.stderr.write('Admin password: ');
  return new Promise((resolve, reject) => {
    let value = '';
    const cleanup = (): void => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
    };
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          cleanup();
          resolve(value);
          return;
        }
        if (char === '\u0003' || char === '\u0004') {
          cleanup();
          reject(new Error('Cancelled'));
          return;
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
        } else if (value.length <= PASSWORD_MAX_LENGTH) {
          value += char;
        }
      }
    };
    stdin.setEncoding('utf8');
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

async function readPipedLine(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > STDIN_LIMIT_BYTES) {
      throw new Error('Password from stdin is too long');
    }
    chunks.push(buffer);
  }
  // Только первая строка; перевод строки в конце — не часть пароля.
  return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0] ?? '';
}

function validateInput(rawEmail: string | undefined, password: string): string {
  if (rawEmail === undefined) {
    throw new Error('--email is required');
  }
  const email = normalizeEmail(rawEmail);
  if (email.length > EMAIL_MAX_LENGTH || !isEmail(email, { require_tld: true })) {
    throw new Error('--email must be a valid email address');
  }
  if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
    throw new Error(
      `Password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters long`,
    );
  }
  return email;
}

@Module({
  imports: [ConfigModule.forRoot(configModuleOptions('cli')), CliLogModule, LoggerModule.forRoot()],
  providers: [PrismaService, IamTransactions, UsersRepository, AuditService, PasswordHasher],
})
class CreateAdminModule {}

void runCli(CreateAdminModule, async (app) => {
  // Проверка аргументов до чтения пароля и до хеширования.
  if (values.email === undefined) {
    throw new Error('--email is required');
  }
  const password = await readPassword();
  const email = validateInput(values.email, password);
  const passwordHash = await app.get(PasswordHasher).hash(password);

  const users = app.get(UsersRepository);
  const audit = app.get(AuditService);
  const user = await app.get(IamTransactions).run(async (tx) => {
    let created;
    try {
      created = await users.insertUser(tx, { email, passwordHash, role: 'ADMIN' });
    } catch (error) {
      if (sqlStateOf(error) === UNIQUE_VIOLATION) {
        throw new Error('Email is already registered', { cause: error });
      }
      throw error;
    }
    await audit.record(
      {
        actorId: null,
        actor: CLI_ACTOR,
        action: AuditAction.USER_CREATE_ADMIN,
        target: `user:${created.id}`,
        reason: 'Administrator created with the create-admin CLI',
        details: { role: 'ADMIN' },
      },
      tx,
    );
    return created;
  });

  process.stdout.write(`${JSON.stringify({ id: user.id, email: user.email, role: user.role })}\n`);
});
