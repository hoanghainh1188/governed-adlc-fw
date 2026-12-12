# syntax=docker/dockerfile:1.7
# The document reader of the index of a project's documents (task X05 PR 2, design/ADR-M114 §2,
# QUESTIONS #763, #770): WeKnora v0.9.1's Word, Excel, PowerPoint and PDF parsers (commit 71c32af)
# behind a small HTTP server of our own. No gRPC server, no EbookLib (AGPL-3.0), no OCR, no browser,
# no textract. Build context: this folder.
#   pnpm docreader:build      # local build
# Compose runs it in the profile `knowledge`: worker only, internal network, read-only root, user
# 10001, no capability (platform/deploy/docker-compose.yml).
FROM python:3.12-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016

# Debian's security updates at build time (as the other images, ADR-M66 §2.6).
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/*

# Every Python package pinned with its hashes (requirements.txt from requirements.in).
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --require-hashes --only-binary=:all: -r /tmp/requirements.txt \
  && rm /tmp/requirements.txt

# WeKnora's parser modules only, at a pinned commit. The package's __init__ imports every parser
# (textract, EbookLib, OCR, Playwright): it is emptied, and the four parsers are imported directly.
# The Git commit pins the content (a Git context is addressed by its commit, not by a tarball).
ADD https://github.com/Tencent/WeKnora.git#71c32af9273482e0dad013d0e3bea2f4d719516c:docreader /app/docreader
RUN find /app/docreader -type d -name tests -prune -exec rm -rf {} + \
  && : > /app/docreader/parser/__init__.py \
  && pip uninstall -y pip setuptools wheel || true

COPY server.py convert.py /app/
# One thread before each fork (server.py): no thread pools in numpy, and no onnxruntime telemetry
# (onnxruntime comes with MarkItDown's file-type detection; its telemetry would start a thread and try
# to send events; the container has no egress anyway).
ENV PYTHONPATH=/app:/app/docreader \
  ORT_DISABLE_TELEMETRY=1 \
  OPENBLAS_NUM_THREADS=1 \
  OMP_NUM_THREADS=1 \
  MKL_NUM_THREADS=1 \
  PYTHONDONTWRITEBYTECODE=1 \
  PYTHONUNBUFFERED=1 \
  DOCREADER_VERSION=weknora-0.9.1-71c32af/1
LABEL org.opencontainers.image.title="sdlc docreader" \
  org.opencontainers.image.licenses="MIT"
USER 10001:10001
WORKDIR /app
EXPOSE 8080
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=12 \
  CMD ["python", "-c", "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=2).status == 200 else 1)"]
CMD ["python", "/app/server.py"]
