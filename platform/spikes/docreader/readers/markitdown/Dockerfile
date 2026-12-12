# X05 spike: Microsoft MarkItDown 0.1.10 with the Word, PDF, Excel and PowerPoint extras. Never published.
FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
RUN pip install --no-cache-dir "markitdown[docx,pdf,xlsx,pptx]==0.1.10" && useradd -u 10001 -M reader
COPY extract.py /app/extract.py
USER 10001
ENTRYPOINT ["python", "/app/extract.py"]
