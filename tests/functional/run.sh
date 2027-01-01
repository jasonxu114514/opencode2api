#!/usr/bin/env bash
# Builds the gateway and runs the Tier 1 functional suite against it.
# Set RACE=1 to build with the race detector (data races fail the run).
set -euo pipefail
cd "$(dirname "$0")/../.."
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
go build ${RACE:+-race} -ldflags "-X main.version=test" -o "$out/opencode2api" ./cmd/opencode2api
export OPENCODE2API_BIN="$out/opencode2api" OPENCODE2API_VERSION=test
cd tests/functional
exec python3 -m unittest -v "${@:-test_functional}"
