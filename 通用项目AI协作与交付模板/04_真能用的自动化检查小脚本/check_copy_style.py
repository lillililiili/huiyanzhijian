#!/usr/bin/env python3
"""界面文案与文档“去套话、防重复”检查 Bot（零第三方依赖，Python 3.9+ 直接运行）。

对应两条硬规矩：
1. 界面（UI）：文案说人话、简明、一事一说：只写数字和要做的事，不写套话（如“纳入”“依据”“分母为”）；同一事实只说一次，同页面不重复。
2. 文档：文案说人话、简明、一事一说：不写套话（如“纳入”“依据”“分母为”“综上所述”）；不要有废话。

检查范围：
- 扫描 .md / .csv / .html / .tsx / .jsx / .vue / .ts / .js 中的中文文案；
- 抓出套话黑名单所在文件与行号（自动跳过写着“不写套话 / 删掉 / 禁出”的规则反例行）；
- 抓出同一页面或同一文档内完全重复的中文句子（>= 10 个字出现 2 次及以上）。
"""
from __future__ import annotations

import argparse
import re
import sys
from collections import defaultdict
from pathlib import Path

DEFAULT_BANNED = (
    "纳入",
    "依据",
    "分母为",
    "综上所述",
    "口径",
    "旨在",
    "赋能",
    "抓手",
    "围绕",
    "予以",
    "闭环",
    "由此可见",
    "总而言之",
    "不言而喻",
)

# 规则文档里引用反例时的豁免特征（如：不写套话（如“纳入”“依据”“分母为”））
RULE_EXAMPLE_MARKERS = (
    "不写套话",
    "无套话",
    "套话副标题",
    "删掉“",
    "删掉\"",
    "禁用的词",
    "禁出“",
    "禁写",
    "套话词",
    "套话黑名单",
    "DEFAULT_BANNED",
    "BANNED_WORDS",
)

SCAN_EXTS = {".md", ".csv", ".html", ".tsx", ".jsx", ".vue", ".ts", ".js"}
SKIP_DIRS = {".git", "node_modules", "dist", "build", "__pycache__", ".venv", "venv"}

CN_CHAR_RE = re.compile(r"[\u4e00-\u9fff]")
HTML_TAG_RE = re.compile(r"<[^>]+>")
SCRIPT_STYLE_RE = re.compile(r"<(script|style)\b[^>]*>.*?</\1>", re.DOTALL | re.IGNORECASE)
SENTENCE_SPLIT_RE = re.compile(r"[。！？!\n；;|]+")


def is_rule_example_line(line: str) -> bool:
    return any(marker in line for marker in RULE_EXAMPLE_MARKERS)


def strip_for_duplicate_check(path: Path, text: str) -> list[tuple[int, str]]:
    """提取可做同文件重复检查的中文短句（返回 [(行号, 归一化句子), ...]）。"""
    ext = path.suffix.lower()
    raw_lines = text.splitlines()
    results: list[tuple[int, str]] = []

    if ext == ".html":
        no_head = re.sub(r"<head\b[^>]*>.*?</head>", "\n", text, flags=re.DOTALL | re.IGNORECASE)
        cleaned = SCRIPT_STYLE_RE.sub("\n", no_head)
        raw_lines = [HTML_TAG_RE.sub(" ", ln) for ln in cleaned.splitlines()]

    in_fence = False
    for lineno, line in enumerate(raw_lines, 1):
        stripped = line.strip()
        if ext == ".md" and stripped.startswith(("```", "~~~")):
            in_fence = not in_fence
            continue
        if in_fence or not stripped:
            continue
        if is_rule_example_line(stripped):
            continue
        # 跳过纯标题标记或表格分隔线
        if re.fullmatch(r"[\s|:\-*#=]+", stripped):
            continue
        for seg in SENTENCE_SPLIT_RE.split(stripped):
            norm = re.sub(r"[`*_>#\-\s]+", "", seg)
            cn_count = len(CN_CHAR_RE.findall(norm))
            if cn_count >= 10:
                results.append((lineno, norm))
    return results


def check_file(path: Path, root: Path, banned_words: tuple[str, ...]) -> list[str]:
    issues: list[str] = []
    rel = path.relative_to(root).as_posix() if path.is_relative_to(root) else path.name
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        return [f"{rel}: 无法读取文件 ({exc})"]

    # 1. 套话词扫描
    for lineno, line in enumerate(text.splitlines(), 1):
        if not CN_CHAR_RE.search(line) or is_rule_example_line(line):
            continue
        hit_words = [w for w in banned_words if w in line]
        if hit_words:
            snippet = line.strip()
            if len(snippet) > 72:
                snippet = snippet[:72] + "..."
            issues.append(f"{rel}:{lineno} 含套话词 {hit_words} -> {snippet}")

    # 2. 同页 / 同文件重复事实句检查（仅对页面模板与文档生效）
    if path.suffix.lower() in {".md", ".html", ".vue", ".tsx", ".jsx"}:
        seen: dict[str, list[int]] = defaultdict(list)
        for lineno, sent in strip_for_duplicate_check(path, text):
            seen[sent].append(lineno)
        for sent, lines in seen.items():
            if len(lines) >= 2:
                preview = sent[:40] + ("..." if len(sent) > 40 else "")
                issues.append(f"{rel}:第{lines}行 同文件重复出现相同表述 -> “{preview}”")

    return issues


def collect_targets(target: Path) -> list[Path]:
    if target.is_file():
        return [target]
    files: list[Path] = []
    for p in sorted(target.rglob("*")):
        if not p.is_file():
            continue
        if any(part in SKIP_DIRS for part in p.parts):
            continue
        if p.name == Path(__file__).name:
            continue
        if p.suffix.lower() in SCAN_EXTS:
            files.append(p)
    return files


def main() -> int:
    parser = argparse.ArgumentParser(description="检查界面代码与文档中的官腔套话及同页重复表述")
    parser.add_argument("target", nargs="?", type=Path, default=Path("."), help="待扫描目录或文件路径（默认当前目录）")
    parser.add_argument("--extra-ban", nargs="*", default=[], help="额外追加禁止的套话词")
    parser.add_argument("--allow-word", nargs="*", default=[], help="本项目特批允许保留的词")
    args = parser.parse_args()

    target = args.target.resolve()
    if not target.exists():
        print(f"[错误] 路径不存在：{target}", file=sys.stderr)
        return 2

    allow_set = set(args.allow_word)
    banned = tuple(dict.fromkeys([w for w in (*DEFAULT_BANNED, *args.extra_ban) if w and w not in allow_set]))

    root = target if target.is_dir() else target.parent
    files = collect_targets(target)

    all_issues: list[str] = []
    for f in files:
        all_issues.extend(check_file(f, root, banned))

    print("=" * 56)
    print(f"文案去套话与防重复检查：{target}")
    print(f"已扫描文件数：{len(files)}")
    print("=" * 56)

    if all_issues:
        print(f"\n[未通过] 共发现 {len(all_issues)} 处套话或同页/同篇重复：")
        for idx, item in enumerate(all_issues, 1):
            print(f"  {idx}. {item}")
        return 1

    print("\n[通过] 0 处套话词，0 处同页/同文档重复句子！")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
