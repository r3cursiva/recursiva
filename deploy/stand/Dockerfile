# The recursiva server image: the bundled server and CLIs (apps/server/dist), the web build (apps/web/dist) and the
# migrations, nothing else. Built from what `bun run build` left on the host, so the image needs no node_modules; the
# paths keep the repository's layout, which the server resolves relative to itself.
#   bun run build && docker buildx build --platform linux/amd64 -f deploy/stand/Dockerfile -t rsva:<sha> .
# Bun's own image at the version package.json's packageManager names, by the digest of its multi-platform index.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
WORKDIR /app
COPY apps/server/dist/main.js apps/server/dist/*-cli.js apps/server/dist/
COPY apps/web/dist apps/web/dist/
COPY packages/schema/migrations packages/schema/migrations/
# A uid and gid that exist neither in the image nor on the host: the image's `bun` is uid 1000, and an account with the
# same uid could read this process's environment (PLNR-32). compose.yaml sets the same user, so an older image brought
# back by rsva-deploy --rollback runs as it too.
USER 3820:3820
ENV NODE_ENV=production PORT=3800 HOST=0.0.0.0
EXPOSE 3800
CMD ["bun", "apps/server/dist/main.js"]
