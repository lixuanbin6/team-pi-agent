// knowledge.test.ts — F3 知识库增强后端单测（只测本任务新增面）：
// ① contentHash 内容指纹 / diffSummary 冲突差异概要 ② scanDocsMd docs/ 扫描解析（标题/摘要/排除 archive/隐藏/frontmatter）
// ③ knowledgeIndexFile 路径安全（穿越工作区名拒绝） ④ PUT /knowledge/index 冲突检测 + 原子写（tmp+rename，无残留）
// ⑤ GET /knowledge/index 附指纹 + GET /knowledge/docs-scan 已收录标注
// 隔离：PI_WORKFLOWS_ROOT 由 bunfig preload 指向临时目录，夹具全部写在那里面，测完清理。
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { contentHash, diffSummary, knowledgeIndexFile, scanDocsMd, metaRoutes } from "./meta";
import { adminRoutes } from "./admin";
import { WF_ROOT } from "../core/paths";

const root = mkdtempSync(join(tmpdir(), "kb-enh-test-"));
const ws = "kbroute"; // 路由级夹具工作区（写 WF_ROOT/projects/kbroute，与生产隔离）
const wsDir = join(WF_ROOT, "projects", ws);
const idxFile = () => knowledgeIndexFile(ws)!;

const put = (body: unknown, deps: any = { currentWorkspace: () => ws }) =>
  (adminRoutes(deps)["PUT /knowledge/index"] as any)(new Request("http://x/knowledge/index", { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json" } })) as Promise<Response>;

beforeAll(() => {
  mkdirSync(join(wsDir, "knowledge"), { recursive: true });
  mkdirSync(join(WF_ROOT, "projects"), { recursive: true }); // realpathSync 需要 base 存在
});

afterAll(() => {
  rmSync(join(wsDir), { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe("contentHash / diffSummary（F3 指纹与差异概要）", () => {
  test("同内容同指纹，不同内容不同指纹", () => {
    expect(contentHash("a\nb")).toBe(contentHash("a\nb"));
    expect(contentHash("a\nb")).not.toBe(contentHash("a\nb\n"));
    expect(contentHash("")).not.toBe(contentHash("x"));
  });

  test("diffSummary：+新增/-删除 行数（多重集口径，乱序不算变更）", () => {
    expect(diffSummary("a\nb\nc", "a\nb\nc\nd\ne")).toEqual({ added: 2, removed: 0 });
    expect(diffSummary("a\nb\nc", "a\nx")).toEqual({ added: 1, removed: 2 });
    expect(diffSummary("", "l1\nl2")).toEqual({ added: 2, removed: 1 }); // 空串算一个空行（尾行换行语义）
    expect(diffSummary("同\n样", "样\n同")).toEqual({ added: 0, removed: 0 });
  });
});

describe("scanDocsMd（docs/ 扫描解析）", () => {
  const repo = join(root, "repo");
  beforeAll(() => {
    mkdirSync(join(repo, "docs", "sub"), { recursive: true });
    mkdirSync(join(repo, "docs", "archive"), { recursive: true });
    mkdirSync(join(repo, "docs", ".hidden-dir"), { recursive: true });
    writeFileSync(join(repo, "docs", "a.md"), "# 标题A\n\n这是第一段说明，用作一句话摘要。\n\n## 子节\n\n正文不取。\n");
    writeFileSync(join(repo, "docs", "sub", "b.md"), "---\ntitle: 应被忽略\n---\n\n# 文档B标题\n\nB 的摘要段落。\n```bash\ncode fence 不取 # 伪标题\n```\n");
    writeFileSync(join(repo, "docs", "c-list.md"), "# 列表文档\n\n- 列表项作为首段，剥掉标记取作摘要\n");
    writeFileSync(join(repo, "docs", "archive", "old.md"), "# 归档不应出现\n\n归档摘要。\n");
    writeFileSync(join(repo, "docs", ".hidden-dir", "h.md"), "# 隐藏不应出现\n\n隐藏摘要。\n");
    writeFileSync(join(repo, "docs", "not-md.txt"), "忽略非 markdown\n");
  });

  test("标题取首个标题行；frontmatter/围栏/非 md 不干扰", () => {
    const docs = scanDocsMd(repo);
    const a = docs.find((d) => d.path === "docs/a.md");
    expect(a?.title).toBe("标题A");
    expect(a?.summary).toBe("这是第一段说明，用作一句话摘要。");
    const b = docs.find((d) => d.path === "docs/sub/b.md");
    expect(b?.title).toBe("文档B标题"); // frontmatter 的 title 字段不算，取正文首个标题
    expect(b?.summary).toBe("B 的摘要段落。");
    const c = docs.find((d) => d.path === "docs/c-list.md");
    expect(c?.summary).toBe("列表项作为首段，剥掉标记取作摘要");
  });

  test("排除 docs/archive/ 与隐藏文件/目录；无标题回退文件名", () => {
    const docs = scanDocsMd(repo);
    expect(docs.some((d) => d.path.includes("archive"))).toBe(false);
    expect(docs.some((d) => d.path.includes(".hidden-dir"))).toBe(false);
    expect(docs.every((d) => d.path.endsWith(".md"))).toBe(true);
    expect(docs.every((d) => d.path.startsWith("docs/"))).toBe(true);
    const noTitle = join(repo, "docs", "plain.md");
    writeFileSync(noTitle, "只有正文没有标题。\n");
    expect(scanDocsMd(repo).find((d) => d.path === "docs/plain.md")?.title).toBe("plain"); // 无标题回退文件名
    rmSync(noTitle);
  });

  test("repo 无 docs/ 目录 → 空数组（不报错）", () => {
    expect(scanDocsMd(join(root, "empty-repo"))).toEqual([]);
  });
});

describe("knowledgeIndexFile（路径安全）", () => {
  test("正常工作区 → projects/<ws>/knowledge/_index.md", () => {
    const ok = knowledgeIndexFile("ws-ok");
    expect(ok).toBeTruthy();
    expect(ok!.endsWith(join("ws-ok", "knowledge", "_index.md"))).toBe(true);
  });

  test("穿越工作区名（../ 与深 ../）→ 拒绝（写接口同样走 safeInsideBase 防线）", () => {
    expect(knowledgeIndexFile("../evil")).toBeNull();
    expect(knowledgeIndexFile("a/../../evil")).toBeNull();
    expect(knowledgeIndexFile("../../etc")).toBeNull();
  });
});

describe("PUT /knowledge/index（冲突检测 + 原子写）", () => {
  test("首次保存（文件不存在，hash=空串指纹）→ 200 落盘，无 .tmp 残留，自动建目录", async () => {
    rmSync(join(wsDir, "knowledge"), { recursive: true, force: true });
    const res = await put({ content: "# 索引\n", hash: contentHash("") });
    expect(res.status).toBe(200);
    expect(readFileSync(idxFile(), "utf8")).toBe("# 索引\n");
    expect(existsSync(idxFile() + ".tmp")).toBe(false);
    const body = await res.json();
    expect(body.hash).toBe(contentHash("# 索引\n"));
  });

  test("冲突检测：打开后磁盘被他人修改 → 409 带差异概要，绝不静默覆盖", async () => {
    const openHash = contentHash(readFileSync(idxFile(), "utf8")); // 编辑器打开时记下的版本
    writeFileSync(idxFile(), "# 索引\n- 他人条目 → docs/x/（别人加的）\n"); // 另一端改盘
    const res = await put({ content: "# 索引\n- 我的条目 → docs/y/（我的）\n", hash: openHash });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("重新加载");
    expect(body.current).toContain("他人条目"); // 磁盘现文带回（可展示差异）
    expect(body.currentHash).toBe(contentHash("# 索引\n- 他人条目 → docs/x/（别人加的）\n"));
    expect(body.diff).toEqual({ added: 1, removed: 1 }); // 改一行 = +1/-1（多重集口径）
    expect(readFileSync(idxFile(), "utf8")).toContain("他人条目"); // 磁盘未被覆盖
    expect(existsSync(idxFile() + ".tmp")).toBe(false); // 冲突路径不落任何文件
  });

  test("带最新 hash 保存成功（写后指纹同步更新）", async () => {
    const cur = readFileSync(idxFile(), "utf8");
    const res = await put({ content: "# 索引\n- 合并后的条目\n", hash: contentHash(cur) });
    expect(res.status).toBe(200);
    expect(readFileSync(idxFile(), "utf8")).toBe("# 索引\n- 合并后的条目\n");
    expect(existsSync(idxFile() + ".tmp")).toBe(false);
  });

  test("参数缺失 → 400；越界工作区名 → 400 路径越界", async () => {
    expect((await put({ content: "缺 hash" })).status).toBe(400);
    const res = await put({ content: "x", hash: contentHash("") }, { currentWorkspace: () => "../evil" } as any);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toContain("越界");
  });
});

describe("GET /knowledge/index 与 GET /knowledge/docs-scan（路由级）", () => {
  const meta = metaRoutes({ currentWorkspace: () => ws, workspaceFile: () => join(wsDir, "workspace.json"), memCfgCurrent: () => null, getYunxiaoDraftSrc: () => "" });

  test("GET /knowledge/index 返回原文 + 内容指纹", async () => {
    const res = (meta["GET /knowledge/index"] as any)();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.raw).toContain("合并后的条目");
    expect(body.hash).toBe(contentHash(body.raw));
    expect(body.scope).toBe(ws);
  });

  test("GET /knowledge/docs-scan 扫 repo docs/ 并按 _index.md 标注已收录", async () => {
    const repo = join(root, "repo-scan");
    mkdirSync(join(repo, "docs"), { recursive: true });
    writeFileSync(join(repo, "docs", "guide.md"), "# 指南\n\n这是指南的摘要。\n");
    writeFileSync(join(repo, "docs", "taken.md"), "# 已收录\n\n已在索引里。\n");
    writeFileSync(join(wsDir, "workspace.json"), JSON.stringify({ path: repo })); // knowledgeRepoBase 配置 path 优先
    writeFileSync(idxFile(), "### 有文档的功能\n- 旧条目 → docs/taken.md（已在）\n");
    const res = (meta["GET /knowledge/docs-scan"] as any)();
    expect(res.status).toBe(200);
    const body = await res.json();
    const guide = body.docs.find((d: any) => d.path === "docs/guide.md");
    const taken = body.docs.find((d: any) => d.path === "docs/taken.md");
    expect(guide).toMatchObject({ title: "指南", summary: "这是指南的摘要。", exists: false });
    expect(taken.exists).toBe(true); // 路径已在 _index.md → 前端默认不勾选并标注「已收录」
  });

  test("越界工作区名 → GET /knowledge/index 400（读接口同样过防线）", async () => {
    const bad = metaRoutes({ currentWorkspace: () => "../../etc", workspaceFile: () => "", memCfgCurrent: () => null, getYunxiaoDraftSrc: () => "" });
    expect((bad["GET /knowledge/index"] as any)().status).toBe(400);
  });
});
