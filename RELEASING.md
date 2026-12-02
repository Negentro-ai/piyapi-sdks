# Releasing the PiyAPI packages

The source of these packages is `packages/` in the PiyAPI repository; this repository mirrors it. Release from the
PiyAPI checkout, then sync the mirror.

## Published versions

| Package | Registry | Current |
| --- | --- | --- |
| `@piyapi/sdk` | npm | 1.2.0 |
| `@piyapi/mcp-server` | npm | 2.4.0 |
| `@piyapi/ai-sdk` | npm | 0.1.1 |
| `@piyapi/memory-widget` | npm | 0.1.1 |
| `piyapi-memory` | PyPI | 0.4.0 |
| `piyapi-langchain` | PyPI | 0.1.1 |
| `piyapi-langgraph` | PyPI | 0.1.1 |
| `piyapi-llamaindex` | PyPI | 0.1.1 |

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

**PyPI does not accept this repository's tokens yet.** The publishers above are set up correctly, but GitHub gives this
repository (created 2 December 2026) immutable OIDC subjects, `repo:Negentro-ai@323351984/piyapi-sdks@1480393494:…`,
and PyPI answers `invalid-publisher` ("valid token, but no corresponding publisher"). Setting
`use_immutable_subject=false` on the repository is accepted by the API and has no effect. npm and the MCP registry
accept the same tokens. Until PyPI matches these subjects, release the Python packages by hand, as below, with a token
scoped to the one project.

### Publishing by hand (fallback)

From the PiyAPI checkout: `npm publish --access public` in the package folder (the `piyapi` npm account has
two-factor authentication on writes, so each publish opens an approval page; open it in the browser that is signed in
to npm), or `python -m build` and `twine upload` with a token scoped to the project. Before either, compare the built
package with the version already published (`npm pack <name>@latest`, `pip download <name>`): the unit tests run
against the source, so this is what catches a build that drops code.
