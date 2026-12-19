import type { CheckConfig } from '#checks/types.js';

/**
 * What a check is handed. Everything that varies — and everything secret —
 * comes from the environment: `.env` locally and on the box, GitHub secrets
 * in CI. The one value that never varies, the deployment's url, is the
 * constant below. No value in this file is secret, and the repo can be opened
 * without moving a credential. `.env.example` is the shape of a working
 * `.env`; the deployed systemd units load it via `EnvironmentFile`, and
 * `npm run checks` reads it through `--env-file-if-exists`.
 *
 * The four values that used to be compiled here on purpose — the tinyproxy
 * login, the oakley account, the solver's `ci-` API key, the BetterStack
 * heartbeat token — moved to the environment when the repo was being
 * prepared to open. They have never been published: no commit reachable
 * from this repo's history has ever carried one.
 */

/**
 * The on-prem sales-demo deployment every check runs against. This is the
 * product that outlived the cloud proxy, which is why status.xhrdev.com is
 * pointed here.
 *
 * A hostname over TLS rather than `http://<ip>:3010`: the checks send an API
 * key and receive clearance cookies. Every consumer derives its endpoint from
 * this value with `new URL(path, solverUrl)` — including the Akamai socket,
 * which flips the scheme, so `https` here yields `wss` there. Nothing else
 * needs changing to move it.
 *
 * The canary runs on the same box this points at — that is the point of the
 * move off Lambda: the sweep and the solver share one free VPS, and the
 * canary measures the box from the box, through the same Caddy front door a
 * customer would.
 *
 * Hardcoded, not `SOLVER_URL`-overridable: this suite exists to watch the one
 * box, and a configurable target is a run that can silently measure some
 * other deployment. The value is public and carries nothing secret.
 */
export const solverUrl = 'https://trial.xhrdev.com';

/**
 * What the checks actually egress through, per vendor lane. `undefined` sends
 * requests out from the caller's own address — locally a laptop, deployed the
 * box's own public IP.
 *
 * One value per lane rather than one for the suite because the two lanes
 * measured opposite answers on the same address, and a single setting cannot
 * hold both: Akamai wants the pinned proxy session, DataDome has datacenter
 * addresses on its ban list and gets the direct route.
 *
 * `PROXY_URL` is the Akamai lane's default exit. `proxy=` in the environment
 * overrides both lanes, which is how the lanes were measured without editing
 * source between runs:
 *
 *   proxy='http://user:pass@host:port' npm run checks -- --only=comcast
 *   proxy= npm run checks -- --only=sensor   # direct, like CI does
 *
 * Nothing sets it deployed, so the deployed value is whatever `.env` says.
 */
const proxyOverride: string | undefined = process.env['proxy'];

export const proxy: CheckConfig['proxy'] = {
  akamai: proxyOverride ?? process.env['PROXY_URL'],
  datadome: proxyOverride,
};

/**
 * The one account this suite signs in with, for `oakley`.
 *
 * ⚠ Why a login at all, when `ca-edd` deliberately does not: oakley's example
 * explains it, and it is the one case where the argument runs the other way.
 * The login POST is the only thing that proves the session the solver earned
 * is accepted at POST time, and reaching the form does not — the form is
 * served to a blocked browser too. So the completed sign-in *is* the
 * measurement there, where for ca-edd it would only exercise CA EDD's own
 * auth.
 *
 * ⚠ It runs on the schedule, which is several sign-ins a day from one
 * datacentre-adjacent address. If oakley ever starts locking the account or
 * rate-limiting it, this check is the cause and the answer is to run it on
 * its own slower schedule rather than to keep retrying it.
 *
 * `OAKLEY_USERNAME` and `OAKLEY_PASSWORD`. Without both, the oakley check
 * fails its run naming them — a sweep that cannot do its one login is red,
 * not quietly green.
 */
const oakleyUsername: string | undefined = process.env['OAKLEY_USERNAME'];
const oakleyPassword: string | undefined = process.env['OAKLEY_PASSWORD'];

export const oakleyCredentials:
  { password: string; username: string } | undefined =
  oakleyUsername && oakleyPassword
    ? { password: oakleyPassword, username: oakleyUsername }
    : undefined;

/**
 * Sent as `x-api-key`. The box is gated — `/akamai/*` and `/dd/*` answer 401
 * without a key, and the WebSocket upgrade is refused the same way — so this
 * is required, not optional. `/hc` stays open.
 *
 * `API_KEY`; unset means `hc` still runs and every other lane fails its own
 * run against the 401s.
 */
export const solverApiKey: string | undefined = process.env['API_KEY'];

/**
 * The BetterStack heartbeat the scheduled sweep pings when — and only when —
 * every gating check passed. `HEALTHCHECK_URL`, read at the point of use in
 * `src/healthcheck.ts` rather than here: it is the one value only the sweep
 * needs, and module load must not demand it.
 */

/** What every check is handed. Tests and the local runner can pass their own. */
export const checkConfig: CheckConfig = {
  // The schedule leaves each DataDome target on its own transport. Only a
  // hand-run invocation overrides it — see `src/canary.ts`.
  credentials: { oakley: oakleyCredentials },
  datadomeTransport: undefined,
  proxy,
  solverApiKey,
  solverUrl,
};
