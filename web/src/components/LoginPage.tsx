// LoginPage.tsx — TEAM-DEPLOY A1：token 登录页（一人一 token；服务端 operators.json timing-safe 校验）。
// 出现时机：任一 API 回 401（鉴权 on 且无/错 token）。TEAM_PI_AUTH=off / 未配 operators.json 时服务端
// 永不 401 → 本页不出现（单人模式零打扰）。登录成功 → 存 localStorage → onLogin（App 重连 SSE + 全量刷新）。
import { useState } from "react";
import { api } from "../api";
import { useAuth } from "../stores/auth";

export function LoginPage({ onLogin }: { onLogin: () => void }) {
  const login = useAuth((s) => s.login);
  const [name, setName] = useState(localStorage.getItem("pi:auth-name") ?? "");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    if (!name.trim() || !token.trim()) { setError("请输入用户名与 token"); return; }
    setBusy(true); setError("");
    try {
      const r = await api<{ ok: boolean; name: string }>("/auth/login", { name: name.trim(), token: token.trim() });
      login(r.name || name.trim(), token.trim());
      onLogin();
    } catch (err: any) {
      setError(String(err?.message ?? err));
    } finally { setBusy(false); }
  };
  return <div className="login-page" role="main">
    <form className="login-card" onSubmit={submit} aria-label="登录">
      <div className="login-brand"><span className="logo">π</span><div><strong>Team Pi</strong><small>Agent Workflow</small></div></div>
      <h1>登录</h1>
      <p className="login-hint">使用团队签发的访问令牌登录（一人一 token）。令牌由管理员在服务端 operators.json 维护。</p>
      <label><span>用户名</span>
        <input value={name} autoComplete="username" placeholder="如：lixb" aria-label="用户名"
          onChange={(e) => setName(e.target.value)} />
      </label>
      <label><span>Token</span>
        <input type="password" value={token} autoComplete="current-password" placeholder="访问令牌" aria-label="Token"
          onChange={(e) => setToken(e.target.value)} />
      </label>
      {error && <p className="login-error" role="alert">{error}</p>}
      <button className="primary login-submit" type="submit" disabled={busy || !name.trim() || !token.trim()}>
        {busy ? "登录中…" : "登录"}
      </button>
    </form>
  </div>;
}
