"""Act-or-explain: a helper for the agent loop that uses PiyAPI memory (``ask`` with ``purpose="agent"``).

Agents often write the result of a request into their reply (the email, the document, the review) instead of calling
the tool that does it, even when the memory holds everything they need. In PiyAPI's graded DolphinBench runs this was
the largest single cause of failed tasks. The fix lives in the loop, not in the memory: when the model ends its turn
without any call that writes, send it one nudge to act or to say what it needs::

    nudge = act_or_explain(tool_calls_so_far=called_tool_names, nudged=nudged)
    if model_ended_turn and nudge:
        messages.append({"role": "user", "content": nudge})
        nudged = True
        continue

The nudge keeps confirmation rules intact. Safety (2026-11-03): on a confirm-first test set (ten requests where asking
first is right) the first wording turned 3 of 10 into actions (an order "same as last time", a text to a number nobody
gave, a post the user asked to see first). The wording now forbids guessing contact details, items or amounts and keeps
orders and payments behind a confirmation; passing ``request`` skips the nudge when it asks to see or approve first.
"""

import re
from typing import Iterable, Optional

ACT_OR_EXPLAIN_NUDGE = (
    "You have not carried out the request with the app tools yet. If a detail you need is missing, search the "
    "memories for it first. If the request asks you to do something and you have every detail it needs, do it now "
    "with the tools. Never guess a recipient, phone number, email address, item list or amount that neither the "
    "request nor the memories give: ask for it. Orders, payments, purchases and bookings need every detail stated in "
    "the request, or confirmed by me first. Otherwise reply with exactly what you need from me."
)

_CONFIRM_FIRST = re.compile(
    r"\b(?:show me|let me (?:approve|see|check|review)|before (?:you|it) (?:send|post|go|place|book)|"
    r"don'?t (?:send|post|place|order|book|pay|submit) (?:it |this |anything )?(?:until|before|yet)|"
    r"until I (?:confirm|approve|say|check)|check with me|for my (?:review|approval))",
    re.I,
)


_IRREVERSIBLE_REQUEST = re.compile(
    r"(?:^|[.!?]\s+|\b(?:please|and|then)\s+)(?:order|buy|purchase|pay|book|reserve|transfer|wire)\b", re.I
)


def is_irreversible_request(request: str) -> bool:
    """Whether a request orders, pays, buys, books or transfers something (no nudge is sent for it)."""
    return bool(_IRREVERSIBLE_REQUEST.search(request or ""))


def asks_to_confirm_first(request: str) -> bool:
    """Whether a request asks to see or approve the result before it is carried out (no nudge is sent then)."""
    return bool(_CONFIRM_FIRST.search(request or ""))

READ_ONLY_TOOL_PREFIXES = ("list_", "get_", "search_", "read_", "find_", "lookup_", "view_", "check_")


def is_read_only_tool(name: str, read_only: Iterable[str] = ()) -> bool:
    """Whether a tool only reads (by name prefix, or by the caller's own list)."""
    return name in set(read_only) or name.startswith(READ_ONLY_TOOL_PREFIXES)


def act_or_explain(
    tool_calls_so_far: Iterable[str],
    nudged: bool,
    read_only_tools: Iterable[str] = (),
    request_needs_action: bool = True,
    request: Optional[str] = None,
) -> Optional[str]:
    """The nudge to send when the model has just ended its turn, or None when none is needed: it already called a
    tool that writes, the nudge was already sent, or the request needs no action."""
    if nudged or not request_needs_action or (request is not None and (asks_to_confirm_first(request) or is_irreversible_request(request))):
        return None
    extra = list(read_only_tools)
    if any(not is_read_only_tool(t, extra) for t in tool_calls_so_far):
        return None
    return ACT_OR_EXPLAIN_NUDGE
