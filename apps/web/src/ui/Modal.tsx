import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { useDialog } from "./useDialog";

type ModalProps = {
  title: string;
  open: boolean;
  wide?: boolean;
  submitLabel?: string;
  submitDisabled?: boolean;
  hideCancel?: boolean;
  hideFooter?: boolean;
  children: ReactNode;
  onClose: () => void;
  onSubmit?: (data: FormData, form: HTMLFormElement) => Promise<false | void> | false | void;
};

type Checked = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
const firstInvalidField = (form: HTMLFormElement) =>
  Array.from(form.elements).find(el => "validity" in el && (el as Checked).willValidate && !(el as Checked).validity.valid) as Checked | undefined;
/** 第一处没填好的必填项，用它在界面上的名字提示。 */
export function invalidFieldMessage(form: HTMLFormElement) {
  const field = firstInvalidField(form);
  if (!field) return "还有必填项没填好，请检查。";
  const label = field.closest("label.field")?.querySelector("span")?.textContent?.trim() || field.getAttribute("aria-label") || "";
  if (!label) return "还有必填项没填好，请检查。";
  return field.validity.valueMissing ? `请先填写“${label}”。` : `“${label}”填得不对，请检查。`;
}

export function Modal({ title, open, wide = false, submitLabel = "保存", submitDisabled = false, hideCancel = false, hideFooter = false, children, onClose, onSubmit }: ModalProps) {
  const dialogRef = useRef<HTMLElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useDialog(open, onClose, dialogRef, hideFooter ? "button" : "form");

  if (!open) return null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = formRef.current;
    if (busy || submitDisabled || !form) return;
    // 表单带 noValidate：浏览器不会在提交前自己拦下来，由这里检查。
    // 不用浏览器自带的气泡（一闪就没，还跟着浏览器语言走）：在保存按钮上方用文字说清缺哪一项，并把光标放到那一项上。
    if (!form.checkValidity()) {
      setError(invalidFieldMessage(form));
      const field = firstInvalidField(form);
      field?.focus();
      field?.scrollIntoView?.({ block: "center" });
      return;
    }
    const button = form.querySelector<HTMLButtonElement>("[type=submit]");
    if (button) button.disabled = true;
    setError("");
    setBusy(true);
    try {
      const result = await onSubmit?.(new FormData(form), form);
      if (result !== false) onClose();
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "";
      setError(message || "保存失败，请检查输入");
    } finally {
      setBusy(false);
      if (button?.isConnected) button.disabled = submitDisabled;
    }
  }

  return createPortal(
    <div className="overlay">
      <section ref={dialogRef} className={wide ? "modal modal-wide" : "modal"} role="dialog" aria-modal="true" aria-labelledby="modal-title" tabIndex={-1}>
        <div className="modal-header">
          <h2 id="modal-title">{title}</h2>
          <button className="btn ux-close" type="button" aria-label="关闭" onClick={onClose}>
            <Icon name="x" /><span>关闭</span>
          </button>
        </div>
        {hideFooter ? (
          <div className="modal-content">{children}</div>
        ) : (
          <form id="active-modal-form" ref={formRef} onSubmit={submit} noValidate>
            <div className="modal-content">{children}</div>
            {/* 放在滚动区外、按钮上方：表单再长，提示也一直看得见。 */}
            <div className="form-error" role="alert">{error}</div>
            <div className="modal-footer">
              {!hideCancel && <Button onClick={onClose}>取消</Button>}
              <button className="btn primary" type="submit" disabled={busy || submitDisabled} aria-busy={busy}>{busy ? "提交中…" : submitLabel}</button>
            </div>
          </form>
        )}
      </section>
    </div>,
    document.body
  );
}
