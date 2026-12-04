import type { ReactNode } from "react";

export type BadgeTone = "green" | "blue" | "red" | "amber" | "gray";

const TONE_ALIASES: Record<string, BadgeTone> = {
  ok: "green",
  danger: "red",
  warn: "amber",
  info: "blue",
  neutral: "gray",
};

export function Badge({ children, tone = "green" }: { children: ReactNode; tone?: BadgeTone | string }) {
  const normalized = TONE_ALIASES[tone] || tone;
  const cls = normalized === tone ? `badge ${tone}` : `badge ${normalized} ${tone}`;
  return (
    <span className={cls}>
      <i />
      {children}
    </span>
  );
}
