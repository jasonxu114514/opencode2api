#!/usr/bin/env bash
# Builds the Docker image and runs the Tier 2 container smoke suite.
# Extra `docker build` flags (e.g. proxy args) can be passed in DOCKER_BUILD_ARGS.
set -euo pipefail
cd "$(dirname "$0")/../.."
tag="opencode2api-functional:$$"
# shellcheck disable=SC2086
docker build ${DOCKER_BUILD_ARGS:-} --build-arg VERSION=test -t "$tag" .
trap 'docker rmi -f "$tag" >/dev/null 2>&1 || true' EXIT
export OPENCODE2API_IMAGE="$tag"
cd tests/functional
python3 -m unittest -v "${@:-test_container}"
