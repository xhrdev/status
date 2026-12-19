#!/bin/bash
# Forced command for the vps-status-deployer.github key on the trial box.
#
# Source of truth: dev-resources/deploy-status.sh in the status repo.
# Installed to /usr/local/sbin/deploy-status.sh and pinned in
# /home/skilbjo/.ssh/authorized_keys as:
#   restrict,command="/usr/local/sbin/deploy-status.sh" ssh-ed25519 AAAA...
#
# WHY THE DEPLOY BODY IS HERE AND NOT IN release.yml
#
# Same trade as xhrdev's deploy-dispatch.sh, spelled out there and repeated
# in one paragraph: /etc/sudoers.d/skilbjo is NOPASSWD:ALL on this box, and
# now that the deploy builds a docker image and runs a container, a workflow
# that supplied its own commands over SSH — the `docker build` context and
# the `docker run` flags — was a root-equivalent operation for anyone who
# could read the SSH_KEY secret or land a workflow change. There is no
# version where the client supplies the commands and the restriction means
# anything. The box decides; the client may send one literal word (matched,
# never interpolated) and a tarball on stdin.
#
# The tarball is dist/, package.json, package-lock.json, Dockerfile,
# .dockerignore and dev-resources/ as built by `make build` in the caller
# (release.yml's deploy-vps job, or the same pipeline by hand from a
# workstation). It does NOT carry .env: that file is credentials, it already
# lives on this box, and it changes by hand (a local `make deploy`, which
# ships it) rather than on every push. Its absence is fatal and checked
# before anything is touched.
#
# This script is still version-controlled, reviewed and diffed — it lives
# here in the repo. What it is NOT is self-updating: the copy in
# /usr/local/sbin only changes when a human with box access installs it
# (`make deploy.install`). A deploy that could rewrite its own script would
# put us straight back where we started. `make deploy.diff` shows the box
# against the repo.
#
# It mirrors the box-side half of dev-resources/deploy.sh (the local rsync
# path) and must stay in step with it: same image build, same compose file,
# same unit installs, same probe wrapper, same swap, same verify. A failed
# build aborts before the running container is touched; a failed verify
# after the swap dies loudly with the logs, and the container's restart
# policy plus the next deploy are the recovery — the same shape as xhrdev's
# deploy-dispatch.sh.
set -euo pipefail

log() { printf '[status-deploy] %s\n' "$*"; }
die() { printf '[status-deploy] ERROR: %s\n' "$*" >&2; exit 1; }

[ "${SSH_ORIGINAL_COMMAND:-deploy-status}" = 'deploy-status' ] \
    || die "refused; expected deploy-status"

STATUS_DIR=/home/skilbjo/status
UNITS='status-canary.service status-canary.timer'

[ -f "$STATUS_DIR/.env" ] \
    || die "$STATUS_DIR/.env is missing — ship it once by hand (make deploy)"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# The tarball arrives on stdin. Nothing else is read from the client.
log 'receiving the deploy tarball'
tar xzf - -C "$tmp" || die 'no deploy tarball on stdin'

[ -f "$tmp/dist/api.js" ] || die 'the tarball carried no dist/api.js'
[ -f "$tmp/package.json" ] || die 'the tarball carried no package.json'
[ -f "$tmp/Dockerfile" ] || die 'the tarball carried no Dockerfile'
[ -f "$tmp/.dockerignore" ] || die 'the tarball carried no .dockerignore'
[ -f "$tmp/dev-resources/docker-compose.yml" ] \
    || die 'the tarball carried no dev-resources/docker-compose.yml'
for unit in $UNITS; do
    [ -f "$tmp/dev-resources/$unit" ] \
        || die "the tarball carried no dev-resources/$unit"
done

log 'replacing the code'
rm -rf "$STATUS_DIR/dist.new"
cp -a "$tmp/dist" "$STATUS_DIR/dist.new"
cp "$tmp/package.json" "$tmp/package-lock.json" "$tmp/Dockerfile" \
    "$tmp/.dockerignore" "$STATUS_DIR/"
cp "$tmp/dev-resources/docker-compose.yml" "$STATUS_DIR/docker-compose.yml"
rm -rf "$STATUS_DIR/dist.old"
[ -d "$STATUS_DIR/dist" ] && mv "$STATUS_DIR/dist" "$STATUS_DIR/dist.old"
mv "$STATUS_DIR/dist.new" "$STATUS_DIR/dist"
rm -rf "$STATUS_DIR/dist.old"

# Ordering is deliberate: the build happens BEFORE the running api is
# touched, so a failed layer or a broken Dockerfile aborts under `set -e`
# with the current container still serving.
log 'building the image'
( cd "$STATUS_DIR" && sudo docker build -t xhrdev-status:latest . )

log 'replacing the api'
# The bare-metal listener (still here on the migration deploy) holds
# 127.0.0.1:3020, and docker cannot publish there while it does.
sudo systemctl stop status-api.service 2>/dev/null || true
( cd "$STATUS_DIR" && sudo docker compose -f docker-compose.yml up -d --no-deps api )

# Prove it came up rather than assuming: without this a container that dies
# on startup reports a green deploy while nothing answers the monitors.
log 'waiting for /hc'
ok=0
for _ in $(seq 1 20); do
    if curl -sf -m 3 http://127.0.0.1:3020/hc >/dev/null 2>&1; then
        ok=1
        break
    fi
    sleep 2
done
if [ "$ok" != 1 ]; then
    sudo docker logs --tail 40 status-api || true
    die 'the api did not answer /hc after the deploy'
fi

log 'installing the systemd units'
for unit in $UNITS; do
    sudo install -m 644 "$tmp/dev-resources/$unit" "/etc/systemd/system/$unit"
done

# Hand-run probe wrapper, same as the local deploy installs it.
printf '%s\n' \
    '#!/bin/sh' \
    '# Installed by xhrdev/status deploy-status.sh — hand-run canary probe.' \
    '# Usage: status-probe [checks...]   e.g. status-probe comcast ca-edd' \
    'cd ~/status && exec sudo docker compose -f docker-compose.yml run --rm canary node dist/canary.js --only="$*"' \
    | sudo tee /usr/local/bin/status-probe >/dev/null
sudo chmod 755 /usr/local/bin/status-probe

sudo systemctl daemon-reload
sudo systemctl enable --now status-canary.timer
sudo docker image prune -f >/dev/null

log 'status deployed; api answering /hc'
