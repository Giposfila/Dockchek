FROM python:3.12-slim

COPY --from=ghcr.io/astral-sh/uv:0.14.0 /uv /bin/uv
ENV DOCKCHECK_BIND_HOST=0.0.0.0 \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    UV_PYTHON_DOWNLOADS=never \
    PATH="/app/.venv/bin:$PATH"

WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

COPY --chown=10001:10001 dockcheck ./dockcheck
RUN groupadd --system --gid 10001 dockcheck \
    && useradd --system --uid 10001 --gid dockcheck --no-create-home dockcheck \
    && install -d -m 0700 -o dockcheck -g dockcheck /srv/dockcheck/uploads

USER dockcheck
EXPOSE 8000
CMD ["python", "-m", "dockcheck.server"]
