/**
 * Профиль readiness процесса (§4.1, §22.5):
 * - api — HTTP API: PostgreSQL; RabbitMQ (соединение публикации и топология) — только справочно:
 *   сообщения API не потребляет, рейтинг работает и без брокера;
 * - worker — обработка событий: PostgreSQL, соединение RabbitMQ и активная подписка consumer.
 */
export type HealthProfile = 'api' | 'worker';

/** Токен профиля readiness: задаёт HealthModule.forApi() / HealthModule.forWorker(). */
export const HEALTH_PROFILE = Symbol('HEALTH_PROFILE');
