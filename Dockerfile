# Multi-stage distroless production Dockerfile for HarbourOS (Go API + Go Worker + harbourctl + Vite SPA)
# Zero Node.js, zero Express, zero shell in runtime image.

# Stage 1: Build static React 19 + Vite PWA assets only
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS frontend-builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json vite.config.ts index.html ./
COPY public ./public
COPY src ./src

RUN npx vite build && find dist -name '*.map' -delete

# Stage 2: Build static Go 1.24 binaries (harbouros-api, harbouros-worker, harbourctl)
# Pinned to official Docker Hub multi-platform manifest index digest for golang:1.24.4-bookworm
FROM golang:1.24.4-bookworm@sha256:10f549dc8489597aa7ed2b62008199bb96717f52a8e8434ea035d5b44368f8a6 AS go-builder
ARG TARGETOS=linux
ARG TARGETARCH=amd64
ARG GOARCH=${TARGETARCH}
WORKDIR /src/backend

COPY backend/go.mod backend/go.sum ./
RUN go mod download

COPY backend/ ./
RUN CGO_ENABLED=0 GOOS="${TARGETOS}" GOARCH="${GOARCH}" go build -trimpath -ldflags="-s -w" -o /out/harbouros-api ./cmd/harbouros-api \
 && CGO_ENABLED=0 GOOS="${TARGETOS}" GOARCH="${GOARCH}" go build -trimpath -ldflags="-s -w" -o /out/harbouros-worker ./cmd/harbouros-worker \
 && CGO_ENABLED=0 GOOS="${TARGETOS}" GOARCH="${GOARCH}" go build -trimpath -ldflags="-s -w" -o /out/harbourctl ./cmd/harbourctl \
 && test -x /out/harbouros-api -a -x /out/harbouros-worker -a -x /out/harbourctl

# Stage 3: Minimal non-root distroless runtime (zero shell, zero Node.js, zero package manager)
# UNVERIFIED digest pin: resolve and pin on a Docker-enabled host via:
#   docker buildx imagetools inspect gcr.io/distroless/static-debian12:nonroot
FROM gcr.io/distroless/static-debian12:nonroot AS runtime
WORKDIR /app

ENV APP_ENV=production
ENV PORT=8080
ENV STATIC_DIR=/app/dist
ENV TRUST_PROXY=0

COPY --from=go-builder /out/harbouros-api /usr/local/bin/harbouros-api
COPY --from=go-builder /out/harbouros-worker /usr/local/bin/harbouros-worker
COPY --from=go-builder /out/harbourctl /usr/local/bin/harbourctl
COPY --from=frontend-builder --chown=nonroot:nonroot /app/dist /app/dist
COPY --chown=nonroot:nonroot db/migrations /app/db/migrations

USER nonroot:nonroot
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD ["/usr/local/bin/harbourctl", "healthcheck"]

ENTRYPOINT ["/usr/local/bin/harbouros-api"]
