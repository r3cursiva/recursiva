# The recursiva server image built from source, for whoever runs it themselves (SELF_HOSTING.md): needs only Docker. The
# stage `build` does what `bun run build` does on a developer's machine; the final stage is the same as deploy/stand/Dockerfile
# (the bundled server and CLIs, the web build and the migrations, no node_modules), so both images behave alike.
#   docker build -f deploy/self-host/Dockerfile -t recursiva .
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile && bun run --filter @rsva/server --filter @rsva/web build

FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
WORKDIR /app
COPY --from=build /src/apps/server/dist/main.js /src/apps/server/dist/*-cli.js apps/server/dist/
COPY --from=build /src/apps/web/dist apps/web/dist/
COPY --from=build /src/packages/schema/migrations packages/schema/migrations/
# A uid that exists neither in the image nor, as a rule, on the host (as deploy/stand/Dockerfile).
# Uploads: a volume mounted here starts with this directory's owner.
RUN mkdir -p /data/files && chown 3820:3820 /data/files
USER 3820:3820
ENV NODE_ENV=production PORT=3800 HOST=0.0.0.0 RSVA_FILES_DIR=/data/files
EXPOSE 3800
CMD ["bun", "apps/server/dist/main.js"]
