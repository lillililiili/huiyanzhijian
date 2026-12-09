import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient, Commands, emptyWorkspace, type Person } from "../live/api";
import { CableTrace } from "../live/CableTrace";
import { RecipesPage } from "../live/RecipesPage";

const adminUser: Person = {
  id: "u1",
  name: "质量管理员",
  username: "admin",
  factory_id: "f1",
  permissions: ["data:read", "task:write", "rules:write"],
};

describe("UI12 filter bar & control width layout rules", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  async function render(node: ReactNode) {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(node);
    });
  }

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    host?.remove();
    root = null;
    host = null;
    vi.restoreAllMocks();
  });

  it("caps .filters .field from unbounded flex:1 stretching and aligns reporting control heights to 37px", () => {
    const liveCss = readFileSync(resolve(__dirname, "../live/live.css"), "utf8");
    const reportingCss = readFileSync(resolve(__dirname, "../live/reporting/reporting.css"), "utf8");
    const ux02Css = readFileSync(resolve(__dirname, "../live/ux02.css"), "utf8");

    // Global filter fields use content-aware sizing instead of unbounded flex:1
    expect(liveCss).toContain(".filters .field,.page .filters .field,.page .filters .ux-advanced .field{flex:0 1 auto;");
    expect(liveCss).toContain('.filters .field select[name="limit"]{width:88px;');
    expect(liveCss).toContain(".core-panel-table>.filters{");
    // Standalone panel-body fields are capped across all pages
    expect(ux02Css).toContain(".live-page-content .panel-body > .field { max-width:480px; }");
    // Reporting inputs/selects match standard 37px button height and use flex filter row
    expect(reportingCss).toContain(".rp input:not([type=checkbox]),.rp select{height:37px;min-height:37px;");
    expect(reportingCss).toContain(".rp-fields.rp-filter-row{display:flex;flex-wrap:wrap;");
  });

  it("renders single-metric CableTrace task filter cleanly inside .core-panel-table > .filters and RecipesPage with standard .filters card", async () => {
    const prevEnv = process.env.VITE_ENABLED_METRICS;
    process.env.VITE_ENABLED_METRICS = "WIRE_GAP";
    try {
      const api = new ApiClient();
      vi.spyOn(api, "request").mockImplementation(async (path: string) => {
        if (path.startsWith("/spool-summaries/")) {
          return {
            root_id: "sp1",
            requested_id: "sp1",
            members: [
              {
                id: "sp1",
                spool_code: "P20261202-88",
                external_code: "GD-ERP-202612-88",
                work_order_id: "wo1",
                specification_id: "spec1",
                version: "1",
                created_at: "2026-12-02T00:00:00Z",
              },
            ],
            tasks: [],
            measurements: [],
            as_of: "2026-12-04T10:00:00Z",
            scope_hash: "h1",
          };
        }
        if (path === "/recipes") return [];
        return {};
      });

      await render(
        <CableTrace
          api={api}
          data={emptyWorkspace}
          commands={new Commands(api)}
          user={adminUser}
          refresh={async () => {}}
          id="sp1"
        />
      );
      const traceFilter = host!.querySelector(".core-panel-table > .filters");
      expect(traceFilter).not.toBeNull();
      expect(traceFilter!.querySelectorAll(".field")).toHaveLength(1);
      expect(traceFilter!.textContent).toContain("执行状态");

      await render(
        <RecipesPage
          api={api}
          commands={new Commands(api)}
          data={emptyWorkspace}
          user={adminUser}
          refresh={async () => {}}
          params={new URLSearchParams()}
        />
      );
      const recipeFilter = host!.querySelector(".filters.rule-filters");
      expect(recipeFilter).not.toBeNull();
      expect(recipeFilter!.querySelector('input[name="q"]')).not.toBeNull();
      expect(recipeFilter!.querySelector('select[name="status"]')).not.toBeNull();
    } finally {
      if (prevEnv === undefined) delete process.env.VITE_ENABLED_METRICS;
      else process.env.VITE_ENABLED_METRICS = prevEnv;
    }
  });
});
