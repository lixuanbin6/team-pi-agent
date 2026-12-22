// yunxiao-team.ts — 云效对接的「团队事实」单一真相源
//
// 这些值不是程序逻辑，是某一个团队/企业的云效空间事实。以前它们以字面量的形式散在
// agent.ts / routes/yunxiao.ts 的 7 个位置（外加 web/ 一处），换团队部署时得全文搜索逐个替换，
// 漏一个就是「查询 silently 查到别的空间」。现在集中在这里：换团队只改这一个文件。
//
// 优先级（见 resolveYunxiaoConfig）：工作区 workspace.json 的 yunxiao 节 > 这里的团队默认值。
// 生产 6 个工作区里只有 1 个显式配置了 yunxiao，其余全靠这里的默认值在跑——所以这些默认值
// 不能删，只能集中。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveYunxiaoTeamCfg } from "./core/secret-resolver";

export interface YunxiaoTeamDefaults {
  orgId: string;
  spaceId: string;
  /** 状态名 → 云效状态 identifier（按空间的 Task 类型实测；Req 类可能不同，不匹配时云效返回 400，原样报给 UI） */
  statusIds: Record<string, string>;
  /** 本团队云效工单编号形态 */
  ticketIdPattern: RegExp;
  /** 写扩展未指定经办人时的默认经办人（yunxiao-write 扩展读 YUNXIAO_DEFAULT_ASSIGNEE，内核只负责兜底） */
  defaultAssignee: string;
}

// D-2 团队设置化：原硬编码值退役为 FALLBACK 兜底（DB team scope kind=yunxiao 未配置时保持旧行为零变化）。
// 正式配置走「团队设置」UI（secrets 表），代码不再持有真实团队值。
const YUNXIAO_TEAM_FALLBACK: YunxiaoTeamDefaults = {
  orgId: "68b533edefefeec54ed622b6",
  spaceId: "f9464a01e909d4da2a63b54e5d",
  // 云效空间实测（2026-12-16）：状态 id 100010 的 displayName 是「处理中」；「进行中」保留为历史别名（前端下拉在用）
  statusIds: { "未开始": "f98acc0cbd850d327325903227", "处理中": "100010", "进行中": "100010", "已完成": "100014", "已阻塞": "100012" },
  ticketIdPattern: /^HLKCRM-\d+$/,
  defaultAssignee: "68ec74a419f260d93e7bbe2f",
};

/** 团队云效事实（动态）：DB 团队设置 → 兜底常量。每次调用现读（配置改后即时生效，无缓存失效问题）。 */
export function getYunxiaoTeamDefaults(): YunxiaoTeamDefaults {
  try {
    const c = resolveYunxiaoTeamCfg();
    return {
      orgId: c.orgId, spaceId: c.spaceId, statusIds: c.statusIds, defaultAssignee: c.defaultAssignee,
      ticketIdPattern: new RegExp(`^${c.ticketPrefix}-\\d+$`),
    };
  } catch { // DB 未就绪（极端：单测内存库无 secrets 表）→ 兜底
    return YUNXIAO_TEAM_FALLBACK;
  }
}

/** 兼容导出（旧调用点静态引用）：⚠️ 模块加载期快照——运行时请改用 getYunxiaoTeamDefaults() */
export const YUNXIAO_TEAM: YunxiaoTeamDefaults = YUNXIAO_TEAM_FALLBACK;

/** 云效状态名/identifier → identifier。未知名称返回 null（调用方 fail-closed：绝不把裸中文名发给云效）。
 *  已是 identifier（纯数字或长 hex）原样返回。 */
export function resolveYunxiaoStatusId(raw: string, map: Record<string, string> = YUNXIAO_TEAM.statusIds): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (map[s]) return map[s];
  if (/^\d+$/.test(s) || /^[0-9a-f]{20,}$/i.test(s)) return s;
  return null;
}

export interface YunxiaoResolved {
  orgId: string;
  spaceId: string;
  /** 该工作区是否显式配置了云效（false = 正在使用团队默认值） */
  explicit: boolean;
}

/** 纯函数：工作区配置覆盖团队默认值。只认字符串，防止配置写错类型（数字/对象）后拼进 URL。 */
export function mergeYunxiaoConfig(workspaceCfg: unknown, defaults: YunxiaoTeamDefaults = YUNXIAO_TEAM): YunxiaoResolved {
  const c = (workspaceCfg && typeof workspaceCfg === "object" ? workspaceCfg : {}) as Record<string, unknown>;
  const pick = (k: "orgId" | "spaceId"): string => (typeof c[k] === "string" && c[k] ? (c[k] as string) : defaults[k]);
  return { orgId: pick("orgId"), spaceId: pick("spaceId"), explicit: typeof c.orgId === "string" || typeof c.spaceId === "string" };
}

/**
 * 按工单所属工作区解析云效配置。
 *
 * 为什么不读 process.env.YUNXIAO_SPACE_CONFIG：那是进程级全局，由「最后一个创建会话的工作区」决定。
 * 两个工作区配置不同时，先建的会话后发起的云效查询会拿到别人的空间。内核侧按工单自己的 project
 * 解析，结果只取决于工单，不取决于谁最后跑过。
 *
 * project 未知（旧工单 / 频道会话）时回落到「当前工作区」——与 runRole 用 t.project ?? getCurrentWorkspace()
 * 的口径一致。
 *
 * wfRoot 必须显式传入：本模块故意不导入 core/paths——那样模块加载期就会去读 WF_ROOT 下的 .env，
 * 这个纯函数模块的单测也就没法脱离隔离目录运行。
 */
export function resolveYunxiaoConfig(project: string | undefined, getCurrentWorkspace: () => string, wfRoot: string): YunxiaoResolved {
  const name = project ?? getCurrentWorkspace();
  let cfg: unknown = {};
  // 与 core/workspace.workspaceConfigFile 同一查找顺序：projects/<name> 优先，其次 agents/<name>
  const f = [join(wfRoot, "projects", name, "workspace.json"), join(wfRoot, "agents", name, "workspace.json")].find((x) => existsSync(x));
  if (f) { try { cfg = (JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>).yunxiao ?? {}; } catch { cfg = {}; } }
  return mergeYunxiaoConfig(cfg);
}

/** 云效 OpenAPI 基址（只依赖 orgId） */
export const yunxiaoApiBase = (orgId: string): string => `https://openapi-rdc.aliyuncs.com/oapi/v1/projex/organizations/${orgId}`;

/** 云效网页端：工单搜索页 / 工单详情页 */
export const yunxiaoSearchUrl = (spaceId: string, keyword: string): string =>
  `https://devops.aliyun.com/projex/project/${spaceId}/workitem/search?keyword=${encodeURIComponent(keyword)}`;
export const yunxiaoWorkitemUrl = (spaceId: string, id: string): string => `https://devops.aliyun.com/projex/project/${spaceId}/workitem/${id}`;

export const isYunxiaoTicketId = (id: string): boolean => YUNXIAO_TEAM.ticketIdPattern.test(id);
