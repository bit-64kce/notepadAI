# syntax=docker/dockerfile:1.7

# ---------- Stage 1: build frontend ----------
# Arch-agnostic (JS bundle) — pin to builder's native arch to avoid QEMU npm hang.
FROM --platform=$BUILDPLATFORM oven/bun:1.3-alpine AS fe-build
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
WORKDIR /fe
COPY frontend/package.json frontend/bun.lock* frontend/package-lock.json* ./
# Prefer bun install if lockfile exists; else npm install.
RUN if [ -f bun.lock ]; then bun install --frozen-lockfile; \
    elif [ -f package-lock.json ]; then bun install; \
    else bun install; fi
COPY frontend/ ./
RUN bun run build

# ---------- Stage 2: compile server ----------
# Bun's --compile bakes the runtime + code into a static binary.
# Stay on the builder's arch (no QEMU) and cross-compile via --target instead.
FROM --platform=$BUILDPLATFORM oven/bun:1.3-alpine AS be-build
ARG TARGETARCH
WORKDIR /src
COPY package.json tsconfig.json ./
COPY server ./server
COPY --from=fe-build /fe/dist ./frontend/dist
RUN BUN_ARCH=$([ "$TARGETARCH" = "arm64" ] && echo arm64 || echo x64) \
 && bun build server/index.ts --compile \
      --target=bun-linux-${BUN_ARCH}-musl \
      --outfile /out/notepad

# ---------- Stage 3: runtime ----------
FROM alpine:3.20
ARG APP_VERSION=dev
LABEL org.opencontainers.image.version=$APP_VERSION
ENV APP_VERSION=$APP_VERSION
RUN apk add --no-cache curl libstdc++ libgcc \
 && addgroup -g 1001 notepad && adduser -D -u 1001 -G notepad notepad \
 && mkdir -p /data && chown notepad:notepad /data
WORKDIR /app
COPY --from=be-build /out/notepad /app/notepad
COPY --from=fe-build /fe/dist /app/frontend/dist

ENV DB_PATH=/data/note.db \
    PORT=8080 \
    NODE_ENV=production

EXPOSE 8080
USER notepad
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/health >/dev/null || exit 1

ENTRYPOINT ["/app/notepad"]
