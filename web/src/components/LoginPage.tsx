// LoginPage.tsx — D-1：用户名+密码登录（主形态）/ 邀请码注册 / 首管理员引导（三态）。
// 兼容：老 token 双因子仍可走「用 token 登录」折叠项（迁移期）。
// 出现时机：任一 API 回 401（鉴权 on 且无/错凭据）。TEAM_PI_AUTH=off / 无用户无配置时服务端永不 401。
import { useEffect, useState } from "react";
import { api } from "../api";
import { useAuth } from "../stores/auth";

type Mode = "login" | "register" | "bootstrap" | "legacy";

export function LoginPage({ onLogin }: { onLogin: () => void }) {
  const login = useAuth((s) => s.login);
  const [mode, setMode] = useState<Mode>("login");
  const [name, setName] = useState(localStorage.getItem("pi:auth-name") ?? "");
  const [password, setPassword] = useState("");
  const [invite, setInvite] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [hasUsers, setHasUsers] = useState<boolean | null>(null); // null=探测中

  useEffect(() => {
    api<{ hasUsers: boolean }>("/auth/state").then((d) => {
      setHasUsers(d.hasUsers);
      if (!d.hasUsers) setMode("bootstrap"); // 系统无用户 → 首管理员引导
    }).catch(() => setHasUsers(true)); // 探测失败按有用户处理（避免误导引导）
  }, []);

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    try {
      if (mode === "bootstrap") {
        if (!name.trim() || !password) { setError("请输入用户名与密码（至少 8 位）"); setBusy(false); return; }
        const r = await api<{ name: string; token: string; displayName?: string }>("/auth/bootstrap", { name: name.trim(), password, displayName: displayName.trim() || undefined });
        login(r.name || name.trim(), r.token);
        onLogin();
        return;
      }
      if (mode === "register") {
        if (!invite.trim() || !name.trim() || !password) { setError("邀请码、用户名、密码（至少 8 位）必填"); setBusy(false); return; }
        const r = await api<{ name: string; token: string; displayName?: string }>("/auth/register", { code: invite.trim(), name: name.trim(), password, displayName: displayName.trim() || undefined });
        login(r.name || name.trim(), r.token);
        onLogin();
        return;
      }
      if (mode === "legacy") {
        if (!name.trim() || !token.trim()) { setError("请输入用户名与 token"); setBusy(false); return; }
        const r = await api<{ ok: boolean; name: string }>("/auth/login", { name: name.trim(), token: token.trim() });
        login(r.name || name.trim(), token.trim());
        onLogin();
        return;
      }
      // 主形态：用户名+密码（密码字段空时把值当老 token 发，双轨兼容）
      if (!name.trim() || !password) { setError("请输入用户名与密码"); setBusy(false); return; }
      const r = await api<{ ok?: boolean; name: string; token?: string }>("/auth/login", { name: name.trim(), password });
      if (r.token) {
        login(r.name || name.trim(), r.token);
        onLogin();
      } else {
        // 兼容老响应（operators.json 双因子无 token 回传）：把输入的凭据当 token 存
        login(r.name || name.trim(), password);
        onLogin();
      }
    } catch (err: any) {
      setError(String(err?.message ?? err));
    } finally { setBusy(false); }
  };

  const title = mode === "bootstrap" ? "初始化管理员" : mode === "register" ? "邀请码注册" : "登录";

  return <div className="login-page" role="main">
    <form className="login-card" onSubmit={submit} aria-label={title}>
      <div className="login-brand"><span className="logo">π</span><div><strong>Team Pi</strong><small>Agent Workflow</small></div></div>
      <h1>{title}</h1>
      {mode === "login" && <p className="login-hint">使用团队成员账号登录。没有账号？找管理员要邀请码。</p>}
      {mode === "bootstrap" && <p className="login-hint">系统还没有任何用户——创建的第一个账号即管理员。</p>}
      {mode === "register" && <p className="login-hint">输入管理员发给你的邀请码完成注册。</p>}
      {mode === "legacy" && <p className="login-hint">使用团队签发的访问令牌登录（一人一 token，兼容迁移期）。</p>}

      <label><span>用户名</span>
        <input value={name} autoComplete="username" placeholder="如：lixb" aria-label="用户名"
          onChange={(e) => setName(e.target.value)} />
      </label>
      {(mode === "register" || mode === "bootstrap") && (
        <label><span>显示名（可选）</span>
          <input value={displayName} placeholder="看板上显示的名字" aria-label="显示名"
            onChange={(e) => setDisplayName(e.target.value)} />
        </label>
      )}
      {mode === "register" && (
        <label><span>邀请码</span>
          <input value={invite} placeholder="10 位邀请码" aria-label="邀请码"
            onChange={(e) => setInvite(e.target.value)} />
        </label>
      )}
      {mode !== "legacy" ? (
        <label><span>密码</span>
          <input type="password" value={password} autoComplete={mode === "login" ? "current-password" : "new-password"}
            placeholder={mode === "login" ? "密码" : "至少 8 位"} aria-label="密码"
            onChange={(e) => setPassword(e.target.value)} />
        </label>
      ) : (
        <label><span>Token</span>
          <input type="password" value={token} autoComplete="current-password" placeholder="访问令牌" aria-label="Token"
            onChange={(e) => setToken(e.target.value)} />
        </label>
      )}
      {error && <p className="login-error" role="alert">{error}</p>}
      <button className="primary login-submit" type="submit" disabled={busy}>
        {busy ? "提交中…" : mode === "bootstrap" ? "创建管理员账号" : mode === "register" ? "注册并登录" : "登录"}
      </button>
      {hasUsers !== false && (
        <p className="login-switch">
          {mode === "login" && <>
            <a role="button" onClick={() => { setMode("register"); setError(""); }}>邀请码注册</a>
            {" · "}
            <a role="button" onClick={() => { setMode("legacy"); setError(""); }}>用 token 登录</a>
          </>}
          {mode !== "login" && <a role="button" onClick={() => { setMode("login"); setError(""); }}>返回登录</a>}
        </p>
      )}
    </form>
  </div>;
}
