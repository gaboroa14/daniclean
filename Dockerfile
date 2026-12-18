# daniclean web app. Build:  docker build -t daniclean .
# Run:   docker run -p 8000:8000 -e DANICLEAN_PASSWORD='pick-one' daniclean   -> http://localhost:8000
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app

# dependencies first, so code changes don't reinstall them
COPY pyproject.toml README.md ./
RUN mkdir -p planclean/web && touch planclean/__init__.py planclean/web/__init__.py \
    && pip install ".[web]" && pip uninstall -y daniclean && rm -rf planclean

COPY planclean ./planclean
RUN pip install --no-deps . && useradd --create-home --uid 10001 daniclean

USER daniclean
ENV PORT=8000 DANICLEAN_DATA_DIR=/tmp/daniclean
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD python -c "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ[\"PORT\"]}/healthz', timeout=4)"

# One process: open files are kept in memory. Behind a proxy (Render, Fly, Railway, Cloud Run,
# nginx), --proxy-headers makes the sign-in cookie Secure on https.
CMD ["sh", "-c", "exec uvicorn planclean.web.app:app --host 0.0.0.0 --port \"$PORT\" --proxy-headers --forwarded-allow-ips='*' --timeout-keep-alive 30"]
