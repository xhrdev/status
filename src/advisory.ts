/**
 * Which checks are allowed to fail without failing the run.
 *
 * This is a gating policy, not a property of the check: everything on this
 * list still runs, and still reports exactly what it measured. What it changes
 * is whether a failure is allowed to turn something red.
 *
 * Two consumers:
 *
 *   - `dev-resources/run-checks.ts`, so `npm run checks` — and therefore
 *     `make ci` — does not exit non-zero because of one.
 *   - `src/canary.ts`, the scheduled sweep, so a run does not fail — and so
 *     the BetterStack heartbeat is not withheld — because of one.
 *
 * The second was hard-won on the Lambda deployment this repo replaces: the
 * pipeline had been red since 2026-10-08 on `comcast`, which had been on this
 * list since 2026-09-28 for exactly the nondeterminism it was failing on. The
 * list said "this is expected and must not gate" and the canary gated on it
 * anyway: 29 consecutive hourly executions failed, so the heartbeat never
 * pinged and the deploy never validated. A policy that only half the runners
 * honour is not a policy.
 *
 * ⚠ The cost is real and worth stating: the scheduled sweep is the only thing
 * that runs these from a datacentre address on a schedule, so it is the only
 * place the evidence for taking one *off* this list accumulates. Advisory
 * there means a target can rot quietly for as long as nobody reads the log.
 * The outcomes are still in every run's results, and the standard at the
 * bottom of this file is unchanged — what is gone is anything that forces the
 * reading.
 *
 * ## why the DataDome targets are on it
 *
 * Every one of them solves from a residential address and fails from a
 * datacentre one. That split, and not the target, is the variable. Measured
 * 2026-09-02, the same commit, from three places:
 *
 *                    residential   runner (1st)   runner (2nd)   aws lambda
 *   idealista        solved        solved         403            solved
 *   grainger         solved        403            403            403
 *   anthropologie    solved        solver 500     solver 500     not deployed
 *   bestwestern      solved        solver 500     solver 500     not deployed
 *   saks             solved        banned         banned         not deployed
 *   yelp             solved        403            solver 500     not deployed
 *
 * The second runner column is why the list is what it is. idealista had been
 * the one target green from every vantage; on the next run, from a different
 * runner address, it 403'd. yelp changed failure mode between the two runs as
 * well. So these are not independent target problems with independent
 * explanations — it is one address problem, and which targets it catches
 * varies run to run.
 *
 * The box this canary now runs from is a datacentre address itself, so this
 * is the world it lives in permanently: these targets are expected to be red
 * or skipped from here, and what the sweep proves about them is the solver
 * was asked, not that DataDome liked our exit.
 *
 * ## what this costs, stated plainly
 *
 * With all the DataDome checks advisory, a run gates on the akamai lanes and
 * `hc` alone. That is a real loss of coverage and it should not be quiet: the
 * outcomes are still printed in every run's log, so recovery is visible to
 * anyone who reads it, but nothing fails if they never recover.
 *
 * The coverage that remains lives elsewhere and is worth knowing: `make ci`
 * on a workstation runs the akamai lanes and every one of these against a
 * residential address, where they pass; and the sweep runs them for real on a
 * schedule, which is what status.xhrdev.com renders.
 *
 * ## the part that is not "just the address"
 *
 * `dd.solve.failed` is the solver returning 500 — it received a challenge and
 * could not build a payload for it. Three targets hit it from a runner and
 * none do from residential, which means the challenge served to a datacentre
 * address is a variant the solver does not handle. That is a solver finding,
 * reproducible from CI, and it belongs in xhrdev rather than here. A 403 on
 * verification is the other shape: a payload was built and DataDome rejected
 * the clearance.
 *
 * ## why comcast and ca-edd came off it
 *
 * Not an address problem like the DataDome six — both solve from a
 * datacentre address most of the time. What `src/checks/akamai/sensor.ts`
 * documents is per-attempt nondeterminism in `_abck` acceptance: ca-edd
 * failed a validate run on `Solver acceptance timeout (120s)` minutes after a
 * scheduled run solved the same target in 11.8s, and comcast has done the
 * same. `SENSOR_BUDGET_MS` already retries within one check's own budget;
 * the advisory period was for the run that exhausts it anyway. Both came off
 * on 2026-10-12, on the deployed record: 57 scheduled and validate runs over
 * two days, ca-edd 57 of 57 and comcast 48 of 49 since its retarget.
 *
 * ## the standard for taking one off this list
 *
 * A run of green ones from a datacentre address, not a green one from a
 * laptop — a laptop already passes all of these and would say nothing. The
 * examples repo has been here before with grainger-lightpanda: eleven
 * recorded failures, then a confound was removed, and the note stayed stale
 * for weeks after the reason stopped being the reason. So when one of these
 * starts holding, delete it from here and say why in the commit.
 */
import type { CheckName } from '#checks/types.js';

/** Failures from these are reported and do not fail the run. */
export const ADVISORY_CHECKS: ReadonlySet<CheckName> = new Set<CheckName>([
  // `aircanada` — Akamai SBSD — advisory as of 2026-11-13. Scheduled runs
  // passed through 09:09 PT that day, then failed from 13:09 PT on the same
  // `no SBSD carrier was answered`: the real page loads, no SBSD channel
  // answers. That run was on nodejs24.x and the next, on nodejs26.x, failed
  // identically, so it is the target (or its rollout) and not the runtime.
  // Same shape as chewy below; take it off on a run of green from the box.
  'aircanada',
  // `ca-edd` and `comcast` — Akamai sensor — were here from 2026-09-28 to
  // 2026-10-12 for `_abck` acceptance nondeterminism: a validate run would
  // time out at 120s minutes after a scheduled run solved the same target in
  // seconds. Both came off on 2026-10-12 on the deployed record — see the
  // header. If either goes red, look at the attempt count before blaming the
  // target: one attempt timing out and a retry solving is the old behaviour
  // back.
  //
  // Akamai SBSD, added 2026-10-09, and the one entry here that is not about
  // acceptance nondeterminism or the address being refused: from the deployed
  // canary the channel this check asserts on was not present at all.
  //
  // Every scheduled run since it was added reported the same thing, to the
  // byte: `no SBSD carrier was answered [url=https://www.chewy.com/ …
  // html=748b denied=false]`. The solver's egress log says why — the only
  // challenge POST it sees on the property is the Akamai sensor telemetry
  // endpoint, and then: "no sbsd channel was discovered on
  // https://www.chewy.com within 45000ms … Either the build changed shape …
  // or this property does not run that channel."
  //
  // So the 748 bytes are the bootstrap, still waiting to be reloaded into a
  // real document by a channel that never appears. `sensor: 'page'` plus the
  // `carriersAnswered() > 0` assertion is a claim about SBSD, and from a
  // datacentre vantage there was no SBSD to make it about — the check cannot
  // pass, which is a different thing from failing. Loosening the assertion
  // would not help: there is no document for the landmarks to be found on
  // either.
  //
  // Deliberately advisory rather than deleted. The descriptor's landmarks
  // were probed off a clean solve, so the channel was there from *somewhere*;
  // whether this box's address gets a different build, or chewy moved the
  // channel for everyone, is unresolved and only this check's own log will
  // say. Taking it off this list means an SBSD ledger getting spent here
  // again — see the standard at the top.
  'chewy',
  // DataDome, added 2026-09-28 alongside its entry in `targets` — examples'
  // own exit-IP matrix run had it BANNED in 2 of 3 profiles the same day it
  // was added, no verification history yet. Same policy as a freshly-added
  // examples entry: advisory until it has one.
  //
  // `grainger` came off on 2026-10-12: 57 of 57 from the deployed canary over
  // the window above, every runner smoke run since 2026-09-30, and locally.
  // `idealista` also passed 57 of 57 but stays, because the same day it hit
  // the solver's intermittent "The challenge document recurred in the same
  // round" twice on runners and once locally. examples made it advisory over
  // that in 95d107d, and it comes off with the fix.
  //
  // `github-signup` and `saks` cannot come off on the deployed record at
  // all: all 57 runs report "DataDome reports this IP is banned", which is
  // `skipped`, so they have never reached the solver from a datacentre
  // address — and this canary now runs from one permanently.
  'github-signup',
  // `hilton` — Akamai SBSD + `_abck` — advisory in examples as of 2026-11-03
  // (failed all 3 master runs that day while PR runs passed). It fails with
  // `no _abck sensor script was captured on www.hilton.com`, the same on the
  // pre- and post-dependency-bump trees, so it is the target or the exit
  // address and not a regression. Same policy as chewy.
  'hilton',
  'idealista',
  'saks',
]);

export const isAdvisory = (check: CheckName): boolean =>
  ADVISORY_CHECKS.has(check);
