/**
 * Akamai SBSD checks — a reduced port of `examples/src/akamai/sbsd/aa.ts` and
 * `examples/src/akamai/sbsd/hilton.ts`.
 *
 * SBSD is Akamai's second scoring channel, and it is not a variation on the
 * `_abck` sensor beside it in `sensor.ts` — it is a different transport with a
 * different shape. The sensor lane is a websocket conversation that runs until
 * the cookie is accepted; SBSD is one POST to `/akamai/sbsd/generate-session`
 * that returns a ledger of bodies, and the page's own carrier POSTs are then
 * rewritten with those rows, FIFO, for the five minutes the ledger is bound to
 * that document. `attach()` from the examples does all of it; what is here is
 * the browser lifecycle, the per-target landmarks, and the reporting.
 *
 * ## all three run headless, and the reasons they used to not are gone
 *
 * There were two, and neither survives.
 *
 *   1. **Speech-synthesis voices.** The ledger request used to carry
 *      `speechSynthesis.getVoices()` counts and the sandbox refused a ledger
 *      for a desktop Chrome reporting none, which no runner and no Lambda can
 *      produce. The counts are not part of the request any more -- the server
 *      derives them from the profile -- and the examples verified aa.com
 *      solving headless with `getVoices` stubbed to `[]`, which is that
 *      environment exactly.
 *   2. **hilton refusing headless Chrome.** It did: a solve landing on round 5
 *      headed sat at `~-1~` past round 30 headless, which is what
 *      @sparticuz/chromium being headless-shell made fatal. Re-measured on
 *      2026-09-08 across three headless runs -- round 5, results page, every
 *      time. Whether the five-field ledger request moved it or hilton's own
 *      scoring changed is not established, only that the old claim is dead.
 *
 * So there is no environment gate on this lane any more. What is left is the
 * exit address, and it is not the same answer for every target: `aircanada`
 * solves from Lambda directly, while `aa` is refused at the door from every
 * datacentre address tried. See `#environment-variables.js` for those
 * measurements, and the denial branch below for how a refusal is reported.
 *
 * ## what a desktop run of this actually measured
 *
 * Worth writing down, because the two lanes fail separately and the logs make
 * them look like one failure. Run headed on a macOS desktop against
 * hilton.com, 2026-09-02:
 *
 *     [sbsd] Bundle captured: 567155 bytes from /.well-known/sbsd/23af6a
 *     [sbsd] Ledger issued: cap=3 nonce=c29057d9-…
 *     [sbsd] Row 0: 3470 bytes / Row 1: 4511 / Row 2: 4651
 *     settled on the real document (carriers: 1)
 *     [abck] Cookie update: round=17 rval=-1 accepted=false
 *
 * The SBSD lane did everything it exists to do: found the bundle, got a
 * ledger, and spent all three rows on the page's own carriers. What did not
 * happen is `_abck` acceptance — a *different* channel, which hilton runs
 * alongside SBSD and which the examples document as the address-sensitive one
 * ("one desktop address measured 2/4 direct, then 0/2 after another handful of
 * runs; an ISP proxy held 4/4"). aa.com refused the same way from the same
 * address, twice.
 *
 * So a red run here is three questions and not one: did the bundle get found,
 * did the ledger get spent, and did the sensor get accepted. The examples mark
 * both of these advisory in their own CI for the third reason, and that is the
 * right prior to carry into reading a failure here.
 */
import type { Browser, Page } from 'playwright-core';
import type { Logger } from '@skilbjo/logger';

import { isAdvisory } from '#common/advisory.js';
import { attach } from '#examples/akamai/sbsd/solver.js';
import { PROFILE } from '#examples/profile.js';
import { pinSession } from '#examples/proxy.js';
import { RateLimitError } from '#examples/rate-limit.js';
import { isDenied } from '#checks/akamai/sensor.js';
import {
  applyOverrides,
  isTunnelFailure,
  launch,
  type Launched,
  resourceReport,
  settledContent,
  sleep,
  watchRequests,
} from '#checks/browser.js';
import type {
  AkamaiSbsdCheckName,
  CheckConfig,
  CheckResult,
} from '#checks/types.js';

/**
 * What a finished oakley sign-in attempt amounts to, from the two things that
 * can be read off it: where the page is, and what the session cookie says.
 *
 * Pure and exported so the verdict has a test. The previous check was one
 * `waitForURL` and nothing else, and it was wrong in a way that cost a day to
 * see: on 2026-10-10 it failed 12 of 24 scheduled runs with "the sign-in did
 * not leave the login page: https://www.oakley.com/en-us" -- a URL that
 * satisfies its own success predicate. The URL had changed within seconds;
 * `waitForURL` also waits for the `load` event by default, the landing page
 * never finished loading inside 30s, and the timeout was reported as a failed
 * sign-in.
 *
 * Two things are read instead. The URL, waited for at `commit` rather than
 * `load`, answers "did the login POST go through". The `User_Status` cookie
 * answers the question the URL cannot: Hybris sets it to `anonymous|Guest`
 * before sign-in and to the customer's identity after, so a guest bounced to
 * the homepage has a URL that looks like success and a cookie that does not.
 * That is what examples' own oakley asserts, and it is stricter than this was.
 *
 * ⚠ The cookie is a disqualifier only when it is *positively* anonymous. Its
 * absence passes, and says so in the detail. That asymmetry is deliberate: the
 * cookie has been read on a workstation but never from Lambda, so requiring it
 * would risk turning real passes red on an assumption this suite cannot yet
 * check. If the detail shows it is always present, tighten it.
 *
 * The value is never returned or logged -- after sign-in it is the customer's
 * identity -- only whether it was there and whether it said guest.
 */
export const judgeOakleySignIn = ({
  url,
  userStatus,
}: {
  url: string;
  userStatus: string | undefined;
}): { detail: string; ok: true } | { ok: false; reason: string } => {
  const { pathname } = new URL(url);

  if (
    pathname.startsWith('/en-us/login') ||
    pathname.includes('j_spring_security_check')
  )
    return {
      ok: false,
      reason: `the sign-in did not leave the login page: ${url}`,
    };

  if (userStatus?.startsWith('anonymous'))
    return {
      ok: false,
      reason:
        `left the login page but the session is still a guest ` +
        `(User_Status is anonymous): ${url}`,
    };

  return {
    detail:
      `signed in, landed on ${pathname}` +
      (userStatus ? '' : ' (no User_Status cookie to confirm the session)'),
    ok: true,
  };
};

/**
 * Per-target facts, and nothing else — everything about the channel itself is
 * in the examples' `attach()`.
 *
 * `landmarks` is what proves we got through, and both entries are deliberately
 * more than one selector where the target allows it: Akamai's denial page is
 * not empty, it renders a header and a footer, so matching a single stray
 * element passes on the block. They are asserted after a *fresh* navigation,
 * never on the document that was already open — that one may have been served
 * before the cookie was accepted.
 */
export const sbsdTargets: Record<
  AkamaiSbsdCheckName,
  {
    landmarks: string[];
    origin: string;
    /**
     * Who answers `_abck`. `'solver'` (the default) stubs the page's sensor
     * script and waits for `solveAbck()`; `'page'` leaves it alone, for a
     * property that does not gate this document on the sensor at all.
     */
    sensor?: 'page' | 'solver';
    /**
     * Run after the landmarks, for a target whose real assertion is something
     * the page does rather than something it contains. Only `oakley` has one,
     * and returns the `detail` the check reports.
     *
     * It is deliberately the last thing: the landmarks have already proved the
     * solver got a real document, so anything this throws is about the property
     * and not about Akamai.
     */
    // eslint-disable-next-line no-unused-vars -- function-type member
    then?: (page: Page, config: CheckConfig) => Promise<string>;
    url: string;
  }
> = {
  /**
   * aa.com serves the SBSD bundle from a per-property obfuscated path next to
   * the `_abck` sensor script, not from `/.well-known/sbsd`, which is the
   * thing worth checking here: the path is discovered from the UUID `v=` on
   * the bundle's `src`. If that detection ever breaks, no ledger is requested
   * at all and this fails loudly rather than quietly scoring worse.
   *
   * `/booking/find-flights` is served as "Access Denied" to an ordinary
   * browser, so reaching the search form is the whole result — there is no
   * partial version of it to mistake for a pass.
   */
  aa: {
    landmarks: ['#matOriginAirport', '#matDestinationAirport'],
    origin: 'https://www.aa.com',
    url: 'https://www.aa.com/booking/find-flights',
  },
  /**
   * The SBSD-only target, and the reason it is worth having: it is the one
   * check here that measures the channel on its own.
   *
   * aircanada does not gate this document on `_abck`. An ordinary Chrome is
   * served the booking page with `_abck=~-1~`, and 35 rounds of solving the
   * sensor changed neither the cookie nor the page — so `sensor: 'page'`
   * leaves the page's own sensor script alone and the solver answers SBSD and
   * nothing else. A red here is an SBSD result with nothing else mixed into
   * it, which is exactly what `aa` and `hilton` cannot give you: both run both
   * lanes, so their failures have to be read twice.
   *
   * `www.aircanada.com/` itself is an unprotected region chooser. The
   * application behind it is the protected part, which is the usual shape and
   * the usual way a survey concludes a site is unprotected.
   */
  aircanada: {
    // The booking widget and its origin/destination control, which is the same
    // thing `aa` asserts on and for the same reason: the widget is the
    // application the protection is in front of, so reaching it is the result.
    //
    // Third landmark in three weeks, so the reasoning matters more than the
    // selectors. It was the `where can we take you` heading until 2026-09-09,
    // when the page started leading with a fares promo instead and the widget
    // stopped carrying a heading at all. It was then the widget's own BEM
    // class names (`.bkmg-container-locations__origin`), and on 2026-09-18
    // those were gone too — nothing blocked either time: the ledger was
    // issued, the rows were spent, and the check sat waiting on a string
    // someone had renamed. Copy moves with marketing and classes move with
    // the stylesheet.
    //
    // These are the Angular component *element* names. Air Canada's booking
    // app renders as custom elements — `ac-bkmg-desktop` wrapping
    // `ac-trip-selector`, `ac-dynamic-locations`, `abc-date-picker` — and a
    // component's selector is part of its own source rather than of its
    // presentation, so it survives a restyle and a copy change both. It is
    // also not English: unlike the `aria-label`s, which carry the resolved
    // city (`ALA Almaty Departing from`) and so move with the locale and the
    // caller's address.
    //
    // Two of them, per this record's rule: Akamai's denial page renders a
    // header and a footer, but it does not boot the Angular app, so neither of
    // these exists on it.
    landmarks: ['ac-bkmg-desktop', 'ac-dynamic-locations'],
    origin: 'https://www.aircanada.com',
    sensor: 'page',
    url: 'https://www.aircanada.com/home/ca/en/aco/flights',
  },
  /**
   * chewy.com, and ⚠ ADVISORY SINCE 2026-10-09 — from Lambda there is no SBSD
   * channel on this property at all, so the assertion below cannot be
   * satisfied. `#common/advisory.js` carries the evidence; the short version
   * is that every scheduled run reports the same 748-byte bootstrap, and the
   * solver's egress log sees only a POST to
   * `/149e9513-01fa-4fb0-aad4-566afd725d1b/…/tl` — the Akamai *sensor*
   * telemetry endpoint — before giving up on SBSD discovery after 45s.
   *
   * What follows was written off a clean solve and is kept because it is the
   * only record that the channel was ever here. Read it as a description of
   * that solve, not of what Lambda gets today.
   *
   * chewy.com, SBSD-only on the homepage — no `_abck` sensor script was
   * captured there, so `sensor: 'page'` leaves it alone the same way
   * `aircanada` does, and the ledger answer alone is what gets the page
   * through.
   *
   * `isDenied` in `#checks/akamai/sensor.js` already matches chewy's block
   * page (`No treats beyond this point`) — the examples' own upstream script
   * only asserts title + that denial string, with no landmark to copy. BEM
   * classes (`.chewy-logo`, `.desktop-header__search`) looked promising
   * probed from one clean solve but did not hold on the next: the homepage's
   * markup varies between loads (A/B-tested or personalised — not just the
   * denial-vs-real split), so a class present on one clean solve was absent
   * from another. `data-testid` attributes are QA test hooks and did not
   * move between samples; `cart-link` and `account-link` are each unique in
   * the DOM (not `header-link`, which is 40+) and absent from the block
   * template (0 `data-testid` attributes on it at all).
   */
  chewy: {
    landmarks: ['[data-testid="cart-link"]', '[data-testid="account-link"]'],
    origin: 'https://www.chewy.com',
    sensor: 'page',
    url: 'https://www.chewy.com/',
  },
  /**
   * hilton runs both Akamai lanes at once — the bundle gates the first
   * document, the sensor gates everything after it — which is what makes it
   * the target worth having despite being the one that cannot run headless.
   *
   * The example goes on to fill the search form and assert on a results page.
   * That is not ported: a canary wants the cheapest thing that distinguishes
   * "Akamai served us the real page" from "Akamai blocked us", and the
   * destination combobox only exists on the former. The same reasoning is why
   * `comcast` here stops at the login form instead of logging in.
   */
  hilton: {
    landmarks: ['#location-input'],
    origin: 'https://www.hilton.com',
    url: 'https://www.hilton.com/en/',
  },
  /**
   * oakley.com, and the only check here that signs in.
   *
   * That is the point of it rather than an accident: the login POST is the one
   * thing that proves the session the solver earned is accepted *at POST time*,
   * and reaching the form does not — Akamai serves the form to a browser it has
   * already decided against. So `then` is where the assertion lives, and the
   * landmarks only get us as far as the real form.
   *
   * `ca-edd` argues the opposite way in `sensor.ts` and both are right: there,
   * signing in would exercise CA EDD's own auth for no extra signal about the
   * solver, and risk an account. Here it is the signal. See `oakleyCredentials`
   * in `#common/environment-variables.js` for the cost that buys.
   */
  oakley: {
    landmarks: ['#loginForm'],
    origin: 'https://www.oakley.com',
    /**
     * Signed in is two readings, judged by `judgeOakleySignIn`: the page left
     * the login page, and the `User_Status` cookie is not `anonymous`. A failed
     * sign-in bounces back to the login page, usually with `?error`, so the URL
     * is what separates the two and the title is not — both render the same
     * shell. The cookie catches the other way to look signed in: a guest sent
     * on to the homepage.
     */
    then: async (page, config) => {
      const credentials = config.credentials.oakley;

      if (!credentials)
        throw new Error(
          'no oakley credentials are configured for this run — set ' +
            'OAKLEY_USERNAME and OAKLEY_PASSWORD (see .env.example)'
        );

      const form = page.locator('#loginForm');
      await form.locator('input[name="j_username"]').fill(credentials.username);
      await form.locator('input[name="j_password"]').fill(credentials.password);
      /* Submitted without a click — the same fix as examples' oakley, and for
       * the same measured reason. The page's OneTrust banner takes any click
       * as a consent decision and Tealium applies it with `location.reload()`,
       * queued behind the login POST the click started. From a workstation the
       * reload wins and the POST never leaves (0/8 clicked, 6/6 with this). In
       * Lambda the POST usually commits first and the reload then lands on the
       * page it committed to, which fits what the failures look like here: the
       * URL reaches `/en-us` and `load` never fires. `requestSubmit()` runs the
       * form's own submit handlers without the click the banner listens for. */
      await form.evaluate((element) =>
        (element as HTMLFormElement).requestSubmit()
      );

      /* `commit`, not the default `load`. This is the line that was wrong: see
       * `judgeOakleySignIn` for the 12-of-24 failure it produced. The question
       * here is only "did the login POST redirect us off the login page", and
       * a commit answers that the moment the redirect lands, however long the
       * landing page's tag-manager requests take to finish. */
      const left = await page
        .waitForURL(
          (url) => {
            const { pathname } = new URL(url);

            return (
              !pathname.startsWith('/en-us/login') &&
              !pathname.includes('j_spring_security_check')
            );
          },
          { timeout: 30_000, waitUntil: 'commit' }
        )
        .then(() => true)
        .catch(() => false);

      /* The cookie rides on the redirect's response, which `commit` has
       * already seen, so this is a short grace period and not a wait for
       * something slow. It is bounded at 3s because when the cookie is simply
       * not visible from here the loop runs to its limit on every pass, and
       * this suite's clock is the thing it can least afford to spend. Skipped
       * when we never left the login page: there is nothing to confirm. */
      const readUserStatus = async (): Promise<string | undefined> =>
        (await page.context().cookies('https://www.oakley.com')).find(
          ({ name }) => name === 'User_Status'
        )?.value;

      let userStatus = left ? await readUserStatus() : undefined;
      for (
        let waited = 0;
        left &&
        (!userStatus || userStatus.startsWith('anonymous')) &&
        waited < 3_000;
        waited += 500
      ) {
        await sleep(500);
        userStatus = await readUserStatus();
      }

      const verdict = judgeOakleySignIn({ url: page.url(), userStatus });

      if (!verdict.ok) throw new Error(verdict.reason);

      return verdict.detail;
    },
    url: 'https://www.oakley.com/en-us/login',
  },
};

/**
 * How long the main frame has to stay quiet before the document is taken to be
 * the real one rather than the bootstrap.
 */
const QUIET_MS = 5000;
/**
 * How long to wait for the first carrier to be answered, which in Lambda is
 * mostly the ledger round-trip and not the page.
 *
 * Was 60s, and that was inside the spread. Measured on aircanada from the
 * deployed canary, 2026-10-08 to 10-11, seconds from solve start to `Ledger
 * issued`: bimodal, ~37.5s normally and 56-65s in a slow mode that has been
 * the common case since the afternoon of 10-10. Every aircanada failure in
 * that window — 9 attempts — was the slow mode with the ledger landing at
 * 64.6-65.4s, a second or two after this deadline had already given up and
 * reported "no SBSD carrier was answered". Locally the same ledger takes ~6s,
 * which is why none of it reproduces off Lambda.
 *
 * 90s covers the slow mode with margin and still fits a retry inside
 * `SBSD_BUDGET_MS`: a first attempt that times out costs ~94s, leaving 146s.
 * It only costs anything when no carrier is answered at all. Why the ledger
 * takes 37s in Lambda — most of it before the POST, in the bounded realm
 * waits and the live-DOM snapshot — is a separate question this does not
 * answer. */
const SETTLE_DEADLINE_MS = 90_000;

/**
 * How long `solveAbck()` gets before the check gives up on it.
 *
 * **`attach()` does not bound itself, and that is not a hypothetical.** A run
 * against aa.com from a residential address went 39 rounds over ten minutes,
 * every one answered `rval=-1 accepted=false`, and it was still going when it
 * was killed. There is no round cap and no deadline inside the handle, so
 * without this a check hangs until something outside it intervenes — the
 * sweep runs serially, so one unbounded solve is the whole run's budget spent
 * on one target, and the API would rather answer a red check with a reason
 * than sit a monitor on a solve that never returns.
 *
 * 120s is generous against a solve that lands: the examples reach an accepted
 * cookie inside ten rounds when they reach one. Past that the address is being
 * refused, and more rounds is not what fixes that.
 */
const SOLVE_DEADLINE_MS = 120_000;

/** Rejects with `message` if `work` has not settled inside `ms`. */
const withDeadline = async <T>(
  work: Promise<T>,
  ms: number,
  message: string
): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(message));
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * Swallow the asynchronous throws that tearing this down produces, and nothing
 * else.
 *
 * `attach()` keeps a WebSocket open and answers each frame by calling
 * `page.evaluate`. It exposes no way to close that socket — the handle is
 * `carriersAnswered` and `solveAbck`, and neither ends the session — so when a
 * check gives up on a solve and closes the browser, frames still in flight
 * land on a dead page. Playwright rejects those, nothing is awaiting them, and
 * the rejection surfaces from a `process.nextTick` inside undici's websocket
 * receiver: unreachable from the try/catch around the check.
 *
 * The examples get away with it because they are scripts with a
 * `process.on('unhandledRejection')` that exits. A server process cannot —
 * the process crashing loses every check in flight and every monitor answer
 * they owed, and the API dies with a stack trace instead of a red check with
 * a reason.
 *
 * So the message is matched narrowly and anything else is rethrown, which is
 * what Node would have done anyway. Installed once at module load rather than
 * per check: the API can serve several of these at a time, and adding and
 * removing a process-global listener around overlapping calls is its own bug.
 *
 * The real fix belongs upstream — `attach()` returning a `close()` — and this
 * can go when it does.
 *
 * ## the route lane throws this too, and not with a message you can guess
 *
 * `aa` killed the runtime twice on the same teardown, reporting it differently
 * each time — `apiResponse.text: Response has been disposed`, then
 * `route.fetch: Request context disposed` — both from `fetchForRoute` inside
 * `serveScript`, with this listener's rethrow as the top frame. `attach` leaves
 * a router installed, the router serves scripts, and Playwright disposes a
 * route's response and its request context when the page goes away. So it is
 * the race above by another path: work in flight against a browser the check
 * has finished with.
 *
 * Matching each message as it appears is a losing game — that is two spellings
 * of one condition, and Playwright owes us no third. So the *class* is matched
 * as well: these arrive as `TargetClosedError`, which the bundler renames
 * (`TargetClosedError2`), hence the prefix test rather than an equality one.
 *
 * The messages stay because not every one of them is that class, and neither
 * test is a superset of the other.
 *
 * Worth saying why this surfaced now rather than being a regression: `aa` was
 * reported `skipped` for a refused address until the Akamai lane got its own
 * egress, so it never reached the part of the solve that serves scripts. The
 * `finally` below now unroutes every page rather than one, which is what stops
 * the race rather than tolerating it.
 */
const CLOSED_TARGET =
  /Target (?:page|closed)|context or browser has been closed|Target crashed|(?:Request context|Response has been) disposed/iu;

/**
 * Matched narrowly and rethrown otherwise, which is what Node would have done
 * anyway.
 */
const isClosedTarget = (reason: unknown): boolean =>
  reason instanceof Error &&
  (reason.name.startsWith('TargetClosedError') ||
    CLOSED_TARGET.test(reason.message));

/* ⚠ NO `uncaughtException` HANDLER HERE, DELIBERATELY.
 *
 * One was added in 8a90bba to stop a failing `aa` from killing the local
 * `--only=sbsd` run, and the browser routes stopped answering on Lambda in
 * that same deploy. It is a suspect rather than a proven cause, and a strong
 * one: installing the handler is what stops Node from dying, so a throw that
 * used to end the process now returns to a promise chain that may never
 * settle — and an invocation that never settles is exactly the hang that was
 * observed. It stays out until it can come back with a measurement behind it.
 *
 * The local run dying at the first failure is the lesser problem, and it is a
 * runner concern rather than a server one: the API gives every check its own
 * request. */
process.on('unhandledRejection', (reason) => {
  if (isClosedTarget(reason)) return;

  throw reason;
});

/**
 * Wait for the document the solve should run against.
 *
 * The first document a protected property serves is a small Akamai bootstrap
 * that reloads itself once its SBSD carrier has been answered, so whatever is
 * open when `goto` resolves is usually not the page to solve `_abck` against.
 * Starting there is a race the reload wins: it destroys the execution context
 * the sensor submissions are sent from, mid-round.
 *
 * Both conditions are necessary and the examples paid for learning that. A
 * carrier having been answered says the bootstrap has done its job and the
 * reload is coming; the quiet window says it has arrived. Waiting on the quiet
 * window alone returns during the pause *before* the first carrier fires,
 * which on aa.com is several seconds long. Counting documents instead was the
 * first attempt and it does not work either — aa serves two before it settles
 * on some runs and three on others.
 */
const settle = async ({
  carriersAnswered,
  lastDocumentAt,
  page,
}: {
  carriersAnswered: () => number;
  lastDocumentAt: () => number;
  page: Page;
}): Promise<void> => {
  const deadline = Date.now() + SETTLE_DEADLINE_MS;

  while (
    (carriersAnswered() === 0 || Date.now() - lastDocumentAt() < QUIET_MS) &&
    Date.now() < deadline
  )
    await sleep(500);

  await page.waitForLoadState('domcontentloaded').catch(() => undefined);
  await sleep(1500);
};

/**
 * Track when the main frame last received a document.
 *
 * Redirects are documents too and a bounce is not a reload, so 3xx is not
 * counted. A 403 is: Akamai's block page is an ordinary document, and it is
 * usually the one that reloads itself.
 */
const trackDocuments = (page: Page): (() => number) => {
  let at = Date.now();

  page.on('response', (response) => {
    const request = response.request();
    if (
      request.resourceType() === 'document' &&
      request.frame() === page.mainFrame() &&
      !(response.status() >= 300 && response.status() < 400)
    )
      at = Date.now();
  });

  return () => at;
};

/**
 * What document we were actually left holding, for a failure message.
 *
 * Every field here is chosen to separate the two documents that look the same
 * to `solveAbck()`: the target's real page, and something that is not it. The
 * byte count does most of the work — aa.com's search page measured 312 KB
 * here and an Akamai bootstrap is a couple of KB — and the URL says whether
 * the self-reload the bootstrap is supposed to perform ever happened.
 *
 * Never throws: this runs on a path that is already failing, and a summary
 * that fails to be collected must not replace the error it was explaining.
 */
const pageSummary = async (page: Page): Promise<string> => {
  try {
    const html = await settledContent(page);

    return [
      `url=${page.url()}`,
      `title=${JSON.stringify(await page.title().catch(() => '?'))}`,
      `html=${html.length}b`,
      `denied=${isDenied(html)}`,
    ].join(' ');
  } catch (error) {
    return `page unreadable: ${(error as Error).message}`;
  }
};

const attemptSbsd = async ({
  check,
  config,
  log,
  timeoutMs = 90_000,
}: {
  check: AkamaiSbsdCheckName;
  config: CheckConfig;
  log: Logger;
  timeoutMs?: number;
}): Promise<CheckResult> => {
  const startedAt = Date.now();
  const {
    landmarks,
    origin,
    sensor = 'solver',
    then,
    url,
  } = sbsdTargets[check];
  const proxy = config.proxy.akamai
    ? pinSession(config.proxy.akamai).url
    : undefined;
  let launched: Launched | undefined;
  let watch: ReturnType<typeof watchRequests> | undefined;

  try {
    launched = await launch(proxy, log, { identity: true });
    const browser: Browser = launched.browser;
    const browserContext = await browser.newContext({
      ignoreHTTPSErrors: true,
      locale: 'en-US',
      // The bundle's carriers are ordinary page requests and the route handler
      // has to see every one of them. A service worker answering from cache is
      // a carrier that never reaches us, and a ledger row that is never spent
      // puts every later row one behind.
      serviceWorkers: 'block',
      timezoneId: PROFILE.timezone,
      userAgent: PROFILE.userAgent,
      viewport: null,
    });
    const page = await browserContext.newPage();
    watch = watchRequests(page);
    await applyOverrides(page);

    const lastDocumentAt = trackDocuments(page);

    // Installed before the first navigation: the SBSD carrier fires during the
    // bootstrap document, and a router attached afterwards would miss it.
    //
    // Note that `attach` reaches the solver over the global fetch, with no
    // dispatcher — so when `config.proxy.akamai` is set the browser goes through it
    // and the ledger request does not. That is the right way round (the ledger
    // is our own control traffic, not the visitor's) and it is only worth
    // knowing if the solver is ever moved somewhere this box cannot reach
    // directly.
    const akamai = attach(page, {
      host: config.solverUrl,
      origin,
      sensor,
      ...(config.solverApiKey ? { solverApiKey: config.solverApiKey } : {}),
    });

    log.debug({ check, url }, 'starting akamai sbsd solve');
    await page.goto(url, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
    await settle({
      carriersAnswered: () => akamai.carriersAnswered(),
      lastDocumentAt,
      page,
    });
    log.debug(
      { carriers: akamai.carriersAnswered(), check, document: page.url() },
      'settled on the real document'
    );

    /* ⚠ THE DENIAL CHECK COMES BEFORE `solveAbck()`, NOT AFTER IT.
     *
     * On a property that runs both lanes, Akamai's block page is an ordinary
     * document and it carries no `_abck` sensor script. So a document we were
     * refused reaches `solveAbck()` first, which rejects with "no _abck sensor
     * script was captured on this page — if the property only runs SBSD, do
     * not call solveAbck()". That sentence is aimed at someone who wired the
     * lanes up wrong, and it is what the deployed canary reported for a
     * straightforward refusal: the SBSD lane had done its whole job, the
     * bootstrap had reloaded, and the address was turned away on the reload.
     *
     * Reading the document here costs one `content()` and turns that into the
     * thing it actually is. It is deliberately not a `settledContent` retry
     * loop — the page has already been settled above. */
    if (isDenied(await settledContent(page))) {
      const carriers = akamai.carriersAnswered();
      const detail =
        `Access Denied on the document the SBSD lane produced — ${carriers} ` +
        'carrier(s) were answered';

      /* SPENT CARRIERS DECIDE WHETHER THIS IS AN OUTAGE.
       *
       * With at least one answered, the channel did everything it exists to
       * do — bundle found, ledger issued, rows spent on the page's own
       * carriers — and the refusal landed on the reload afterwards. That is
       * the exit address, not the solver, and no retry from the same address
       * changes it. Reported the way `RateLimitError` is a few lines below,
       * and for the same reason: a spent budget and a refused address are both
       * "nothing failed and trying again cannot help".
       *
       * ⚠ WITH NONE ANSWERED IT IS A REAL FAILURE and stays red. A solver
       * regression shows up here — no bundle found, no ledger issued, no row
       * spent — and that must not be filed under the address. This is the
       * whole reason the branch reads `carriers` rather than just the
       * denial. */
      if (carriers > 0) {
        log.warn({ carriers, check, detail }, 'sbsd exit address refused');

        return {
          check,
          detail: `${detail}, so the ledger was spent and the exit address was refused anyway`,
          durationMs: Date.now() - startedAt,
          ok: true,
          skipped: true,
        };
      }

      throw new Error(`${detail} — the SBSD lane never got a row spent`);
    }

    /* Wrapped so an `_abck` failure says WHICH document it failed on.
     *
     * The canary reported "no _abck sensor script was captured on this page"
     * and that sentence, on its own, cannot distinguish the two things that
     * produce it: a block page (an ordinary document, no sensor script on it)
     * and a bootstrap that never reloaded (also no sensor script, because the
     * real page was never served). The denial branch above rules out the
     * first, so what is left is worth naming rather than guessing at — the
     * URL and title say immediately which document we were left holding. */
    if (sensor === 'solver') {
      try {
        await withDeadline(
          akamai.solveAbck(),
          SOLVE_DEADLINE_MS,
          `_abck was not accepted within ${SOLVE_DEADLINE_MS / 1000}s`
        );
      } catch (error) {
        const seen = await pageSummary(page);

        throw new Error(
          `${(error as Error).message} [carriers=${akamai.carriersAnswered()} ${seen}]`,
          { cause: error }
        );
      }
    } else if (akamai.carriersAnswered() === 0) {
      /* The only assertion left on an SBSD-only target, so it has to be made
       * explicitly. With no `_abck` stage there is nothing that fails when the
       * channel does nothing at all, and aircanada serves its booking page to
       * an ordinary browser — so a solver that found no bundle, or issued no
       * ledger, would otherwise walk straight past the landmark and report a
       * pass for a page it had no hand in. */
      throw new Error(
        `no SBSD carrier was answered [${await pageSummary(page)}]`
      );
    }

    const cookies = Object.fromEntries(
      (await browserContext.cookies(origin)).map(({ name, value }) => [
        name,
        value,
      ])
    );
    log.debug(
      {
        abck: cookies['_abck']?.split('~')[1],
        carriers: akamai.carriersAnswered(),
        check,
        sensor,
      },
      sensor === 'solver' ? '_abck accepted' : 'sbsd carriers spent'
    );

    // Proven on a fresh navigation rather than on the document already open:
    // that one may have been served before `_abck` was accepted, and a page
    // rendered from cache proves nothing.
    await page.goto(url, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });

    const html = await settledContent(page);
    if (isDenied(html)) throw new Error('Access Denied');

    // `.first()`: a landmark may legitimately match more than once (a heading
    // that also appears in a nav), and strict mode would make that an error
    // rather than a match. Each landmark still has to be found on its own.
    //
    // Wrapped for the same reason the `_abck` stage above is: playwright's
    // timeout names the selector and nothing else, and the two documents that
    // produce it are the ones worth telling apart — the page we wanted with a
    // landmark that has been renamed under us, and some other document
    // entirely. `pageSummary` is one `content()` and it answers that.
    for (const landmark of landmarks) {
      try {
        await page.locator(landmark).first().waitFor({ timeout: 60_000 });
      } catch (error) {
        throw new Error(
          `landmark ${landmark} never appeared [${await pageSummary(page)}]`,
          { cause: error }
        );
      }
    }

    const detail = then
      ? await then(page, config)
      : `reached "${await page.title()}"`;
    log.debug({ check, detail, finalUrl: page.url() }, 'akamai sbsd solved');

    return { check, detail, durationMs: Date.now() - startedAt, ok: true };
  } catch (error) {
    const { fields, summary } = await resourceReport();

    // A spent rate-limit budget is not a failed solve and retrying cannot help,
    // so it is reported as its own thing rather than as an outage — the same
    // treatment the examples give it with their own exit code.
    if (error instanceof RateLimitError) {
      log.warn({ check, error: error.message }, 'sbsd solver rate limited');

      return {
        check,
        detail: `rate limited: ${error.message}`,
        durationMs: Date.now() - startedAt,
        ok: true,
        skipped: true,
      };
    }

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
      {
        check,
        error: (error as Error).message,
        ...fields,
        // What the page was still waiting for. Empty when the failure was not a
        // stall; for a stall it is the only record of which request held it.
        inflight: watch?.report() ?? [],
      },
      'akamai sbsd check failed'
    );

    return {
      check,
      detail: `${(error as Error).message} ${summary}`,
      durationMs: Date.now() - startedAt,
      ok: false,
    };
  } finally {
    // Before the browser goes, or Playwright prints the whole intercepted
    // response back as an unhandled route-callback error — `attach` leaves a
    // router installed for the carriers.
    //
    // Every page of every context, not just the first of the first: these
    // targets navigate across hosts mid-solve and `attach` installs a router on
    // each document it discovers, so unrouting one page leaves the others
    // serving scripts into a browser that is closing under them. That is the
    // `Request context disposed` crash — see CLOSED_TARGET above.
    await Promise.all(
      (launched?.browser.contexts() ?? []).flatMap((context) =>
        context
          .pages()
          .map(async (page) =>
            page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined)
          )
      )
    );
    await launched?.browser.close().catch(() => undefined);
    await launched?.cleanup().catch(() => undefined);
  }
};

/**
 * How long one target may spend across all its attempts.
 *
 * Sized so the retry pays for itself only where it can help. `hilton` solves
 * in 114-125s deployed and is reliable at it, so a second attempt never fits
 * and is never spent; `aa` solves in 58-77s, so one does. That is the right way
 * round — the flaky target is the fast one.
 */
const SBSD_BUDGET_MS = 240_000;

/**
 * SBSD failures are probabilistic, so give a target a second go when the clock
 * allows it.
 *
 * `aa` is the case. It is the most exit-address-sensitive target in the suite —
 * the examples say so outright, and quantify the sensitivity as cumulative:
 * "one desktop address measured 2/4 direct, then 0/2 after another handful of
 * runs, while an ISP proxy held 4/4". Consecutive scheduled runs measured it
 * both ways within four minutes: one reporting `carriers=0` on a 2503-byte
 * bootstrap that never reloaded, the next reaching "American Airlines -
 * Advanced search" in 57.8s. Nothing changed in between.
 *
 * The retry is modelled on `datadomeCheck`'s and gated the same way, on whether
 * the previous attempt's duration still fits the budget. The previous attempt
 * is the only estimate available for the next one and a fair one.
 *
 * A `skipped` result is never retried, and that falls out rather than being
 * special-cased: `skipped` carries `ok: true`. Those are the two outcomes that
 * say the address is spent — a rate-limited budget and a refused exit — and the
 * code producing them explains at length that trying again from the same
 * address cannot change them.
 */
const sbsdCheck = async (args: {
  check: AkamaiSbsdCheckName;
  config: CheckConfig;
  log: Logger;
  timeoutMs?: number;
}): Promise<CheckResult> => {
  const startedAt = Date.now();
  const first = await attemptSbsd(args);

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
      'sbsd attempt failed, advisory so not retrying'
    );

    return first;
  }

  const spent = Date.now() - startedAt;

  // The first attempt is the estimate for the second, which is the only
  // estimate available and a fair one: these fail slowly far more often than
  // they fail fast.
  if (SBSD_BUDGET_MS - spent < spent) {
    args.log.warn(
      { check: args.check, detail: first.detail, spent },
      'sbsd attempt failed, no budget left for another'
    );

    return first;
  }

  args.log.warn(
    { check: args.check, detail: first.detail, spent },
    'sbsd attempt failed, retrying'
  );

  const second = await attemptSbsd(args);

  // `durationMs` covers both attempts: the board should show what the check
  // cost, not what its last attempt cost.
  return { ...second, durationMs: Date.now() - startedAt };
};

/** One check per SBSD target, built from `sbsdTargets` for the same reason the DataDome ones are. */
export const sbsdChecks: Record<
  AkamaiSbsdCheckName,
  // eslint-disable-next-line no-unused-vars -- function-type members
  (args: { config: CheckConfig; log: Logger }) => Promise<CheckResult>
> = {
  aa: async (args) => sbsdCheck({ ...args, check: 'aa' }),
  aircanada: async (args) => sbsdCheck({ ...args, check: 'aircanada' }),
  chewy: async (args) => sbsdCheck({ ...args, check: 'chewy' }),
  hilton: async (args) => sbsdCheck({ ...args, check: 'hilton' }),
  oakley: async (args) => sbsdCheck({ ...args, check: 'oakley' }),
};
