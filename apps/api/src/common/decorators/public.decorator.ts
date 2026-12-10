import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'iam:isPublic';

/**
 * Endpoint доступен без access JWT (регистрация, вход, refresh, logout по cookie).
 * Все остальные маршруты /api требуют JWT: глобальный JwtAuthGuard защищает их по умолчанию.
 */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC_KEY, true);
