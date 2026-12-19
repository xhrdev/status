#!/usr/bin/env node
/**
 * Copies the examples repo's sources into `src/examples/` so they compile with
 * everything else.
 *
 * Why a copy and not a plain import: `@xhrdev/examples` is a git dependency
 * that ships TypeScript, and Node refuses to type-strip `.ts` under
 * `node_modules` — it throws ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING. The
 * package also resolves its own `#src/*` imports to `.ts` via the `node`
 * condition, so a prebuilt `dist` inside the package would not be picked up
 * either. Copying the sources one level out sidesteps both: our tsgo build
 * compiles them, and our own imports map owns the specifiers.
 *
 * `src/examples/` is generated and gitignored. Change the pinned sha in
 * package.json to move to newer examples, then re-run this.
 */
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const source = 'node_modules/@xhrdev/examples/src';
const destination = 'src/examples';

/**
 * The library files only — the browser identity, the request building, the two
 * akamai bridges, the proxy session handling, the rate-limit and solver-url
 * helpers. The runnable scripts alongside them (grainger-*.ts, comcast.ts,
 * ca-edd.ts, aa.ts, hilton.ts, lightpanda.ts, loadtest.ts, mcp.ts, mitm.ts)
 * are entry points with top-level side effects: they read `.env`, print
 * `RESULT:` lines and set exit codes. This repo ports those entry points into
 * handlers under `src/lambda/` and shares everything below them.
 *
 * The list is not a guess: it is the transitive closure of what those handlers
 * import. `profile.ts`, `rate-limit.ts` and `solver-url.ts` are here because
 * the solvers and http-utils reach for them, not because anything in
 * `src/lambda` names them directly. Getting that closure wrong is the one
 * thing that has broken this build twice.
 *
 * Akamai is two channels and they moved apart upstream: what was
 * `akamai/solver.ts` is now `akamai/sensor/solver.ts`, the `_abck` websocket
 * conversation, and `akamai/sbsd/solver.ts` is the second scoring channel
 * beside it. `sbsd-bundle.ts` comes with it, and so
 * does `set-cookie.ts`: both solvers carried their own copy of that parsing
 * until upstream shared it, so it is in the closure through them rather than
 * because anything under `src/lambda` names it.
 *
 * DataDome is now two transports here as well. `http-utils.ts` builds the four
 * requests the browser-free flow makes; `datadome/solver.ts` is the Playwright
 * bridge that lets Chrome make them instead, and it brings `datadome/ban.ts`
 * (the `BannedError` it throws when DataDome has decided about the address
 * before offering a challenge). `browser-target.ts` is deliberately *not*
 * here: it is the examples' script harness — launch flags, screenshots,
 * `process.exitCode` — and `#checks/datadome.js` is this repo's version of it.
 */
const libraries = [
  'access-denied.ts',
  'akamai/route-fetch.ts',
  'akamai/sbsd-bundle.ts',
  'akamai/sbsd/solver.ts',
  'akamai/sensor/solver.ts',
  'akamai/set-cookie.ts',
  'datadome/ban.ts',
  'datadome/captcha-layout.ts',
  'datadome/external-scripts.ts',
  'datadome/http-utils.ts',
  'datadome/profile.ts',
  // New in the 2026-11 examples: the solver's challenge-iframe and refresh
  // handling ask whether two hostnames are the same registrable domain, which
  // pulls `tldts` into the runtime layer beside this file.
  'datadome/same-site.ts',
  'datadome/solver.ts',
  'datadome/stylesheets.ts',
  'identity.ts',
  'profile.ts',
  'proxy.ts',
  'rate-limit.ts',
  'solver-url.ts',
  'util.ts',
];

await rm(destination, { force: true, recursive: true });

for (const library of libraries) {
  const from = join(source, library);
  const to = join(destination, library);

  await mkdir(dirname(to), { recursive: true });
  await cp(from, to);

  // `#src/*` is the examples package's own subpath import; here the same files
  // live under our `#examples/*`.
  const contents = await readFile(to, 'utf8');
  await writeFile(to, contents.replaceAll("'#src/", "'#examples/"));
}

console.log(
  `synced ${libraries.length} files: ${source} -> ${destination}\n  ${libraries.join('\n  ')}`
);
