FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY sql ./sql
COPY seed ./seed
COPY src ./src
RUN mkdir -p storage && chown node storage
USER node
EXPOSE 4000
CMD ["sh", "-c", "node src/migrate.ts && node src/server.ts"]
