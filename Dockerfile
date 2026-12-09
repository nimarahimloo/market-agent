FROM node:22-slim

WORKDIR /app

# Same pnpm version as package.json's packageManager field.
RUN npm install -g pnpm@10.4.1

# Dependencies first, so the install layer is cached across source changes.
# patches/ is needed because package.json patches wouter through it.
COPY package.json pnpm-lock.yaml ./
COPY patches ./patches
RUN pnpm install --no-frozen-lockfile

COPY . .

# Writes the Vite frontend to dist/public and the server bundle to dist/index.js.
RUN pnpm run build

ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080

CMD ["node", "dist/index.js"]
