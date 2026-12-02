"""PiyAPI memory for a Claude API app, as a local MCP server (no hosted endpoint needed).

Runs `npx -y @piyapi/mcp-server` over stdio and hands its tools to the SDK's tool runner, which runs the tool-call
loop.

    pip install "anthropic[mcp]"
    export ANTHROPIC_API_KEY=... PIYAPI_API_KEY=...
    python local_stdio.py "Plan a weekend trip for me"
"""

import asyncio
import os
import sys

from anthropic import AsyncAnthropic
from anthropic.lib.tools.mcp import async_mcp_tool
from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client

PROTOCOL = open(os.path.join(os.path.dirname(__file__), "..", "memory-protocol.md"), encoding="utf-8").read()


async def main(question: str) -> None:
    client = AsyncAnthropic()
    server = StdioServerParameters(
        command="npx",
        args=["-y", "@piyapi/mcp-server"],
        env={**os.environ, "PIYAPI_MCP_PROFILE": "core"},  # PIYAPI_API_KEY comes from the environment
    )
    async with stdio_client(server) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            tools = (await session.list_tools()).tools
            runner = client.beta.messages.tool_runner(
                model="claude-opus-5-5",
                max_tokens=16000,
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
                system=PROTOCOL,
                messages=[{"role": "user", "content": question}],
                tools=[async_mcp_tool(t, session) for t in tools],
            )
            async for message in runner:
                for block in message.content:
                    if block.type == "text":
                        print(block.text)


asyncio.run(main(" ".join(sys.argv[1:]) or "What do you remember about me?"))
