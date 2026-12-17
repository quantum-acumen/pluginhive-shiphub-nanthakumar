FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY config.js ./
COPY logger.js ./
COPY server.js ./
COPY rates.js ./
COPY rateCards.js ./
COPY rate-cards.json ./
COPY faults.js ./
COPY webhooks.js ./
USER node
EXPOSE 4010
CMD ["node", "server.js"]
