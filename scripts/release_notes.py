#!/usr/bin/env python3
"""统一生成 Aganto Release 正文（GitHub 与 GitCode 共用，保证格式与提交内容一致）。"""

import argparse
import datetime
import re
import subprocess
import sys
from pathlib import Path

TAG_RE = re.compile(r"^Ver\.(\d+)\.(\d+)\.(\d+)$")
UTC8 = datetime.timezone(datetime.timedelta(hours=8))


def git(repo: Path, *args: str) -> str:
    r = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} 失败: {r.stderr.strip()}")
    return r.stdout


def resolve_target_rev(repo: Path, tag: str) -> str:
    """优先使用本地 tag 对应的 commit；若 tag 引用未拉取到本地则回退当前 HEAD（CI 已检出目标提交）。"""
    r = subprocess.run(
        ["git", "-C", str(repo), "rev-parse", "-q", "--verify", f"refs/tags/{tag}^{{commit}}"],
        capture_output=True, text=True, encoding="utf-8", check=False,
    )
    if r.returncode == 0 and r.stdout.strip():
        return r.stdout.strip()
    return git(repo, "rev-parse", "HEAD").strip()


def find_prev_tag(repo: Path, tag: str, target_rev: str) -> str | None:
    out = git(repo, "tag", "--list", "Ver*", "--merged", target_rev, "--sort=-version:refname")
    cur_m = TAG_RE.match(tag)
    cur_key = tuple(int(x) for x in cur_m.groups()) if cur_m else None
    candidates: list[str] = []
    for line in out.splitlines():
        t = line.strip()
        if t and t != tag:
            candidates.append(t)
    if cur_key is not None:
        ver_tags = []
        for t in candidates:
            m = TAG_RE.match(t)
            if m and tuple(int(x) for x in m.groups()) < cur_key:
                ver_tags.append((tuple(int(x) for x in m.groups()), t))
        ver_tags.sort(key=lambda x: x[0], reverse=True)
        if ver_tags:
            return ver_tags[0][1]
        return None
    return candidates[0] if candidates else None


def collect_rows(repo: Path, target_rev: str, prev_tag: str | None) -> list[str]:
    rev_range = f"{prev_tag}..{target_rev}" if prev_tag else target_rev
    out = git(repo, "log", "--format=%ct%x00%s", rev_range, "--")
    rows: list[str] = []
    for line in out.splitlines():
        if not line.strip():
            continue
        parts = line.split("\x00", 1)
        if len(parts) != 2:
            continue
        ts_s, subject = parts
        dt = datetime.datetime.fromtimestamp(int(ts_s), tz=UTC8)
        ts_fmt = f"{dt.year}/{dt.month}/{dt.day} {dt.hour:02d}:{dt.minute:02d}"
        subject = " ".join(subject.splitlines()).replace("|", r"\|").strip()
        rows.append(f"| {ts_fmt} | {subject} |")
    if not rows:
        rows.append("| - | 无新增提交 |")
    return rows


def build_body(
    tag: str,
    repo: Path | str = Path("."),
    amd64_url: str = "",
    arm64_url: str = "",
) -> str:
    repo = Path(repo)
    target_rev = resolve_target_rev(repo, tag)
    prev_tag = find_prev_tag(repo, tag, target_rev)
    rows = collect_rows(repo, target_rev, prev_tag)
    amd64_url = amd64_url or f"https://github.com/Kirsmin/aganto/releases/download/{tag}/aganto-linux-amd64"
    arm64_url = arm64_url or f"https://github.com/Kirsmin/aganto/releases/download/{tag}/aganto-linux-arm64"
    lines = [
        f"Aganto! {tag}",
        "",
        "更新内容:",
        "| 提交时间 | 提交信息 |",
        "| --- | --- |",
        *rows,
        "",
        "下载 Aganto:",
        f"- Linux AMD64: [点击下载]({amd64_url})",
        f"- Linux ARM64: [点击下载]({arm64_url})",
    ]
    return "\n".join(lines) + "\n"


def main() -> int:
    p = argparse.ArgumentParser(description="生成 Aganto Release 正文")
    p.add_argument("--tag", required=True, help="版本 Tag，如 Ver.0.0.1")
    p.add_argument("--repo", default=".", help="Git 仓库目录")
    p.add_argument("--amd64-url", default="", help="Linux AMD64 下载地址")
    p.add_argument("--arm64-url", default="", help="Linux ARM64 下载地址")
    p.add_argument("--out", default="", help="输出文件路径（缺省输出到 stdout）")
    args = p.parse_args()
    body = build_body(args.tag, args.repo, args.amd64_url, args.arm64_url)
    if args.out:
        Path(args.out).write_text(body, encoding="utf-8")
    else:
        sys.stdout.write(body)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
