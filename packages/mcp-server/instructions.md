# PiyAPI Memory Server

## PIYAPI_PROTOCOL

BEFORE responding about any person, project, technology decision, preference, or past event: call `search_memories` or `ask_memory` FIRST. Never guess from training data — verify against stored memories.

## Quick Start

1. Call `get_status` at the start of every conversation to load boot context (pinned facts + memory stats)
2. Follow the PIYAPI_PROTOCOL above — always verify before answering
3. Use `search_memories` for semantic search or `ask_memory` for natural language Q&A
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
