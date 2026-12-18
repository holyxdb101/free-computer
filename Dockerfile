FROM node:22-bookworm-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright

WORKDIR /app

COPY package.json package-lock.json ./
# vite (build) and tsx (start) are dev dependencies, so install them here.
RUN npm ci --include=dev

# Chromium plus the system libraries the virtual browser needs.
RUN npx playwright install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/*

COPY . .
RUN npm run build

ENV NODE_ENV=production

# The app listens on 0.0.0.0 at PORT (default 3000; Render sets PORT itself).
CMD ["npm", "start"]
