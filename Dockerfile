FROM node:22-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM node:22-bookworm-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright \
    NODE_ENV=production

WORKDIR /app

COPY package.json package-lock.json ./
# Runtime dependencies only (includes tsx, which runs the server).
RUN npm ci --omit=dev

# Full Chromium plus the system libraries the virtual browser needs.
# The headless shell is not installed because the app launches full Chromium.
RUN npx playwright install --with-deps --no-shell chromium \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/dist ./dist
COPY src/server ./src/server
COPY src/shared ./src/shared
COPY tsconfig.json tsconfig.server.json ./

# The app listens on 0.0.0.0 at PORT (default 3000; Render sets PORT itself).
CMD ["npm", "start"]
