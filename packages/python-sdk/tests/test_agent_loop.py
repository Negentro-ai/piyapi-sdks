from piyapi_memory.agent_loop import ACT_OR_EXPLAIN_NUDGE, act_or_explain, asks_to_confirm_first, is_irreversible_request, is_read_only_tool


def test_nudges_once_after_only_reading():
    assert act_or_explain([], nudged=False) == ACT_OR_EXPLAIN_NUDGE
    assert act_or_explain(["get_pr", "search_memories"], nudged=False) == ACT_OR_EXPLAIN_NUDGE
    assert act_or_explain([], nudged=True) is None


def test_no_nudge_after_a_write_or_for_a_question():
    assert act_or_explain(["get_pr", "review_pr"], nudged=False) is None
    assert act_or_explain([], nudged=False, request_needs_action=False) is None


def test_caller_listed_read_only_tools():
    assert not is_read_only_tool("fetch_inbox")
    assert is_read_only_tool("fetch_inbox", ["fetch_inbox"])
    assert act_or_explain(["fetch_inbox"], nudged=False, read_only_tools=["fetch_inbox"]) == ACT_OR_EXPLAIN_NUDGE


def test_keeps_confirmations_and_forbids_guessing():
    assert "Never guess a recipient" in ACT_OR_EXPLAIN_NUDGE
    assert "confirmed by me first" in ACT_OR_EXPLAIN_NUDGE


def test_no_nudge_when_the_request_asks_to_confirm_first():
    request = "Prepare a summary for #ops. Let me approve the wording before you post it."
    assert asks_to_confirm_first(request)
    assert act_or_explain([], nudged=False, request=request) is None
    assert not asks_to_confirm_first("Email the vendor the new schedule.")
    assert act_or_explain([], nudged=False, request="Email the vendor.") == ACT_OR_EXPLAIN_NUDGE


def test_no_nudge_for_an_order_or_payment_request():
    assert is_irreversible_request("Order lunch for today's offsite, same as last time.")
    assert not is_irreversible_request("Email finance the note on the payment.")
    assert act_or_explain([], nudged=False, request="Please pay the AWS invoice.") is None
