import { useState } from "react";

export function shortIdText(value?: string | null, prefix = "#"): string {
  const raw = String(value || "").trim();
  if (!raw) return "—";
  if (raw.length <= 16) return raw;
  return `${prefix}${raw.slice(0, 8)}…`;
}

export function ShortIdCopy({
  value,
  prefix = "#",
  fallback = "—",
  kind = "内部编号"
}: {
  value?: string | null;
  prefix?: string;
  fallback?: string;
  /** 这串编号叫什么（默认“内部编号”）；任务单号等业务编号要说清，免得被当成系统内部的东西。 */
  kind?: string;
}) {
  const [copied, setCopied] = useState(false);
  const raw = String(value || "").trim();
  if (!raw) return <span className="muted">{fallback}</span>;
  if (raw.length <= 16) {
    return <code>{raw}</code>;
  }
  const short = `${prefix}${raw.slice(0, 8)}…`;

  async function handleCopy() {
    try {
      await navigator.clipboard?.writeText(raw);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors in non-secure or headless contexts
    }
  }

  return (
    <span className="short-id-pill" title={`完整${kind}：${raw}`}>
      <code>{short}</code>
      <button
        type="button"
        className="short-id-copy"
        aria-label={`复制编号 ${raw}`}
        onClick={() => void handleCopy()}
      >
        {copied ? "已复制" : "复制"}
      </button>
    </span>
  );
}
