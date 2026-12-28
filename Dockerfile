# The hosted MCP server: the HTTP transport with a database baked in.
#
#   docker build -t opentennisdata --build-context data=<folder holding tennis.duckdb> .
#   docker run -p 8080:8080 opentennisdata
#
# Build the database first, from data files you have: opentennisdata sync --source <folder>
# writes it to ~/.opentennisdata. This project passes on no data, and nothing here
# downloads any. The image then holds that data: keep it private, never push it to a public
# registry, and keep to the terms of the data's owners (see DATA_LICENSE.md).

ARG NODE_IMAGE=node:24-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc

# Replaced by --build-context data=<folder holding tennis.duckdb>.
FROM ${NODE_IMAGE} AS data
RUN echo "No database given. Add: --build-context data=<folder holding tennis.duckdb>" >&2; exit 1

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    OPENTENNISDATA_HOME=/app/data \
    PORT=8080
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY skills ./skills
COPY README.md LICENSE NOTICE DATA_LICENSE.md ./
COPY --from=data /tennis.duckdb /app/data/tennis.duckdb
# The server opens the database read-only; nothing under /app needs writing.
RUN chmod -R a-w /app/data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["sh", "-c", "exec node dist/cli.js serve --http --host 0.0.0.0 --port \"$PORT\""]
