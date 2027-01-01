"""Black-box harness: runs the compiled opencode2api binary against a mock upstream.

Standard library only. The binary is taken from $OPENCODE2API_BIN.
"""
import http.client
import json
import os
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BIN = os.environ.get("OPENCODE2API_BIN", "opencode2api")
EXPECTED_VERSION = os.environ.get("OPENCODE2API_VERSION", "test")


_used_ports = set()


def free_port():
    # Stay below the ephemeral range: a port from bind(0) can be taken by an outgoing
    # connection of the gateway before it binds its listener ("address already in use").
    import random
    while True:
        port = random.randint(12000, 30000)
        if port in _used_ports:
            continue
        with socket.socket() as s:
            try:
                s.bind(("127.0.0.1", port))
            except OSError:
                continue
        _used_ports.add(port)
        return port


def chat_json(model="mock-model", content="hello"):
    return {
        "id": "c1", "object": "chat.completion", "created": 1, "model": model,
        "choices": [{"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
    }


def chat_sse(model="mock-model", parts=("Hel", "lo", "!")):
    frames = []
    for i, p in enumerate(parts):
        delta = {"content": p}
        if i == 0:
            delta["role"] = "assistant"
        frames.append({"id": "c1", "object": "chat.completion.chunk", "created": 1, "model": model,
                       "choices": [{"index": 0, "delta": delta, "finish_reason": None}]})
    frames.append({"id": "c1", "object": "chat.completion.chunk", "created": 1, "model": model,
                   "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                   "usage": {"prompt_tokens": 3, "completion_tokens": len(parts), "total_tokens": 3 + len(parts)}})
    return ["data: " + json.dumps(f) + "\n\n" for f in frames] + ["data: [DONE]\n\n"]


class Mock:
    """Scriptable upstream. `script(rec)` may return a dict spec or None for the default.

    Spec keys: status, json, sse (list of raw frames), delay, drop_after (close the
    socket after N sse frames), headers.
    """

    def __init__(self, script=None, host="127.0.0.1"):
        self.script = script
        self.requests = []
        self.lock = threading.Lock()
        self.port = 0
        mock = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def _serve(self):
                n = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(n) if n else b""
                try:
                    body = json.loads(raw) if raw else None
                except ValueError:
                    body = None
                rec = {"method": self.command, "path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()},
                       "body": body, "raw": raw, "key": (self.headers.get("authorization") or "").replace("Bearer ", "")}
                with mock.lock:
                    mock.requests.append(rec)
                spec = mock.script(rec) if mock.script else None
                if spec is None:
                    spec = mock.default(rec)
                self._send(spec)

            do_GET = do_POST = _serve

            def _send(self, spec):
                if spec.get("delay"):
                    time.sleep(spec["delay"])
                status = spec.get("status", 200)
                extra = spec.get("headers", {})
                if "sse" in spec:
                    self.send_response(status)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Cache-Control", "no-cache")
                    self.send_header("Transfer-Encoding", "chunked")
                    for k, v in extra.items():
                        self.send_header(k, v)
                    self.end_headers()
                    for i, frame in enumerate(spec["sse"]):
                        if spec.get("drop_after") is not None and i >= spec["drop_after"]:
                            self.connection.shutdown(socket.SHUT_RDWR)
                            self.close_connection = True
                            return
                        data = frame.encode()
                        self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))
                        self.wfile.flush()
                        if spec.get("frame_delay"):
                            time.sleep(spec["frame_delay"])
                    self.wfile.write(b"0\r\n\r\n")
                    return
                if spec.get("stall_body"):
                    # headers + a few body bytes, then silence (an upstream that wedges mid-error-body)
                    self.send_response(status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", "100000")
                    self.end_headers()
                    self.wfile.write(b'{"error":')
                    self.wfile.flush()
                    time.sleep(spec["stall_body"])
                    self.close_connection = True
                    return
                data = json.dumps(spec.get("json", {})).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                for k, v in extra.items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(data)

        class Server(ThreadingHTTPServer):
            def handle_error(self, request, client_address):
                pass  # clients (the gateway) legitimately abort connections

        # Let the kernel pick the port at bind time: probing a port first and binding it later
        # races with other listeners (and, behind WSL's localhost relay, poisons the port).
        self.server = Server((host, 0), Handler)
        self.port = self.server.server_address[1]
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def default(self, rec):
        if rec["method"] == "GET" and rec["path"].endswith("/v1/models"):
            return {"json": {"object": "list", "data": [{"id": m, "object": "model"} for m in ("mock-model", "other-model")]}}
        body = rec["body"] or {}
        model = body.get("model", "mock-model")
        if body.get("stream"):
            return {"sse": chat_sse(model)}
        return {"json": chat_json(model)}

    def posts(self):
        with self.lock:
            return [r for r in self.requests if r["method"] == "POST"]

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class Resp:
    def __init__(self, status, headers, body):
        self.status, self.headers, self.body = status, headers, body

    def json(self):
        return json.loads(self.body)

    @property
    def text(self):
        return self.body.decode("utf-8", "replace")


def http_request(addr, method, path, headers=None, body=None, timeout=15):
    host, port = addr.split(":")
    conn = http.client.HTTPConnection(host, int(port), timeout=timeout)
    h = dict(headers or {})
    data = None
    if body is not None:
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        h.setdefault("Content-Type", "application/json")
    conn.request(method, path, data, h)
    r = conn.getresponse()
    out = Resp(r.status, {k.lower(): v for k, v in r.getheaders()}, r.read())
    conn.close()
    return out


class Gateway:
    def __init__(self, mock=None, config=None, zen_keys=("zk-primary",), server_keys=("sk-test",), raw_config=None, workdir=None, args=()):
        self.args = list(args)
        self.mock = mock
        self.dir = workdir or tempfile.mkdtemp(prefix="o2a-")
        self.owns_dir = workdir is None
        self.api_port, self.web_port = free_port(), free_port()
        self.api = f"127.0.0.1:{self.api_port}"
        self.web = f"127.0.0.1:{self.web_port}"
        self.config_path = os.path.join(self.dir, "config.json")
        self.log_path = os.path.join(self.dir, "stdout.log")
        self.proc = None
        self.csrf = None
        self.cookie = None
        self.admin_user, self.admin_pass = "admin", "admin-pass-12345"
        if raw_config is not None:
            self.raw_config = raw_config
        else:
            cfg = {
                "listen": self.api, "server_keys": list(server_keys), "zen_keys": list(zen_keys), "prefer": "zen",
                "keys_direct": True,
                "upstream": {"zen": f"http://127.0.0.1:{mock.port}/zen", "go": f"http://127.0.0.1:{mock.port}/zen/go"} if mock else {},
                "retry": {"max_attempts": 3, "timeout_seconds": 20},
                # A protocol override is the supported way to serve a model that the live
                # OpenCode capability catalog (a fixed https URL) does not describe.
                "models": {"protocols": {"mock-model": "chat", "other-model": "chat", "bad": "chat"}},
                "webui": {"enabled": True, "listen": self.web, "username": self.admin_user, "password": self.admin_pass},
            }
            for k, v in (config or {}).items():
                if isinstance(v, dict) and isinstance(cfg.get(k), dict):
                    cfg[k].update(v)
                else:
                    cfg[k] = v
            # Older bases may not know newer fields: OPENCODE2API_DROP_FIELDS=keys_direct,a.b
            for path in filter(None, os.environ.get("OPENCODE2API_DROP_FIELDS", "").split(",")):
                node = cfg
                *parents, leaf = path.split(".")
                for p in parents:
                    node = node.get(p, {})
                node.pop(leaf, None)
            self.raw_config = json.dumps(cfg)

    def write_config(self):
        with open(self.config_path, "w") as f:
            f.write(self.raw_config)

    def start(self, wait=True):
        if not os.path.exists(self.config_path):
            self.write_config()
        self.log = open(self.log_path, "ab")
        self.proc = subprocess.Popen([BIN, "-config", self.config_path, *self.args], stdout=self.log, stderr=subprocess.STDOUT, cwd=self.dir)
        if wait:
            self.wait_ready()
        return self

    def wait_ready(self, timeout=20):
        end = time.time() + timeout
        while time.time() < end:
            if self.proc.poll() is not None:
                raise RuntimeError("gateway exited early: " + self.logs())
            try:
                if http_request(self.api, "GET", "/healthz", timeout=2).status in (200, 503):
                    return
            except OSError:
                pass
            time.sleep(0.1)
        raise RuntimeError("gateway not ready: " + self.logs())

    def wait_models(self, timeout=20):
        end = time.time() + timeout
        while time.time() < end:
            if self.health().get("models", {}).get("total", 0) > 0:
                return
            time.sleep(0.2)

    def health(self):
        return http_request(self.api, "GET", "/healthz").json()

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
        if getattr(self, "log", None):
            self.log.close()

    def restart(self):
        self.stop()
        self.csrf = self.cookie = None
        self.start()

    def cleanup(self):
        self.stop()
        if self.owns_dir:
            shutil.rmtree(self.dir, ignore_errors=True)

    def logs(self):
        try:
            with open(self.log_path, "rb") as f:
                return f.read().decode("utf-8", "replace")
        except OSError:
            return ""

    def call(self, method, path, body=None, key="sk-test", headers=None, timeout=30):
        h = dict(headers or {})
        if key:
            h.setdefault("Authorization", "Bearer " + key)
        return http_request(self.api, method, path, h, body, timeout)

    def chat(self, model="mock-model", stream=False, key="sk-test", **extra):
        body = {"model": model, "messages": [{"role": "user", "content": "hi"}]}
        if stream:
            body["stream"] = True
        body.update(extra)
        return self.call("POST", "/v1/chat/completions", body, key=key)

    def login(self, password=None):
        r = http_request(self.web, "POST", "/api/auth/login", {}, {"username": self.admin_user, "password": password or self.admin_pass})
        if r.status == 200:
            self.csrf = r.json()["csrf_token"]
            self.cookie = r.headers["set-cookie"].split(";")[0]
        return r

    def put_config(self, mutate):
        """GET /api/config, apply mutate(view), PUT it back in the shape the API accepts."""
        view = self.admin("GET", "/api/config").json()
        view.pop("effective", None)
        view.pop("restart_required_fields", None)
        for field in ("server_keys", "zen_keys", "go_keys", "proxies"):
            view[field] = [{"id": s["id"]} for s in view.get(field, [])]
        mutate(view)
        return self.admin("PUT", "/api/config", view)

    def wait_exposed(self, timeout=20):
        end = time.time() + timeout
        while time.time() < end:
            if self.health().get("models", {}).get("exposed", 0) > 0:
                return True
            time.sleep(0.5)
        return False

    def admin(self, method, path, body=None, auth=True):
        h = {}
        if auth and self.cookie:
            h["Cookie"] = self.cookie
            if method not in ("GET", "HEAD"):
                h["X-CSRF-Token"] = self.csrf
        return http_request(self.web, method, path, h, body)
