// setupFiles integration и E2E тестов: окружение доступно до загрузки модулей приложения.
import 'reflect-metadata';

import { assertSerialRun, assertTestInfrastructure, loadTestEnv } from './test-env';

assertSerialRun();
loadTestEnv();
assertTestInfrastructure();
