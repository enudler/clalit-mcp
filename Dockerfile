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
# Asks only whether the server process answers; signed out is healthy. The long start period covers a slow Clalit at boot.
HEALTHCHECK --interval=30s --timeout=5s --start-period=180s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.CLALIT_LOGIN_PORT||8765)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node_modules/.bin/tsx", "packages/cli/src/main.ts", "mcp", "--http"]
