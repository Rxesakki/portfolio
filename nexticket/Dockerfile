# syntax=docker/dockerfile:1
#
# NexTicket images (Module 23). Build from the nexticket/ folder:
#   docker build --target api -t nexticket-api .
#   docker build --target web -t nexticket-web .
# deploy/docker-compose.yml builds both.

ARG NODE_IMAGE=node:24-bookworm-slim

# --- Build everything (shared package, API, web app) -------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund
COPY packages/shared packages/shared
COPY apps/server apps/server
COPY apps/web apps/web
RUN npm run build

# --- Production dependencies of the API only ---------------------------------------------
FROM ${NODE_IMAGE} AS api-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev --no-audit --no-fund -w @nexticket/server

# --- API + background workers -------------------------------------------------------------
FROM ${NODE_IMAGE} AS api
# tini: PID 1 that forwards SIGTERM, so shutdown is graceful.
# Noto fonts: report PDFs in Latin, Tamil and Devanagari scripts.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini fonts-noto-core \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4000 \
    STORAGE_DIR=/var/lib/nexticket/storage \
    BACKUP_DIR=/var/lib/nexticket/backups \
    REPORT_FONT_PATH=/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf \
    REPORT_FONT_BOLD_PATH=/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf
WORKDIR /app
COPY --from=api-deps /app/node_modules ./node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/packages/shared/package.json packages/shared/
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/apps/server/package.json apps/server/
COPY --from=build /app/apps/server/dist apps/server/dist
COPY --from=build /app/apps/server/migrations apps/server/migrations
COPY deploy/api-entrypoint.sh /usr/local/bin/nexticket-api
RUN chmod 0755 /usr/local/bin/nexticket-api \
 && mkdir -p /var/lib/nexticket/storage /var/lib/nexticket/backups \
 && chown -R node:node /var/lib/nexticket
USER node
WORKDIR /app/apps/server
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4000/api/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["tini", "--", "nexticket-api"]

# --- Web app behind Nginx (HTTPS, security headers, /api proxy) --------------------------
FROM nginx:1.28-alpine AS web
COPY deploy/nginx/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY deploy/nginx/nexticket.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80 443
