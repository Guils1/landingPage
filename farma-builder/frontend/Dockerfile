# ── Stage 1: Build admin panel ────────────────────────────────────
FROM node:20-alpine AS builder
WORKDIR /app
RUN npm install -g javascript-obfuscator --silent
COPY src/index.html   ./src/index.html
COPY build-pipeline.js ./build-pipeline.js
RUN node build-pipeline.js

# ── Stage 2: Serve ────────────────────────────────────────────────
FROM nginx:alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/dist /usr/share/nginx/html
COPY client /usr/share/nginx/html/portal
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
