#!/usr/bin/env node
// Оставляет в node_modules только пакеты, которые нужны приложениям во время работы.
//
//   node prune-runtime-modules.mjs <корень> <приложение>... [--forbid <пакет>,...]
//
// Зачем: `pnpm install --prod` ставит и необязательные peer-зависимости, которые pnpm разрешил
// из корневых devDependencies. У @prisma/client это prisma (CLI с Prisma Studio и React) и
// typescript: в lock-файле они записаны в optionalDependencies снимка @prisma/client, и рабочий
// образ получал около 290 МБ инструментов разработки (DEC-075).
//
// Обход начинается с dependencies и optionalDependencies приложений (их package.json) и идёт по
// dependencies, optionalDependencies и обязательным peerDependencies каждого найденного пакета.
// Необязательные peer-зависимости (peerDependenciesMeta.<имя>.optional) не обходятся: пакет,
// который нужен только так, приложению во время работы не нужен. Пакет ищется так же, как его
// ищет require() — по путям createRequire(...).resolve.paths() от каталога зависящего пакета.
// Пакеты рабочего пространства (apps/*) не трогаются. Всё, что не достигнуто, и каталоги .bin
// удаляются. Отсутствующая обычная зависимость — ошибка: образ без неё не запустился бы.
// --forbid: после очистки этих пакетов быть не должно, иначе ошибка (защита от регрессии).

import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';

function parseArgs(argv) {
  const positional = [];
  let forbidden = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--forbid') {
      forbidden = (argv[index + 1] ?? '').split(',').filter(Boolean);
      index += 1;
    } else {
      positional.push(argv[index]);
    }
  }
  const [root, ...apps] = positional;
  if (!root || apps.length === 0) {
    throw new Error('Usage: prune-runtime-modules.mjs <root> <app>... [--forbid <pkg>,...]');
  }
  return { root: resolve(root), apps: apps.map((app) => resolve(root, app)), forbidden };
}

function readManifest(directory) {
  return JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
}

/**
 * Каталог пакета `name`, который нашёл бы require() из `fromDirectory`; undefined — нет.
 * Только внутри `root`: глобальные каталоги Node в образ не попадают.
 */
function findPackage(root, fromDirectory, name) {
  const lookup = createRequire(join(fromDirectory, 'package.json')).resolve.paths(name) ?? [];
  for (const base of lookup) {
    if (base !== root && !base.startsWith(`${root}${sep}`)) {
      continue;
    }
    const candidate = join(base, name);
    try {
      if (lstatSync(join(candidate, 'package.json')).isFile()) {
        return candidate;
      }
    } catch {
      // Нет на этом уровне — ищем выше, как require().
    }
  }
  return undefined;
}

/** Зависимости пакета, по которым идёт обход: [имя, обязательна ли]. */
function edgesOf(manifest) {
  const edges = [];
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    edges.push([name, true]);
  }
  for (const name of Object.keys(manifest.optionalDependencies ?? {})) {
    edges.push([name, false]);
  }
  for (const name of Object.keys(manifest.peerDependencies ?? {})) {
    if (manifest.peerDependenciesMeta?.[name]?.optional !== true) {
      edges.push([name, false]);
    }
  }
  return edges;
}

/** Реальные пути пакетов, достижимых из приложений. */
function reachablePackages(root, apps, workspace) {
  const reachable = new Set();
  const queue = apps.map((directory) => realpathSync(directory));
  const missing = [];
  while (queue.length > 0) {
    const directory = queue.pop();
    for (const [name, required] of edgesOf(readManifest(directory))) {
      const found = findPackage(root, directory, name);
      if (found === undefined) {
        if (required) {
          missing.push(`${name} (needed by ${relative(process.cwd(), directory) || '.'})`);
        }
        continue;
      }
      const real = realpathSync(found);
      if (reachable.has(real)) {
        continue;
      }
      reachable.add(real);
      // Ссылку на пакет рабочего пространства оставляем, сам пакет не обходим: его
      // зависимости уже в списке приложений.
      if (!workspace.has(real)) {
        queue.push(real);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(`Runtime dependencies are not installed: ${missing.join(', ')}`);
  }
  return reachable;
}

/** Каталоги пакетов внутри node_modules (с областями @scope), без служебных записей. */
function packagesIn(modulesDirectory) {
  let entries;
  try {
    entries = readdirSync(modulesDirectory, { withFileTypes: true });
  } catch {
    return [];
  }
  const packages = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    const path = join(modulesDirectory, entry.name);
    if (entry.name.startsWith('@') && entry.isDirectory()) {
      for (const scoped of readdirSync(path, { withFileTypes: true })) {
        packages.push(join(path, scoped.name));
      }
    } else {
      packages.push(path);
    }
  }
  return packages;
}

/** Удаляет недостижимые пакеты и каталоги .bin; возвращает удалённые пути. */
function prune(modulesDirectory, reachable, removed) {
  rmSync(join(modulesDirectory, '.bin'), { recursive: true, force: true });
  for (const path of packagesIn(modulesDirectory)) {
    let real;
    try {
      real = realpathSync(path);
    } catch {
      real = undefined; // Висячая ссылка.
    }
    if (real === undefined || !reachable.has(real)) {
      rmSync(path, { recursive: true, force: true });
      removed.push(path);
      continue;
    }
    // Ссылку (пакет рабочего пространства) не обходим внутрь: это не node_modules.
    if (!lstatSync(path).isSymbolicLink()) {
      prune(join(path, 'node_modules'), reachable, removed);
    }
  }
  for (const scope of readdirSyncSafe(modulesDirectory)) {
    if (scope.startsWith('@') && readdirSyncSafe(join(modulesDirectory, scope)).length === 0) {
      rmSync(join(modulesDirectory, scope), { recursive: true, force: true });
    }
  }
}

function readdirSyncSafe(directory) {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

function main() {
  const { root, apps, forbidden } = parseArgs(process.argv.slice(2));
  const workspace = new Set(apps.map((directory) => realpathSync(directory)));
  const reachable = reachablePackages(root, apps, workspace);
  const removed = [];
  prune(join(root, 'node_modules'), reachable, removed);

  const left = forbidden.filter((name) => findPackage(root, root, name) !== undefined);
  if (left.length > 0) {
    throw new Error(`Packages must not be in the runtime image: ${left.join(', ')}`);
  }
  const top = removed
    .map((path) => relative(join(root, 'node_modules'), path))
    .filter((path) => !path.includes(`${sep}node_modules${sep}`));
  process.stdout.write(
    `${JSON.stringify({ kept: reachable.size, removed: removed.length, removedTopLevel: top })}\n`,
  );
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
