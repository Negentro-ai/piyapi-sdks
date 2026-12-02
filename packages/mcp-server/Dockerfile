# PiyAPI MCP server as a remote endpoint (Streamable HTTP at /mcp, SSE at /sse), for ChatGPT, the OpenAI
# Responses API and Agents SDK, Codex, Claude connectors and any MCP client that takes a URL.
#
#   docker build -t piyapi-mcp packages/mcp-server
#   docker run -p 3001:3001 piyapi-mcp
#
# Every caller sends its own key (Authorization: Bearer <PiyAPI key>); the container holds none. Put it behind HTTPS
# (a load balancer or reverse proxy) and set PIYAPI_MCP_ALLOWED_HOSTS to the public host name.
# PORT selects HTTP mode and its port (platforms such as Cloud Run set it).

FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    PIYAPI_MCP_PROFILE=core
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json instructions.md ./
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1
CMD ["node", "dist/index.js"]
