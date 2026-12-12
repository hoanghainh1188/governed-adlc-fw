#!/usr/bin/env bash
# X05 spike: Trivy (the CI's pinned version) on the reader images: vulnerabilities and licences.
# Full reports go to $X05_STATE_DIR/trivy/ (outside the repository); summarise.mjs writes results/trivy.json.
set -euo pipefail
: "${X05_STATE_DIR:=${TMPDIR:-/tmp}/x05-docreader}"
mkdir -p "$X05_STATE_DIR/trivy"
for i in x05-spike-docreader x05-spike-docreader-trixie x05-spike-markitdown quay.io/docling-project/docling-serve-cpu:v1.42.0 apache/tika:4.3.0-1; do
  n=$(echo "$i" | tr '/:' '__')
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v x05-spike-trivy-cache:/root/.cache \
    aquasec/trivy:0.74.0 image -q --scanners vuln,license --format json "$i" > "$X05_STATE_DIR/trivy/$n.json"
  echo "scanned $i"
done
