"""
External record references (2026-11-27): refs on create_memory and update_memory, ref on semantic, hybrid and keyword
search and on ask, in both clients. Sent as given; the server validates and normalises them and stores refs as
metadata["record_refs"] (src/utils/recordRefs.ts).
"""

import asyncio

import pytest
from pydantic import ValidationError as PydanticValidationError

from piyapi_memory.models import MemoryCreate

from .test_contract import Server, async_client, fixed, sync_client

SHIPMENT = {"system": "foundry", "type": "Shipment", "id": "884"}
JIRA = {"system": "jira", "id": "PIY-123"}
MEMORY = {
    "memory": {
        "id": "11111111-1111-4111-8111-111111111111",
        "content": "Shipment 884 is held at customs",
        "created_at": "2026-11-27T10:00:00Z",
        "updated_at": "2026-11-27T10:00:00Z",
        "metadata": {"record_refs": [SHIPMENT]},
    }
}
EMPTY = {"results": [], "query": "q", "count": 0}
MID = "11111111-1111-4111-8111-111111111111"


def routes():
    return Server(
        {
            "POST /api/v1/memories": fixed(201, MEMORY),
            f"PATCH /api/v1/memories/{MID}": fixed(200, MEMORY),
            "POST /api/v1/search/semantic": fixed(200, EMPTY),
            "POST /api/v1/search/hybrid": fixed(200, EMPTY),
            "POST /api/v1/ask": fixed(200, {"answer": "a", "sources": []}),
        }
    )


def test_sync_client_sends_refs_and_ref():
    server = routes()
    client = sync_client(server)
    client.create_memory("Shipment 884 is held at customs", refs=[SHIPMENT])
    assert server.body()["refs"] == [SHIPMENT]
    client.create_memory("no refs")
    assert "refs" not in server.body()
    client.update_memory(MID, refs=[])
    assert server.body() == {"refs": []}
    client.semantic_search("customs", ref=JIRA)
    assert server.body()["ref"] == JIRA
    client.hybrid_search("customs", ref=JIRA)
    assert server.body()["ref"] == JIRA
    client.keyword_search("customs", ref=JIRA)
    assert server.body()["ref"] == JIRA and server.body()["semantic_weight"] == 0.0
    client.semantic_search("customs")
    assert "ref" not in server.body()
    client.ask("What is holding shipment 884?", return_context_only=True, ref=SHIPMENT)
    assert server.body()["ref"] == SHIPMENT


def test_async_client_sends_refs_and_ref():
    server = routes()
    client = async_client(server)
    asyncio.run(client.create_memory("Shipment 884 is held at customs", refs=[SHIPMENT]))
    assert server.body()["refs"] == [SHIPMENT]
    asyncio.run(client.update_memory(MID, refs=[SHIPMENT]))
    assert server.body() == {"refs": [SHIPMENT]}
    asyncio.run(client.semantic_search("customs", ref=JIRA))
    assert server.body()["ref"] == JIRA
    asyncio.run(client.hybrid_search("customs", ref=JIRA))
    assert server.body()["ref"] == JIRA
    asyncio.run(client.keyword_search("customs", ref=JIRA))
    assert server.body()["ref"] == JIRA
    asyncio.run(client.ask("What is holding shipment 884?", return_context_only=True, ref=SHIPMENT))
    assert server.body()["ref"] == SHIPMENT


def test_list_memories_sends_the_record_as_three_query_parameters():
    listing = {"memories": [], "pagination": {"has_more": False}}
    server = Server({"GET /api/v1/memories": fixed(200, listing)})
    sync_client(server).list_memories(namespace="ops", ref=SHIPMENT)
    params = dict(server.requests[-1].url.params)
    assert (params["ref_system"], params["ref_type"], params["ref_id"]) == ("foundry", "Shipment", "884")
    asyncio.run(async_client(server).list_memories(namespace="ops", ref=JIRA))
    params = dict(server.requests[-1].url.params)
    assert (params["ref_system"], params["ref_id"]) == ("jira", "PIY-123") and "ref_type" not in params
    sync_client(server).list_memories(namespace="ops")
    assert not any(k.startswith("ref_") for k in server.requests[-1].url.params)


def test_upload_document_sends_refs_as_a_json_form_field():
    import json as _json

    server = Server({"POST /api/v1/documents/upload": fixed(202, {"document_id": "d1"})})
    sync_client(server).upload_document("Contract text", "contract.txt", refs=[SHIPMENT])
    body = server.requests[-1].content.decode("utf-8", "replace")
    assert 'name="refs"' in body and _json.dumps([SHIPMENT]) in body
    asyncio.run(async_client(server).upload_document("Contract text", "contract.txt"))
    assert 'name="refs"' not in server.requests[-1].content.decode("utf-8", "replace")


def test_set_document_refs_patches_the_document_with_each_entry_cut_to_three_fields():
    import json as _json

    reply = {"document_id": "d1", "refs": [SHIPMENT], "memories_updated": 3, "processing_status": "completed"}
    server = Server({"PATCH /api/v1/documents/d1/refs": fixed(200, reply)})
    entry = {**SHIPMENT, "memories": 4, "first_at": "2026-11-01", "last_at": "2026-11-27"}
    out = sync_client(server).set_document_refs("d1", [entry])
    assert _json.loads(server.requests[-1].content) == {"refs": [SHIPMENT]}
    assert out["memories_updated"] == 3
    asyncio.run(async_client(server).set_document_refs("d1", []))
    assert _json.loads(server.requests[-1].content) == {"refs": []}


def test_memory_and_document_replaces_post_what_they_replace():
    import json as _json

    outcome = {"status": "done", "count": 2, "documents": 1, "ids": ["m0"], "skipped": []}
    memory_reply = {"memory_id": "m1", "replaced": outcome}
    document_reply = {"document_id": "d1", "replaced": outcome}
    server = Server(
        {
            "POST /api/v1/memories/m1/replaces": fixed(200, memory_reply),
            "POST /api/v1/documents/d1/replaces": fixed(200, document_reply),
        }
    )
    out = sync_client(server).memory_replaces("m1", {"id": "m0"})
    assert _json.loads(server.requests[-1].content) == {"replaces": {"id": "m0"}}
    assert out["replaced"]["count"] == 2
    out = asyncio.run(async_client(server).document_replaces("d1", {"ref": SHIPMENT}))
    assert _json.loads(server.requests[-1].content) == {"replaces": {"ref": SHIPMENT}}
    assert out["document_id"] == "d1"
    sync_client(server).document_replaces("d1", {"ref": SHIPMENT})
    asyncio.run(async_client(server).memory_replaces("m1", {"id": "m0"}))
    assert [r.url.path for r in server.requests[-2:]] == [
        "/api/v1/documents/d1/replaces",
        "/api/v1/memories/m1/replaces",
    ]


def test_ingest_conversation_sends_refs_and_omits_them_when_unset():
    reply = {"conversation_id": "c1", "windows_created": 1, "memories": [], "errors": []}
    server = Server({"POST /api/v1/conversations/ingest": fixed(201, reply)})
    sync_client(server).ingest_conversation([{"role": "user", "content": "Customs held 884."}], refs=[SHIPMENT])
    assert server.body()["refs"] == [SHIPMENT]
    asyncio.run(async_client(server).ingest_conversation([{"role": "user", "content": "x"}]))
    assert "refs" not in server.body()


def test_refs_are_capped_like_the_server():
    MemoryCreate(content="x", refs=[{"system": "s", "type": "t", "id": str(i)} for i in range(16)])
    with pytest.raises(PydanticValidationError):
        MemoryCreate(content="x", refs=[{"system": "s", "type": "t", "id": str(i)} for i in range(17)])


DIRECTORY = {
    "refs": [{**SHIPMENT, "memories": 3, "first_at": "2026-11-20T09:00:00Z", "last_at": "2026-11-27T10:00:00Z"}],
    "total": 1,
    "has_more": False,
    "next_offset": None,
}


def test_list_record_refs_sends_only_the_filters_given():
    server = Server({"GET /api/v1/memories/refs": fixed(200, DIRECTORY)})
    page = sync_client(server).list_record_refs()
    assert page["refs"][0]["memories"] == 3 and dict(server.requests[-1].url.params) == {}
    sync_client(server).list_record_refs(
        namespace="acme", namespace_subtree=True, system="jira", type="issue", sort="count", limit=5, offset=10
    )
    assert dict(server.requests[-1].url.params) == {
        "namespace": "acme",
        "namespace_subtree": "true",
        "system": "jira",
        "type": "issue",
        "sort": "count",
        "limit": "5",
        "offset": "10",
    }
    asyncio.run(async_client(server).list_record_refs(system="foundry", namespace_subtree=False))
    assert dict(server.requests[-1].url.params) == {"system": "foundry", "namespace_subtree": "false"}


def test_a_directory_entry_works_as_ref_everywhere():
    # The server refuses unknown keys in ref; the clients send system, type and id only.
    entry = DIRECTORY["refs"][0]
    server = Server(
        {
            "POST /api/v1/search/semantic": fixed(200, EMPTY),
            "POST /api/v1/search/hybrid": fixed(200, EMPTY),
            "POST /api/v1/ask": fixed(200, {"answer": "a", "sources": []}),
            "POST /api/v1/context/retrieve": fixed(200, {"memories": []}),
            "GET /api/v1/memories": fixed(200, {"memories": [], "pagination": {"has_more": False}}),
        }
    )
    sync = sync_client(server)
    sync.semantic_search("customs", ref=entry)
    assert server.body()["ref"] == SHIPMENT
    sync.hybrid_search("customs", ref=entry)
    assert server.body()["ref"] == SHIPMENT
    sync.ask("What is holding it?", return_context_only=True, ref=entry)
    assert server.body()["ref"] == SHIPMENT
    sync.retrieve_context("customs", ref=entry)
    assert server.body()["ref"] == SHIPMENT and server.body()["mode"] == "lean"
    sync.retrieve_context("customs")
    assert "ref" not in server.body()
    sync.list_memories(ref=entry)
    assert {k for k in server.requests[-1].url.params if k.startswith("ref_")} == {"ref_system", "ref_type", "ref_id"}
    client = async_client(server)
    asyncio.run(client.ask("What is holding it?", return_context_only=True, ref=entry))
    assert server.body()["ref"] == SHIPMENT
    asyncio.run(client.retrieve_context("customs", ref=JIRA))
    assert server.body()["ref"] == JIRA
    asyncio.run(client.semantic_search("customs", ref=entry))
    assert server.body()["ref"] == SHIPMENT


def test_forget_memories_takes_ref_as_system_type_and_id():
    preview = {"dry_run": True, "match_count": 2, "confirm_token": "t"}
    server = Server({"POST /api/v1/memories/forget": fixed(200, preview)})
    entry = DIRECTORY["refs"][0]
    sync_client(server).forget_memories("ops", ref=entry)
    assert server.body() == {"namespace": "ops", "ref": SHIPMENT, "dry_run": True}
    asyncio.run(async_client(server).forget_memories("ops", ref=JIRA))
    assert server.body() == {"namespace": "ops", "ref": JIRA, "dry_run": True}
    sync_client(server).forget_memories("ops", tags=["x"])
    assert "ref" not in server.body()



def test_record_refs_of_reads_memories_results_and_sources():
    from piyapi_memory import Memory, SearchResult, record_refs_of

    raw = {"id": MID, "content": "c", "created_at": "2026-11-27T10:00:00Z", "updated_at": "2026-11-27T10:00:00Z"}
    named = {**raw, "metadata": {"record_refs": [SHIPMENT, {"system": "x"}, "junk"]}}
    assert record_refs_of(named) == [SHIPMENT]
    assert record_refs_of({"memory": named, "similarity": 0.9}) == [SHIPMENT]
    assert record_refs_of({"memoryId": MID, "metadata": {"record_refs": [SHIPMENT]}}) == [SHIPMENT]
    model = Memory(**named)
    assert record_refs_of(model) == [SHIPMENT]
    assert record_refs_of(SearchResult(memory=model, score=0.9)) == [SHIPMENT]
    for empty in (raw, {**raw, "metadata": {}}, {**raw, "metadata": {"record_refs": "884"}}, None, 7):
        assert record_refs_of(empty) == []


def test_refs_any_is_sent_on_every_call_that_takes_ref():
    entry = DIRECTORY["refs"][0]
    many = [entry, JIRA]
    sent = [SHIPMENT, JIRA]
    server = Server(
        {
            "POST /api/v1/search/semantic": fixed(200, EMPTY),
            "POST /api/v1/search/hybrid": fixed(200, EMPTY),
            "POST /api/v1/search/fuzzy": fixed(200, {"results": []}),
            "POST /api/v1/ask": fixed(200, {"answer": "a", "sources": []}),
            "POST /api/v1/context/retrieve": fixed(200, {"memories": []}),
            "POST /api/v1/memories/forget": fixed(200, {"dry_run": True, "match_count": 0}),
            "GET /api/v1/memories": fixed(200, {"memories": [], "pagination": {"has_more": False}}),
        }
    )
    sync = sync_client(server)
    sync.semantic_search("customs", refs_any=many)
    assert server.body()["refs_any"] == sent
    sync.hybrid_search("customs", refs_any=many, ref=JIRA)
    assert server.body()["refs_any"] == sent and server.body()["ref"] == JIRA
    sync.keyword_search("customs", refs_any=many)
    assert server.body()["refs_any"] == sent
    sync.ask("What is holding them?", return_context_only=True, refs_any=many)
    assert server.body()["refs_any"] == sent
    sync.retrieve_context("customs", refs_any=many)
    assert server.body()["refs_any"] == sent
    sync.fuzzy_search("custms", refs_any=many, ref=JIRA, tags=["ops"])
    assert server.body()["refs_any"] == sent and server.body()["ref"] == JIRA and server.body()["tags"] == ["ops"]
    sync.fuzzy_search("custms")
    assert set(server.body()) == {"query", "namespace", "limit", "threshold"}
    sync.forget_memories("ops", refs_any=many)
    assert server.body() == {"namespace": "ops", "refs_any": sent, "dry_run": True}
    sync.list_memories(namespace="ops", refs_any=many)
    import json as _json

    assert _json.loads(dict(server.requests[-1].url.params)["refs_any"]) == sent
    client = async_client(server)
    asyncio.run(client.hybrid_search("customs", refs_any=many))
    assert server.body()["refs_any"] == sent
    asyncio.run(client.ask("What?", return_context_only=True, refs_any=many))
    assert server.body()["refs_any"] == sent
    asyncio.run(client.retrieve_context("customs", refs_any=many))
    assert server.body()["refs_any"] == sent
    asyncio.run(client.fuzzy_search("custms", refs_any=many))
    assert server.body()["refs_any"] == sent
    asyncio.run(client.forget_memories("ops", refs_any=many))
    assert server.body()["refs_any"] == sent
    asyncio.run(client.list_memories(namespace="ops", refs_any=many))
    assert _json.loads(dict(server.requests[-1].url.params)["refs_any"]) == sent


def test_memory_refs_property_reads_metadata_record_refs():
    from piyapi_memory import Memory

    raw = {"id": MID, "content": "c", "created_at": "2026-11-27T10:00:00Z", "updated_at": "2026-11-27T10:00:00Z"}
    assert Memory(**raw, metadata={"record_refs": [SHIPMENT]}).refs == [SHIPMENT]
    assert Memory(**raw).refs == []


REPLACED = {"status": "done", "count": 3, "documents": 1, "ids": [MID], "skipped": []}


def test_create_memory_sends_replaces_and_returns_what_was_replaced():
    """B1 (2026-12-08): replaces= goes in the body as given; the answer's `replaced` lands on memory.replaced."""
    answer = {**MEMORY, "replaced": REPLACED}
    server = Server({"POST /api/v1/memories": fixed(201, answer)})
    memory = sync_client(server).create_memory(
        "Travel policy v4", refs=[SHIPMENT], replaces={"ref": SHIPMENT}
    )
    assert server.body()["replaces"] == {"ref": SHIPMENT}
    assert memory.replaced == REPLACED
    memory = asyncio.run(
        async_client(server).create_memory("Travel policy v4", replaces={"id": MID})
    )
    assert server.body()["replaces"] == {"id": MID}
    assert memory.replaced == REPLACED


def test_create_memory_without_replaces_sends_none_and_has_none():
    server = routes()
    memory = sync_client(server).create_memory("no replaces")
    assert "replaces" not in server.body()
    assert memory.replaced is None
