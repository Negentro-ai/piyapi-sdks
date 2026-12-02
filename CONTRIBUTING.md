# Contributing

Thank you for helping. Bug reports, fixes and new integrations are all welcome.

## Where the code lives

This repository mirrors `packages/` and `integrations/` from the PiyAPI repository, where the packages are developed
and released. Pull requests here are reviewed and applied there, then synced back, so a merged change can appear here
as part of a later sync commit rather than as your own commit. You are credited in the changelog.

## Before you open a pull request

Run the tests of the package you changed:

| Package | Commands (from its folder) |
| --- | --- |
| `packages/sdk` | `npm ci && npm run typecheck && npm test && npm run build && npm run check:dist` |
| `packages/ai-sdk` | `npm ci && npm run typecheck && npm test` |
| `packages/mcp-server` | `npm ci && npm run build && npm test` |
| `packages/memory-widget` | `node --check src/piyapi-memories.js` |
| Python packages | `pip install -e ".[dev]" && pytest` |

CI runs the same suites on every supported Node.js and Python version.

- Keep a change to one package per pull request where you can.
- Do not bump versions; releases do that.
- Never put a real API key in code, tests or issues. The tests use fake keys and a fake server.

## Reporting bugs

Open an issue with the package, its version, your runtime version, what you ran and what happened. For security
problems, follow [SECURITY.md](SECURITY.md) instead.
