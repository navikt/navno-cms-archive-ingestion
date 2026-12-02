FROM europe-north1-docker.pkg.dev/cgr-nav/pull-through/nav.no/node:26-slim

ENV NODE_ENV=production

WORKDIR /app

COPY package.json ./
COPY node_modules ./node_modules
COPY src ./src

EXPOSE 3000
ENTRYPOINT ["node"]
CMD ["src/main.ts"]
