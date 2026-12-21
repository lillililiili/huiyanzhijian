import { Component, useEffect, useRef, useState, type ReactNode } from "react";
import { roleBadge } from "../../auth/permissions";
import { setSessionUser } from "../../auth/session";
import type { AppState, SessionUser } from "../../domain/types";
import type { InspectionStore } from "../../domain/store";
import { applicationUrl } from "../../shared/applicationLinks";
import { Button } from "../../ui/Button";
import { Drawer } from "../../ui/Drawer";
import { HashLink } from "../../ui/HashLink";
import { Icon } from "../../ui/Icon";
import { Note } from "../../ui/Note";
import { trapFocus, visibleFocusables } from "../../ui/focusTrap";
import { adminEventMode, breadcrumbTitle, businessBreadcrumbTitle, navigate, type ParsedHash } from "../hashRoute";
import { businessGroupByKey, businessLinkActive, businessSubActive, groupActive, groupByKey, groupsForRoute, linkActive, navEntries, visibleBusinessNavEntries, pendingBusinessRoutes, reservedBusinessRoutes, subActive } from "../nav";
import { isDualGaugeEnabled } from "../../shared/metricScope";

class PageBoundary extends Component<{ resetKey: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(previous: { resetKey: string }) {
    if (previous.resetKey !== this.props.resetKey && this.state.failed) this.setState({ failed: false });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <>
        <h1>页面加载失败</h1>
        <p>请重新加载页面。若仍无法打开，请联系管理员。</p>
        <Button onClick={() => this.setState({ failed: false })}>重新加载</Button>
      </>
    );
  }
}

function setInert(element: HTMLElement | null, hidden: boolean) {
  if (!element) return;
  element.inert = hidden;
  if (!hidden) element.removeAttribute("inert");
}

function applyNavVisibility(mobile: boolean, open: boolean) {
  const sidebar = document.getElementById("primary-navigation");
  const shell = document.querySelector<HTMLElement>(".app-shell");
  const hidden = mobile && !open;
  setInert(sidebar, hidden);
  if (sidebar) sidebar.setAttribute("aria-hidden", String(hidden));
  setInert(shell, mobile && open);
  document.body.classList.toggle("nav-open", mobile && open);
}

export function AppShell({ store, session, state, parsed, children, onLogout, onChangePassword, adminRoutes, connectionLabel, alarmsAvailable = false, openAlarmCount, application }: { store?: InspectionStore; session: SessionUser; state: { alarms?: AppState["alarms"]; settings: Partial<AppState["settings"]> }; parsed: ParsedHash; children?: ReactNode; onLogout?: () => Promise<void>; onChangePassword?: (current: string, next: string) => Promise<void>; adminRoutes?: string[]; connectionLabel?:string; alarmsAvailable?:boolean; openAlarmCount?:number; application?: "business" | "admin" }) {
  const [mobile, setMobile] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [openedFor, setOpenedFor] = useState(parsed.route);
  const [opened, setOpened] = useState(() => groupsForRoute(parsed.route));
  const mobileOpenRef = useRef(false);
  const mobileRef = useRef(false);
  const seenRaw = useRef(parsed.raw);
  const pendingGroupFocus = useRef<string | null>(null);
  mobileOpenRef.current = mobileOpen;
  mobileRef.current = mobile;

  if (openedFor !== parsed.route) {
    setOpenedFor(parsed.route);
    setOpened(groupsForRoute(parsed.route));
  }

  useEffect(() => {
    const media = window.matchMedia("(max-width: 1023px)");
    function onChange() {
      const sidebar = document.getElementById("primary-navigation");
      const menu = document.querySelector<HTMLElement>(".mobile-menu");
      const active = document.activeElement;
      const moveFocus = Boolean(sidebar?.contains(active) || active === menu);
      const matches = media.matches;
      setMobile(matches);
      setMobileOpen(false);
      mobileRef.current = matches;
      mobileOpenRef.current = false;
      applyNavVisibility(matches, false);
      if (!moveFocus) return;
      const target = matches
        ? menu
        : sidebar?.querySelector<HTMLElement>(".nav-item.active, .subnav a.active") ?? (sidebar ? visibleFocusables(sidebar)[0] : null);
      target?.focus({ preventScroll: true });
    }
    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    applyNavVisibility(mobile, mobileOpen);
  }, [mobile, mobileOpen]);

  useEffect(() => {
    if (seenRaw.current === parsed.raw) return;
    seenRaw.current = parsed.raw;
    window.scrollTo(0, 0);
    setAccountOpen(false);
    if (!mobileOpenRef.current) return;
    mobileOpenRef.current = false;
    setMobileOpen(false);
    applyNavVisibility(mobileRef.current, false);
    document.getElementById("main-content")?.focus({ preventScroll: true });
  }, [parsed.raw]);

  useEffect(() => {
    const key = pendingGroupFocus.current;
    if (!key) return;
    pendingGroupFocus.current = null;
    document.querySelector<HTMLElement>(`[data-nav-group][data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  }, [opened]);

  useEffect(() => {
    document.querySelector<HTMLElement>("#primary-navigation .subnav a.active, #primary-navigation .nav-item.active")?.scrollIntoView?.({ block: "nearest" });
  }, [parsed.raw, opened]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const dialog = document.querySelector(".modal, .drawer");
      if (dialog) return;
      if (event.key === "Escape" && mobileRef.current && mobileOpenRef.current) {
        event.preventDefault();
        mobileOpenRef.current = false;
        setMobileOpen(false);
        applyNavVisibility(true, false);
        document.querySelector<HTMLElement>(".mobile-menu")?.focus({ preventScroll: true });
        return;
      }
      if (event.key === "Tab" && mobileRef.current && mobileOpenRef.current) {
        trapFocus(event, document.getElementById("primary-navigation"));
      }
    }
    function onClick(event: MouseEvent) {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const link = target.closest("a[href^='#']");
      if (!link) return;
      setAccountOpen(false);
      if (!mobileOpenRef.current) return;
      if (link.getAttribute("href") === window.location.hash) {
        mobileOpenRef.current = false;
        setMobileOpen(false);
        applyNavVisibility(mobileRef.current, false);
        document.getElementById("main-content")?.focus({ preventScroll: true });
      }
    }
    document.addEventListener("keydown", onKey);
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("click", onClick);
    };
  }, []);

  function openNavigation() {
    setMobileOpen(true);
    mobileOpenRef.current = true;
    applyNavVisibility(true, true);
    const sidebar = document.getElementById("primary-navigation");
    const initial = sidebar?.querySelector<HTMLElement>(".nav-item.active, .subnav a.active")
      ?? (sidebar ? visibleFocusables(sidebar)[0] : null)
      ?? sidebar;
    initial?.focus({ preventScroll: true });
  }

  function toggleNavigation() {
    if (!mobileRef.current) return;
    if (mobileOpenRef.current) {
      mobileOpenRef.current = false;
      setMobileOpen(false);
      applyNavVisibility(true, false);
      document.querySelector<HTMLElement>(".mobile-menu")?.focus({ preventScroll: true });
      return;
    }
    openNavigation();
  }

  function toggleGroup(key: string) {
    pendingGroupFocus.current = key;
    setOpened(current => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function logout() {
    if (onLogout) { await onLogout(); return; }
    if (!store) return;
    store.setSession(session);
    store.log("退出登录", "退出本地预览会话");
    store.setSession(null);
    setSessionUser(null);
    setAccountOpen(false);
    navigate("login");
  }

  const [roleLabel, roleTone] = roleBadge(session.role);
  const organization = state.settings.organization || state.settings.company || "山东沉积岩信息科技有限公司";
  const navOpen = mobile && mobileOpen;
  const adminActiveRoute = parsed.route === "audit" && adminEventMode(parsed.params) !== "audits"
    ? "audit?view=logs"
    : parsed.route;

  return (
    <div className="app">
      <button className="mobile-backdrop" type="button" aria-label="关闭导航" tabIndex={-1} onClick={() => { mobileOpenRef.current = false; setMobileOpen(false); applyNavVisibility(mobile, false); }} />
      <aside id="primary-navigation" className="sidebar" aria-label="主导航" tabIndex={-1} aria-hidden={mobile && !navOpen}>
        <button className="icon-button mobile-nav-close" type="button" aria-label="关闭主导航" onClick={() => { mobileOpenRef.current = false; setMobileOpen(false); applyNavVisibility(true, false); document.querySelector<HTMLElement>(".mobile-menu")?.focus({ preventScroll: true }); }}>
          <Icon name="x" />
        </button>
        <HashLink route={application === "admin" ? "settings" : application === "business" ? "monitor" : "dashboard"}>
          <img className="sidebar-logo" src="assets/images/logo.png" alt="慧眼智检 AI线缆智能检测装备" width={204} height={68} />
        </HashLink>
        <div className="sidebar-platform">{state.settings.platformName || "线缆质量管控平台"}</div>
        <nav className="nav-scroll">
          {application === "admin" && <>
            {[
              ["users", "用户角色与权限", "user"],
              ["audit", "操作审计", "clipboard"],
              ["audit?view=logs", "运行日志", "history"],
              ...(isDualGaugeEnabled() ? [["initialization", "初始化配置", "adjustments"]] : []),
              ["settings", !adminRoutes || adminRoutes.length > 1 ? "系统设置" : "个人设置", "settings"]
            ].filter(([route]) => !adminRoutes || adminRoutes.includes(route)).map(([route, label, icon]) => (
              <HashLink key={route} route={route} className={adminActiveRoute === route ? "nav-item active" : "nav-item"}>
                <Icon name={icon}/><span>{label}</span>
              </HashLink>
            ))}
            <a className="nav-item" href={applicationUrl('business','monitor')}><Icon name="home"/><span>返回业务平台</span></a>
          </>}
          {(application === "admin" ? [] : application === "business" ? visibleBusinessNavEntries() : navEntries).map(entry => {
            if(application === "business" && entry.type === "group" && entry.key === "system") return (!onLogout || session.role === "admin") ? <a className="nav-item" key="admin" href={applicationUrl('admin','settings')}><Icon name="settings"/><span>管理后台</span></a> : null;
            if (entry.type === "link") {
              if(entry.route==="workorders"&&!onLogout)return null;
              const active = application === "business" ? businessLinkActive(entry.route, parsed.route) : linkActive(entry.route, parsed.route);
              const navAlarmBadgeCount = typeof openAlarmCount === "number" ? openAlarmCount : (state.alarms?.length ?? 0);
              return (
                <HashLink key={entry.route} route={entry.route} className={active ? "nav-item active" : "nav-item"}>
                  <Icon name={entry.icon} />
                  <span>{entry.label}</span>{entry.route === "alarms" && alarmsAvailable && navAlarmBadgeCount > 0 && <small className="ux-nav-status" style={{ background: "#fee2e2", color: "#b91c1c", fontWeight: 600 }}>{navAlarmBadgeCount}</small>}{application === "business" && pendingBusinessRoutes.has(entry.route) && <small className="ux-nav-status">待开放</small>}
                </HashLink>
              );
            }
            const group = application === "business" ? businessGroupByKey(entry.key) : groupByKey(entry.key);
            if (application === "business" && group.items.length === 1) {
              const [singleRoute, singleLabel] = group.items[0];
              const singleActive = groupActive(group, parsed.route);
              return (
                <HashLink key={singleRoute} route={singleRoute} className={singleActive ? "nav-item active" : "nav-item"}>
                  <Icon name={group.icon} />
                  <span>{singleLabel}</span>
                </HashLink>
              );
            }
            const open = opened.has(group.key);
            const active = groupActive(group, parsed.route) && !(application === "business" && parsed.route === "trace");
            return (
              <div key={group.key}>
                <button type="button" className={active ? "nav-item group-open" : "nav-item"} data-nav-group="" data-key={group.key} aria-expanded={open} onClick={() => toggleGroup(group.key)}>
                  <Icon name={group.icon} />
                  <span>{application === "business" && group.key === "data" ? "历史数据" : group.label}</span>
                  <Icon name={open ? "chevron-down" : "chevron-right"} size={13} />
                </button>
                {open ? (
                  <div className="subnav">
                    {group.items.filter(([route])=>!(application === "business" && route === "trace")).map(([route, label]) => (
                      <HashLink key={route} route={route} className={(application === "business" ? businessSubActive(route, parsed.route, parsed.params) : subActive(route, parsed.route, parsed.params)) ? "active" : undefined}>{label}{application === "business" && pendingBusinessRoutes.has(route) && <small className="ux-nav-status">待开放</small>}{application === "business" && reservedBusinessRoutes.has(route) && <small className="ux-nav-status">预留</small>}</HashLink>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </nav>
        <div className="sidebar-bottom">
          <strong>慧眼智检 · 质见未来</strong>
          {!application && (
            <>
              <div className="voltage">35–220kV 高压电缆</div>
              <div>聚焦四项关键量测指标</div>
            </>
          )}
          <div>{organization}</div>
        </div>
      </aside>
      <div className="app-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <button className="icon-button mobile-menu" type="button" aria-label={navOpen ? "收起导航" : "展开导航"} aria-expanded={navOpen} aria-controls="primary-navigation" onClick={toggleNavigation}>
              <Icon name="menu" />
            </button>
            <Icon name="home" size={15} />
            <span>慧眼智检</span>
            <span>/</span>
            <strong>{application === "business" ? businessBreadcrumbTitle(parsed.route, parsed.params) : breadcrumbTitle(parsed.route, parsed.params)}</strong>
          </div>
          <div className="top-tools">
            {application ? <span className="demo-pill">{connectionLabel || (onLogout ? "平台连接待确认" : "平台未连接")}</span> : <HashLink route="settings" className="demo-pill">{connectionLabel || (onLogout ? "平台连接待确认" : "平台未连接")}</HashLink>}
            <span className="demo-time">{state.settings.demoTime || "2026-10-09 14:30:00"}</span>
            <button className="avatar" type="button" aria-label="当前账户与退出登录" onClick={() => setAccountOpen(true)}>
              <span><Icon name="user" size={19} /></span>
              {session.name}
              <Icon name="down" size={12} />
            </button>
          </div>
        </header>
        <main id="main-content" className={`page page-${parsed.route}`} tabIndex={-1}>
          <PageBoundary resetKey={parsed.raw}>
            {children}
          </PageBoundary>
        </main>
      </div>
      <Drawer title="当前账户" open={accountOpen} onClose={() => setAccountOpen(false)}>
        <div className="row">
          <span className="kpi-icon"><Icon name="user" size={27} /></span>
          <div>
            <h2>{session.name}</h2>
            <p className="muted">{session.username || "预览账号"}</p>
          </div>
        </div>
        <span className={`badge ${roleTone}`}>{roleLabel}</span>
        {!onLogout && <Note>当前为本地预览会话。</Note>}
        {onChangePassword && <ChangePasswordForm key={accountOpen ? "open" : "closed"} submit={onChangePassword} />}
        <Button icon="logout" onClick={logout}>退出登录</Button>
      </Drawer>
    </div>
  );
}

/** 自己改密码：原密码 + 新密码两次。成功后本机保持登录，其他地方的登录会被退出。 */
function ChangePasswordForm({ submit }: { submit: (current: string, next: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  if (!open) return <Button icon="lock" onClick={() => { setOpen(true); setMessage(""); }}>修改密码</Button>;
  return (
    <form className="change-password" onSubmit={async event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const current = String(form.get("current_password") || ""), next = String(form.get("new_password") || ""), again = String(form.get("new_password_again") || "");
      if (!current || !next) { setMessage("请填写原密码和新密码"); return; }
      if (next !== again) { setMessage("两次输入的新密码不一样"); return; }
      setBusy(true); setMessage("");
      try { await submit(current, next); setOpen(false); }
      catch (error) { setMessage(error instanceof Error ? error.message : "修改失败"); }
      finally { setBusy(false); }
    }}>
      <h3>修改密码</h3>
      <label className="field"><span>原密码</span><input name="current_password" type="password" autoComplete="current-password" aria-label="原密码" /></label>
      <label className="field"><span>新密码</span><input name="new_password" type="password" autoComplete="new-password" aria-label="新密码" /></label>
      <label className="field"><span>再输一次新密码</span><input name="new_password_again" type="password" autoComplete="new-password" aria-label="再输一次新密码" /></label>
      <p className="muted">至少 12 位，要有字母和数字，不能含账号名，不要用 password1234 这类常见密码。</p>
      {message && <p role="alert" className="form-error">{message}</p>}
      <div className="row">
        <Button primary type="submit" disabled={busy}>{busy ? "保存中…" : "保存新密码"}</Button>
        <Button onClick={() => { setOpen(false); setMessage(""); }}>取消</Button>
      </div>
    </form>
  );
}
