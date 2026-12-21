"""Check normalized observations for R01–R34 without a live service. Python standard library."""
import argparse
from collections import Counter
import datetime as dt
from decimal import Decimal
from pathlib import Path
import sys

from verify_cases import alarms, check, csv_values, number, read_json, trace


def r01(d):
    checks = [(number(x) <= number(d["limit"])) == (result == "PASS") for x, result in d["rows"]]
    return (len(checks) == 3 and all(checks) and [result for _, result in d["rows"]] == ["PASS", "PASS", "FAIL"]
            and d["oldTask"] == d["archive"] == d["v1"] != d["v2"] == d["newTask"])


def r02(d):
    rows = {s:(a,b,v) for s,a,b,v in d["samples"]}
    a,b,v = rows["valid"]
    return (number(a)-number(b) == number(v) and rows["missing"][1:] == (None,None)
            and rows["mismatch"][2] is None and d["source_receipts"] == d["after_receipts"])


def r03(d):
    return (bool(d["expected_ids"]) and len(set(d["acked_ids"])) == len(d["expected_ids"])
            and d["expected_ids"] == d["acked_ids"] and all(0<n<=d["limit"] for n in d["requests_bytes"])
            and len(d["requests_bytes"]) > 1 and d["short_middle_ids"] == d["last_page_overflow_ids"] == [])


def r04(d):
    accepted = 0
    for ts, state, task in d["observations"]:
        valid = ts >= d["binding_start"] and d["window_start"] <= ts < d["window_end"]
        if valid:
            if (state, task) != ("STORED", d["expected_task"]): return False
            accepted += 1
        elif state not in ("QUARANTINED", "REJECTED") or task is not None:
            return False
    return accepted == 3 and len(d["observations"]) > accepted


def r05(d):
    first, replay, new = d["scans"]
    return (first == replay and all(a != b for a,b in zip(first,new)) and d["late_record_task"] == first[1]
            and d["old_record_source"] == first[2])


def r06(d):
    before, first, end = d["prior"], d["first"], d["replay"]
    return (first["stream"] == before["stream"]+1 == end["stream"] and first["index"] == before["index"] == first["visible"] == 0
            and first["receipt"] == "UNCONFIRMED" and end["index"] == end["visible"] == 1
            and end["ids"] == [d["source"]] and d["unrelated_before"] == d["unrelated_after"])


def r07(d):
    source = d["before"] + d["during"]
    return (len(set(source)) == len(source) == d["cursor"] == d["rates"]["submitted"]
            and d["local_ids"] == d["end_stream"] == source and d["gap_cursor"] == len(d["before"])
            and d["elapsed_s"] > 0 and d["site_signed"] == (d["target"] == "FIELD")
            and evidence_matches(d, d["target"], d["device"], d["evidence"]))


def r08(d):
    return (d["old"] == d["upgraded"] and len({r[0] for r in d["old"]}) == len(d["old"])
            and len({r[1] for r in d["old"]}) < len(d["old"]) and d["second_run_added"] == 0
            and d["applied"] == d["reapplied"])


def r09(d):
    states = ["WAITING_FIRST" if ts is None else "NO_RECENT_SAMPLE" if t-ts>d["window_s"] else "COLLECTING"
              for ts,t in zip(d["samples_at"],d["read_at"])]
    return d["started"] and len(states) == 3 and d["state"] == states and d["task_state"] == ["RUNNING"] * 3


def r10(d):
    return (d["last_id"] == max(d["incoming"], key=lambda r:r[1])[0] and d["queries"] == len(d["status"]) >= 10
            and set(d["status"]) == {200} and d["projected"] == d["baseline"])


def r11(d):
    deletable = {code for code,manual,refs in d["orders"] if manual and refs == 0}
    remaining = {row[0] for row in d["orders"]} - deletable
    return set(d["remaining"]) == remaining and Counter(d["audited_deleted"]) == Counter(sorted(deletable))


def r12(d):
    expected = dict(d["before"])
    expected[d["moved"]] = d["target"]
    return (d["before"] != expected == d["after"] and d["source_ident_before"] == d["source_ident_after"]
            and d["late_visible_spool"] == d["target"] and d["audit_entries"] == 1)


def r13(d):
    links = dict(d["generated"])
    return (not d["draft"] and len(links) == len(d["items"]) and len(set(links.values())) == len(links)
            and set(links) == set(d["items"]) and d["generated"] == d["replayed"]
            and d["states"] == {t: "CANCELLED" if i == d["removed"] else "CREATED" for i,t in links.items()})


def r14(d):
    orders, spools, specs, target_tasks = set(), set(), set(), set()
    for row in d["steps"]:
        if row[0] == "order":
            orders.add(row[1])
        elif row[0] == "spool":
            if row[2] not in orders: return False
            spools.add(row[1]); specs.add(row[3])
        elif row[0] == "task":
            if row[2] not in spools or row[1] in target_tasks: return False
            target_tasks.add(row[1])
        else:
            return False
    return (specs == set(d["source"]) and len(target_tasks) == len(spools) == 2
            and d["error_line"] == d["invalid_csv_line"] and d["writes_on_precheck"] == 0)


def r15(d):
    members = d["members_of_master"]
    return (d["master"] in d["top"] and d["child"] not in d["top"] and d["readback"] == d["child"] in members
            and members == d["after_retry_members"] and len(set(members)) == len(members) and d["categories_enabled"] == 8)


def r16(d):
    ids = set(d["base"]) | {r[0] for r in d["increment"]}
    return (d["display"] == sorted(ids, key=lambda i:d["times"][i]) and d["failed_refresh"] == d["base"]
            and d["after_filter_count"] == len(ids) and all(d["times"][i] == ts for i,ts in d["increment"]))


def r17(d):
    lo, hi = d["zoom"]
    return (d["main"] == d["overview"] and d["main_y"] == d["overview_y"]
            and d["main_zoom"] == [i for i,ts,_ in d["main"] if lo<=ts<=hi]
            and d["overview_after_zoom"] == [row[0] for row in d["main"]])


def r19(d):
    flow = ["PENDING","PROCESSING","HANDLED","PROCESSING","HANDLED","VERIFIED_CLOSED"]
    return (d["history"] == flow == d["drawer"] and d["after_reload"] == flow[-1]
            and len(d["actors"]) == len(flow) == len(d["event_ids"])
            and all(d["actors"]) and len(set(d["event_ids"])) == 1)


def r20(d):
    old = Counter(s for _,s in d["prior"])
    all_records = d["prior"] + d["added"]
    return (len(set(i for i,_ in all_records)) == len(all_records) and old == d["frozen_counts"] == d["reopened_counts"]
            and Counter(s for _,s in all_records) == d["current_counts"] and d["archived_digest"] == d["reopened_digest"])


def r21(d):
    flat = [r for page in d["pdf_pages"] for r in page]
    return (flat == d["task_rows"] and len(flat) == len(set(flat)) and d["pdf_pages"] == d["preview_pages"]
            and d["archive"] == d["export_ref"] and len(d["boxes"]) == len(d["pdf_pages"])
            and all(1 <= page <= len(d["pdf_pages"]) and 0<=top<bottom<=height for page,top,bottom,height in d["boxes"]))


def r22(d):
    times = list(map(dt.datetime.fromisoformat, d["utc"]))
    tz = dt.timezone(dt.timedelta(hours=8))
    days = Counter(t.astimezone(tz).date().isoformat() for t in times)
    lo, hi = dt.datetime.fromisoformat(d["start"]), dt.datetime.fromisoformat(d["end"])
    return days == d["day_counts"] and d["window_indices"] == [i for i,t in enumerate(times) if lo<=t<hi]


def r23(d):
    expected = dict(d["queue_before"]); factory = d["writer_factory"]
    unique_ids = set(d["accepted_ids"])
    expected[factory] -= len(unique_ids)
    return (d["viewer_code"] == 403 and d["viewer_after"] == d["queue_before"] and d["writer_after"] == expected
            and len(unique_ids) == len(d["accepted_ids"]) and all(d["id_factories"][i] == factory for i in unique_ids))


def r24(d):
    selected = [i for i,m in d["stored"] if m in d["enabled"]]
    return (d["ui"] == selected and d["scoped_total"] == len(selected)
            and [i for i,_ in d["stored"]] == d["visible_after_all"] and d["search_code"] == d["default_code"] == 200)


def r25(d):
    return d["entry"] == d["same_on_return"] and d["source_id"] == d["reopened_id"] and d["empty_other"] == []


def r26(d):
    return (d["viewport"] == 1600 and d["status_width"] == 164 and d["pagination_width"] == 88
            and d["baseline_widths"] == d["expanded_widths"] and d["date_text_width"] <= d["date_inner_width"]
            and len(d["action_group_rows"]) == 3 and len(set(d["action_group_rows"])) == 1)


def r29(d):
    stages = [["TRANSPORT_OK","WAITING_ACK"],["RETRY","WAITING_ACK"],["BUSINESS_ACK","CONFIRMED"],["DUPLICATE_ACK","CONFIRMED"]]
    return (d["key"] == d["ack_key"] and d["events"] == stages and d["confirmed_objects"] == 1
            and evidence_matches(d, d["handover"], d["remote"], d["evidence_ref"])
            and d["evidence_meta"]["business_key"] == d["ack_key"])


def r30(d):
    return (d["frozen_task_rule"] == d["old_rule"] == d["retired"] not in d["selection"]
            and d["new_task_rule"] in d["selection"] and d["source_spec"] in d["current_eligible"]
            and set(d["audit_objects"]) == {d["source_spec"], d["new_task_rule"]} and d["viewer_writes"] == 0)


def r31(d):
    return (d["assigned"] == d["decoded_png"] == d["decoded_zip"] and d["assigned"][-1] in ("ODM","EDGE")
            and d["after_invalid_image"] == d["after_wrong_device"] == d["before_binding"]
            and ("图片" in d["feedback"] or "条码" in d["feedback"])
            and evidence_matches(d, d["hardware_mode"], d["device_ref"], d["evidence_ref"])
            and d["evidence_meta"]["bound_device"] == d["assigned"][2])


def r32(d):
    statuses = Counter(s for b,s in d["events"] if b == d["batch"])
    local = dt.datetime.fromisoformat(d["utc"]).astimezone(dt.timezone(dt.timedelta(hours=8)))
    return (statuses == d["counts"] and sum(statuses.values()) == len(d["events"])
            and local.strftime("%Y-%m-%d %H:%M:%S") == d["screen_time"] and bool(d["actor"])
            and set(d["public_fields"]) <= {"batch","status","actor","received_at","trace_id"})


def r33(d):
    failed = [key for key,(_,run) in d["first"].items() if run is None]
    route, command, retry_run = d["retry"]
    expected = {device:[run if run else retry_run] for device,(_,run) in d["first"].items()}
    return (failed == [route] and command == d["first"][route][0] and d["end"] == expected
            and len({runs[0] for runs in expected.values()}) == len(expected))


def r34(d):
    return (d["pg_cut"] == d["ts_cut"] == d["config_cut"] and bool(d["pg_cut"])
            and d["source"] == d["restored"] and {r[2] for r in d["restored"]} == set(d["restored_pages"])
            and d["elapsed_s"] > 0 and evidence_matches(d, d["target"], d["instance"], d["evidence_ref"])
            and d["evidence_meta"]["cut"] == d["pg_cut"])


def evidence_matches(data, target, entity, reference):
    meta = data["evidence_meta"]
    return (target in {"LAB", "SIMULATED", "FIELD"} and bool(entity) and bool(reference) and bool(data["run_id"])
            and meta["reference"] == reference and meta["entity"] == entity
            and meta["target"] == target and meta["run_id"] == data["run_id"]
            and (target != "FIELD" or bool(meta.get("site_acceptance_ref"))))


RULES = {int(name[1:]):function for name,function in list(globals().items())
         if name.startswith("r") and name[1:].isdigit() and callable(function)}
HERE = Path(__file__).resolve().parent


def observation(case, path, expected):
    if case == 18:
        return alarms(read_json(path))
    if case == 27:
        return csv_values(expected or HERE / "fixtures/d19-expected.json", path)
    if case == 28:
        return trace(read_json(path), "RPT-TRAIN-01", "WIRE_GAP")
    check(RULES[case](read_json(path)), "观测的身份、数量、数值、状态或范围不符合本组业务断言")
    return "观测符合本组断言"


def fixture(case, kind):
    custom = {18:("d03", "json"),27:("d19","csv"),28:("r28","json")}
    if case in custom:
        name, suffix = custom[case]
        return HERE / "fixtures" / f"{name}-{kind}.{suffix}"
    return HERE / "observations" / f"R{case:02d}-{kind}.json"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("case", choices=[f"R{i:02d}" for i in range(1,35)])
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--sample", choices=("good","bad"))
    source.add_argument("--input", type=Path, help="归一化观测JSON；R27为CSV")
    parser.add_argument("--expected", type=Path, help="R27独立源清单JSON")
    args = parser.parse_args()
    case = int(args.case[1:])
    try:
        message = observation(case, args.input or fixture(case,args.sample),args.expected)
    except (KeyError, ValueError, OSError, TypeError, ArithmeticError, IndexError) as error:
        print(f"FAIL {args.case}: {error}", file=sys.stderr)
        return 1
    print(f"PASS {args.case}: {message}（只核对观测，未启动产品）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
