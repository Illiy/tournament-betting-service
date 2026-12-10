import type { TransactionClient } from '../../apps/api/src/infrastructure/database/transaction-runner.service';
import { BetsRepository } from '../../apps/api/src/modules/bets/bets.repository';
import type { BetEntity } from '../../apps/api/src/modules/bets/entities/bet.entity';
import { PlayerScoresRepository } from '../../apps/api/src/modules/bets/player-scores.repository';
import {
  type NewLedgerEntry,
  ScoreLedgerRepository,
} from '../../apps/api/src/modules/bets/score-ledger.repository';
import {
  type InboxEntry,
  ProcessedEventsRepository,
} from '../../apps/api/src/modules/events/processed-events.repository';

/*
 * Тестовые failpoints (§21.11): подклассы настоящих репозиториев, которые подменяются
 * через DI только в тестах. В production-коде точек искусственного отказа нет.
 */

/**
 * Настоящая ошибка PostgreSQL на текущем шаге транзакции (деление на ноль, SQLSTATE 22012):
 * PostgreSQL прерывает транзакцию так же, как при любой другой ошибке SQL.
 */
export async function raiseDatabaseError(tx: TransactionClient): Promise<never> {
  await tx.$executeRawUnsafe('SELECT 1 / 0');
  throw new Error('failpoint: SELECT 1 / 0 did not fail');
}

/** Ошибка сразу после регистрации события в processed_events. */
export class FailAfterClaimRepository extends ProcessedEventsRepository {
  override async claim(tx: TransactionClient, entry: InboxEntry): Promise<boolean> {
    const claimed = await super.claim(tx, entry);
    if (claimed) {
      await raiseDatabaseError(tx);
    }
    return claimed;
  }
}

/** Ошибка после вставки записи в score_ledger. */
export class FailAfterLedgerInsertRepository extends ScoreLedgerRepository {
  override async insert(tx: TransactionClient, entry: NewLedgerEntry): Promise<void> {
    await super.insert(tx, entry);
    await raiseDatabaseError(tx);
  }
}

/**
 * Ошибка самого обновления player_scores: upsert с суммой, которая нарушает
 * CHECK (total_score >= 0) — PostgreSQL отклоняет именно этот запрос (SQLSTATE 23514).
 */
export class FailingCreditRepository extends PlayerScoresRepository {
  override async credit(tx: TransactionClient, playerId: string): Promise<void> {
    await super.credit(tx, playerId, '-99999999999999.999999');
  }
}

/**
 * Удержание транзакции на определённом шаге: транзакция взяла блокировку и ждёт
 * release(), не завершаясь. Так тест запускает конкурирующую транзакцию, пока
 * блокировка гарантированно взята, и отпускает её только когда конкурент ждёт.
 */
export class LockHold {
  /** Разрешается, когда удерживающая транзакция дошла до точки удержания. */
  readonly taken: Promise<void>;
  private markTaken!: () => void;
  private readonly released: Promise<void>;
  private markReleased!: () => void;

  constructor() {
    this.taken = new Promise((resolve) => {
      this.markTaken = resolve;
    });
    this.released = new Promise((resolve) => {
      this.markReleased = resolve;
    });
  }

  /** Вызывается внутри транзакции после взятия блокировки. */
  async hold(): Promise<void> {
    this.markTaken();
    await this.released;
  }

  release(): void {
    this.markReleased();
  }
}

/**
 * Ждёт, пока удерживающая транзакция возьмёт блокировку. Если операция завершилась
 * раньше (например, с ошибкой), тест падает сразу, а не по таймауту.
 */
export async function lockTaken(hold: LockHold, operation: Promise<unknown>): Promise<void> {
  await Promise.race([
    hold.taken,
    operation.then(
      () => {
        throw new Error('The operation finished before taking the lock');
      },
      (error: unknown) => {
        throw new Error(`The operation failed before taking the lock: ${String(error)}`);
      },
    ),
  ]);
}

/** Следующий SELECT ... FOR UPDATE ставки удерживает блокировку строки до hold.release(). */
export class PausingBetsRepository extends BetsRepository {
  private next?: LockHold;

  holdNextLock(): LockHold {
    const hold = new LockHold();
    this.next = hold;
    return hold;
  }

  override async findByIdForUpdate(
    tx: TransactionClient,
    betId: string,
  ): Promise<BetEntity | null> {
    const bet = await super.findByIdForUpdate(tx, betId);
    const hold = this.next;
    if (hold) {
      this.next = undefined;
      await hold.hold();
    }
    return bet;
  }
}

/** Следующее начисление удерживает строку счёта игрока (уже изменённую) до hold.release(). */
export class PausingPlayerScoresRepository extends PlayerScoresRepository {
  private next?: LockHold;

  holdNextCredit(): LockHold {
    const hold = new LockHold();
    this.next = hold;
    return hold;
  }

  override async credit(tx: TransactionClient, playerId: string, amount: string): Promise<void> {
    await super.credit(tx, playerId, amount);
    const hold = this.next;
    if (hold) {
      this.next = undefined;
      await hold.hold();
    }
  }
}

/**
 * Все начисления ждут release(): транзакции открыты, сообщения в обработке и не подтверждены.
 * Так тест начинает остановку процесса, точно зная, сколько сообщений в полёте (§22.4).
 */
export class HoldingPlayerScoresRepository extends PlayerScoresRepository {
  private readonly gate = new LockHold();
  /** Сколько начислений сейчас ждут release(). */
  waiting = 0;

  release(): void {
    this.gate.release();
  }

  override async credit(tx: TransactionClient, playerId: string, amount: string): Promise<void> {
    this.waiting += 1;
    try {
      await this.gate.hold();
    } finally {
      this.waiting -= 1;
    }
    await super.credit(tx, playerId, amount);
  }
}
