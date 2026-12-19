/**
 * Types only. The values live in `#common/environment-variables.js`, and the
 * two files together are the answer to "what is a check, and what is it
 * pointed at?".
 */
import type { Logger } from '@skilbjo/logger';

/**
 * Akamai's SBSD channel: one POST for a ledger of bodies, which the page's own
 * carrier requests are then rewritten with.
 *
 * **These can report `skipped` from a datacentre address and that is not a
 * bug.** See the header of `src/checks/akamai/sbsd.ts` for why.
 */
export type AkamaiSbsdCheckName =
  'aa' | 'aircanada' | 'chewy' | 'hilton' | 'oakley';

/** Akamai's `_abck` channel: the stateful websocket conversation. */
export type AkamaiSensorCheckName = 'ca-edd' | 'comcast';

// eslint-disable-next-line no-unused-vars -- function-type parameter
export type Check = (_args: {
  config: CheckConfig;
  log: Logger;
}) => Promise<CheckResult>;

/**
 * What a check is pointed at. Every check takes one; nothing reads it from
 * the environment.
 */
export type CheckConfig = {
  /**
   * Site logins, for the one check whose measurement is a completed sign-in
   * rather than a reached page. See `oakleyCredentials` in
   * `#common/environment-variables.js` for why that is the right assertion
   * there and the wrong one everywhere else.
   */
  credentials: { oakley: { password: string; username: string } | undefined };

  /**
   * Overrides the per-target transport in `src/checks/datadome.js`.
   * `undefined` — the scheduled case — leaves each target on the one it
   * chose. Set only by a hand-run invocation asking what the other transport
   * does here.
   */
  datadomeTransport: 'browser' | 'http' | undefined;

  /**
   * Egress proxy per vendor lane, session pinned per flow by the check that
   * uses it. `undefined` goes out from the caller's own address — deployed,
   * the box's own public IP.
   *
   * One value per lane rather than one for the suite because the two lanes
   * measured opposite answers on the same address, and a single setting
   * cannot hold both. See `proxyUrl` in `#common/environment-variables.js`
   * for the runs.
   */
  proxy: { akamai: string | undefined; datadome: string | undefined };
  solverApiKey: string | undefined;
  /** Base URL, e.g. `https://trial.xhrdev.com`. Paths are joined onto it. */
  solverUrl: string;
};

/** The set of checks this service knows how to run. */
export type CheckName =
  'hc' | AkamaiSbsdCheckName | AkamaiSensorCheckName | DataDomeCheckName;

/** What every check reports back, whether it ran in the API or the schedule. */
export type CheckResult = {
  check: CheckName;
  detail?: string;
  durationMs: number;
  ok: boolean;
  /**
   * `true` when the solver was not exercised, and the reason is the
   * environment rather than the solver. Two things reach it: a DataDome
   * target that never challenged (or banned) this address, and an SBSD check
   * on a host that cannot run one. Both stay green — a check we could not
   * run is not an outage — so `detail` is the only place the reason is
   * written down.
   */
  skipped?: boolean;
};

/**
 * DataDome targets. Every one of these is the same four requests against a
 * different URL, so adding one is a line in `targets` and a name here.
 *
 * All homepages, and that is a decision rather than an accident. DataDome
 * guards a listings or product page far harder than the front door —
 * `idealista` was pointed at a search-results page once and answered every
 * solve with a block page, which read as a broken solver for two weeks.
 *
 * That harder guarding is also the argument *for* a deep page: it tests more
 * of the solver than a landing page does. So the examples' deep-page targets
 * were measured on 2026-09-26 rather than left on the earlier reasoning, and
 * none of them can be a canary here yet:
 *
 *   etsy          the address is banned (examples' exit 4)
 *   allegro       the address is banned (examples' exit 4)
 *   neimanmarcus  fails outright
 *   alaska        fails outright
 *
 * A banned address reports `skipped`, so those two would be permanent green
 * tiles measuring nothing — the false green this file's `skipped` note is
 * about. Worth retrying if the exit address changes, and worth pointing at a
 * category or search page rather than a single listing if they do come in.
 */
export type DataDomeCheckName =
  // Commented out, not deleted — see `targets` in `src/checks/datadome.js`
  // for what each is waiting on and who is fixing it. Uncomment here and
  // there together; the `Record` types make a name in one place and not the
  // other a build failure, which is the point.
  // | 'bestwestern'
  // | 'yelp'
  | 'anthropologie'
  // Not a homepage — github.com/signup is the front door of the flow being
  // protected, the same tier as everything else here. Added 2026-09-28,
  // advisory: BANNED in 2 of 3 exit-IP profiles in examples' own matrix run.
  | 'github-signup'
  | 'grainger'
  | 'idealista'
  | 'saks';
