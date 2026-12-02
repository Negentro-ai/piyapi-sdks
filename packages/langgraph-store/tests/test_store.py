import asyncio
import json
from datetime import datetime, timezone
from typing import TypedDict

import httpx
import pytest
from fake_piyapi import API_KEY
from langgraph.graph import END, START, StateGraph
from langgraph.store.base import BaseStore, GetOp, InvalidNamespaceError, Item, PutOp, SearchItem

from piyapi_langgraph import PiyAPIConnectionError, PiyAPIError, PiyAPIStore, __version__

NS = ("users", "u1")
MISSING = {"statusCode": 404, "error": "MEMORY_FILE_NOT_FOUND", "message": "The path does not exist."}


def _requests(server, method=None, path=None):
    return [
        r for r in server.requests if (method is None or r.method == method) and (path is None or r.url.path == path)
    ]


# ---- get / put / delete ----------------------------------------------------------------------------------------


def test_put_get_round_trip(store, server):
    value = {"food": "pizza", "n": 3, "nested": {"ok": True, "list": [1, "two", None]}, "text": "na\u00efve"}
    store.put(NS, "prefs", value)

    write = _requests(server, "POST", "/api/v1/memory-files/file")[-1]
    body = json.loads(write.content)
    assert body == {
        "path": "/memories/users/u1/prefs.json",
        "content": json.dumps(value, ensure_ascii=False),
        "namespace": "lg-test",
    }
    assert server.files["lg-test"]["/memories/users/u1/prefs.json"]["content"] == body["content"]

    item = store.get(NS, "prefs")
    assert isinstance(item, Item)
    assert item.value == value
    assert item.key == "prefs"
    assert item.namespace == NS
    assert item.created_at == datetime(2026, 11, 12, 10, 0, 1, tzinfo=timezone.utc)
    assert item.updated_at.tzinfo is not None

    read = _requests(server, "GET", "/api/v1/memory-files/file")[-1]
    assert dict(read.url.params) == {"path": "/memories/users/u1/prefs.json", "namespace": "lg-test"}


def test_overwrite_keeps_created_and_moves_updated(store):
    store.put(NS, "k", {"v": 1})
    first = store.get(NS, "k")
    store.put(NS, "k", {"v": 2})
    second = store.get(NS, "k")
    assert second.value == {"v": 2}
    assert second.created_at == first.created_at
    assert second.updated_at > first.updated_at


def test_get_missing_returns_none(store):
    assert store.get(NS, "nope") is None


def test_delete_via_put_none(store, server):
    store.put(NS, "k", {"v": 1})
    store.batch([PutOp(NS, "k", None)])
    assert store.get(NS, "k") is None
    delete = _requests(server, "DELETE")[-1]
    assert delete.url.path == "/api/v1/memory-files"
    assert dict(delete.url.params) == {"path": "/memories/users/u1/k.json", "namespace": "lg-test"}


def test_delete_missing_is_a_no_op(store):
    store.delete(NS, "never-written")  # the server answers 404; the store treats it as done


def test_timestamps_fall_back_to_now(store, server):
    store.put(NS, "k", {"v": 1})
    record = server.files["lg-test"]["/memories/users/u1/k.json"]
    record["created_at"] = None
    record["updated_at"] = "not a date"
    before = datetime.now(timezone.utc)
    item = store.get(NS, "k")
    assert item.created_at >= before and item.updated_at >= before


def test_values_must_be_json(store, server):
    with pytest.raises(TypeError, match="JSON"):
        store.put(NS, "k", {"when": datetime.now()})
    assert not _requests(server, "POST")


def test_get_of_a_non_object_file_raises(store, server):
    server.seed("lg-test", "/memories/users/u1/list.json", "[1, 2]")
    with pytest.raises(PiyAPIError, match="not hold a JSON object"):
        store.get(NS, "list")


# ---- odd keys and namespaces ----------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "key", ["a/b", "..", " lead", "trail ", "100%2e", "~x", "\U0001f600", "", "back\\slash", "ctrl\x01", "x.json"]
)
def test_odd_keys_round_trip_through_the_server(store, server, key):
    store.put(("odd", "ns"), key, {"key": key})
    assert store.get(("odd", "ns"), key).value == {"key": key}
    found = store.search(("odd",))
    assert [(i.namespace, i.key) for i in found] == [(("odd", "ns"), key)]


def test_namespace_label_rules_apply_to_direct_batch_calls(store, server):
    with pytest.raises(InvalidNamespaceError):
        store.batch([GetOp(("a.b",), "k")])
    with pytest.raises(InvalidNamespaceError):
        store.batch([PutOp((), "k", {"v": 1})])
    with pytest.raises(InvalidNamespaceError):
        store.put(("",), "k", {"v": 1})
    assert server.requests == []


def test_a_bad_op_stops_the_batch_before_any_request(store, server):
    with pytest.raises(InvalidNamespaceError):
        store.batch([PutOp(NS, "ok", {"v": 1}), GetOp(("bad.label",), "k")])
    assert server.requests == []


def test_too_deep_namespace_raises_value_error(store, server):
    with pytest.raises(ValueError, match="labels deep"):
        store.put(tuple(f"l{i}" for i in range(16)), "k", {"v": 1})
    assert server.requests == []


# ---- search ------------------------------------------------------------------------------------------------------


def _seed_docs(store):
    store.put(("docs", "a"), "1", {"text": "pizza recipes and dough", "kind": "food", "stars": 5})
    store.put(("docs", "a"), "2", {"text": "pizza ovens", "kind": "tool", "stars": 3})
    store.put(("docs", "b"), "3", {"text": "sourdough dough starter", "kind": "food", "stars": 4})
    store.put(("other",), "4", {"text": "pizza elsewhere", "kind": "food", "stars": 5})


def test_search_with_query_uses_piyapi_search(store, server):
    _seed_docs(store)
    results = store.search(("docs",), query="pizza dough", limit=5)

    request = _requests(server, "GET", "/api/v1/memory-files/search")[-1]
    assert dict(request.url.params) == {
        "q": "pizza dough",
        "namespace": "lg-test",
        "limit": "5",
        "path_prefix": "/memories/docs",
    }
    assert all(isinstance(r, SearchItem) for r in results)
    assert [(r.namespace, r.key) for r in results] == [(("docs", "a"), "1"), (("docs", "a"), "2"), (("docs", "b"), "3")]
    assert results[0].score == 1.0 and results[1].score == 0.5
    assert results[0].value["kind"] == "food"


def test_search_with_query_filter_offset_limit(store, server):
    _seed_docs(store)
    results = store.search(("docs",), query="pizza dough", filter={"kind": "food"}, limit=1, offset=1)
    request = _requests(server, "GET", "/api/v1/memory-files/search")[-1]
    assert request.url.params["limit"] == "50"  # the filter is applied client-side, so ask for the most
    assert [(r.namespace, r.key) for r in results] == [(("docs", "b"), "3")]


def test_search_whole_store_with_query_sends_no_prefix(store, server):
    _seed_docs(store)
    results = store.search((), query="pizza")
    request = _requests(server, "GET", "/api/v1/memory-files/search")[-1]
    assert "path_prefix" not in request.url.params
    assert {r.key for r in results} == {"1", "2", "4"}


def test_long_queries_are_cut_to_the_server_limit(store, server):
    _seed_docs(store)
    store.search(("docs",), query="pizza " * 400)
    request = _requests(server, "GET", "/api/v1/memory-files/search")[-1]
    assert len(request.url.params["q"]) <= 1000


def test_search_without_query_lists_and_filters(store, server):
    _seed_docs(store)
    results = store.search(("docs",), filter={"kind": "food"})
    request = _requests(server, "GET", "/api/v1/memory-files")[-1]
    assert dict(request.url.params) == {"prefix": "/memories/docs", "namespace": "lg-test", "include_content": "true"}
    # Newest first.
    assert [(r.namespace, r.key) for r in results] == [(("docs", "b"), "3"), (("docs", "a"), "1")]
    assert all(r.score is None for r in results)


def test_search_filter_operators_and_nested_values(store):
    store.put(("f",), "a", {"stars": 5, "meta": {"lang": "en", "tags": ["x", "y"]}})
    store.put(("f",), "b", {"stars": 2, "meta": {"lang": "fr", "tags": ["x"]}})
    store.put(("f",), "c", {"meta": {"lang": "en"}})
    keys = lambda **kw: sorted(i.key for i in store.search(("f",), **kw))
    assert keys(filter={"stars": {"$gte": 3}}) == ["a"]
    assert keys(filter={"stars": {"$lt": 3}}) == ["b"]
    assert keys(filter={"stars": {"$ne": 5}}) == ["b", "c"]
    assert keys(filter={"meta": {"lang": "en"}}) == ["a", "c"]
    assert keys(filter={"meta": {"tags": ["x", "y"]}}) == ["a"]
    assert keys(filter={"stars": 2, "meta": {"lang": "fr"}}) == ["b"]


def test_search_limit_and_offset_without_query(store):
    for i in range(5):
        store.put(("p",), f"k{i}", {"i": i})
    page = store.search(("p",), limit=2, offset=1)
    assert [i.key for i in page] == ["k3", "k2"]


def test_search_skips_files_other_tools_wrote(store, server):
    store.put(("docs",), "real", {"text": "pizza"})
    server.seed("lg-test", "/memories/docs/notes.md", "pizza notes")
    server.seed("lg-test", "/memories/docs/broken.json", "pizza {not json")
    server.seed("lg-test", "/memories/docs/array.json", '["pizza"]')
    assert [i.key for i in store.search(("docs",))] == ["real"]
    assert [i.key for i in store.search(("docs",), query="pizza")] == ["real"]


def test_search_prefix_does_not_match_sibling_names(store):
    store.put(("user",), "a", {"v": 1})
    store.put(("user2",), "b", {"v": 2})
    assert [i.key for i in store.search(("user",))] == ["a"]


# ---- list_namespaces ---------------------------------------------------------------------------------------------


def _seed_tree(store):
    for ns in [
        ("a", "b", "c"),
        ("a", "b", "d", "e"),
        ("a", "b", "d", "i"),
        ("a", "b", "f"),
        ("a", "c", "f"),
        ("x", "v1"),
    ]:
        store.put(ns, "k", {"ns": list(ns)})


def test_list_namespaces_prefix_and_max_depth(store, server):
    _seed_tree(store)
    assert store.list_namespaces(prefix=("a", "b"), max_depth=3) == [("a", "b", "c"), ("a", "b", "d"), ("a", "b", "f")]
    request = _requests(server, "GET", "/api/v1/memory-files")[-1]
    assert dict(request.url.params) == {"prefix": "/memories/a/b", "namespace": "lg-test", "include_content": "false"}


def test_list_namespaces_all_suffix_wildcards_limit_offset(store, server):
    _seed_tree(store)
    assert store.list_namespaces() == [
        ("a", "b", "c"),
        ("a", "b", "d", "e"),
        ("a", "b", "d", "i"),
        ("a", "b", "f"),
        ("a", "c", "f"),
        ("x", "v1"),
    ]
    assert store.list_namespaces(suffix=("f",)) == [("a", "b", "f"), ("a", "c", "f")]
    assert store.list_namespaces(prefix=("a", "*", "f")) == [("a", "b", "f"), ("a", "c", "f")]
    assert _requests(server, "GET", "/api/v1/memory-files")[-1].url.params["prefix"] == "/memories/a"
    assert store.list_namespaces(max_depth=1) == [("a",), ("x",)]
    assert store.list_namespaces(limit=2, offset=1) == [("a", "b", "d", "e"), ("a", "b", "d", "i")]
    assert store.list_namespaces(prefix=("nothing",)) == []


def test_list_namespaces_ignores_foreign_files(store, server):
    store.put(("a",), "k", {"v": 1})
    server.seed("lg-test", "/memories/notes.md", "hello")
    server.seed("lg-test", "/memories/b/notes.md", "hello")
    assert store.list_namespaces() == [("a",)]


# ---- async -------------------------------------------------------------------------------------------------------


async def test_async_put_get_search_list_delete(astore, server):
    await astore.aput(NS, "prefs", {"food": "pizza"})
    await astore.aput(("users", "u2"), "prefs", {"food": "sushi"})
    item = await astore.aget(NS, "prefs")
    assert item.value == {"food": "pizza"} and item.namespace == NS
    assert await astore.aget(NS, "missing") is None

    hits = await astore.asearch(("users",), query="pizza")
    assert [(h.namespace, h.key, h.score) for h in hits] == [(NS, "prefs", 1.0)]
    listed = await astore.asearch(("users",), filter={"food": "sushi"})
    assert [h.namespace for h in listed] == [("users", "u2")]
    assert await astore.alist_namespaces(prefix=("users",)) == [("users", "u1"), ("users", "u2")]

    await astore.adelete(NS, "prefs")
    assert await astore.aget(NS, "prefs") is None
    results = await astore.abatch([GetOp(("users", "u2"), "prefs"), PutOp(NS, "x", {"v": 1}), GetOp(NS, "x")])
    assert results[0].value == {"food": "sushi"} and results[1] is None and results[2].value == {"v": 1}


async def test_async_errors(astore, server):
    server.intercept = lambda r: httpx.Response(
        503, json={"statusCode": 503, "error": "SERVICE_UNAVAILABLE", "message": "busy"}
    )
    with pytest.raises(PiyAPIError) as info:
        await astore.aget(NS, "k")
    assert info.value.status_code == 503 and info.value.code == "SERVICE_UNAVAILABLE"


def test_one_mock_transport_serves_sync_and_async(server):
    store = PiyAPIStore(api_key=API_KEY, base_url="https://api.test", namespace="lg-test", transport=server.transport)

    async def run():
        await store.aput(NS, "k", {"v": 1})
        return await store.aget(NS, "k")

    assert asyncio.run(run()).value == {"v": 1}
    assert store.get(NS, "k").value == {"v": 1}
    asyncio.run(store.aclose())


# ---- headers, auth, base URL ------------------------------------------------------------------------------------


def test_headers_on_every_request(store, server):
    store.put(NS, "k", {"v": 1})
    store.get(NS, "k")
    store.search(NS, query="v")
    store.list_namespaces()
    store.delete(NS, "k")
    assert len(server.requests) == 5
    for request in server.requests:
        assert request.headers["authorization"] == f"Bearer {API_KEY}"
        assert request.headers["content-type"] == "application/json"
        assert request.headers["x-piyapi-client"] == f"piyapi-langgraph/{__version__}"
        assert request.headers["x-piyapi-channel"] == "sdk"
    assert __version__ == "0.1.0"


def test_api_key_from_environment(monkeypatch, server):
    monkeypatch.setenv("PIYAPI_API_KEY", API_KEY)
    store = PiyAPIStore(base_url="https://api.test", transport=server.transport)
    store.put(NS, "k", {"v": 1})
    assert server.requests[-1].headers["authorization"] == f"Bearer {API_KEY}"
    assert json.loads(server.requests[-1].content)["namespace"] == "default"


def test_missing_api_key_raises(monkeypatch):
    monkeypatch.delenv("PIYAPI_API_KEY", raising=False)
    with pytest.raises(ValueError, match="PIYAPI_API_KEY"):
        PiyAPIStore()


def test_wrong_api_key_raises_with_the_server_message(server):
    store = PiyAPIStore(api_key="wrong", base_url="https://api.test", transport=server.transport)
    with pytest.raises(PiyAPIError) as info:
        store.get(NS, "k")
    assert info.value.status_code == 401
    assert info.value.code == "AUTHENTICATION_ERROR"
    assert "Invalid API key" in str(info.value)


@pytest.mark.parametrize(
    "given, expected",
    [
        ("https://api.example.com", "https://api.example.com"),
        ("https://api.example.com/", "https://api.example.com"),
        ("https://api.example.com/api/v1", "https://api.example.com"),
        ("https://api.example.com/api/v1/", "https://api.example.com"),
        ("  https://api.example.com/base//  ", "https://api.example.com/base"),
        ("", "https://api.piyapi.cloud"),
        (None, "https://api.piyapi.cloud"),
    ],
)
def test_base_url_normalisation(monkeypatch, given, expected):
    monkeypatch.delenv("PIYAPI_BASE_URL", raising=False)
    seen = []
    transport = httpx.MockTransport(lambda r: seen.append(str(r.url)) or httpx.Response(404, json=MISSING))
    store = PiyAPIStore(api_key=API_KEY, base_url=given, transport=transport)
    assert store.base_url == expected
    store.get(NS, "k")
    assert seen[0].startswith(expected + "/api/v1/memory-files/file?")


def test_base_url_from_environment(monkeypatch):
    monkeypatch.setenv("PIYAPI_BASE_URL", "http://localhost:3000/api/v1/")
    assert PiyAPIStore(api_key=API_KEY).base_url == "http://localhost:3000"


def test_invalid_piyapi_namespace():
    for bad in ("", "has space", "-lead", "x" * 101, "a/b"):
        with pytest.raises(ValueError, match="Invalid PiyAPI namespace"):
            PiyAPIStore(api_key=API_KEY, namespace=bad)
    PiyAPIStore(api_key=API_KEY, namespace="tenant-1:agent_2.v3")


def test_users_own_clients_get_absolute_urls_and_headers(server):
    client = httpx.Client(transport=server.transport)
    store = PiyAPIStore(api_key=API_KEY, base_url="https://api.test", namespace="lg-test", http_client=client)
    store.put(NS, "k", {"v": 1})
    assert store.get(NS, "k").value == {"v": 1}
    store.close()
    assert not client.is_closed  # not the store's to close
    client.close()


# ---- errors ------------------------------------------------------------------------------------------------------


def test_conflict_error_is_raised_with_code_and_message(store, server):
    server.seed("lg-test", "/memories/users", "a file where a directory is needed")
    with pytest.raises(PiyAPIError) as info:
        store.put(NS, "k", {"v": 1})
    err = info.value
    assert err.status_code == 409
    assert err.code == "MEMORY_FILE_PARENT_IS_FILE"
    assert err.request_id == "req_fake"
    assert "write of /memories/users/u1/k.json" in str(err) and "is a file" in str(err)


def test_server_error_on_get_is_not_treated_as_missing(store, server):
    server.intercept = lambda r: httpx.Response(500, text="upstream exploded")
    with pytest.raises(PiyAPIError) as info:
        store.get(NS, "k")
    assert info.value.status_code == 500
    assert "upstream exploded" in str(info.value)


def test_server_error_on_delete_raises(store, server):
    server.intercept = lambda r: httpx.Response(
        403, json={"statusCode": 403, "error": "INSUFFICIENT_SCOPE", "message": "needs memory:delete"}
    )
    with pytest.raises(PiyAPIError, match="needs memory:delete"):
        store.delete(NS, "k")


def test_network_errors_raise_connection_error(store, server):
    def boom(request):
        raise httpx.ConnectError("connection refused", request=request)

    server.intercept = boom
    with pytest.raises(PiyAPIConnectionError, match="connection refused"):
        store.get(NS, "k")

    def slow(request):
        raise httpx.ReadTimeout("read timed out", request=request)

    server.intercept = slow
    with pytest.raises(PiyAPIConnectionError, match="timed out"):
        store.search(NS, query="x")


# ---- inside a compiled LangGraph graph ---------------------------------------------------------------------------


class _State(TypedDict):
    user: str
    text: str
    recalled: list


def _sync_graph(store):
    def remember(state: _State, *, store: BaseStore) -> dict:
        store.put(("memories", state["user"]), "last", {"text": state["text"]})
        return {}

    def recall(state: _State, *, store: BaseStore) -> dict:
        return {"recalled": [i.value["text"] for i in store.search(("memories", state["user"]))]}

    return _compile(store, remember, recall)


def _async_graph(store):
    async def remember(state: _State, *, store: BaseStore) -> dict:
        await store.aput(("memories", state["user"]), "last", {"text": state["text"]})
        return {}

    async def recall(state: _State, *, store: BaseStore) -> dict:
        return {"recalled": [i.value["text"] for i in await store.asearch(("memories", state["user"]))]}

    return _compile(store, remember, recall)


def _compile(store, remember, recall):
    builder = StateGraph(_State)
    builder.add_node("remember", remember)
    builder.add_node("recall", recall)
    builder.add_edge(START, "remember")
    builder.add_edge("remember", "recall")
    builder.add_edge("recall", END)
    return builder.compile(store=store)


def test_store_inside_a_compiled_graph(server):
    store = PiyAPIStore(api_key=API_KEY, base_url="https://api.test", namespace="lg-test", transport=server.transport)
    out = _sync_graph(store).invoke({"user": "u1", "text": "likes pizza", "recalled": []})
    assert out["recalled"] == ["likes pizza"]
    assert "/memories/memories/u1/last.json" in server.files["lg-test"]
    store.close()


async def test_store_inside_a_compiled_graph_async(server):
    store = PiyAPIStore(api_key=API_KEY, base_url="https://api.test", namespace="lg-test", transport=server.transport)
    out = await _async_graph(store).ainvoke({"user": "u2", "text": "likes sushi", "recalled": []})
    assert out["recalled"] == ["likes sushi"]
    await store.aclose()


def test_only_a_missing_file_404_means_missing(store, server):
    # A 404 from a wrong base URL or a proxy must not read as "no such item".
    server.intercept = lambda r: httpx.Response(
        404, json={"statusCode": 404, "error": "NOT_FOUND", "message": "no route"}
    )
    with pytest.raises(PiyAPIError, match="NOT_FOUND"):
        store.get(NS, "k")
    with pytest.raises(PiyAPIError, match="NOT_FOUND"):
        store.delete(NS, "k")
    server.intercept = lambda r: httpx.Response(404, text="<html>Not Found</html>")
    with pytest.raises(PiyAPIError, match="HTTP 404"):
        store.get(NS, "k")


def test_queries_are_cut_by_utf16_length(store, server):
    store.search(NS, query=chr(0x1F600) * 800)  # 1,600 UTF-16 units
    q = _requests(server, "GET", "/api/v1/memory-files/search")[-1].url.params["q"]
    assert len(q) == 500
