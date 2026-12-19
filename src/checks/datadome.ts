/**
 * DataDome checks, in a real browser — a port of
 * `examples/src/datadome/browser-target.ts`, which is what `grainger.ts`,
 * `idealista.ts` and `saks.ts` upstream are each three lines on top of.
 *
 * The browser-free flow it replaces is still here as `solveOverHttp`, and
 * which one a target uses is one word in `targets` below. Both are ports of an
 * example and both report the same `CheckResult`; what differs is who makes
 * the requests.
 *
 *   browser   Chrome loads the target, DataDome challenges it, and the solver
 *             computes sensor values that Chrome then submits itself. The TLS
 *             fingerprint, the header order and the cookie jar are a browser's
 *             because they *are* a browser's. `solve()` from the examples runs
 *             the round loop; this module owns the launch, the outcome
 *             classification and the reporting.
 *
 *   http      undici requests, no browser: trip the challenge, fetch the
 *             challenge document, its stylesheets and its external scripts,
 *             POST /dd/solve, submit the prepared payload from this same
 *             address. Seconds rather than tens of seconds, and it needs no
 *             chromium layer. Nothing uses it by default any more — see
 *             `browserOrHttp` below for the two days it covered for Lambda and
 *             why it no longer has to — but it stays both as the faster check
 *             of the solver itself and as somewhere to fall back to.
 *
 * ## why the browser path is the one to want
 *
 * It measures the product as a customer uses it. The HTTP flow proves the
 * solver can build a payload; the browser flow proves a page a person is
 * looking at gets through, which is the claim the demo box actually makes.
 * It also exercises the half of the bridge the HTTP path cannot reach at all
 * — the interstitial-to-captcha escalation, the native submission, the cookie
 * Chrome applies itself.
 *
 * ## ⚠ WHAT IT COSTS, MEASURED 2026-09-18 FROM A LAPTOP
 *
 * Headless is worse than headed, and Lambda is headless-only. No proxy,
 * against the demo box, examples pinned at 917355f — `npm run checks` for the
 * first column, the examples' own scripts for the other two:
 *
 *                    http     this module, headless   examples, headed
 *   grainger         5s ✓     20.4s ✓  20.4s ✓        ✓
 *   idealista        4.5s ✓   20.6s ✓  26.3s ✓        challenge recurred
 *   saks             5s ✓     500 ✗    500 ✗          ✓
 *
 * Two things in there matter more than the ticks. The first is that the
 * browser path costs 4-5x the wall clock, every time, which is what the retry
 * budget in `datadomeCheck` exists for. The second is that the failures are
 * not stable: the examples' *headless* run the same afternoon had grainger and
 * saks both answering `DD solve error` and idealista recurring — 0/3 — and
 * headed it was 2/3 with a different target red. Same code, same address,
 * same hour. So a single red here says very little; `saks` failing twice in a
 * row says something, and what it says is `dd.solve.failed`, the solver
 * finding that already has anthropologie and bestwestern commented out below.
 *
 * `browser-target.ts` names the mechanism in one line — "on the harder targets
 * headless draws recurrent challenges where the same profile headed clears
 * first time" — and that is why the examples default to headed and gate
 * `--headless` behind a flag. Lambda has no such choice.
 *
 * All three are advisory (`#common/advisory.js`), so none of this fails
 * `make ci`. What it does change is what the deployed tiles report.
 */
import { fetch, ProxyAgent } from 'undici';
import type { Browser, Page } from 'playwright-core';
import type { Logger } from '@skilbjo/logger';

import { BannedError } from '#examples/datadome/ban.js';
import { launch, type Launched } from '#checks/browser.js';
import { RateLimitError } from '#examples/rate-limit.js';
import { solve as solveWithBrowser } from '#examples/datadome/solver.js';
import {
  challengeDocumentUrl,
  checkPreparedSubmission,
  documentHeaders,
  navigationHeaders,
  pageTitle,
  parseBlockPage,
  type PreparedSubmission,
  readClearanceCookie,
  solveEndpoint,
  solveRequestBody,
  submissionHeaders,
  TIMEOUT_MS,
} from '#examples/datadome/http-utils.js';
import { pinSession } from '#examples/proxy.js';
import { collectStylesheetAssets } from '#examples/datadome/stylesheets.js';
import { extractExternalScriptUrls } from '#examples/datadome/external-scripts.js';
import type {
  Check,
  CheckConfig,
  CheckName,
  CheckResult,
  DataDomeCheckName,
} from '#checks/types.js';

export type Target = {
  transport: Transport;
  url: string;
};

/**
 * Who makes the requests. See the header for what each measures and what the
 * browser path costs in a headless environment.
 */
export type Transport = 'browser' | 'http';

/**
 * `browser` everywhere, which is the point of the suite: the tile says a real
 * Chrome got through, not that a solver can compute a payload.
 *
 * It was `http` on Lambda from 2026-09-24 to 2026-09-26, on the reasoning that
 * the challenge-frame spoofing needs an out-of-process iframe and that
 * `--single-process` makes OOPIF impossible, so `browser` could not work here
 * at all. That was wrong, and it is written down because it cost two days and
 * reads plausibly.
 *
 * `--single-process` does preclude OOPIF, and it does not matter: it turns site
 * isolation off, so the challenge iframe is never out-of-process to begin with.
 * It runs in the page's own renderer and inherits the page-level
 * `Emulation.setUserAgentOverride` for free — `installIdentityBridge` is inert
 * here, not required. What actually failed was two launch flags, and the error
 * message hid both by naming neither value:
 *
 *   `navigator.webdriver` was `true`, because
 *   `--disable-blink-features=AutomationControlled` was in the local launch and
 *   missing from the Lambda one. Every other identity field matched. That is
 *   the error that read as "the frame did not inherit the profile".
 *
 *   `Origin` was absent from the challenge's own POST, because
 *   @sparticuz/chromium ships `--disable-web-security`. `browser.ts` filters it
 *   out now.
 *
 * Both are in `#checks/browser.js` with the evidence. With them fixed, the
 * deployed function solves these targets over a real browser: grainger and
 * idealista `ok` on two consecutive hand-run probes (grainger 23.9s and 50.8s,
 * idealista 17.1s and 16.1s), saks skipping on a banned address exactly as it
 * does over `http`. The `--single-process` crash seen while reproducing this on
 * a laptop is a macOS artefact and does not appear on Lambda.
 *
 * The cost is real and it is time, not reliability: ~20-50s a target against
 * ~5s over `http`, which is why `BUDGET_MS` matters and why these run serially.
 *
 * To compare the two transports on the deployed function without touching what
 * the status page reports, invoke the canary directly with
 * `{"only":["grainger"],"transport":"http"}`. A direct invocation is not a Step
 * Function execution, and the heartbeat is pinged by the state machine, so it
 * colours nothing. `#canary-types.js` has the payload.
 */
const browserOrHttp: Transport = 'browser';

/**
 * What each DataDome check points at, taken from the matching example in
 * `examples/src/datadome/`. Keep them in step: the example is where a target
 * gets debugged by hand, and a URL that only lives here is one nobody can
 * reproduce.
 *
 * See `DataDomeCheckName` for why these are front doors rather than the
 * deep-page targets the examples also carry.
 */
export const targets: Record<DataDomeCheckName, Target> = {
  // Three were commented out here on 2026-09-06, all failing from Lambda:
  //
  //   anthropologie  solver returned HTTP 500 `dd.solve.failed`
  //   bestwestern    solver returned HTTP 500 `dd.solve.failed`
  //   yelp           verification failed: HTTP 403
  //
  // The first two were diagnosed as one bug owed upstream: the solver receives
  // the challenge served to a datacentre address and cannot build a payload for
  // it. That diagnosis was half right. What fixed `anthropologie` was this
  // repo's own change — the checks run in a real browser on Lambda again, so
  // the challenge is no longer one built from four requests out of a datacentre
  // NAT. Re-measured 2026-09-26 and it solves, so it is back.
  //
  // The other two are still out and each for its own reason, neither of them
  // the one written here before:
  //
  //   bestwestern  the solve completes and the site declines it — the
  //                examples' exit code 2, which is the address rather than the
  //                payload. Nothing here reaches it.
  //   yelp         still fails outright over the browser transport, so
  //                whatever it is, the transport was not it. It wants its own
  //                measurement rather than riding in on this one.
  //
  // bestwestern: { transport: 'browser', url: 'https://www.bestwestern.com/' },
  // yelp: { transport: 'browser', url: 'https://biz.yelp.com/signup' },
  anthropologie: {
    transport: browserOrHttp,
    url: 'https://www.anthropologie.com/',
  },
  'github-signup': {
    transport: browserOrHttp,
    url: 'https://github.com/signup',
  },
  grainger: { transport: browserOrHttp, url: 'https://www.grainger.com/' },
  idealista: { transport: browserOrHttp, url: 'https://www.idealista.com/' },
  saks: { transport: browserOrHttp, url: 'https://www.saksfifthavenue.com/' },
};

/**
 * What both transports are called with. `timeoutMs` is the wall clock this
 * attempt may spend; only the browser path honours it, because only the
 * browser path can spend a minute on one attempt — the four requests below
 * carry `TIMEOUT_MS` each from the examples and finish in seconds.
 */
type SolveArgs = {
  config: CheckConfig;
  log: Logger;
  targetUrl: string;
  timeoutMs?: number;
};

/** The browser-free flow: four undici requests from one address. */
const solveOverHttp = async ({
  config,
  log,
  targetUrl,
}: SolveArgs): Promise<{
  detail: string;
  ok: boolean;
  skipped: boolean;
}> => {
  // No proxy configured means every request — the challenge, the solve and
  // the submission — goes out from the Lambda's own address. The clearance
  // cookie is bound to whichever address submitted it, so the one rule is that
  // all four steps agree; a single dispatcher (or none) is what enforces it.
  const proxy = config.proxy.datadome
    ? pinSession(config.proxy.datadome).url
    : undefined;
  const dispatch = proxy ? { dispatcher: new ProxyAgent(proxy) } : {};

  // 1. Trip the challenge.
  const blocked = await fetch(targetUrl, {
    ...dispatch,
    headers: navigationHeaders(),
  });
  const blockedHtml = await blocked.text();
  log.debug(
    { bytes: blockedHtml.length, status: blocked.status, targetUrl },
    'fetched target'
  );

  const dd = parseBlockPage(blockedHtml);
  if (!dd) {
    // The site let this IP through. That is the address we came from talking,
    // not a solver fault — report it rather than calling it a pass or a
    // failure.
    return {
      detail: 'no challenge to solve',
      ok: true,
      skipped: true,
    };
  }
  if (dd.t === 'bv') {
    // A banned visitor. DataDome has already decided about this address and
    // serves `t: "bv"` instead of a challenge, so there is no interstitial, no
    // captcha, and no payload the solver could build — the verdict is about
    // where the request came from, not about anything in it.
    //
    // Reported rather than failed, for the same reason the examples give it
    // its own exit code: retrying sends the same address to the same answer,
    // and calling it a failed solve blames the solver for an exit IP's
    // reputation. That is how a board goes red for something no commit can
    // fix. It is cured by leaving from somewhere else, not by changing code.
    return {
      detail: 'DataDome reports this IP is banned (t="bv")',
      ok: true,
      skipped: true,
    };
  }

  log.debug(
    { cid: dd.cid, type: dd.rt === 'c' ? 'captcha' : 'interstitial' },
    'challenge'
  );

  // 2. Fetch the challenge document the solver needs to read.
  const documentUrl = challengeDocumentUrl(dd, targetUrl);
  const document = await fetch(documentUrl, {
    ...dispatch,
    headers: documentHeaders(targetUrl),
  });
  const documentHtml = await document.text();
  log.debug(
    { bytes: documentHtml.length, status: document.status },
    'fetched challenge document'
  );

  // 2b. Fetch the challenge document's stylesheets over the same session. The
  //     solver stopped fetching these itself, and without them it measures the
  //     captcha slider on default geometry and reports no document fonts.
  const stylesheetAssets = await collectStylesheetAssets({
    documentHtml,
    documentUrl,
    fetchAsset: async (url) => {
      const asset = await fetch(url, {
        ...dispatch,
        headers: documentHeaders(targetUrl),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!asset.ok) throw new Error(`HTTP ${asset.status}`);
      return asset.text();
    },
  });
  log.debug({ stylesheets: stylesheetAssets.length }, 'fetched stylesheets');

  // 2c. Newer challenge documents load the DataDome collector as an external
  //     `defer` script on captcha-delivery.com instead of inlining it, and
  //     `/dd/solve` does not fetch it for you — a missing one now answers 422
  //     `dd.script.missing`. Same session as the document, same as 2b.
  const externalScripts = await Promise.all(
    extractExternalScriptUrls(documentHtml, documentUrl).map(async (url) => {
      const script = await fetch(url, {
        ...dispatch,
        headers: documentHeaders(targetUrl),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!script.ok) throw new Error(`HTTP ${script.status}`);
      return { body: await script.text(), url };
    })
  );
  log.debug(
    { externalScripts: externalScripts.length },
    'fetched external scripts'
  );

  // 3. Ask the on-prem solver to build the submission — but not to send it.
  const solved = await fetch(solveEndpoint(config.solverUrl), {
    body: JSON.stringify(
      solveRequestBody({
        dd,
        documentHtml,
        documentUrl,
        externalScripts,
        proxy,
        stylesheetAssets,
        targetUrl,
      })
    ),
    headers: {
      'content-type': 'application/json',
      ...(config.solverApiKey ? { 'x-api-key': config.solverApiKey } : {}),
    },
    method: 'POST',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!solved.ok) {
    const body = (await solved.text()).slice(0, 300);

    // The solver reaches the same `bv` verdict server-side and answers 422
    // `dd.ip.banned`. Same fact as the `t: "bv"` above, arrived at from the
    // other end, so it gets the same treatment — a burned exit address is not
    // a solver outage.
    if (solved.status === 422 && body.includes('dd.ip.banned'))
      return {
        detail: 'the solver reports this IP is banned',
        ok: true,
        skipped: true,
      };

    throw new Error(`solver returned HTTP ${solved.status}: ${body}`);
  }
  const prepared = checkPreparedSubmission(
    (await solved.json()) as PreparedSubmission
  );
  log.debug({}, 'solver returned a prepared submission');

  // 4. Submit it ourselves, over the same proxy session. Captcha solves carry
  //    their payload in the query string (GET); interstitials post a body.
  const submitted = await fetch(prepared.url, {
    ...(prepared.body === undefined ? {} : { body: prepared.body }),
    ...dispatch,
    headers: submissionHeaders(prepared),
    method: prepared.body === undefined ? 'GET' : 'POST',
  });
  const cookie = readClearanceCookie(await submitted.text());
  log.debug({ status: submitted.status }, 'submitted');

  // Prove it: the request that 403'd should now return the real page.
  const verified = await fetch(targetUrl, {
    ...dispatch,
    headers: { ...navigationHeaders(), cookie: `datadome=${cookie}` },
  });
  const html = await verified.text();
  const title = pageTitle(html);
  log.debug(
    { bytes: html.length, status: verified.status, title },
    'verified against the target'
  );

  if (verified.status !== 200)
    throw new Error(`verification failed: HTTP ${verified.status}`);

  return {
    detail: title ?? `HTTP ${verified.status}`,
    ok: true,
    skipped: false,
  };
};

/**
 * Playwright defaults that DataDome can see, dropped.
 *
 * `--enable-automation` is the one that matters — it sets
 * `navigator.webdriver` — and `--force-color-profile=srgb` is a value no
 * ordinary Chrome carries. The examples drop the same two in
 * `datadome/browser-target.ts`; the list lives in both places because the two
 * launches are in different repos, so keep them in step.
 */
const AUTOMATION_DEFAULTS = [
  '--enable-automation',
  '--force-color-profile=srgb',
];

/**
 * `viewport: null` means the page is the window, so the window size is the
 * screen geometry the solver samples. The examples use the same figure.
 *
 * `--screen-info` because headless Chrome reports an 800x600 `screen` whatever
 * the window size, and a 1200x904 window on a screen smaller than itself is a
 * shape no real browser has. Upstream that alone sent every headless saks run
 * to a captcha whose cookie the target then refused, 0 of 8. Pinning the
 * screen to the window took it to 7 of 7 (examples 28f47dd, which only does it
 * headless — Lambda has no other mode).
 */
const WINDOW_ARGS = ['--window-size=1200,904', '--screen-info={1200x904}'];

/**
 * The most one browser attempt may spend, and below the 60s API function
 * timeout on purpose. `solve()` defaults to 120s, which outlives the
 * invocation carrying it — and an invocation cut off mid-solve returns nothing
 * at all, where this returns a red check with a reason. The schedule has
 * fifteen minutes and does not need the smaller number; one value that both
 * paths can honour is worth more than two.
 */
const BROWSER_SOLVE_TIMEOUT_MS = 45_000;

/**
 * The whole check's wall clock, retries included, ten seconds under the API
 * function's 60s so there is time to build a response and log it. See the
 * retry in `datadomeCheck` for why one attempt's timeout is not enough on its
 * own.
 */
const BUDGET_MS = 50_000;

/**
 * True when the run ran out of patience because there was nothing to solve.
 *
 * DataDome does not challenge everyone. From an address it already trusts the
 * target just serves the page, no `dd` object is ever seen, and `solve` waits
 * out its timeout — which reads as a failure and is not one. It is the same
 * judgement `solveOverHttp` makes when `parseBlockPage` finds no challenge,
 * and `browser-target.ts` makes it the same way upstream.
 *
 * Both halves matter. The message alone would swallow a genuine hang, so the
 * page also has to be sitting on the target's own host with a rendered body:
 * a challenge that never resolved leaves Chrome on geo.captcha-delivery.com,
 * and a navigation that died outright leaves it on `about:blank`.
 */
const servedDirectly = async (
  page: Page,
  targetUrl: string,
  error: unknown
): Promise<boolean> => {
  if ((error as Error).message !== 'Timed out waiting for DataDome challenge')
    return false;

  try {
    if (new URL(page.url()).hostname !== new URL(targetUrl).hostname)
      return false;

    return (await page.locator('body').innerText()).trim().length > 0;
  } catch {
    return false;
  }
};

/** The browser flow: Chrome makes every request, the solver computes the sensor. */
const solveInBrowser = async ({
  config,
  log,
  targetUrl,
  timeoutMs = BROWSER_SOLVE_TIMEOUT_MS,
}: SolveArgs): Promise<{
  detail: string;
  ok: boolean;
  skipped: boolean;
}> => {
  // One address for the whole flow, exactly as in `solveOverHttp`: the browser
  // egresses through this and `solve()` is told about it so the solver models
  // the same exit. `undefined` sends both out from here.
  const proxy = config.proxy.datadome
    ? pinSession(config.proxy.datadome).url
    : undefined;
  let launched: Launched | undefined;
  let page: Page | undefined;

  try {
    launched = await launch(proxy, log, {
      args: WINDOW_ARGS,
      ignoreDefaultArgs: AUTOMATION_DEFAULTS,
    });
    const browser: Browser = launched.browser;

    const browserContext = await browser.newContext({
      ignoreHTTPSErrors: true,
      timezoneId: 'America/New_York',
      // ⚠ NO `locale` HERE, unlike every akamai context in this repo.
      // Chromium's native Accept-Language ordering is part of the DataDome
      // request identity, and setting a locale rewrites it. The examples
      // carry the same warning on the same option.
      viewport: null,
    });
    page = await browserContext.newPage();

    const solved = await solveWithBrowser(page, {
      ...(proxy ? { proxy } : {}),
      ...(config.solverApiKey ? { solverApiKey: config.solverApiKey } : {}),
      solverUrl: config.solverUrl,
      // Whichever is less: what the caller's remaining budget allows, and what
      // one attempt is allowed to spend regardless.
      timeout: Math.min(timeoutMs, BROWSER_SOLVE_TIMEOUT_MS),
      url: targetUrl,
    });

    const title = await page.title().catch(() => undefined);
    log.debug(
      { status: solved.responseStatus, targetUrl, title, url: solved.url },
      'datadome cleared in the browser'
    );

    // The solver having accepted is not the same as the target having served
    // the page — a soft block answers 200 as readily as the real thing — so
    // the reported detail is what the page says it is, the same string
    // `solveOverHttp` reports from its verification fetch.
    if (solved.responseStatus !== 200)
      throw new Error(`verification failed: HTTP ${solved.responseStatus}`);

    return {
      detail: title ?? `HTTP ${solved.responseStatus}`,
      ok: true,
      skipped: false,
    };
  } catch (error) {
    // Three outcomes that are not failures, and each is the browser-path twin
    // of a branch in `solveOverHttp` above.
    if (error instanceof RateLimitError) {
      log.warn({ error: error.message, targetUrl }, 'datadome rate limited');

      return {
        detail: `rate limited: ${error.message}`,
        ok: true,
        skipped: true,
      };
    }

    // `t: "bv"` reached from the other end: the solver and the challenge both
    // say the address is burned, which no retry and no commit reaches.
    if (error instanceof BannedError)
      return { detail: error.message, ok: true, skipped: true };

    if (page && (await servedDirectly(page, targetUrl, error)))
      return { detail: 'no challenge to solve', ok: true, skipped: true };

    throw error;
  } finally {
    // The browser first, its profile directory second — `cleanup` removes the
    // directory `launch` gave this run — a server process never exits, so
    // leaving it behind is not an option.
    await launched?.browser.close().catch(() => undefined);
    await launched?.cleanup().catch(() => undefined);
  }
};

/**
 * A dead exit node surfaces as a transport error before DataDome is ever
 * reached. That is not a solve failure — the examples retry on a fresh
 * session and so do we.
 *
 * It matches on the undici shapes because that is where a dead session shows
 * up first; the browser path fails a navigation instead, which is a plain
 * error and simply spends the second attempt.
 */
const isTransport = (error: unknown): boolean =>
  (error instanceof TypeError && error.message === 'fetch failed') ||
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|Client network/i.test(
    (error as Error)?.message ?? ''
  );

export const datadomeCheck = async ({
  attempts = 2,
  check,
  config,
  log,
  targetUrl,
  transport,
}: {
  attempts?: number;
  check: CheckName;
  config: CheckConfig;
  log: Logger;
  targetUrl: string;
  transport: Transport;
}): Promise<CheckResult> => {
  const startedAt = Date.now();
  const chosen = config.datadomeTransport ?? transport;
  const solve = chosen === 'browser' ? solveInBrowser : solveOverHttp;
  let lastAttemptMs = 0;
  let lastError: unknown;

  for (let i = 1; i <= attempts; i += 1) {
    const spent = Date.now() - startedAt;

    /* ⚠ A SECOND ATTEMPT HAS TO FIT, AND A BROWSER ONE OFTEN DOES NOT.
     *
     * Two HTTP attempts are ten seconds and were never worth budgeting. Two
     * browser attempts are not: measured 2026-09-18, `grainger` alone solves
     * in 20.4s and the same check inside `--only=datadome` took 79.5s because
     * the first attempt failed and the second one ran. The API function has
     * 60s, and an invocation cut off there returns *nothing* — no red check,
     * no reason, just a monitor timeout, which is strictly worse than the
     * failure it was retrying.
     *
     * So the retry is spent only when the clock says it can be. The previous
     * attempt is the estimate for the next one, which is the only estimate
     * available and a fair one: these fail slowly (a solve that runs out of
     * patience) far more often than they fail fast. */
    if (i > 1 && BUDGET_MS - spent < lastAttemptMs) {
      log.warn(
        { attempts: i - 1, check, lastAttemptMs, spent, transport: chosen },
        'no budget left for another datadome attempt'
      );
      break;
    }

    const attemptStartedAt = Date.now();

    try {
      const { detail, ok, skipped } = await solve({
        config,
        log,
        targetUrl,
        timeoutMs: BUDGET_MS - spent,
      });
      return { check, detail, durationMs: Date.now() - startedAt, ok, skipped };
    } catch (error) {
      lastAttemptMs = Date.now() - attemptStartedAt;
      lastError = error;
      log.warn(
        {
          attempt: i,
          attempts,
          check,
          error: (error as Error).message,
          transport: chosen,
        },
        isTransport(error) ? 'dead exit node' : 'check attempt failed'
      );
    }
  }

  return {
    check,
    detail: isTransport(lastError)
      ? config.proxy.datadome
        ? 'proxy session failed'
        : 'network error'
      : ((lastError as Error)?.message ?? 'unknown'),
    durationMs: Date.now() - startedAt,
    ok: false,
  };
};

/**
 * One check per target, built from the map rather than written out.
 *
 * Six near-identical exported functions is the shape this replaced, and the
 * cost of that shape is that a new target is only wired up if you remember all
 * three places — the map, the function, and the record in `checks.ts`. Here
 * `targets` is the single list, and a name missing from `DataDomeCheckName`
 * fails the build.
 */
export const datadomeChecks: Record<DataDomeCheckName, Check> =
  Object.fromEntries(
    Object.entries(targets).map(([check, { transport, url }]) => [
      check,
      async ({
        config,
        ...args
      }: {
        config: CheckConfig;
        log: Logger;
      }): Promise<CheckResult> =>
        datadomeCheck({
          ...args,
          check: check as DataDomeCheckName,
          config,
          targetUrl: url,
          transport,
        }),
    ])
  ) as Record<DataDomeCheckName, Check>;
