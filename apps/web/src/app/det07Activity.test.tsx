import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TaskActivityPanel } from "../live/ActivityStatus";
import type { ApiClient, Task, TaskActivity } from "../live/api";

const activity = (changed: Partial<TaskActivity> = {}): TaskActivity => ({
  as_of: "2026-12-14T02:42:34.450Z", observation_seconds: 30,
  task_state: "RUNNING", communication: "ONLINE", last_heartbeat_at: "2026-12-14T02:42:31.813228Z",
  sampling: "NO_RECENT_DATA", received_age_seconds: 78665, sample_age_seconds: 225152,
  latest: {
    record_id: "r", received_at: "2026-12-13T04:51:29.033201Z", sample_time: "2026-12-11T12:10:01.933000Z",
    value: "3.643200", unit: "mm", data_status: "VALID", receipt_status: "STORED", quality_result: "FAIL"
  },
  ...changed
});
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function render(request: () => Promise<TaskActivity>, id = "first", state = "RUNNING") {
  const api = { request } as unknown as ApiClient;
  const task = { id, state, version: "1" } as Task;
  await act(async () => root.render(<TaskActivityPanel api={api} task={task} compact />));
}

test("心跳在线但本任务久未更新只显示一次，标明北京时间的完整日期和末次判定", async () => {
  await render(async () => activity());
  expect(host.textContent).toContain("任务运行中");
  expect(host.textContent).toContain("通信在线");
  expect(host.textContent).toContain("21 小时 51 分钟无新数据");
  expect(host.textContent).not.toMatch(/近期未更新|暂无新数据|采集中|任务仍在运行/);
  expect(host.textContent).toContain("末次接收");
  expect(host.textContent).toContain("2026-12-13 12:51:29");
  expect(host.textContent).not.toContain(".033201");
  expect(host.querySelector("time")?.title).toContain("2026-12-13 12:51:29.033201");
  expect(host.textContent).toMatch(/有效.*超限/);
});

test("任务结束后不再展示实时采集和通信状态，保留末次历史判定", async () => {
  const request = vi.fn(async () => activity({ task_state: "ENDED", sampling: "RECENT_DATA", received_age_seconds: 0 }));
  await render(request, "ended", "ENDED");
  await act(async () => vi.advanceTimersByTimeAsync(20000));
  expect(request).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("已结束");
  expect(host.textContent).not.toMatch(/采集中|通信在线|近期收到|无新数据/);
  expect(host.textContent).toContain("超限");
});

test("切换任务时先到的终态立即生效，保留有效性的历史判定", async () => {
  await render(async () => activity({ task_state: "ENDED" }));
  expect(host.textContent).toContain("已结束");
  expect(host.textContent).not.toMatch(/任务运行中|通信在线|无新数据/);
  await render(async () => activity({ latest: { ...activity().latest!, data_status: "MISSING", value: null, quality_result: "NOT_EVALUATED" } }));
  expect(host.textContent).toContain("缺测");
  expect(host.textContent).not.toMatch(/超限|符合|NOT_EVALUATED/);
});

test("数据超过观察窗口后显示本任务等待时长，悬浮说明区分告警阈值与实际等待时长", async () => {
  await render(async () => activity({ received_age_seconds: 91160 }));
  expect(host.textContent).toContain("1 天 1 小时无新数据");
  expect(host.querySelector('[title*="30 秒"]')?.getAttribute("title")).toContain("超过 30 秒");
});

test("等待首条、迟到补传、离线仍接收和采集中按状态区分，不重复显示通信离线", async () => {
  await render(async () => activity({ latest: null, received_age_seconds: null, sampling: "NO_DATA" }));
  expect(host.textContent).toContain("等待首条数据");
  expect(host.textContent).not.toMatch(/末次接收|尚无末次数据|采集中/);
  await render(async () => activity({ sampling: "DELAYED_DATA", received_age_seconds: 1 }));
  expect(host.textContent).toContain("补传");
  expect(host.textContent).not.toContain("采集中");
  await render(async () => activity({ communication: "OFFLINE", sampling: "RECENT_DATA", received_age_seconds: 1 }));
  expect(host.textContent?.match(/通信离线/g)).toHaveLength(1);
  expect(host.textContent).toContain("收到数据");
  await render(async () => activity({ sampling: "RECENT_DATA", received_age_seconds: 1 }));
  expect(host.textContent).toContain("采集中");
  expect(host.textContent).not.toContain("近期收到数据");
});

test("隐藏期间停止请求，恢复失败不再显示过期在线状态，切换任务清空旧末次记录", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const request = vi.fn<() => Promise<TaskActivity>>()
    .mockResolvedValueOnce(activity({ sampling: "RECENT_DATA", received_age_seconds: 1 }))
    .mockRejectedValueOnce(new Error("NETWORK_ERROR"));
  await render(request);
  visibility.mockReturnValue("hidden");
  await act(async () => vi.advanceTimersByTimeAsync(35000));
  expect(request).toHaveBeenCalledTimes(1);
  visibility.mockReturnValue("visible");
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(request).toHaveBeenCalledTimes(2);
  expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);
  expect(host.textContent).toContain("失败");
  expect(host.textContent).toContain("超限");
  expect(host.textContent).not.toMatch(/通信在线|采集中|NETWORK_ERROR/);
  await render(async () => { throw new Error("NETWORK_ERROR"); }, "second");
  expect(host.textContent).toContain("读取失败");
  expect(host.textContent).not.toMatch(/超限|末次接收|NETWORK_ERROR/);
});
