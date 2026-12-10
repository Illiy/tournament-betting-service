import { Injectable } from '@nestjs/common';

import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';

/**
 * Проверка игрока события (§26.2, §27.3): playerId должен принадлежать зарегистрированному
 * пользователю с ролью PLAYER. Пользователь автоматически не создаётся.
 */
@Injectable()
export class PlayersRepository {
  /**
   * true — пользователь существует и имеет роль PLAYER. BLOCKED-игроки обрабатываются как
   * обычно: политика их исключения не утверждена (§30.1).
   */
  async isPlayer(tx: TransactionClient, playerId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ found: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM users WHERE id = ${playerId}::uuid AND role = 'PLAYER'
      ) AS found
    `;
    return rows[0]?.found === true;
  }
}
