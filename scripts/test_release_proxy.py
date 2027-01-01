#!/usr/bin/env python3
"""http_opener 代理行为测试：全部走 127.0.0.1 本地服务，不访问外网、不使用真实密钥。"""
import http.server
import os
import threading
import unittest

from http_opener import make_proxy_opener

PROXY_ENV_KEYS = ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "no_proxy", "NO_PROXY")


class _Backend(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.hits.append(self.path)  # type: ignore[attr-defined]
        body = b'{"ok": true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class _Proxy(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        # HTTP 代理收到的请求 path 是绝对 URI（http://host/path）
        self.server.hits.append(self.path)  # type: ignore[attr-defined]
        body = b'{"proxied": true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class ProxyOpenerTest(unittest.TestCase):
    def setUp(self):
        self.saved_env = {k: os.environ.get(k) for k in PROXY_ENV_KEYS}
        for k in PROXY_ENV_KEYS:
            os.environ.pop(k, None)

        self.backend = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Backend)
        self.backend.hits = []  # type: ignore[attr-defined]
        self.proxy = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Proxy)
        self.proxy.hits = []  # type: ignore[attr-defined]
        for srv in (self.backend, self.proxy):
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()

        self.backend_url = f"http://127.0.0.1:{self.backend.server_address[1]}"
        self.proxy_url = f"http://127.0.0.1:{self.proxy.server_address[1]}"

    def tearDown(self):
        for srv in (self.backend, self.proxy):
            srv.shutdown()
            srv.server_close()
        for k, v in self.saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def test_default_direct_when_no_env_proxy(self):
        opener = make_proxy_opener()
        with opener.open(f"{self.backend_url}/direct", timeout=5) as r:
            self.assertEqual(r.status, 200)
        self.assertEqual(self.backend.hits, ["/direct"])  # type: ignore[attr-defined]
        self.assertEqual(self.proxy.hits, [])  # type: ignore[attr-defined]

    def test_default_follows_env_proxy(self):
        os.environ["http_proxy"] = self.proxy_url
        opener = make_proxy_opener()
        with opener.open("http://nonexistent.invalid/api", timeout=5) as r:
            self.assertEqual(r.status, 200)
        self.assertEqual(self.proxy.hits, ["http://nonexistent.invalid/api"])  # type: ignore[attr-defined]
        self.assertEqual(self.backend.hits, [])  # type: ignore[attr-defined]

    def test_no_proxy_flag_overrides_env_proxy(self):
        os.environ["http_proxy"] = self.proxy_url
        opener = make_proxy_opener(no_proxy=True)
        with opener.open(f"{self.backend_url}/forced-direct", timeout=5) as r:
            self.assertEqual(r.status, 200)
        self.assertEqual(self.backend.hits, ["/forced-direct"])  # type: ignore[attr-defined]
        self.assertEqual(self.proxy.hits, [])  # type: ignore[attr-defined]

    def test_explicit_proxy_overrides_broken_env(self):
        os.environ["http_proxy"] = "http://127.0.0.1:1"  # 不可达干扰项，验证显式参数优先
        opener = make_proxy_opener(proxy=self.proxy_url)
        with opener.open("http://via-explicit.invalid/x", timeout=5) as r:
            self.assertEqual(r.status, 200)
        self.assertEqual(self.proxy.hits, ["http://via-explicit.invalid/x"])  # type: ignore[attr-defined]


if __name__ == "__main__":
    unittest.main()
