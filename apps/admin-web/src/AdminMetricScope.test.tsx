import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AdminApp } from "./AdminApp";

describe("CFG01 AdminApp initialization visibility", () => {
  let host: HTMLDivElement;
  let root: Root;

  function setEnv(val: string) {
    process.env.VITE_ENABLED_METRICS = val;
  }

  beforeEach(() => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/auth/me")) {
        return new Response(
          JSON.stringify({
            code: "OK",
            data: {
              csrf_token: "csrf-1",
              user: {
                id: "admin-1",
                username: "admin",
                name: "系统管理员",
                factory: "F1",
                permissions: ["users:manage", "audit:read", "data:read"],
              },
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes("/admin/settings")) {
        return new Response(
          JSON.stringify({
            code: "OK",
            data: {
              platform: { organization_name: "宏亮电缆", default_page_size: 20, version: 1 },
              personal: { page_size: 20, density: "comfortable", version: 1 },
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes("/admin/status")) {
        return new Response(
          JSON.stringify({
            code: "OK",
            data: {
              checked_at: "2026-11-29T08:00:00Z",
              analysis_worker: { state: "UNKNOWN", last_seen_at: null, capabilities: [] },
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes("/admin/edge-sync") || url.includes("/auth/factories")) {
        return new Response(JSON.stringify({ code: "OK", data: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: "OK", data: {} }), { status: 200 });
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    setEnv("");
    window.location.hash = "";
    vi.restoreAllMocks();
  });

  it("hides 初始化配置 and redirects #initialization to 系统设置 when only WIRE_GAP is enabled", async () => {
    setEnv("");
    window.location.hash = "#initialization";
    await act(async () => {
      root.render(<AdminApp />);
      await new Promise(r => setTimeout(r, 30));
    });
    const text = host.textContent || "";
    expect(text).toContain("用户角色与权限");
    expect(text).toContain("操作审计");
    expect(text).toContain("系统设置");
    expect(text).not.toContain("初始化配置");
    expect(text).not.toContain("35–220kV 高压电缆");
    expect(text).not.toContain("聚焦铜丝屏蔽间隙关键量测");
    expect(host.querySelector(".sidebar-bottom strong")?.textContent).toBe("慧眼智检 · 质见未来");
    expect(text).not.toContain("页面加载失败");
  });

  it("shows 初始化配置 when OVALITY / ALL is enabled", async () => {
    setEnv("ALL");
    window.location.hash = "#initialization";
    await act(async () => {
      root.render(<AdminApp />);
      await new Promise(r => setTimeout(r, 30));
    });
    const text = host.textContent || "";
    expect(text).toContain("初始化配置");
  });
});
