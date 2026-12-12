# X05 spike: the image that writes the fictional documents. Never published.
FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
RUN apt-get update && apt-get install -y --no-install-recommends fonts-ipafont-gothic && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir python-docx==1.2.0 openpyxl==3.1.5 python-pptx==1.0.2 reportlab==5.1.3
RUN useradd -u 10001 -M writer
WORKDIR /corpus
COPY content.py make_corpus.py ./
USER 10001
ENTRYPOINT ["python", "make_corpus.py", "/out"]
