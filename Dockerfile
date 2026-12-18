FROM node:22-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM node:22-bookworm-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright \
    NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=160 --max-semi-space-size=4

WORKDIR /app

COPY package.json package-lock.json ./
# Runtime dependencies only (includes tsx, which runs the server).
RUN npm ci --omit=dev

# Chromium plus the lightweight headless shell and the system libraries the
# virtual browser needs. The headless shell is the default browser: it uses far
# less memory than full Chromium and fits on free 512 MB hosts.
RUN npx playwright install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/dist ./dist
COPY src/server ./src/server
COPY src/shared ./src/shared
COPY tsconfig.json tsconfig.server.json ./

# Start node directly with the tsx loader (no npm/tsx wrapper processes), saving
# memory on small free hosts. The app listens on 0.0.0.0 at PORT.
CMD ["node", "--import", "tsx", "src/server/index.ts"]
