"""
PiyAPI Memory Python SDK

Official Python SDK for PiyAPI Memory - AI-native memory and context management.
"""

from piyapi_memory._version import __version__
from piyapi_memory.client import PiyAPIClient
from piyapi_memory.async_client import AsyncPiyAPIClient
import piyapi_memory.profiles  # noqa: F401  adds get_profile, refresh_profile, get/set_profile_buckets
import piyapi_memory.end_user  # noqa: F401  adds create_end_user_token, revoke_end_user_token(s)
import piyapi_memory.portability  # noqa: F401  adds import_memories, forget_memories, confirm_forget
import piyapi_memory.namespace_settings  # noqa: F401  adds get_namespace_settings, update_namespace_settings
import piyapi_memory.skills  # noqa: F401  adds propose/list/get/update/approve/reject/archive/delete/export skills
import piyapi_memory.conversations  # noqa: F401  adds ingest_conversation (POST /conversations/ingest)
import piyapi_memory.media  # noqa: F401  adds client.media and client.transcripts
from piyapi_memory.media import AskSourceMedia, CitationMedia, MediaCitation, MediaUploadError  # noqa: E402
from piyapi_memory.abstain import AbstainReason, AbstainSignal, AnswerSlotGap, LeanRelevance  # noqa: E402
from piyapi_memory.degraded import (  # noqa: E402
    NO_MODEL_ANSWER_REASONS,
    degraded_reasons,
    no_model_answer,
)
import piyapi_memory._stream  # noqa: F401  adds ask_stream and stream_answer (POST /ask/stream, Server-Sent Events)
from piyapi_memory._list_params import record_refs_of, ref_filter  # noqa: E402  record refs: read and filter
from piyapi_memory._stream import AskStream, AskStreamError, AsyncAskStream  # noqa: E402
from piyapi_memory.models import (
    Memory,
    SearchResult,
    MemoryList,
    SearchResults,
    GraphNode,
    GraphEdge,
    GraphResponse,
    MemoryRelationships,
    GraphStats,
    MemoryVersion,
    VersionHistory,
    RollbackResult,
    RelatedMemoriesResponse,
)
from piyapi_memory.agent_loop import ACT_OR_EXPLAIN_NUDGE, act_or_explain, asks_to_confirm_first, is_irreversible_request, is_read_only_tool
from piyapi_memory.memory_files import AsyncMemoryFiles, MemoryFileError, MemoryFiles  # noqa: F401  /memory-files; memory tool: piyapi_memory.anthropic_memory
from piyapi_memory.exceptions import (
    PiyAPIError,
    AuthenticationError,
    RateLimitError,
    ValidationError,
    NotFoundError,
    PermissionDeniedError,
    ConflictError,
    ServerError,
    ServiceBusyError,
    NetworkError,
)

__all__ = [
    # Agent loop
    "ACT_OR_EXPLAIN_NUDGE",
    "act_or_explain",
    "asks_to_confirm_first",
    "is_irreversible_request",
    "is_read_only_tool",
    # Clients
    "PiyAPIClient",
    "AsyncPiyAPIClient",
    # Record references (metadata["record_refs"])
    "record_refs_of",
    "ref_filter",
    # Models
    "Memory",
    "SearchResult",
    "MemoryList",
    "SearchResults",
    # Graph Models
    "GraphNode",
    "GraphEdge",
    "GraphResponse",
    "MemoryRelationships",
    "GraphStats",
    # Version & Rollback Models
    "MemoryVersion",
    "VersionHistory",
    "RollbackResult",
    "RelatedMemoriesResponse",
    # The abstain signal of lean context-only responses (ask, retrieve_context, ask_stream)
    "AbstainReason",
    "AbstainSignal",
    "AnswerSlotGap",
    "LeanRelevance",
    # Whether a model wrote an ask() answer (degraded / degradedReason)
    "NO_MODEL_ANSWER_REASONS",
    "degraded_reasons",
    "no_model_answer",
    # Media (client.media, client.transcripts)
    "AskSourceMedia",
    "MediaCitation",
    "CitationMedia",
    "MediaUploadError",
    # Streamed answers (client.ask_stream, client.stream_answer)
    "AskStream",
    "AsyncAskStream",
    "AskStreamError",
    # Exceptions
    "PiyAPIError",
    "AuthenticationError",
    "RateLimitError",
    "ValidationError",
    "NotFoundError",
    "PermissionDeniedError",
    "ConflictError",
    "ServerError",
    "ServiceBusyError",
    "NetworkError",
    "__version__",
]
