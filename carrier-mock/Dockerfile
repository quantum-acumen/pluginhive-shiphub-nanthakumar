FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY observability/metrics.js observability/tracing.js ./observability/
COPY carrier-mock/*.js carrier-mock/rate-cards.json carrier-mock/package.json ./carrier-mock/
WORKDIR /app/carrier-mock
USER node
EXPOSE 4010
CMD ["node", "server.js"]
