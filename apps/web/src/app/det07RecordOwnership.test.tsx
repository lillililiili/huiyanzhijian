import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { Measurements } from "../live/Measurements";
import { AnomalyRecords } from "../live/AnomalyRecords";
import { ApiClient, emptyWorkspace, taskOrderOptions, type Measurement, type Task } from "../live/api";
import { matchDefect } from "../live/defectMatch";

vi.mock("../live/DefectExamples", () => ({
  DefectExamples: ({task}: {task?: Task}) => <span data-testid="photo-task">{task?.id}</span>
}));
const task = (id: string) => ({
  id, odm_line_id: "单号-" + id, metric_code: "WIRE_GAP", context_snapshot: {},
  rule_snapshot: { approval_state: "APPROVED", comparison: { operator: "LE", upper: "2.6", lower: null } }
} as Task);
const data = {...emptyWorkspace, tasks: [task("new"), task("old"), task("context")]};
test("同单补建轮次按实际开始时间区分，显示顺序不决定轮次", () => {
  const base = {...task("origin"), created_at: "2026-12-11T01:40:21Z", started_at: "2026-12-11T01:40:07Z"};
  const repeat = (round:number, started_at:string) => ({
    ...base, id: "round" + round, started_at, created_at: "2026-12-14T04:04:02Z",
    context_snapshot: {...base.context_snapshot, scan_execution:{
      source_task_id: "origin", source_task_code: "T1", previous_task_id: round===2?"origin":"round2", round
    }}
  });
  const options = taskOrderOptions([repeat(3,"2026-12-11T02:41:06Z"), base, repeat(2,"2026-12-11T01:41:00Z")], data, true);
  expect(options.map(o=>o.label)).toEqual([
    "单号-origin · 第 3 轮 · 2026-12-11 10:41:06",
    "单号-origin · 第 1 轮 · 2026-12-11 09:40:07",
    "单号-origin · 第 2 轮 · 2026-12-11 09:41:00"
  ]);
});
const sample = {
  id: "record", task_id: "new", value: "2.6000000001", unit: "mm", metric_code: "WIRE_GAP",
  quality_result: "FAIL", receipt_status: "STORED", received_at: "2026-12-14T02:45:10Z",
  raw_payload: { task_id: "old", sample_time: "2026-12-14T02:45:09Z", data_status: "VALID", device_id: "dev" },
  business_context: { task_id: "context", spool_code: "过期盘号" }
} as Measurement;

test("图片匹配以平台归属为准。只有缺字段的旧接口才能回退", () => {
  expect(matchDefect(sample, task("new")).direction).toBe("HIGH");
  expect(matchDefect(sample, task("old")).direction).toBeUndefined();
  const isolated = {...sample, task_id: null};
  expect(matchDefect(isolated, task("context")).direction).toBeUndefined();
  expect(matchDefect(isolated, task("old")).direction).toBeUndefined();
  const legacy = {...sample, task_id: undefined};
  expect(matchDefect(legacy, task("context")).direction).toBe("HIGH");
  expect(matchDefect({...legacy, business_context: null}, task("old")).direction).toBe("HIGH");
});

let root: Root | undefined;
afterEach(async () => {
  if(root) await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

test.each(["历史检测", "超限测点"])("%s列表、详情和图片使用同一归属，保留原始报文", async view => {
  const api = new ApiClient();
  const rows = [sample, {...sample, id: "isolated", task_id: null, receipt_status: "QUARANTINED"}];
  vi.spyOn(api, "request").mockResolvedValue({ items: rows, total: 2, has_more: false });
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(view === "历史检测"
    ? <Measurements api={api} data={data} params={new URLSearchParams()} />
    : <AnomalyRecords api={api} data={data} params={new URLSearchParams("tab=raw_fails")} />));
  const [corrected, isolated] = host.querySelectorAll("tbody tr");
  expect(corrected.querySelector('a[href^="#task?id=new&"]')?.textContent).toBe("单号-new");
  expect(corrected.textContent).not.toContain("过期盘号");
  expect(isolated.querySelector("a")).toBeNull();
  expect(isolated.textContent).not.toMatch(/单号-|过期盘号/);
  await act(async () => corrected.querySelector("button")!.click());
  const detail = document.querySelector('[role="dialog"]')!;
  expect(detail.querySelector('a[href^="#task?id=new&"]')).toBeTruthy();
  expect(detail.querySelector('[data-testid="photo-task"]')?.textContent).toBe("new");
  expect(JSON.parse(detail.querySelector("pre")!.textContent!).task_id).toBe("old");
});
