"""离线验收。各文件仅含授权导出或脱敏训练数据。退出码 0 为符合，1 为不符合。"""
import argparse
import csv
import json
import sys
from collections import Counter
from decimal import Decimal, InvalidOperation
from pathlib import Path


class VerificationError(ValueError):
    pass


def check(condition, message):
    if not condition:
        raise VerificationError(message)


def read_json(path):
    with open(path, encoding="utf-8-sig") as stream:
        return json.load(stream)


def number(value):
    result = Decimal(str(value))
    check(result.is_finite(), "数值必须为有限十进制")
    return result


def unique(rows, key):
    index = {row[key]: row for row in rows}
    check(len(index) == len(rows), f"身份重复：{key}")
    return index


def alarms(data):
    source = unique(data["samples"], "id")
    groups = {}
    for key, row in source.items():
        groups.setdefault(row["segment"], []).append(key)
    check(set(groups) == {"A", "B"} and all(len(ids) == 2 for ids in groups.values()), "输入需要两段各两条唯一采样")
    expected_members = {"A": {"s1", "s2"}, "B": {"s3", "s4"}}
    expected_positions = {"s1": 5, "s2": 6, "s3": 50, "s4": 51}
    expected_values = {"s1": "3.50", "s2": "3.60", "s3": "3.80", "s4": "3.90"}
    for seg, members in groups.items():
        check(set(members) == expected_members[seg], f"{seg} 段源身份错误")
        for key in members:
            check(source[key]["position_m"] == expected_positions[key] and number(source[key]["value_mm"]) == number(expected_values[key]), f"{key} 源数据错误")
    check(len(data["runs"]) == 2, "需要首轮与重复聚合的两次读回")
    initial = None
    for iteration, rows in enumerate(data["runs"], 1):
        by_segment = unique(rows, "segment")
        by_event = unique(rows, "event_id")
        check(set(by_segment) == set(groups) and len(by_event) == 2, f"第{iteration}轮未生成两个独立事件")
        for segment, row in by_segment.items():
            members = groups[segment]
            check(row["sample_count"] == len(members), f"第{iteration}轮{segment}段报告{row['sample_count']}点，应为{len(members)}")
            check(Counter(row["record_ids"]) == Counter(members), f"第{iteration}轮{segment}段成员身份不符")
            check(number(row["peak_mm"]) == max(number(source[i]["value_mm"]) for i in members), f"第{iteration}轮{segment}段峰值错误")
        identities = {seg: row["event_id"] for seg, row in by_segment.items()}
        check(initial is None or identities == initial, "再次聚合意外生成新事件")
        initial = identities
    return "2轮，每轮2事件、各2点，峰值3.60和3.90 mm，事件身份不变"


def csv_values(manifest, export_file):
    expected = read_json(manifest)
    unique(expected, "record_id")
    with open(export_file, encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream)
        check(reader.fieldnames == ["record_id", "value_mm", "note"], "导出字段缺失、重复或顺序不符")
        rows = list(reader)
    check([r["record_id"] for r in rows] == [r["record_id"] for r in expected], "导出顺序或行身份不符")
    for row, actual in zip(expected, rows):
        key, target = row["record_id"], row["value_mm"]
        cell = actual["value_mm"]
        if target is None:
            check(cell == "", f"{key} 空值须保留空字段")
        else:
            try:
                check(number(cell) == number(target), f"{key} 数值不符")
            except InvalidOperation as error:
                raise VerificationError(f"{key} 数字列不可直接解析为十进制：{cell!r}") from error
        note = row["note"]
        expected_note = "'" + note if note and note[0] in "=+@-" else note
        check(actual["note"] == expected_note, f"{key} 文本保护或引号、逗号、换行的还原错误")
    return f"{len(rows)}行，按身份与顺序核过数字、空值、文本"


def trace(data, report_no, metric):
    reports = unique(data["archive"], "report_no")
    check(report_no in reports, "找不到报告号")
    report = reports[report_no]
    check(data["viewer"]["can_read"] and report["factory"] == data["viewer"]["factory"], "归档不在复核人可读范围")
    check(len(report["task_ids"]) == 1, "训练报告应仅含一个任务")
    catalog = unique(data["tasks"], "task_id")
    task = catalog[report["task_ids"][0]]
    check(task["metric"] == metric and task["factory"] == report["factory"] and task["order"] == report["order"] and task["spool"] == report["spool"], "报告归属与任务不符")
    check(number(task["limit_mm"]) == number("3.00") and task["rule"] == "LE", "冻结规则错误")
    unique(data["history"], "record_id")
    rows = [r for r in data["history"] if r["task_id"] == task["task_id"]]
    check(all((r["order"], r["spool"], r["factory"], r["metric"], r["unit"]) == (task["order"], task["spool"], task["factory"], metric, "mm") for r in rows), "采样与归档盘或任务上下文不符")
    check(len(rows) == 3 and sorted(number(r["value_mm"]) for r in rows) == [number("2.5"), number("3"), number("3.5")], "三条教学值不完整")
    for row in rows:
        result = "PASS" if number(row["value_mm"]) <= number(task["limit_mm"]) else "FAIL"
        check(row["result"] == result, "历史判定与冻结限值不一致")
    counts = Counter(r["result"] for r in rows)
    check(dict(counts) == report["counts"] and sum(counts.values()) == report["total"], "归档计数与该任务源测量不符")
    failing = [r for r in rows if r["result"] == "FAIL"]
    check([r["record_id"] for r in failing] == report["issue_record_ids"], "归档超限指向别的任务或记录")
    return f"报告{report_no} → 工单{task['order']} → 盘{task['spool']} → 任务{task['task_id']} → 记录{failing[0]['record_id']}，3.50 mm"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="case", required=True)
    sub.add_parser("d03").add_argument("observations", type=Path)
    export = sub.add_parser("d19")
    export.add_argument("expected", type=Path)
    export.add_argument("csv", type=Path)
    report = sub.add_parser("r28")
    report.add_argument("snapshot", type=Path)
    report.add_argument("--report", required=True)
    report.add_argument("--metric", default="WIRE_GAP")
    args = parser.parse_args()
    try:
        if args.case == "d03":
            message = alarms(read_json(args.observations))
        elif args.case == "d19":
            message = csv_values(args.expected, args.csv)
        else:
            message = trace(read_json(args.snapshot), args.report, args.metric)
    except (VerificationError, KeyError, OSError, ValueError, InvalidOperation, csv.Error, TypeError) as error:
        print(f"FAIL {args.case} | {error}", file=sys.stderr)
        return 1
    print(f"PASS {args.case} | {message}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
