# syntax=docker/dockerfile:1

# The canary container: the dist/ a deploy ships, the production deps it
# imports, and the pinned playwright chromium baked in — everything the
# bare-metal systemd units used to need from the host, in one image the box
# builds itself (dev-resources/deploy.sh by hand, dev-resources/deploy-status.sh
# from CI). No registry is involved, on purpose: this repo has no publish
# token, its release gate deliberately publishes nothing, and the box
# already holds the base layers.
#
# Node is pinned by digest — the same multi-arch pin the xhrdev Dockerfile
# uses, and for the same reason: a floating 26-slim tag once moved to a
# different node and changed a solver payload value. The xhrdev container
# already runs this base on the box, so its layers are cached there and a
# deploy's build costs seconds. Bump on purpose, with the xhrdev pin.
FROM public.ecr.aws/docker/library/node:26.13.0-slim@sha256:5adad64f9a1fca2d51972caa65983634c8a774eb300d72b20f7f2a0f60368072

# The browser registry at a fixed path, so the chromium this build installs
# is the one the runtime resolves — no $HOME dependence, and nothing the
# container needs to write at launch time (the host-side cache the
# bare-metal era kept in ~/.cache/ms-playwright is gone with it).
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
WORKDIR /app

# Runtime deps and the chromium build in one layer: they move together (the
# browser is pinned by the playwright-core version in this lockfile), and a
# deploy that changes neither reuses the layer wholesale. This replaces the
# bare-metal deploy's `npx playwright-core install chromium` + apt list;
# --with-deps installs the libraries for the base image's own distro.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
    && npx playwright-core install --with-deps chromium

# The build, shipped by the deploy (tarball or rsync): subpath imports
# already rewritten to relative paths by dev-resources/postbuild.ts.
COPY dist ./dist

ENV PORT=3020
EXPOSE 3020

# Chromium runs unsandboxed (playwright's default adds --no-sandbox) and
# needs no capabilities a non-root user cannot get; nothing in the container
# writes outside the tmpfs /tmp the compose file mounts.
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "require('http').get('http://localhost:3020/hc', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["node", "dist/api.js"]
