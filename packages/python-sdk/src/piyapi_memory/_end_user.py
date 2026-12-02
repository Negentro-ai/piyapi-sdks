"""
The end-user label for namespaces that several people's conversations are written to.

Writes carry it as ``metadata["end_user_id"]``; /ask and /ask/stream carry it as the request field ``end_user_id``.
With both set, the server's writer guard (LEAN_WRITER_GUARD, default ``end_user``) marks memories written under a
different end user as another person's words, so a fabricated "earlier answer" planted in someone else's chat is not
read as the asker's own history.
"""
from typing import Any, Dict, Optional

#: Longest end-user id the server takes on /ask (and compares on memories).
MAX_END_USER_ID = 200


def check_end_user_id(value: Any, where: str = "end_user_id") -> str:
    """The id to send: trimmed, 1-200 characters.

    Raises ValueError (TypeError for a non-string) before any request, because a blank or cut id would silently leave
    memories unlabelled or compared under the wrong person.
    """
    if not isinstance(value, str):
        raise TypeError(f"{where} must be a string")
    stripped = value.strip()
    if not stripped or len(stripped) > MAX_END_USER_ID:
        raise ValueError(f"{where} must be 1-{MAX_END_USER_ID} characters after trimming")
    return stripped


def resolve_end_user_id(own: Optional[str], default: Optional[str]) -> Optional[str]:
    """The end user a call is made for: the call's own argument, else the client default (already checked)."""
    return check_end_user_id(own) if own is not None else default


def with_end_user_metadata(
    metadata: Optional[Dict[str, Any]], own: Optional[str], default: Optional[str]
) -> Optional[Dict[str, Any]]:
    """Metadata with the end-user label set (a copy; the caller's dict is not changed).

    The call's own ``end_user_id`` wins over a ``metadata["end_user_id"]`` set by hand; the client default fills it
    only when neither is there.
    """
    if own is not None:
        return {**(metadata or {}), "end_user_id": check_end_user_id(own)}
    if default is None or (metadata and metadata.get("end_user_id") is not None):
        return metadata
    return {**(metadata or {}), "end_user_id": default}
