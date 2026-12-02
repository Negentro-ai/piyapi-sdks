import pytest
from fake_piyapi import API_KEY, FakePiyAPI

from piyapi_langgraph import PiyAPIStore


@pytest.fixture
def server() -> FakePiyAPI:
    return FakePiyAPI()


@pytest.fixture
def store(server: FakePiyAPI):
    s = PiyAPIStore(api_key=API_KEY, base_url="https://api.test", namespace="lg-test", transport=server.transport)
    yield s
    s.close()


@pytest.fixture
async def astore(server: FakePiyAPI):
    s = PiyAPIStore(api_key=API_KEY, base_url="https://api.test", namespace="lg-test", async_transport=server.transport)
    yield s
    await s.aclose()
