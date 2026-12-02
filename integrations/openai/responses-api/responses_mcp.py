"""PiyAPI memory as a remote MCP tool in the OpenAI Responses API.

OpenAI's servers call the MCP endpoint, so it must be a public HTTPS URL: a hosted PiyAPI MCP gateway
(packages/mcp-server/Dockerfile) behind TLS. Your PiyAPI key travels in a header on every request; OpenAI does not
store it.

    pip install openai
    export OPENAI_API_KEY=... PIYAPI_API_KEY=... PIYAPI_MCP_URL=https://<your-host>/mcp
    python responses_mcp.py "What do you remember about my travel preferences?"
"""

import os
import sys

from openai import OpenAI

READ_TOOLS = ["get_memory_context", "search_memories"]

client = OpenAI()
response = client.responses.create(
    model=os.environ.get("OPENAI_MODEL", "gpt-5-mini"),
    tools=[
        {
            "type": "mcp",
            "server_label": "piyapi",
            "server_description": "The user's long-term memory: recall facts, preferences and past decisions.",
            "server_url": os.environ["PIYAPI_MCP_URL"],
            "headers": {"Authorization": f"Bearer {os.environ['PIYAPI_API_KEY']}"},
            "allowed_tools": READ_TOOLS + ["store_memory"],
            # Recall runs without asking; saving a memory comes back as an mcp_approval_request first.
            "require_approval": {"never": {"tool_names": READ_TOOLS}},
        }
    ],
    input=" ".join(sys.argv[1:]) or "What do you remember about my travel preferences?",
)

for item in response.output:
    if item.type == "mcp_approval_request":
        print(f"Approval needed for {item.name}({item.arguments}); reply with an mcp_approval_response.")
print(response.output_text)
