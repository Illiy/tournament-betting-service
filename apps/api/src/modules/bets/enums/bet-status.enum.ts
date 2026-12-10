/**
 * Состояние ставки (§6.1). PENDING существует только внутри транзакции settlement:
 * запись создаётся в PENDING и в той же транзакции переводится в SETTLED (§21.3).
 */
export enum BetStatus {
  PENDING = 'PENDING',
  SETTLED = 'SETTLED',
  ROLLED_BACK = 'ROLLED_BACK',
}
