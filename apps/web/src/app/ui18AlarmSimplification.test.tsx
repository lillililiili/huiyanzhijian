import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { AnomalyRecords } from "../live/AnomalyRecords";
import { ApiClient, emptyWorkspace } from "../live/api";

let root: Root, host: HTMLDivElement;
async function mount(permissions: string[], scope = "WIRE_GAP") {
  vi.stubEnv("VITE_ENABLED_METRICS", scope);
  const api = new ApiClient();
  const user = { id: "u", username: "u", name: "质检", factory_id: "f", permissions };
  const request = vi.spyOn(api, "request").mockImplementation(async path => {
    if (path === "/alarms:aggregate") return { total_fail_points: 8, created_alarms: 1, updated_alarms: 2 };
    return { items: [], total: 0, has_more: false };
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(
    <AnomalyRecords api={api} data={emptyWorkspace} params={new URLSearchParams()} user={user} />
  ));
  return request;
}

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find(b => b.textContent === label);
  expect(button?.disabled, label).toBe(false);
  await act(async () => button!.click());
}

test.each(["alarms:write", "audit:read", "data:read"])("单独持有 %s 时只显示超限记录链接，隐藏维护和重复页签", async permission => {
  const request = await mount([permission]);
  expect(host.querySelector(".alarms-workbench-tabs")).toBeNull();
  expect(host.querySelector('a[href="#history?quality=FAIL&watch=1&return_to=alarms"]')?.textContent).toBe("查看实时超限记录");
  expect(host.textContent).not.toMatch(/报警维护|重新合并报警|超限采样明细/);
  await click("刷新最新");
  expect(request.mock.calls.some(([path]) => path.startsWith("/measurements"))).toBe(false);
});

test("报警维护仅在管理员确认后执行一次，取消不发请求", async () => {
  const request = await mount(["alarms:write", "audit:read"]);
  expect(host.textContent).not.toContain("重新合并报警");
  await click("报警维护");
  expect(document.querySelector('[role="dialog"]')?.textContent).toMatch(/重新合并报警.*全厂/);
  await click("取消");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(request.mock.calls.some(([path]) => path === "/alarms:aggregate")).toBe(false);
  await click("报警维护");
  await click("确认合并");
  expect(request.mock.calls.filter(([path]) => path === "/alarms:aggregate")).toEqual([["/alarms:aggregate", {}]]);
  expect(host.textContent).toContain("新建报警 1 个，更新 2 个");
});

test("多指标保留超限采样明细页签和原有合并按钮", async () => {
  const request = await mount(["alarms:write"], "ALL");
  expect(host.textContent).toContain("超限采样明细");
  expect(host.textContent).toContain("重新合并报警");
  expect(request.mock.calls.some(([path]) => path.startsWith("/measurements?"))).toBe(true);
});
