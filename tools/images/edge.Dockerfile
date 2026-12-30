# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
#
# The edge of the starter (PADR-104): Caddy (HTTPS, routing; tools/images/Caddyfile) with the operator console's files (apps/ops).
#   docker build -f tools/images/edge.Dockerfile .
# Base images fixed by digest (multi-platform index), read 2026-12-30:
#   node:26.15.1-trixie-slim     as in Dockerfile (build stage only)
#   caddy:2.11.9-alpine          Caddy 2.11.9; runs here as user 65532, ports below 1024 by the task's sysctl
ARG NODE_BUILD=node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
ARG CADDY_RUN=caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0

FROM --platform=$BUILDPLATFORM ${NODE_BUILD} AS build-ops-web
WORKDIR /src
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/package.json
COPY apps/ops/package.json apps/ops/package.json
RUN --mount=type=cache,target=/root/.npm \
    npm ci --ignore-scripts --no-audit --no-fund
COPY apps/web ./apps/web
COPY apps/ops ./apps/ops
# the source maps are for our own debugging only
RUN npm run build -w @crm/ops \
 && find apps/ops/dist -name '*.map' -delete \
 && mv apps/ops/dist /out

FROM ${CADDY_RUN} AS edge
COPY tools/images/Caddyfile /etc/caddy/Caddyfile
COPY --from=build-ops-web /out /srv/ops
# /data (certificates) is the server's /var/lib/crm-caddy, owned by 65532; /config and /tmp are small in-memory volumes
USER 65532:65532
EXPOSE 80 443
STOPSIGNAL SIGTERM
ENTRYPOINT ["caddy"]
CMD ["run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
