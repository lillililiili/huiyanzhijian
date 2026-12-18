import type { Specification, Spool } from "./api";

// 手工补录和批量导入使用同一规则。已归并的编号仍占用唯一键，不能作为新任务的主盘。
export function selectSupplementSpool(
  spools: readonly Spool[], orderId: string, code: string, spec: Pick<Specification, "id" | "code">
) {
  const lookup = (value: string) => spools.find(s => s.work_order_id === orderId && s.spool_code === value);
  const matches = (s: Spool) => !s.canonical_spool_id && s.specification_id === spec.id;
  const existing = lookup(code);
  if (!existing || matches(existing)) return { spool: existing, targetSpoolCode: code };

  const suffix = spec.code?.trim();
  if (!suffix) throw Error("同一任务单下已有其他规格，请先补齐产品规格编号。");
  const targetSpoolCode = code + "-" + suffix;
  if (targetSpoolCode.length > 128) throw Error("任务单号与规格编号组合后超过 128 个字符，请核对后重试。");
  const spool = lookup(targetSpoolCode);
  if (spool && !matches(spool)) throw Error("该任务单号对应的规格关联存在冲突，请核对单号和规格。");
  return { spool, targetSpoolCode };
}
