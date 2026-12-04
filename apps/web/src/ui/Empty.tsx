import { Icon } from "./Icon";

export function Empty({ text = "暂无数据", hint = "当前查询条件下暂无匹配记录" }: { text?: string; hint?: string }) {
  return (
    <div className="empty">
      <Icon name="database" size={32} />
      <strong>{text}</strong>
      {hint && <span>{hint}</span>}
    </div>
  );
}
