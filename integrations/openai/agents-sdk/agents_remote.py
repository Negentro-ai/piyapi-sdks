"""PiyAPI memory in the OpenAI Agents SDK through a hosted endpoint, two ways:

- HostedMCPTool: OpenAI's servers call the endpoint (it must be public HTTPS);
- MCPServerStreamableHttp: your process calls it (a private or local URL works, e.g. http://127.0.0.1:3001/mcp from
  `npx -y @piyapi/mcp-server --http --host 127.0.0.1`).

    pip install openai-agents
    export OPENAI_API_KEY=... PIYAPI_API_KEY=... PIYAPI_MCP_URL=https://<your-host>/mcp
    python agents_remote.py hosted "What do you remember about me?"
    python agents_remote.py direct "What do you remember about me?"
"""

import asyncio
import os
import sys

from agents import Agent, HostedMCPTool, Runner
from agents.mcp import MCPServerStreamableHttp

URL = os.environ["PIYAPI_MCP_URL"]
HEADERS = {"Authorization": f"Bearer {os.environ['PIYAPI_API_KEY']}"}
INSTRUCTIONS = "Before answering about the user, call get_memory_context with the question and answer from it."


async def main(mode: str, question: str) -> None:
    if mode == "hosted":
        tool = HostedMCPTool(
            tool_config={
                "type": "mcp",
                "server_label": "piyapi",
                "server_url": URL,
                "headers": HEADERS,
                "require_approval": {"never": {"tool_names": ["get_memory_context", "search_memories"]}},
            }
        )
        agent = Agent(name="Assistant", instructions=INSTRUCTIONS, tools=[tool])
        print((await Runner.run(agent, question)).final_output)
        return
    async with MCPServerStreamableHttp(name="piyapi", params={"url": URL, "headers": HEADERS, "timeout": 30}) as piyapi:
        agent = Agent(name="Assistant", instructions=INSTRUCTIONS, mcp_servers=[piyapi])
        print((await Runner.run(agent, question)).final_output)


mode = sys.argv[1] if len(sys.argv) > 1 else "direct"
asyncio.run(main(mode, " ".join(sys.argv[2:]) or "What do you remember about me?"))
