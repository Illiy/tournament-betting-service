import type { BetEvent } from './bet-event.interface';

/** Итог применения события. */
export type HandlerOutcome =
  /** Бизнес-эффект зафиксирован в PostgreSQL (COMMIT выполнен). */
  | 'processed'
  /** eventId уже зарегистрирован в processed_events: эффект был зафиксирован раньше. */
  | 'duplicate';

export interface HandlerResult {
  outcome: HandlerOutcome;
}

/** Бизнес-обработчик события: consumer только получает и валидирует сообщение (§4.1). */
export interface BetEventHandler<TEvent extends BetEvent> {
  handle(event: TEvent): Promise<HandlerResult>;
}
