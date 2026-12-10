import { Injectable } from '@nestjs/common';

import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';

/**
 * Ключ advisory-блокировки истории курсов. Регистрация новой версии берёт её эксклюзивно
 * (Worker-процессы, стартующие одновременно, регистрируют версии по очереди, §28.2), а расчёт
 * ставки — разделяемо: версия не появляется, пока идёт расчёт по прежней. Строка — чтобы
 * bigint не проходил через JS number.
 */
const REGISTRATION_LOCK_KEY = '7310452998071263001';

/** Базовая валюта: есть в каждой версии с курсом ровно 1 (§7.2, CHECK в БД). */
const BASE_CURRENCY = 'USD';

/** Строка версии snapshot. Курс — text: NUMERIC(20,10) без потери точности (§25.3). */
export interface SnapshotRateRow {
  currency: string;
  rateToUsd: string;
  /** Момент начала действия, ISO 8601 UTC с миллисекундами. */
  effectiveFrom: string;
}

/** Последняя по effective_from версия и её отношение к регистрируемой. */
export interface LatestSnapshot {
  rateConfigVersion: string;
  effectiveFrom: string;
  /** Регистрируемый момент строго позже effective_from этой версии (сравнение в PostgreSQL). */
  candidateIsLater: boolean;
}

/** Ставки, уже рассчитанные с settled_at не раньше момента: их курс выбран по прежним версиям. */
export interface SettledSince {
  count: number;
  /** Самый поздний settled_at среди них, ISO 8601 UTC; null — таких ставок нет. */
  latestSettledAt: string | null;
}

/** Версия, действовавшая на settledAt, и курс валюты в ней (null — валюты в версии нет). */
export interface EffectiveRateRow {
  rateConfigVersion: string;
  rateToUsd: string | null;
}

// Время в ответе — строкой в UTC: не зависит от часового пояса сессии и разбора дат драйвером.
const ISO_UTC = 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"';

/**
 * Доступ к таблице currency_rate_snapshots (§6.6). Таблица только дополняется:
 * у роли Worker нет UPDATE и DELETE, опубликованные версии неизменяемы.
 */
@Injectable()
export class CurrencyRateSnapshotsRepository {
  /**
   * Эксклюзивная блокировка истории курсов до конца транзакции: ждёт завершения начатых
   * расчётов ставок и не пускает новые, пока регистрация не закончится.
   */
  async lockRegistration(tx: TransactionClient): Promise<void> {
    // $executeRaw: результат pg_advisory_xact_lock имеет тип void, читать его не нужно.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REGISTRATION_LOCK_KEY}::bigint)`;
  }

  /**
   * Разделяемая блокировка истории курсов до конца транзакции расчёта ставки: расчёты не
   * мешают друг другу, но новая версия не регистрируется между выбором курса и COMMIT.
   */
  async lockForRateLookup(tx: TransactionClient): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${REGISTRATION_LOCK_KEY}::bigint)`;
  }

  /** Строки версии; пустой массив — версия не зарегистрирована. */
  async findVersion(tx: TransactionClient, rateConfigVersion: string): Promise<SnapshotRateRow[]> {
    return tx.$queryRaw<SnapshotRateRow[]>`
      SELECT
        currency,
        rate_to_usd::text AS "rateToUsd",
        to_char(effective_from AT TIME ZONE 'UTC', ${ISO_UTC}) AS "effectiveFrom"
      FROM currency_rate_snapshots
      WHERE rate_config_version = ${rateConfigVersion}
      ORDER BY currency
    `;
  }

  /** Версия с наибольшим effective_from; null — snapshot ещё нет ни одного. */
  async findLatest(tx: TransactionClient, candidate: Date): Promise<LatestSnapshot | null> {
    const rows = await tx.$queryRaw<LatestSnapshot[]>`
      SELECT
        rate_config_version AS "rateConfigVersion",
        to_char(effective_from AT TIME ZONE 'UTC', ${ISO_UTC}) AS "effectiveFrom",
        ${candidate.toISOString()}::timestamptz > effective_from AS "candidateIsLater"
      FROM currency_rate_snapshots
      ORDER BY effective_from DESC, rate_config_version DESC
      LIMIT 1
    `;
    return rows[0] ?? null;
  }

  /** Все валюты версии с одним effective_from — в транзакции вызывающего кода. */
  async insertVersion(
    tx: TransactionClient,
    rateConfigVersion: string,
    effectiveFrom: Date,
    rates: ReadonlyArray<{ currency: string; rateToUsd: string }>,
  ): Promise<void> {
    for (const { currency, rateToUsd } of rates) {
      await tx.$executeRaw`
        INSERT INTO currency_rate_snapshots (rate_config_version, currency, rate_to_usd, effective_from)
        VALUES (
          ${rateConfigVersion},
          ${currency},
          ${rateToUsd}::numeric,
          ${effectiveFrom.toISOString()}::timestamptz
        )
      `;
    }
  }

  /** Ставки, уже рассчитанные с settled_at не раньше указанного момента. */
  async findSettledSince(tx: TransactionClient, since: Date): Promise<SettledSince> {
    const rows = await tx.$queryRaw<SettledSince[]>`
      SELECT
        COUNT(*)::int AS count,
        to_char(MAX(settled_at) AT TIME ZONE 'UTC', ${ISO_UTC}) AS "latestSettledAt"
      FROM bets
      WHERE settled_at >= ${since.toISOString()}::timestamptz
    `;
    return rows[0] ?? { count: 0, latestSettledAt: null };
  }

  /**
   * Курс валюты в версии, действовавшей на settledAt (§28.3): версия — последняя по
   * effective_from <= settledAt. Курс другой версии не подставляется: если в действующей
   * версии нет валюты, rateToUsd = null. Нет ни одной подходящей версии — null.
   */
  async findEffectiveRate(
    tx: TransactionClient,
    currency: string,
    settledAt: Date,
  ): Promise<EffectiveRateRow | null> {
    const rows = await tx.$queryRaw<EffectiveRateRow[]>`
      SELECT
        version.rate_config_version AS "rateConfigVersion",
        rate.rate_to_usd::text AS "rateToUsd"
      FROM (
        SELECT rate_config_version
        FROM currency_rate_snapshots
        WHERE currency = ${BASE_CURRENCY}
          AND effective_from <= ${settledAt.toISOString()}::timestamptz
        ORDER BY effective_from DESC, rate_config_version DESC
        LIMIT 1
      ) AS version
      LEFT JOIN currency_rate_snapshots AS rate
        ON rate.rate_config_version = version.rate_config_version
       AND rate.currency = ${currency}
    `;
    return rows[0] ?? null;
  }
}
