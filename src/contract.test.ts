// contract.test.ts — 契约流转纯函数（PLAN-FE-BE-WORKFLOW P2）：解析 / consumers 过滤 / 注入渲染 / 路径比对
// 纯函数零 IO；WF_ROOT 态注入（contractInjectForTicket/findContractSection）用 preload 隔离目录造 fixture，自清理。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  extractContractSection, parseContractEndpoints, consumerAliases, endpointForProject,
  filterContract, renderContractForInjection, extractApiPaths, extractApiPathsWithSource, normalizeCalledPath,
  pathMatches, contractConsistencyReport, nearestContractEndpoint, contractGateDecision, contractInjectForTicket,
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
  test("别名：默认只认同名（引擎零专名）；额外别名由规范包数据声明（capabilities.json projectAliases）", () => {
    expect(consumerAliases("hlk-touch")).toEqual(["hlk-touch"]);
    expect(consumerAliases("hlk-touch", ["touch"])).toEqual(["hlk-touch", "touch"]);
    expect(consumerAliases("mini-program")).toEqual(["mini-program"]);
    expect(consumerAliases("", ["x"])).toEqual([]);
  });
  test("数据声明别名后 hlk-touch 可见 touch 端点 + 未标注端点；mini-program 只看 mini + shared + 未标注", () => {
    const touch = filterContract(eps, "hlk-touch", ["touch"]).map((e) => e.path);
    expect(touch).toEqual(["/api/v1/touch/page", "/api/v1/shared/detail", "/api/v1/legacy/no-annotation"]);
    const mini = filterContract(eps, "mini-program").map((e) => e.path);
    expect(mini).toEqual(["/api/v1/mini/submit", "/api/v1/shared/detail", "/api/v1/legacy/no-annotation"]);
    expect(endpointForProject(eps[0], "mini-program")).toBe(false);
  });
  test("注入渲染保持契约形状（方法/路径/consumers），不含他端端点", () => {
    const rendered = renderContractForInjection(filterContract(eps, "hlk-touch", ["touch"]));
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
    const { extras, allowed } = contractConsistencyReport(called, eps, "hlk-touch", ["touch"]);
    expect(allowed).toBe(3); // touch + shared + 未标注
    expect(extras).toEqual(["/api/v1/not-in-contract/do", "/api/v1/mini/submit"]); // mini 端点不属于 touch
  });
  test("extractApiPathsWithSource：带出处（file:line），同路径多处出现只留首次；extractApiPaths 去重语义不变", () => {
    const docs = [{ file: "src/x.vue", content: 'a\nb\nc\nawait api.get("/api/v1/touch/page");\nawait api.get("/api/v1/touch/page");\nawait api.post("/api/v1/not-in-contract/do");' }];
    expect(extractApiPathsWithSource(docs)).toEqual([
      { path: "/api/v1/touch/page", file: "src/x.vue", line: 4 },
      { path: "/api/v1/not-in-contract/do", file: "src/x.vue", line: 6 },
    ]);
    expect(extractApiPaths(['await api.get("/api/v1/touch/page");'])).toEqual(["/api/v1/touch/page"]);
  });
  test("证据口径（审查意见 1）：测试/spec/mock 文件、注释、纯常量/字符串声明里的路径不算实际调用", () => {
    const rogue = 'await api.post("/api/v1/rogue/x");';
    // 测试/spec/mock 文件整体不作证据
    for (const f of ["src/api.test.ts", "src/api.spec.tsx", "src/api.mock.ts", "src/mocks/api.ts", "src/__mocks__/api.ts"]) {
      expect(extractApiPathsWithSource([{ file: f, content: rogue }])).toEqual([]);
    }
    // 注释里的路径不算（行尾/整行/块注释）；字符串里的 // 不误伤；行号按原文算
    const mixed = [
      'const page = await api.get("/api/v1/touch/page"); // api.post("/api/v1/rogue/eol")',
      '// api.post("/api/v1/rogue/line")',
      '/* api.post("/api/v1/rogue/block") */',
      'await request("https://h.com/api/v1/shared/detail");',
    ].join("\n");
    expect(extractApiPathsWithSource([{ file: "src/api.ts", content: mixed }])).toEqual([
      { path: "/api/v1/touch/page", file: "src/api.ts", line: 1 },
      { path: "/api/v1/shared/detail", file: "src/api.ts", line: 4 },
    ]);
    // 纯常量/字符串声明不是发起调用
    expect(extractApiPathsWithSource([{ file: "src/api.ts", content: 'const ROGUE = "/api/v1/rogue/const";\nconst LIST = ["/api/v1/rogue/list"];\nconst u = `xx/api/v1/rogue/tpl`;\n' }])).toEqual([]);
  });
  test("nearestContractEndpoint：本端可见端点里取 / 分段公共前缀最长者；仅共享首段不认；近亲路径靠差异段字符前缀决胜", () => {
    const eps = parseContractEndpoints(SECTION);
    // /api/v1/not-in-contract/do 与 touch 端点共享 /api/v1 三段（评分平手时首个胜出）
    expect(nearestContractEndpoint("/api/v1/not-in-contract/do", eps, "hlk-touch", ["touch"])?.path).toBe("/api/v1/touch/page");
    // 与 page 共享 4 段（/api/v1/touch），比共享 3 段的 shared/legacy 更近
    expect(nearestContractEndpoint("/api/v1/touch/save-all", eps, "hlk-touch", ["touch"])?.path).toBe("/api/v1/touch/page");
    // 近亲路径决胜：page 与 save 都共享 4 段时，save 与 save-all 的差异段字符前缀更长 → save 胜出
    const two = parseContractEndpoints("### GET /api/v1/touch/page\n- consumers: touch\n\n### POST /api/v1/touch/save\n- consumers: touch\n");
    expect(nearestContractEndpoint("/api/v1/touch/save-all", two, "hlk-touch", ["touch"])?.path).toBe("/api/v1/touch/save");
    expect(nearestContractEndpoint("/other/thing", eps, "hlk-touch", ["touch"])).toBeUndefined();
  });
});

// ---------- P3 硬机器闸判定（纯函数）：机器能确定判定才改写 VERDICT，其余保持软附录 ----------
describe("contractGateDecision：硬闸判定（P3 遗留升级）", () => {
  const eps = parseContractEndpoints("### GET /api/v1/touch/page\n- consumers: touch\n\n### POST /api/v1/touch/save\n- consumers: touch\n");
  const calls = [
    { path: "/api/v1/touch/page", file: "src/a.ts", line: 1 },
    { path: "/api/v1/not-in-contract/do", file: "src/a.ts", line: 2 },
  ];
  test("契约未就绪 → 不 FAIL（软附录提示留给 reviewer）", () => {
    const r = contractGateDecision({ contractReady: false, anchorId: "", calls, eps, project: "hlk-touch", dataAliases: ["touch"] });
    expect(r.fail).toBe(false);
    expect(r.note).toContain("契约未就绪");
  });
  test("契约段产出但 consumers 缺本端 → 不 FAIL，用自定义未就绪文案（与 P2.2 注入就绪语义一致）", () => {
    const r = contractGateDecision({ contractReady: false, unreadyNote: "没有任何端点 consumers 标注本端", anchorId: "B", calls, eps, project: "hlk-touch", dataAliases: ["touch"] });
    expect(r.fail).toBe(false);
    expect(r.note).toBe("没有任何端点 consumers 标注本端");
  });
  test("调用全在契约内 → 不 FAIL；没提取到调用 → 不 FAIL（纯页面骨架形态）", () => {
    const ok = contractGateDecision({ contractReady: true, anchorId: "B", calls: [calls[0]], eps, project: "hlk-touch", dataAliases: ["touch"] });
    expect(ok.fail).toBe(false);
    expect(ok.note).toContain("全部命中");
    const none = contractGateDecision({ contractReady: true, anchorId: "B", calls: [], eps, project: "hlk-touch", dataAliases: ["touch"] });
    expect(none.fail).toBe(false);
    expect(none.note).toContain("未提取到");
  });
  test("契约已就绪 + 契约外端点 → FAIL，note 依据完整（端点/出处/最接近端点）+ 逃生口指引", () => {
    const r = contractGateDecision({ contractReady: true, anchorId: "B", calls, eps, project: "hlk-touch", dataAliases: ["touch"] });
    expect(r.fail).toBe(true);
    expect(r.extras.map((x) => x.path)).toEqual(["/api/v1/not-in-contract/do"]);
    expect(r.note).toContain("契约一致性硬闸");
    expect(r.note).toContain("/api/v1/not-in-contract/do");
    expect(r.note).toContain("src/a.ts:2");
    expect(r.note).toContain("GET /api/v1/touch/page");
    expect(r.note).toContain("[机器闸]");
    expect(r.note).toContain("contractWaiver");
  });
  test("硬闸证据口径：路径只在测试文件/注释/常量声明 → 不 FAIL；真实显式调用 → FAIL", () => {
    const eps2 = parseContractEndpoints("### GET /api/v1/touch/page\n- consumers: touch\n");
    const rogueCall = 'await api.post("/api/v1/not-in-contract/do");';
    const gate = (file: string, content: string) =>
      contractGateDecision({ contractReady: true, anchorId: "B", calls: extractApiPathsWithSource([{ file, content }]), eps: eps2, project: "hlk-touch", dataAliases: ["touch"] });
    expect(gate("src/api.test.ts", rogueCall).fail).toBe(false);                            // 路径只在测试文件
    expect(gate("src/api.ts", "// " + rogueCall).fail).toBe(false);                          // 只在注释
    expect(gate("src/api.ts", 'const X = "/api/v1/not-in-contract/do";').fail).toBe(false); // 只在常量声明
    expect(gate("src/api.ts", rogueCall).fail).toBe(true);                                   // 真实显式调用 → FAIL
  });
  test("逃生口（waiver）生效 → 不 FAIL，附录仍列契约外路径与人工确认语义", () => {
    const r = contractGateDecision({ contractReady: true, anchorId: "B", calls, eps, project: "hlk-touch", dataAliases: ["touch"], waiver: true });
    expect(r.fail).toBe(false);
    expect(r.extras).toHaveLength(1);
    expect(r.note).toContain("有意新增端点、等后端补契约");
    expect(r.note).toContain("/api/v1/not-in-contract/do");
  });
});

// ---------- WF_ROOT 态注入：隔离目录造后端契约锚 + 前端消费票，测定向过滤与未就绪提示 ----------
describe("contractInjectForTicket：经 related[] 拉锚并按本端过滤（隔离 WF_ROOT）", () => {
  const beRepo = join(WF_ROOT, "tmp-contract-be", "repo");
  const BE = "CT-BE-1", FE_TOUCH = "CT-FE-TOUCH", FE_ORPHAN = "CT-FE-ORPHAN";
  const contractMd = (v: string) => `# 设计\n## API 契约\n\n### GET /api/v1/touch/page\n- consumers: touch\n\n### POST /api/v1/mini/submit\n- consumers: mini-program\n${v}`;

  beforeAll(() => {
    writeFileSync(join(WF_ROOT, "capabilities.json"), JSON.stringify({ projectAliases: { "hlk-touch": ["touch"] } }));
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

// ---------- P3：一致性附录 / contractStale 打标 / relatedSummary（隔离 WF_ROOT 态） ----------
import { contractConsistencyNote, contractConsistencyGate, contractChangeHook, relatedSummaryOf } from "./contract";

describe("P3 契约一致性附录 / contractStale 打标 / relatedSummary（隔离 WF_ROOT）", () => {
  const beRepo = join(WF_ROOT, "tmp-p3-be", "repo");
  const feRepo = join(WF_ROOT, "tmp-p3-fe", "repo");
  const BE = "P3-BE-1", FE = "P3-FE-1";
  const contractMd = (consumersLine: string) =>
    `# 设计\n## API 契约\n\n### GET /api/v1/touch/page\n- consumers: ${consumersLine}\n\n### POST /api/v1/touch/save\n- consumers: touch\n`;

  const feWsDir = join(WF_ROOT, "projects", "hlk-touch");
  beforeAll(() => {
    // hlk-touch 需要被 projectTypeOf 识别为前端项目（打标/过滤都按 type 分流）
    writeFileSync(join(WF_ROOT, "capabilities.json"), JSON.stringify({ projectAliases: { "hlk-touch": ["touch"] } }));
    mkdirSync(feWsDir, { recursive: true });
    writeFileSync(join(feWsDir, "workspace.json"), JSON.stringify({ name: "hlk-touch", type: "frontend" }));
    mkdirSync(join(beRepo, "docs", "v1"), { recursive: true });
    writeFileSync(join(beRepo, "docs", "v1", "03-API设计.md"), contractMd("touch"));
    mkdirSync(join(feRepo, "src"), { recursive: true });
    writeFileSync(join(feRepo, "src", "api.ts"), `const r = await api.get("/api/v1/touch/page");\nconst w = await api.post("/api/v1/not-in-contract/do");\n`);
    const s = loadState();
    s.tickets[BE] = { id: BE, stage: "developing", project: "hlk-be-parent", worktree: beRepo, related: [FE], updatedAt: "" };
    s.tickets[FE] = { id: FE, stage: "done", project: "hlk-touch", worktree: feRepo, related: [BE], updatedAt: "" };
    saveState(s);
  });
  afterAll(() => {
    const s = loadState();
    for (const id of [BE, FE]) delete s.tickets[id];
    saveState(s);
    rmSync(join(WF_ROOT, "tmp-p3-be"), { recursive: true, force: true });
    rmSync(join(WF_ROOT, "tmp-p3-fe"), { recursive: true, force: true });
    rmSync(feWsDir, { recursive: true, force: true });
  });

  test("硬闸：契约外调用 → fail=true，附录带逐条依据（端点/出处 file:line/最接近端点）；兼容 contractConsistencyNote 同文", async () => {
    const t = loadState().tickets[FE]!;
    const gate = await contractConsistencyGate(t, [{ path: "src/api.ts", st: "M" }]);
    expect(gate.fail).toBe(true); // 硬闸升级：机器能确定判定（契约已就绪 + 契约外端点），不再留给 reviewer 判
    expect(gate.note).toContain(`契约锚 ${BE}`);
    expect(gate.note).toContain("/api/v1/not-in-contract/do");
    expect(gate.note).toContain("src/api.ts:2");            // 调用出处（文件:行）
    expect(gate.note).toContain("GET /api/v1/touch/page");  // 契约里最接近的端点
    expect(gate.note).toContain("[机器闸]");
    expect(gate.note).toContain("contractWaiver");          // 逃生口指引可发现
    expect(await contractConsistencyNote(t, [{ path: "src/api.ts", st: "M" }])).toBe(gate.note); // v1 兼容面
  });
  test("逃生口：工单 contractWaiver 确认标记 → 不 FAIL，附录仍列出契约外路径供复核", async () => {
    const s = loadState();
    const t = s.tickets[FE]!;
    s.tickets[FE] = { ...t, contractWaiver: true }; saveState(s);
    const waived = await contractConsistencyGate(s.tickets[FE]!, [{ path: "src/api.ts", st: "M" }]);
    expect(waived.fail).toBe(false);
    expect(waived.extras.map((x) => x.path)).toEqual(["/api/v1/not-in-contract/do"]);
    expect(waived.note).toContain("有意新增端点、等后端补契约");
    s.tickets[FE] = t; saveState(s); // 还原
  });
  test("全部命中 → 附录报无超出；契约未就绪形态正确", async () => {
    const t = loadState().tickets[FE]!;
    const okNote = await contractConsistencyNote(t, [{ path: "src/only.ts", st: "M" }]); // 不存在的文件 → 无提取
    expect(okNote).toContain("未提取到 API 调用路径");
    // 无 related 后端票 → 契约未就绪形态
    const s = loadState();
    const orphan = { ...t, related: [] };
    s.tickets[FE] = orphan; saveState(s);
    const none = await contractConsistencyNote(orphan, [{ path: "src/api.ts", st: "M" }]);
    expect(none).toContain("契约未就绪");
    s.tickets[FE] = t; saveState(s); // 还原
  });

  test("contractChangeHook：首次落基线不打标；指纹变更 → related 前端票打 contractStale；格式微调不触发", async () => {
    // 首次：落基线，无打标
    const first = await contractChangeHook(BE);
    expect(first).toEqual({ changed: true, staleMarked: [] });
    const d1 = loadState().tickets[BE]!.contractDigest;
    expect(d1).toBeTruthy();
    // 格式微调（加说明行）→ 指纹不变（只看端点/consumers）
    writeFileSync(join(beRepo, "docs", "v1", "03-API设计.md"), contractMd("touch") + "\n- 说明: 格式微调\n");
    const noop = await contractChangeHook(BE);
    expect(noop).toEqual({ changed: false, staleMarked: [] });
    // 真变更（consumers 变化 + 新端点）→ 前端票打标
    writeFileSync(join(beRepo, "docs", "v1", "03-API设计.md"), contractMd("touch, mini-program"));
    const changed = await contractChangeHook(BE);
    expect(changed?.changed).toBe(true);
    expect(changed?.staleMarked).toEqual([FE]);
    const st = loadState();
    expect(st.tickets[FE]!.contractStale).toBe(true);
    expect(st.tickets[BE]!.contractDigest).not.toBe(d1); // 指纹确实变了
    // 非后端票 / 无契约票 → null
    expect(await contractChangeHook(FE)).toBeNull();
    expect(await contractChangeHook("P3-NOPE")).toBeNull();
  });

  test("relatedSummaryOf：组内状态汇总含 stage/contractStale/verdict", () => {
    const s = loadState();
    s.tickets[FE]!.artifacts = { done: { at: "", ref: "x", verdict: "PASS" } };
    saveState(s);
    const summary = relatedSummaryOf(BE);
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({ id: FE, stage: "done", contractStale: true, verdict: "PASS" });
  });
});
