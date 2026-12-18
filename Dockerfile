FROM node:22-alpine AS client-build
WORKDIR /app/client
COPY client/package*.json ./
RUN npm ci
COPY client/ ./
RUN npm run build

FROM node:22-alpine AS production-dependencies
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN mkdir -m 0755 /app/certs
ADD --chmod=0444 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/certs/rds-global-bundle.pem
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY server/ ./server/
COPY carrier-mock/rateCards.js carrier-mock/rate-cards.json ./carrier-mock/
COPY tracking-service/ ./tracking-service/
COPY observability/*.js ./observability/
COPY --from=client-build /app/client/dist ./client/dist
USER node
EXPOSE 4000 4007 4008
CMD ["node", "server/index.js"]
