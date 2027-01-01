"""统一 HTTP opener 代理策略：
- 默认跟随标准 HTTP_PROXY / HTTPS_PROXY / NO_PROXY 环境变量（CI 未设置代理环境变量时即为直连）；
- 显式传入 proxy（或 --proxy）时优先使用该代理；
- 显式 no_proxy=True（或 --no-proxy）时强制直连，忽略环境代理。
"""
from __future__ import annotations

import urllib.request


def make_proxy_opener(proxy: str = "", no_proxy: bool = False) -> urllib.request.OpenerDirector:
    if no_proxy:
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))
    p = (proxy or "").strip()
    if p:
        return urllib.request.build_opener(urllib.request.ProxyHandler({"http": p, "https": p}))
    return urllib.request.build_opener()
