// PiyAPI memory as a remote MCP tool in the OpenAI Responses API (Node).
//
//   npm install openai
//   OPENAI_API_KEY=... PIYAPI_API_KEY=... PIYAPI_MCP_URL=https://<your-host>/mcp node responses_mcp.mjs "question"
//
// The URL must be public HTTPS (OpenAI calls it). The key goes in a header on every request.
import OpenAI from 'openai';

const READ_TOOLS = ['get_memory_context', 'search_memories'];
const client = new OpenAI();

const response = await client.responses.create({
  model: process.env.OPENAI_MODEL ?? 'gpt-5-mini',
  tools: [
    {
      type: 'mcp',
      server_label: 'piyapi',
      server_description: "The user's long-term memory: recall facts, preferences and past decisions.",
      server_url: process.env.PIYAPI_MCP_URL,
      headers: { Authorization: `Bearer ${process.env.PIYAPI_API_KEY}` },
      allowed_tools: [...READ_TOOLS, 'store_memory'],
      require_approval: { never: { tool_names: READ_TOOLS } },
    },
  ],
  input: process.argv.slice(2).join(' ') || 'What do you remember about my travel preferences?',
});

console.log(response.output_text);
