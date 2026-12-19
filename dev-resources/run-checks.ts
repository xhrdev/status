#!/usr/bin/env node
/**
 * Runs the checks the way `make ci` and a developer do — locally, against the
 * on-prem demo box, with a real browser rather than the Lambda chromium layer.
 *
 *   npm run checks
 *   npm run checks -- --only=datadome
 *   npm run checks -- --only=grainger --headed
 *
 * Exits non-zero if any check failed, so it can gate a deploy.
 */
import { debugLog as log } from '@skilbjo/logger';

import { allChecks } from '#checks/checks.js';
import { checkConfig } from '#common/environment-variables.js';
import { isAdvisory } from '#common/advisory.js';
import type { CheckName, CheckResult } from '#checks/types.js';

/** Now a browser group too — `--only=datadome` needs a chrome. */
const DATADOME: CheckName[] = [
  'github-signup',
  'grainger',
  'idealista',
  // 'anthropologie',
  // 'bestwestern',
  'saks',
  // 'yelp',
];
/** Akamai's `_abck` sensor lane. */
const SENSOR: CheckName[] = ['comcast', 'ca-edd'];
/**
 * Akamai's SBSD lane. All three run headless as of 2026-09-08 — hilton was the
 * last holdout and no longer refuses one. Worth having as its own group so the
 * channel can be exercised without paying for the sensor pair beside it.
 *
 * `aircanada` is the one that measures SBSD alone — it does not gate on
 * `_abck`, so its result has nothing else mixed into it.
 */
const SBSD: CheckName[] = ['aa', 'aircanada', 'chewy', 'hilton'];

const groups: Record<string, CheckName[]> = {
  akamai: [...SENSOR, ...SBSD],
  /**
   * Everything that needs a browser, which since 2026-09-18 is the DataDome
   * three as well — they run through the Playwright bridge now rather than
   * undici. See `#checks/datadome.js`.
   */
  browser: [...DATADOME, ...SENSOR, ...SBSD],
  datadome: DATADOME,
  /** Everything that does not — what CI can run without a chrome. */
  http: ['hc'],
  sbsd: SBSD,
  sensor: SENSOR,
};

const flag = (name: string): string | undefined =>
  process.argv
    .find((arg) => arg.startsWith(`--${name}=`))
    ?.split('=')
    .slice(1)
    .join('=');

const only = flag('only');

const selected: CheckName[] = only
  ? (groups[only] ?? [only as CheckName])
  : (Object.keys(allChecks) as CheckName[]);

const unknown = selected.filter((name) => !(name in allChecks));
if (unknown.length) {
  console.error(
    `unknown check(s): ${unknown.join(', ')}\navailable: ${Object.keys(allChecks).join(', ')}, or a group: ${Object.keys(groups).join(', ')}`
  );
  process.exit(1);
}

// The same config the lambda uses — a local run and a deployed run differ only
// in which browser the Akamai checks drive.
const config = checkConfig;

const results: CheckResult[] = [];

for (const name of selected) {
  const started = Date.now();
  console.log(`\n--- ${name}`);

  const result = await allChecks[name]({ config, log });
  results.push(result);

  const outcome = result.ok
    ? 'RESULT: SUCCESS'
    : isAdvisory(name)
      ? 'RESULT: FAIL (advisory)'
      : 'RESULT: FAIL';

  console.log(
    `${outcome} - ${name}${result.skipped ? ' (skipped)' : ''} - ${result.detail ?? ''} [${Date.now() - started}ms]`
  );
}

const failed = results.filter(({ ok }) => !ok);
// Advisory failures are reported in full and do not fail the run. Which ones
// and why is in `#common/advisory.js`; the short version is that these solve
// from a residential address and fail from a datacentre one, and CI only has
// the latter.
const blocking = failed.filter(({ check }) => !isAdvisory(check));
const advisory = failed.filter(({ check }) => isAdvisory(check));

console.log(
  `\n${results.length - failed.length}/${results.length} checks passed against ${config.solverUrl}`
);

const describe = (rows: CheckResult[]): string =>
  rows.map(({ check, detail }) => `${check} (${detail})`).join(', ');

if (advisory.length) {
  console.log(`advisory, not failing the run: ${describe(advisory)}`);
}

if (blocking.length) {
  console.log(`failed: ${describe(blocking)}`);
  process.exitCode = 1;
}
