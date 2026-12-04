import { useState, type FormEvent } from "react";
import { readRemembered, setSessionUser, writeRemembered } from "../../auth/session";
import { queueReturnAfterLogin } from "../hashRoute";
import type { InspectionStore } from "../../domain/store";
import type { User } from "../../domain/types";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/Icon";
import { Modal } from "../../ui/Modal";
import { Note } from "../../ui/Note";
import { isAllMetricsEnabled, isMetricEnabled, sidebarMetricTagline } from "../../shared/metricScope";

const products = [
  ["dg", "SHIELD_OVERLAP_RATE", "金属屏蔽搭盖率", "≥ 10%"],
  ["jx", "WIRE_GAP", "铜丝屏蔽相邻铜丝间隙", "≤ 3mm"],
  ["by", "OVALITY", "电缆不圆度", "≤ 8%"]
] as const;

const roleTabs = [
  ["admin", "质量管理员", "admin"],
  ["quality", "检测操作员", "operator"],
  ["viewer", "只读访客", "viewer"]
] as const;

export function LoginPage({ store, users = [], authenticate, applicationName = "线缆质量管控平台" }: { store?: InspectionStore; users?: User[]; authenticate?: (username: string, password: string) => Promise<void>; applicationName?: string }) {
  const [remembered] = useState(() => readRemembered());
  const [account, setAccount] = useState(remembered);
  const [password, setPassword] = useState("");
  const [loginRole, setLoginRole] = useState<(typeof roleTabs)[number][0]>("admin");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [contactOpen, setContactOpen] = useState(false);

  function applyRole(role: (typeof roleTabs)[number][0], username: string) {
    setLoginRole(role);
    setAccount(username);
    setPassword("demo1234");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const data = new FormData(form);
    const username = String(data.get("account") ?? "").trim();
    if (authenticate) {
      setBusy(true); setError("");
      try { await authenticate(username, String(data.get("password") || "")); writeRemembered(data.has("remember") ? username : null); }
      catch (e) { setError(e instanceof Error ? e.message : "登录失败"); }
      finally { setBusy(false); }
      return;
    }
    if (!store) return;
    const user = users.find(item => item.username === username);
    if (!user || user.enabled === false) {
      setError("账号不存在或已停用，请选择登录身份。");
      return;
    }
    const next = { id: user.id, name: user.name, username: user.username, role: user.role };
    store.setSession(next);
    setSessionUser(next);
    writeRemembered(data.has("remember") ? username : null);
    store.log("登录系统", `以 ${user.role} 角色登录本地原型`);
    queueReturnAfterLogin();
  }

  const visibleProducts = authenticate ? products.filter(([, code]) => isMetricEnabled(code)) : products;

  return (
    <div className="login-page">
      <header className="login-top">
        <img src="assets/images/logo.png" alt="慧眼智检 AI线缆智能检测装备" />
        <span>35–220kV 高压电缆　 |　 {authenticate && !isAllMetricsEnabled() ? sidebarMetricTagline() : "四项关键指标量测"}</span>
      </header>
      <div className="login-stage">
        <section className="login-brand">
          <p className="eyebrow">电缆关键指标AI量测与质量数据解决方案</p>
          <h1>慧眼智检</h1>
          <h2>{applicationName}</h2>
          <p className="brand-line">检测有据 · 质量可溯 · 数据可联</p>
          {(!authenticate || isAllMetricsEnabled()) && <div className="family-photo">
            <img src="assets/images/device-family.png" alt="慧眼智检三款智能检测装备，外观引用产品原型截图" />
          </div>}
          <div className={visibleProducts.length === 1 ? "login-products single-product" : "login-products"}>
            {visibleProducts.map(([id, , name, value], index) => (
              <div key={id}>
                <strong>{name}</strong>
                {visibleProducts.length > 1 && <small>0{index + 1}</small>}
                <em>{authenticate ? "按任务配方判定" : value}</em>
                <img src={`assets/images/metric-${id}.png`} alt={`${name}专题图标`} />
              </div>
            ))}
          </div>
        </section>
        <form className="login-form" id="login-form" onSubmit={submit}>
          <div className="login-shield">
            <Icon name="shield" size={27} />
          </div>
          <h2>欢迎登录</h2>
          <p>慧眼智检 · {applicationName}</p>
          <label className="login-label" htmlFor="login-account">账号</label>
          <div className="login-input">
            <Icon name="user" size={19} />
            <input id="login-account" name="account" autoComplete="username" required placeholder="请输入账号" value={account} onChange={event => setAccount(event.target.value)} />
          </div>
          <label className="login-label" htmlFor="login-password">密码</label>
          <div className="login-input">
            <Icon name="lock" size={19} />
            <input id="login-password" name="password" type="password" autoComplete="current-password" required minLength={4} placeholder={authenticate ? "请输入平台密码" : "请输入密码（至少4位）"} value={password} onChange={event => setPassword(event.target.value)} />
          </div>
          <div className="login-options">
            <label>
              <input name="remember" type="checkbox" defaultChecked={remembered.length > 0} />
              记住账号
            </label>
            <button type="button" onClick={() => setContactOpen(true)}>联系管理员</button>
          </div>
          <div className="form-error" role="alert">{error}</div>
          <Button primary className="login-submit" type="submit" disabled={busy}>
            登录系统 <Icon name="arrow" size={21} />
          </Button>
          <div className="login-capabilities">
            <span><Icon name="monitor" size={17} />实时量测</span>
            <span><Icon name="bell" size={17} />{authenticate ? "任务管理" : "阈值报警"}</span>
            <span><Icon name="cloud" size={17} />{authenticate ? "数据导出" : "MES推送"}</span>
            <span><Icon name="history" size={17} />数据追溯</span>
          </div>
          <div className="login-demo">{authenticate ? "请使用平台账号登录" : "离线预览 · 选择身份"}</div>
          {!authenticate && <div className="role-tabs">
            {roleTabs.map(([role, label, username]) => (
              <button key={role} type="button" className={loginRole === role ? "active" : undefined} onClick={() => applyRole(role, username)}>
                {label}
              </button>
            ))}
          </div>}
        </form>
      </div>
      <footer className="login-bottom">
        <span>山东沉积岩信息科技有限公司</span>
        <strong>慧眼智检 · 质见未来</strong>
      </footer>
      <Modal title="联系管理员" open={contactOpen} hideCancel submitLabel="知道了" onClose={() => setContactOpen(false)} onSubmit={() => undefined}>
        <Note>{authenticate ? "请联系平台管理员获取账号或重置密码。" : "离线预览可选择下方身份后登录。"}</Note>
        <p>所属机构：山东沉积岩信息科技有限公司</p>
        {!authenticate && <p className="muted">管理员账号：admin；检测操作员：operator；只读账号：viewer。离线预览密码至少4位。</p>}
      </Modal>
    </div>
  );
}
