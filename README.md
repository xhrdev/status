# status

[![vps](https://uptime.betterstack.com/status-badges/v1/monitor/2ldq2.svg)](https://uptime.betterstack.com/?utm_source=status_badge)

Synthetic checks behind [status.xhrdev.com](https://status.xhrdev.com), run against
the **on-prem** deployment at `https://trial.xhrdev.com` — the sales-demo box.

The page used to answer on status.xhr.dev; the custom domain moved to the
cheaper registration on 2026-11-26 (BetterStack serves one custom domain per
page), and the old name now 301s to the new one through the same CloudFront
redirect stack as the other retired xhr.dev web names — see
`spec/600-dns/xhrdev.yml` in `org-formation`.

The lambda version of this repo ran on AWS and cost real money for a canary
whose whole job is one GET and a handful of browser solves a day. This is
the same suite on the box the solver already lives on: one free Oracle VPS,
one container, zero marginal dollars — the docker engine was already there
for the solver, and the image is built on the box from each deploy. The
solver, the canary that watches it,
and the tinyproxy both egress through are the same machine — the canary
measures the box from the box, through the same Caddy front door a customer
would. The container runs read-only with a size-capped tmpfs `/tmp`, a
memory ceiling and no capabilities (`dev-resources/docker-compose.yml`), so
a canary leak — the class of bug that took every monitor red on 2026-11-27 —
can only ever fill its own tmpfs, never the host disk the solver shares.

The solver protocol itself is not reimplemented here — it comes from
[`xhrdev/examples`](https://github.com/xhrdev/examples), pinned to a sha in
`package.json`.

## the checks

| check | vendor | how | where it runs |
|---|---|---|---|
| `hc` | — | `GET /hc` on the container | API + schedule |
| `anthropologie` | DataDome | browser bridge | API + schedule |
| `github-signup` | DataDome | same, different target | API + schedule |
| `grainger` | DataDome | same, different target | API + schedule |
| `idealista` | DataDome | same, different target | API + schedule |
| `saks` | DataDome | same, different target | API + schedule |
| `comcast` | Akamai | browser bridge over `ws://…/akamai/session` | API + schedule |
| `ca-edd` | Akamai | browser bridge, no login | API + schedule |
| `aa`, `aircanada`, `chewy`, `hilton` | Akamai | browser bridge, SBSD ledger | API + schedule |
| `oakley` | Akamai | browser bridge, plus a real sign-in | API + schedule |

Two paths, because they have very different shapes:

- **Canary API** (the `api` service of `dev-resources/docker-compose.yml`,
  container `status-api`, published on loopback :3020, fronted by Caddy).
  BetterStack calls `https://trial.xhrdev.com/status/<check>` and turns the
  response code into a monitor. Every check runs live, akamai included, which
  is why this process carries the playwright chromium build. `/status/hc` is
  the one open route — no header, memoised 5s — for anything that just wants
  to ask "is it up?". Everything else 403s without the `x-xhr-origin` header
  carrying `STATUS_AUTH` — a secret from `.env`, never named in source —
  which is the only auth a status monitor can do.
- **Scheduled sweep** (`status-canary.timer`, every 4 hours →
  `status-canary.service`, a fresh container per run). Runs *every* check,
  serially, and only pings the
  BetterStack heartbeat if all the *gating* ones pass — the heartbeat going
  silent is what turns status.xhrdev.com red. Advisory failures are reported in
  the journal and do not gate; which are which, and why, is
  `src/advisory.ts`.

A check that reports `skipped` was never challenged by the site — that is
the egress address talking, not an outage, and it stays green.

**Monitoring akamai.** `/status/comcast` and `/status/ca-edd` run the real
solve, 20-45s, so a monitor on either needs its BetterStack `request
timeout` at 60s — their maximum, and this server's — with the check
frequency at or above that. They exercise the same solver against different
sites, so one akamai monitor on whichever you prefer is the intended shape.
The DataDome routes are four HTTP requests inside a browser and answer in
tens of seconds.

## layout

```
Dockerfile                the canary image: digest-pinned node, chromium baked in
.dockerignore             an allowlist — .env never enters a build context
src/api.ts                 the canary API: one route per check, plus the open /hc
src/canary.ts              the scheduled sweep, and the gating/heartbeat decision
src/healthcheck.ts         pings the BetterStack heartbeat (only reached on a pass)
src/advisory.ts            which failures are allowed to fail the run, and why
src/environment-variables.ts  what a check is handed — read from .env, never source
src/checks/
  datadome.ts              the checks themselves, ported from the examples
  akamai/sensor.ts         the _abck websocket lane
  akamai/sbsd.ts           the SBSD ledger lane
  checks.ts                the registry: which checks exist
  browser.ts               the browser, its identity, and its temp directory
  types.ts
src/examples/              generated: synced from @xhrdev/examples at build time
dev-resources/
  deploy.sh                rsync dist to the box, build the image, swap, install units
  deploy-status.sh         the CI forced command: same build and swap, on the box
  caddy-status.conf        the one-time Caddy block fronting /status/*
  run-checks.ts           the local runner (`npm run checks`)
  curl.sh                  calls the deployed api the way BetterStack does
  docker-compose.yml       what the box runs: api + canary, and the containment
  status-canary.{service,timer}   the sweep schedule (docker owns the api process)
```

The checks are the substance, so they sit at the top of `src/checks`. Above
them are the two ways they get run: `api.ts` for a monitor calling one on
demand, `canary.ts` for the scheduled sweep.

## running the checks locally

```bash
cp .env.example .env          # fill it in — the checks read it via --env-file-if-exists
make install
make chromium                 # once: the pinned playwright chromium build
npm run checks                    # all of them, against the demo box
npm run checks -- --only=datadome # anthropologie, github-signup, grainger, idealista, saks
npm run checks -- --only=comcast --headed
```

`make ci` runs the suite for real — a canary that is already red is not worth
shipping. `make ci skip_live_checks=1` opts out.

## deploying

One box, `ssh oracle` (129.213.129.173 — the same host as trial.xhrdev.com).

**Normal deploys are a push to master.** The release workflow runs `make ci`
(live checks included, ~15 minutes) and, when it passes, ships the build to
the box: the `deploy-vps` job tars up `dist/` and pipes it over ssh to the
forced command pinned to the `vps-status-deployer.github` key, which
docker-builds it into the `xhrdev-status` image and swaps the `status-api`
container. The deploy body lives on the box — `dev-resources/deploy-status.sh`,
installed
root-owned as `/usr/local/sbin/deploy-status.sh` via `make deploy.install`
(deliberately never by a deploy itself; `make deploy.diff` checks drift) —
because a workflow that supplied its own docker build or run over ssh was
root-equivalent on a box where sudo is passwordless. Same trade as xhrdev's
`deploy-dispatch.sh`.

`make deploy` from a workstation stays as the manual path — same build,
same swap — and it is the one that also ships `.env`, which CI deliberately
never touches: credentials change by hand, not on every push. One caveat:
it ships whatever `dist/` the make stamps consider built, and the stamps do
not watch the source — after editing, run `make build` first. (CI has no
stamps; a runner always builds fresh.)

What neither path does: touch Caddy. The vhost block that fronts
`/status/*` at trial.xhrdev.com is a one-time edit to
`/etc/caddy/Caddyfile` — the exact block is in
`dev-resources/caddy-status.conf`, with the validate-and-restart steps (it
must be `restart`, not `reload`; the file says why).

A hand-run probe on the box:

```bash
ssh oracle status-probe            # docker compose run --rm canary --only=comcast,ca-edd
ssh oracle 'journalctl -u status-canary.service -n 50'   # the last sweep, per check
ssh oracle 'sudo docker logs status-api --tail 50'        # the live api, per check
```

(`status-probe` is a two-line shell wrapper the deploy installs alongside
the units.)

## the monitors (BetterStack)

Six check routes carry a monitor — the ones that measure something from this
box's address; the rest (anthropologie, github-signup, saks, chewy, hilton,
oakley) are sweep-only, and the box itself is watched through the front
door on its own monitor:

| monitor | url | request timeout | frequency |
|---|---|---|---|
| the box | `https://trial.xhrdev.com/hc` | 30s | 3m |
| datadome routes | `https://trial.xhrdev.com/status/grainger` etc | 60s | 3m |
| akamai routes | `https://trial.xhrdev.com/status/comcast` (or `/ca-edd`) | 180s | 3m |

Frequencies moved from 30m to 3m when the per-invocation dollars disappeared
with the lambda. The cost that remains is the targets seeing more of one
datacenter address: a run of unexpected `skipped` on the tiles is the first
symptom, and the dial goes back down. Measured at 3-minute polling the box
peaks around 5-6GB used of 24GB with the api's four-concurrent cap holding
the browser count — well inside budget.

Every monitor carries the header ("Request headers": `x-xhr-origin: <the
STATUS_AUTH value>`) — without it the API answers 403, by design. Rotating
the value means updating `.env` on the box and every monitor's Request
headers together. The server answers inside 55s no
matter what the check does (the request budget in `src/api.ts`), so a solve
that overruns reports `skipped`/green rather than hanging the monitor; the
timeouts above are slack on top of that, not the mechanism.

⚠ `aircanada` is the flaky one from this box: its SBSD lane answers further
than it ever did from the lambda's address, but the Angular booking widget
does not render headless inside the check's landmark wait, and the browser
occasionally dies mid-solve — so that route answers 500 some polls. That is
the advisory behaviour `src/advisory.ts` documents for it, showing through
the one surface that has no advisory concept. The sweep itself is unaffected;
re-pause that monitor if the flap is noise you do not want.

The heartbeat monitor ("canary sweep") needs no URL change: the sweep pings
`uptime.betterstack.com/api/v1/heartbeat/…` (in
`src/environment-variables.ts`) when the gating checks pass.

## two things that will bite you

**The examples are copied, not imported.** `@xhrdev/examples` ships
TypeScript, and node refuses to type-strip `.ts` under `node_modules`
(`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). So
`dev-resources/sync-examples.ts` copies the library files out to
`src/examples/` at build time, where our own build compiles them. Bump the
pinned sha in `package.json` to move; `src/examples/` is generated and
gitignored. `npm run bump-examples` moves the pin to the examples repo's
current master and re-syncs — deliberately not automatic: those files define
every solver protocol this suite checks, and `make ci` is what tells you it
still solves.

**The browser claims to be Chrome on macOS, and is not.** The CDP overrides
(`#examples/profile.js`) present Chrome-151-on-macOS — the solver builds its
sensor telemetry against that identity, so the claim is part of the protocol.
The binary is playwright's chromium on Linux. This is the same trade the
lambda deployment made for its whole life (headless-shell on AL2023) and the
sensor lane measured green through this box's egress the day this repo was
cut. But if the deployed Akamai checks start failing while the local ones
pass, align the profile with the binary before suspecting the solver —
`chromium_binary=` is there to measure exactly that difference.

## egress

Akamai egresses through the box's own tinyproxy (`proxyUrl` in
`src/environment-variables.ts`) with a pinned session — the same exit
address the lambda canary measured green on its final day, kept so the
deployed tiles measure what they measured. DataDome goes direct: datacenter
addresses are on its ban lists, and from this box most of that lane reports
`skipped` — which the advisory policy already covers (`src/advisory.ts`).

`proxy=` in the environment overrides both lanes, for measuring:

```bash
proxy= npm run checks -- --only=sensor   # direct, like CI does
```
## license

Source is available for reading; all rights reserved — see [LICENSE](LICENSE).
