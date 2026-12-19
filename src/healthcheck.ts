/**
 * Pings the BetterStack heartbeat. Only reached when every gating check in
 * the sweep passed — `src/canary.ts` calls this after the gating decision,
 * and a heartbeat that stops arriving is what BetterStack turns into an
 * incident.
 *
 * The URL is `HEALTHCHECK_URL` in the environment — `.env` locally and on the
 * box, a GitHub secret in CI — read here at the point of use so that `hc`, the
 * probes and the API all stay runnable without it. The test points it at a
 * local server the same way.
 */
import { debugLog as log } from '@skilbjo/logger';

const TIMEOUT_MS = 6000;
const ATTEMPTS = 3;

const sleep = async (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export const handler = async (): Promise<{ ok: boolean; status?: number }> => {
  const url = process.env['HEALTHCHECK_URL'];

  if (!url)
    throw new Error(
      'HEALTHCHECK_URL is not set — the sweep cannot report to a heartbeat ' +
        'without it (see .env.example)'
    );

  let lastError: unknown;

  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });

      // A 503 from BetterStack is maintenance, not a failed canary: the checks
      // already passed, so swallow it rather than failing the run and
      // reporting an outage we do not have.
      if (res.status === 503) {
        log.warn({ status: res.status }, 'heartbeat unavailable, not retrying');
        return { ok: true, status: res.status };
      }
      if (!res.ok) throw new Error(`heartbeat returned HTTP ${res.status}`);

      log.debug({ status: res.status }, 'pinged heartbeat');
      return { ok: true, status: res.status };
    } catch (error) {
      lastError = error;
      log.warn(
        { attempt, attempts: ATTEMPTS, error: (error as Error).message },
        'heartbeat ping failed'
      );
      if (attempt < ATTEMPTS) await sleep(1000);
    }
  }

  throw new Error(
    `could not ping the heartbeat after ${ATTEMPTS} attempts: ${(lastError as Error)?.message}`
  );
};
