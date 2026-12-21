#!/usr/bin/env python3
"""提测与合并前仓库自检工具（零第三方依赖，Python 3.9+ 直接运行）。

检查内容：
1. AGENTS.md 是否超过字节上限（默认 8192 字节 / 8 KB）；
2. 当前 Git 未提交或相对基准分支的改动，是否全部在允许目录（--allow）之内；
3. 已存在于 Git HEAD（或基准分支）的历史 .sql 迁移文件是否被原地修改或删除；
4. 本次新增代码行是否残留 Git 冲突标记、常见私钥头或开发者本机盘符绝对路径。
"""
from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

CONFLICT_RE = re.compile(r"^(<{7}|={7}|>{7})(?:\s|$)")
ABS_PATH_RE = re.compile(
    r"(?:[A-Za-z]:(?:\\{1,2}|/)(?:Users|Documents|Desktop|workspace|project|work|home)\b|/Users/[A-Za-z0-9._-]+/|/home/[A-Za-z0-9._-]+/)",
    re.IGNORECASE,
)
SECRET_RE = re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----")


def run_git(repo: Path, *args: str) -> tuple[int, str]:
    proc = subprocess.run(
        ["git", *args],
        cwd=repo,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    return proc.returncode, (proc.stdout or "").strip()


def normalize_prefix(prefix: str) -> str:
    clean = prefix.strip().replace("\\", "/").lstrip("./")
    return clean


def matches_allowed(rel_path: str, allowed_prefixes: list[str]) -> bool:
    rel = rel_path.replace("\\", "/")
    for p in allowed_prefixes:
        if rel == p.rstrip("/") or rel.startswith(p.rstrip("/") + "/"):
            return True
    return False


def collect_changed_files(repo: Path, base: str | None) -> tuple[list[tuple[str, str]], bool]:
    """返回 [(状态码, 相对路径), ...] 以及是否为有效 Git 仓库。"""
    code, inside = run_git(repo, "rev-parse", "--is-inside-work-tree")
    if code != 0 or inside != "true":
        return [], False

    items: dict[str, str] = {}
    diff_target = [base] if base else ["HEAD"]
    rc, out = run_git(repo, "diff", "--name-status", *diff_target)
    if rc != 0:
        # 可能是尚无首次 commit 的新仓库，退化为读取 status
        rc_s, out_s = run_git(repo, "status", "--porcelain")
        if rc_s == 0 and out_s:
            for line in out_s.splitlines():
                if len(line) >= 4:
                    status = line[:2].strip() or "M"
                    path = line[3:].strip().strip('"')
                    items[path] = status
        return sorted((st, p) for p, st in items.items()), True

    for line in out.splitlines():
        parts = line.split("\t")
        if len(parts) >= 2:
            status = parts[0].strip()
            path = parts[-1].strip()
            items[path] = status

    # 同时收集未跟踪的新文件
    _, untracked = run_git(repo, "ls-files", "--others", "--exclude-standard")
    for line in untracked.splitlines():
        p = line.strip()
        if p and p not in items:
            items[p] = "A"

    return sorted((st, p) for p, st in items.items()), True


def is_sql_migration(rel_path: str) -> bool:
    lower = rel_path.replace("\\", "/").lower()
    if not lower.endswith(".sql"):
        return False
    keywords = ("migration", "migrations", "migrate", "flyway", "liquibase", "db/sql", "sql/")
    return any(k in lower for k in keywords) or bool(re.search(r"(?:^|/)\d{2,}[_-].*\.sql$", lower))


def scan_added_lines(repo: Path, rel_paths: list[str]) -> list[str]:
    issues: list[str] = []
    text_exts = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".go", ".java", ".vue", ".html", ".css", ".sql", ".yaml", ".yml", ".json"}
    for rel in rel_paths:
        full = repo / rel
        if not full.is_file() or full.suffix.lower() not in text_exts:
            continue
        try:
            lines = full.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        for idx, line in enumerate(lines, 1):
            if CONFLICT_RE.search(line):
                issues.append(f"{rel}:{idx} 发现未解决的 Git 合并冲突标记")
            if SECRET_RE.search(line):
                issues.append(f"{rel}:{idx} 疑似包含明文私钥头，请立即移除")
            if ABS_PATH_RE.search(line):
                issues.append(f"{rel}:{idx} 疑似写死了本机绝对路径（换机器会报错）：{line.strip()[:80]}")
    return issues


def main() -> int:
    parser = argparse.ArgumentParser(description="提测与合并前仓库边界与防坑自检")
    parser.add_argument("--repo", type=Path, default=Path("."), help="项目根目录（默认当前目录）")
    parser.add_argument("--max-agents-bytes", type=int, default=8192, help="AGENTS.md 最大允许字节数（默认 8192）")
    parser.add_argument("--base", type=str, default=None, help="对比的 Git 基准分支或提交（默认对比当前 HEAD）")
    parser.add_argument("--allow", nargs="*", default=[], help="本次任务允许改动的相对目录或文件前缀列表")
    args = parser.parse_args()

    repo = args.repo.resolve()
    if not repo.is_dir():
        print(f"[错误] 找不到项目目录：{repo}", file=sys.stderr)
        return 2

    errors: list[str] = []
    notes: list[str] = []

    # 1. 检查 AGENTS.md 体积
    agents_file = repo / "AGENTS.md"
    if agents_file.is_file():
        size = agents_file.stat().st_size
        if size > args.max_agents_bytes:
            errors.append(
                f"AGENTS.md 当前为 {size} 字节，超出上限 {args.max_agents_bytes} 字节！"
                f"请把历史交接流水账移到 docs/WORKPACKAGE_HISTORY.md。"
            )
        else:
            notes.append(f"AGENTS.md 体积正常（{size} / {args.max_agents_bytes} 字节）")
    else:
        notes.append("根目录下未找到 AGENTS.md（已跳过体积检查）")

    # 2. 检查 Git 变更范围与历史 SQL 迁移只增不改
    changed, is_git = collect_changed_files(repo, args.base)
    allowed_prefixes = [normalize_prefix(p) for p in args.allow if p.strip()]

    if not is_git:
        notes.append("当前目录尚未初始化 Git，已跳过变更范围与旧迁移对比，仅扫描目录内源码文件")
        candidate_files = [
            str(p.relative_to(repo).as_posix())
            for p in repo.rglob("*")
            if p.is_file() and ".git" not in p.parts and "node_modules" not in p.parts
        ]
    else:
        notes.append(f"检测到 Git 变更文件共 {len(changed)} 个")
        candidate_files = []
        for status, rel_path in changed:
            code_letter = status[0].upper()
            if code_letter != "D":
                candidate_files.append(rel_path)

            if allowed_prefixes and not matches_allowed(rel_path, allowed_prefixes):
                errors.append(f"改动越界：{rel_path}（状态 {status}）不在本次允许路径 {allowed_prefixes} 内")

            if is_sql_migration(rel_path) and code_letter in {"M", "D", "R"}:
                errors.append(
                    f"违反迁移只增不改红线：{rel_path}（状态 {status}）是已存在的历史 SQL 迁移文件，"
                    f"严禁原地修改或删除，请新建下一个序号的迁移脚本！"
                )

    # 3. 扫描冲突标记、私钥与硬编码本机路径
    errors.extend(scan_added_lines(repo, candidate_files))

    print("=" * 56)
    print(f"仓库提测防坑自检：{repo}")
    print("=" * 56)
    for n in notes:
        print(f"  [信息] {n}")

    if errors:
        print(f"\n[未通过] 共发现 {len(errors)} 项问题需要处理：")
        for idx, err in enumerate(errors, 1):
            print(f"  {idx}. {err}")
        return 1

    print("\n[通过] 全部检查项正常，可以继续跑测试与真机页面回读！")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
