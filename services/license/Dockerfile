FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.web.json vite.config.ts ./
COPY server ./server
COPY web ./web
RUN npm run typecheck && npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim
RUN useradd --uid 10001 --create-home teacher-cui
WORKDIR /app
COPY --from=build --chown=10001:10001 /app/node_modules ./node_modules
COPY --from=build --chown=10001:10001 /app/dist ./dist
COPY --from=build /app/package.json ./package.json
COPY THIRD_PARTY_NOTICES.md ./THIRD_PARTY_NOTICES.md
COPY --chmod=755 bin/mihomo /usr/local/bin/mihomo
USER 10001:10001
EXPOSE 18460
CMD ["node", "dist/server/main.js"]
