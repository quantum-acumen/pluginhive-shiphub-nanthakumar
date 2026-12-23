FROM grafana/k6:1.7.1 AS k6
FROM node:22-alpine
COPY --from=k6 /usr/bin/k6 /usr/local/bin/k6
WORKDIR /load
COPY *.mjs ./
USER node
ENTRYPOINT ["node", "/load/run.mjs"]
