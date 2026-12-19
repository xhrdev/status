#!/usr/bin/env node
/**
 * The deployed tree is `dist/` beside a production `node_modules`, run by
 * systemd — but nothing in `dist/` should rely on the repo's package.json
 * sitting one directory up, because the `node` condition of the imports map
 * points at `./src/*.ts`, which does not ship. Two fixes, the same ones the
 * lambda layer build made:
 *
 *   1. rewrite every `#subpath/*.js` specifier in the build output to a
 *      relative path, so resolution does not depend on an imports map at all;
 *   2. emit a `dist/package.json` with the imports map stripped of its `node`
 *      condition, as a backstop for anything the rewrite missed.
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

const dist = 'dist';

/** subpath prefix -> where it lands inside `dist` */
const roots: Record<string, string> = {
  '#checks/': join(dist, 'checks'),
  '#common/': dist,
  '#examples/': join(dist, 'examples'),
};

const toRelative = (file: string, target: string): string => {
  const path = relative(dirname(file), target);
  return path.startsWith('.') ? path : `./${path}`;
};

const rewriteSpecifiers = async (dir: string): Promise<void> => {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);

    if (entry.isDirectory()) {
      await rewriteSpecifiers(path);
      continue;
    }
    if (!path.endsWith('.js') && !path.endsWith('.d.ts')) continue;

    const original = await readFile(path, 'utf8');
    let updated = original;

    for (const [prefix, root] of Object.entries(roots)) {
      updated = updated.replace(
        new RegExp(`from '${prefix}([^']+)'`, 'g'),
        (_match, rest: string) => `from '${toRelative(path, join(root, rest))}'`
      );
    }

    if (original !== updated) await writeFile(path, updated);
  }
};

const writeDistPackageJson = async (): Promise<void> => {
  const pkg = JSON.parse(await readFile('package.json', 'utf8')) as {
    files?: unknown;
    imports?: Record<string, Record<string, string>>;
  };

  delete pkg.files;

  pkg.imports = Object.fromEntries(
    Object.entries(pkg.imports ?? {}).map(([subpath, conditions]) => [
      subpath,
      Object.fromEntries(
        Object.entries(conditions)
          // the `node` condition points at `.ts` sources, which do not ship
          .filter(([condition]) => condition !== 'node')
          .map(([condition, target]) => {
            const path = target
              .replace('./dist/', './')
              .replace('./src/', './');
            return [
              condition,
              path.endsWith('.ts') ? `${path.slice(0, -3)}.d.ts` : path,
            ];
          })
      ),
    ])
  );

  await writeFile(join(dist, 'package.json'), JSON.stringify(pkg, null, 2));
};

await rewriteSpecifiers(dist);
await writeDistPackageJson();

console.log('postbuild: rewrote subpath imports in dist/');
