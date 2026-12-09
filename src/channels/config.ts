// channels/config.ts — CU-2 #2：频道配置读取（wecomChannels → channels[] 升级的兼容层）+ 文件发送根目录推导。
// 兼容策略（侵入最小）：读取侧「双读」——新格式 channels[] 优先，旧 wecomChannels 数组、更旧的 wecomChannel
// 单节点逐级回落（读取即视为 wecom）；保存侧一次性迁移（写 channels[] 并删旧键，见 core/channels.saveChannels）。
// 读出的 config.secret 已是 resolveChannelSecret 解析后的真实值（仅内存）；取不到 secret / enabled:false 的频道不进连接列表（fail-closed）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveChannelSecret } from "../wecom-secret";
import type { ChannelConfig, ChannelType } from "./types";

const KNOWN_TYPES: ChannelType[] = ["wecom", "mock"];

export function loadChannelConfigs(wsFile: string): ChannelConfig[] {
  try {
    const cfg = JSON.parse(readFileSync(wsFile, "utf8"));
    // 双读：channels[]（新，带 type）→ wecomChannels（旧，视为 wecom）。channels[] 一旦存在（哪怕空数组）即新格式生效。
    const rawList: Record<string, any>[] = Array.isArray(cfg.channels) ? cfg.channels : Array.isArray(cfg.wecomChannels) ? cfg.wecomChannels : [];
    const out: ChannelConfig[] = [];
    for (const c of rawList) {
      const type = (c.type ?? "wecom") as ChannelType; // 缺 type = 旧 UI / 旧配置写的企微频道
      if (!KNOWN_TYPES.includes(type)) { console.error(`[channels] 频道 ${c.name} 的 type=${type} 未支持，跳过`); continue; }
      if (c.enabled === false) continue; // 关停频道不进连接列表（manager 视为「已删除」→ delta 断开）
      if (type === "wecom") {
        if (!c.botId || !c.name) continue;
        const secret = resolveChannelSecret(c);
        if (!secret) { console.error(`[channels] 频道 ${c.name} 的 secret 不可用（secretEnv=${c.secretEnv ?? "-"} 未设置或为空），跳过连接`); continue; }
        out.push({ type, name: String(c.name), role: String(c.role ?? "analyst"), enabled: true, botId: String(c.botId), secret,
          ...(c.secretEnv ? { secretEnv: String(c.secretEnv) } : {}), ...(c.wsUrl ? { wsUrl: String(c.wsUrl) } : {}) });
      } else {
        out.push({ type, name: String(c.name), role: String(c.role ?? "assistant"), enabled: true });
      }
    }
    if (rawList.length) return out;
    // 兼容更旧的单频道节点 wecomChannel（CU-1 之前的格式）：迁移成一条匿名频道「企微」
    if (cfg.wecomChannel?.enabled) {
      const c = cfg.wecomChannel;
      const secret = resolveChannelSecret(c);
      if (!secret) { console.error("[channels] 旧单频道节点 secret 不可用（secretEnv 未设置），跳过连接"); return []; }
      return [{ type: "wecom", name: "企微", botId: String(c.botId), secret, role: String(c.defaultRole ?? "analyst"), enabled: true, ...(c.wsUrl ? { wsUrl: String(c.wsUrl) } : {}) }];
    }
    return [];
  } catch { return []; } // 配置缺失/写坏：零频道，不阻断内核
}

// 文件回复允许的根：wsFile 是 <WF_ROOT>/projects/<工作区>/workspace.json 或 agents/<名>/workspace.json
//   → repo 在其同级。推导不出来（路径形态不符）时返回空数组 = 禁发一切文件，而不是放开。
export function allowedRootsFor(wfRoot: string, wsFile: string): string[] {
  try {
    const parent = join(wsFile, "..");
    const repo = join(parent, "repo");
    return [repo];
  } catch { return []; }
}
