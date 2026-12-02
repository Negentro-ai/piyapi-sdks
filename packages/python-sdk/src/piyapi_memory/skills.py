"""
Skills as memory (/api/v1/skills): SKILL.md procedures proposed from a finished agent session, reviewed by the
account owner, and served (MCP prompts and resources, export) only once approved. Never part of search or /ask.

Importing piyapi_memory adds these methods to PiyAPIClient and AsyncPiyAPIClient: propose_skills, list_skills,
get_skill, update_skill, approve_skill, reject_skill, archive_skill, delete_skill and export_skills.

    result = client.propose_skills(namespace="repo.app", session_id=claude_session_id)
    skill = result["skills"][0]
    client.update_skill(skill["id"], name="run-db-migrations")
    client.approve_skill(skill["id"])
    files = client.export_skills(namespace="repo.app")["files"]  # [{path, content}] SKILL.md files
"""
from typing import Any, Dict, List, Optional, Union
from urllib.parse import quote

from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient

Transcript = Union[str, List[Dict[str, str]]]


def _path(skill_id: str, rest: str = "") -> str:
    return f"/api/v1/skills/{quote(skill_id, safe='')}{rest}"


def _propose_body(
    namespace: Optional[str], session_id: Optional[str], transcript: Optional[Transcript]
) -> Dict[str, Any]:
    if (session_id is None) == (transcript is None):
        raise ValueError("Give exactly one of session_id and transcript")
    body: Dict[str, Any] = {"session_id": session_id} if session_id is not None else {"transcript": transcript}
    if namespace is not None:
        body["namespace"] = namespace
    return body


def _list_params(**kw: Any) -> Dict[str, Any]:
    return {k: v for k, v in kw.items() if v is not None}


def _edit_body(**kw: Any) -> Dict[str, Any]:
    body = {k: v for k, v in kw.items() if v is not None}
    if not body:
        raise ValueError("Nothing to change")
    return body


def propose_skills(
    self: PiyAPIClient,
    *,
    namespace: Optional[str] = None,
    session_id: Optional[str] = None,
    transcript: Optional[Transcript] = None,
) -> Dict[str, Any]:
    """Propose skills from a finished session (session_id as the PiyAPI hooks stored it, or a transcript).
    Idempotent per session: a repeat returns the same skills (idempotent=True) and calls no model."""
    return self._http.post(
        "/api/v1/skills/propose", json=_propose_body(namespace, session_id, transcript), replay_safe=True
    )


def list_skills(
    self: PiyAPIClient,
    *,
    status: Optional[str] = None,
    namespace: Optional[str] = None,
    name: Optional[str] = None,
    limit: Optional[int] = None,
    offset: Optional[int] = None,
) -> Dict[str, Any]:
    """The caller's skills, newest first: {skills, total, limit, offset}. status: proposed | approved | rejected |
    archived."""
    return self._http.get(
        "/api/v1/skills",
        params=_list_params(status=status, namespace=namespace, name=name, limit=limit, offset=offset),
    )


def get_skill(self: PiyAPIClient, skill_id: str) -> Dict[str, Any]:
    """One skill, with its SKILL.md (skill_md)."""
    return self._http.get(_path(skill_id))


def update_skill(
    self: PiyAPIClient,
    skill_id: str,
    *,
    name: Optional[str] = None,
    description: Optional[str] = None,
    when_to_use: Optional[str] = None,
    steps: Optional[List[str]] = None,
    notes: Optional[str] = None,
) -> Dict[str, Any]:
    """Edit a proposed or rejected skill."""
    return self._http.patch(
        _path(skill_id),
        json=_edit_body(name=name, description=description, when_to_use=when_to_use, steps=steps, notes=notes),
    )


def approve_skill(self: PiyAPIClient, skill_id: str) -> Dict[str, Any]:
    """proposed / rejected / archived -> approved (served from then on)."""
    return self._http.post(_path(skill_id, "/approve"), replay_safe=True)


def reject_skill(self: PiyAPIClient, skill_id: str) -> Dict[str, Any]:
    """proposed -> rejected."""
    return self._http.post(_path(skill_id, "/reject"), replay_safe=True)


def archive_skill(self: PiyAPIClient, skill_id: str) -> Dict[str, Any]:
    """approved / rejected -> archived (no longer served)."""
    return self._http.post(_path(skill_id, "/archive"), replay_safe=True)


def delete_skill(self: PiyAPIClient, skill_id: str) -> Dict[str, Any]:
    """Delete for good."""
    return self._http.delete(_path(skill_id))


def export_skills(self: PiyAPIClient, namespace: Optional[str] = None) -> Dict[str, Any]:
    """Approved skills as SKILL.md files: {namespace, count, files: [{path, namespace, name, content}]}."""
    return self._http.get("/api/v1/skills/export", params=_list_params(namespace=namespace, format="json"))


async def _apropose_skills(
    self: AsyncPiyAPIClient,
    *,
    namespace: Optional[str] = None,
    session_id: Optional[str] = None,
    transcript: Optional[Transcript] = None,
) -> Dict[str, Any]:
    return await self._make_request(
        "POST",
        "/api/v1/skills/propose",
        json=_propose_body(namespace, session_id, transcript),
        replay_safe=True,
    )


async def _alist_skills(
    self: AsyncPiyAPIClient,
    *,
    status: Optional[str] = None,
    namespace: Optional[str] = None,
    name: Optional[str] = None,
    limit: Optional[int] = None,
    offset: Optional[int] = None,
) -> Dict[str, Any]:
    return await self._make_request(
        "GET",
        "/api/v1/skills",
        params=_list_params(status=status, namespace=namespace, name=name, limit=limit, offset=offset),
    )


async def _aget_skill(self: AsyncPiyAPIClient, skill_id: str) -> Dict[str, Any]:
    return await self._make_request("GET", _path(skill_id))


async def _aupdate_skill(
    self: AsyncPiyAPIClient,
    skill_id: str,
    *,
    name: Optional[str] = None,
    description: Optional[str] = None,
    when_to_use: Optional[str] = None,
    steps: Optional[List[str]] = None,
    notes: Optional[str] = None,
) -> Dict[str, Any]:
    return await self._make_request(
        "PATCH",
        _path(skill_id),
        json=_edit_body(name=name, description=description, when_to_use=when_to_use, steps=steps, notes=notes),
    )


async def _aapprove_skill(self: AsyncPiyAPIClient, skill_id: str) -> Dict[str, Any]:
    return await self._make_request("POST", _path(skill_id, "/approve"), replay_safe=True)


async def _areject_skill(self: AsyncPiyAPIClient, skill_id: str) -> Dict[str, Any]:
    return await self._make_request("POST", _path(skill_id, "/reject"), replay_safe=True)


async def _aarchive_skill(self: AsyncPiyAPIClient, skill_id: str) -> Dict[str, Any]:
    return await self._make_request("POST", _path(skill_id, "/archive"), replay_safe=True)


async def _adelete_skill(self: AsyncPiyAPIClient, skill_id: str) -> Dict[str, Any]:
    return await self._make_request("DELETE", _path(skill_id))


async def _aexport_skills(self: AsyncPiyAPIClient, namespace: Optional[str] = None) -> Dict[str, Any]:
    return await self._make_request(
        "GET", "/api/v1/skills/export", params=_list_params(namespace=namespace, format="json")
    )


_SYNC = {
    "propose_skills": propose_skills,
    "list_skills": list_skills,
    "get_skill": get_skill,
    "update_skill": update_skill,
    "approve_skill": approve_skill,
    "reject_skill": reject_skill,
    "archive_skill": archive_skill,
    "delete_skill": delete_skill,
    "export_skills": export_skills,
}
_ASYNC = {
    "propose_skills": _apropose_skills,
    "list_skills": _alist_skills,
    "get_skill": _aget_skill,
    "update_skill": _aupdate_skill,
    "approve_skill": _aapprove_skill,
    "reject_skill": _areject_skill,
    "archive_skill": _aarchive_skill,
    "delete_skill": _adelete_skill,
    "export_skills": _aexport_skills,
}
for _name, _fn in _SYNC.items():
    _ASYNC[_name].__doc__ = _fn.__doc__
    setattr(PiyAPIClient, _name, _fn)
    setattr(AsyncPiyAPIClient, _name, _ASYNC[_name])
