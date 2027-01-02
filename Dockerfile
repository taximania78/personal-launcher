FROM node:22-alpine AS base

# pnpm dans la version figée par `packageManager` (package.json), la même qu'en CI.
# Sans corepack, que Node ne fournit plus depuis la v25.
FROM base AS pnpm
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install -g "$(node -p 'require("./package.json").packageManager')"

FROM pnpm AS deps
RUN pnpm install --frozen-lockfile

FROM pnpm AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Provide dummy env vars so the Zod env validator doesn't throw during
# `next build`'s page-data collection phase. These values are never baked
# into the output — they are overridden at runtime via docker-compose / k8s.
RUN DATABASE_URL=postgres://x:x@localhost/x \
    DATABASE_URL_READ=postgres://x:x@localhost/x \
    N8N_TODO_WEBHOOK_URL=https://placeholder.invalid/webhook \
    N8N_TODO_WEBHOOK_TOKEN=placeholder \
    UPLOAD_DIR=/app/data/uploads \
    pnpm build

# Migration tooling, self-contained. On ne garde que node-pg-migrate et pg dans
# package.json, mais avec le lockfile et les overrides du projet : mêmes versions
# que celles testées en CI, correctifs de sécurité compris. `hoisted` donne un
# node_modules à plat, copiable tel quel (le store de pnpm est fait de symlinks).
FROM pnpm AS migrate-deps
WORKDIR /migrate
RUN cp /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./ \
 && node -e 'const fs = require("fs"); \
      const pkg = JSON.parse(fs.readFileSync("package.json", "utf8")); \
      const all = { ...pkg.dependencies, ...pkg.devDependencies }; \
      pkg.dependencies = { "node-pg-migrate": all["node-pg-migrate"], pg: all.pg }; \
      delete pkg.devDependencies; \
      fs.writeFileSync("package.json", JSON.stringify(pkg));' \
 && pnpm install --prod --no-frozen-lockfile --ignore-scripts --config.node-linker=hoisted

FROM base AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S app && adduser -S app -G app
RUN mkdir -p /app/data/uploads && chown -R app:app /app/data

COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
COPY --from=builder /app/db ./db
COPY --from=migrate-deps /migrate/node_modules /migrate/node_modules
COPY docker-entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

USER app
EXPOSE 3000
ENTRYPOINT ["/entrypoint.sh"]
