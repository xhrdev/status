/**
 * What the scheduled sweep fails on, and when it pings the heartbeat.
 *
 * The regression this covers is a real outage: `comcast` was on
 * `#common/advisory.js` from 2026-09-28, the deployed sweep threw on any red
 * regardless, and 29 consecutive hourly executions failed — no BetterStack
 * heartbeat, and the pipeline red the whole time. The list said the failure
 * was expected; only `run-checks.ts` was reading it.
 *
 * `allChecks` is mocked because the point is the gating decision and nothing
 * below it: a real run needs a browser, a solver and three minutes. The
 * heartbeat is mocked for the same reason — what is pinned is that it is
 * pinged *only* on a pass, which is the whole contract the status page leans
 * on.
 */
import assert from 'node:assert/strict';
import { before, describe, it, mock } from 'node:test';

import type { CheckName, CheckResult } from '#checks/types.js';

// A failing result for each name, so a test only has to say which checks ran.
const failing = (check: CheckName): CheckResult => ({
  check,
  detail: `${check} failed`,
  durationMs: 1,
  ok: false,
});

const passing = (check: CheckName): CheckResult => ({
  check,
  detail: 'ok',
  durationMs: 1,
  ok: true,
});

// Declared structurally rather than as `typeof import(…)`: the module has to
// be imported after `mock.module` runs, so there is no value to take a type
// from at this point.
// eslint-disable-next-line no-unused-vars -- function-type parameter
type Sweep = (_args: {
  only?: CheckName[];
  transport?: 'browser' | 'http';
}) => Promise<CheckResult[]>;

let sweep: Sweep;
let results: CheckResult[] = [];
let pings = 0;

before(async () => {
  // A Proxy rather than a fresh object per test: `mock.module` captures the
  // exported value once, so the binding has to be one stable reference that
  // reads `results` on every access. The sweep only ever does
  // `Object.entries(allChecks)`, so `ownKeys` + `get` is the whole surface.
  const allChecks = new Proxy({} as Record<string, unknown>, {
    get: (_target, property) => {
      const result = results.find(({ check }) => check === property);

      return result ? async () => result : undefined;
    },
    getOwnPropertyDescriptor: () => ({
      configurable: true,
      enumerable: true,
    }),
    ownKeys: () => results.map(({ check }) => check),
  });

  // Experimental, and enabled deliberately: `npm test` passes
  // `--experimental-test-module-mocks` for exactly this.
  // eslint-disable-next-line n/no-unsupported-features/node-builtins
  mock.module('#checks/checks.js', { exports: { allChecks } });
  // eslint-disable-next-line n/no-unsupported-features/node-builtins
  mock.module('#common/healthcheck.js', {
    exports: { handler: async () => (pings += 1) },
  });

  ({ run: sweep } = await import('#common/canary.js'));
});

const runScheduled = async (): Promise<CheckResult[]> => sweep({});

describe('what the scheduled sweep fails on', () => {
  it('passes when every check passed, and pings the heartbeat once', async () => {
    results = [passing('hc'), passing('aa')];
    pings = 0;

    assert.deepEqual(await runScheduled(), results);
    assert.equal(pings, 1);
  });

  it('fails on a check that gates, and pings nothing', async () => {
    results = [passing('hc'), failing('aa')];
    pings = 0;

    await assert.rejects(runScheduled(), /checks failed: aa \(aa failed\)/u);
    assert.equal(pings, 0, 'a failed sweep must not ping the heartbeat');
  });

  it('does not fail on an advisory check, and still returns its result', async () => {
    // chewy and saks are both on the advisory list. comcast was the original
    // case, the 2026-10-08 scheduled runs, until it came off on 2026-10-12.
    results = [passing('hc'), failing('chewy'), failing('saks')];
    pings = 0;

    const returned = await runScheduled();

    assert.deepEqual(returned, results, 'the failures are still reported');
    assert.equal(
      returned.filter(({ ok }) => !ok).length,
      2,
      'advisory does not mean hidden'
    );
    assert.equal(pings, 1, 'advisory failures do not withhold the heartbeat');
  });

  it('names only the gating checks when both kinds failed', async () => {
    results = [failing('saks'), failing('aa')];
    pings = 0;

    // `saks` must not appear: the thrown message is what the journal
    // surfaces, and an advisory failure in it sends someone after the wrong
    // thing.
    await assert.rejects(runScheduled(), (error: Error) => {
      assert.match(error.message, /aa \(aa failed\)/u);
      assert.doesNotMatch(error.message, /saks/u);
      return true;
    });
    assert.equal(pings, 0);
  });

  it('returns instead of throwing for a hand-run probe, and pings nothing', async () => {
    results = [failing('aa')];
    pings = 0;

    // A probe that fails is the answer, not an invocation error to alarm on.
    // It is also not a scheduled pass, so the heartbeat stays where it was.
    assert.deepEqual(await sweep({ only: ['aa'] }), results);
    assert.equal(pings, 0, 'a probe must never colour the status page');
  });
});
