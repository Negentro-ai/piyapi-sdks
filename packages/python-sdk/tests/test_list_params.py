"""list_memories sends every list filter the way GET /api/v1/memories reads it (sync and async clients)."""
import asyncio
from unittest.mock import AsyncMock, MagicMock

from piyapi_memory import AsyncPiyAPIClient, PiyAPIClient
from piyapi_memory._list_params import list_memories_params

EMPTY = {"memories": [], "pagination": {"total": 0}}
FILTERS = dict(
    tags=["work", "urgent"],
    tags_match="any",
    q="espresso",
    is_pinned=False,
    latest_only=True,
    sort="updated_at",
    sort_order="asc",
    created_after="2026-11-01",
    created_before="2026-11-17T12:00:00Z",
    deleted="only",
)
SENT = {
    "namespace": "chat",
    "limit": 20,
    "tags": "work,urgent",
    "tags_match": "any",
    "q": "espresso",
    "is_pinned": "false",
    "latest_only": "true",
    "sort": "updated_at",
    "sort_order": "asc",
    "created_after": "2026-11-01",
    "created_before": "2026-11-17T12:00:00Z",
    "deleted": "only",
}


def test_booleans_go_as_true_false_and_tags_as_one_value():
    assert list_memories_params("chat", 20, **FILTERS) == SENT


def test_unset_filters_are_not_sent():
    assert list_memories_params("chat", 20) == {"namespace": "chat", "limit": 20}
    assert list_memories_params(None, 5, tags=[]) == {"limit": 5}


def test_sync_and_async_clients_send_the_filters():
    client = PiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    client._http = MagicMock()
    client._http.get.return_value = EMPTY
    client.list_memories(namespace="chat", **FILTERS)
    assert client._http.get.call_args[1]["params"] == SENT

    aclient = AsyncPiyAPIClient(api_key="pk_test_123", base_url="http://localhost:9")
    aclient._make_request = AsyncMock(return_value=EMPTY)
    asyncio.run(aclient.list_memories(namespace="chat", **FILTERS))
    assert aclient._make_request.call_args[1]["params"] == SENT
