FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build:cli && npm run build

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production BLACKBOX_MODE=team BLACKBOX_STORE_DB=/data/blackbox.db BLACKBOX_CONFIG=/data/config.yaml
COPY --from=build /app/package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/.next ./.next
COPY --from=build /app/public ./public
COPY --from=build /app/dist/cli.cjs ./dist/cli.cjs
COPY --from=build /app/bin ./bin
COPY --from=build /app/data ./data
COPY --from=build /app/contracts ./contracts
COPY --from=build /app/next.config.ts ./next.config.ts
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 4002
CMD ["npm","run","start:team"]
