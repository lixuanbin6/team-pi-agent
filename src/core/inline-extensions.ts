// inline-extensions.ts — 会话级 inline extension 工厂（自 core/agent.ts runRole 内联拆出，PLAN-v12 E 组工程收尾）
// 三个 pi SDK 原生 tool_call 拦截器：ask-gate（工具级 ask 闸门）/ read-dedup（read 去重守卫）/ dbx-guard（DBX 防线）。
// 零 agent 依赖：ask 卡走 ask-gate（pendingAsks/makeAskId），SSE 走 bus，DBX 判定走 security（纯函数）——不 import agent.ts（防成环）。
import { dbxCallBlocked, nacosCallBlocked, type DbxPolicy } from "../security";
import { emit } from "./bus";
import { pendingAsks, makeAskId } from "./ask-gate";

// ponytail: 工具级 ask 闸门（借鉴 Managed Agents permission_policy: always_ask）——tools 里 {name, ask:true} 的工具调用前弹 ask_user 卡
export function askGateExtension(key: string, askTools: Set<string>) {
  return { name: "ask-gate", hidden: true, factory: (pi: any) => {
    pi.on("tool_call", async (event: any) => {
      if (!askTools.has(event.toolName)) return;
      const answer = await new Promise<string>((resolve) => {
        const askId = makeAskId("askgate");
        // C2: ask 卡带上下文——工具入参截断 200 字 + 到期时间戳（UI 显示参数与倒计时，超时不静默）
        const askDetail = (() => { try { return JSON.stringify((event as any).input ?? (event as any).args ?? {}); } catch { return "{}"; } })().slice(0, 200);
        const askExpiresAt = Date.now() + 90_000;
        const timer = setTimeout(() => { if (pendingAsks.delete(askId)) emit({ key, type: "ask", id: askId, event: "expired", expiresAt: askExpiresAt }); resolve("__timeout__"); }, 90_000);
        pendingAsks.set(askId, { key, question: `放行工具调用 ${event.toolName}？`, options: ["允许", "拒绝"], resolve: (v: string) => resolve(v), timer });
        emit({ key, type: "ask", id: askId, event: "new", question: `放行工具调用 ${event.toolName}？`, options: ["允许", "拒绝"], detail: askDetail, expiresAt: askExpiresAt });
      });
      if (answer === "允许") return;
      return { block: true, reason: answer === "__timeout__" ? "用户 90 秒未应答，工具被拒。停止该操作，把需要确认的内容写成文字问用户。" : "用户拒绝了本次工具调用。不要重试同一操作，改为文字向用户说明。" };
    });
  } };
}

// ponytail: read 去重守卫——规范/文档/SKILL 同路径重复 read 直接 block 并告知已读过（实测全仓重复读 212 次，长会话注意力挤出后的机械重读烧 token+往返）
// 升级路径：若误伤多，改白名单（只拦 docs/ 与 skills）或按 mtime 失效
export function readDedupExtension() {
  return { name: "read-dedup", hidden: true, factory: (pi: any) => {
    const seenDocs = new Set<string>(); // 会话内已读过的规范/文档路径
    pi.on("tool_call", (event: any) => {
      if (event.toolName !== "read") return;
      const raw = String(event.input?.path ?? "");
      const norm = raw.replace(/^\.\//, "").replace(/\\/g, "/");
      if (!/(^|\/)(docs\/|skills\/|AGENTS\.md|CLAUDE\.md|README\.md|规范)/.test(norm) && !norm.endsWith("SKILL.md")) return;
      if (seenDocs.has(norm)) {
        return { block: true, reason: `本会话已读过 ${raw}（内容未变，全文就在上文）。直接引用已有内容继续，不要再 read；仅当怀疑文件已变更时才重读并说明变化点。` };
      }
      seenDocs.add(norm);
    });
  } };
}

// ponytail: DBX 防线——仅 role.dbx 配置了的角色生效（riskbot 等出报告角色）。判定逻辑在 security.ts（纯函数+单测）。
//   拦两类：写 SQL（含 WITH…DELETE / 注释伪装 / 多语句）与禁用连接（生产库；只传不透明 connection_id 也拒）
export function dbxGuardExtension(policy: DbxPolicy) {
  return { name: "dbx-guard", hidden: true, factory: (pi: any) => {
    pi.on("tool_call", (event: any) => {
      const blocked = dbxCallBlocked(event.toolName, event.input ?? event.args ?? {}, policy);
      if (!blocked) return;
      return { block: true, reason: `ROLE_BOUNDARY: ${blocked}。本角色只能对测试库执行 SELECT/EXPLAIN——把需要写操作的步骤写进报告交给人工执行，不要换写法重试。` };
    });
  } };
}

// ponytail: NACOS 防线（G1-C 遗留）——readOnly 角色生效（roles.json readOnly:true 是唯一角色标记，不新造分类）。
// nacos_call 透传网关只放行只读白名单（判定在 security.ts 纯函数+单测），publish_config 等写类硬拒；
// 查询（get_config 等）保持可用，非只读角色行为不变。
export function nacosGuardExtension() {
  return { name: "nacos-guard", hidden: true, factory: (pi: any) => {
    pi.on("tool_call", (event: any) => {
      const blocked = nacosCallBlocked(event.toolName, event.input ?? event.args ?? {});
      if (!blocked) return;
      return { block: true, reason: `ROLE_BOUNDARY: ${blocked}。把需要写 nacos 的步骤写进报告交给人工执行，不要换写法重试。` };
    });
  } };
}
// 装配开关：只有 readOnly 角色挂 nacos-guard（analyst/reviewer/ops/tester/logbot 等）
export function nacosGuardForRole(role: { readOnly?: boolean }) {
  return role.readOnly ? [nacosGuardExtension()] : [];
}
