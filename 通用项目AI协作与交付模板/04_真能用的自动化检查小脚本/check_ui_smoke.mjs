#!/usr/bin/env node
/**
 * 前端真实浏览器冒烟与页面文案去重检查脚本（基于 Playwright）
 * 用法：node check_ui_smoke.mjs http://localhost:3000 --screenshot ./smoke.png
 *
 * 自动检查：
 * 1. 双视口（1440x900 桌面屏 + 1366x768 笔记本屏）能否正常打开；
 * 2. Console Error、未捕获 Page Error、接口 HTTP >= 500 报错；
 * 3. 页面横向撑破溢出、图片加载裂图、裸露 undefined / NaN / [object Object]；
 * 4. 界面文案铁律：抓页面可见文字里的套话词（纳入/依据/分母为/综上所述等）与同页面重复文案块。
 */

import process from "node:process";

const args = process.argv.slice(2);
const targetUrl = args.find((a) => !a.startsWith("--"));
const shotIdx = args.indexOf("--screenshot");
const screenshotPath = shotIdx >= 0 ? args[shotIdx + 1] : null;

if (!targetUrl) {
  console.error("用法: node check_ui_smoke.mjs <页面URL> [--screenshot 保存截图路径.png]");
  process.exit(2);
}

let chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  console.error(
    "[提示] 当前目录未安装 playwright。\n" +
      "可直接手动开浏览器按 F12 检查 Console 0 报错，或在前端项目执行 pnpm add -D playwright 后再跑。"
  );
  process.exit(2);
}

const BANNED_WORDS = ["纳入", "依据", "分母为", "综上所述", "口径", "旨在", "赋能", "抓手", "围绕", "予以", "闭环"];
const EXEMPT_MARKERS = ["不写套话", "无套话", "删掉“", "禁出"];

const viewports = [
  { name: "桌面屏 1440x900", width: 1440, height: 900 },
  { name: "笔记本屏 1366x768", width: 1366, height: 768 },
];

const issues = [];
const browser = await chromium.launch({ headless: true });

try {
  for (const vp of viewports) {
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    const page = await context.newPage();

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        issues.push(`[${vp.name}] Console Error: ${msg.text()}`);
      }
    });
    page.on("pageerror", (err) => {
      issues.push(`[${vp.name}] 未捕获脚本异常: ${err.message}`);
    });
    page.on("response", (res) => {
      if (res.status() >= 500) {
        issues.push(`[${vp.name}] 接口返回 ${res.status()}: ${res.url()}`);
      }
    });

    await page.goto(targetUrl, { waitUntil: "networkidle", timeout: 20000 });

    const domCheck = await page.evaluate(
      ({ bannedWords, exemptMarkers }) => {
        const overflowPx = document.documentElement.scrollWidth - window.innerWidth;
        const bodyText = document.body?.innerText || "";
        const badTokens = ["undefined", "NaN", "[object Object]"].filter((token) =>
          new RegExp(`(?:^|\\s|[:：])${token.replace(/[[\]]/g, "\\$&")}(?:$|\\s|[，。,])`).test(bodyText)
        );
        const brokenImages = Array.from(document.querySelectorAll("img"))
          .filter((img) => img.complete && img.naturalWidth === 0)
          .map((img) => img.getAttribute("src") || "(空src)");

        // 仅在首个视口检查套话与同页重复，避免同一文案在两视口重复报两次
        const hitBuzzwords = [];
        for (const line of bodyText.split(/\n+/)) {
          const t = line.trim();
          if (!t || exemptMarkers.some((m) => t.includes(m))) continue;
          for (const w of bannedWords) {
            if (t.includes(w)) {
              hitBuzzwords.push(`“${w}” -> ${t.slice(0, 48)}`);
            }
          }
        }

        // 检查同页可见叶节点区块是否重复说着同一事实（>= 8 个汉字）
        const leafSelectors = "h1, h2, h3, h4, p, caption, .banner, .subtitle, .stat-label, .alert, .tip";
        const seenBlocks = new Map();
        const duplicateBlocks = [];
        for (const el of document.querySelectorAll(leafSelectors)) {
          const style = window.getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden" || el.offsetParent === null) continue;
          const txt = (el.innerText || "").trim().replace(/\s+/g, " ");
          const cnLen = (txt.match(/[\u4e00-\u9fff]/g) || []).length;
          if (cnLen < 8 || exemptMarkers.some((m) => txt.includes(m))) continue;
          const count = (seenBlocks.get(txt) || 0) + 1;
          seenBlocks.set(txt, count);
          if (count === 2) {
            duplicateBlocks.push(txt.slice(0, 48));
          }
        }

        return { overflowPx, badTokens, brokenImages, hitBuzzwords, duplicateBlocks };
      },
      { bannedWords: BANNED_WORDS, exemptMarkers: EXEMPT_MARKERS }
    );

    if (domCheck.overflowPx > 4) {
      issues.push(`[${vp.name}] 页面横向撑破屏幕（超出 ${domCheck.overflowPx}px）`);
    }
    if (domCheck.badTokens.length > 0) {
      issues.push(`[${vp.name}] 页面露出异常值: ${domCheck.badTokens.join(", ")}`);
    }
    if (domCheck.brokenImages.length > 0) {
      issues.push(`[${vp.name}] 存在加载失败的裂图: ${domCheck.brokenImages.join(", ")}`);
    }
    if (vp === viewports[0]) {
      for (const hit of domCheck.hitBuzzwords) {
        issues.push(`[界面文案套话] ${hit}`);
      }
      for (const dup of domCheck.duplicateBlocks) {
        issues.push(`[同页面文案重复] “${dup}” 在当前可见页面重复出现`);
      }
    }

    if (screenshotPath && vp === viewports[0]) {
      await page.screenshot({ path: screenshotPath, fullPage: true });
    }
    await context.close();
  }
} finally {
  await browser.close();
}

console.log(`=== 前端页面冒烟与文案检查: ${targetUrl} ===`);
if (screenshotPath) {
  console.log(`已保存截图: ${screenshotPath}`);
}
if (issues.length > 0) {
  console.error(`\n[未通过] 共发现 ${issues.length} 项问题:`);
  issues.forEach((item, idx) => console.error(`  ${idx + 1}. ${item}`));
  process.exit(1);
}
console.log("[通过] 双视口 0 报错、无破版、无套话词、无同页面重复文案！");
