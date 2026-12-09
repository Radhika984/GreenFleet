# Multi-stage build: one Node service (API + MQTT broker + simulator). Hosted mode runs the
# simulator in process (SIMULATOR_MODE=inprocess); Compose runs it as its own service from
# the same image. The client build stage is added in Phase 8.

FROM node:24-alpine AS build
WORKDIR /app
ENV MONGOMS_DISABLE_POSTINSTALL=1
COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json shared/
COPY simulator/package.json simulator/
COPY server/package.json server/
RUN npm ci --no-audit --no-fund
COPY shared shared
COPY simulator simulator
COPY server server
RUN npm run build

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY simulator/package.json simulator/
COPY server/package.json server/
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/shared/dist shared/dist
COPY --from=build /app/simulator/dist simulator/dist
COPY --from=build /app/server/dist server/dist
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:4000/api/health >/dev/null || exit 1
CMD ["node", "server/dist/index.js"]
