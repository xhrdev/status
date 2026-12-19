/**
 * The browser, and everything that keeping one alive on a long-lived server
 * costs.
 *
 * Both Akamai channels need a real Chromium — the `_abck` sensor relays the
 * solver's submissions through the page, and the SBSD bundle POSTs its own
 * carriers from it — so this file is what they share, and neither of them
 * says anything about the temp directory.
 *
 * The constraint this file is written against changed with the move off
 * Lambda, and most of what the old file managed is gone with it: no 250MB
 * function cap, no fixed-size /tmp shared with a warm container, no
 * @sparticuz/chromium inflating 220MB into it, no `--single-process` core
 * dumps to sweep. The box has 24GB of RAM and 158GB free of disk. What
 * remains is the one thing that was always true on a long-lived process:
 * playwright writes its profile under `os.tmpdir()`, and a server that never
 * exits would pile profiles up forever — so every launch still gets a fresh
 * directory that is removed after (see `withTempDir`).
 *
 * The browser itself, in order: the pinned playwright chromium build
 * (`npx playwright install chromium`, landed in ~/.cache/ms-playwright) —
 * what the box runs — then an installed Google Chrome (`channel: 'chrome'`,
 * the lambda-era local branch, and what a CI runner carries after
 * `chrome-arm64` in the pr workflow installs it). `chromium_binary` in the
 * environment overrides both — the same name the examples' own harness
 * uses, so a repro moves between the two repos unchanged.
 *
 * ⚠ THE BROWSER LIES ABOUT WHICH BROWSER IT IS, AND THAT IS ON PURPOSE.
 * The CDP overrides claim Chrome on macOS, inherited from the examples'
 * `#examples/profile.js` — the solver builds its sensor telemetry against
 * that identity, so the claim is part of the protocol rather than a
 * description. It was honest locally (where `channel: 'chrome'` drove a real
 * Chrome) and false on Lambda (where the binary was @sparticuz's
 * headless-shell), and it is false here: the binary is chromium on Linux. The
 * Lambda canary solved fine with that mismatch for its whole life, and the
 * sensor lane measured green through this box's egress the day this repo was
 * cut — but if the deployed Akamai checks start failing while the local ones
 * pass, align the profile with the binary before suspecting the solver.
 */
import { access, mkdtemp, readFile, rm, statfs } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium as playwright } from 'playwright-core';
import type { Browser, Page, Request } from 'playwright-core';
import type { Logger } from '@skilbjo/logger';

import { applyIdentity, applyWorkerIdentity } from '#examples/identity.js';
import { PROFILE } from '#examples/profile.js';
import { toLaunchProxy } from '#examples/proxy.js';

export const sleep = async (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Does `path` exist and is it executable? Never throws. */
const exists = async (path: string): Promise<boolean> =>
  access(path, fsConstants.X_OK)
    .then(() => true)
    .catch(() => false);

/** First directory on `PATH` holding an executable `name`, if any. */
const onPath = async (name: string): Promise<string | undefined> => {
  for (const dir of (process.env['PATH'] ?? '').split(':')) {
    const candidate = join(dir, name);

    if (candidate.includes('/') && (await exists(candidate))) return candidate;
  }

  return undefined;
};

/** One request that has been sent and has not finished or failed. */
export type InflightRequest = { ageMs: number; path: string; type: string };

/**
 * Track the requests a page has started and not finished, so that a stall can
 * say what it was waiting on.
 *
 * Built for oakley, whose sign-in failed 85 of 137 recorded attempts with the
 * same shape: the login POST went out, then nothing for ~30s, then a timeout.
 * Everything the logs could show was ruled out one piece at a time, and what
 * they cannot show is which request the page was still waiting for, because
 * nothing records a request until it ends. This does.
 *
 * Paths only. The query string is dropped on purpose: it can carry session or
 * tag identifiers and the path is what identifies the request. Log-only, and
 * it holds nothing but a `Map` of in-flight requests, which Playwright already
 * keeps alive for the page's lifetime.
 */
export const watchRequests = (
  page: Page
): {
  // eslint-disable-next-line no-unused-vars -- function-type parameter
  report: (limit?: number) => InflightRequest[];
} => {
  const started = new Map<Request, number>();

  page.on('request', (request) => started.set(request, Date.now()));
  page.on('requestfinished', (request) => started.delete(request));
  page.on('requestfailed', (request) => started.delete(request));

  return {
    report: (limit = 12) =>
      [...started]
        .map(([request, at]) => {
          let path = '(unparseable)';

          try {
            path = new URL(request.url()).pathname.slice(0, 90);
          } catch {
            // keep the placeholder
          }

          return {
            ageMs: Date.now() - at,
            path,
            type: request.resourceType(),
          };
        })
        .sort((a, b) => b.ageMs - a.ageMs)
        .slice(0, limit),
  };
};

/**
 * Chromium net errors that mean the egress tunnel never came up, so no
 * navigation happened and nothing about the solver was measured.
 *
 * Deliberately only these two. `ERR_TUNNEL_CONNECTION_FAILED` is the proxy
 * refusing or dropping the `CONNECT`; `ERR_PROXY_CONNECTION_FAILED` is not
 * reaching the proxy at all. Both are our own transport, below the layer any
 * of these checks exists to exercise. The neighbouring proxy errors are *not*
 * here on purpose — `ERR_PROXY_AUTH_UNSUPPORTED` and
 * `ERR_PROXY_CERTIFICATE_INVALID` mean the proxy is misconfigured, which is a
 * real failure that should stay red until someone fixes it.
 *
 * ⚠ A target is also perfectly capable of resetting a connection to make us
 * look at a tunnel error, so this is matched on the chromium error string and
 * nothing weaker. It is not a catch-all for "the network was bad".
 */
const TUNNEL_FAILURES: string[] = [
  'ERR_PROXY_CONNECTION_FAILED',
  'ERR_TUNNEL_CONNECTION_FAILED',
];

/**
 * Whether a thrown error is the egress tunnel failing rather than a check
 * failing.
 *
 * Callers report a match as `skipped`, the same treatment `RateLimitError` and
 * `BannedError` already get and for the same reason: nothing failed that the
 * check is about, and retrying through a tunnel that is not there cannot
 * change the answer. `aircanada` failed a validate run this way on
 * 2026-10-09 — `page.goto: net::ERR_TUNNEL_CONNECTION_FAILED` 29 seconds after
 * a deploy — and passed in 49.9s on the next scheduled run with nothing
 * changed in between.
 *
 * ⚠ The cost, stated because it is the same cost advisory carries: a proxy
 * that is down for a day reports `skipped` all day rather than red. That is
 * the correct reading of the measurement — the solver was never asked — but
 * it is not an all-clear, and `skipped` counts are in every run's log for
 * that reason.
 */
export const isTunnelFailure = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);

  return TUNNEL_FAILURES.some((code) => message.includes(code));
};

/** A browser, and whatever has to be cleaned up after it. */
export type Launched = {
  browser: Browser;

  cleanup: () => Promise<void>;
};

/**
 * Serialises `withTempDir` entries against each other.
 *
 * The redirect is the one global this file touches, and the api serves
 * checks concurrently, so two entries can be live at once. Unserialised, a
 * second entry arriving during another one's launch read the first's
 * `TMPDIR` as its base and nested its directory inside the first's — then
 * whichever entry finished *second* restored the env to a directory the
 * first caller's cleanup had already removed, and every launch after that
 * failed with `mkdtemp ENOENT` until the service was restarted: all six
 * monitors red from one overlap (2026-11-27). The queue holds only the
 * launch, which is sub-second, so the checks above it still run
 * concurrently.
 */
let tempdirQueue: Promise<unknown> = Promise.resolve();

/**
 * Runs `fn` with the process temp directory pointed at a fresh directory, and
 * hands back that directory so the caller can delete it.
 *
 * Playwright writes its profile under `os.tmpdir()`, and a server process
 * never exits, so without this the profiles pile up until the disk is full —
 * the same leak a warm lambda container had, on a longer clock.
 * `os.tmpdir()` reads TMPDIR on every call, which is what makes redirecting it
 * work. Passing `--user-data-dir` instead is the obvious-looking alternative,
 * and playwright rejects it outright.
 *
 * ⚠ ENTRIES ARE SERIALISED, AND HAVE TO BE. The redirect is a process-wide
 * env var, and the save/restore around it only holds if no second entry can
 * read or write `TMPDIR` between the save and the restore. The lock covers
 * the launch alone — the solve that follows it runs outside this function,
 * concurrently, as before. A call made from *inside* `fn` would queue
 * behind itself and hang, so nothing may re-enter; the one caller this has
 * (`launch`) never does.
 */
export const withTempDir = async <T>(
  fn: () => Promise<T>
): Promise<[T, string]> => {
  const run = async (): Promise<[T, string]> => {
    const dir = await mkdtemp(join(tmpdir(), 'chromium-'));
    const previous = process.env['TMPDIR'];

    process.env['TMPDIR'] = dir;
    try {
      return [await fn(), dir];
    } finally {
      if (previous === undefined) delete process.env['TMPDIR'];
      else process.env['TMPDIR'] = previous;
    }
  };

  // Run after the previous entry, whatever happened to it: a failed launch
  // must neither break the queue nor leak the env to whoever queues next.
  const entry = tempdirQueue.then(run, run);
  tempdirQueue = entry.catch(() => undefined);

  return entry;
};

/**
 * Extra launch parameters a caller needs on top of the arg sets below.
 *
 * `src/checks/datadome.js` is the reason this exists, and its requirements
 * are not cosmetic: DataDome reads the automation surface Playwright leaves on
 * a default launch. `--enable-automation` sets `navigator.webdriver`, and
 * `--force-color-profile=srgb` is a value no ordinary Chrome carries — so the
 * DataDome path removes both, which only `ignoreDefaultArgs` can do. The
 * examples keep the same list in `datadome/browser-target.ts`; keep them in
 * step.
 */
/**
 * Suppresses `navigator.webdriver`, and it has to be in *both* launches.
 *
 * It was only in the local one until 2026-09-26, and that single missing flag
 * is the whole reason the DataDome checks once ran over `http` in the
 * deployment this repo replaces. The browser path asserts the challenge frame
 * carries the profile it was given, `navigator.webdriver` is one of the
 * fields it compares, and it read `true` while every other field matched.
 * The error for that says "The challenge frame did not inherit the Chrome
 * profile", which was read as the frame being out-of-process and unreachable.
 * Nothing was out of process. One flag was missing.
 *
 * `ignoreDefaultArgs: ['--enable-automation']` is not a substitute: dropping
 * that switch stops Chrome advertising automation, and this is what stops
 * Blink setting the property. The DataDome path needs both, which is why
 * `LaunchExtras` carries the first and the caller carries the second.
 */
const AUTOMATION_ARGS = ['--disable-blink-features=AutomationControlled'];

/**
 * The browser-level half of the identity the CDP overrides install per page.
 *
 * `Emulation.setUserAgentOverride` covers a page, its iframes and its
 * dedicated workers — but a `SharedWorker` is its own target and keeps the
 * *installed* browser: its `navigator.userAgent`, client hints and languages
 * name the real browser on the machine while the page reports `PROFILE`, and
 * a script that reads the same thing in both realms sees two different
 * browsers. Akamai started scoring that on the sensor lane in late 2026-10:
 * from a CI runner the comcast and ca-edd solves sat on a 163-byte challenge
 * interstitial that never resolves — no sensor URL to instrument — and timed
 * out at 120s on both attempts, on every run for a month. The deployed
 * canary kept solving, so the gap was the runner's real Chrome beside the
 * page override, not the solver or the target.
 *
 * `applyWorkerIdentity` (in `applyOverrides`) overrides the worker realms
 * through CDP; these two flags are the browser-level half. Both come from
 * the examples' `openAkamaiSession`, which made the same change after
 * measuring comcast and ca-edd solve from a runner once the realms agreed.
 * `launch({ identity: true })` is how a lane opts in, and the DataDome lane
 * does not: its harness keeps the browser's own identity on purpose.
 */
const IDENTITY_ARGS = [
  `--user-agent=${PROFILE.userAgent}`,
  `--accept-lang=${PROFILE.languages}`,
];

/**
 * A caller-supplied binary, for measuring "is it the browser?" — point it at
 * another chromium and everything else stays as it is. The examples'
 * `browser-target.ts` reads the same variable, so a repro moves between the
 * two repos unchanged.
 */
const localBinary = process.env['chromium_binary'];
const localArgs = (process.env['chromium_args'] ?? '')
  .split(/\s+/u)
  .filter(Boolean);

export type LaunchExtras = {
  /** Appended to whichever arg set the environment selects. */
  args?: string[];

  /**
   * Launch with the profile's browser-level identity — user agent and
   * languages — so the worker realms match what the page override claims.
   * The Akamai lanes set this; see `IDENTITY_ARGS` for why. The DataDome
   * lane deliberately does not: its request identity is the installed
   * browser's own, and the examples' datadome harness launches without these
   * for the same reason.
   */
  identity?: boolean;

  /** Playwright defaults to drop — `--enable-automation` and friends. */
  ignoreDefaultArgs?: string[];
};

/**
 * `channel` and `executablePath` are mutually exclusive, and the `undefined`
 * markers make which one this is a discriminant TS can narrow on.
 */
export type ResolvedBrowser =
  | { channel: 'chrome'; executablePath?: undefined }
  | { channel?: undefined; executablePath: string };

/**
 * Resolve the browser this run drives, in order of preference:
 *
 *   1. `chromium_binary` in the environment — a measurement override.
 *   2. The pinned playwright chromium build (`npx playwright install
 *      chromium`, landed in ~/.cache/ms-playwright). This is what the box
 *      runs: the version pinned in package.json, so the browser and the
 *      driver cannot drift, and every deploy is the same binary.
 *   3. An installed Google Chrome, the way the lambda-era repo ran locally
 *      (`channel: 'chrome'`) — which is also what a CI runner has after
 *      `chrome-arm64` in the pr workflow installs it, and it makes the
 *      profile's "Chrome on macOS" claim as honest as it ever gets.
 *
 * The error names the cure because the failure it replaces did not: a fresh
 * environment would otherwise die inside playwright with "Executable doesn't
 * exist … run playwright install", which names the package rather than the
 * command this repo expects.
 */
export const resolveBrowser = async (): Promise<ResolvedBrowser> => {
  if (localBinary) return { executablePath: localBinary };

  const build = playwright.executablePath();
  if (build && (await exists(build))) return { executablePath: build };

  const systemChrome = await onPath('google-chrome');
  if (systemChrome) return { channel: 'chrome' };

  throw new Error(
    'no chromium found — run `npx playwright install chromium`, install ' +
      'google-chrome, or set chromium_binary to measure against a specific build'
  );
};

/**
 * Launch a browser: the pinned playwright chromium, a fresh temp directory
 * for its profile, and the automation surface stripped.
 *
 * The executable is resolved *before* the temp directory moves — playwright's
 * `executablePath()` reads the registry under $HOME, not TMPDIR, so the
 * ordering is not load-bearing the way it was when @sparticuz/chromium
 * inflated into /tmp, but keeping the order means a future resolver that does
 * touch TMPDIR cannot reintroduce that class of bug silently.
 */
export const launch = async (
  proxy: string | undefined,
  log: Logger,
  { args = [], identity = false, ignoreDefaultArgs }: LaunchExtras = {}
): Promise<Launched> => {
  const resolved = await resolveBrowser();

  log.debug({ ...resolved, identity }, 'launching chromium');

  const [launched, dir] = await withTempDir(() =>
    playwright.launch({
      args: [
        ...AUTOMATION_ARGS,
        ...(identity ? IDENTITY_ARGS : []),
        '--no-first-run',
        '--no-default-browser-check',
        ...localArgs,
        ...args,
      ],
      // `channel` and `executablePath` are mutually exclusive, and a named
      // channel would override the binary being measured.
      ...(resolved.channel === 'chrome'
        ? { channel: 'chrome' as const }
        : { executablePath: resolved.executablePath }),
      // A local hand-run can still watch it happen.
      headless: !process.argv.includes('--headed'),
      ...(ignoreDefaultArgs ? { ignoreDefaultArgs } : {}),
      ...(proxy ? { proxy: toLaunchProxy(proxy) } : {}),
    })
  );

  return {
    browser: launched,
    cleanup: async () => rm(dir, { force: true, recursive: true }),
  };
};

/** Free and total /tmp, in MB. Reported on failure, where it is the usual suspect. */
export const tmpSpace = async (): Promise<{ free: number; size: number }> => {
  const { bavail, blocks, bsize } = await statfs(tmpdir());

  return {
    free: Math.round((bavail * bsize) / 1_048_576),
    size: Math.round((blocks * bsize) / 1_048_576),
  };
};

/**
 * Free and total memory as the OS reports it, in MB, plus this process's own
 * resident size. `undefined` where there is no `/proc/meminfo` — macOS, which
 * is only ever a developer's laptop and not a place that runs out.
 *
 * On the Lambda this had to be read from `/proc/meminfo` because
 * `os.freemem()` reports the *host* and the function was caged in 2GB it was
 * not allowed to touch. On this box the whole 24GB is ours and the cage is
 * gone, but the reading is kept: the browser is a child process that shares
 * nothing of our address space, and `rss` beside it still separates "node
 * grew" from "the browser did".
 */
export const memorySpace = async (): Promise<
  { free: number; rss: number; size: number } | undefined
> => {
  const meminfo = await readFile('/proc/meminfo', 'utf8').catch(
    () => undefined
  );
  if (!meminfo) return undefined;

  // Matched by line rather than by an interpolated `RegExp`: the fields are
  // fixed strings and building a pattern out of one buys nothing but a lint
  // exemption.
  const kb = (field: string): number => {
    const row = meminfo
      .split('\n')
      .find((line) => line.startsWith(`${field}:`));

    return Number(/(\d+) kB$/u.exec(row ?? '')?.[1] ?? 0);
  };

  return {
    free: Math.round(kb('MemAvailable') / 1024),
    rss: Math.round(process.memoryUsage.rss() / 1_048_576),
    size: Math.round(kb('MemTotal') / 1024),
  };
};

/**
 * What was left of both resources, for a failure message and the log line
 * beside it. Never throws: it runs on a path that is already failing.
 *
 * Both, and not whichever one the author of the check suspected. A check fails
 * for one reason and gets read months later by someone holding a different
 * one, and a report that names only disk reads as an alibi for memory.
 */
export const resourceReport = async (): Promise<{
  fields: Record<string, number>;
  summary: string;
}> => {
  const { free, size } = await tmpSpace().catch(() => ({ free: -1, size: -1 }));
  const memory = await memorySpace().catch(() => undefined);

  return {
    fields: {
      freeMb: free,
      totalMb: size,
      ...(memory
        ? { memFreeMb: memory.free, memTotalMb: memory.size, rssMb: memory.rss }
        : {}),
    },
    summary:
      `[tmp ${free}/${size}MB free]` +
      (memory
        ? ` [mem ${memory.free}/${memory.size}MB free, rss ${memory.rss}MB]`
        : ''),
  };
};

/**
 * The identity, installed on the live page. Derived from the examples' profile
 * rather than copied out of it: Akamai scores the sensor telemetry the solver
 * builds against the headers this browser actually sends, and when the two
 * disagree `_abck` just sits at `~-1~` with nothing naming the version as the
 * reason.
 *
 * Two halves, and the second is not optional: the page-level override, and the
 * worker realms the first one does not reach. A `SharedWorker` keeps the
 * installed browser's identity unless it is overridden too, and the mismatch
 * is what the sensor lane's CI runs timed out on for a month — see
 * `IDENTITY_ARGS` above for the measurement. Both are the examples'
 * `openAkamaiSession`'s own sequence, applied here so a canary and an example
 * present the same browser.
 */
export const applyOverrides = async (page: Page): Promise<void> => {
  await applyIdentity(await page.context().newCDPSession(page));

  // `null` would mean the browser is already gone, which no caller here
  // reaches; skipping the worker half silently would reintroduce the mismatch
  // `IDENTITY_ARGS` exists to close, so a missing browser is not swallowed.
  const browser = page.context().browser();
  if (!browser)
    throw new Error('the browser closed before its identity was applied');

  await applyWorkerIdentity(browser);
};

/**
 * `page.content()` the moment the page happens to be navigating throws
 * `Unable to retrieve content because the page is navigating and changing the
 * content`, and both of these targets keep navigating well after the solve —
 * ca-edd redirects through its MFA host, comcast through an OAuth chain. A
 * fixed settle sleep cannot cover that: too short and it lands mid-redirect,
 * too long and every check pays for the worst case. So wait for the DOM, and
 * if it moved under us anyway, ask again.
 *
 * This is the difference between "akamai blocked us" and "we read the page at
 * an unlucky moment", which the status page had been reporting as the same
 * thing. Only if every attempt loses the same race does it become a failure.
 */
export const settledContent = async (
  page: Pick<Page, 'content' | 'waitForLoadState'>,
  { attempts = 5, pauseMs = 1000 }: { attempts?: number; pauseMs?: number } = {}
): Promise<string> => {
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await page
      .waitForLoadState('domcontentloaded', { timeout: 10_000 })
      .catch(() => undefined);

    try {
      return await page.content();
    } catch (error) {
      lastError = error;

      await sleep(pauseMs);
    }
  }

  throw lastError;
};
