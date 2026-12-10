import { randomBytes } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { type Algorithm, hash, type Options, verify } from '@node-rs/argon2';

/**
 * Argon2id. Algorithm в типах @node-rs/argon2 — ambient const enum, который при
 * isolatedModules нельзя прочитать как значение: 2 — Argon2id (см. index.d.ts пакета).
 */
const ARGON2ID = 2 as Algorithm;

/**
 * Параметры Argon2id — минимальная рекомендация OWASP Password Storage Cheat Sheet:
 * m = 19 MiB, t = 2, p = 1 (§23.9). Соль генерирует библиотека (16 байт).
 */
export const ARGON2_OPTIONS: Readonly<Options> = {
  algorithm: ARGON2ID,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
};

/** Хеширование и проверка паролей (§23.9). Пароль не логируется и не хранится. */
@Injectable()
export class PasswordHasher {
  private dummyHash?: Promise<string>;

  hash(password: string): Promise<string> {
    return hash(password, ARGON2_OPTIONS);
  }

  /** false и для неверного пароля, и для повреждённого hash: исключение наружу не уходит. */
  async verify(passwordHash: string, password: string): Promise<boolean> {
    try {
      return await verify(passwordHash, password);
    } catch {
      return false;
    }
  }

  /**
   * Проверка против случайного hash для несуществующего email: время ответа входа не выдаёт,
   * зарегистрирован ли адрес (§23.9, нейтральная ошибка).
   */
  async verifyDummy(password: string): Promise<void> {
    this.dummyHash ??= this.hash(randomBytes(32).toString('base64url'));
    await this.verify(await this.dummyHash, password);
  }
}
