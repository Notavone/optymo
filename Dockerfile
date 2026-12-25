# Le site, construit avec Node
FROM node:22-slim AS site
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.ts tsconfig.json ./
COPY public public
COPY src src
COPY shared shared
RUN npm run build

# Le serveur, qui sert aussi le site
FROM denoland/deno:2.9.9
WORKDIR /app
COPY deno.json deno.lock package.json ./
COPY server server
COPY shared shared
RUN deno cache server/main.ts server/worker.ts server/tripWorker.ts
COPY --from=site /app/dist dist
EXPOSE 8000
# Sans quoi Express montre le détail de ses erreurs aux visiteurs
ENV NODE_ENV=production
CMD ["deno", "task", "start"]
