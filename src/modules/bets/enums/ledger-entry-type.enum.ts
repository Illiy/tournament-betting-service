/** Направление записи журнала очков (§6.2): amount всегда положителен. */
export enum LedgerEntryType {
  CREDIT = 'CREDIT',
  DEBIT = 'DEBIT',
}
