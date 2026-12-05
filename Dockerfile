# AIDA without the Mac: the same backend, the same interface, one synthetic workspace.
# Two stages, so a clone of this repository builds with nothing but docker: the interface
# is compiled here rather than being committed to git or pre-staged on disk.
#
# The stage mirrors the repository's layout, because the interface inlines two neighbours
# by relative path — the personality guide it displays and the Figma plugin it ships.
FROM node:20-alpine AS ui
WORKDIR /app
COPY frontend/package.json frontend/package-lock.json ./frontend/
RUN npm --prefix frontend ci
COPY frontend ./frontend
COPY personality ./personality
COPY tools ./tools
RUN npm --prefix frontend run build

FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    AIDA_DATA_DIR=/var/lib/aida \
    HOME=/var/lib/aida

WORKDIR /app

# One third-party import in the whole backend, so the image stays small and auditable.
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY importers.py ./
COPY semantic.py ./
COPY backend ./backend
COPY personality ./personality
COPY --from=ui /app/frontend/dist ./frontend/dist
COPY deploy/seed-host.py ./deploy/seed-host.py

# The responder records and the sqlite file are written by the running user, and AIDA
# insists its data directory is 0700 and owned by that user. Cloud Run runs the container
# as uid 1000 whatever USER the image names, and Debian already binds 65534 to nobody, so
# the image takes 1000 directly rather than creating an account that collides with one.
RUN mkdir -p "$AIDA_DATA_DIR" \
 && chown -R 1000:1000 /app "$AIDA_DATA_DIR" \
 && chmod 700 "$AIDA_DATA_DIR"

USER 1000
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=4s --start-period=6s \
  CMD python -c "import os,urllib.request;urllib.request.urlopen('http://127.0.0.1/'+os.environ.get('PORT','8080')+'/',timeout=3)"

# PORT is what the platform assigns; server.py binds every interface only because
# AIDA_PUBLIC_HOST is set, and refuses to start without a demonstration passphrase.
CMD ["sh", "-c", "python deploy/seed-host.py && exec python -m backend.server --vault \"$AIDA_DATA_DIR/vault.sqlite3\""]
