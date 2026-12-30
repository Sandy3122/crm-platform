# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
#
# The three images of the platform (M15-B1, PADR-055 A/D, PADR-069). One file, three targets:
#   docker build --target app .   API and worker in one image: compiled JavaScript, production packages only, no shell.
#                                 API:    (default command)            node dist/app/main.js
#                                 worker: command `dist/app/worker.js`  node dist/app/worker.js
#   docker build --target web .   the staff web app: static files with the security headers of apps/web/public/_headers.
#   docker build --target ops .   one-off tasks: the bootstrap, migrations (committed only) and tools/ops.
# Linux arm64 and amd64 both build: the build stages run on the builder's own platform (their output is JavaScript and
# static files), the last stages only copy. No secret goes into a layer or a build argument: every key comes from the
# environment of the running container. Try it on a laptop with tools/images/try.sh (never pushed anywhere).
#
# Base images, fixed by digest (multi-platform index), read 2026-12-26:
#   node:26.15.1-trixie-slim                   Node.js 26 "Lithium", Active LTS since 2026-10-28 (PADR-069 point 1)
#   gcr.io/distroless/nodejs26-debian13:nonroot  Node.js 26 with no shell and no package manager; user 65532
#   nginx:1.30.7-alpine         nginx 1.30.7 (the unprivileged image still had 1.30.6, with critical findings, on 2026-12-30);
#                               run as its user nginx (101) on port 8080: nginx.conf keeps pid and temporary files in /tmp
# To update one: `docker buildx imagetools inspect <name:tag>`, take the top "Digest", change it here, run try.sh.

ARG NODE_BUILD=node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
ARG NODE_RUN=gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661
ARG NGINX_RUN=nginx:1.30.7-alpine@sha256:caf4e1e032a20f9c3c5e28fc7f25ffd768ad8677b4975c54193075997b3a97e3

# ---- the certificate bundle of Amazon RDS ---------------------------------------------------------------------------
# Downloaded only from AWS's own address and checked against the sha256 written below; a different file stops the build.
# Checksum recorded 2026-12-30 (M15-B1). AWS publishes no checksum for this file, so it was taken from two downloads of
# this exact address over HTTPS from two networks (a desktop in India; the starter's server in AWS Mumbai, through Session
# Manager), both with this sha256 and 114 certificates. The certificates were read once (`openssl x509 -noout -subject
# -issuer`): every one is a self-signed "Amazon RDS <region> Root CA" of Amazon Web Services, Inc. When AWS changes the
# file, builds stop here: repeat both downloads and the reading, then change the line. Certificate checking is never
# switched off instead.
# tools/images/try.sh replaces this stage with a stand-in file for a laptop run (`--build-context rds-ca=...`); such an
# image is labelled "not for release" and must never be pushed.
# The global bundle holds the authorities of every region, so one image works in Mumbai and in Hyderabad (recovery).
FROM scratch AS rds-ca
# ADD saves a downloaded file readable by root only: the stages below copy it with --chmod=0755 for their non-root user
# (0755, not 0444: --chmod also sets the folder it creates, /etc/ssl/rds, which must stay open)
ADD --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b \
    https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /global-bundle.pem

# ---- packages -------------------------------------------------------------------------------------------------------
# Only the root package: the web app's packages are a separate workspace and stay out (--workspaces=false). Install
# scripts are not run: no package the server uses needs one (all are plain JavaScript). npm still leaves some packages
# of the workspace and of the tools behind, so prune-packages.ts keeps only what the root's dependencies reach.
FROM --platform=$BUILDPLATFORM ${NODE_BUILD} AS deps-prod
WORKDIR /src
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/package.json
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --omit=peer --workspaces=false --ignore-scripts --no-audit --no-fund
COPY tools/images/prune-packages.ts /tmp/prune-packages.ts
RUN node /tmp/prune-packages.ts /src

FROM --platform=$BUILDPLATFORM ${NODE_BUILD} AS deps-all
WORKDIR /src
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/package.json
RUN --mount=type=cache,target=/root/.npm \
    npm ci --workspaces=false --ignore-scripts --no-audit --no-fund

# ---- app: compile -----------------------------------------------------------------------------------------------------
FROM deps-all AS build-app
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# the source maps stay out of the image: nothing reads them without --enable-source-maps
RUN npx tsc -p tsconfig.build.json && find dist -name '*.map' -delete

# ---- app ------------------------------------------------------------------------------------------------------------
FROM ${NODE_RUN} AS app
WORKDIR /app
# package.json says "type": "module", which the compiled files need; nothing else of it is used
COPY --from=deps-prod /src/package.json ./package.json
COPY --from=deps-prod /src/node_modules ./node_modules
COPY --from=build-app /src/dist ./dist
COPY --from=rds-ca --chmod=0755 /global-bundle.pem /etc/ssl/rds/global-bundle.pem
ENV NODE_ENV=production
# set by the task definition (D7): PGSSLMODE=verify-full and NODE_EXTRA_CA_CERTS=/etc/ssl/rds/global-bundle.pem
USER 65532:65532
EXPOSE 3000
# node is process 1 and gets the stop signal itself (no shell, no npm in between); both entry files stop cleanly on it
STOPSIGNAL SIGTERM
ENTRYPOINT ["/nodejs/bin/node"]
CMD ["dist/app/main.js"]

# ---- web: build -----------------------------------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM ${NODE_BUILD} AS build-web
WORKDIR /src
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/package.json
RUN --mount=type=cache,target=/root/.npm \
    npm ci --ignore-scripts --no-audit --no-fund
COPY apps/web ./apps/web
COPY tools/images/web-headers.ts ./tools/images/web-headers.ts
# _headers is turned into nginx lines, not served; the source maps are for our own debugging only (vite: 'hidden')
RUN npm run build -w @crm/web \
 && node tools/images/web-headers.ts apps/web/public/_headers /out/headers \
 && rm -f apps/web/dist/_headers \
 && find apps/web/dist -name '*.map' -delete \
 && mv apps/web/dist /out/html

# ---- web ------------------------------------------------------------------------------------------------------------
FROM ${NGINX_RUN} AS web
# The pinned base can be behind Alpine's security fixes (on 2026-12-30 the scan found 39 fixable high or critical ones,
# nginx itself among them): take the fixed packages at build time; the scan before every push must then find none.
USER root
RUN apk upgrade --no-cache
COPY tools/images/nginx.conf /etc/nginx/nginx.conf
COPY --from=build-web /out/headers /etc/nginx/crm
COPY --from=build-web /out/html /usr/share/nginx/html
USER 101:101
EXPOSE 8080
# nginx itself is process 1 (the image's start script is not used: it would try to change files on a read-only disk)
STOPSIGNAL SIGQUIT
ENTRYPOINT ["nginx", "-c", "/etc/nginx/nginx.conf"]
CMD []

# ---- ops ------------------------------------------------------------------------------------------------------------
# A full install of the root package, development packages included: graphile-migrate is one (docs/runbooks/deploy-release.md,
# step 2); what npm leaves of the web workspace goes. Installed on the target platform, so a native part fits.
FROM ${NODE_BUILD} AS deps-ops
WORKDIR /src
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/package.json
RUN --mount=type=cache,target=/root/.npm \
    npm ci --workspaces=false --ignore-scripts --no-audit --no-fund
COPY tools/images/prune-packages.ts /tmp/prune-packages.ts
RUN node /tmp/prune-packages.ts /src --with-dev

FROM ${NODE_BUILD} AS ops
# no package manager in a running image: commands are `node tools/...` and `node node_modules/.bin/graphile-migrate ...`
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
WORKDIR /app
COPY --from=deps-ops /src/package.json /src/package-lock.json ./
COPY --from=deps-ops /src/node_modules ./node_modules
COPY .gmrc tsconfig.json ./
COPY migrations/committed ./migrations/committed
# a migration written by `db:commit` on a developer's machine is owner-read-only (0440): the image's user must read every one
RUN chmod -R a+rX migrations/committed
COPY src ./src
COPY tools/env.ts ./tools/env.ts
COPY tools/dev/seed-guard.ts ./tools/dev/seed-guard.ts
COPY tools/db ./tools/db
COPY tools/ops ./tools/ops
COPY --from=rds-ca --chmod=0755 /global-bundle.pem /etc/ssl/rds/global-bundle.pem
ENV NODE_ENV=production
USER node
STOPSIGNAL SIGTERM
ENTRYPOINT ["node"]
CMD ["--version"]
