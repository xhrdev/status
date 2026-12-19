#!/usr/bin/env bash
#
# Deploys the canary to the Oracle box (`ssh oracle`, the same host that runs
# the solver at trial.xhrdev.com — the point of the move off Lambda: one free
# box runs the product and the canary that watches it).
#
#   make deploy              # build locally, ship, image + swap on the box
#   host=vps make deploy     # anywhere else the same way
#
# What lands where:
#
#   ~/status/dist                  the build (rewritten imports; no imports map)
#   ~/status/{package,package-lock}.json, Dockerfile, .dockerignore
#                                  what the box docker-builds the image from
#   ~/status/docker-compose.yml    what the box runs: the api service, plus
#                                  the canary the timer runs per sweep
#   ~/status/.env                  the credentials, from the local gitignored
#                                  .env — compose reads it; CI never ships it
#   /etc/systemd/system/status-canary.{service,timer}   via sudo
#
# The image (xhrdev-status:latest) is built ON the box: its base is the same
# digest-pinned node the xhrdev container runs, whose layers are already
# there, and chromium bakes into the image — the 1.6G host cache the
# bare-metal deploy needed (npx playwright-core install, npm ci) goes away
# with it.
#
# There is no status-api.service to install any more: docker's restart
# policy owns the api, boot recovery included, exactly like the xhrdev
# container. systemd keeps the sweep schedule, and the sweep stays a fresh
# container per run — the property that kept the scheduled sweep green
# through the 2026-11-27 TMPDIR poisoning of the long-lived api process. The
# bare-metal rollback kernel (~/status/status-api.service.baremetal,
# node_modules) was removed once the container had held green through its
# first CI deploys; a failed deploy now dies loudly with the logs, and the
# container's restart policy plus the next deploy are the recovery — the
# same shape as xhrdev's deploy-dispatch.sh.
#
# Caddy is NOT touched by this script: the vhost block that fronts
# /status/* at trial.xhrdev.com keeps pointing at 127.0.0.1:3020, and the
# container publishes exactly there.
set -euo pipefail

host="${host:-oracle}"
remote_dir='status'
unit_files=(
  dev-resources/status-canary.service
  dev-resources/status-canary.timer
)
ship_files=(package.json package-lock.json Dockerfile .dockerignore)

for file in "${unit_files[@]}" dev-resources/docker-compose.yml "${ship_files[@]}"; do
  [[ -f "$file" ]] || { echo "ERROR: $file not found — run from the repo root" >&2; exit 1; }
done
[[ -d dist ]] || { echo "ERROR: dist/ not found — run make build first" >&2; exit 1; }
[[ -f .env ]] || { echo "ERROR: .env not found — copy .env.example to .env and fill it in" >&2; exit 1; }

echo ">>> shipping the build to ${host}:${remote_dir}/"
ssh "$host" "mkdir -p ${remote_dir}/dist"
rsync -a --delete dist/ "$host:${remote_dir}/dist/"
rsync -a "${ship_files[@]}" "$host:${remote_dir}/"
rsync -a dev-resources/docker-compose.yml "$host:${remote_dir}/docker-compose.yml"
rsync -a .env "$host:${remote_dir}/.env"
ssh "$host" "chmod 600 ${remote_dir}/.env"

echo ">>> building the image on the box (a first build downloads chromium, ~2 minutes)"
# A failed build aborts under `set -e` with the running container still
# serving — nothing has been stopped or replaced yet.
ssh "$host" "cd ${remote_dir} && sudo docker build -t xhrdev-status:latest ."

echo ">>> swapping the api (seconds of downtime)"
ssh "$host" 'set -e
  cd ~/status && sudo docker compose -f docker-compose.yml up -d --no-deps api
  for _ in $(seq 1 20); do
    if curl -sf -m 3 http://127.0.0.1:3020/hc >/dev/null 2>&1; then
      echo "api answering /hc"
      exit 0
    fi
    sleep 2
  done
  sudo docker logs --tail 40 status-api || true
  echo "ERROR: the api did not answer /hc after the swap" >&2
  exit 1
'

echo ">>> installing the sweep units"
for file in "${unit_files[@]}"; do
  rsync -a "$file" "$host:/tmp/$(basename "$file")"
done
ssh "$host" 'set -e
for unit in status-canary.service status-canary.timer; do
  sudo install -m 644 "/tmp/$unit" "/etc/systemd/system/$unit"
  rm -f "/tmp/$unit"
done
sudo systemctl daemon-reload
# Hand-run probe wrapper, so the README'"'"'s `ssh oracle status-probe` works.
printf "%s\n" \
  "#!/bin/sh" \
  "# Installed by xhrdev/status dev-resources/deploy.sh — hand-run canary probe." \
  "# Usage: status-probe [checks...]   e.g. status-probe comcast ca-edd" \
  "cd ~/status && exec sudo docker compose -f docker-compose.yml run --rm canary node dist/canary.js --only=\"\$*\"" \
  | sudo tee /usr/local/bin/status-probe >/dev/null
sudo chmod 755 /usr/local/bin/status-probe
sudo systemctl enable --now status-canary.timer
sudo docker image prune -f >/dev/null
'

echo ">>> deployed. verifying:"
ssh "$host" 'systemctl is-active status-canary.timer; curl -sS http://127.0.0.1:3020/hc && echo; echo ---NEXT-SWEEP---; systemctl list-timers status-canary.timer --no-pager | head -3'
