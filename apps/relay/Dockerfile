FROM node:26-bookworm-slim AS deps
WORKDIR /app
ARG PNPM_VERSION=12.26.0
ADD https://registry.npmjs.org/pnpm/-/pnpm-${PNPM_VERSION}.tgz /tmp/pnpm.tgz
RUN mkdir /opt/pnpm && tar -xzf /tmp/pnpm.tgz -C /opt/pnpm --strip-components=1 \
    && chmod +x /opt/pnpm/bin/pnpm.mjs \
    && ln -s /opt/pnpm/bin/pnpm.mjs /usr/local/bin/pnpm \
    && rm /tmp/pnpm.tgz
COPY pnpm-workspace.yaml /tmp/catalog.yaml
COPY packages/relay-tunnel ./packages/relay-tunnel
COPY apps/relay ./apps/relay
RUN node --input-type=module -e ' \
      import fs from "node:fs"; \
      const catalog = fs.readFileSync("/tmp/catalog.yaml", "utf8"); \
      const pin = (name) => { \
        const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"); \
        const match = catalog.match(new RegExp(`^\\s+"?${escaped}"?:\\s*"?([^"\\s]+)`, "m")); \
        if (!match) throw new Error(`No catalog version for ${name}`); \
        return match[1]; \
      }; \
      for (const file of ["packages/relay-tunnel/package.json", "apps/relay/package.json"]) { \
        const pkg = JSON.parse(fs.readFileSync(file, "utf8")); \
        delete pkg.devDependencies; \
        for (const [name, range] of Object.entries(pkg.dependencies ?? {})) { \
          if (range === "catalog:") pkg.dependencies[name] = pin(name); \
        } \
        fs.writeFileSync(file, JSON.stringify(pkg)); \
      }' \
    && printf 'packages:\n  - apps/relay\n  - packages/relay-tunnel\n' > pnpm-workspace.yaml \
    && pnpm install --prod --ignore-scripts --no-frozen-lockfile \
    && rm -f /tmp/catalog.yaml

FROM node:26-bookworm-slim
WORKDIR /app
COPY --from=deps /app /app
# The release this image was built from; empty for branch builds, which then report no version.
ARG RELAY_RELEASE=""
RUN printf '%s\n' "$RELAY_RELEASE" > /app/VERSION
RUN printf '#!/bin/sh\nexec node /app/apps/relay/src/cli.ts "$@"\n' > /usr/local/bin/p0relay \
    && chmod 755 /usr/local/bin/p0relay \
    && ln -s /usr/local/bin/p0relay /usr/local/bin/hhh-relay
ENV RELAY_STATE=/data/state.sqlite RELAY_CERT_DIR=/data/certs
EXPOSE 80 443
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 CMD ["p0relay", "healthcheck"]
ENTRYPOINT ["p0relay"]
CMD ["serve"]
