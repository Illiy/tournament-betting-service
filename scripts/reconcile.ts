/**
 * Сверка журнала очков с проекцией рейтинга и ставками (§32).
 *
 *   pnpm reconcile                                   # dry-run: отчёт, данные не меняются
 *   pnpm reconcile -- --rebuild --confirm \
 *     --reason "fix after incident #12" --actor ops@example.com \
 *     --backup backups/tournament_betting-20261210T120000Z.dump [--player <uuid> ...]
 *
 * Rebuild пересчитывает player_scores из score_ledger под advisory lock и блокировкой таблицы
 * (параллельные начисления ждут), пишет admin_audit_log и повторяет сверку. Журнал не меняется.
 * Сначала выполните dry-run и сделайте backup (scripts/backup.sh).
 * В Docker Compose rebuild запускается в контейнере worker: у его роли БД есть UPDATE player_scores.
 *   docker compose exec worker node apps/api/dist/scripts/reconcile.js [опции]
 * Отчёт печатается в stdout в виде JSON; код выхода 2 — найдены расхождения (dry-run).
 */

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import {
  CliLogModule,
  parseCliArgs,
  runCli,
  useCliLogLevel,
} from '../apps/api/src/common/utils/cli.util';
import { configModuleOptions } from '../apps/api/src/config/configuration';
import { PrismaService } from '../apps/api/src/infrastructure/database/prisma.service';
import { LoggerModule } from '../apps/api/src/infrastructure/logger/logger.module';
import { ReconciliationService } from '../apps/api/src/modules/reconciliation/reconciliation.service';

useCliLogLevel();

@Module({
  imports: [ConfigModule.forRoot(configModuleOptions('cli')), CliLogModule, LoggerModule.forRoot()],
  providers: [PrismaService, ReconciliationService],
})
class ReconcileModule {}

const { values } = parseCliArgs({
  options: {
    rebuild: { type: 'boolean', default: false },
    confirm: { type: 'boolean', default: false },
    reason: { type: 'string' },
    actor: { type: 'string' },
    backup: { type: 'string' },
    player: { type: 'string', multiple: true },
  },
  strict: true,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

void runCli(ReconcileModule, async (app) => {
  const service = app.get(ReconciliationService);
  if (!values.rebuild) {
    const report = await service.check();
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.consistent) {
      process.exitCode = 2;
    }
    return;
  }

  if (!values.confirm) {
    throw new Error(
      '--rebuild changes player_scores: add --confirm after reviewing the dry-run report',
    );
  }
  if (!values.reason || !values.actor || !values.backup) {
    throw new Error('--rebuild requires --reason, --actor and --backup');
  }
  const players = (values.player ?? []).map((id) => id.toLowerCase());
  for (const id of players) {
    if (!UUID.test(id)) {
      throw new Error(`--player must be a UUID, got "${id}"`);
    }
  }
  const result = await service.rebuild({
    actor: values.actor,
    reason: values.reason,
    backup: values.backup,
    players,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.after.consistent) {
    process.exitCode = 2;
  }
});
