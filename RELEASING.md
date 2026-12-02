# Releasing the PiyAPI packages

Prepared on 2 December 2026. Every package below was built and tested, and passed its registry's checks; nothing has
been published yet. Publishing needs the owner's npm and PyPI credentials.

| Package | Published today | This release | Tests |
| --- | --- | --- | --- |
| `@piyapi/sdk` | 1.0.0 | **1.1.0** | 275 passed |
| `@piyapi/mcp-server` | 2.2.0 | **2.3.0** | full suite passed |
| `@piyapi/ai-sdk` | not published | **0.1.0** | 58 passed |
| `@piyapi/memory-widget` | not published | **0.1.0** | (no tests) |
| `piyapi-memory` | 0.2.0 | **0.3.0** | 288 passed, 6 skipped |
| `piyapi-langchain` | not published | **0.1.0** | 40 passed |
| `piyapi-langgraph` | not published | **0.1.0** | 133 passed |
| `piyapi-llamaindex` | not published | **0.1.0** | 44 passed |

Every package now points to this repository, to docs.negentro.tech and to www.negentro.tech. The published versions
point to `github.com/piyapi`, an unrelated user's empty account, and to `docs.piyapi.cloud`, which does not resolve.
Each README opens with the results and links. The source of these packages is `packages/` in the PiyAPI repository;
this repository mirrors it.

## 1. Make this repository public (first, so the package links resolve)

```bash
cd ~/Developer/piyapi-sdks
gh repo create Negentro-ai/piyapi-sdks --public --source . --remote origin --push \
  --description "PiyAPI client libraries and integrations: TypeScript, Python, MCP server, Vercel AI SDK, LangChain, LangGraph, LlamaIndex" \
  --homepage "https://docs.negentro.tech"
gh repo edit Negentro-ai/piyapi-sdks --add-topic agent-memory --add-topic llm-memory --add-topic mcp \
  --add-topic langchain --add-topic llamaindex --add-topic vercel-ai-sdk --add-topic sdk
```

## 2. npm (from the PiyAPI checkout, where dependencies are installed)

Log in once with an account that can publish the `@piyapi` scope (`npm login`, then `npm whoami`). Each publish runs
the package's own `prepublishOnly` (type-check, tests, build).

```bash
cd ~/Developer/piyapi/packages/sdk && npm publish --access public
cd ~/Developer/piyapi/packages/mcp-server && npm publish --access public
cd ~/Developer/piyapi/packages/ai-sdk && npm publish --access public
cd ~/Developer/piyapi/packages/memory-widget && npm publish --access public
```

## 3. PyPI

Three of the four projects are new on PyPI, so the first upload needs an account-wide API token (a project token can
only be made once the project exists). Set `TWINE_USERNAME=__token__` and `TWINE_PASSWORD` to the token.

```bash
python3 -m venv /tmp/piyapi-release && /tmp/piyapi-release/bin/pip install build twine
cd ~/Developer/piyapi/packages
for d in python-sdk langchain-adapter langgraph-store llamaindex-memory; do
  /tmp/piyapi-release/bin/python -m build --outdir /tmp/piyapi-dist/$d $d
done
/tmp/piyapi-release/bin/twine check /tmp/piyapi-dist/*/*
/tmp/piyapi-release/bin/twine upload /tmp/piyapi-dist/python-sdk/*
/tmp/piyapi-release/bin/twine upload /tmp/piyapi-dist/langchain-adapter/* /tmp/piyapi-dist/langgraph-store/* /tmp/piyapi-dist/llamaindex-memory/*
```

`piyapi-memory` goes first: `piyapi-langchain` depends on it.

## 4. Check

```bash
npm view @piyapi/sdk version repository.url homepage
npm view @piyapi/ai-sdk version
pip index versions piyapi-memory piyapi-langchain piyapi-langgraph piyapi-llamaindex
```

## 5. After publishing

These follow once the packages exist (Claude can do them):

- Feature the dedicated packages on the docs pages for LangChain, LangGraph, LlamaIndex and the Vercel AI SDK.
- Open the listing pull requests: Vercel AI SDK community providers, LangChain integrations, LlamaHub.
- Register `@piyapi/mcp-server` in the official MCP registry and the other MCP directories.
