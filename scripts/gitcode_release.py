#!/usr/bin/env python3
"""GitCode Release 发布脚本：创建/更新 Release、两步 OBS 上传附件（原样 headers）、校验 sha256 并回填下载链接。"""

import argparse
import hashlib
import http.client
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_notes import build_body  # noqa: E402
from http_opener import make_proxy_opener  # noqa: E402

ASSETS = ("aganto-linux-amd64", "aganto-linux-arm64")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")


class ApiError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(f"HTTP {status}: {message}")
        self.status = status
        self.message = message


def normalize_api_base(raw: str) -> str:
    b = raw.strip().rstrip("/")
    if not b:
        return b
    if b.endswith("/api/v5"):
        return b
    if b.endswith("/api"):
        return b + "/v5"
    return b + "/api/v5"


class GitCodeReleaser:
    def __init__(self, token: str, owner: str, repo: str, explicit_api: str = "", proxy: str = "", no_proxy: bool = False) -> None:
        self.token = token
        self.owner = owner
        self.repo = repo
        self.opener = make_proxy_opener(proxy=proxy, no_proxy=no_proxy)
        candidates: list[str] = []
        if explicit_api:
            candidates.append(normalize_api_base(explicit_api))
        candidates.append("https://api.gitcode.com/api/v5")
        atomgit_api = os.environ.get("ATOMGIT_API_URL", "")
        if atomgit_api:
            candidates.append(normalize_api_base(atomgit_api))
            candidates.append(atomgit_api.rstrip("/"))
        # 去重并保持顺序
        self.candidates = list(dict.fromkeys(c for c in candidates if c))
        self.api_base = ""

    def select_working_base(self) -> None:
        errs: list[str] = []
        # 优先使用流水线运行期注入的 ATOMGIT_API_URL（更适配 ATOMGIT_TOKEN 作用域）
        ordered = list(self.candidates)
        atomgit_api = normalize_api_base(os.environ.get("ATOMGIT_API_URL", ""))
        if atomgit_api in ordered:
            ordered.remove(atomgit_api)
            ordered.insert(0, atomgit_api)
        for base in ordered:
            self.api_base = base
            try:
                self._api_once("GET", f"/repos/{self.owner}/{self.repo}")
                print(f"GitCode API 连接正常：{base}")
                return
            except ApiError as e:
                errs.append(f"{base} -> HTTP {e.status}")
            except Exception as e:
                errs.append(f"{base} -> {self._clean(str(e))}")
        raise RuntimeError("无法连接 GitCode 仓库 API（所有候选地址均失败）：\n" + "\n".join(errs))

    def _clean(self, s: str) -> str:
        return s.replace(self.token, "***")

    def _build_url(self, path: str, params: dict | None = None) -> str:
        q = {"access_token": self.token}
        if params:
            q.update(params)
        sep = "&" if "?" in path else "?"
        url = path if path.startswith("http") else f"{self.api_base}{path}"
        return f"{url}{sep}{urllib.parse.urlencode(q)}"

    def _api_once(self, method: str, path: str, payload: dict | None = None, params: dict | None = None, timeout: int = 120):
        url = self._build_url(path, params)
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
        headers = {
            "Authorization": f"Bearer {self.token}",
            "PRIVATE-TOKEN": self.token,
            "Accept": "application/json",
            "User-Agent": "aganto-ci-release",
        }
        if body is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=body, method=method, headers=headers)
        with self.opener.open(req, timeout=timeout) as resp:
            raw = resp.read()
            return json.loads(raw.decode("utf-8")) if raw else None

    def api(self, method: str, path: str, payload: dict | None = None, params: dict | None = None, retries: int = 4, timeout: int = 120):
        last_err: Exception | None = None
        base_switches = 0
        max_switches = max(0, len(self.candidates) - 1)
        for attempt in range(1, retries + 1):
            try:
                return self._api_once(method, path, payload, params, timeout=timeout)
            except urllib.error.HTTPError as e:
                raw = self._clean(e.read().decode("utf-8", errors="replace")[:1000])
                err = ApiError(e.code, raw)
                last_err = err
                if e.code in (401, 403) and base_switches < max_switches and self.api_base in self.candidates:
                    idx = self.candidates.index(self.api_base)
                    next_base = self.candidates[idx + 1]
                    base_switches += 1
                    print(f"GitCode API 返回 HTTP {e.code}，切换 API 网关重试：{next_base}")
                    self.api_base = next_base
                    continue
                if e.code < 500 and e.code not in (429,):
                    raise err from None
            except Exception as e:
                last_err = RuntimeError(self._clean(str(e)))
            if attempt < retries:
                time.sleep(2 * attempt)
        assert last_err is not None
        raise last_err

    def get_release(self, tag: str) -> dict | None:
        t = urllib.parse.quote(tag, safe="")
        for path in (f"/repos/{self.owner}/{self.repo}/releases/tags/{t}", f"/repos/{self.owner}/{self.repo}/releases/{t}"):
            try:
                r = self.api("GET", path, retries=3)
                if isinstance(r, dict) and r.get("tag_name"):
                    return r
            except ApiError as e:
                if e.status == 404:
                    continue
                raise
        return None

    def obs_put(self, upload_resp: dict, file_path: Path) -> None:
        """向 OBS 预签名 URL 发起 PUT，原样携带返回的全部 headers（缺一不可）。"""
        put_url = upload_resp["url"]
        headers = upload_resp.get("headers") or {}
        parsed = urllib.parse.urlsplit(put_url)
        if parsed.scheme not in ("http", "https"):
            raise RuntimeError(f"非法的上传地址协议：{parsed.scheme}")
        target = parsed.path or "/"
        if parsed.query:
            target += "?" + parsed.query
        data = file_path.read_bytes()

        last_err: Exception | None = None
        for attempt in range(1, 4):
            conn_cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
            conn = conn_cls(parsed.hostname, parsed.port, timeout=900)
            try:
                conn.putrequest("PUT", target, skip_host=True, skip_accept_encoding=True)
                lower_keys = {str(k).lower() for k in headers}
                for k, v in headers.items():
                    conn.putheader(str(k), str(v))
                if "host" not in lower_keys:
                    conn.putheader("Host", parsed.netloc)
                if "content-length" not in lower_keys:
                    conn.putheader("Content-Length", str(len(data)))
                conn.endheaders()
                view = memoryview(data)
                for off in range(0, len(data), 1024 * 1024):
                    conn.send(view[off:off + 1024 * 1024])
                resp = conn.getresponse()
                resp_body = resp.read(4096).decode("utf-8", errors="replace")
                if 200 <= resp.status < 300:
                    return
                raise RuntimeError(f"OBS 返回 HTTP {resp.status}: {resp_body[:300]}")
            except Exception as e:
                last_err = e
                print(f"OBS PUT 第 {attempt} 次尝试失败（{file_path.name}）：{e}", file=sys.stderr)
            finally:
                conn.close()
            time.sleep(3 * attempt)
        assert last_err is not None
        raise last_err

    def upload_asset(self, tag: str, file_path: Path) -> None:
        t = urllib.parse.quote(tag, safe="")
        last_err: Exception | None = None
        for attempt in range(1, 4):
            try:
                up = self.api(
                    "GET",
                    f"/repos/{self.owner}/{self.repo}/releases/{t}/upload_url",
                    params={"file_name": file_path.name},
                    retries=3,
                )
                self.obs_put(up, file_path)
                return
            except Exception as e:
                last_err = e
                print(f"获取上传地址或上传失败（第 {attempt} 次）：{self._clean(str(e))}", file=sys.stderr)
                time.sleep(3 * attempt)
        assert last_err is not None
        raise last_err

    def wait_and_verify_assets(self, tag: str, expected: dict[str, tuple[int, str]], timeout_s: int = 120) -> dict[str, str]:
        """轮询等待 OBS 回调登记完成，并严格校验附件大小与 sha256。"""
        t = urllib.parse.quote(tag, safe="")
        deadline = time.time() + timeout_s
        last_problem = ""
        while time.time() < deadline:
            rel = self.api("GET", f"/repos/{self.owner}/{self.repo}/releases/{t}", retries=3)
            urls: dict[str, str] = {}
            problem = ""
            for name, (size, sha) in expected.items():
                matches = [
                    a for a in (rel.get("assets") or [])
                    if a.get("name") == name and a.get("id") is not None
                ]
                if not matches:
                    problem = f"附件尚未登记：{name}"
                    break
                a = sorted(matches, key=lambda x: x.get("id") or 0, reverse=True)[0]
                if a.get("size") != size:
                    problem = f"附件 {name} 大小不一致：远端 {a.get('size')} != 本地 {size}"
                    break
                digest = str(a.get("digest") or "").strip().lower().removeprefix("sha256:")
                if HEX64_RE.match(digest) and digest != sha:
                    raise RuntimeError(f"附件 {name} sha256 校验失败：远端 {digest} != 本地 {sha}")
                dl = a.get("browser_download_url") or ""
                if not dl:
                    problem = f"附件缺少下载地址：{name}"
                    break
                if dl.startswith("/"):
                    dl = "https://gitcode.com" + dl
                urls[name] = dl
            if not problem:
                return urls
            last_problem = problem
            time.sleep(4)
        raise RuntimeError(f"等待 GitCode 附件生效超时：{last_problem}")


def main() -> int:
    p = argparse.ArgumentParser(description="在 GitCode 发布 Release 并上传双架构产物")
    p.add_argument("--tag", default=os.environ.get("ATOMGIT_REF_NAME", ""), help="版本 Tag（如 Ver.0.0.1）")
    p.add_argument("--dist-dir", default=".", help="产物所在目录")
    p.add_argument("--repo-dir", default=".", help="用于生成提交表格的 Git 仓库目录")
    p.add_argument("--owner", default="KirsminX")
    p.add_argument("--repo", default="agantoBuilds")
    p.add_argument("--target-commitish", default="main")
    p.add_argument("--proxy", default=os.environ.get("RELEASE_PROXY", ""), help="可选代理地址；缺省跟随 HTTP_PROXY/HTTPS_PROXY（未设则直连）")
    p.add_argument("--no-proxy", action="store_true", help="显式禁用一切代理强制直连")
    args = p.parse_args()

    tag = args.tag.strip()
    if not tag:
        print("错误：必须通过 --tag 或 ATOMGIT_REF_NAME 指定 Tag", file=sys.stderr)
        return 2
    token = (
        os.environ.get("GC_RELEASE_TOKEN")
        or os.environ.get("GITCODE_TOKEN")
        or os.environ.get("GC_TOKEN")
        or os.environ.get("ATOMGIT_TOKEN")
        or ""
    ).strip()
    if not token:
        print("错误：缺少发布令牌（GC_RELEASE_TOKEN / GITCODE_TOKEN / ATOMGIT_TOKEN 均为空）", file=sys.stderr)
        return 2

    dist = Path(args.dist_dir)
    files = {name: dist / name for name in ASSETS}
    expected: dict[str, tuple[int, str]] = {}
    for name, fp in files.items():
        if not fp.is_file():
            print(f"错误：产物不存在：{fp}", file=sys.stderr)
            return 2
        data = fp.read_bytes()
        expected[name] = (len(data), hashlib.sha256(data).hexdigest())
        print(f"本地产物就绪：{fp}（{len(data)} 字节）")

    gc = GitCodeReleaser(token, args.owner, args.repo, explicit_api=os.environ.get("GITCODE_API_URL", ""), proxy=args.proxy, no_proxy=args.no_proxy)
    gc.select_working_base()
    title = f"Aganto! {tag}"
    t = urllib.parse.quote(tag, safe="")
    rel_base = f"/repos/{args.owner}/{args.repo}/releases"

    rel = gc.get_release(tag)
    initial_body = build_body(tag, args.repo_dir)
    if rel is None:
        print(f"创建 GitCode Release：{tag}（target_commitish={args.target_commitish}）")
        try:
            rel = gc.api("POST", rel_base, {
                "tag_name": tag,
                "name": title,
                "body": initial_body,
                "target_commitish": args.target_commitish,
                "release_status": "latest",
            })
        except ApiError as e:
            # 并发/重试时 Release 可能已存在，回退为查询后更新
            if e.status in (400, 409, 422):
                rel = gc.get_release(tag)
                if rel is None:
                    raise
            else:
                raise

    print("更新 GitCode Release 基础信息")
    gc.api("PATCH", f"{rel_base}/{t}", {
        "name": title,
        "body": initial_body,
        "release_status": "latest",
    })

    # 删除同名旧附件（保证重跑幂等，不重复累积）
    cur = gc.api("GET", f"{rel_base}/{t}")
    for a in (cur.get("assets") or []):
        if a.get("name") in ASSETS and a.get("id") is not None:
            print(f"删除旧附件：{a['name']} (id={a['id']})")
            try:
                gc.api("DELETE", f"{rel_base}/{t}/attach_files/{urllib.parse.quote(str(a['id']), safe='')}")
            except ApiError as e:
                if e.status != 404:
                    raise

    for name in ASSETS:
        print(f"上传附件到 GitCode：{name}")
        gc.upload_asset(tag, files[name])

    urls = gc.wait_and_verify_assets(tag, expected)
    final_body = build_body(tag, args.repo_dir, urls["aganto-linux-amd64"], urls["aganto-linux-arm64"])
    gc.api("PATCH", f"{rel_base}/{t}", {
        "name": title,
        "body": final_body,
        "release_status": "latest",
    })
    gc.wait_and_verify_assets(tag, expected, timeout_s=60)
    final_check = gc.api("GET", f"{rel_base}/{t}")
    if "下载 Aganto:" not in (final_check.get("body") or ""):
        raise RuntimeError("GitCode Release 正文回读校验失败")
    html_url = final_check.get("html_url") or f"https://gitcode.com/{args.owner}/{args.repo}/releases"
    print(f"GitCode Release 发布成功：{html_url}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
