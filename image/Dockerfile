# pibox guest image: node + common tools + pi (pinned).
# Multi-arch: build with --platform linux/arm64 (Mac) or the native arch.
FROM node:24-bookworm-slim

ARG PI_VERSION=1.9.1

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
       bash ca-certificates git ripgrep curl python3 less procps \
       openssh-client jq poppler-utils \
  && rm -rf /var/lib/apt/lists/*

# Web tools (agent-template/extensions/web): npm deps plus headless Chromium
# with its system libraries. Before the pi install so pi bumps keep this layer.
COPY web/package.json web/package-lock.json /opt/pibox-web/
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pibox-web/browsers
RUN cd /opt/pibox-web \
  && npm ci --omit=dev --no-audit --no-fund \
  && node /opt/pibox-web/node_modules/playwright-core/cli.js install --with-deps --only-shell chromium \
  && rm -rf /var/lib/apt/lists/* \
  && npm cache clean --force

RUN npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}" \
  && npm cache clean --force \
  && pi --version

# The image is rebuilt to update pi, so skip pi.dev's latest-version check.
ENV PI_SKIP_VERSION_CHECK=1

COPY pibox-entry /usr/local/bin/pibox-entry
RUN chmod 0755 /usr/local/bin/pibox-entry

WORKDIR /shared
ENTRYPOINT ["/usr/local/bin/pibox-entry"]
