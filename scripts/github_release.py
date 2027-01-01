#!/usr/bin/env python3
"""GitHub Release 发布脚本：幂等创建/更新 Release、上传双架构产物、校验并回填真实下载链接。"""

import argparse
import hashlib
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


class GitHubReleaser:
    def __init__(self, api_base: str, token: str, owner_repo: str, proxy: str = "", no_proxy: bool = False) -> None:
        self.api_base = api_base.rstrip("/")
        self.token = token
        self.owner_repo = owner_repo
        self.opener = make_proxy_opener(proxy=proxy, no_proxy=no_proxy)

    def _request(self, method: str, url: str, body: bytes | None = None, content_type: str = "application/json", timeout: int = 300):
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "aganto-ci-release",
        }
        if body is not None:
            headers["Content-Type"] = content_type
        last_err: Exception | None = None
        for attempt in range(1, 5):
            try:
                req = urllib.request.Request(url, data=body, method=method, headers=headers)
                with self.opener.open(req, timeout=timeout) as resp:
                    raw = resp.read()
                    if not raw:
                        return None
                    return json.loads(raw.decode("utf-8"))
            except urllib.error.HTTPError as e:
                raw = e.read().decode("utf-8", errors="replace")[:1000].replace(self.token, "***")
                err = ApiError(e.code, raw)
                # 4xx（除限流 429）属于确定性错误，不重试
                if e.code < 500 and e.code != 429:
                    raise err from None
                last_err = err
            except (urllib.error.URLError, TimeoutError, OSError) as e:
                msg = str(e).replace(self.token, "***")
                last_err = RuntimeError(f"网络错误: {msg}")
            if attempt < 4:
                time.sleep(2 * attempt)
        assert last_err is not None
        raise last_err

    def api(self, method: str, path: str, payload: dict | None = None, timeout: int = 300):
        url = path if path.startswith("http") else f"{self.api_base}{path}"
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
        return self._request(method, url, body, timeout=timeout)

    def upload_asset(self, upload_url_tpl: str, path: Path) -> dict:
        upload_base = upload_url_tpl.split("{", 1)[0]
        url = f"{upload_base}?name={urllib.parse.quote(path.name)}"
        data = path.read_bytes()
        return self._request("POST", url, data, content_type="application/octet-stream", timeout=900)


def verify_assets(release: dict, expected: dict[str, tuple[int, str]]) -> dict[str, str]:
    found: dict[str, dict] = {}
    for a in release.get("assets") or []:
        if a.get("name") in expected and a.get("state") in (None, "uploaded"):
            found[a["name"]] = a
    urls: dict[str, str] = {}
    for name, (size, sha) in expected.items():
        a = found.get(name)
        if not a:
            raise RuntimeError(f"Release 中缺少已上传完成的附件：{name}")
        if a.get("size") != size:
            raise RuntimeError(f"附件 {name} 大小不一致：远端 {a.get('size')} != 本地 {size}")
        digest = str(a.get("digest") or "").lower().removeprefix("sha256:")
        if HEX64_RE.match(digest) and digest != sha:
            raise RuntimeError(f"附件 {name} 的 sha256 不一致：{digest} != {sha}")
        urls[name] = a["browser_download_url"]
    return urls


def main() -> int:
    p = argparse.ArgumentParser(description="发布 GitHub Release 并上传 Linux 双架构产物")
    p.add_argument("--tag", default=os.environ.get("GITHUB_REF_NAME", ""), help="Tag 名称")
    p.add_argument("--dist-dir", default=".", help="产物所在目录")
    p.add_argument("--repo-dir", default=".", help="用于生成提交表格的 Git 仓库目录")
    p.add_argument("--owner-repo", default=os.environ.get("GITHUB_REPOSITORY", "Kirsmin/aganto"))
    p.add_argument("--api-url", default=os.environ.get("GITHUB_API_URL", "https://api.github.com"))
    p.add_argument("--proxy", default=os.environ.get("RELEASE_PROXY", ""), help="可选代理地址；缺省跟随 HTTP_PROXY/HTTPS_PROXY（未设则直连）")
    p.add_argument("--no-proxy", action="store_true", help="显式禁用一切代理强制直连")
    args = p.parse_args()

    tag = args.tag.strip()
    if not tag:
        print("错误：必须通过 --tag 或 GITHUB_REF_NAME 指定 Tag", file=sys.stderr)
        return 2
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if not token:
        print("错误：缺少 GITHUB_TOKEN 环境变量", file=sys.stderr)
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

    gh = GitHubReleaser(args.api_url, token, args.owner_repo, proxy=args.proxy, no_proxy=args.no_proxy)
    base = f"/repos/{args.owner_repo}/releases"
    title = f"Aganto! {tag}"

    release = None
    try:
        release = gh.api("GET", f"{base}/tags/{urllib.parse.quote(tag, safe='')}")
    except ApiError as e:
        if e.status != 404:
            raise
    initial_body = build_body(tag, args.repo_dir)
    if release is None:
        print(f"创建 GitHub Release：{tag}")
        release = gh.api("POST", base, {
            "tag_name": tag,
            "name": title,
            "body": initial_body,
            "draft": False,
            "prerelease": False,
        })
    else:
        print(f"Release 已存在，更新并替换附件：{tag}")
        release = gh.api("PATCH", f"{base}/{release['id']}", {
            "name": title,
            "body": initial_body,
            "draft": False,
            "prerelease": False,
        })

    rid = release["id"]
    existing = gh.api("GET", f"{base}/{rid}/assets?per_page=100") or []
    for a in existing:
        if a.get("name") in ASSETS:
            print(f"删除旧附件：{a['name']} (id={a['id']})")
            try:
                gh.api("DELETE", f"{base}/assets/{a['id']}")
            except ApiError as e:
                if e.status != 404:
                    raise

    for name in ASSETS:
        print(f"上传附件：{name}")
        for attempt in range(1, 4):
            try:
                uploaded = gh.upload_asset(release["upload_url"], files[name])
                break
            except ApiError as e:
                if e.status != 422 or attempt == 3:
                    raise
                # 同名附件残留（如上次响应超时已落盘），清理后重传
                cur_assets = gh.api("GET", f"{base}/{rid}/assets?per_page=100") or []
                for a in cur_assets:
                    if a.get("name") == name:
                        try:
                            gh.api("DELETE", f"{base}/assets/{a['id']}")
                        except ApiError as de:
                            if de.status != 404:
                                raise
                time.sleep(2 * attempt)
        if uploaded.get("state") not in (None, "uploaded"):
            raise RuntimeError(f"上传后附件状态异常：{name} -> {uploaded.get('state')}")

    # 重新拉取 Release 确认附件落盘，再回填真实 browser_download_url
    verified_urls = verify_assets(gh.api("GET", f"{base}/{rid}"), expected)
    final_body = build_body(tag, args.repo_dir, verified_urls["aganto-linux-amd64"], verified_urls["aganto-linux-arm64"])
    gh.api("PATCH", f"{base}/{rid}", {
        "name": title,
        "body": final_body,
        "draft": False,
        "prerelease": False,
    })
    # 回读最终 Release 状态，确认附件齐全且正文已更新
    final_release = gh.api("GET", f"{base}/{rid}")
    verify_assets(final_release, expected)
    if "下载 Aganto:" not in (final_release.get("body") or ""):
        raise RuntimeError("GitHub Release 正文回读校验失败")
    print(f"GitHub Release 发布成功：{final_release.get('html_url')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
