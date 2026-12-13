FROM node:22-alpine
RUN apk add --no-cache font-dejavu
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
CMD ["node", "bot.js"]
