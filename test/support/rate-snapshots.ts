import { loadAppConfig } from '../../apps/api/src/config/configuration';
import type { PrismaService } from '../../apps/api/src/infrastructure/database/prisma.service';
import { rateConfigVersion } from '../../apps/api/src/modules/scoring/rate-config-version';

/**
 * Версия snapshot курсов из .env.test (§28.2): её регистрирует каждый тестовый контекст
 * и Worker при старте. resetDatabase таблицу snapshots не очищает.
 */
export function defaultRateConfigVersion(env: NodeJS.ProcessEnv = process.env): string {
  const config = loadAppConfig(env, 'worker');
  return rateConfigVersion(config.currencyRates, config.currencyRatesEffectiveFrom);
}

/**
 * Удаляет версии курсов, которые тест зарегистрировал с другой конфигурацией
 * (CURRENCY_RATES_USD / CURRENCY_RATES_EFFECTIVE_FROM), и оставляет версию из .env.test.
 *
 * В приложении snapshots неизменяемы (у роли Worker нет DELETE); удалять их может только
 * владелец схемы в тестовой базе. Без очистки следующие тесты рассчитывали бы ставки с
 * settledAt после effective_from тестовой версии по её курсам, а не по курсам .env.test.
 */
export async function removeTestRateSnapshots(prisma: PrismaService): Promise<void> {
  await prisma.$executeRaw`
    DELETE FROM currency_rate_snapshots WHERE rate_config_version <> ${defaultRateConfigVersion()}
  `;
}
