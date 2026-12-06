FROM node:24-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src

# Mount the project holding .http files at /workspace.
ENV REST_CLIENT_MCP_WORKSPACE_ROOT=/workspace
WORKDIR /workspace
USER node

ENTRYPOINT ["node", "/app/src/index.js"]
