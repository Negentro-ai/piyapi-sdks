"""
The short connect limit (3 Dec 2026, see DEFAULT_CONNECT_TIMEOUT in _wire.py): opening a connection gets 3 s by default
while sending and reading keep the full timeout, on every path (client default, per-call timeouts such as /ask's 120 s,
streams), so an address of the host that drops connection attempts is left for the next one within seconds.
"""

import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch

import httpx
import pytest

from piyapi_memory import AsyncPiyAPIClient, PiyAPIClient
from piyapi_memory._stream import _timeout
from piyapi_memory._wire import DEFAULT_CONNECT_TIMEOUT, request_timeout


def test_default_is_three_seconds_to_connect_and_the_full_timeout_for_the_rest():
    assert DEFAULT_CONNECT_TIMEOUT == 3.0
    t = PiyAPIClient(api_key="k")._http._client.timeout
    assert (t.connect, t.read, t.write, t.pool) == (3.0, 30.0, 30.0, 30.0)
    t = AsyncPiyAPIClient(api_key="k")._get_client().timeout
    assert (t.connect, t.read, t.write, t.pool) == (3.0, 30.0, 30.0, 30.0)


def test_connect_timeout_is_configurable_and_never_longer_than_timeout():
    assert PiyAPIClient(api_key="k", connect_timeout=1.5)._http._client.timeout.connect == 1.5
    assert PiyAPIClient(api_key="k", timeout=2.0)._http._client.timeout.connect == 2.0
    # None: connect under the whole timeout, as before 3 Dec
    t = PiyAPIClient(api_key="k", connect_timeout=None)._http._client.timeout
    assert (t.connect, t.read) == (30.0, 30.0)
    assert AsyncPiyAPIClient(api_key="k", connect_timeout=None)._get_client().timeout.connect == 30.0


def test_per_call_and_stream_timeouts_keep_the_connect_limit():
    assert request_timeout(120.0).connect == 3.0 and request_timeout(120.0).read == 120.0
    assert request_timeout(None).connect == 3.0 and request_timeout(None).read is None
    s = _timeout(30.0, 120.0, 3.0)
    assert (s.connect, s.read, s.write) == (3.0, 120.0, 30.0)
    assert _timeout(30.0, None).connect == 30.0  # an old caller without the limit keeps its behaviour


class _Ok(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        body = b'{"status":"ok"}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: object) -> None:
        pass


@pytest.fixture
def two_address_host():
    """api.test resolves to a black-hole address first (TEST-NET-1, nothing answers) and a live local server second,
    the shape of the 3 Dec edge failure."""
    server = HTTPServer(("127.0.0.1", 0), _Ok)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    real = socket.getaddrinfo

    def fake(host, *args, **kwargs):
        if host == "api.test":
            return [
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.0.2.1", port)),
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port)),
            ]
        return real(host, *args, **kwargs)

    with patch("socket.getaddrinfo", fake):
        yield f"http://api.test:{port}"
    server.shutdown()


def test_a_dead_first_address_costs_the_connect_limit_not_the_request_timeout(two_address_host):
    with httpx.Client(timeout=request_timeout(20.0, 0.5)) as c:
        t0 = time.monotonic()
        r = c.get(two_address_host + "/health")
        took = time.monotonic() - t0
    assert r.status_code == 200
    assert took < 5.0  # the dead address is left after 0.5 s (or at once where the network refuses it)
