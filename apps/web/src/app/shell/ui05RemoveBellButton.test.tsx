import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { AppShell } from "./AppShell";
import { parseHash } from "../hashRoute";

describe("UI05 topbar bell button removal", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  function installMatchMedia() {
    const query = {
      matches: false,
      media: "(max-width: 1023px)",
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
    };
    window.matchMedia = () => query as unknown as MediaQueryList;
  }

  afterEach(() => {
    if (root) act(() => { root?.unmount(); });
    host?.remove();
    root = null;
    host = null;
  });

  it("does not render the redundant bell button in business, admin, or prototype AppShell while keeping sidebar alarms link", () => {
    installMatchMedia();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    const session = {
      id: "u1",
      username: "admin",
      name: "质量管理员",
      role: "admin" as const,
    };

    for (const application of ["business", "admin", undefined] as const) {
      act(() => {
        root!.render(
          <AppShell
            application={application}
            session={session}
            parsed={parseHash("#dashboard")}
            state={{
              alarms: [
                {
                  id: "A1",
                  recordId: "R1",
                  taskId: "T1",
                  metric: "jx",
                  active: true,
                  status: "pending",
                  createdAt: "2026-11-30 10:00:00",
                  recoveredAt: null,
                  note: "",
                  history: [],
                },
              ],
              settings: { platformName: "线缆质量管控平台", demoTime: "2026-11-30 10:00:00" },
            }}
            connectionLabel="平台运行正常"
            alarmsAvailable={false}
            onLogout={async () => {}}
          >
            <div>页面主体</div>
          </AppShell>
        );
      });

      expect(host.querySelector(".bellbox")).toBeNull();
      expect(host.querySelector("button[aria-label='查看待复核报警']")).toBeNull();
      expect(host.querySelector("button[aria-label='查看检测超限记录']")).toBeNull();
      expect(host.querySelector(".top-tools .demo-pill")).not.toBeNull();
      expect(host.querySelector(".top-tools .avatar")).not.toBeNull();

      if (application !== "admin") {
        const alarmsNav = host.querySelector("a.nav-item[href='#alarms']");
        expect(alarmsNav).not.toBeNull();
        expect(alarmsNav?.textContent).toContain("报警事件");
      }
    }
  });
});
