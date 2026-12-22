// SettingsCenter.tsx — U3 设置中心聚合页：左窄导航（8 分区，active 态 accent-soft）+ 右 section
// 聚合原 8 个低频 tab（MCP/供应商/技能/角色/频道/记忆/知识库/定时任务）；各面板组件原样复用零改造，
// 仅在 settings 语境下剥掉自带 .page 的外层 padding（见 style.css .settings-body .page）
import { SETTINGS_SECTIONS, type SettingsSection } from "../nav";
import { Schedule, MemoryPanel, KnowledgePanel, McpPanel, PluginsPanel, Providers, SkillsPanel, AgentsWsPanel, DeployConfigPanel } from "../panels";
import { TeamSecretsPanel } from "../features/team-secrets";
import { WorkflowPanel } from "../features/workflow-panel";
import { RolesPanel } from "../roles-panel";
import { WecomChannelPanel } from "../wecom-channel-panel";
import type { Role } from "../ui";
import "../provider-form.css"; // U3：供应商表单样式随 Providers 面板在设置中心内加载（原 App 全局导入）

export function SettingsCenter({
  section,
  onSection,
  roles,
  onError,
  onRefreshRoles,
}: {
  section: SettingsSection;
  onSection: (s: SettingsSection) => void;
  roles: Record<string, Role>;
  onError: (m: string, level?: any, action?: any) => void;
  onRefreshRoles: () => void;
}) {
  const meta = SETTINGS_SECTIONS.find((s) => s.id === section) ?? SETTINGS_SECTIONS[0];
  return <section className="page settings-page">
    <div className="settings-layout">
      <nav className="settings-rail" aria-label="设置分区">
        {SETTINGS_SECTIONS.map((s) => (
          <button key={s.id} className={s.id === section ? "active" : ""} title={s.desc}
            aria-current={s.id === section ? "page" : undefined}
            onClick={() => onSection(s.id)}>
            <span className="lb">{s.label}</span>
          </button>
        ))}
      </nav>
      <div className="settings-body" role="region" aria-label={meta.label}>
        {section === "workflow" && <WorkflowPanel onError={onError} />}
        {section === "team-secrets" && <TeamSecretsPanel onError={onError} />}
        {section === "plugins" && <PluginsPanel onError={onError} />}
        {section === "mcp" && <McpPanel onError={onError} />}
        {section === "agents" && <AgentsWsPanel onError={onError} />}
        {section === "deploy" && <DeployConfigPanel onError={onError} />}
        {section === "providers" && <Providers onError={onError} />}
        {section === "skills" && <SkillsPanel onError={onError} />}
        {section === "roles" && <RolesPanel roles={roles} onError={onError} onRefresh={onRefreshRoles} />}
        {section === "wecom" && <WecomChannelPanel onError={onError} />}
        {section === "memory" && <MemoryPanel onError={onError} />}
        {section === "knowledge" && <KnowledgePanel onError={onError} />}
        {section === "schedule" && <Schedule roles={roles} onError={onError} />}
      </div>
    </div>
  </section>;
}
