import { type DynamicModule, Global, Module } from '@nestjs/common';

import { RabbitMQService } from './rabbitmq.service';
import { RABBITMQ_TOPOLOGY_MODE, type TopologyMode } from './rabbitmq.topology';

/**
 * Соединение с RabbitMQ процесса. Режим топологии задаёт процесс, а не конфигурация (§31.4):
 *   RabbitMQModule.forWorker() — Worker объявляет exchanges, очереди и привязки (declare);
 *   RabbitMQModule.forApi()    — API только проверяет их пассивно и публикует (verify);
 *   RabbitMQModule.forCli()    — CLI-скрипты (publish, seed, dlq:redrive): как API (verify).
 * Импорт без вызова (`RabbitMQModule`) равен forApi(): без права configure объявлять нечего.
 * Права пользователей RabbitMQ — infrastructure/rabbitmq/permissions.json.
 */
@Global()
@Module({
  providers: [
    RabbitMQService,
    { provide: RABBITMQ_TOPOLOGY_MODE, useValue: 'verify' satisfies TopologyMode },
  ],
  exports: [RabbitMQService],
})
export class RabbitMQModule {
  static forApi(): DynamicModule {
    return RabbitMQModule.withTopology('verify');
  }

  static forWorker(): DynamicModule {
    return RabbitMQModule.withTopology('declare');
  }

  static forCli(): DynamicModule {
    return RabbitMQModule.withTopology('verify');
  }

  private static withTopology(mode: TopologyMode): DynamicModule {
    // Провайдер динамического модуля заменяет одноимённый провайдер из @Module().
    return {
      module: RabbitMQModule,
      providers: [{ provide: RABBITMQ_TOPOLOGY_MODE, useValue: mode }],
    };
  }
}
