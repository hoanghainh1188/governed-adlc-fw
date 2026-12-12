#!/usr/bin/env bash
# X05 spike: build the throw-away images (never pushed) and write the fictional corpus to $X05_STATE_DIR/corpus.
set -euo pipefail
: "${X05_STATE_DIR:=${TMPDIR:-/tmp}/x05-docreader}"
HERE=$(cd "$(dirname "$0")" && pwd)
TRIXIE=python:3.12-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
docker build -q -t x05-spike-corpus "$HERE/corpus"
docker build -q -t x05-spike-docreader "$HERE/readers/docreader"
docker build -q -t x05-spike-docreader-trixie --build-arg BASE="$TRIXIE" --build-arg PILLOW=13.0.0 "$HERE/readers/docreader"
docker build -q -t x05-spike-markitdown "$HERE/readers/markitdown"
docker pull -q quay.io/docling-project/docling-serve-cpu:v1.42.0
docker pull -q apache/tika:4.3.0-1
mkdir -p "$X05_STATE_DIR/corpus"
chmod 777 "$X05_STATE_DIR/corpus" # the corpus image writes as a non-root user
docker run --rm --network none -v "$X05_STATE_DIR/corpus:/out" x05-spike-corpus
