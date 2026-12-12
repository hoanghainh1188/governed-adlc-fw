#!/usr/bin/env bash
# X05 spike: run the four readers on the corpus; every reader without a network (Tika on an internal network
# with its client only). Outputs and timings go to $X05_STATE_DIR/out/<reader>/ (outside the repository);
# peak memory to $X05_STATE_DIR/out/<reader>/memory.txt.
set -euo pipefail
: "${X05_STATE_DIR:=${TMPDIR:-/tmp}/x05-docreader}"
HERE=$(cd "$(dirname "$0")" && pwd)
CORPUS="$X05_STATE_DIR/corpus"
READERS="${*:-docreader docreader-trixie markitdown docling tika}"
DOCLING=quay.io/docling-project/docling-serve-cpu:v1.42.0
TIKA=apache/tika:4.3.0-1
CURL=curlimages/curl:8.17.0

peak() { # container → peak memory in MiB, sampled until it stops
  local id=$1 max=0 m
  while [ "$(docker inspect -f '{{.State.Running}}' "$id" 2>/dev/null)" = true ]; do
    m=$(docker stats --no-stream --format '{{.MemUsage}}' "$id" 2>/dev/null | awk '{v=$1; u=v; gsub(/[0-9.]/,"",u); gsub(/[A-Za-z]/,"",v); if(u=="GiB")v*=1024; if(u=="KiB")v/=1024; printf "%d", v}')
    [ -n "$m" ] && [ "$m" -gt "$max" ] && max=$m
    sleep 0.5
  done
  echo "$max"
}

for r in $READERS; do
  out="$X05_STATE_DIR/out/$r"; rm -rf "$out"; mkdir -p "$out"; chmod 777 "$out"
  echo "== $r"
  case $r in
    docreader|docreader-trixie|markitdown)
      id=$(docker run -d --network none --read-only --tmpfs /tmp -v "$CORPUS:/in:ro" -v "$out:/out" "x05-spike-$r")
      ;;
    docling)
      id=$(docker run -d --network none --tmpfs /tmp -e HF_HUB_OFFLINE=1 -v "$CORPUS:/in:ro" -v "$out:/out" \
        -v "$HERE/readers/docling/extract.py:/x05/extract.py:ro" --entrypoint python "$DOCLING" /x05/extract.py)
      ;;
    tika)
      docker network create --internal x05-spike-net >/dev/null 2>&1 || true
      docker rm -f x05-spike-tika >/dev/null 2>&1 || true
      tid=$(docker run -d --name x05-spike-tika --network x05-spike-net --network-alias tika "$TIKA")
      docker run --rm --network x05-spike-net "$CURL" -s --retry 30 --retry-connrefused --retry-delay 1 -o /dev/null http://tika:9998/version
      ( peak "$tid" > "$out/memory.txt" ) &
      docker run --rm --network x05-spike-net -v "$CORPUS:/in:ro" -v "$out:/out" \
        -v "$HERE/readers/tika-extract.sh:/x05/extract.sh:ro" --entrypoint sh "$CURL" /x05/extract.sh
      docker rm -f "$tid" >/dev/null; wait
      docker network rm x05-spike-net >/dev/null
      echo "peak MiB $(cat "$out/memory.txt")"; continue
      ;;
  esac
  peak "$id" > "$out/memory.txt"
  code=$(docker wait "$id"); docker logs "$id" 2>&1 | grep -iE 'error|traceback' | head -5 || true
  docker rm "$id" >/dev/null
  echo "exit $code, peak MiB $(cat "$out/memory.txt")"
done
