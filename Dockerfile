# Multi-stage build for the SpecShip API. The browser app is served by Vite or
# GitHub Pages, so the image holds only the compiled server and its runtime packages.
FROM node:24-alpine AS base
WORKDIR /app

# Stage 1: compile the server (server/ and shared/ to dist-server/).
FROM base AS builder
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.server.json ./
COPY shared/ ./shared/
COPY server/ ./server/
RUN npx tsc -p tsconfig.server.json

# Stage 2: production packages only.
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Stage 3: runtime.
FROM base AS runner
ENV NODE_ENV=production
ENV PORT=4175
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder /app/dist-server ./dist-server

# node:24-alpine ships an unprivileged "node" user (uid/gid 1000).
USER node

EXPOSE 4175

# Liveness only: /livez answers without touching Postgres, so a slow database
# does not get the container restarted. node is in the image; curl is not.
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 4175) + '/livez').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# Exec form, so SIGTERM from `docker stop` reaches node and the server shuts down cleanly.
CMD ["node", "dist-server/server/index.js"]
