# Runs the PiyAPI MCP server (packages/mcp-server) over stdio.
# MCP directories such as Glama use it to start the server and list its tools.
# The server starts without a key; tools that read or write memories need
# PIYAPI_API_KEY (free at https://piyapi.cloud).
FROM node:22-slim

WORKDIR /app

COPY packages/mcp-server/package.json packages/mcp-server/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY packages/mcp-server/ ./
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

ENV NODE_ENV=production
ENTRYPOINT ["node", "dist/index.js"]
