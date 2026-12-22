// TeamSecretsPanel.tsx — D-2 团队凭据保险箱（admin）/ 我的凭据（member）合一面板。
//   值只写不回读：列表显示脱敏回显（如 yu****ue）；增删走 /admin/secrets（team）/ /my/secrets（user）。
//   卡片按 kind 分组：云效 / GitLab / Jenkins / 腾讯文档 / 企微 / 团队模型 key（团队）；我的模型 key（个人）。
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";

interface SecretMeta { scope: string; kind: string; key: string; masked: string; updatedBy: string | null; updatedAt: string }

interface KindDef {
  kind: string; label: string; keys: { key: string; label: string; hint?: string }[];
}

// 团队凭据卡片定义（key 与后端 yunxiao 解析约定一致：token/orgId/spaceId/statusJson/ticketPrefix/defaultAssignee）
const TEAM_KINDS: KindDef[] = [
  { kind: "yunxiao", label: "云效", keys: [
    { key: "token", label: "AccessToken" },
    { key: "orgId", label: "组织 ID" },
    { key: "spaceId", label: "项目空间 ID" },
    { key: "ticketPrefix", label: "工单前缀", hint: "如 HLKCRM（正则由此生成）" },
    { key: "defaultAssignee", label: "默认经办人 ID" },
    { key: "statusJson", label: "状态映射 JSON", hint: '{"未开始":"f98...","处理中":"100010"}' },
  ] },
  { kind: "gitlab", label: "GitLab", keys: [
    { key: "baseUrl", label: "Base URL" },
    { key: "token", label: "AccessToken" },
    { key: "host", label: "Host", hint: "如 git.example.com（remote 越界防线用）" },
  ] },
  { kind: "jenkins", label: "Jenkins", keys: [
    { key: "url", label: "地址" },
    { key: "user", label: "用户" },
    { key: "token", label: "API Token" },
  ] },
  { kind: "tencent_docs", label: "腾讯文档", keys: [{ key: "token", label: "Token" }] },
  { kind: "wecom", label: "企业微信", keys: [{ key: "webhook", label: "群机器人 Webhook" }] },
  { kind: "glm_team", label: "团队模型 Key", keys: [{ key: "apiKey", label: "GLM API Key", hint: "仅用于无人值守任务与兜底" }] },
];
const MY_KINDS: KindDef[] = [
  { kind: "model", label: "我的模型 Key", keys: [{ key: "apiKey", label: "GLM API Key", hint: "存在你本机使用的客户端；中心加密存储，仅本人可见" }] },
];

export function TeamSecretsPanel({ onError }: { onError: (m: string, level?: any, action?: any) => void }) {
  const [me, setMe] = useState<{ role: string } | null>(null);
  const [secrets, setSecrets] = useState<SecretMeta[]>([]);
  const [scope, setScope] = useState<"team" | "user">("team");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");

  const isTeam = scope === "team";
  const isAdmin = me?.role === "admin";
  const kinds = isTeam ? TEAM_KINDS : MY_KINDS;
  const base = isTeam ? "/admin/secrets" : "/my/secrets";

  const loadAll = async () => {
    try {
      const meR = await api<{ name: string; role: string }>("/auth/me");
      setMe(meR);
    } catch { /* 401 已全局处理 */ }
    try {
      const r = await api<{ secrets: SecretMeta[] }>(isTeam ? "/admin/secrets" : "/my/secrets");
      setSecrets(r.secrets);
    } catch (e: any) {
      // member 拉 team 列表会 403——正常（无权限），切到个人 scope
      if (isTeam) { setScope("user"); }
      else onError(String(e?.message ?? e));
    }
  };
  useEffect(() => { void loadAll(); }, [scope]);

  const masked = useMemo(() => {
    const m: Record<string, string> = {};
    for (const s of secrets) m[`${s.kind}/${s.key}`] = s.masked;
    return m;
  }, [secrets]);

  const save = async (kind: string, key: string) => {
    const value = drafts[`${kind}/${key}`];
    if (!value?.trim()) return;
    setBusy(`${kind}/${key}`);
    try {
      await api(base, { kind, key, value: value.trim() });
      setDrafts((d) => ({ ...d, [`${kind}/${key}`]: "" }));
      await loadAll();
      onError(`${isTeam ? "团队" : "个人"}凭据已保存：${kind}/${key}`, "info");
    } catch (e: any) {
      onError(String(e?.message ?? e));
    } finally { setBusy(""); }
  };
  const remove = async (kind: string, key: string) => {
    setBusy(`${kind}/${key}`);
    try {
      await api(`${base}/delete`, { kind, key });
      await loadAll();
      onError(`已删除：${kind}/${key}`, "info");
    } catch (e: any) { onError(String(e?.message ?? e)); }
    finally { setBusy(""); }
  };

  return <div className="page-inner">
    <p className="page-desc">凭据加密存中心数据库（AES-256-GCM）。{isAdmin ? "你是管理员：可管理团队凭据与个人凭据。" : "团队凭据由管理员维护（只读）；下方可管理你的个人凭据。"}</p>
    {isAdmin && (
      <div className="secrets-scope-tabs">
        <button className={isTeam ? "on" : ""} onClick={() => setScope("team")}>团队凭据</button>
        <button className={!isTeam ? "on" : ""} onClick={() => setScope("user")}>我的凭据</button>
      </div>
    )}
    {kinds.map((kd) => {
      const hasAny = kd.keys.some((k) => masked[`${kd.kind}/${k.key}`]);
      return <div key={kd.kind} className="secret-card">
        <div className="secret-card-head"><strong>{kd.label}</strong>{hasAny && <span className="secret-badge">已配置</span>}</div>
        {kd.keys.map((k) => {
          const id = `${kd.kind}/${k.key}`;
          return <div className="secret-row" key={k.key}>
            <label><span>{k.label}</span>{k.hint && <em>{k.hint}</em>}</label>
            <div className="secret-input-row">
              <input value={drafts[id] ?? ""} type="password" placeholder={masked[id] ?? "未配置"}
                onChange={(e) => setDrafts((d) => ({ ...d, [id]: e.target.value }))} />
              <button className="primary" disabled={busy === id || !drafts[id]?.trim()} onClick={() => save(kd.kind, k.key)}>
                {busy === id ? "…" : "保存"}
              </button>
              {masked[id] && <button className="secret-del" disabled={busy === id} title="删除此凭据" onClick={() => remove(kd.kind, k.key)}>删</button>}
            </div>
          </div>;
        })}
      </div>;
    })}
    {!isAdmin && !hasTeamAccessNote(me) && null}
  </div>;
}

const hasTeamAccessNote = (me: { role: string } | null) => Boolean(me);
