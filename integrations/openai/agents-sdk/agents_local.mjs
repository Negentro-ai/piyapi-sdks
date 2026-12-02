// PiyAPI memory in the OpenAI Agents SDK for JavaScript, as a local MCP server.
//
//   npm install @openai/agents
//   OPENAI_API_KEY=... PIYAPI_API_KEY=... node agents_local.mjs "What do you remember about me?"
import { Agent, MCPServerStdio, run } from '@openai/agents';

const piyapi = new MCPServerStdio({
  name: 'piyapi',
  command: 'npx',
  args: ['-y', '@piyapi/mcp-server'],
  env: { PIYAPI_API_KEY: process.env.PIYAPI_API_KEY, PIYAPI_MCP_PROFILE: 'core' },
  cacheToolsList: true,
});

await piyapi.connect();
try {
  const agent = new Agent({
    name: 'Assistant',
    instructions: 'Before answering about the user, call get_memory_context with the question and answer from it.',
    mcpServers: [piyapi],
  });
  const result = await run(agent, process.argv.slice(2).join(' ') || 'What do you remember about me?');
  console.log(result.finalOutput);
} finally {
  await piyapi.close();
}
