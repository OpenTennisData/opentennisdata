# The hosted MCP server: the HTTP transport with the database baked in.
#
#   docker build -t opentennisdata .
#       builds the database from the default source (downloads about 700 MB)
#   docker build -t opentennisdata --build-context data=./release .
#       uses a database you already built (a folder holding tennis.duckdb,
#       such as the output of `opentennisdata release --out release`)
#   docker run -p 8080:8080 opentennisdata
#
# The image holds CC BY-NC-SA 4.0 data: whoever runs it must keep the credit
# and the license (see DATA_LICENSE.md), and may not run it commercially.
# With a database that also holds TennisMyLife's data (sync --tennismylife), which
# may not be passed on, never push the image to a public registry.

ARG NODE_IMAGE=node:24-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc

# The database, built from the source. Replace this stage with
# --build-context data=<folder holding tennis.duckdb> to skip the download.
FROM build AS data
ARG OPENTENNISDATA_SOURCE=
ENV OPENTENNISDATA_HOME=/tmp/otd
RUN node dist/cli.js sync ${OPENTENNISDATA_SOURCE:+--source "$OPENTENNISDATA_SOURCE"} \
 && cp /tmp/otd/tennis.duckdb /tennis.duckdb \
 && rm -rf /tmp/otd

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
