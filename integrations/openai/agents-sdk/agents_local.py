"""PiyAPI memory in the OpenAI Agents SDK, as a local MCP server (no hosted endpoint needed).

    pip install openai-agents
    export OPENAI_API_KEY=... PIYAPI_API_KEY=...
    python agents_local.py "Plan a weekend trip for me"
"""

import asyncio
import os
import sys

from agents import Agent, Runner
from agents.mcp import MCPServerStdio

PROTOCOL = open(os.path.join(os.path.dirname(__file__), "..", "..", "memory-protocol.md"), encoding="utf-8").read()


async def main(question: str) -> None:
    async with MCPServerStdio(
        name="piyapi",
        params={
            "command": "npx",
            "args": ["-y", "@piyapi/mcp-server"],
            "env": {"PIYAPI_API_KEY": os.environ["PIYAPI_API_KEY"], "PIYAPI_MCP_PROFILE": "core"},
        },
        cache_tools_list=True,
        client_session_timeout_seconds=60,  # the first npx run downloads the package
    ) as piyapi:
        agent = Agent(name="Assistant", instructions=PROTOCOL, mcp_servers=[piyapi])
        result = await Runner.run(agent, question)
        print(result.final_output)


asyncio.run(main(" ".join(sys.argv[1:]) or "What do you remember about me?"))
