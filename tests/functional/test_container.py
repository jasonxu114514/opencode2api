"""Tier 2 smoke suite: the Docker image, entrypoint seeding and volume permissions.

Needs a built image in $OPENCODE2API_IMAGE (see run.sh --container) and a docker daemon.
"""
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import unittest
import uuid

from harness import Mock, free_port, http_request

IMAGE = os.environ.get("OPENCODE2API_IMAGE")
REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))


def publishable_port():
    """A free port the Docker daemon can also bind (a daemon in WSL/VM can see different reservations)."""
    for _ in range(50):
        port = free_port()
        p = subprocess.run(["docker", "run", "--rm", "-p", f"127.0.0.1:{port}:80", "alpine", "true"],
                           capture_output=True, text=True, timeout=60)
        if p.returncode == 0:
            return port
    raise AssertionError("no publishable host port found")


def docker(*args, check=True, timeout=60):
    p = subprocess.run(["docker", *args], capture_output=True, text=True, timeout=timeout)
    if check and p.returncode != 0:
        raise AssertionError(f"docker {' '.join(args)} failed: {p.stdout}{p.stderr}")
    return p


@unittest.skipUnless(IMAGE and shutil.which("docker"), "set OPENCODE2API_IMAGE and install docker")
class TestContainer(unittest.TestCase):
    def setUp(self):
        self.cleanup = []

    def tearDown(self):
        for args in reversed(self.cleanup):
            docker(*args, check=False)

    def volume(self):
        name = "o2a-test-" + uuid.uuid4().hex[:8]
        docker("volume", "create", name)
        self.cleanup.append(["volume", "rm", "-f", name])
        return name

    def run_container(self, *extra, volume=None, env=None, detach=True):
        name = "o2a-" + uuid.uuid4().hex[:8]
        args = ["run", "--name", name, "--read-only", "--tmpfs", "/tmp", "--security-opt", "no-new-privileges:true"]
        if detach:
            args.append("-d")
        for k, v in (env or {}).items():
            args += ["-e", f"{k}={v}"]
        if volume:
            args += ["-v", f"{volume}:/var/lib/opencode2api"]
        args += list(extra) + [IMAGE]
        self.cleanup.append(["rm", "-f", name])
        p = docker(*args, check=False)
        return name, p

    def seed_file(self, cfg):
        d = tempfile.mkdtemp(prefix="o2a-seed-")
        self.cleanup.append(["run", "--rm", "-v", f"{d}:/d", "alpine", "true"])
        self.addCleanup(shutil.rmtree, d, True)
        path = os.path.join(d, "seed.json")
        with open(path, "w") as f:
            f.write(cfg if isinstance(cfg, str) else json.dumps(cfg))
        os.chmod(d, 0o755)
        os.chmod(path, 0o644)
        return path

    def wait_http(self, addr, path="/healthz", timeout=20):
        end = time.time() + timeout
        while time.time() < end:
            try:
                r = http_request(addr, "GET", path, timeout=2)
                if r.status:
                    return r
            except OSError:
                time.sleep(0.3)
        self.fail(f"{addr}{path} never answered")

    def test_cfg01_empty_volume_bootstraps_example_config(self):
        vol = self.volume()
        name, _ = self.run_container(volume=vol)
        deadline = time.time() + 20
        while time.time() < deadline and docker("inspect", "-f", "{{.State.Running}}", name).stdout.strip() == "true":
            time.sleep(0.3)
        logs = docker("logs", name, check=False)
        out = logs.stdout + logs.stderr
        self.assertIn("created /var/lib/opencode2api/config.json", out)
        self.assertIn("Seeded /var/lib/opencode2api/config.json with listen 0.0.0.0:8080", out)
        # The shipped example carries no credential, so the daemon refuses to start.
        self.assertIn("configuration could not be loaded", out)
        self.assertEqual(docker("inspect", "-f", "{{.State.ExitCode}}", name).stdout.strip(), "1")
        uid = docker("run", "--rm", "--entrypoint", "id", IMAGE, "-u", "opencode2api").stdout.strip()
        owner = docker("run", "--rm", "-v", f"{vol}:/v", "alpine", "stat", "-c", "%u", "/v/config.json").stdout.strip()
        self.assertEqual(owner, uid)

    def test_seeded_config_serves_traffic_through_published_ports(self):
        mock = Mock(host="0.0.0.0")
        self.addCleanup(mock.close)
        api, web = publishable_port(), publishable_port()
        seed = self.seed_file({
            "listen": "0.0.0.0:8080", "server_keys": ["sk-container"], "zen_keys": ["zk-container"], "prefer": "zen",
            "keys_direct": True,
            "upstream": {"zen": f"http://host.docker.internal:{mock.port}/zen", "go": f"http://host.docker.internal:{mock.port}/zen/go"},
            "models": {"protocols": {"mock-model": "chat"}},
            "webui": {"enabled": True, "listen": "0.0.0.0:8081", "username": "admin", "password": "container-pass-123"},
        })
        vol = self.volume()
        name, p = self.run_container(
            "-p", f"127.0.0.1:{api}:8080", "-p", f"127.0.0.1:{web}:8081", "--add-host", "host.docker.internal:host-gateway",
            "-v", f"{seed}:/run/config/opencode2api.json:ro",
            volume=vol, env={"CONFIG_SEED_PATH": "/run/config/opencode2api.json"})
        self.assertEqual(p.returncode, 0, p.stderr)
        h = self.wait_http(f"127.0.0.1:{api}")
        self.assertIn(h.status, (200, 503))
        self.assertEqual(h.json()["version"], "test")
        r = http_request(f"127.0.0.1:{api}", "POST", "/v1/chat/completions", {"Authorization": "Bearer sk-container"},
                         {"model": "mock-model", "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(r.status, 200, r.text)
        self.assertEqual(r.json()["choices"][0]["message"]["content"], "hello")
        self.assertEqual(mock.posts()[-1]["key"], "zk-container")
        s = http_request(f"127.0.0.1:{api}", "POST", "/v1/chat/completions", {"Authorization": "Bearer sk-container"},
                         {"model": "mock-model", "stream": True, "messages": [{"role": "user", "content": "hi"}]})
        self.assertIn("[DONE]", s.text)
        ui = http_request(f"127.0.0.1:{web}", "GET", "/")
        self.assertEqual(ui.status, 200)
        self.assertIn("<html", ui.text.lower())
        for asset in set(re.findall(r'(?:src|href)="(/[^"]+)"', ui.text)):
            self.assertEqual(http_request(f"127.0.0.1:{web}", "GET", asset).status, 200, asset)
        login = http_request(f"127.0.0.1:{web}", "POST", "/api/auth/login", {}, {"username": "admin", "password": "container-pass-123"})
        self.assertEqual(login.status, 200, login.text)
        # Runtime state is written to the volume although the root filesystem is read-only.
        cookie = login.headers["set-cookie"].split(";")[0]
        k = http_request(f"127.0.0.1:{web}", "POST", "/api/api-keys", {"Cookie": cookie, "X-CSRF-Token": login.json()["csrf_token"]}, {"name": "x"})
        self.assertEqual(k.status, 201, k.text)
        saved = docker("run", "--rm", "-v", f"{vol}:/v", "alpine", "cat", "/v/config.json").stdout
        self.assertEqual(len(json.loads(saved)["server_keys"]), 2)
        docker("restart", name)
        self.wait_http(f"127.0.0.1:{api}")
        r = http_request(f"127.0.0.1:{api}", "GET", "/v1/models", {"Authorization": "Bearer " + k.json()["key"]})
        self.assertEqual(r.status, 200, "keys created in the WebUI survive a container restart")

    def test_explicit_listen_override_is_honoured(self):
        seed = self.seed_file({"listen": "127.0.0.1:9999", "server_keys": ["a"], "zen_keys": ["z"], "webui": {"enabled": False}})
        port = publishable_port()
        name, _ = self.run_container(
            "-p", f"127.0.0.1:{port}:7777", "-v", f"{seed}:/run/config/seed.json:ro", volume=self.volume(),
            env={"CONFIG_SEED_PATH": "/run/config/seed.json", "LISTEN_ADDRESS": "0.0.0.0:7777"})
        self.assertIn(self.wait_http(f"127.0.0.1:{port}").status, (200, 503))


if __name__ == "__main__":
    unittest.main()
