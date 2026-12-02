"""
Claude's memory tool (memory_20250818) backed by PiyAPI.

Claude reads and writes files under /memories; PiyAPIMemoryTool stores each file as one PiyAPI memory in your
namespace: per-tenant, versioned (every edit is a version you can list or roll back), searchable with hybrid search,
and deletable. Paths are checked server side (only under /memories; no "..", control characters or encoded
traversal).

    pip install piyapi-memory anthropic
    export ANTHROPIC_API_KEY=...   # or `ant auth login`
    export PIYAPI_API_KEY=...
    python memory_tool_example.py

This file is an example: it calls Claude, which costs money, and it was not run as part of PiyAPI's tests.
"""

import anthropic

from piyapi_memory import PiyAPIClient
from piyapi_memory.anthropic_memory import PiyAPIMemoryTool

MODEL = "claude-opus-5-5"


def main() -> None:
    client = anthropic.Anthropic()
    # One namespace per end user or agent keeps their memory apart.
    memory = PiyAPIMemoryTool(PiyAPIClient(), namespace="support-agent")

    # The tool runner calls memory.view/create/str_replace/... for each memory tool_use and sends the results back.
    runner = client.beta.messages.tool_runner(
        model=MODEL,
        max_tokens=16000,
        thinking={"type": "adaptive"},
        output_config={"effort": "medium"},
        # If a safety classifier declines, the API retries the request on a fallback model it picks.
        betas=["server-side-fallback-2026-07-01"],
        fallbacks="default",
        tools=[memory],
        messages=[
            {
                "role": "user",
                "content": "Remember that customer Acme Corp prefers email follow-ups, not phone calls.",
            }
        ],
    )
    final = runner.until_done()
    if final.stop_reason == "refusal":
        print("The request was declined.")
        return
    for block in final.content:
        if block.type == "text":
            print(block.text)

    # Outside the model loop, the same files are plain PiyAPI data:
    for hit in memory.search("Acme follow-up preference"):
        print(f"{hit['path']} (score {hit['score']:.2f})")
    for f in memory.files.list("/memories"):
        history = memory.files.versions(f["path"])
        print(f"{f['path']}: version {f['version']}, {len(history['versions'])} earlier versions")


if __name__ == "__main__":
    main()
