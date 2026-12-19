SHELL := bash
MAKEFLAGS += --warn-undefined-variables

.DELETE_ON_ERROR:

version = $(shell jq -r '.version' package.json)
.DEFAULT_GOAL := ci
is_ci := $(shell if [ ! -z "$(GITHUB_ACTIONS)" ]; then echo 'true'; else echo 'false'; fi)
has_chrome := $(shell command -v google-chrome >/dev/null 2>&1 && echo 'true' || echo 'false')
git_sha := $(shell git rev-parse --short HEAD)

# Live checks hit real sites through the box's egress. On by default so a
# deploy cannot go out while the demo box is failing; set skip_live_checks=1
# to build without them.
skip_live_checks ?=
host ?= oracle

very-clean: clean
	rm -rf dist target node_modules/ package-lock.json src/examples
.PHONY: very-clean

clean:
	rm -rf dist target/lint target/test target/build target/checks coverage
.PHONY: clean

# `--ignore-scripts`: @xhrdev/examples' postinstall runs a playwright browser
# install we do not want at build time — the checks drive the pinned
# playwright chromium (`make chromium`) locally and on the box. Git hooks are
# installed separately below since the flag also skips our own `prepare`.
install: | target/install
target/install:
	npm install --force --ignore-scripts
	npx husky || true
	mkdir -p $(@D) && touch $@
.PHONY: install

# The examples repo ships TypeScript, and node will not type-strip anything
# under node_modules; copy it out so our own build compiles it. See
# dev-resources/sync-examples.ts.
examples: | install target/examples
target/examples: package.json
	npm run sync-examples
	mkdir -p $(@D) && touch $@
.PHONY: examples

# The browser the checks drive, wherever they run. `npx playwright-core
# install chromium` is idempotent, so this is safe to re-run.
chromium:
	npx playwright-core install chromium
.PHONY: chromium

lint: | install examples target/lint
target/lint:
	npm run lint
	npm run knip
	mkdir -p $(@D) && touch $@
.PHONY: lint

build: | install examples target/build
target/build:
	npm run build
	mkdir -p $(@D) && touch $@
.PHONY: build

test: | build target/test
target/test:
ifeq ($(is_ci), true)
	node --test --experimental-test-module-mocks --experimental-test-coverage --test-reporter=spec --test-reporter-destination=stdout --test-reporter=lcov --test-reporter-destination=target/lcov.info --test-timeout=180000 --test-force-exit 'test/**/*.test.ts'
else
	npm test
endif
	mkdir -p $(@D) && touch $@
.PHONY: test

# The status checks themselves, run for real against the on-prem demo box.
# Deliberately part of `ci`: shipping a canary that is already red tells you
# nothing. From a laptop these egress from a residential address, so expect
# them greener than the deployed box ever is.
checks: | build target/checks
target/checks:
ifneq ($(skip_live_checks),)
	echo 'skipping live checks (skip_live_checks set)'
else ifeq ($(is_ci), true)
ifeq ($(has_chrome), true)
	# The workflow installs real arm64 Chrome (google-chrome on PATH), so the
	# sensor lane (comcast, ca-edd) can run here too. SBSD (aa, hilton) stays
	# gated on a workstation or the sweep's own log, and oakley never runs
	# from CI — a sign-in from a runner address every push is the thing its
	# own advisory note warns about.
	#
	# `--only=datadome` is here rather than inside `--only=http` because those
	# drive the browser bridge. All of them are advisory, so what this buys is
	# the printed outcome; the reds it is expected to print from a runner are
	# tabulated in `#common/advisory.js`.
	npm run checks -- --only=http
	npm run checks -- --only=datadome
	# `proxy=` — empty, not unset — sends the sensor lane out from the
	# runner's own address rather than `proxyUrl`, keeping CI's traffic off
	# the one Oracle address the deployed canary and the solver share. Both
	# targets solve that way with the worker identity
	# `src/checks/browser.ts` presents; the egress decision itself,
	# including why `proxyUrl` is what it is, is in
	# `src/environment-variables.ts`.
	proxy= npm run checks -- --only=sensor
else
	# No chrome: `hc` alone, which proves the demo box answers and nothing
	# about whether it still solves. `#common/advisory.js` is blunt about
	# that being a real loss of coverage.
	npm run checks -- --only=http
endif
else
	npm run checks
endif
	mkdir -p $(@D) && touch $@
.PHONY: checks

# --- ci
ci: | install lint build test checks
.PHONY: ci

# --- deploy tooling that lives on the trial box
#
# dev-resources/deploy-status.sh is the forced command pinned to the
# vps-status-deployer.github key, and what the CI deploy-vps job talks to:
# one literal word over ssh and a tarball on stdin, nothing more. It is
# deliberately NOT installed by the deploy itself: if a deploy could update
# its own script, a compromised workflow would just rewrite it and the
# restriction would mean nothing. Installing it takes box access, on
# purpose — same trade as xhrdev's deploy-dispatch.sh.
#
# Run this after merging any change to dev-resources/deploy-status.sh.
deploy.install:
	scp dev-resources/deploy-status.sh oracle:/tmp/deploy-status.sh
	ssh oracle 'sudo install -m 0755 -o root -g root \
		/tmp/deploy-status.sh /usr/local/sbin/deploy-status.sh && \
		rm -f /tmp/deploy-status.sh && \
		echo installed: $$(stat -c "%U:%G %a" /usr/local/sbin/deploy-status.sh)'
.PHONY: deploy.install

# What the box will actually run, so you can diff it against the repo before
# and after installing.
deploy.diff:
	@ssh oracle 'sudo cat /usr/local/sbin/deploy-status.sh' 2>/dev/null \
		| diff - dev-resources/deploy-status.sh \
		&& echo 'box matches the repo' || true
.PHONY: deploy.diff

# --- deploy
# Ships dist/ + the Dockerfile to the Oracle box, builds the status image
# there, swaps the api container, and arms the 4-hour sweep timer. Caddy is
# edited once by hand — see dev-resources/caddy-status.conf.
deploy: | build
	host=$(host) bash dev-resources/deploy.sh
.PHONY: deploy
