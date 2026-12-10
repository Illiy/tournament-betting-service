import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(__dirname, '../../../infrastructure/docker/prune-runtime-modules.mjs');

/** Пишет package.json пакета (каталог создаётся). */
function writePackage(directory: string, manifest: Record<string, unknown>): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest));
}

function prune(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [SCRIPT, root, ...args], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Очистка production-зависимостей рабочего образа (DEC-075): остаётся только то, что достижимо
 * из зависимостей приложений; необязательные peer-зависимости (prisma и typescript у
 * @prisma/client) — нет. Дерево node_modules — как у pnpm с node-linker=hoisted.
 */
describe('prune-runtime-modules', () => {
  let root: string;
  const modules = (...path: string[]) => join(root, 'node_modules', ...path);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'prune-runtime-'));
    writePackage(join(root, 'apps', 'api'), {
      name: 'api',
      dependencies: { '@prisma/client': '1', client: '1' },
    });
    writePackage(join(root, 'apps', 'worker'), {
      name: 'worker',
      dependencies: { api: 'workspace:*' },
    });
    // Пакет рабочего пространства — ссылка, как у pnpm.
    mkdirSync(modules(), { recursive: true });
    symlinkSync(join('..', 'apps', 'api'), modules('api'));

    // @prisma/client: обычная зависимость и необязательные peer-зависимости prisma и typescript.
    writePackage(modules('@prisma', 'client'), {
      name: '@prisma/client',
      dependencies: { '@prisma/client-runtime-utils': '1' },
      peerDependencies: { prisma: '*', typescript: '*' },
      peerDependenciesMeta: { prisma: { optional: true }, typescript: { optional: true } },
    });
    writePackage(modules('@prisma', 'client-runtime-utils'), {
      name: '@prisma/client-runtime-utils',
    });
    writePackage(modules('prisma'), { name: 'prisma', dependencies: { react: '1' } });
    writePackage(modules('react'), { name: 'react' });
    writePackage(modules('typescript'), { name: 'typescript' });

    // client: вложенная версия зависимости, необязательная зависимость и обязательная peer.
    writePackage(modules('client'), {
      name: 'client',
      dependencies: { shared: '2' },
      optionalDependencies: { '@native/linux': '1', '@native/darwin': '1' },
      peerDependencies: { required: '1' },
    });
    writePackage(modules('client', 'node_modules', 'shared'), { name: 'shared', version: '2' });
    writePackage(modules('shared'), { name: 'shared', version: '1' });
    writePackage(modules('@native', 'linux'), { name: '@native/linux' });
    writePackage(modules('required'), { name: 'required' });

    // Ничей пакет с вложенной зависимостью и файлы .bin.
    writePackage(modules('orphan'), { name: 'orphan' });
    writePackage(modules('orphan', 'node_modules', 'inner'), { name: 'inner' });
    mkdirSync(modules('.bin'));
    writeFileSync(modules('.bin', 'prisma'), '');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps what the applications need at runtime and removes the rest', () => {
    const result = prune(root, 'apps/api', 'apps/worker', '--forbid', 'prisma,typescript');

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    for (const kept of [
      ['api'],
      ['@prisma', 'client'],
      ['@prisma', 'client-runtime-utils'],
      ['client'],
      ['client', 'node_modules', 'shared'],
      ['@native', 'linux'],
      ['required'],
    ]) {
      expect(existsSync(modules(...kept))).toBe(true);
    }
    for (const removed of [
      ['prisma'],
      ['typescript'],
      ['react'],
      ['orphan'],
      ['.bin'],
      // Корневая версия shared не нужна: client берёт свою вложенную.
      ['shared'],
    ]) {
      expect(existsSync(modules(...removed))).toBe(false);
    }
    expect(JSON.parse(result.stdout)).toMatchObject({ removed: 5 });
  });

  it('fails when a forbidden package is still reachable', () => {
    writePackage(join(root, 'apps', 'api'), {
      name: 'api',
      dependencies: { '@prisma/client': '1', client: '1', typescript: '6' },
    });

    const result = prune(root, 'apps/api', 'apps/worker', '--forbid', 'prisma,typescript');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Packages must not be in the runtime image: typescript');
  });

  it('fails when a runtime dependency is not installed, before removing anything', () => {
    rmSync(modules('@prisma', 'client-runtime-utils'), { recursive: true });

    const result = prune(root, 'apps/api', 'apps/worker');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Runtime dependencies are not installed: @prisma/client-runtime-utils',
    );
    expect(existsSync(modules('orphan'))).toBe(true);
  });
});
