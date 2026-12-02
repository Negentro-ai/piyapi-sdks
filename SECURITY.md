# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue: open the repository's **Security** tab and choose
**Report a vulnerability** (GitHub private vulnerability reporting). Only the maintainers can read the report.

Include the package and version, what an attacker can do, and the steps to reproduce it. We acknowledge the report
in the advisory and tell you there when a fix is published.

This covers the packages in this repository (`@piyapi/sdk`, `@piyapi/mcp-server`, `@piyapi/ai-sdk`,
`@piyapi/memory-widget`, `piyapi-memory`, `piyapi-langchain`, `piyapi-langgraph`, `piyapi-llamaindex`) and the
integration configs in `integrations/`. Problems in the hosted PiyAPI service can be reported the same way.

## Supported versions

Security fixes go into the latest version of each package. Upgrade to the newest release to receive them.

## How releases are made

Packages are published from this repository's `Release a package` workflow with npm and PyPI trusted publishing:
no long-lived registry token exists, and every npm release carries a provenance statement linking it to the commit
and workflow run that built it (`npm audit signatures` verifies it).
