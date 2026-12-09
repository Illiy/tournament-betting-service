// setupFiles integration и E2E тестов: окружение доступно до загрузки модулей приложения.
import 'reflect-metadata';

import { assertTestInfrastructure, loadTestEnv } from './test-env';

loadTestEnv();
assertTestInfrastructure();
