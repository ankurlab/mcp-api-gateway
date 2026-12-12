# syntax=docker/dockerfile:1.7
# Multi-stage build: `runtime` (default, production) and `dev` (docker-compose, autoreload).

ARG PYTHON_VERSION=3.12

FROM ghcr.io/astral-sh/uv:0.13.14 AS uv

# ---------------------------------------------------------------- builder: resolve and install deps
FROM python:${PYTHON_VERSION}-slim AS builder
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never UV_PROJECT_ENVIRONMENT=/app/.venv
WORKDIR /src
COPY pyproject.toml uv.lock README.md ./
RUN --mount=type=cache,target=/root/.cache/uv uv sync --frozen --no-dev --no-install-project
COPY src ./src
RUN --mount=type=cache,target=/root/.cache/uv uv sync --frozen --no-dev --no-editable

# ---------------------------------------------------------------- dev: used by docker-compose
FROM builder AS dev
RUN --mount=type=cache,target=/root/.cache/uv uv sync --frozen
COPY devtools ./devtools
COPY config ./config
ENV PATH=/app/.venv/bin:$PATH ENV=local CONFIG_DIR=/src/config PYTHONUNBUFFERED=1
EXPOSE 8000
CMD ["uvicorn", "--factory", "mcp_gateway.main:create_app", "--host", "0.0.0.0", "--port", "8000", \
     "--reload", "--reload-dir", "/src/src", "--reload-dir", "/src/config", "--no-access-log"]

# ---------------------------------------------------------------- runtime: minimal, non-root
FROM python:${PYTHON_VERSION}-slim AS runtime
ARG GIT_SHA=unknown
# pip/setuptools are not needed at runtime (spec 17.12)
RUN python -m pip uninstall -y pip setuptools wheel >/dev/null 2>&1 || true \
 && rm -rf /usr/local/lib/python3.*/ensurepip \
 && groupadd --system --gid 10001 app && useradd --system --uid 10001 --gid app --no-create-home app
COPY --from=builder --chown=root:root /app/.venv /app/.venv
COPY --chown=root:root config /app/config
ENV PATH=/app/.venv/bin:$PATH \
    PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    ENV=prod CONFIG_DIR=/app/config GIT_SHA=${GIT_SHA}
WORKDIR /app
USER 10001:10001
EXPOSE 8000
# Single worker per container; scale with replicas so in-memory caches stay simple (spec 3.4).
CMD ["uvicorn", "--factory", "mcp_gateway.main:create_app", "--host", "0.0.0.0", "--port", "8000", \
     "--proxy-headers", "--forwarded-allow-ips", "*", "--no-access-log", "--timeout-graceful-shutdown", "20"]
