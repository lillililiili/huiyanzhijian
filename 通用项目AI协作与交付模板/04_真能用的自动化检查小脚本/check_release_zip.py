#!/usr/bin/env python3
"""交付压缩包（ZIP）跨平台安全打包与发布前静态体检工具（零第三方依赖，Python 3.9+）。

解决真实项目三大打包痛点：
1. Windows 默认打包中文文件名在 Linux / 麒麟系统 unzip 解压变乱码（检查 UTF-8 语言编码标志位）；
2. 不小心把 .env 密钥、.git、node_modules、__pycache__ 打进给客户的压缩包；
3. 发包缺核心文件、哈希对不上、或附带的 .docx Word 文档损坏打不开。
"""
from __future__ import annotations

import argparse
import hashlib
import io
import re
import sys
import zipfile
from pathlib import Path, PurePosixPath
from xml.etree import ElementTree as ET

DEFAULT_EXCLUDES = {
    ".git",
    "node_modules",
    "__pycache__",
    ".pytest_cache",
    ".venv",
    "venv",
    ".idea",
    ".DS_Store",
    "Thumbs.db",
}
SENSITIVE_NAMES = {".env", ".env.local", ".env.production", "id_rsa", "id_ed25519"}
UTF8_FLAG = 0x800


def sha256_bytes(stream: io.BufferedReader | io.BytesIO | zipfile.ZipExtFile) -> str:
    h = hashlib.sha256()
    while True:
        chunk = stream.read(1024 * 1024)
        if not chunk:
            break
        h.update(chunk)
    return h.hexdigest()


def is_ascii(text: str) -> bool:
    try:
        text.encode("ascii")
        return True
    except UnicodeEncodeError:
        return False


def is_clean_archive_path(name: str) -> bool:
    if not name or "\\" in name or name.startswith("/") or ":" in name:
        return False
    parts = [p for p in name.split("/") if p]
    return bool(parts) and all(p not in {".", ".."} for p in parts)


def pack_directory(source_dir: Path, output_zip: Path, manifest_name: str = "SHA256SUMS") -> int:
    source_dir = source_dir.resolve()
    if not source_dir.is_dir():
        print(f"[错误] 待打包目录不存在：{source_dir}", file=sys.stderr)
        return 2

    output_zip = output_zip.resolve()
    if output_zip.is_relative_to(source_dir):
        print("[错误] 输出的 ZIP 文件不能放在待打包目录内部，请放到上层或其他目录。", file=sys.stderr)
        return 2

    files_to_pack: list[tuple[Path, str]] = []
    for path in sorted(source_dir.rglob("*")):
        if not path.is_file():
            continue
        rel_parts = path.relative_to(source_dir).parts
        if any(part in DEFAULT_EXCLUDES for part in rel_parts):
            continue
        if path.name in SENSITIVE_NAMES or path.suffix.lower() in {".pem", ".key"}:
            print(f"[拦截] 发现敏感凭据文件 {path.relative_to(source_dir)}，已拒绝打包！请先清理或移走。", file=sys.stderr)
            return 1
        rel_posix = path.relative_to(source_dir).as_posix()
        if rel_posix == manifest_name:
            continue
        files_to_pack.append((path, rel_posix))

    if not files_to_pack:
        print("[错误] 目录中没有可打包的有效文件。", file=sys.stderr)
        return 2

    output_zip.parent.mkdir(parents=True, exist_ok=True)
    manifest_lines: list[str] = []
    with zipfile.ZipFile(output_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for full_path, rel_posix in files_to_pack:
            with full_path.open("rb") as f:
                digest = sha256_bytes(f)
            manifest_lines.append(f"{digest}  {rel_posix}")
            # Python zipfile 对非 ASCII 文件名会自动置位 0x800 UTF-8 标志，Linux/麒麟解压不乱码
            zf.write(full_path, arcname=rel_posix)
        zf.writestr(manifest_name, "\n".join(manifest_lines) + "\n")

    with output_zip.open("rb") as raw:
        pkg_hash = sha256_bytes(raw)

    print(f"[打包成功] {output_zip}")
    print(f"  - 收录业务文件数：{len(files_to_pack)}（已自动生成 {manifest_name}）")
    print(f"  - 整包 SHA-256  ：{pkg_hash}")
    return 0


def verify_docx_bytes(blob: bytes, label: str) -> list[str]:
    issues: list[str] = []
    try:
        with zipfile.ZipFile(io.BytesIO(blob)) as doc_zip:
            names = set(doc_zip.namelist())
            if "word/document.xml" not in names:
                issues.append(f"{label} 不是有效的 Word 文档（缺少 word/document.xml）")
            else:
                ET.fromstring(doc_zip.read("word/document.xml"))
    except (zipfile.BadZipFile, ET.ParseError) as exc:
        issues.append(f"{label} Word 文档结构损坏无法解析：{exc}")
    return issues


def verify_archive(zip_path: Path, required_files: list[str]) -> int:
    zip_path = zip_path.resolve()
    if not zip_path.is_file():
        print(f"[错误] 找不到待检查的 ZIP 文件：{zip_path}", file=sys.stderr)
        return 2

    errors: list[str] = []
    warnings: list[str] = []

    with zip_path.open("rb") as raw:
        pkg_sha256 = sha256_bytes(raw)

    try:
        with zipfile.ZipFile(zip_path, "r") as zf:
            bad_crc = zf.testzip()
            if bad_crc:
                errors.append(f"ZIP 存在 CRC 损坏文件：{bad_crc}")

            hashes: dict[str, str] = {}
            seen_casefold: set[str] = set()

            for info in zf.infolist():
                raw_name = info.filename
                stripped = raw_name.rstrip("/")
                if not stripped:
                    continue

                if not is_clean_archive_path(stripped):
                    errors.append(f"包内含不可移植路径（反斜杠或越界路径）：{raw_name}")
                    continue

                if not is_ascii(stripped) and not (info.flag_bits & UTF8_FLAG):
                    errors.append(
                        f"中文/非英文文件名未标记 UTF-8 编码，在 Linux/麒麟下解压会乱码：{stripped}"
                    )

                folded = stripped.casefold()
                if not info.is_dir():
                    if folded in seen_casefold:
                        errors.append(f"存在仅大小写不同的重名文件（Windows 解压会互相覆盖）：{stripped}")
                    seen_casefold.add(folded)

                    parts = PurePosixPath(stripped).parts
                    if any(p in SENSITIVE_NAMES for p in parts) or stripped.lower().endswith((".pem", ".key")):
                        errors.append(f"包内误带了敏感环境或私钥文件：{stripped}")
                    if "node_modules" in parts or ".git" in parts:
                        warnings.append(f"包内混入了开发缓存目录（建议剔除减小体积）：{stripped}")

                    with zf.open(info) as stream:
                        data_hash = sha256_bytes(stream)
                    hashes[stripped] = data_hash

                    if stripped.lower().endswith(".docx"):
                        errors.extend(verify_docx_bytes(zf.read(info), stripped))

            if not hashes:
                errors.append("压缩包内没有任何文件！")

            # 若包含 SHA256SUMS 或 SOURCE_MANIFEST.sha256 则自动核对清单
            manifests = [p for p in hashes if PurePosixPath(p).name in {"SHA256SUMS", "SOURCE_MANIFEST.sha256"}]
            if len(manifests) == 1:
                m_path = manifests[0]
                m_name = PurePosixPath(m_path).name
                prefix = m_path[: -len(m_name)]
                declared: set[str] = set()
                content = zf.read(m_path).decode("utf-8-sig", errors="replace")
                for line_no, line in enumerate(content.splitlines(), 1):
                    if not line.strip() or line.startswith("#"):
                        continue
                    m = re.fullmatch(r"([a-fA-F0-9]{64})[ \t]+\*?(.+)", line.strip())
                    if not m:
                        errors.append(f"哈希清单 {m_path} 第 {line_no} 行格式无法解析")
                        continue
                    rel = m.group(2).removeprefix("./")
                    target = prefix + rel
                    declared.add(target)
                    if hashes.get(target) != m.group(1).lower():
                        errors.append(f"文件与哈希清单不一致或缺失：{target}")
                extra = sorted(set(hashes) - declared - {m_path})
                if extra:
                    warnings.append(f"存在 {len(extra)} 个未写入哈希清单的额外文件：{extra[:5]}")
            elif len(manifests) == 0:
                warnings.append("包内未附带 SHA256SUMS 清单（可用本脚本 pack 子命令自动生成）")

            # 检查用户指定的必需文件（支持带或不带顶层单目录前缀）
            top_prefixes = {""}
            first_segments = {p.split("/", 1)[0] + "/" for p in hashes if "/" in p}
            if len(first_segments) == 1:
                top_prefixes |= first_segments

            for req in required_files:
                clean_req = req.replace("\\", "/").lstrip("./")
                if not any((pref + clean_req) in hashes for pref in top_prefixes):
                    errors.append(f"缺少必需交付文件：{clean_req}")

    except zipfile.BadZipFile as exc:
        print(f"[未通过] 文件不是合法的 ZIP 压缩包：{exc}", file=sys.stderr)
        return 1

    print("=" * 56)
    print(f"候选发布包静态体检：{zip_path.name}")
    print(f"整包 SHA-256：{pkg_sha256}")
    print(f"可读文件总数：{len(hashes)}")
    print("=" * 56)
    for w in warnings:
        print(f"  [提示] {w}")

    if errors:
        print(f"\n[未通过] 发现 {len(errors)} 项阻断问题：")
        for i, err in enumerate(errors, 1):
            print(f"  {i}. {err}")
        return 1

    print("\n[静态体检通过] 文件编码、CRC、内嵌文档与清单均正常。")
    print("提醒：静态通过不等于能启动！正式发包前请在干净测试环境走完“解压→启动→登录保存→刷新读回”。")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="交付 ZIP 包安全打包与发布前体检工具")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_pack = sub.add_parser("pack", help="将目录安全打成带 UTF-8 文件名与 SHA256SUMS 的 ZIP 包")
    p_pack.add_argument("source", type=Path, help="待打包目录")
    p_pack.add_argument("-o", "--output", type=Path, required=True, help="输出 ZIP 文件路径")

    p_verify = sub.add_parser("verify", help="检查候选 ZIP 包的中文编码、哈希清单、敏感文件与内嵌 Word 完整性")
    p_verify.add_argument("zip_file", type=Path, help="待检查的 ZIP 路径")
    p_verify.add_argument("--require", nargs="*", default=[], help="必须包含的相对文件路径列表")

    args = parser.parse_args()
    if args.cmd == "pack":
        return pack_directory(args.source, args.output)
    return verify_archive(args.zip_file, args.require)


if __name__ == "__main__":
    raise SystemExit(main())
