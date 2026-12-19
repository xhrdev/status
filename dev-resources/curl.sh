#!/usr/bin/env bash
#
# Calls the deployed canary API the way BetterStack does.
#
#   dev-resources/curl.sh               # every monitor route, in order
#   dev-resources/curl.sh grainger      # just one
#   dev-resources/curl.sh public        # the open /status/hc, no headers
#   api_url=https://trial.xhrdev.com/status dev-resources/curl.sh comcast
#
# Running everything takes a few minutes: the two akamai routes drive a real
# browser. `public` is the one route that answers with no header.
#
# The `x-xhr-origin` header is not decoration — the server 403s without it,
# and the value is a secret (`STATUS_AUTH` on the box, sent by BetterStack),
# so pass it as status_origin=.
set -euo pipefail

# The deployed base. Overridable for a local build (`api_url=http://127.0.0.1:3020`).
readonly base="${api_url:-https://trial.xhrdev.com/status}"

# The gate value the server requires — STATUS_AUTH on the box. Not defaulted:
# it is a secret, so it is passed in, not guessed.
readonly origin="${status_origin:?pass status_origin=<the STATUS_AUTH value>}"

# The akamai routes drive a real browser: 20-45s.
readonly timeout="${timeout:-120}"

# What the monitors watch: the two solver lanes plus the box itself. The SBSD
# routes exist and answer, but from this box's address two of them report
# `skipped` and one is a login — the README says what each is worth.
readonly all_checks=(hc grainger idealista comcast ca-edd)

call() {
  local base=$1 check=$2 body status seconds
  local response

  # Body and the status/timing line come back together, then get split, so a
  # failing check still prints whatever the server said.
  response=$(curl -sS \
    --max-time "$timeout" \
    -H "x-xhr-origin: ${origin}" \
    -w '\n%{http_code} %{time_total}' \
    "${base%/}/${check}") || {
    echo "${check}: request failed" >&2
    return 1
  }

  status=$(tail -n1 <<<"$response" | cut -d' ' -f1)
  seconds=$(tail -n1 <<<"$response" | cut -d' ' -f2)
  body=$(sed '$d' <<<"$response")

  printf '%s %s  %ss\n' "$status" "$check" "$seconds"
  if command -v jq >/dev/null 2>&1; then
    jq . <<<"$body" 2>/dev/null || printf '%s\n' "$body"
  else
    printf '%s\n' "$body"
  fi

  [[ "$status" == '200' ]]
}

public_hc() {
  local response status seconds

  echo "# ${base%/}/hc"
  echo

  response=$(curl -sS --max-time "$timeout" -w '\n%{http_code} %{time_total}' "${base%/}/hc")
  status=$(tail -n1 <<<"$response" | cut -d' ' -f1)
  seconds=$(tail -n1 <<<"$response" | cut -d' ' -f2)

  printf '%s public/hc  %ss\n' "$status" "$seconds"
  if command -v jq >/dev/null 2>&1; then
    jq . <<<"$(sed '$d' <<<"$response")" 2>/dev/null || sed '$d' <<<"$response"
  else
    sed '$d' <<<"$response"
  fi

  [[ "$status" == '200' ]]
}

main() {
  echo "# ${base}"

  if [[ "${1:-}" == 'public' ]]; then
    public_hc
    return
  fi

  local -a checks
  if [[ $# -eq 0 || "${1:-}" == 'all' ]]; then
    checks=("${all_checks[@]}")
  else
    checks=("$1")
  fi

  local failed=0
  for check in "${checks[@]}"; do
    echo
    call "$base" "$check" || failed=1
  done

  return "$failed"
}

main "$@"
