#!/usr/bin/env python3
"""Local tests for the Clastar MCP texture-context/candidate channel.

The tests talk to tools/clastar_mcp.py over stdio (tools/list + tools/call)
and emulate the browser side over loopback HTTP. No external network, no
real project files, no commits.
"""
import http.client
import json
import os
import pathlib
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import uuid

TOOLS_DIR = pathlib.Path(__file__).resolve().parents[1]
MCP_SCRIPT = TOOLS_DIR / "clastar_mcp.py"
BRIDGE = TOOLS_DIR.parent

TEST_KEY = "K" * 48
WRONG_KEY = "W" * 48
CLIENT_A = uuid.uuid4().hex
CLIENT_B = uuid.uuid4().hex
ORIGIN = "http://127.0.0.1:5173"

CONTEXT = {
    "sourceId": "a" * 32,
    "name": "Test Texture",
    "width": 64,
    "height": 32,
    "frameWidth": 32,
    "frameHeight": 32,
    "frames": 2,
    "mcmeta": {"animation": {"frametime": 2, "frames": [0, 1]}},
    "colors": ["#112233", "#445566"],
}


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def http_json(url, method="GET", headers=None, payload=None, timeout=5.0):
    """Return (status, headers, parsed_body, raw_text)."""
    hdrs = dict(headers or {})
    data = None
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = resp.status
            resp_headers = resp.headers
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        status = exc.code
        resp_headers = exc.headers
        raw = exc.read()
    text = raw.decode("utf-8", "replace") if raw else ""
    try:
        body = json.loads(text) if text else None
    except ValueError:
        body = None
    return status, resp_headers, body, text


def raw_http(port, method, path, headers):
    """Like http_json but preserves an explicit Host header (urllib may rewrite it)."""
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        for key, value in headers.items():
            conn.putheader(key, value)
        conn.endheaders()
        resp = conn.getresponse()
        raw = resp.read()
        text = raw.decode("utf-8", "replace") if raw else ""
        try:
            body = json.loads(text) if text else None
        except ValueError:
            body = None
        return resp.status, resp.getheaders(), body, text
    finally:
        conn.close()


class McpProcess:
    def __init__(self, bridge_dir, port, pairing_key=TEST_KEY, timeout=1.2):
        env = os.environ.copy()
        env.pop("CLASTAR_MCP_PAIRING_KEY", None)
        if pairing_key is not None:
            env["CLASTAR_MCP_PAIRING_KEY"] = pairing_key
        env.update({
            "CLASTAR_DSH_BRIDGE_DIR": str(bridge_dir),
            "CLASTAR_DSH_QUEUE_PORT": str(port),
            "CLASTAR_DSH_QUEUE_PORTS": "1",
            "CLASTAR_DSH_QUEUE_TIMEOUT": str(timeout),
            "CLASTAR_DSH_QUEUE_STALE": "8",
            "CLASTAR_DSH_LEASE_SECONDS": "6",
            "CLASTAR_DSH_QUEUE_ENABLE": "1",
        })
        self.proc = subprocess.Popen(
            [sys.executable, "-u", "-I", str(MCP_SCRIPT)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
            env=env,
            cwd=str(BRIDGE),
        )
        self._lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._next_id = 0
        self._waiters = {}
        self.stderr_lines = []
        self._stdout_thread = threading.Thread(target=self._read_stdout, daemon=True)
        self._stderr_thread = threading.Thread(target=self._read_stderr, daemon=True)
        self._stdout_thread.start()
        self._stderr_thread.start()
        self.base = "http://127.0.0.1:%d" % port
        self._wait_ready()

    def _read_stdout(self):
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            msg_id = msg.get("id")
            if msg_id is None:
                continue
            with self._lock:
                slot = self._waiters.pop(msg_id, None)
            if slot is not None:
                slot["msg"] = msg
                slot["event"].set()

    def _read_stderr(self):
        for line in self.proc.stderr:
            self.stderr_lines.append(line.rstrip())
            if len(self.stderr_lines) > 200:
                del self.stderr_lines[:100]

    def _wait_ready(self):
        deadline = time.time() + 10
        while time.time() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError("MCP process exited early: %s" % "\n".join(self.stderr_lines))
            try:
                status, _, body, _ = http_json(self.base + "/api/dsh/queue/hello", timeout=0.6)
                if status == 200 and body and body.get("ok"):
                    return
            except Exception:
                pass
            time.sleep(0.05)
        raise RuntimeError("MCP queue did not become ready: %s" % "\n".join(self.stderr_lines))

    def request(self, method, params=None, timeout=10.0):
        with self._lock:
            self._next_id += 1
            msg_id = self._next_id
            slot = {"event": threading.Event(), "msg": None}
            self._waiters[msg_id] = slot
        msg = {"jsonrpc": "2.0", "id": msg_id, "method": method}
        if params is not None:
            msg["params"] = params
        with self._write_lock:
            self.proc.stdin.write(json.dumps(msg, ensure_ascii=False) + "\n")
            self.proc.stdin.flush()
        if not slot["event"].wait(timeout):
            raise TimeoutError("no MCP response for %s id=%s" % (method, msg_id))
        return slot["msg"]

    def notify(self, method, params=None):
        msg = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            msg["params"] = params
        with self._write_lock:
            self.proc.stdin.write(json.dumps(msg, ensure_ascii=False) + "\n")
            self.proc.stdin.flush()

    def initialize(self):
        resp = self.request("initialize", {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {"name": "clastar-texture-test", "version": "1"},
        })
        self.notify("notifications/initialized", {})
        return resp

    def call_tool(self, name, arguments, timeout=10.0):
        resp = self.request("tools/call", {"name": name, "arguments": arguments}, timeout=timeout)
        result = resp.get("result") or {}
        content = result.get("content") or []
        text = content[0].get("text", "") if content else ""
        try:
            payload = json.loads(text) if text else None
        except ValueError:
            payload = None
        return {
            "response": resp,
            "result": result,
            "text": text,
            "payload": payload,
            "isError": bool(result.get("isError")),
        }

    def close(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=3)
        for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            try:
                stream.close()
            except Exception:
                pass


def default_reply(job):
    op = job.get("op")
    if op == "probe":
        return {"ok": True, "result": {"online": True, "namespace": "test"}}
    if op == "get_texture_context":
        return {"ok": True, "result": dict(CONTEXT)}
    if op == "preview_texture_variants":
        return {"ok": True, "result": {"previewId": "preview-1", "count": len(job.get("args", {}).get("variants", []))}}
    return {"ok": True, "result": {}}


class BrowserPoller(threading.Thread):
    """Minimal browser-side queue client used to emulate the workshop page."""

    def __init__(self, port, key=None, client=None, scope=None, handler=None, wait_ms=150):
        super().__init__(daemon=True)
        self.base = "http://127.0.0.1:%d" % port
        self.key = key
        self.client = client
        self.scope = scope
        self.handler = handler
        self.wait_ms = wait_ms
        self.jobs = []
        self.replies = []
        self.errors = []
        self.poll_count = 0
        self._stop_event = threading.Event()
        self._jobs_lock = threading.Lock()

    def headers(self):
        headers = {"Origin": ORIGIN}
        if self.key is not None:
            headers["X-Clastar-MCP-Key"] = self.key
        if self.client is not None:
            headers["X-Clastar-MCP-Client"] = self.client
        return headers

    def run(self):
        url = self.base + "/api/dsh/queue/pending?wait=%d&max=8" % self.wait_ms
        if self.scope:
            url += "&scope=" + self.scope
        while not self._stop_event.is_set():
            try:
                status, _, body, text = http_json(url, headers=self.headers(), timeout=5)
            except Exception as exc:
                with self._jobs_lock:
                    self.errors.append(str(exc))
                break
            if status != 200:
                with self._jobs_lock:
                    self.errors.append("HTTP %s: %s" % (status, text))
                self._stop_event.wait(0.05)
                continue
            self.poll_count += 1
            jobs = (body or {}).get("jobs") or []
            for job in jobs:
                with self._jobs_lock:
                    self.jobs.append(job)
                reply = None
                try:
                    reply = self.handler(job) if self.handler else default_reply(job)
                except Exception as exc:
                    reply = {"ok": False, "code": "E_TEST", "error": str(exc)}
                if reply is None:
                    continue
                reply = dict(reply)
                reply.setdefault("id", job.get("id"))
                reply.setdefault("instanceId", (body or {}).get("instanceId"))
                try:
                    status2, _, body2, text2 = http_json(
                        self.base + "/api/dsh/queue/reply",
                        method="POST",
                        headers=dict(self.headers(), **{"Content-Type": "application/json"}),
                        payload=reply,
                        timeout=5,
                    )
                    with self._jobs_lock:
                        self.replies.append({
                            "status": status2,
                            "body": body2,
                            "text": text2,
                            "reply": reply,
                            "job": job,
                        })
                except Exception as exc:
                    with self._jobs_lock:
                        self.errors.append(str(exc))
            self._stop_event.wait(0.02)

    def stop(self):
        self._stop_event.set()
        self.join(timeout=4)

    def wait_poll(self, timeout=5.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.poll_count > 0:
                return True
            time.sleep(0.02)
        return False

    def wait_jobs(self, count=1, timeout=5.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            with self._jobs_lock:
                if len(self.jobs) >= count:
                    return True
            time.sleep(0.02)
        return False

    def snapshot_jobs(self):
        with self._jobs_lock:
            return list(self.jobs)

    def snapshot_replies(self):
        with self._jobs_lock:
            return list(self.replies)


class TextureMcpTestBase(unittest.TestCase):
    pairing_key = TEST_KEY

    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory(prefix="clastar-mcp-texture-test-")
        self.addCleanup(self.tempdir.cleanup)
        self.bridge = pathlib.Path(self.tempdir.name)
        self.port = free_port()
        self.server = McpProcess(self.bridge, self.port, pairing_key=self.pairing_key)
        self.addCleanup(self.server.close)
        self.server.initialize()
        self.base = "http://127.0.0.1:%d" % self.port

    def tool(self, name, arguments=None, timeout=10.0):
        return self.server.call_tool(name, {} if arguments is None else arguments, timeout=timeout)

    def pair(self, client=CLIENT_A, key=TEST_KEY, extra_headers=None):
        headers = {
            "Origin": ORIGIN,
            "X-Clastar-MCP-Key": key,
            "X-Clastar-MCP-Client": client,
        }
        if extra_headers:
            headers.update(extra_headers)
        return http_json(self.base + "/api/dsh/queue/hello", headers=headers)

    def pending(self, headers):
        return http_json(self.base + "/api/dsh/queue/pending?wait=0&max=8", headers=headers)

    def start_poller(self, key=TEST_KEY, client=CLIENT_A, scope="texture", handler=None):
        poller = BrowserPoller(self.port, key=key, client=client, scope=scope, handler=handler)
        poller.start()
        self.addCleanup(poller.stop)
        self.assertTrue(poller.wait_poll(), "browser poller did not poll")
        return poller

    def call_async(self, name, arguments=None, timeout=10.0):
        holder = {}

        def run():
            try:
                holder["result"] = self.tool(name, arguments, timeout=timeout)
            except Exception as exc:  # pragma: no cover - surfaced in tests
                holder["error"] = exc

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        return thread, holder

    def write_index(self, payload=None):
        data = payload if payload is not None else {"assets": [], "models": []}
        (self.bridge / "index.json").write_text(json.dumps(data), encoding="utf-8")

    def audit_files(self):
        found = []
        for name in ("pending", "reply"):
            folder = self.bridge / name
            if folder.is_dir():
                found.extend(folder.glob("*.json"))
        return found

    def queue_log(self):
        path = self.bridge / "queue.log"
        return path.read_text(encoding="utf-8") if path.is_file() else ""

    def assert_no_image_or_path(self, payload, text):
        self.assertNotIn(TEST_KEY, text)
        self.assertNotIn("data:image", text.lower())
        self.assertNotIn("iVBOR", text)
        banned = {
            "dataurl", "image", "img", "png", "base64", "pixels",
            "path", "paths", "bridgedir", "absolutepath", "relpath",
            "file", "files", "url", "src", "candidates", "variants",
        }

        def walk(value):
            if isinstance(value, dict):
                for key, item in value.items():
                    normalized = re.sub(r"[^a-z0-9]+", "", str(key).lower())
                    self.assertNotIn(normalized, banned, "unexpected field %r" % key)
                    walk(item)
            elif isinstance(value, list):
                for item in value:
                    walk(item)
            elif isinstance(value, str):
                lowered = value.strip().lower()
                self.assertFalse(lowered.startswith("data:image"), "image data leaked")
                self.assertFalse(lowered.startswith("data:"), "data URL leaked")

        walk(payload)

    def assert_texture_error(self, result, code):
        self.assertTrue(result["isError"], result)
        self.assertFalse(result["payload"].get("ok"), result["payload"])
        self.assertEqual(result["payload"].get("code"), code, result["payload"])
        self.assert_no_image_or_path(result["payload"], result["text"])


class ToolsListTests(TextureMcpTestBase):
    def test_tools_list_contains_texture_tools_and_schema_limits(self):
        resp = self.server.request("tools/list")
        tools = {tool["name"]: tool for tool in resp["result"]["tools"]}
        for name in ("list_studio_assets", "copy_asset_to_mod_dir", "clastar_probe",
                     "clastar_get_texture_context", "clastar_preview_texture_variants"):
            self.assertIn(name, tools)

        context_schema = tools["clastar_get_texture_context"]["inputSchema"]
        self.assertEqual(context_schema.get("type"), "object")
        self.assertEqual(context_schema.get("properties"), {})
        self.assertFalse(context_schema.get("additionalProperties", True))

        preview_schema = tools["clastar_preview_texture_variants"]["inputSchema"]
        self.assertEqual(preview_schema.get("required"), ["sourceId", "variants"])
        source_schema = preview_schema["properties"]["sourceId"]
        self.assertEqual(source_schema.get("minLength"), 32)
        self.assertEqual(source_schema.get("maxLength"), 32)
        self.assertEqual(source_schema.get("pattern"), "^[a-f0-9]{32}$")
        variants = preview_schema["properties"]["variants"]
        self.assertEqual(variants.get("minItems"), 1)
        self.assertEqual(variants.get("maxItems"), 4)
        item = variants["items"]
        self.assertEqual(item.get("required"), ["name", "colors"])
        colors = item["properties"]["colors"]
        self.assertEqual(colors.get("maxProperties"), 64)
        self.assertEqual(colors.get("propertyNames", {}).get("pattern"), "^#[0-9a-fA-F]{6}$")
        self.assertEqual(colors.get("additionalProperties", {}).get("pattern"), "^#[0-9a-fA-F]{6}$")


class ValidationTests(TextureMcpTestBase):
    def assert_args_error(self, result):
        self.assertTrue(result["isError"], result)
        self.assertEqual(result["payload"].get("code"), "E_ARGS", result["payload"])

    def test_get_texture_context_rejects_arguments(self):
        for arguments in ({"x": 1}, "not-an-object", [1]):
            with self.subTest(arguments=arguments):
                self.assert_args_error(self.tool("clastar_get_texture_context", arguments))
        self.assertEqual(self.audit_files(), [])

    def test_preview_rejects_bad_source_id(self):
        variants = [{"name": "A", "colors": {"#000000": "#ffffff"}}]
        cases = [
            {},
            {"sourceId": "", "variants": variants},
            {"sourceId": 7, "variants": variants},
            {"sourceId": "id", "variants": variants},
            {"sourceId": "A" * 32, "variants": variants},
            {"sourceId": "a" * 31, "variants": variants},
            {"sourceId": "a" * 33, "variants": variants},
            {"sourceId": "a" * 31 + "\x01", "variants": variants},
            {"sourceId": "a" * 32, "variants": variants, "extra": True},
        ]
        for arguments in cases:
            with self.subTest(arguments=arguments):
                self.assert_args_error(self.tool("clastar_preview_texture_variants", arguments))
        self.assertEqual(self.audit_files(), [])

    def test_preview_rejects_bad_variants_shape(self):
        one = [{"name": "A", "colors": {"#000000": "#ffffff"}}]
        cases = [
            {"sourceId": "a" * 32},
            {"sourceId": "a" * 32, "variants": "no"},
            {"sourceId": "a" * 32, "variants": []},
            {"sourceId": "a" * 32, "variants": one * 5},
            {"sourceId": "a" * 32, "variants": ["no"]},
            {"sourceId": "a" * 32, "variants": [{"name": "A", "colors": {"#000000": "#ffffff"}, "x": 1}]},
        ]
        for arguments in cases:
            with self.subTest(arguments=arguments):
                self.assert_args_error(self.tool("clastar_preview_texture_variants", arguments))
        self.assertEqual(self.audit_files(), [])

    def test_preview_rejects_bad_variant_names(self):
        cases = [
            {"name": "", "colors": {"#000000": "#ffffff"}},
            {"colors": {"#000000": "#ffffff"}},
            {"name": 3, "colors": {"#000000": "#ffffff"}},
            {"name": "x" * 81, "colors": {"#000000": "#ffffff"}},
            {"name": "bad\x02name", "colors": {"#000000": "#ffffff"}},
        ]
        for variant in cases:
            with self.subTest(variant=variant):
                self.assert_args_error(self.tool(
                    "clastar_preview_texture_variants",
                    {"sourceId": "a" * 32, "variants": [variant]},
                ))
        self.assertEqual(self.audit_files(), [])

    def test_preview_rejects_bad_colors(self):
        too_many = {"#%06x" % i: "#ffffff" for i in range(65)}
        cases = [
            {"name": "A"},
            {"name": "A", "colors": []},
            {"name": "A", "colors": {}},
            {"name": "A", "colors": too_many},
            {"name": "A", "colors": {"#fffff": "#ffffff"}},
            {"name": "A", "colors": {"#ffffff": "white"}},
            {"name": "A", "colors": {1: "#ffffff"}},
            {"name": "A", "colors": {"#AABBCC": "#111111", "#aabbcc": "#222222"}},
        ]
        for variant in cases:
            with self.subTest(variant=variant):
                self.assert_args_error(self.tool(
                    "clastar_preview_texture_variants",
                    {"sourceId": "a" * 32, "variants": [variant]},
                ))
        self.assertEqual(self.audit_files(), [])

    def test_preview_accepts_boundaries_and_normalizes_colors(self):
        variants = []
        for index in range(4):
            colors = {"#AABB%02X" % index: "#0011%02X" % index}
            for i in range(63):
                colors["#%06X" % (i + index * 100)] = "#%06X" % (i + 1)
            variants.append({"name": "V%d" % index, "colors": colors})
        result = self.tool("clastar_preview_texture_variants", {
            "sourceId": "a" * 32,
            "variants": variants,
        })
        # Validation passed; without a paired session the queue reports offline.
        self.assertTrue(result["isError"], result)
        self.assertEqual(result["payload"].get("code"), "E_PAIR_SESSION_OFFLINE", result["payload"])
        self.assert_no_image_or_path(result["payload"], result["text"])


class PairingSecurityTests(TextureMcpTestBase):
    def test_headerless_hello_only_reports_capability(self):
        status, _, body, text = http_json(self.base + "/api/dsh/queue/hello")
        self.assertEqual(status, 200)
        self.assertTrue(body.get("texturePairing"))
        self.assertFalse(body.get("paired"))
        self.assertRegex(body.get("instanceId", ""), r"^[0-9a-f]{32}$")
        self.assertNotIn("textureSessionActive", body)
        self.assertIn("get_texture_context", body.get("textureOps", []))
        self.assertIn("preview_texture_variants", body.get("textureOps", []))
        self.assertNotIn(TEST_KEY, text)

    def test_wrong_key_never_downgrades(self):
        keyed = {
            "Origin": ORIGIN,
            "X-Clastar-MCP-Key": WRONG_KEY,
            "X-Clastar-MCP-Client": CLIENT_A,
        }
        status, _, body, text = http_json(self.base + "/api/dsh/queue/hello", headers=keyed)
        self.assertEqual(status, 403)
        self.assertEqual(body.get("code"), "E_PAIR_KEY")
        self.assertNotIn(WRONG_KEY, text)
        self.assertNotIn(TEST_KEY, text)

        status, _, body, text = http_json(
            self.base + "/api/dsh/queue/pending?wait=0", headers=keyed)
        self.assertEqual(status, 403)
        self.assertEqual(body.get("code"), "E_PAIR_KEY")

        status, _, body, text = http_json(
            self.base + "/api/dsh/queue/reply",
            method="POST",
            headers=dict(keyed, **{"Content-Type": "application/json"}),
            payload={"id": "x", "ok": True},
        )
        self.assertEqual(status, 403)
        self.assertEqual(body.get("code"), "E_PAIR_KEY")

    def test_keyed_hello_requires_client_origin_and_loopback_host(self):
        key_headers = {
            "Origin": ORIGIN,
            "X-Clastar-MCP-Key": TEST_KEY,
        }
        status, _, body, _ = http_json(self.base + "/api/dsh/queue/hello", headers=key_headers)
        self.assertEqual(status, 400)
        self.assertEqual(body.get("code"), "E_PAIR_CLIENT")

        status, _, body, _ = http_json(self.base + "/api/dsh/queue/hello", headers={
            "X-Clastar-MCP-Key": TEST_KEY,
            "X-Clastar-MCP-Client": CLIENT_A,
        })
        self.assertEqual(status, 403)
        self.assertEqual(body.get("code"), "E_PAIR_ORIGIN")

        for origin in ("null", "http://127.0.0.1.evil.example:5173"):
            with self.subTest(origin=origin):
                status, _, body, _ = http_json(self.base + "/api/dsh/queue/hello", headers={
                    "Origin": origin,
                    "X-Clastar-MCP-Key": TEST_KEY,
                    "X-Clastar-MCP-Client": CLIENT_A,
                })
                self.assertEqual(status, 403)
                self.assertEqual(body.get("code"), "E_PAIR_ORIGIN")

        status, _, body, _ = raw_http(self.port, "GET", "/api/dsh/queue/hello", {
            "Host": "evil.example:9999",
            "Origin": ORIGIN,
            "X-Clastar-MCP-Key": TEST_KEY,
            "X-Clastar-MCP-Client": CLIENT_A,
        })
        self.assertEqual(status, 403)
        self.assertEqual(body.get("code"), "E_PAIR_HOST")

        for origin in ("http://localhost:5173", "http://tauri.localhost"):
            with self.subTest(origin=origin):
                status, _, body, _ = http_json(self.base + "/api/dsh/queue/hello", headers={
                    "Origin": origin,
                    "X-Clastar-MCP-Key": TEST_KEY,
                    "X-Clastar-MCP-Client": CLIENT_A,
                })
                self.assertEqual(status, 200)
                self.assertTrue(body.get("paired"))

        status, _, body, text = self.pair()
        self.assertEqual(status, 200)
        self.assertTrue(body.get("paired"))
        self.assertTrue(body.get("textureSessionActive"))
        self.assertRegex(body.get("instanceId", ""), r"^[0-9a-f]{32}$")
        self.assertNotIn(TEST_KEY, text)

    def test_single_page_lease_conflict_and_release(self):
        status, _, body, _ = self.pair(CLIENT_A)
        self.assertEqual(status, 200)
        self.assertTrue(body.get("paired"))

        status, _, body, _ = self.pair(CLIENT_B)
        self.assertEqual(status, 409)
        self.assertEqual(body.get("code"), "E_PAIR_LEASE_CONFLICT")
        self.assertIn("retryAfterSeconds", body)

        status, _, body, _ = self.pending({
            "Origin": ORIGIN,
            "X-Clastar-MCP-Key": TEST_KEY,
            "X-Clastar-MCP-Client": CLIENT_B,
        })
        self.assertEqual(status, 409)
        self.assertEqual(body.get("code"), "E_PAIR_LEASE_CONFLICT")

        status, _, body, _ = http_json(
            self.base + "/api/dsh/queue/hello?release=1",
            headers={
                "Origin": ORIGIN,
                "X-Clastar-MCP-Key": TEST_KEY,
                "X-Clastar-MCP-Client": CLIENT_A,
            },
        )
        self.assertEqual(status, 200)
        self.assertTrue(body.get("released"))
        self.assertNotIn("textureSessionActive", body)

        status, _, body, _ = self.pair(CLIENT_B)
        self.assertEqual(status, 200)
        self.assertEqual(body.get("paired"), True)

    def test_cors_allows_pairing_headers_and_no_store(self):
        status, headers, _, _ = http_json(
            self.base + "/api/dsh/queue/hello",
            method="OPTIONS",
            headers={
                "Origin": ORIGIN,
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "x-clastar-mcp-key,x-clastar-mcp-client",
            },
        )
        self.assertEqual(status, 204)
        allow = headers.get("Access-Control-Allow-Headers", "")
        self.assertIn("X-Clastar-MCP-Key", allow)
        self.assertIn("X-Clastar-MCP-Client", allow)
        self.assertEqual(headers.get("Cache-Control"), "no-store")

    def test_pending_scope_rules(self):
        status, _, body, _ = http_json(self.base + "/api/dsh/queue/pending?wait=0&scope=texture")
        self.assertEqual(status, 403)
        self.assertEqual(body.get("code"), "E_PAIR_REQUIRED")

        status, _, body, _ = http_json(self.base + "/api/dsh/queue/pending?wait=0&scope=all")
        self.assertEqual(status, 403)
        self.assertEqual(body.get("code"), "E_PAIR_REQUIRED")

        status, _, body, _ = http_json(self.base + "/api/dsh/queue/pending?wait=0")
        self.assertEqual(status, 200)
        self.assertEqual(body.get("scope"), "legacy")
        self.assertFalse(body.get("paired"))

        status, _, body, _ = http_json(self.base + "/api/dsh/queue/pending?wait=0&scope=bogus")
        self.assertEqual(status, 400)
        self.assertEqual(body.get("code"), "E_SCOPE")

        self.assertEqual(self.pair(CLIENT_A)[0], 200)
        keyed = {
            "Origin": ORIGIN,
            "X-Clastar-MCP-Key": TEST_KEY,
            "X-Clastar-MCP-Client": CLIENT_A,
        }
        status, _, body, _ = http_json(
            self.base + "/api/dsh/queue/pending?wait=0&scope=bogus", headers=keyed)
        self.assertEqual(status, 400)
        self.assertEqual(body.get("code"), "E_SCOPE")

        status, _, body, _ = http_json(
            self.base + "/api/dsh/queue/pending?wait=0&scope=texture", headers=keyed)
        self.assertEqual(status, 200)
        self.assertEqual(body.get("scope"), "texture")
        self.assertTrue(body.get("paired"))

    def test_unkeyed_pending_never_receives_texture_jobs(self):
        self.assertEqual(self.pair(CLIENT_A)[0], 200)
        paired = self.start_poller(scope="texture")
        paired.stop()

        legacy = self.start_poller(key=None, client=None, scope=None)
        result = self.tool("clastar_get_texture_context", {})
        self.assertEqual(result["payload"].get("code"), "E_TIMEOUT", result["payload"])
        self.assertEqual(legacy.snapshot_jobs(), [])
        self.assertEqual(self.audit_files(), [])

    def test_unpaired_reply_cannot_complete_texture_job(self):
        self.assertEqual(self.pair(CLIENT_A)[0], 200)
        gate = threading.Event()

        def handler(job):
            gate.wait(3)
            return {"ok": True, "result": dict(CONTEXT)}

        poller = self.start_poller(scope="texture", handler=handler)
        thread, holder = self.call_async("clastar_get_texture_context", {})
        self.assertTrue(poller.wait_jobs(1), poller.errors)
        job = poller.snapshot_jobs()[0]
        self.assertEqual(job.get("op"), "get_texture_context")

        status, _, body, _ = http_json(
            self.base + "/api/dsh/queue/reply",
            method="POST",
            headers={"Origin": ORIGIN, "Content-Type": "application/json"},
            payload={"id": job["id"], "ok": True, "result": dict(CONTEXT)},
        )
        self.assertEqual(status, 403)
        self.assertEqual(body.get("code"), "E_PAIR_REQUIRED")
        time.sleep(0.15)
        self.assertNotIn("result", holder)
        self.assertNotIn("error", holder)

        gate.set()
        thread.join(timeout=5)
        self.assertIn("result", holder)
        self.assertTrue(holder["result"]["payload"].get("ok"), holder["result"]["payload"])
        self.assert_no_image_or_path(holder["result"]["payload"], holder["result"]["text"])

    def test_release_cancels_inflight_texture_job_immediately(self):
        self.assertEqual(self.pair(CLIENT_A)[0], 200)
        gate = threading.Event()

        def handler(job):
            gate.wait(5)
            return {"ok": True, "result": dict(CONTEXT)}

        poller = self.start_poller(scope="texture", handler=handler)
        thread, holder = self.call_async("clastar_get_texture_context", {})
        self.assertTrue(poller.wait_jobs(1), poller.errors)

        started = time.time()
        status, _, body, _ = http_json(
            self.base + "/api/dsh/queue/hello?release=1",
            headers={
                "Origin": ORIGIN,
                "X-Clastar-MCP-Key": TEST_KEY,
                "X-Clastar-MCP-Client": CLIENT_A,
            },
        )
        self.assertEqual(status, 200)
        self.assertTrue(body.get("released"))
        thread.join(timeout=2)
        self.assertLess(time.time() - started, 1.0)
        self.assertIn("result", holder)
        self.assert_texture_error(holder["result"], "E_PAIR_SESSION_RELEASED")
        gate.set()

    def test_timeout_then_expired_reply_code(self):
        self.assertEqual(self.pair(CLIENT_A)[0], 200)
        poller = self.start_poller(scope="texture", handler=lambda job: None)
        result = self.tool("clastar_get_texture_context", {})
        self.assertEqual(result["payload"].get("code"), "E_TIMEOUT", result["payload"])
        self.assertTrue(poller.wait_jobs(1), poller.errors)
        job = poller.snapshot_jobs()[0]

        status, _, body, text = http_json(
            self.base + "/api/dsh/queue/reply",
            method="POST",
            headers={
                "Origin": ORIGIN,
                "X-Clastar-MCP-Key": TEST_KEY,
                "X-Clastar-MCP-Client": CLIENT_A,
                "Content-Type": "application/json",
            },
            payload={
                "id": job["id"],
                "ok": True,
                "result": dict(CONTEXT),
                "instanceId": self.pair(CLIENT_A)[2].get("instanceId"),
            },
        )
        self.assertEqual(status, 409)
        self.assertEqual(body.get("code"), "E_JOB_EXPIRED")
        self.assertTrue(body.get("keepSession"))
        self.assertNotIn(TEST_KEY, text)
        self.assertEqual(self.audit_files(), [])

    def test_instance_mismatch_and_unknown_job(self):
        self.assertEqual(self.pair(CLIENT_A)[0], 200)
        headers = {
            "Origin": ORIGIN,
            "X-Clastar-MCP-Key": TEST_KEY,
            "X-Clastar-MCP-Client": CLIENT_A,
            "Content-Type": "application/json",
        }
        status, _, body, _ = http_json(
            self.base + "/api/dsh/queue/reply",
            method="POST",
            headers=headers,
            payload={"id": "0" * 32, "ok": True, "instanceId": "0" * 32},
        )
        self.assertEqual(status, 409)
        self.assertEqual(body.get("code"), "E_INSTANCE_MISMATCH")

        instance_id = self.pair(CLIENT_A)[2].get("instanceId")
        status, _, body, _ = http_json(
            self.base + "/api/dsh/queue/reply",
            method="POST",
            headers=headers,
            payload={"id": "1" * 32, "ok": True, "instanceId": instance_id},
        )
        self.assertEqual(status, 409)
        self.assertEqual(body.get("code"), "E_JOB_UNKNOWN")

    def test_paired_scope_all_can_handle_legacy_and_texture(self):
        self.assertEqual(self.pair(CLIENT_A)[0], 200)
        poller = self.start_poller(scope="all")
        probe = self.tool("clastar_probe", {})
        self.assertEqual(probe["payload"].get("ok"), True, probe["payload"])
        context = self.tool("clastar_get_texture_context", {})
        self.assertEqual(context["payload"].get("ok"), True, context["payload"])
        ops = [job.get("op") for job in poller.snapshot_jobs()]
        self.assertIn("probe", ops)
        self.assertIn("get_texture_context", ops)

    def test_legacy_channel_still_works_with_pairing_configured(self):
        poller = self.start_poller(key=None, client=None, scope=None)
        probe = self.tool("clastar_probe", {})
        self.assertEqual(probe["payload"].get("ok"), True, probe["payload"])
        self.assertIn("probe", [job.get("op") for job in poller.snapshot_jobs()])

    def test_stale_long_poll_does_not_steal_new_window_texture_job(self):
        self.assertEqual(self.pair(CLIENT_A)[0], 200)
        old = {}
        started = time.time()

        def old_poll():
            old["response"] = http_json(
                self.base + "/api/dsh/queue/pending?wait=3000&scope=texture",
                headers={
                    "Origin": ORIGIN,
                    "X-Clastar-MCP-Key": TEST_KEY,
                    "X-Clastar-MCP-Client": CLIENT_A,
                },
                timeout=6,
            )

        old_thread = threading.Thread(target=old_poll, daemon=True)
        old_thread.start()
        deadline = time.time() + 3
        while time.time() < deadline:
            status, _, state, _ = http_json(self.base + "/api/dsh/queue/state")
            if status == 200 and (state.get("queue", {}).get("lastPairedPollAt") or 0) >= started:
                break
            time.sleep(0.02)
        else:
            self.fail("old paired long-poll did not enter next_jobs")

        # Release the old window while its long-poll is still suspended.
        status, _, body, _ = http_json(
            self.base + "/api/dsh/queue/hello?release=1",
            headers={
                "Origin": ORIGIN,
                "X-Clastar-MCP-Key": TEST_KEY,
                "X-Clastar-MCP-Client": CLIENT_A,
            },
        )
        self.assertEqual(status, 200)
        self.assertTrue(body.get("released"))

        self.assertEqual(self.pair(CLIENT_B)[0], 200)
        new_poller = self.start_poller(client=CLIENT_B, scope="texture")
        result = self.tool("clastar_get_texture_context", {})
        self.assertEqual(result["payload"].get("ok"), True, result["payload"])

        old_thread.join(timeout=2)
        self.assertFalse(old_thread.is_alive(), "stale long-poll did not return")
        status, _, old_body, _ = old["response"]
        self.assertEqual(status, 200)
        self.assertEqual(old_body.get("jobs"), [])
        new_ops = [job.get("op") for job in new_poller.snapshot_jobs()]
        self.assertIn("get_texture_context", new_ops)


class TextureToolSuccessTests(TextureMcpTestBase):
    def test_context_success_is_lightweight(self):
        self.assertEqual(self.pair(CLIENT_A)[0], 200)
        context = dict(CONTEXT)
        context.update({
            "path": "C:/secret/texture.png",
            "bridgeDir": "C:/secret/bridge",
            "dataUrl": "data:image/png;base64,iVBORw0KGgo=",
            "mcmeta": {"animation": {"frametime": 2, "frames": [0, 1], "path": "secret.mcmeta"}},
            "extra": "x" * 5000,
        })
        observed = {}

        def handler(job):
            observed["job"] = job
            return {"ok": True, "result": context}

        poller = self.start_poller(scope="texture", handler=handler)
        result = self.tool("clastar_get_texture_context", {})
        self.assertFalse(result["isError"], result["payload"])
        payload = result["payload"]
        self.assertTrue(payload.get("ok"))
        self.assertEqual(payload.get("sourceId"), "a" * 32)
        self.assertEqual(payload.get("name"), "Test Texture")
        self.assertEqual(payload.get("width"), 64)
        self.assertEqual(payload.get("height"), 32)
        self.assertEqual(payload.get("frameWidth"), 32)
        self.assertEqual(payload.get("frameHeight"), 32)
        self.assertEqual(payload.get("frames"), 2)
        self.assertEqual(payload.get("colors"), ["#112233", "#445566"])
        self.assertEqual(payload.get("mcmeta", {}).get("animation", {}).get("frametime"), 2)
        self.assertTrue(payload.get("fieldsOmitted"))
        self.assertNotIn("bridgeDir", payload)
        self.assert_no_image_or_path(payload, result["text"])
        self.assertEqual(observed["job"].get("op"), "get_texture_context")
        self.assertEqual(observed["job"].get("args"), {})
        self.assertEqual(self.audit_files(), [])
        log = self.queue_log()
        self.assertNotIn("a" * 32, log)
        self.assertNotIn("#112233", log)

    def test_preview_success_contract_and_args(self):
        self.assertEqual(self.pair(CLIENT_A)[0], 200)
        observed = {}

        def handler(job):
            observed["job"] = job
            return {
                "ok": True,
                "result": {
                    "previewId": "preview-9",
                    "count": 2,
                    "candidates": [{"name": "A", "path": "secret"}],
                    "variants": [{"name": "A"}],
                    "path": "secret.png",
                    "bridgeDir": "secret-bridge",
                    "dataUrl": "data:image/png;base64,iVBORw0KGgo=",
                },
            }

        poller = self.start_poller(scope="texture", handler=handler)
        result = self.tool("clastar_preview_texture_variants", {
            "sourceId": "a" * 32,
            "variants": [
                {"name": "Day", "colors": {"#AABBCC": "#001122", "#FFFFFF": "#000000"}},
                {"name": "Night", "colors": {"#112233": "#445566"}},
            ],
        })
        self.assertFalse(result["isError"], result["payload"])
        payload = result["payload"]
        self.assertTrue(payload.get("ok"))
        self.assertEqual(payload.get("previewId"), "preview-9")
        self.assertEqual(payload.get("count"), 2)
        self.assertTrue(payload.get("fieldsOmitted"))
        self.assertNotIn("sourceId", payload)
        self.assert_no_image_or_path(payload, result["text"])

        job = observed["job"]
        self.assertEqual(job.get("op"), "preview_texture_variants")
        self.assertEqual(job.get("args"), {
            "sourceId": "a" * 32,
            "variants": [
                {"name": "Day", "colors": {"#aabbcc": "#001122", "#ffffff": "#000000"}},
                {"name": "Night", "colors": {"#112233": "#445566"}},
            ],
        })
        self.assertNotIn("X-Clastar-MCP-Key", json.dumps(job.get("args")))
        self.assertNotIn(TEST_KEY, json.dumps(job.get("args")))
        self.assertEqual(self.audit_files(), [])
        log = self.queue_log()
        self.assertNotIn("#aabbcc", log)
        self.assertNotIn("a" * 32, log)

    def test_browser_error_is_propagated_without_leaking_data(self):
        self.assertEqual(self.pair(CLIENT_A)[0], 200)

        def handler(job):
            return {"ok": False, "code": "PW_MCP_NO_CANVAS", "error": "当前没有打开纹理画布。"}

        self.start_poller(scope="texture", handler=handler)
        result = self.tool("clastar_get_texture_context", {})
        self.assertTrue(result["isError"])
        self.assertEqual(result["payload"].get("code"), "PW_MCP_NO_CANVAS", result["payload"])
        self.assert_no_image_or_path(result["payload"], result["text"])

    def test_oversized_context_result_is_rejected(self):
        self.assertEqual(self.pair(CLIENT_A)[0], 200)
        context = dict(CONTEXT)
        context["colors"] = ["#000000"] * 513

        self.start_poller(scope="texture", handler=lambda job: {"ok": True, "result": context})
        result = self.tool("clastar_get_texture_context", {})
        self.assert_texture_error(result, "E_RESULT")

    def test_offline_texture_session_reports_clear_code(self):
        result = self.tool("clastar_get_texture_context", {})
        self.assert_texture_error(result, "E_PAIR_SESSION_OFFLINE")
        self.assertTrue(result["payload"].get("paired"))


class UnpairedTextureTests(TextureMcpTestBase):
    pairing_key = None

    def test_unconfigured_pairing_blocks_texture_tools_but_not_legacy(self):
        status, _, body, _ = http_json(self.base + "/api/dsh/queue/hello")
        self.assertEqual(status, 200)
        self.assertFalse(body.get("texturePairing"))

        result = self.tool("clastar_get_texture_context", {})
        self.assert_texture_error(result, "E_PAIR_UNCONFIGURED")
        self.assertFalse(result["payload"].get("paired"))

        preview = self.tool("clastar_preview_texture_variants", {
            "sourceId": "a" * 32,
            "variants": [{"name": "A", "colors": {"#000000": "#ffffff"}}],
        })
        self.assert_texture_error(preview, "E_PAIR_UNCONFIGURED")

        self.write_index()
        legacy = self.tool("list_studio_assets", {})
        self.assertFalse(legacy["isError"], legacy["payload"])
        self.assertTrue(legacy["payload"].get("ok"))
        self.assertNotIn(TEST_KEY, legacy["text"])


class InvalidPairingKeyTests(TextureMcpTestBase):
    pairing_key = "too-short"

    def test_invalid_key_is_treated_as_unpaired_without_downgrade(self):
        status, _, body, _ = http_json(self.base + "/api/dsh/queue/hello")
        self.assertEqual(status, 200)
        self.assertFalse(body.get("texturePairing"))

        result = self.tool("clastar_get_texture_context", {})
        self.assert_texture_error(result, "E_PAIR_UNCONFIGURED")

        status, _, body, _ = http_json(self.base + "/api/dsh/queue/hello", headers={
            "Origin": ORIGIN,
            "X-Clastar-MCP-Key": TEST_KEY,
            "X-Clastar-MCP-Client": CLIENT_A,
        })
        self.assertEqual(status, 403)
        self.assertEqual(body.get("code"), "E_PAIR_DISABLED")

        self.write_index()
        legacy = self.tool("list_studio_assets", {})
        self.assertFalse(legacy["isError"], legacy["payload"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
