# syntax=docker/dockerfile:1.7
# X05 spike: WeKnora's document reader (v0.9.1), trimmed as ADR-M59 §5.1 asks: only the Word, PDF, Excel
# and PowerPoint parsers; no gRPC server, no EbookLib, no OCR (rapidocr, onnxruntime, OpenCV), no browser
# (Playwright), no textract. Versions from WeKnora's uv.lock. Never published.
# BASE and PILLOW: WeKnora's own choices (bookworm, Pillow 12.3.0) by default; the variant `docreader-trixie`
# (extract.sh) checks whether a current base and Pillow pass the CI's Trivy rule (ADR-M114 §3.4).
ARG BASE=python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
FROM ${BASE}
ARG PILLOW=12.3.0
ADD https://github.com/Tencent/WeKnora.git#71c32af9273482e0dad013d0e3bea2f4d719516c:docreader /app/docreader
RUN pip install --no-cache-dir "markitdown[docx,pdf,xlsx,pptx]==0.1.3" pillow==${PILLOW} python-docx==1.2.0 \
      lxml==6.1.0 openpyxl==3.1.5 pandas==2.3.3 pypdfium2==5.8.0 pydantic==2.13.4 numpy==2.2.6 \
      python-pptx==1.0.2 xlrd==2.0.2 \
 && find /app/docreader -name '*.py' -path '*tests*' -delete \
 # The package's __init__ imports every parser (textract, EbookLib, OCR, Playwright): keep it empty.
 && : > /app/docreader/parser/__init__.py \
 && useradd -u 10001 -M reader
ENV PYTHONPATH=/app:/app/docreader
COPY extract.py /app/extract.py
USER 10001
ENTRYPOINT ["python", "/app/extract.py"]
