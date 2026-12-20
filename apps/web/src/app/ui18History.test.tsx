import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Measurements } from "../live/Measurements";
import { ApiClient, emptyWorkspace } from "../live/api";
import { downloadFile } from "../ui/download";
import { businessRedirect } from "../live/LiveApp";
import { parseHash } from "./hashRoute";

vi.mock("../ui/download", async original => ({
  ...await original<typeof import("../ui/download")>(), downloadFile:vi.fn()
}));

let root:Root, host:HTMLDivElement;
beforeEach(() => {
  vi.stubEnv("VITE_ENABLED_METRICS","WIRE_GAP");
  host=document.createElement("div");
  document.body.append(host);
  root=createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.history.replaceState(null,"","#");
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
async function mount(query="",more=false) {
  const api=new ApiClient();
  const request=vi.spyOn(api,"request").mockImplementation(async path=>({
    items:[],total:0,has_more:more&&!path.includes("cursor="),next_cursor:"page-two",as_of:"2026-12-18T04:00:00Z"
  }));
  window.history.replaceState(null,"","#history?"+query);
  await act(async ()=>root.render(<Measurements api={api} data={emptyWorkspace} params={new URLSearchParams(query)}/>));
  return request;
}
async function click(label:string) {
  const button=[...host.querySelectorAll("button")].find(b=>b.textContent?.startsWith(label));
  expect(button,label).toBeTruthy();
  await act(async ()=>button!.click());
}
async function tick() {
  await act(async ()=>vi.advanceTimersByTimeAsync(5000));
}

test("旧超限入口保留筛选、时间和盘号，多指标仍用原页签",()=>{
  const old=parseHash("#alarms?tab=raw_fails&task_id=t&spool_id=s&device_id=d&from=2026-12-01&limit=50");
  const target=parseHash(businessRedirect(old));
  expect(target.route).toBe("history");
  expect(Object.fromEntries(target.params)).toEqual({quality:"FAIL",task_id:"t",spool:"s",device_id:"d",from:"2026-12-01",limit:"50",return_to:"alarms"});
  expect(businessRedirect(parseHash("#alarms?tab=raw_fails"))).toBe("history?quality=FAIL&watch=1&return_to=alarms");
  expect(businessRedirect(parseHash("#alarms"))).toBe("");
  vi.stubEnv("VITE_ENABLED_METRICS","ALL");
  expect(businessRedirect(old)).toBe("");
});

test("仅保留快捷判定，查询和排障导出使用同一筛选范围",async ()=>{
  await mount();
  expect(host.querySelector('select[name=quality]')).toBeNull();
  expect(host.textContent).not.toContain("刷新查询");
  expect(host.textContent).not.toContain("导出原始JSON");
  await click("仅超限项");
  await click("技术排障");
  await click("导出原始JSON");
  expect(JSON.parse(String(vi.mocked(downloadFile).mock.calls[0][1])).filters.quality).toBe("FAIL");
  await click("查询");
  expect(window.location.hash).toContain("quality=FAIL");
});
test("同条件查询也刷新，普通历史不定时重载",async ()=>{
  vi.useFakeTimers();
  const request=await mount("quality=FAIL&limit=25");
  await tick();
  expect(request).toHaveBeenCalledTimes(1);
  await click("查询");
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1][0]).toContain("quality=FAIL");
});
test("仅从实时超限入口进入时轮询，支持暂停、翻页和恢复",async ()=>{
  vi.useFakeTimers();
  const request=await mount("quality=FAIL&watch=1&return_to=alarms",true);
  expect(host.querySelector('a[href="#alarms"]')).toBeTruthy();
  await tick();
  expect(request).toHaveBeenCalledTimes(2);
  await click("暂停自动刷新");
  await tick();
  expect(request).toHaveBeenCalledTimes(2);
  await click("继续自动刷新");
  await click("下一页");
  await tick();
  expect(request).toHaveBeenCalledTimes(3);
  await click("上一页");
  await tick();
  expect(request).toHaveBeenCalledTimes(4);
  await click("全部记录");
  const n=request.mock.calls.length;
  await tick();
  expect(request).toHaveBeenCalledTimes(n);
  expect(host.textContent).not.toContain("暂停自动刷新");
});
test.each(["from=2026-12-01T00:00:00Z","alarm_id=one","to=2026-12-17T00:00:00Z"])("固定范围不启动实时刷新 %s",async q=>{
  vi.useFakeTimers();
  const request=await mount("quality=FAIL&watch=1&return_to=alarms&"+q);
  await tick();
  expect(request).toHaveBeenCalledTimes(1);
  expect(host.textContent).not.toContain("暂停自动刷新");
});

test("暂停后重新查询仍保留实时入口",async ()=>{
  await mount("quality=FAIL&watch=1&return_to=alarms");
  await click("暂停自动刷新");
  await click("查询");
  expect(window.location.hash).toContain("watch=paused");
});
test("清空筛选也重置尚未提交的时间",async ()=>{
  await mount();
  window.history.replaceState(null,"","#history");
  const date=host.querySelector<HTMLInputElement>('[type="datetime-local"]')!;
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(date,"2026-12-01T08:00");
    date.dispatchEvent(new Event("input",{bubbles:true}));
  });
  const value=()=>host.querySelector<HTMLInputElement>('[name="from"]')!.value;
  expect(value()).not.toBe("");
  await act(async()=>host.querySelector<HTMLAnchorElement>('a[href="#history"]')!.click());
  expect(value()).toBe("");
});
test("返回暂停的超限列表后由用户恢复刷新",async ()=>{
  vi.useFakeTimers();
  const request=await mount("quality=FAIL&watch=paused&return_to=alarms");
  await tick();
  expect(request).toHaveBeenCalledTimes(1);
  await click("继续自动刷新");
  await tick();
  expect(request).toHaveBeenCalledTimes(2);
});
