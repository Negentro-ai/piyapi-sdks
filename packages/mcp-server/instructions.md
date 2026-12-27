# PiyAPI Memory Server

## PIYAPI_PROTOCOL

Before you answer or act, get what my memory holds about the request with `get_memory_context`: people, projects, decisions, preferences, standing rules and dates that the request itself often leaves out. Do not guess; say so when memory has nothing.

Put this in your agent's own instructions (`CLAUDE.md`, `AGENTS.md`, a rules file, custom instructions). The tool descriptions only say what each tool does.

## Quick Start

1. Follow the PIYAPI_PROTOCOL above. Give `get_memory_context` the request in the user's own words, plus a few `also_search` searches for what it depends on but does not say
2. Use `search_memories` to browse memories or to find one to update or delete
3. With the full tool set, `get_status` returns the pinned facts and memory stats
4. Use `store_memory` when the user shares new facts, preferences, or decisions
5. Use `update_memory` when the user corrects existing information
6. Use `pin_memory` to pin critical facts that should always be loaded at boot

## Spatial Scoping

Use `project`, `topic`, and `memory_type` to organize and filter memories:

- `store_memory(content: "...", project: "mobile-app", topic: "auth")` — tag at ingest
- `search_memories(query: "auth flow", project: "mobile-app")` — scope to project
- `search_memories(query: "auth", topic: "auth")` — search across all projects for a topic
- `search_memories(query: "user prefs", memory_type: "note")` — filter to notes only
- Valid types: `user`, `system`, `conversation`, `document`, `note`, `task`, `event`, `episodic`, `atomic_fact`, `composite`

## Tool Selection Guide

| Need                             | Tool                                        |
| -------------------------------- | ------------------------------------------- |
| Context for a question or request| `get_memory_context`                        |
| Boot context + protocol          | `get_status`                                |
| Semantic/keyword search          | `search_memories`                           |
| Natural language Q&A             | `ask_memory`                                |
| Token-budgeted context           | `get_context`                               |
| Store new information            | `store_memory`                              |
| Fix/update existing memory       | `update_memory`                             |
| Find related knowledge           | `kg_search`                                 |
| Explore entity connections       | `graph_traverse`                            |
| Check for duplicates             | `deduplicate`                               |
| Typo-tolerant search             | `fuzzy_search`                              |
| Browse all projects              | `list_projects`                             |
| Browse topics in a project       | `list_topics`                               |
| Cross-project topic connections  | `list_topic_tunnels`                        |
| Browse memories by project/topic | `list_memories` (with project/topic params) |
| Every memory that mentions a name or word | `list_memories` (with `query`; `complete` says whether it is all of them) |
| Mine dry-run candidate memories  | `session_mine`                              |
| Review & propose candidate memory| `session_propose`                           |
| Commit approved proposed memories| `session_commit`                            |
| List connected data sources      | `list_connectors`                           |
| Sync a data source now           | `trigger_connector_sync`                    |
| Save a web page to memory        | `clip_web_page`                             |
| View connector sync history      | `get_connector_logs`                        |

## Browsing Memory Structure

Use browsing tools to navigate the memory hierarchy without a search query:

1. `list_projects` → See all projects with memory counts
2. `list_topics(project: "mobile-app")` → See topics within a project
3. `list_topic_tunnels` → Find topics that span 2+ projects ("topic tunnels")
4. `list_memories(project: "mobile-app", topic: "auth")` → Browse memories in that scope

**Tips:**

- Use consistent casing for project/topic names (matching is case-sensitive)
- Projects and topics are set via the `project` and `topic` params on `store_memory`
- Not all memories have project/topic set — untagged memories won't appear in browse results
