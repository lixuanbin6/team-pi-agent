// contract.test.ts — 契约流转纯函数（PLAN-FE-BE-WORKFLOW P2）：解析 / consumers 过滤 / 注入渲染 / 路径比对
// 纯函数零 IO；WF_ROOT 态注入（contractInjectForTicket/findContractSection）用 preload 隔离目录造 fixture，自清理。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  extractContractSection, parseContractEndpoints, consumerAliases, endpointForProject,
  filterContract, renderContractForInjection, extractApiPaths, normalizeCalledPath,
  pathMatches, contractConsistencyReport, contractInjectForTicket,
} from "./contract";
import { loadState, saveState } from "./core/tickets";
import { WF_ROOT, ARTIFACT_DIR } from "./core/paths";

const SECTION = `
### GET /api/v1/touch/page
- consumers: touch
- 说明: 管理端分页

### POST /api/v1/mini/submit
- consumers: mini-program
- 说明: 小程序提交

### GET /api/v1/shared/detail
- consumers: touch, mini-program

### GET /api/v1/legacy/no-annotation
`;

describe("extractContractSection / parseContractEndpoints", () => {
  test("提取「## API 契约」节：到下一个二级标题截断，无节返回 null", () => {
    const md = `# 标题\n## 一、接口\n正文\n## API 契约\n${SECTION}\n## 二、其他\n不该包含`;
    const s = extractContractSection(md)!;
    expect(s).toContain("/api/v1/touch/page");
    expect(s).not.toContain("不该包含");
    expect(extractContractSection("## 一、接口\n无契约节")).toBeNull();
    // API契约 无空格写法也认
    expect(extractContractSection("## API契约\n### GET /x")).toContain("/x");
  });
  test("解析端点：heading 式 + consumers 行 + 说明行；无 consumers = 全端可见（*）", () => {
    const eps = parseContractEndpoints(SECTION);
    expect(eps).toHaveLength(4);
    expect(eps[0]).toMatchObject({ method: "GET", path: "/api/v1/touch/page", consumers: ["touch"], desc: "管理端分页" });
    expect(eps[1]).toMatchObject({ method: "POST", path: "/api/v1/mini/submit", consumers: ["mini-program"] });
    expect(eps[2].consumers).toEqual(["touch", "mini-program"]);
    expect(eps[3].consumers).toEqual(["*"]); // 漏标注 = 全端可见，不饿死前端
  });
  test("加粗式端点行（现有 03 分册形态）也认；中文逗号分隔；反引号路径", () => {
    const eps = parseContractEndpoints("**接口：** `GET /admin/{merchantId}/renewal_popup`\n- consumers：touch，mini-program");
    expect(eps).toEqual([{ method: "GET", path: "/admin/{merchantId}/renewal_popup", consumers: ["touch", "mini-program"] }]);
  });
});

describe("consumers 过滤（定向契约）", () => {
  const eps = parseContractEndpoints(SECTION);
  test("别名展开：hlk-touch → touch；未标注端点对所有项目可见", () => {
    expect(consumerAliases("hlk-touch")).toEqual(["hlk-touch", "touch"]);
    expect(consumerAliases("mini-program")).toEqual(["mini-program"]);
  });
  test("hlk-touch 只看到 touch + 未标注端点；mini-program 只看到 mini + shared + 未标注", () => {
    const touch = filterContract(eps, "hlk-touch").map((e) => e.path);
    expect(touch).toEqual(["/api/v1/touch/page", "/api/v1/shared/detail", "/api/v1/legacy/no-annotation"]);
    const mini = filterContract(eps, "mini-program").map((e) => e.path);
    expect(mini).toEqual(["/api/v1/mini/submit", "/api/v1/shared/detail", "/api/v1/legacy/no-annotation"]);
    expect(endpointForProject(eps[0], "mini-program")).toBe(false);
  });
  test("注入渲染保持契约形状（方法/路径/consumers），不含他端端点", () => {
    const rendered = renderContractForInjection(filterContract(eps, "hlk-touch"));
    expect(rendered).toContain("### GET /api/v1/touch/page");
    expect(rendered).toContain("- consumers: touch");
    expect(rendered).not.toContain("/api/v1/mini/submit");
  });
});

describe("路径提取与契约比对（P3 一致性机器闸的比对核心）", () => {
  test("extractApiPaths：字面量/全URL/模板串都提取；静态资源与噪声过滤", () => {
    const code = `
      axios.get("/api/v1/touch/page?page=1");
      await request("https://api.hlk.com/api/v1/shared/detail");
      uni.request({ url: \`\${BASE}/api/v1/mini/submit\` });
      const img = "/static/logo.png";
      const route = "#/pages/index/index";
      const asset = "/assets/icon.svg";
      fetch("/docs/readme.md");
      const root = "/";
    `;
    const paths = extractApiPaths([code]);
    expect(paths).toContain("/api/v1/touch/page");
    expect(paths).toContain("/api/v1/shared/detail");
    expect(paths).toContain("/api/v1/mini/submit");
    expect(paths).not.toContain("/static/logo.png");
    expect(paths).not.toContain("/assets/icon.svg");
    expect(paths).not.toContain("/docs/readme.md");
    expect(paths).not.toContain("/");
  });
  test("normalizeCalledPath：全URL摘path、去query、${}/:param 段归一", () => {
    expect(normalizeCalledPath("https://h.com/api/v1/x/y?a=1")).toBe("/api/v1/x/y");
    expect(normalizeCalledPath(`/api/v1/x/\${id}/y`)).toBe("/api/v1/x/{P}/y");
    expect(normalizeCalledPath("/api/v1/x/:id/y")).toBe("/api/v1/x/{P}/y");
    expect(normalizeCalledPath("api/v1/x")).toBe("/api/v1/x");
  });
  test("pathMatches：契约模板 {param} 匹配字面量与动态段；不同段数不匹配", () => {
    expect(pathMatches("/api/v1/x/123/y", "/api/v1/x/{id}/y")).toBe(true);
    expect(pathMatches("/api/v1/x/abc/y/", "/api/v1/x/{merchantId}/y")).toBe(true);
    expect(pathMatches("/api/v1/x/123/456", "/api/v1/x/{id}/y")).toBe(false);
    expect(pathMatches("/api/v1/touch/page", "GET /api/v1/touch/page".replace("GET ", ""))).toBe(true);
  });
  test("contractConsistencyReport：超出契约（consumers 含本端）的路径列 extras", () => {
    const eps = parseContractEndpoints(SECTION);
    const called = ["/api/v1/touch/page", "/api/v1/not-in-contract/do", "/api/v1/mini/submit"];
    const { extras, allowed } = contractConsistencyReport(called, eps, "hlk-touch");
    expect(allowed).toBe(3); // touch + shared + 未标注
    expect(extras).toEqual(["/api/v1/not-in-contract/do", "/api/v1/mini/submit"]); // mini 端点不属于 touch
  });
});

// ---------- WF_ROOT 态注入：隔离目录造后端契约锚 + 前端消费票，测定向过滤与未就绪提示 ----------
describe("contractInjectForTicket：经 related[] 拉锚并按本端过滤（隔离 WF_ROOT）", () => {
  const beRepo = join(WF_ROOT, "tmp-contract-be", "repo");
  const BE = "CT-BE-1", FE_TOUCH = "CT-FE-TOUCH", FE_ORPHAN = "CT-FE-ORPHAN";
  const contractMd = (v: string) => `# 设计\n## API 契约\n\n### GET /api/v1/touch/page\n- consumers: touch\n\n### POST /api/v1/mini/submit\n- consumers: mini-program\n${v}`;

  beforeAll(() => {
    mkdirSync(join(beRepo, "docs", "v99", "演示功能"), { recursive: true });
    writeFileSync(join(beRepo, "docs", "v99", "演示功能", "03-API设计.md"), contractMd(""));
    // 建票（用 core 层 API 而非 HTTP——这里只测契约模块本身）
    const s = loadState();
    s.tickets[BE] = { id: BE, stage: "developing", project: "hlk-be-parent", worktree: beRepo, updatedAt: "" };
    s.tickets[FE_TOUCH] = { id: FE_TOUCH, stage: "developing", project: "hlk-touch", related: [BE], updatedAt: "" };
    s.tickets[FE_ORPHAN] = { id: FE_ORPHAN, stage: "developing", project: "hlk-touch", updatedAt: "" };
    saveState(s);
  });
  afterAll(() => {
    const s = loadState();
    for (const id of [BE, FE_TOUCH, FE_ORPHAN]) delete s.tickets[id];
    saveState(s);
    rmSync(join(WF_ROOT, "tmp-contract-be"), { recursive: true, force: true });
  });

  test("touch 票：注入过滤后契约（只含 touch 端点，含锚来源说明）", async () => {
    const inj = await contractInjectForTicket(FE_TOUCH);
    expect(inj.ready).toBe(true);
    expect(inj.text).toContain(`契约来源：后端票 ${BE}`);
    expect(inj.text).toContain("### GET /api/v1/touch/page");
    expect(inj.text).not.toContain("/api/v1/mini/submit");
  });
  test("无 related 后端票：契约未就绪提示（先做页面骨架）", async () => {
    const inj = await contractInjectForTicket(FE_ORPHAN);
    expect(inj.ready).toBe(false);
    expect(inj.text).toContain("契约未就绪");
    expect(inj.text).toContain("页面骨架");
  });
  test("锚有 worktree 但无契约节 → 也算未就绪；picked.md 产物兜底含契约节时能拉到", async () => {
    // 1) 摘掉契约文件 → 未就绪
    const doc = join(beRepo, "docs", "v99", "演示功能", "03-API设计.md");
    const backup = readFileSync(doc, "utf8");
    rmSync(doc);
    const none = await contractInjectForTicket(FE_TOUCH);
    expect(none.ready).toBe(false);
    // 2) 锚的产物 picked.md 带「## API 契约」节 → 兜底拉到
    mkdirSync(join(ARTIFACT_DIR, BE), { recursive: true });
    writeFileSync(join(ARTIFACT_DIR, BE, "picked.md"), contractMd("- picked 兜底"));
    const viaArt = await contractInjectForTicket(FE_TOUCH);
    expect(viaArt.ready).toBe(true);
    expect(viaArt.text).toContain("/api/v1/touch/page");
    // 清理
    rmSync(join(ARTIFACT_DIR, BE), { recursive: true, force: true });
    writeFileSync(doc, backup);
    expect(existsSync(doc)).toBe(true);
  });
});
