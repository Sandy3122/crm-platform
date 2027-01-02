# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
#
# The edge of the starter (PADR-104): Caddy (HTTPS, routing; tools/images/Caddyfile) with the operator console's files (apps/ops).
#   docker build -f tools/images/edge.Dockerfile .
# Base images fixed by digest (multi-platform index), read 2026-12-30:
#   node:26.15.1-trixie-slim     as in Dockerfile (build stage only)
#   caddy:2.11.9-alpine          the run stage (Alpine, user and folders); runs here as user 65532, ports below 1024 by the task's sysctl
#   golang:1.27.5-alpine         compiles Caddy 2.11.9 again (xcaddy 0.4.7) with Go 1.27.5, golang.org/x/net 0.65.0 and
#                                klauspost/compress 1.21.0: the released binary was built with Go 1.27.3 and older modules, with
#                                fixable high findings (scan of 2026-12-30). Back to the released binary when one has the fixes.
ARG NODE_BUILD=node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
ARG CADDY_RUN=caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
ARG GO_BUILD=golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa

FROM --platform=$BUILDPLATFORM ${GO_BUILD} AS build-caddy
ARG TARGETOS TARGETARCH
RUN --mount=type=cache,target=/go/pkg/mod \
    go install github.com/caddyserver/xcaddy/cmd/xcaddy@v0.4.7 \
 && GOOS=$TARGETOS GOARCH=$TARGETARCH CGO_ENABLED=0 /go/bin/xcaddy build v2.11.9 --output /caddy \
      --replace golang.org/x/net=golang.org/x/net@v0.65.0 \
      --replace github.com/klauspost/compress=github.com/klauspost/compress@v1.21.0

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
# as the web image: Alpine's security fixes at build time (21 fixable high ones in the pinned base on 2026-12-30)
RUN apk upgrade --no-cache
COPY --from=build-caddy /caddy /usr/bin/caddy
COPY tools/images/Caddyfile /etc/caddy/Caddyfile
COPY --from=build-ops-web /out /srv/ops
# /data (certificates) is the server's /var/lib/crm-caddy, owned by 65532; /config and /tmp are small in-memory volumes
USER 65532:65532
EXPOSE 80 443
STOPSIGNAL SIGTERM
ENTRYPOINT ["caddy"]
CMD ["run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
