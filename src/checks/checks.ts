import { fetch } from 'undici';

import { caEdd, comcast } from '#checks/akamai/sensor.js';
import { sbsdChecks } from '#checks/akamai/sbsd.js';
import { datadomeChecks } from '#checks/datadome.js';
import type {
  AkamaiSbsdCheckName,
  AkamaiSensorCheckName,
  Check,
  CheckName,
  DataDomeCheckName,
} from '#checks/types.js';

/** Is the on-prem container up at all? Cheap, and the first thing to blame. */
export const hc: Check = async ({ config, log }) => {
  const startedAt = Date.now();
  try {
    const res = await fetch(new URL('/hc', config.solverUrl).href, {
      headers: config.solverApiKey ? { 'x-api-key': config.solverApiKey } : {},
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json()) as { status?: string };
    if (res.status !== 200 || body.status !== 'ok')
      throw new Error(`HTTP ${res.status} ${JSON.stringify(body)}`);

    return {
      check: 'hc',
      detail: 'ok',
      durationMs: Date.now() - startedAt,
      ok: true,
    };
  } catch (error) {
    log.warn({ error: (error as Error).message }, 'healthcheck failed');
    return {
      check: 'hc',
      detail: (error as Error).message,
      durationMs: Date.now() - startedAt,
      ok: false,
    };
  }
};

/**
 * The one check that needs neither a browser nor a solve: a single request to
 * `/hc`, 150ms, and the first thing to blame when everything else is red.
 *
 * The group name outlived its membership by design: the original `--only=http`
 * was this plus the DataDome targets, which have since moved to the browser
 * bridge — see `src/checks/datadome.js` for what that measures and what it
 * costs. This is what remains runnable with no browser at all.
 */
export const httpChecks: Record<'hc', Check> = { hc };

/**
 * The browser-bridge checks: a real chromium, 12-45s. Every process that runs
 * these needs the playwright chromium build — which is now every check but
 * `hc`.
 *
 * Three protections, three shapes. The sensor pair holds a websocket
 * conversation until `_abck` is accepted; the SBSD five spends a ledger of
 * bodies on the page's own carriers; the DataDome five walk an interstitial
 * or captcha and let Chrome submit it. `aa` is refused at the door from
 * datacentre space and reports that as a skip;
 * `src/checks/akamai/sbsd.js` says how a refusal is told apart from a
 * failure, and `src/checks/datadome.js` does the same for a ban.
 */
export const browserChecks: Record<
  AkamaiSbsdCheckName | AkamaiSensorCheckName | DataDomeCheckName,
  Check
> = {
  ...datadomeChecks,
  ...sbsdChecks,
  'ca-edd': caEdd,
  comcast,
};

/** Everything. Both the API and the schedule can run any of them. */
export const allChecks: Record<CheckName, Check> = {
  ...httpChecks,
  ...browserChecks,
};

export { caEdd, comcast, datadomeChecks, sbsdChecks };
