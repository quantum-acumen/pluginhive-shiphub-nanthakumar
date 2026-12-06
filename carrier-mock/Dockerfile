FROM node:22-alpine
ENV NODE_ENV=production
ENV PORT=4010
WORKDIR /app
COPY package.json ./
COPY server.js ./
USER node
EXPOSE 4010
CMD ["node", "server.js"]
