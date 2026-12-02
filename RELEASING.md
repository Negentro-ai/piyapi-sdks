# Releasing the PiyAPI packages

The source of these packages is `packages/` in the PiyAPI repository; this repository mirrors it. Release from the
PiyAPI checkout, then sync the mirror.

## Published versions

| Package | Registry | Current |
| --- | --- | --- |
| `@piyapi/sdk` | npm | 1.1.1 |
| `@piyapi/mcp-server` | npm | 2.3.2 |
| `@piyapi/ai-sdk` | npm | 0.1.1 |
| `@piyapi/memory-widget` | npm | 0.1.1 |
| `piyapi-memory` | PyPI | 0.3.1 |
| `piyapi-langchain` | PyPI | 0.1.1 |
| `piyapi-langgraph` | PyPI | 0.1.1 |
| `piyapi-llamaindex` | PyPI | 0.1.1 |

All eight were first published on 2 December 2026, and patched the same day: licence text in every package, accurate
MCP figures and tool titles, type definitions for the widget, and no Pydantic deprecation warning.

## Releasing a new version

1. Bump the version in the package's `package.json` or `pyproject.toml`, and in its `_version.py` for the Python
   packages (their contract tests check the two match).
2. Run the package's tests: `npm test` (each npm `prepublishOnly` also type-checks, tests and builds; the SDK's then
   runs `scripts/check-dist.cjs` on the build), or `pip install -e ".[dev]" && pytest`.
3. Compare the built package with the version already published (`npm pack <name>@<current>`, or `pip download`) and
   check that only the intended files changed. The unit tests run against the source, so this is what catches a build
   that drops code.
4. npm: `npm publish --access public` from the package folder. The `piyapi` account has two-factor authentication on
   writes, so each publish opens an approval page in the browser.
5. PyPI: `python -m build --outdir dist/<package> <package>`, `twine check`, then `twine upload` with a token scoped to
   the project (`TWINE_USERNAME=__token__`).
6. Check the registry pages, then sync the mirror: copy the tracked files of `packages/` and `integrations/` here.

## Planned

Trusted publishing from GitHub Actions (npm provenance and PyPI Trusted Publishers) will replace the tokens and the
per-package approvals, and CI will run every package's tests on each push.
