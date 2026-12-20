import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { ApiClient, Commands, emptyWorkspace } from "../live/api";
import { Specifications } from "../live/CatalogPages";
import { getVisibleBusinessImportKinds, prepareBusinessImport } from "../live/importBusiness";
import { csvText, importTemplate, parseCsv, readImportCsv } from "../live/importCsv";
import { headersFor, type Refs } from "../live/importRegistry";
import { businessBreadcrumbTitle, businessDocumentTitle, documentTitle } from "./hashRoute";
import { LoginPage } from "./shell/LoginPage";

let host: HTMLDivElement, root: Root;
async function render(page: ReactNode) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(page));
}

afterEach(() => {
  if (host?.isConnected) act(() => root.unmount());
  host?.remove();
  vi.restoreAllMocks();
});

it.each(["线缆质量管控平台", "管理后台"])("%s 登录顶栏只保留品牌图标", async applicationName => {
  await render(<LoginPage authenticate={async () => {}} applicationName={applicationName} />);
  const header = host.querySelector(".login-top")!;
  expect(header.children).toHaveLength(1);
  expect(header.querySelector("img")?.alt).toContain("慧眼智检");
  expect(header.textContent?.trim()).toBe("");
});

it("离线原型保留原登录顶栏和规格标题", async () => {
  await render(<LoginPage />);
  expect(host.querySelector(".login-top")?.textContent).toMatch(/35–220kV 高压电缆\s+\|\s+四项关键指标量测/);
  expect(documentTitle("specs")).toBe("高压电缆产品规格档案 · 慧眼智检");
});

it("规格面包屑、网页标题与正式菜单一致", () => {
  expect(businessBreadcrumbTitle("specs", new URLSearchParams())).toBe("产品规格档案");
  expect(businessDocumentTitle("specs")).toBe("产品规格档案 · 慧眼智检");
});

const user = { id: "u", username: "qa", name: "质检员", factory_id: "f", permissions: ["catalog:write"] };

it.each(["新增规格", "编辑规格"])("%s 的电压初值与必填状态", async action => {
  const editing = action === "编辑规格";
  const api = new ApiClient();
  const params = new URLSearchParams(editing ? "id=s1" : "");
  const spec = { id: "s1", voltage_kv: "10.500", conductor_area_mm2: "300", applicability: [] };
  vi.spyOn(api, "request").mockImplementation(async path =>
    editing && path === "/catalog/specifications/s1" ? spec : { items: [], total: 0 });
  await render(<Specifications api={api} commands={new Commands(api)} data={emptyWorkspace}
    user={user} params={params} refresh={async () => {}} />);
  await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === action)!.click());
  const input = document.querySelector<HTMLInputElement>('.modal input[name="voltage_kv"]')!;
  expect(input.required).toBe(true);
  expect(input.value).toBe(editing ? "10.5" : "");
  if (!editing) expect(input.placeholder).toBe("例如：10、35、110");
});

const kind = getVisibleBusinessImportKinds().find(k => k.id === "spec")!;
function readSpecification(voltage: string) {
  const [head, guide] = parseCsv(importTemplate(kind));
  const row = ["数据", "新增", "JX-300", "铜丝屏蔽线缆", voltage, "300", "1", "铜丝", "是",
    "YJV 6/10kV", "", "", "", "铜丝屏蔽:铜丝间隙", "规格建档"];
  return readImportCsv(csvText([head, guide, row]), headersFor(kind), kind);
}

it("线缆规格 CSV 的电压说明与录入规则一致", () => {
  expect(kind.fields.find(f => f.label === "电压kV")?.hint).toBe("大于0（最高1000），最多3位小数");
});

it("兼容旧规格模板的原始说明行，仍拒绝篡改其他说明", () => {
  const [head, guide, row] = parseCsv(importTemplate(kind));
  const headers = headersFor(kind);
  guide[headers.indexOf("电压kV")] = "必填；35～220，最多3位小数";
  row[0] = "数据";
  row[headers.indexOf("规格编号")] = "JX-010";
  const read = () => readImportCsv(csvText([head, guide, row]), headers, kind);
  expect(read()[0]["电压kV"]).toBe("10");
  guide[headers.indexOf("芯数")] = "任意数值";
  expect(read).toThrow("第2行 · 字段「行类型」");
});

it("旧规格示例只改行类型仍拦截，真实 35 kV 规格可继续使用", () => {
  const [head, , row] = parseCsv(importTemplate(kind));
  const headers = headersFor(kind);
  row[0] = "数据";
  row[headers.indexOf("规格编号")] = "SP035-300";
  row[headers.indexOf("规格名称")] = "35kV 300平方线缆";
  row[headers.indexOf("电压kV")] = "35";
  const read = () => readImportCsv(csvText([head, row]), headers, kind);
  expect(read).toThrow("仅更改示例标记不能导入");
  row[headers.indexOf("规格编号")] = "JX-035";
  expect(read()[0]["电压kV"]).toBe("35");
});

it.each(["0.001", "1", "6", "10", "15", "35", "110", "220", "500", "1000.000"])(
  "线缆规格 CSV 接受 %s kV 并生成待保存的命令", async voltage => {
    const refs: Refs = {
      catalog: { product_specification: [], inspection_process: [{ id: "p", name: "铜丝屏蔽" }] },
      orders: [], spools: [], profiles: [], users: [], settings: null, edge: [], factories: []
    };
    const [step] = await prepareBusinessImport(new ApiClient(), "spec", readSpecification(voltage), refs, user);
    expect(step).toMatchObject({
      path: "/catalog/specifications", status: "ready", body: { voltage_kv: voltage, shield_structure: "wire" }
    });
  }
);

it.each(["0", "1000.001", "1001"])("线缆规格 CSV 拒绝超出范围的 %s kV", voltage => {
  expect(() => readSpecification(voltage)).toThrow("字段「电压kV」：须大于0且不超过1000");
});

it.each(["", "10.0001", "10kV", "6/10"])("电压列拒绝空值、超精度或非数字 %s", voltage => {
  expect(() => readSpecification(voltage)).toThrow("字段「电压kV」");
});

it("设备和模拟派工共用的型号解析器识别额定电压并过滤越界值", () => {
  // 在测试运行时加载纯函数，保证仅复制 apps/web 的生产构建可以独立编译。
  const { parseModelDims } = createRequire(import.meta.url)("../../../platform/modules/m02-tasks/cable-model.ts");
  const cases = [
    ["0.6/1kV", 1], ["6/10kV", 10], ["8.7/15kV", 15], ["26/35kV", 35],
    ["64/110kV", 110], ["127/220kV", 220], ["500kV", 500], ["0.6 kV", 0.6],
    ["1000kV", 1000], ["0kV", null], ["1001kV", null]
  ] as const;
  for (const [model, voltage] of cases) {
    expect(parseModelDims(model).voltageKv, model).toBe(voltage);
  }
});
