#!/usr/bin/env python3
"""校验 Linux ELF 二进制的 CPU 架构（用于 CI 防止交叉编译或内嵌二进制架构错配）。"""

import struct
import sys
from pathlib import Path

EXPECTED_MACHINE = {
    "amd64": (62, "x86-64"),    # EM_X86_64
    "x64": (62, "x86-64"),
    "arm64": (183, "aarch64"),  # EM_AARCH64
}


def check_elf(path: Path, arch: str) -> None:
    expected_machine, arch_name = EXPECTED_MACHINE[arch]
    with path.open("rb") as f:
        header = f.read(64)
    if len(header) < 20 or header[:4] != b"\x7fELF":
        raise SystemExit(f"ELF 校验失败：{path} 不是有效的 ELF 文件")
    if header[4] != 2 or header[5] != 1:
        raise SystemExit(f"ELF 校验失败：{path} 不是 64 位小端 ELF（class={header[4]}, data={header[5]}）")
    (machine,) = struct.unpack_from("<H", header, 18)
    if machine != expected_machine:
        raise SystemExit(
            f"ELF 架构不匹配：{path} 的 e_machine={machine}，期望 Linux {arch}（{arch_name}，e_machine={expected_machine}）"
        )
    print(f"ELF 架构校验通过：{path} -> Linux {arch}（{arch_name}）")


def main() -> int:
    if len(sys.argv) != 3 or sys.argv[2] not in EXPECTED_MACHINE:
        print(f"用法: {sys.argv[0]} <ELF文件路径> <amd64|arm64>", file=sys.stderr)
        return 2
    check_elf(Path(sys.argv[1]), sys.argv[2])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
