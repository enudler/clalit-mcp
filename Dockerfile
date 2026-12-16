FROM node:22-bookworm-slim
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
COPY . .
# Chromium is what the sign-in page uses to collect the portal's own bot-defense cookies before a login.
RUN npm ci --no-audit --no-fund \
 && npx playwright install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir /data && chown node:node /data
USER node
ENV CLALIT_CONFIG_DIR=/data
EXPOSE 3000 8765
CMD ["node_modules/.bin/tsx", "packages/cli/src/main.ts", "mcp", "--http"]
