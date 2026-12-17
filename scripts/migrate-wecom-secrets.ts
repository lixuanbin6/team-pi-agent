// migrate-wecom-secrets.ts — CU-1 H8 一次性迁移：workspace.json 里的明文 secret → ~/.pi/workspaces/.env
// （WE_COM_<NAME>_SECRET 形式）+ workspace.json 改为 secretEnv 引用。
//
// 用法：bun scripts/migrate-wecom-secrets.ts
//
// 原则与幂等性：
//   * 真实值只写入 .env（在 ~/.pi 下，绝不入 git）；.env 已有同名变量时跳过写入（盘上值为准，绝不覆盖）；
//   * 已是 secretEnv 的频道跳过；没有任何明文时整体 no-op；
//   * 不打印、不回显任何 secret 值。
import { existsSync, readFileSync, writeFileSync, appendFileSync, readdirSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { envVarNameFor } from "../src/wecom-secret";

const WF_ROOT = process.env.PI_WORKFLOWS_ROOT ?? join(homedir(), ".pi/workspaces/pi-workflows");
// 与 paths.ts 的 .env 解析优先级一致：WF_ROOT/.env 优先，否则 ~/.pi/workspaces/.env
const envCandidates = [join(WF_ROOT, ".env"), join(WF_ROOT, "..", ".env")];
const envFile = envCandidates.find((x) => existsSync(x)) ?? envCandidates[envCandidates.length - 1];

const scanDirs = [join(WF_ROOT, "projects"), join(WF_ROOT, "agents")];

let migrated = 0, skippedEnvPresent = 0, alreadyEnv = 0;
const touchedFiles = new Set<string>();

for (const dir of scanDirs) {
  if (!existsSync(dir)) continue;
  for (const name of readdirSync(dir)) {
    const f = join(dir, name, "workspace.json");
    if (!existsSync(f)) continue;
    let ws: any;
    try { ws = JSON.parse(readFileSync(f, "utf8")); } catch (e) { console.error(`[skip] ${f} 解析失败：${(e as Error).message}`); continue; }
    const channels: any[] = Array.isArray(ws.wecomChannels) ? ws.wecomChannels : [];
    let dirty = false;
    for (const c of channels) {
      if (!c || typeof c !== "object") continue;
      if (c.secretEnv) {
        // 已迁移：但若同条目还残留明文 secret（混合状态），清掉冗余明文——env 是唯一真源（H8：盘上无明文）
        if (typeof c.secret === "string" && c.secret) { delete c.secret; dirty = true; touchedFiles.add(f); console.log(`[migrate] 频道「${c.name}」已带 secretEnv，清理残留明文字段`); }
        alreadyEnv++;
        continue;
      }
      const secret = typeof c.secret === "string" ? c.secret : "";
      if (!secret) continue; // 无凭据（禁用/未配置），不动
      const envName = envVarNameFor(c.name ?? "");
      mkdirSync(join(envFile, ".."), { recursive: true });
      const envRaw = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
      const hasVar = new RegExp(`^${envName}=.*$`, "m").test(envRaw);
      if (hasVar) {
        skippedEnvPresent++; // .env 已有同名变量：不覆盖盘上值，只删 json 里的明文
      } else {
        if (!envRaw) writeFileSync(envFile, "# Pi workflows 个人凭据（复制为 .env 填写，绝不入库）\n");
        else if (!envRaw.endsWith("\n")) appendFileSync(envFile, "\n");
        appendFileSync(envFile, `${envName}=${secret}\n`);
      }
      delete c.secret; // workspace.json 只留 secretEnv 引用——明文从盘上消失
      c.secretEnv = envName;
      dirty = true;
      migrated++;
      console.log(`[migrate] 频道「${c.name}」→ ${envName}${hasVar ? "（.env 已有变量，未覆盖）" : "（已写入 .env）"}`);
    }
    if (dirty) { writeFileSync(f, `${JSON.stringify(ws, null, 2)}\n`); touchedFiles.add(f); }
  }
}

console.log(`\n完成：迁移 ${migrated} 条（其中 ${skippedEnvPresent} 条复用 .env 已有变量），已是 secretEnv 的 ${alreadyEnv} 条跳过。`);
console.log(`改动文件：${touchedFiles.size ? [...touchedFiles].join(", ") : "无"}\n.env：${envFile}`);
if (migrated > 0) console.log("注意：重启内核后生效（.env 在启动时注入 process.env）。");
