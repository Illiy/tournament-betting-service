/** Роли пользователя (§23.3). ADMIN не участвует в рейтинге (§30.1). */
export const USER_ROLES = ['PLAYER', 'ADMIN'] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** Статус аккаунта (§23.12). */
export const USER_STATUSES = ['ACTIVE', 'BLOCKED'] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export function isUserRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (USER_ROLES as readonly string[]).includes(value);
}

/** Пользователь без password_hash: только то, что можно вернуть в API. */
export interface PublicUser {
  id: string;
  email: string;
  role: UserRole;
}

export interface UserProfile extends PublicUser {
  status: UserStatus;
  createdAt: string;
}

/** Запись пользователя для проверки пароля: hash никогда не покидает IAM-сервисы. */
export interface UserCredentials extends PublicUser {
  status: UserStatus;
  passwordHash: string;
}

/** Ограничения пароля (§23.9): только длина, без искусственных правил символов. */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
/** VARCHAR(320) в users.email. */
export const EMAIL_MAX_LENGTH = 320;

/** Нормализация email до сохранения и поиска (§23.3): trim + lowercase. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
