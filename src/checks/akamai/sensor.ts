/**
 * Akamai's `_abck` sensor channel — a port of
 * `examples/src/akamai/sensor/comcast.ts` and `.../ca-edd.ts`.
 *
 * The sibling in this folder is `sbsd.ts`, the other scoring channel. They are
 * not variations on each other: this one is a stateful WebSocket conversation
 * that runs rounds until the cookie is accepted, that one is a single POST for
 * a ledger of bodies. A property can run either or both — hilton runs both —
 * so they fail separately and a red run is worth attributing before it is
 * worth debugging.
 *
 * Akamai is stateful: the solver computes the sensor telemetry and *the
 * browser sends it*, so the requests carry a real cookie jar and a real TLS
 * fingerprint. That is why these need a browser at all, and why they cannot
 * be reduced to four HTTP requests the way DataDome can. The bridge itself
 * (`solve()`) is imported from the examples repo unchanged.
 *
 * Two consequences for running these here, both worth knowing before reading
 * a red check as an outage:
 *
 *   - A solve is 30-45s, so a monitor pointed at one of these routes needs
 *     its request timeout at 60s — BetterStack's maximum, and the API's
 *     request budget. The scheduled sweep covers both routes anyway.
 *   - The browser is playwright's chromium build on Linux while the CDP
 *     overrides claim Chrome on macOS, inherited from the examples — the
 *     claim is part of the sensor protocol, not a description of the box.
 *     If Akamai starts scoring these runs worse than a local `channel:
 *     'chrome'` run, that gap is the first place to look — align the profile
 *     with the binary rather than assuming the solver regressed.
 *
 * The browser itself is in `#checks/browser.js` — shared with `sbsd.ts`, and
 * deliberately left outside this folder: none of it is about Akamai, it is
 * about keeping a browser alive in a process that never exits.
 */
import type { Page } from 'playwright-core';
import type { Logger } from '@skilbjo/logger';

import { isAdvisory } from '#common/advisory.js';
import { PROFILE } from '#examples/profile.js';
import { solve } from '#examples/akamai/sensor/solver.js';
import { pinSession } from '#examples/proxy.js';
import {
  applyOverrides,
  isTunnelFailure,
  launch,
  type Launched,
  resourceReport,
  settledContent,
  sleep,
} from '#checks/browser.js';
import type {
  AkamaiSensorCheckName,
  CheckConfig,
  CheckResult,
} from '#checks/types.js';

/**
 * The akamai bridge is the only thing here that speaks websocket: the solve is
 * stateful, several rounds of submission and cookie update, so it holds a
 * connection open rather than making one request.
 */
const solverWsUrl = (solverUrl: string, path: string): string =>
  new URL(path, solverUrl).href.replace(/^http/, 'ws');

const SETTLE_MS = 7000;

/**
 * Akamai's block pages, as served to the browser. Both channels check for these,
 * so they live here rather than being restated in each.
 *
 * ## a block page this misses is worse than one it invents
 *
 * `sbsd.ts` uses `isDenied` to decide whether a failure is the exit address —
 * reported `skipped` and green, because the channel did its job and no retry
 * from here can help — or a real outage, reported red. So a shape missing from
 * this list does not merely go unreported: it is actively classified as the
 * wrong one of those two.
 *
 * This matched `Access Denied` alone until 2026-09-26, and two of the suite's
 * own targets do not say it:
 *
 *   hilton  "Hilton Page Reference Code". Observed live, with the canary
 *           reporting `denied=false` while sitting on the block page and
 *           complaining that no SBSD channel had been discovered.
 *   chewy   a 403 titled "No treats beyond this point". Served to a plain
 *           Chrome from the proxy address and from a laptop alike, so it is
 *           what any unsolved run sees.
 *
 * Each is matched on the brandable phrase rather than the whole document: these
 * are Akamai error templates a property customises, so the surrounding markup is
 * the part that moves. Anything added here wants a comment saying where it was
 * seen, because the cost of a wrong guess is the misclassification above.
 */
const DENIAL_SHAPES: RegExp[] = [
  /<H1>\s*Access Denied\s*<\/H1>/iu,
  /Access Denied/u,
  /Page Reference Code/iu,
  /No treats beyond this point/iu,
];

export const isDenied = (html: string): boolean =>
  DENIAL_SHAPES.some((shape) => shape.test(html));

type AkamaiCheckArgs = {
  check: AkamaiSensorCheckName;
  config: CheckConfig;
  log: Logger;
  timeoutMs?: number;
  url: string;
  // eslint-disable-next-line no-unused-vars -- function-type parameter
  verify: (page: Page) => Promise<string>;
};

/**
 * How long one target may spend across all its attempts.
 *
 * One acceptance timeout is 120s, so this is sized to let a second attempt
 * follow a first that timed out — which is the case worth retrying, and the
 * expensive one. `comcast` and `ca-edd` solve in 12-35s when they solve at all,
 * so a retry after a fast failure is never the thing the budget has to cover.
 */
const SENSOR_BUDGET_MS = 260_000;

/**
 * Same retry as the SBSD lane's, and for the same measurement.
 *
 * `ca-edd` failed a validate run on `Solver acceptance timeout (120s)` ten
 * minutes after a scheduled run solved it in 11.8s, and `comcast` has done the
 * same. Nothing in `_abck` acceptance is deterministic: the examples' own note
 * records an address holding 4/4 and then 0/2 across one window, and these
 * rounds are scored per attempt. So a failed attempt is worth repeating before
 * it is worth reporting.
 *
 * Gated on the clock like `datadomeCheck` and `sbsdCheck`, and `skipped` is
 * again not retried — it carries `ok: true`, so the guard below already
 * excludes it, and a refused or rate-limited address is the one thing a second
 * attempt cannot improve.
 */
const akamaiCheck = async (args: AkamaiCheckArgs): Promise<CheckResult> => {
  const startedAt = Date.now();
  const first = await attemptAkamai(args);

  if (first.ok) return first;

  /* ⚠ AN ADVISORY CHECK DOES NOT GET THE RETRY.
   *
   * The retry exists to stop a probabilistic failure turning the run red. An
   * advisory check cannot turn the run red — `#common/advisory.js` is honoured
   * by `run-checks.ts` and by the scheduled sweep both — so the second attempt
   * is buying nothing it was built to buy, and it is not free: one acceptance
   * timeout is 120s, and the sweep is serial against a box that shares its
   * egress address with the solver it measures.
   *
   * The arithmetic the rule was cut on, from the Lambda deployment this repo
   * replaces: a clean run spent 748s of that platform's 900s ceiling, with
   * `comcast` alone taking 243s of it on two attempts that both timed out, and
   * ~20% of executions ran out of clock entirely — reporting nothing at all,
   * so the checks that *do* gate lost their result too. The 900s ceiling is
   * gone, but the shape of the argument is not: a retry on a check that
   * cannot fail the run is wall clock and target traffic spent on nothing,
   * and the sweep has better things to spend both on.
   *
   * ⚠ The cost lands on recovery, not on correctness: the standard for coming
   * off the advisory list is green runs from a datacentre address, and these
   * get one chance per run to produce one. */
  if (isAdvisory(args.check)) {
    args.log.warn(
      {
        check: args.check,
        detail: first.detail,
        spent: Date.now() - startedAt,
      },
      'akamai attempt failed, advisory so not retrying'
    );

    return first;
  }

  const spent = Date.now() - startedAt;

  if (SENSOR_BUDGET_MS - spent < spent) {
    args.log.warn(
      { check: args.check, detail: first.detail, spent },
      'akamai attempt failed, no budget left for another'
    );

    return first;
  }

  args.log.warn(
    { check: args.check, detail: first.detail, spent },
    'akamai attempt failed, retrying'
  );

  const second = await attemptAkamai(args);

  // `durationMs` covers both attempts: the board should show what the check
  // cost, not what its last attempt cost.
  return { ...second, durationMs: Date.now() - startedAt };
};

const attemptAkamai = async ({
  check,
  config,
  log,
  timeoutMs = 120_000,
  url,
  verify,
}: AkamaiCheckArgs): Promise<CheckResult> => {
  const startedAt = Date.now();
  const proxy = config.proxy.akamai
    ? pinSession(config.proxy.akamai).url
    : undefined;
  let launched: Launched | undefined;

  try {
    launched = await launch(proxy, log, { identity: true });
    const browserContext = await launched.browser.newContext({
      ignoreHTTPSErrors: true,
      locale: 'en-US',
      timezoneId: 'America/New_York',
      userAgent: PROFILE.userAgent,
      viewport: null,
    });
    const page = await browserContext.newPage();
    await applyOverrides(page);

    log.debug({ check, url }, 'starting akamai solve');
    await solve(page, {
      ...(proxy ? { proxy } : {}),
      ...(config.solverApiKey ? { solverApiKey: config.solverApiKey } : {}),
      solverUrl: solverWsUrl(config.solverUrl, '/akamai/session'),
      timeout: timeoutMs,
      url,
    });

    await sleep(SETTLE_MS);

    const detail = await verify(page);
    log.debug({ check, detail, finalUrl: page.url() }, 'akamai solved');

    return { check, detail, durationMs: Date.now() - startedAt, ok: true };
  } catch (error) {
    const { fields, summary } = await resourceReport();

    /* The egress tunnel never came up, so the solver was never asked. Reported
     * as `skipped` for the same reason `RateLimitError` is, and the reasoning
     * is in `isTunnelFailure`. */
    if (isTunnelFailure(error)) {
      log.warn(
        { check, error: (error as Error).message },
        'egress tunnel failed'
      );

      return {
        check,
        detail: `egress tunnel failed: ${(error as Error).message}`,
        durationMs: Date.now() - startedAt,
        ok: true,
        skipped: true,
      };
    }

    log.warn(
      { check, error: (error as Error).message, ...fields },
      'akamai check failed'
    );

    return {
      check,
      detail: `${(error as Error).message} ${summary}`,
      durationMs: Date.now() - startedAt,
      ok: false,
    };
  } finally {
    await launched?.browser.close().catch(() => undefined);
    // After the browser, so the profile is not in use when it goes.
    await launched?.cleanup().catch(() => undefined);
  }
};

/**
 * Comcast Business. The goal is a real page instead of Akamai's block, not a
 * completed login.
 *
 * Solved on the homepage rather than `/account/`, as the examples' own comcast
 * now is. `/account/` redirects into Xfinity's OAuth login within a second,
 * and since 2026-10 login.xfinity.com answers every sensor POST with a 403 and
 * never moves `_abck` off `~-1~` — for an uninstrumented Chrome running the
 * page's own sensor script too, from a residential address, through the ISP
 * proxy and from a person's everyday browser. So the old URL could only time
 * out, whatever the solver did, which is what it had been doing. The homepage
 * is the same property and still scores the sensor: 8/8 accepted in 3 rounds,
 * measured 2026-10-10.
 */
export const comcast = async (args: {
  config: CheckConfig;
  log: Logger;
}): Promise<CheckResult> =>
  akamaiCheck({
    ...args,
    check: 'comcast',
    url: 'https://business.comcast.com/',
    verify: async (page) => {
      const html = await settledContent(page);
      if (isDenied(html)) throw new Error('Access Denied');

      return `reached ${new URL(page.url()).pathname}`;
    },
  });

/**
 * CA EDD. This only checks that the sensor solve gets us the real login page
 * rather than a block — it does not sign in. Signing in would exercise CA
 * EDD's own auth rather than the solver, and risks the account (lockout, rate
 * limits) for no extra signal about whether the solver works.
 */
export const caEdd = async (args: {
  config: CheckConfig;
  log: Logger;
}): Promise<CheckResult> =>
  akamaiCheck({
    ...args,
    check: 'ca-edd',
    url: 'https://eddservices.edd.ca.gov/tap/secure/eservices',
    verify: async (page) => {
      const html = await settledContent(page);
      if (isDenied(html)) throw new Error('Access Denied');

      return 'login page accessible';
    },
  });
