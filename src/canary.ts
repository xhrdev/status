/**
 * The scheduled sweep: runs every check against the on-prem demo box, serially,
 * and pings the BetterStack heartbeat only if every check that gates passed —
 * which is every one not on `#common/advisory.js`. A missing heartbeat is what
 * BetterStack turns into an incident, so a failure here is what turns
 * status.xhrdev.com red.
 *
 * Runs from the systemd timer (`status-canary.timer`, every 4 hours, the same
 * cadence the EventBridge schedule kept). A hand-run probe works too:
 *
 *   node dist/canary.js --only=comcast,ca-edd
 *   transport=http node dist/canary.js --only=grainger
 *
 * A run carrying either flag is a hand-run probe rather than the schedule: it
 * runs what it asked for, on the transport it asked for, and returns the
 * answer whatever it was — an experiment that fails is the answer, not an
 * invocation error worth alarming on. The timer sends neither flag, so it
 * keeps failing (and withholding the heartbeat) on a failed check exactly as
 * before.
 *
 * Serial on purpose: each browser check wants ~500MB while it runs, they all
 * share one egress address, and the sites should not see several concurrent
 * sessions from a single address — which is itself a signal.
 */
import { debugLog as log } from '@skilbjo/logger';

import { allChecks } from '#checks/checks.js';
import { checkConfig } from '#common/environment-variables.js';
import { isAdvisory } from '#common/advisory.js';
import * as healthcheck from '#common/healthcheck.js';
import type { CheckConfig, CheckName, CheckResult } from '#checks/types.js';

/**
 * Either field set makes the run a probe; both undefined is the schedule.
 * The same shape the lambda payload had — see the header for why a probe
 * does not gate and does not ping.
 */
export type SweepArgs = {
  /** Run these checks instead of all of them. */
  only?: CheckName[];
  /** Force the DataDome checks onto one transport, overriding the target. */
  transport?: 'browser' | 'http';
};

const runSerially = async (
  config: CheckConfig,
  only: CheckName[] | undefined
): Promise<CheckResult[]> => {
  const results: CheckResult[] = [];
  const selected = only?.length
    ? Object.entries(allChecks).filter(([name]) =>
        only.includes(name as CheckName)
      )
    : Object.entries(allChecks);

  for (const [name, check] of selected) {
    log.debug({ check: name }, 'starting check');
    const result = await check({ config, log });

    results.push(result);
    console.log(
      `${result.ok ? 'RESULT: SUCCESS' : 'RESULT: FAIL'} - ${name}` +
        `${result.skipped ? ' (skipped)' : ''} - ${result.detail ?? ''} ` +
        `[${result.durationMs}ms]`
    );
  }

  return results;
};

/**
 * The sweep itself. Throws on a gating failure — for the timer, the non-zero
 * exit is the alarm; for the heartbeat, the throw is what stops it being
 * pinged.
 */
export const run = async ({
  only,
  transport,
}: SweepArgs): Promise<CheckResult[]> => {
  const probe = Boolean(only?.length || transport);

  const results = await runSerially(
    {
      ...checkConfig,
      ...(transport ? { datadomeTransport: transport } : {}),
    },
    only
  );

  if (probe) {
    log.debug({ results }, 'probe results');
    return results;
  }

  const failed = results.filter(({ ok }) => !ok);
  const skipped = results.filter(({ skipped: s }) => s);

  /* Advisory failures are reported and do not fail the run.
   *
   * `#common/advisory.js` is the list and the whole argument for each entry;
   * what matters here is that it is a gating decision the sweep honours. On
   * the Lambda deployment this replaces, the deployed canary ignored the
   * list for a week: 29 consecutive hourly executions failed on `comcast` —
   * advisory since 2026-09-28 for exactly the nondeterminism it was failing
   * on — took the heartbeat down with them, and left the pipeline red the
   * whole time.
   *
   * The split is deliberately not `skipped`. A `skipped` result is the check
   * saying "nothing failed and a retry cannot help" about its own run — a
   * rate-limited budget, a refused address, a challenge that was never
   * offered — and it carries `ok: true`. This is the opposite: the check
   * failed, says so, and the policy above it says that failure is expected
   * from here. Both are in `results` either way, which is what the journal
   * reads. */
  const gating = failed.filter(({ check }) => !isAdvisory(check));
  const advisory = failed.filter(({ check }) => isAdvisory(check));

  log.debug(
    {
      advisory: advisory.length,
      failed: failed.length,
      gating: gating.length,
      results,
      skipped: skipped.length,
    },
    'results'
  );

  console.log(
    `\n${results.length - failed.length}/${results.length} checks passed against ${checkConfig.solverUrl}` +
      ` (${skipped.length} skipped)`
  );

  if (advisory.length) {
    console.log(
      `advisory, not failing the run: ${advisory
        .map(({ check, detail }) => `${check} (${detail})`)
        .join(', ')}`
    );
  }

  if (gating.length) {
    // The throw is the alarm: no heartbeat ping below, and the message names
    // the checks so the journal says which and why.
    throw new Error(
      `checks failed: ${gating
        .map(({ check, detail }) => `${check} (${detail})`)
        .join(', ')}`
    );
  }

  // Only reached when everything that gates passed. The heartbeat is what
  // turns green on the status page; a 503 from BetterStack is swallowed
  // inside as maintenance.
  await healthcheck.handler();
  console.log('heartbeat pinged');

  return results;
};

/**
 * `--only=comcast,ca-edd` — specific checks for a probe. Anything unknown
 * fails loudly rather than being silently dropped from the run.
 */
const parseOnly = (): CheckName[] | undefined => {
  const flag = process.argv
    .find((arg) => arg.startsWith('--only='))
    ?.split('=')[1];

  if (!flag) return undefined;

  const names = flag
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  const unknown = names.filter((name) => !Object.hasOwn(allChecks, name));

  if (unknown.length) {
    console.error(
      `unknown check(s): ${unknown.join(', ')}\n` +
        `available: ${Object.keys(allChecks).join(', ')}`
    );
    process.exit(1);
  }

  return names as CheckName[];
};

/** `transport=http` (or `--transport=http`) forces the DataDome lane over. */
const parseTransport = (): 'browser' | 'http' | undefined => {
  const fromEnv = process.env['transport'];
  const fromFlag = process.argv
    .find((arg) => arg.startsWith('--transport='))
    ?.split('=')[1];

  const chosen = fromFlag ?? fromEnv;

  return chosen === 'browser' || chosen === 'http' ? chosen : undefined;
};

// Run as `node dist/canary.js`; a test imports `run` without tripping this.
if (process.argv[1]?.endsWith('canary.js')) {
  const only = parseOnly();
  const transport = parseTransport();

  try {
    await run({
      ...(only ? { only } : {}),
      ...(transport ? { transport } : {}),
    });
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
