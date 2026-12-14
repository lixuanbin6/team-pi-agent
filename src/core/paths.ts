// paths.ts — 路径与启动环境（唯一真相源；kernel 与各域模块统一从这里拿）
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const WF_ROOT = process.env.PI_WORKFLOWS_ROOT ?? join(homedir(), ".pi/workspaces/pi-workflows");
export const STATE_FILE = join(WF_ROOT, "state.json");
export const ARTIFACT_DIR = join(WF_ROOT, "artifacts");
export const PORT = Number(process.env.TEAM_PI_PORT ?? 9800);
// ponytail: 桌面版由 main.cjs 注入 TEAM_PI_UI_ROOT（resources/ui）；源码跑时回落仓库 dist/ui
export const UI_ROOT = process.env.TEAM_PI_UI_ROOT ?? join(import.meta.dir, "../../dist/ui") // ponytail: paths 迁入 core/ 后基准是 src/core——dist 在仓库根两层上;
export const AGENT_DIR = process.env.TEAM_PI_AGENT_DIR ?? join(homedir(), ".pi/agent"); // ponytail: 隔离实例可指向副本，供应商配置编辑不写穿生产

// .env 仅支持 KEY=VALUE（当前团队模板正是此格式）；需要引号/展开时再换 dotenv
// 凭据放仓库外一层（~/.pi/workspaces/.env）；仓库根旧位置仍读，兼容已部署机器
const envFile = [join(WF_ROOT, ".env"), join(WF_ROOT, "..", ".env")].find((x) => existsSync(x)) ?? join(WF_ROOT, "..", ".env");
if (existsSync(envFile)) for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
  const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
}

export const projectConfigFile = (project: string) => join(WF_ROOT, "projects", project, "workspace.json");
export const workspaceConfigFile = (name: string) => {
  const project = join(WF_ROOT, "projects", name, "workspace.json");
  return existsSync(project) ? project : join(WF_ROOT, "agents", name, "workspace.json");
};

// ---------- 发布编排（G-1）：deploy.json 与 workflow.json/roles.json 同属规范包层 ----------
// 函数式取值（不在模块加载期固化）：单测/多实例可用 TEAM_PI_DEPLOY_FILE 指向独立文件
// （env 在 paths.ts 加载期已从 WF_ROOT/.env 回填，未显式设置时才轮到缺省路径）
export const DEPLOY_FILE = join(WF_ROOT, "deploy.json");
export const deployConfigFile = () => process.env.TEAM_PI_DEPLOY_FILE ?? DEPLOY_FILE;

// ---------- 会话历史（落盘，kernel 重启不丢）----------
export const HIST_DIR = join(WF_ROOT, "history");
export const PI_SESSION_DIR = join(HIST_DIR, "sessions");

// ---------- 会话附件（粘贴图落盘桥接：模型侧 image content + zai_vision_call 本地路径双通道）----------
export const ATTACH_DIR = join(WF_ROOT, "attachments");

// ---------- scheduler ----------
export const SCHED_FILE = join(WF_ROOT, "schedule.json");
// F3（任务 2.1）：逐次执行记录（ExecutionRecord）追加落盘——与 schedule.json 同目录，JSONL 一行一记录
export const SCHED_HIST_FILE = join(WF_ROOT, "schedule-history.jsonl");

// ---------- 工作区持久化 ----------
export const WS_CURRENT_FILE = join(WF_ROOT, "current-workspace");

// ---------- 项目记忆（mem0）----------
export const MEMORY_GLOBAL_FILE = join(WF_ROOT, "memory.json");

// ---------- 决策域（统一决策阶段一）：决策记录/账号/名单/锁的唯一根 ----------
export const DECISION_DIR = () => process.env.TEAM_PI_DECISION_DIR ?? join(WF_ROOT, "decisions");

// ---------- 供应商（读 pi auth.json + models-store.json；写回 auth.json）----------
export const AUTH_FILE = join(AGENT_DIR, "auth.json");
export const MODELS_FILE = join(AGENT_DIR, "models-store.json");
export const MODELS_CONFIG_FILE = join(AGENT_DIR, "models.json");
