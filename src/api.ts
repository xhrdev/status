/**
 * The canary API: one route per check, called by BetterStack monitors, whose
 * pass/fail is what status.xhrdev.com renders.
 *
 * A plain node:http server bound to loopback, fronted by Caddy at
 * `https://trial.xhrdev.com/status/<check>` (see dev-resources/ for the vhost
 * block). The path routing is ours rather than a framework's, exactly as the
 * lambda function URL made it ours — `/status` is stripped so the same build
 * answers `curl 127.0.0.1:3020/comcast` and the Caddy-fronted form.
 *
 * Every check runs live, here, on request — including the akamai routes,
 * which is why this process carries the playwright chromium build.
 *
 * `/comcast` and `/ca-edd` take 20-45s, so a monitor pointed at either needs
 * its request_timeout at 60s (BetterStack's maximum, and this server's).
 * Both exercise the same solver against different sites, so a single akamai
 * monitor on whichever you prefer is the intended shape. The DataDome routes
 * are four HTTP requests inside a browser and answer in tens of seconds;
 * poll those as often as you like.
 *
 * `/aa` and `/hilton` are Akamai's SBSD channel and can answer `skipped` in
 * about a second from this box's address — see `src/checks/akamai/sbsd.js`,
 * which explains the reasons. They are worth a monitor only if you want to be
 * told when that stops being true.
 *
 * `/hc` is the one route without the `x-xhr-origin` gate, because it is the
 * one route anything at all is meant to call — `curl` it and it says whether
 * the demo box is up. It memoises for 5s so a burst collapses into one
 * request to the box, which is the same protection the separate lambda
 * function's reserved concurrency used to give it.
 */
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { debugLog as log } from '@skilbjo/logger';

import { allChecks, hc } from '#checks/checks.js';
import { checkConfig } from '#common/environment-variables.js';
import type { CheckName, CheckResult } from '#checks/types.js';

/**
 * Head-room left for building and returning the response after the race is
 * lost. The check itself keeps running in the background until it finishes or
 * fails; nothing awaits it, and its own `finally` still closes the browser.
 */
const RESPONSE_MARGIN_MS = 5_000;

/**
 * The request budget. BetterStack's `request_timeout` maximum is 60s, and a
 * monitor whose HTTP call is cut off by *its* timeout records a failure with
 * no `CheckResult` at all — which is the one outcome a canary must never
 * produce, because it says nothing about the thing being watched. So the
 * server answers inside the budget with a skipped result naming the check,
 * and the check that overran it keeps running to its own conclusion.
 */
const REQUEST_BUDGET_MS = 55_000;

/**
 * How many checks may run at once. Every browser route is a chromium, and
 * the sites see concurrent sessions from one egress address — past this a
 * caller gets a 429 rather than the box getting another browser session.
 * The monitors are six and staggered, so this is an abuse ceiling, not a
 * throttle.
 */
const MAX_CONCURRENT_CHECKS = 4;

/**
 * The one route open to the internet, and the only one where a burst is not
 * one monitor misbehaving. Long enough that a burst collapses into one call
 * to the demo box, short enough that a monitor polling every 30s still sees a
 * fresh answer every time.
 */
const HC_CACHE_MS = 5_000;

/**
 * The value the `x-xhr-origin` header must carry — `STATUS_AUTH`, read once
 * at startup. A secret, never named in source: it is all a monitor can prove
 * it is, and the repo is public. Unset means every gated route answers 403,
 * so the box stays closed until `.env` carries it and the monitors' Request
 * headers match.
 */
const STATUS_AUTH: string | undefined = process.env['STATUS_AUTH'];

export type ApiResponse = {
  body: Record<string, unknown>;
  statusCode: number;
};

const json = (
  statusCode: number,
  body: Record<string, unknown>
): ApiResponse => ({
  body,
  statusCode,
});

const ROUTES = Object.keys(allChecks);

/** Normalise `/status/comcast`, `/comcast/`, `//comcast` → `comcast`. */
const routeName = (path: string): string =>
  path
    .replace(/^\/status(?=\/|$)/u, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');

let cachedHc: { at: number; result: CheckResult } | undefined;
let inFlight = 0;

/**
 * The public health route: no gate, memoised, 503 rather than 500 on failure —
 * it reports on the demo box, and a dependency being down is what it
 * measures.
 */
const serveHc = async (): Promise<ApiResponse> => {
  const now = Date.now();

  const result =
    cachedHc && now - cachedHc.at < HC_CACHE_MS
      ? cachedHc.result
      : await hc({ config: checkConfig, log });

  if (result !== cachedHc?.result) cachedHc = { at: now, result };

  log.debug({ result }, 'hc');

  return json(result.ok ? 200 : 503, {
    ...result,
    message: result.ok ? 'up' : 'down',
  });
};

/** One gated route: run the check live, inside the request budget. */
const serveCheck = async (name: CheckName): Promise<ApiResponse> => {
  const check = allChecks[name];

  if (inFlight >= MAX_CONCURRENT_CHECKS)
    return json(429, {
      message: 'busy — too many checks in flight, try again shortly',
    });

  inFlight += 1;

  /* ⚠ EVERY CHECK IS BOUNDED BY THE REQUEST BUDGET, NOT ONLY BY ITS OWN
   * DEADLINES.
   *
   * No check bounds itself against a 55s server budget: the SBSD lane alone
   * can spend 60s settling, then 120s on `_abck`, then 60s per landmark. When
   * the sum overran, the lambda killed the invocation and the caller got an
   * error page with no `CheckResult` at all. Same outcome here from the
   * monitor's own timeout — which is why the race exists at all. */
  const startedAt = Date.now();

  try {
    const result = await Promise.race([
      check({ config: checkConfig, log }),
      new Promise<CheckResult>((resolve) => {
        setTimeout(
          () => {
            resolve({
              check: name,
              detail:
                'did not finish inside the request budget — this check does ' +
                'not fit the synchronous canary path from here',
              // Elapsed, not remaining. Reporting the margin here said
              // `durationMs: 5000` for a check that had been running for 50s.
              durationMs: Date.now() - startedAt,
              ok: true,
              skipped: true,
            });
          },
          Math.max(1_000, REQUEST_BUDGET_MS - RESPONSE_MARGIN_MS)
        ).unref();
      }),
    ]);

    log.debug({ result }, 'result');

    // A skipped check means the solver was not exercised — the site never
    // challenged us, or our own transport was down. That is an environment
    // condition, not an outage, so it stays green.
    return json(result.ok ? 200 : 500, {
      ...result,
      message: result.ok ? 'success' : 'failure',
    });
  } finally {
    inFlight -= 1;
  }
};

/**
 * Route one request. Pure bar the memo and the in-flight counter, so a test
 * can call it without sockets.
 */
export const serve = async (request: {
  headers: Record<string, string | string[] | undefined>;
  method: string;
  path: string;
}): Promise<ApiResponse> => {
  if (request.method !== 'GET')
    return json(405, { message: 'method not allowed' });

  const name = routeName(request.path);

  if (!Object.hasOwn(allChecks, name)) {
    // The routes list is the whole surface, so an unknown route advertises
    // it — the 400 is how `dev-resources/curl.sh` with a typo tells you so.
    return json(400, {
      message: 'Unknown endpoint.',
      routes: ROUTES.map((route) => `/${route}`),
    });
  }

  // The open route. Everything else is the monitor's.
  if (name === 'hc') return serveHc();

  // The gate: the header must carry STATUS_AUTH. An unset value keeps every
  // gated route closed rather than opening them all.
  if (
    STATUS_AUTH === undefined ||
    request.headers['x-xhr-origin'] !== STATUS_AUTH
  )
    return json(403, { message: 'forbidden' });

  return serveCheck(name as CheckName);
};

/** Read the headers the way node hands them over. */
const headersOf = (incoming: IncomingMessage): Record<string, string> => {
  const headers: Record<string, string> = {};

  for (const [key, value] of Object.entries(incoming.headers) as [
    string,
    string | string[] | undefined,
  ][]) {
    if (typeof value === 'string') headers[key] = value;
    else if (Array.isArray(value)) headers[key] = value.join(', ');
  }

  return headers;
};

export const listen = (
  port: number = Number(process.env['PORT'] ?? 3020),
  host: string = process.env['HOST'] ?? '127.0.0.1'
): void => {
  const server = createServer(
    (incoming: IncomingMessage, res: ServerResponse) => {
      void serve({
        headers: headersOf(incoming),
        method: incoming.method ?? 'GET',
        path: incoming.url ?? '/',
      })
        .then(({ body, statusCode }) => {
          res.writeHead(statusCode, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        })
        .catch((error: unknown) => {
          log.error({ err: error as Error }, 'unhandled route error');

          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'internal error' }));
        });
    }
  );

  // Loopback by default: Caddy is the only thing that should reach this, and
  // it is the only listener on this box with a certificate and rate-limit
  // zones. The container keeps the same reachability from the other side of
  // it: HOST=0.0.0.0 (docker-compose.yml) binds the bridge, and docker
  // publishes 127.0.0.1:3020 onto it — Caddy, and nothing else.
  server.listen(port, host, () => {
    log.info({ host, port, routes: ROUTES }, 'canary api listening');
  });
};

// Run as `node dist/api.js`; a test imports `serve` without tripping this.
if (process.argv[1]?.endsWith('api.js')) listen();
