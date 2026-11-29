"""API tests for security hardening (auth-follow-ups §8, docs/architecture/security.md).

- Security headers: HSTS only in production; the standard helmet headers and CSP everywhere.
- CSRF defence in depth: every POST, PUT, PATCH and DELETE must be Content-Type:
  application/json, with or without a body, or it gets 415 UNSUPPORTED_MEDIA_TYPE.

The production-mode tests start a second server with NODE_ENV=production on a free port. It
gets an unreachable DATABASE_URL on purpose: production startup abandons every game in progress,
which must not touch the database the main server under test is using. /health and the headers
need no database.

See conftest.py for required environment and server settings.
"""
import os
import socket
import subprocess
import time
from pathlib import Path
from typing import Iterator

import pytest
import requests

from conftest import Api
from test_auth import assert_error

REPO_ROOT = Path(__file__).resolve().parents[2]
PROD_ORIGIN = "https://wizard.example.test"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="module")
def production_server() -> Iterator[str]:
    """Base URL of a server started with NODE_ENV=production."""
    tsx = REPO_ROOT / "node_modules" / ".bin" / "tsx"
    if not tsx.exists():
        pytest.skip("tsx is not installed (run npm install)")
    port = free_port()
    env = dict(os.environ)
    env.update(
        NODE_ENV="production",
        PORT=str(port),
        APP_ORIGIN=PROD_ORIGIN,
        # Port 1 never answers: see the module docstring.
        DATABASE_URL="postgres://nobody:nobody@127.0.0.1:1/none",
        SESSION_SECRET=env.get("SESSION_SECRET") or "security-test-secret",
        PROMETHEUS_TOKEN=env.get("PROMETHEUS_TOKEN") or "security-test-token",
    )
    proc = subprocess.Popen(
        [str(tsx), "src/index.ts"],
        cwd=str(REPO_ROOT / "server"),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    base = "http://127.0.0.1:{}".format(port)
    try:
        deadline = time.monotonic() + 60
        while True:
            if proc.poll() is not None:
                pytest.fail("production-mode server exited with code {}".format(proc.returncode))
            try:
                if requests.get(base + "/health", timeout=2).status_code == 200:
                    break
            except requests.RequestException:
                pass
            if time.monotonic() > deadline:
                pytest.fail("production-mode server did not answer /health within 60 s")
            time.sleep(0.3)
        yield base
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()


# ---------------------------------------------------------------------------
# Security headers
# ---------------------------------------------------------------------------


class TestSecurityHeaders:
    def test_hsts_in_production(self, production_server):
        for path in ("/health", "/api/v1/health"):
            r = requests.get(production_server + path, timeout=5)
            assert r.status_code == 200
            assert r.headers.get("Strict-Transport-Security") == "max-age=31536000; includeSubDomains"

    def test_production_csp_allows_the_socket_and_upgrades_requests(self, production_server):
        csp = requests.get(production_server + "/health", timeout=5).headers["Content-Security-Policy"]
        assert "connect-src 'self' wss://wizard.example.test" in csp
        assert "upgrade-insecure-requests" in csp

    def test_no_hsts_outside_production(self, api):
        r = api.get("/health")
        assert r.status_code == 200
        assert "Strict-Transport-Security" not in r.headers

    def test_standard_headers(self, api):
        h = api.get("/health").headers
        assert h.get("X-Content-Type-Options") == "nosniff"
        assert h.get("X-Frame-Options") == "DENY"
        assert h.get("Referrer-Policy") == "no-referrer"
        assert "X-Powered-By" not in h
        csp = h["Content-Security-Policy"]
        assert "default-src 'self'" in csp
        assert "script-src 'self'" in csp
        assert "frame-ancestors 'none'" in csp
        assert "upgrade-insecure-requests" not in csp


# ---------------------------------------------------------------------------
# State-changing requests must be JSON
# ---------------------------------------------------------------------------


class TestJsonOnly:
    @pytest.mark.parametrize(
        "content_type,body",
        [
            ("application/x-www-form-urlencoded", "username=someone&password=whatever-123"),
            ("multipart/form-data; boundary=x", "--x\r\nContent-Disposition: form-data; name=a\r\n\r\n1\r\n--x--\r\n"),
            ("text/plain", '{"username": "someone", "password": "whatever-123"}'),
        ],
    )
    def test_non_json_post_is_415(self, api, content_type, body):
        r = api.post("/auth/login", data=body, headers={"Content-Type": content_type})
        assert_error(r, 415, "UNSUPPORTED_MEDIA_TYPE")

    def test_bodyless_post_without_content_type_is_415(self, api, register):
        register(api)
        # A logged-in user's bodyless logout with no Content-Type (what a no-cors fetch sends).
        r = api.post("/auth/logout", headers={"Content-Type": ""})
        assert_error(r, 415, "UNSUPPORTED_MEDIA_TYPE")
        # The session survived: the same logout as JSON works.
        assert api.post("/auth/logout").status_code == 204

    @pytest.mark.parametrize(
        "method,path",
        [("PATCH", "/users/me"), ("DELETE", "/rooms/00000000-0000-4000-8000-000000000000")],
    )
    def test_other_unsafe_methods_need_json(self, api, register, method, path):
        register(api)
        r = api.request(method, path, data="displayName=x", headers={"Content-Type": "application/x-www-form-urlencoded"})
        assert_error(r, 415, "UNSUPPORTED_MEDIA_TYPE")

    def test_checked_before_authentication(self, api):
        # A forged request arrives without a session (SameSite=Strict): it is refused as 415.
        r = api.post("/rooms", data="a=1", headers={"Content-Type": "application/x-www-form-urlencoded"})
        assert_error(r, 415, "UNSUPPORTED_MEDIA_TYPE")

    def test_unknown_path_is_still_404(self, api):
        r = api.post("/no-such-route", data="a=1", headers={"Content-Type": "application/x-www-form-urlencoded"})
        assert r.status_code == 404

    def test_json_with_charset_is_accepted(self, api):
        r = api.post(
            "/auth/login",
            data='{"username": "nobody_here_x", "password": "whatever-123"}',
            headers={"Content-Type": "application/json; charset=utf-8"},
        )
        assert r.status_code == 401, r.text

    def test_get_needs_no_content_type(self, api):
        assert api.get("/health").status_code == 200
