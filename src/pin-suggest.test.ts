// pin-suggest.test.ts — pin 智能拆票纯函数（PLAN-FE-BE-WORKFLOW P2.3）：建议解析 / 确认前强校验 / prompt 形态
// 原则（对齐拍板）：LLM 只建议 + 人确认（suggestOnly）；权限进代码——normalizePinSuggestion 在建票前做强校验。
import { describe, expect, test } from "bun:test";
import { buildPinSuggestPrompt, parsePinSuggestion, normalizePinSuggestion, starLink, type PinSuggestion } from "./pin-suggest";

const KNOWN = [
  { name: "hlk-be-parent", type: "backend" as const },
  { name: "hlk-touch", type: "frontend" as const },
  { name: "mini-program", type: "frontend" as const },
];

const GOOD: PinSuggestion = {
  type: "fullstack",
  backend: { id: "HLKCRM-5001", project: "hlk-be-parent", alias: "积分接口" },
  frontends: [{ id: "HLKCRM-5002", project: "hlk-touch", alias: "积分页面" }],
  reason: "前后端都涉及",
};

describe("parsePinSuggestion：LLM 回复容错解析（宁可拒绝不猜）", () => {
  test("裸 JSON / markdown 围栏 / 前后带话的 JSON 都能提", () => {
    const raw = JSON.stringify(GOOD);
    expect(parsePinSuggestion(raw)).toMatchObject({ type: "fullstack" });
    expect(parsePinSuggestion("```json\n" + raw + "\n```")).toMatchObject({ type: "fullstack" });
    expect(parsePinSuggestion("拆票建议如下：\n" + raw + "\n以上请确认。")).toMatchObject({ type: "fullstack" });
  });
  test("非法形态整体拒绝返回 null", () => {
    expect(parsePinSuggestion("")).toBeNull();
    expect(parsePinSuggestion("没有 JSON")).toBeNull();
    expect(parsePinSuggestion('{"type":"split"}')).toBeNull(); // type 不在枚举
    expect(parsePinSuggestion('{"type":"backend","backend":{"alias":"无 project"},"frontends":[]}')).toBeNull(); // backend 缺 project
    expect(parsePinSuggestion('{"type":"fullstack","backend":42,"frontends":[]}')).toBeNull(); // backend 形态不符
    expect(parsePinSuggestion('{"type":"fullstack","backend":{"id":"a","project":"p"},"frontends":"x"}')).toBeNull(); // frontends 非数组
  });
  test("id 缺省/null 在 parse 层合法（LLM 按占位规则返回）；强制 id 校验在确认层 normalizePinSuggestion", () => {
    const placeholder = parsePinSuggestion('{"type":"backend","backend":{"id":null,"project":"hlk-be-parent","alias":"占位"},"frontends":[]}')!;
    expect(placeholder.backend!.id).toBe("");
    expect(placeholder.backend!.project).toBe("hlk-be-parent");
  });
  test("纯前端建议（backend:null）合法", () => {
    const pure = { type: "frontend", backend: null, frontends: [{ id: "HLKCRM-1", project: "hlk-touch" }] };
    const s = parsePinSuggestion(JSON.stringify(pure))!;
    expect(s.backend).toBeNull();
    expect(s.frontends).toHaveLength(1);
  });
});

describe("normalizePinSuggestion：确认建票前的强校验（权限进代码）", () => {
  test("合法建议通过并归一化", () => {
    const r = normalizePinSuggestion(GOOD, { knownProjects: KNOWN });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.suggestion.backend!.id).toBe("HLKCRM-5001");
      expect(r.suggestion.frontends[0].project).toBe("hlk-touch");
    }
  });
  test("缺 id（云效子项号未回填）拒绝并指明哪张票", () => {
    const noId = { ...GOOD, frontends: [{ id: "", project: "hlk-touch" }] };
    const r = normalizePinSuggestion(noId, { knownProjects: KNOWN });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("前端[0]票缺 id");
  });
  test("project 不在清单/类型错位拒绝", () => {
    const bad = { ...GOOD, frontends: [{ id: "X", project: "no-such-repo" }] };
    expect(normalizePinSuggestion(bad, { knownProjects: KNOWN }).ok).toBe(false);
    const anchorIsFe = { ...GOOD, backend: { id: "B", project: "hlk-touch" } };
    const r2 = normalizePinSuggestion(anchorIsFe, { knownProjects: KNOWN });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toContain("契约锚必须是后端项目");
    const consumerIsBe = { ...GOOD, frontends: [{ id: "F", project: "hlk-be-parent" }] };
    const r3 = normalizePinSuggestion(consumerIsBe, { knownProjects: KNOWN });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error).toContain("消费端必须是前端项目");
  });
  test("空建议/非对象拒绝", () => {
    expect(normalizePinSuggestion(null, { knownProjects: KNOWN }).ok).toBe(false);
    expect(normalizePinSuggestion({ type: "frontend", frontends: [] }, { knownProjects: KNOWN }).ok).toBe(false);
  });
});

describe("starLink：星型互联——前端全指向后端锚，锚回链全部前端，前端互不互联", () => {
  test("双向锚链 + 去重", () => {
    const state: any = {
      tickets: {
        BE: { related: [], updatedAt: "" },
        F1: { related: [], updatedAt: "" },
        F2: { related: ["BE"], updatedAt: "" }, // 重复关联去重
      },
    };
    starLink(state, "BE", ["F1", "F2"]);
    expect(state.tickets.BE.related).toEqual(["F1", "F2"]);
    expect(state.tickets.F1.related).toEqual(["BE"]);
    expect(state.tickets.F2.related).toEqual(["BE"]);
    expect(state.tickets.F1.updatedAt).toBeTruthy();
  });
});

describe("consumers 消费端结构化字段（批次 3 任务 3.2）：可选，同契约 consumers 命名", () => {
  test("parse：consumers 数组/逗号分隔串都收；非法形态丢弃不整体拒绝", () => {
    const s1 = parsePinSuggestion(JSON.stringify({ ...GOOD, backend: { ...GOOD.backend, consumers: ["hlk-touch", "Mini-Program"] } }))!;
    expect(s1.backend!.consumers).toEqual(["hlk-touch", "mini-program"]); // 归一：小写去重
    const s2 = parsePinSuggestion(JSON.stringify({ ...GOOD, backend: { ...GOOD.backend, consumers: "touch，mini-program" } }))!;
    expect(s2.backend!.consumers).toEqual(["touch", "mini-program"]); // 逗号/中文逗号分隔串同源契约 consumers 行
    const s3 = parsePinSuggestion(JSON.stringify({ ...GOOD, backend: { ...GOOD.backend, consumers: 42 } }))!;
    expect(s3.backend!.consumers).toBeUndefined(); // 形态不符 → 字段丢弃（可选字段不猜不拒）
    const s4 = parsePinSuggestion(JSON.stringify(GOOD))!;
    expect(s4.backend!.consumers).toBeUndefined(); // 旧建议无字段 → undefined，行为不变
  });
  test("normalize：锚 consumers 显式给定则归一保留；缺省自动推导为全部前端票所属端", () => {
    const r1 = normalizePinSuggestion({ ...GOOD, backend: { ...GOOD.backend, consumers: ["HLK-Touch", "hlk-touch"] } }, { knownProjects: KNOWN });
    expect(r1.ok && r1.suggestion.backend!.consumers).toEqual(["hlk-touch"]); // 去重
    const r2 = normalizePinSuggestion(GOOD, { knownProjects: KNOWN });
    expect(r2.ok && r2.suggestion.backend!.consumers).toEqual(["hlk-touch"]); // 推导 = frontends projects
    const r3 = normalizePinSuggestion({ type: "backend", backend: { id: "B1", project: "hlk-be-parent" }, frontends: [] }, { knownProjects: KNOWN });
    expect(r3.ok && r3.suggestion.backend!.consumers).toBeUndefined(); // 纯后端无消费端 → 不落字段
    const r4 = normalizePinSuggestion({ ...GOOD, frontends: [{ ...GOOD.frontends[0], consumers: ["*"] }] }, { knownProjects: KNOWN });
    expect(r4.ok && r4.suggestion.frontends[0].consumers).toEqual(["*"]); // 非锚票显式给定也保留（"*"=全端）
  });
  test("normalize：非锚票 consumers 传字符串归一为数组、非法值丢弃不落盘（防前端 join 崩）", () => {
    const r1 = normalizePinSuggestion({ ...GOOD, frontends: [{ ...GOOD.frontends[0], consumers: "touch，mini-program" }] }, { knownProjects: KNOWN });
    expect(r1.ok && r1.suggestion.frontends[0].consumers).toEqual(["touch", "mini-program"]); // 字符串 → 数组
    const r2 = normalizePinSuggestion({ ...GOOD, frontends: [{ ...GOOD.frontends[0], consumers: 42 }] }, { knownProjects: KNOWN });
    expect(r2.ok && r2.suggestion.frontends[0].consumers).toBeUndefined(); // 非法值丢弃
  });
});

describe("buildPinSuggestPrompt：路由知识进上下文", () => {
  test("prompt 含需求描述、项目清单（name+type）、id 占位规则与严格 JSON 要求", () => {
    const p = buildPinSuggestPrompt("做一个积分导出功能，管理端和小程序都要", KNOWN);
    expect(p).toContain("积分导出功能");
    expect(p).toContain("hlk-be-parent（backend）");
    expect(p).toContain("hlk-touch（frontend）");
    expect(p).toContain("id 一律填 null 占位");
    expect(p).toContain('{"type"');
  });
});
