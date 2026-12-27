FROM node:22-slim

WORKDIR /app

# Install only what is needed for production runtime
COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json ./
COPY server ./server
COPY web ./web
COPY evals ./evals
COPY tests ./tests

# Build Officer Workbench static bundle
RUN npm run build:web

ENV NODE_ENV=production
ENV PORT=3001
ENV DATA_DIR=/data
ENV ENABLE_EVAL_HOOK=true
ENV USE_LOCAL_OCR_ONLY=true

VOLUME ["/data"]
EXPOSE 3001

CMD ["npx", "tsx", "server/index.ts"]
