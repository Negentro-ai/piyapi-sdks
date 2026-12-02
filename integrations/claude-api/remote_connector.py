"""PiyAPI memory through the Claude API MCP connector (Anthropic's servers call a hosted PiyAPI MCP endpoint).

The endpoint must be public HTTPS (packages/mcp-server/Dockerfile behind TLS). The connector sends
`authorization_token` as the bearer token, which is your PiyAPI key.

    pip install anthropic
    export ANTHROPIC_API_KEY=... PIYAPI_API_KEY=... PIYAPI_MCP_URL=https://<your-host>/mcp
    python remote_connector.py "What do you remember about my travel preferences?"
"""

import os
import sys

import anthropic

client = anthropic.Anthropic()
question = " ".join(sys.argv[1:]) or "What do you remember about my travel preferences?"

response = client.beta.messages.create(
    model="claude-opus-5-5",
    max_tokens=16000,
    # mcp-client: the connector. server-side-fallback: a declined request is re-run on a fallback model.
    betas=["mcp-client-2025-11-20", "server-side-fallback-2026-07-01"],
    fallbacks="default",
    mcp_servers=[
        {
            "type": "url",
            "url": os.environ["PIYAPI_MCP_URL"],
            "name": "piyapi",
            "authorization_token": os.environ["PIYAPI_API_KEY"],
        }
    ],
    tools=[{"type": "mcp_toolset", "mcp_server_name": "piyapi"}],
    messages=[{"role": "user", "content": question}],
)

if response.stop_reason == "refusal":
    print("Declined:", response.stop_details.category if response.stop_details else "unknown")
for block in response.content:
    if block.type == "text":
        print(block.text)
