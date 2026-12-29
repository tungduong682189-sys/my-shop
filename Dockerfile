FROM node:24-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY db ./db
COPY public ./public

EXPOSE 3000

CMD ["node", "server.js"]
