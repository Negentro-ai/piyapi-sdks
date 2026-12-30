# Releasing the PiyAPI packages

The source of these packages is `packages/` in the PiyAPI repository; this repository mirrors it. Release from the
PiyAPI checkout, then sync the mirror.

## Published versions

| Package | Registry | Current |
| --- | --- | --- |
| `@piyapi/sdk` | npm | 1.6.0 |
| `@piyapi/mcp-server` | npm | 2.8.0 |
| `@piyapi/ai-sdk` | npm | 0.3.0 |
| `@piyapi/memory-widget` | npm | 0.1.2 |
| `piyapi-memory` | PyPI | 0.4.0 (0.5.0 is in this repository and waits for the PyPI setup below) |
| `piyapi-langchain` | PyPI | 0.1.1 |
| `piyapi-langgraph` | PyPI | 0.1.1 |
| `piyapi-llamaindex` | PyPI | 0.2.0 |

All eight were first published on 2 December 2026, and patched the same day: licence text in every package, accurate
MCP figures and tool titles, type definitions for the widget, and no Pydantic deprecation warning. The first
releases through `release.yml` (trusted publishing) followed that evening: `@piyapi/sdk` 1.2.0 and
`@piyapi/mcp-server` 2.4.0. A run that is started again asks for approval again. `piyapi-memory` 0.4.0 was uploaded
by hand (see below): PyPI refused the workflow's token.

## Releasing a new version

1. In the PiyAPI repository, bump the version in the package's `package.json` or `pyproject.toml`, and in its
   `_version.py` for the Python packages (their contract tests check the two match). Run the package's tests and
   commit.
2. Sync this mirror from that commit, review the diff, add the release to `CHANGELOG.md`, and push:

   ```bash
   scripts/sync-from-piyapi.sh ~/Developer/piyapi <commit>
   ```

   CI then runs every package's suite on every supported Node.js and Python version.
3. Actions > **Release a package** > Run workflow, and pick the package. The workflow refuses a version the registry
   already has, builds and tests it, shows which files changed since the published version, and waits in the
   `release` environment for an owner's approval. Approve it under the run's "Review deployments".
   Tick **Dry run** to do all of that and publish nothing: npm shows what it would publish, and PyPI is asked to
   accept the job's identity (the trusted-publishing check a real upload starts with), so a setup problem shows up
   before a release depends on it. A dry run of a version the registry already has only warns.
4. It then publishes with trusted publishing (no token; npm adds a provenance statement), tags
   `<package>-v<version>` and creates the GitHub release.
5. For `@piyapi/mcp-server`, once npm serves the new version, run **Publish to the MCP registry** too
   (`gh workflow run mcp-registry.yml --repo Negentro-ai/piyapi-sdks`).

### One-time registry setup

Trusted publishing has to be allowed once per package, by the owner, on each registry:

| Registry | Where | Values |
| --- | --- | --- |
| npm | npmjs.com > package > Settings > Trusted Publisher > GitHub Actions | organisation `Negentro-ai`, repository `piyapi-sdks`, workflow `release.yml`, environment `release` |
| PyPI | pypi.org > project > Settings > Publishing > Add a new publisher > GitHub | owner `Negentro-ai`, repository `piyapi-sdks`, workflow `release.yml`, environment `release` |

npm can also do it from the command line, one two-factor approval per package (done for all four on 2 December 2026):
`npm trust github @piyapi/<package> --file release.yml --repo Negentro-ai/piyapi-sdks --env release --allow-publish`.
`npm trust list @piyapi/<package>` shows the result. PyPI has no command for it.

**PyPI refused this repository's token on 2 December 2026** (`invalid-publisher`, "valid token, but no corresponding
publisher", run 46941661266). The cause is not GitHub's immutable subject
(`repo:Negentro-ai@323351984/piyapi-sdks@1480393494:…`): PyPI stopped checking `sub` for GitHub publishers
(pypi/warehouse#19422; `sub` is in `__unchecked_claims__` in `warehouse/oidc/models/github.py`). PyPI finds the
publisher by exact, case-sensitive equality on four fields, then the environment ignoring case:

| PyPI field | Must equal (the token's claim) |
| --- | --- |
| Owner | `Negentro-ai` (owner id `323351984`) |
| Repository name | `piyapi-sdks` |
| Workflow name | `release.yml` |
| Environment name | `release` |

The token carried exactly these values, so on that day no PyPI project had a publisher with all four. Open each
project's Settings > Publishing (piyapi-memory, piyapi-langchain, piyapi-langgraph, piyapi-llamaindex), compare every
character, remove any entry that differs and add it again, then run **Release a package** with **Dry run** ticked
for `python-sdk`: it prints the claims and PyPI's answer. Until a dry run passes, release the Python packages by hand,
as below, with a token scoped to the one project.

### Publishing by hand (fallback)

From the PiyAPI checkout: `npm publish --access public` in the package folder (the `piyapi` npm account has
two-factor authentication on writes, so each publish opens an approval page; open it in the browser that is signed in
to npm), or `python -m build` and `twine upload` with a token scoped to the project. Before either, compare the built
package with the version already published (`npm pack <name>@latest`, `pip download <name>`): the unit tests run
against the source, so this is what catches a build that drops code.
