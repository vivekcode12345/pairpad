# Stage 1: build the client
FROM node:24-slim AS client-builder
WORKDIR /app/frontend
COPY Frontend/package.json Frontend/package-lock.json ./
RUN npm ci
COPY Frontend/ ./
RUN npm run build

# Stage 2: production server (slim Node image, same major version as project)
FROM node:24-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY Backend ./Backend
COPY --from=client-builder /app/frontend/dist ./Frontend/dist
USER node
EXPOSE 5000
CMD ["node", "Backend/index.js"]