// agents-files.test.ts — PLAN-AGENTS-WS 阶段 1：agent 工作区文件管理四端点单测（对齐 skills-delete.test.ts 模式）
// 覆盖：list/read 正常路径；../ 穿越 400；symlink 逃逸 400；二进制拒读；>512KB 拒写；hash 冲突 409；
// 新建返回 hash；单文件进回收目录；dir 越白名单 400；ws 不存在 400；读截断 truncated。
// 隔离：PI_WORKFLOWS_ROOT / TEAM_PI_AGENT_DIR 由 bunfig preload 指到临时目录；回收根 PI_AGENTS_TRASH_DIR env 覆盖。
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, mkdtempSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { agentsWsRoutes, type AgentsWsDeps } from "./agents-ws";
import { contentHash } from "./meta";
import { WF_ROOT } from "../core/paths";

const TRASH = mkdtempSync(join(tmpdir(), "agentsfiles-trash-test-"));
process.env.PI_AGENTS_TRASH_DIR = TRASH;

const WS = "fileops-ws";
const current = "fileops-ws";
const deps: AgentsWsDeps = {
  currentWorkspace: () => current, setCurrentWorkspace: () => {},
  reloadSessions: () => 0, streamingSessions: () => [],
};
const routes = agentsWsRoutes(deps);

const q = (params: Record<string, string>) => new URL(`http://x/f?${new URLSearchParams(params)}`).search;
const listReq = (ws: string, dir: string) => routes["GET /agents/files"]!(new Request(`http://x/f${q({ ws, dir })}`)) as Response;
const readReq = (ws: string, dir: string, path: string) => routes["GET /agents/files/read"]!(new Request(`http://x/f${q({ ws, dir, path })}`)) as Response;
const listJson = async (ws: string, dir: string) => await listReq(ws, dir).json() as any;
const readJson = async (ws: string, dir: string, path: string) => await readReq(ws, dir, path).json() as any;
const put = (body: unknown) =>
  routes["PUT /agents/files"]!(new Request("http://x/f", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })) as Promise<Response>;
const del = (body: unknown) =>
  routes["DELETE /agents/files"]!(new Request("http://x/f", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })) as Promise<Response>;

const scriptsDir = join(WF_ROOT, "agents", WS, "scripts");

beforeAll(() => {
  // 夹具：工作区 + scripts 若干形态（正常文本/白名单扩展含 NUL/白名单外扩展/symlink 逃逸/超读上限大文件）
  mkdirSync(join(scriptsDir), { recursive: true });
  mkdirSync(join(WF_ROOT, "agents", WS, "prompts"), { recursive: true });
  writeFileSync(join(scriptsDir, "a.ts"), "export const x = 1;\n");
  writeFileSync(join(scriptsDir, "bin.json"), Buffer.from([0x7b, 0x00, 0x7d])); // 白名单扩展但含 NUL → 二进制
  writeFileSync(join(scriptsDir, "tool.exe"), Buffer.from("MZ fake")); // 白名单外扩展 → 置灰/拒读
  writeFileSync(join(WF_ROOT, "outside-secret.txt"), "top secret"); // base 外目标（逃逸用）
  symlinkSync(join(WF_ROOT, "outside-secret.txt"), join(scriptsDir, "escape.ts"));
  writeFileSync(join(scriptsDir, "big.ts"), "x".repeat(300 * 1024)); // >256KB → 读截断
});

afterAll(() => { rmSync(TRASH, { recursive: true, force: true }); });

describe("GET /agents/files + 前置校验", () => {
  test("list：平铺一层，binary 按扩展名置灰，隐藏条目不收录", async () => {
    const res = listReq(WS, "scripts");
    expect(res.status).toBe(200);
    const out = await listJson(WS, "scripts");
    expect(out.ws).toBe(WS);
    expect(out.dir).toBe("scripts");
    const names = out.files.map((f: any) => f.name);
    expect(names).toContain("a.ts");
    expect(names).not.toContain(".DS_Store"); // 无隐藏条目
    const a = out.files.find((f: any) => f.name === "a.ts");
    expect(a).toMatchObject({ binary: false });
    expect(typeof a.size).toBe("number");
    expect(typeof a.mtimeMs).toBe("number");
    expect(out.files.find((f: any) => f.name === "bin.json").binary).toBe(true);
    expect(out.files.find((f: any) => f.name === "tool.exe").binary).toBe(true);
  });

  test("dir 越白名单 400（skills/workspace.json 不开文件口子）", () => {
    for (const dir of ["skills", "knowledge", "../scripts", ""]) {
      expect(listReq(WS, dir).status).toBe(400);
    }
  });

  test("ws 不存在 400", () => {
    expect(listReq("no-such-ws", "scripts").status).toBe(400);
    expect(readReq("no-such-ws", "scripts", "a.ts").status).toBe(400);
  });
});

describe("GET /agents/files/read", () => {
  test("正常读：content/hash/truncated:false，hash=内容 sha256", async () => {
    const res = readReq(WS, "scripts", "a.ts");
    expect(res.status).toBe(200);
    const out = await readJson(WS, "scripts", "a.ts");
    expect(out.content).toBe("export const x = 1;\n");
    expect(out.hash).toBe(contentHash(out.content));
    expect(out.truncated).toBe(false);
    expect(out.total).toBe(out.content.length);
  });

  test("../ 穿越 400（词法防线）；归序后仍在 base 内的等价路径按字面放行（404=不存在）", () => {
    expect(readReq(WS, "scripts", "../workspace.json").status).toBe(400);
    expect(readReq(WS, "scripts", "../../outside-secret.txt").status).toBe(400);
    // a.ts/../evil 词法归序 = base/evil（仍在 base 内）→ 非穿越，按不存在 404（safeInsideBase 语义）
    expect(readReq(WS, "scripts", "a.ts/../evil").status).toBe(404);
  });

  test("symlink 逃逸 400（realpath 防线）：链接目标在 base 外，链接名本身合法", async () => {
    const res = readReq(WS, "scripts", "escape.ts");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("越界");
    expect(readFileSync(join(WF_ROOT, "outside-secret.txt"), "utf8")).toBe("top secret"); // 目标未动
  });

  test("二进制拒读：白名单外扩展 400；白名单扩展含 NUL 也 400", async () => {
    expect(readReq(WS, "scripts", "tool.exe").status).toBe(400);
    const res = readReq(WS, "scripts", "bin.json");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("NUL");
  });

  test(">256KB 截断返回 truncated:true（不报错）；404 不存在", async () => {
    const out = await readJson(WS, "scripts", "big.ts");
    expect(out.truncated).toBe(true);
    expect(out.total).toBe(300 * 1024); // total 用文件字节数
    expect(out.content.length).toBeLessThanOrEqual(256 * 1024);
    expect(readReq(WS, "scripts", "ghost.ts").status).toBe(404);
  });
});

describe("PUT /agents/files", () => {
  test("新建：无 hash 且目标不存在 → {ok,created:true,hash}；同路径再无 hash 写 → 400（防静默覆盖）", async () => {
    const res = await put({ ws: WS, dir: "scripts", path: "new.py", content: "print('hi')\n" });
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out.created).toBe(true);
    expect(out.hash).toBe(contentHash("print('hi')\n"));
    expect(readFileSync(join(scriptsDir, "new.py"), "utf8")).toBe("print('hi')\n");
    const res2 = await put({ ws: WS, dir: "scripts", path: "new.py", content: "overwrite" });
    expect(res2.status).toBe(400);
    expect(existsSync(join(scriptsDir, "new.py.tmp"))).toBe(false); // tmp+rename 无残留
  });

  test("编辑：hash 正确 → 覆盖成功 hash 更新；hash 过期 → 409 带 currentHash/current/diff，磁盘未变", async () => {
    const open = await readReq(WS, "scripts", "a.ts").json() as any;
    const res = await put({ ws: WS, dir: "scripts", path: "a.ts", content: "export const x = 2;\n", hash: open.hash });
    expect(res.status).toBe(200);
    expect((await res.json()).created).toBe(false);
    expect(readFileSync(join(scriptsDir, "a.ts"), "utf8")).toBe("export const x = 2;\n");

    // 模拟他人又改了一版：客户端仍握旧 hash → 409
    const res2 = await put({ ws: WS, dir: "scripts", path: "a.ts", content: "export const x = 3;\n", hash: open.hash });
    expect(res2.status).toBe(409);
    const out = await res2.json();
    expect(out.currentHash).toBe(contentHash("export const x = 2;\n"));
    expect(out.current).toBe("export const x = 2;\n");
    expect(out.diff).toEqual({ added: 1, removed: 1 });
    expect(readFileSync(join(scriptsDir, "a.ts"), "utf8")).toBe("export const x = 2;\n"); // 未被覆盖
  });

  test(">512KB 拒写 400；白名单外扩展 400；非文本 content 400", async () => {
    expect((await put({ ws: WS, dir: "scripts", path: "huge.ts", content: "x".repeat(600 * 1024) })).status).toBe(400);
    expect(existsSync(join(scriptsDir, "huge.ts"))).toBe(false);
    expect((await put({ ws: WS, dir: "scripts", path: "evil.exe", content: "MZ" })).status).toBe(400);
    expect((await put({ ws: WS, dir: "scripts", path: "../evil.md", content: "穿越" })).status).toBe(400);
    expect((await put({ ws: WS, dir: "scripts", path: "num.ts", content: 42 })).status).toBe(400);
  });
});

describe("DELETE /agents/files", () => {
  test("缺 confirm 400；404 不存在；../ 穿越 400", async () => {
    expect((await del({ ws: WS, dir: "scripts", path: "new.py" })).status).toBe(400);
    expect((await del({ ws: WS, dir: "scripts", path: "ghost.ts", confirm: true })).status).toBe(404);
    expect((await del({ ws: WS, dir: "scripts", path: "../workspace.json", confirm: true })).status).toBe(400);
  });

  test("单文件移入回收目录：源消失、回收含原内容、重名加序号不覆盖", async () => {
    const res = await del({ ws: WS, dir: "scripts", path: "new.py", confirm: true });
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out.ok).toBe(true);
    expect(out.trash.startsWith(TRASH)).toBe(true);
    expect(existsSync(join(scriptsDir, "new.py"))).toBe(false);
    expect(readFileSync(join(out.trash), "utf8")).toBe("print('hi')\n");

    // 同名文件再删一次：回收目录加序号，两条都在
    writeFileSync(join(scriptsDir, "new.py"), "v2\n");
    const out2 = await (await del({ ws: WS, dir: "scripts", path: "new.py", confirm: true })).json();
    expect(out2.trash).not.toBe(out.trash);
    expect(existsSync(out.trash)).toBe(true);
  });
});
