import { Injectable } from '@nestjs/common';

import type { Prisma } from '../../infrastructure/database/generated/prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';

/** Исполнитель CLI-команды: в admin_audit_log.actor без actor_id (§31.2). */
export const CLI_ACTOR = 'cli';

/** Действия администратора; значения стабильны — по ним ищут записи журнала. */
export const AuditAction = {
  USER_BLOCK: 'user.block',
  USER_UNBLOCK: 'user.unblock',
  USER_CREATE_ADMIN: 'user.create_admin',
  DEV_TOOLS_PUBLISH: 'dev_tools.publish',
  DEV_TOOLS_PUBLISH_BATCH: 'dev_tools.publish_batch',
} as const;
export type AuditAction = (typeof AuditAction)[keyof typeof AuditAction];

const MAX_REASON_LENGTH = 500;
const MAX_TARGET_LENGTH = 255;
const MAX_REQUEST_ID_LENGTH = 128;

export interface AuditEntry {
  /** users.id администратора; null — действие CLI. */
  actorId: string | null;
  /** Email администратора или CLI_ACTOR. */
  actor: string;
  action: AuditAction;
  target?: string | null;
  reason?: string | null;
  requestId?: string | null;
  /** Сводка действия без секретов и персональных данных. */
  details?: Prisma.InputJsonValue;
}

/**
 * Журнал действий администратора (§31.2): actorId, actor, action, target, reason, requestId,
 * время. Таблица только дополняется (UPDATE/DELETE не выданы ролям приложения).
 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  /** Записывает действие; с `tx` — в той же транзакции, что и само действие. */
  async record(entry: AuditEntry, tx?: TransactionClient): Promise<void> {
    const client = tx ?? this.prisma.api;
    await client.adminAuditLog.create({
      data: {
        actorId: entry.actorId,
        actor: entry.actor.slice(0, 320),
        action: entry.action,
        target: entry.target?.slice(0, MAX_TARGET_LENGTH) ?? null,
        reason: entry.reason?.slice(0, MAX_REASON_LENGTH) ?? null,
        requestId: entry.requestId?.slice(0, MAX_REQUEST_ID_LENGTH) ?? null,
        details: entry.details,
      },
    });
  }
}
