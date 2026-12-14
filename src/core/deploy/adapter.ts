// adapter.ts — 发布适配器（DeployAdapter）接口 + 注册表（G-1 部署编排 v1）
//
// 设计纪律（产品拍板 12-12）：**发布后端不定死**——编排层只认本文件的接口，不认任何发布平台。
//   * 本文件与 flow.ts（编排）**零平台专名**：只出现 deploy/status/state/target 这类通用词；
//   * 首个实现住在同目录 jenkins.ts，平台专名（URL 形态、CSRF 头、队列项、构建号）
//     全部收在适配器实现内，编排层与配置 schema 均不感知；
//   * 换发布后端 = 新写一个适配器 + 改 deploy.json 的 adapter 字段，kernel 一行不动。
//
// 适配器契约（最小面）：
//   deploy(req)  → 触发一次发布，立刻返回 handle（deployId 是适配器自解释的不透明串，
//                  编排层只负责把它原样回传给 status()）
//   status(id)   → 回读一次当前状态（running / success / failure / unknown），不阻塞轮询由编排层做
//
// 为什么 status 只收 deployId：编排层不该持有适配器的会话状态（job 名、build 号、queue 位置……
// 都是平台细节）。把「在哪里查」编码进 deployId，编排层就永远只是「拿着票据去问结果」。

/** 发布状态（闭集）：unknown = 既非进行中也非终态（查询失败/超时/目标缺失），看板按「未知」透出并留事件 */
export type DeployState = "running" | "success" | "failure" | "unknown";

/** 发布目标：`id` 的语义由适配器解释（首个实现里 = 流水线/job 名），编排层只当不透明标识传递 */
export interface DeployTarget {
  id: string;
  /** 目标固定参数（分支/应用名/集群……）：来自项目 publish.params；环境翻译由编排层经 publish.envParams 单独交给 environment，见 config.ts translateEnvForAdapter */
  params?: Record<string, string>;
}

/** 一次发布请求（编排层 → 适配器） */
export interface DeployRequest {
  ticketId: string;
  project?: string;
  /** 适配器参数值（v2：编排层已按项目 publish.envParams 把业务环境 id 翻译成参数值再交过来；
   *  适配器只认参数值，不知道「业务环境」概念——翻译表见 config.ts translateEnvForAdapter） */
  environment?: string;
  target: DeployTarget;
  /** 适配器专属配置（deploy.json 的 options 原样透传）：编排层不解读、不校验，只看适配器自己 */
  options?: Record<string, unknown>;
}

/** 触发结果：deployId 不透明；url 可给人点开看（控制台/构建页），没有就不给 */
export interface DeployHandle {
  deployId: string;
  url?: string;
}

/** job 清单拉取的可选能力（设置面「选 job」下拉用）：适配器自行决定是否实现。
 *  抛错即失败——错误信息要给人看（凭据缺失/认证失败/超时的人话分类，由实现方负责）。 */
export interface DeployAdapterJobsCtx { options?: Record<string, unknown> }

/** 回读结果：detail 给人看（如 "BUILDING"、"result=FAILURE"、"排队中"） */
export interface DeployStatus {
  state: DeployState;
  detail?: string;
  url?: string;
}

/** 适配器接口（实现方只需实现 deploy/status + name；jobs 可选） */
export interface DeployAdapter {
  /** 适配器名（v2 = deploy.json connections.<名>.adapter 按此查找；同一 name 后注册者覆盖先注册者） */
  readonly name: string;
  deploy(req: DeployRequest): Promise<DeployHandle>;
  status(deployId: string, ctx?: { options?: Record<string, unknown> }): Promise<DeployStatus>;
  /** 拉目标清单（job 名数组）；未实现 = 该适配器不支持清单，设置面只允许手输 */
  jobs?(ctx?: DeployAdapterJobsCtx): Promise<string[]>;
}

// ---------- 注册表 ----------
// 进程级单例 Map：jenkins.ts 在模块加载期自注册（见 index.ts 的副作用 import），单测可注册 fake 替身。
// 用 Map 而非硬编码 switch：换后端不改编排层；同名后注册覆盖先注册（单测替身 / 热换实现）。
const registry = new Map<string, DeployAdapter>();

export function registerDeployAdapter(adapter: DeployAdapter): DeployAdapter {
  const name = String(adapter?.name ?? "").trim();
  if (!name) throw new Error("DeployAdapter.name 必填（deploy.json 的 adapter 按名字查找）");
  registry.set(name, adapter);
  return adapter;
}

/** 按名查找；name 为空/未注册 → undefined（编排层据此判定「未配置/未注册」，不抛错） */
export function getDeployAdapter(name?: string | null): DeployAdapter | undefined {
  const key = String(name ?? "").trim();
  return key ? registry.get(key) : undefined;
}

/** 已注册适配器名清单（管理面/诊断用） */
export function listDeployAdapters(): string[] {
  return [...registry.keys()].sort();
}

/** 摘除一个适配器（单测清理用；生产无调用点） */
export function unregisterDeployAdapter(name: string): boolean {
  return registry.delete(String(name ?? "").trim());
}
