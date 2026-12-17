// publish.ts — 项目发布目标（projects/<ws>/workspace.json 的 publish 块）读写（PLAN-DEPLOY-CONFIG-UI §1）
//
// publish 块属于**项目**：引用一条全局连接 + 一个目标 + 环境→参数值翻译表（模型见 config.ts）。
// 落盘纪律：
//   1. **写前重读**：advance 写 publish 与手工编辑/其他写入并发（风险表 #2）——先读当前文件最新内容再合并，
//      绝不用过期快照整包覆盖（agent.ts finishArtifact 同款教训）。
//   2. **原子写**：tmp + rename（复刻 mcp-config / agents-ws.create 先例）——写中途 kill 不留半截 JSON。
//   3. 审计只记连接名/目标名，不记参数值（零敏感面；params/envParams 本身非机密但没必要进审计）。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { WF_ROOT, projectConfigFile } from "../paths";
import { auditHere } from "../audit";
import { validatePublishShape, type PublishBlock } from "./config";

const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** 读项目的 publish 块：文件缺失 / 坏 JSON / 块不合法（缺 connection/target）→ null（= 未配置，走现状）。 */
export function loadPublishBlock(project?: string, readFile: (p: string) => string = (p) => readFileSync(p, "utf8")): PublishBlock | null {
  const name = String(project ?? "").trim();
  if (!name) return null;
  const file = projectConfigFile(name);
  let raw: unknown;
  try { raw = JSON.parse(readFile(file)); } catch { return null; }
  if (!isPlainObj(raw) || !isPlainObj(raw.publish)) return null;
  const v = validatePublishShape(raw.publish); // 只做形状校验（connection 是否存在属全局配置的运行时问题，交给 flow 如实报）
  return v.ok ? v.block : null;
}

/**
 * 把 publish 块写进项目的 workspace.json（合并写：只动 publish 键，其余键原样保留）。
 * 文件不存在则创建最小结构（{name, kind:"project", publish}）；目录不存在则连带创建。
 * 校验形状（connection 存在性由调用方按全局配置校验）；成功返回落盘路径。
 */
export function writePublishBlock(project: string, publish: unknown, io: {
  readFile?: (p: string) => string; writeFile?: (p: string, s: string) => void; exists?: (p: string) => boolean;
} = {}): { file: string; block: PublishBlock } {
  const name = String(project ?? "").trim();
  if (!name) throw new Error("项目名不能为空（publish 块挂在 projects/<项目>/workspace.json）");
  const read = io.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const exists = io.exists ?? existsSync;
  const file = join(WF_ROOT, "projects", name, "workspace.json"); // 固定 projects/：publish 是项目语义，不吃 agents/ 兜底
  const v = validatePublishShape(publish);
  if (!v.ok) throw new Error(v.error);
  const block = v.block;

  let ws: Record<string, unknown> = {};
  if (exists(file)) {
    try { ws = JSON.parse(read(file)); } catch (e) {
      throw new Error(`workspace.json 解析失败，拒绝覆盖（请手工修复后重试）${file}: ${(e as Error)?.message ?? e}`);
    }
    if (!isPlainObj(ws)) throw new Error(`workspace.json 不是 JSON 对象，拒绝覆盖：${file}`);
  } else {
    ws = { name, kind: "project" };
  }
  ws.publish = block; // 只动 publish 键（重读后的最新内容上合并，防覆盖手工编辑）
  const write = io.writeFile ?? ((p: string, s: string) => {
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, s);
    renameSync(tmp, p);
  });
  write(file, `${JSON.stringify(ws, null, 2)}\n`);
  auditHere("deploy.publish.save", name, `connection=${block.connection} target=${block.target}`);
  return { file, block };
}
