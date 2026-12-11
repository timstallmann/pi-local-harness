# pibox guest image: node + common tools + pi (pinned).
# Multi-arch: build with --platform linux/arm64 (Mac) or the native arch.
FROM node:24-bookworm-slim

ARG PI_VERSION=1.9.1

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
       bash ca-certificates git ripgrep socat curl python3 less procps \
       openssh-client jq \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}" \
  && npm cache clean --force \
  && pi --version

# The image is rebuilt to update pi, so skip pi.dev's latest-version check.
ENV PI_SKIP_VERSION_CHECK=1

COPY pibox-entry /usr/local/bin/pibox-entry
RUN chmod 0755 /usr/local/bin/pibox-entry

WORKDIR /shared
ENTRYPOINT ["/usr/local/bin/pibox-entry"]
