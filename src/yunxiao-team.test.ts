// yunxiao-team.test.ts — D1 / C3：云效团队默认值集中化 + 内核侧按工单工作区解析配置
//
// 回归背景（C3）：内核 5 处从 process.env.YUNXIAO_SPACE_CONFIG 读空间配置，而这个变量由「最后一个
// 创建会话的工作区」写入。工作区 A、B 配置不同时，A 的工单后发起的云效查询会查到 B 的空间。
// 修复后内核侧按工单自己的 project 解析——结果只取决于工单，与谁最后跑过无关。
//
// 纯函数单测：被测模块不导入 core/paths，WF_ROOT / 生产目录在模块加载期都不会被读；临时目录在 os.tmpdir()。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  YUNXIAO_TEAM, isYunxiaoTicketId, mergeYunxiaoConfig, resolveYunxiaoConfig, yunxiaoApiBase, yunxiaoSearchUrl, yunxiaoWorkitemUrl,
} from "./yunxiao-team";

const other = { ...YUNXIAO_TEAM, orgId: "ORG-B", spaceId: "SPACE-B" };

describe("mergeYunxiaoConfig：工作区配置覆盖团队默认值", () => {
  test("没配 → 用团队默认值，explicit=false", () => {
    for (const cfg of [undefined, null, {}, { yunxiao: true }, " nonsense "]) {
      expect(mergeYunxiaoConfig(cfg, other)).toEqual({ orgId: "ORG-B", spaceId: "SPACE-B", explicit: false });
    }
  });
  test("配了 → 用工作区的值", () => {
    expect(mergeYunxiaoConfig({ orgId: "o1", spaceId: "s1" }, other)).toEqual({ orgId: "o1", spaceId: "s1", explicit: true });
  });
  test("只配一部分 → 另一部分仍用默认值", () => {
    expect(mergeYunxiaoConfig({ spaceId: "s9" }, other)).toEqual({ orgId: "ORG-B", spaceId: "s9", explicit: true });
  });
  test("配置类型写错（数字/对象/空串）→ 不拼进 URL，回落默认值", () => {
    expect(mergeYunxiaoConfig({ orgId: 123, spaceId: { id: "x" } }, other)).toEqual({ orgId: "ORG-B", spaceId: "SPACE-B", explicit: false });
    const r2 = mergeYunxiaoConfig({ orgId: "", spaceId: "s1" }, other);
    expect(r2.orgId).toBe("ORG-B");
    expect(r2.spaceId).toBe("s1");
  });
});

describe("resolveYunxiaoConfig：按工单所属工作区解析，不看调用顺序", () => {
  let root = "";
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "yx-team-"));
    const cases: [string, Record<string, string> | undefined][] = [["ws-a", { orgId: "ORG-A", spaceId: "SPACE-A" }], ["ws-b", { orgId: "ORG-B", spaceId: "SPACE-B" }], ["ws-bare", undefined]];
    for (const [name, yx] of cases) {
      mkdirSync(join(root, "projects", name), { recursive: true });
      writeFileSync(join(root, "projects", name, "workspace.json"), JSON.stringify(yx ? { name, yunxiao: yx } : { name }));
    }
    mkdirSync(join(root, "agents", "ops-agent"), { recursive: true });
    writeFileSync(join(root, "agents", "ops-agent", "workspace.json"), JSON.stringify({ name: "ops-agent", yunxiao: { spaceId: "SPACE-OPS" } }));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("同一进程内、任意顺序：各工作区拿到各自的空间", () => {
    const cur = () => "ws-a";
    const a = resolveYunxiaoConfig("ws-a", cur, root);
    const b = resolveYunxiaoConfig("ws-b", cur, root);
    expect(a).toEqual({ orgId: "ORG-A", spaceId: "SPACE-A", explicit: true });
    expect(b).toEqual({ orgId: "ORG-B", spaceId: "SPACE-B", explicit: true });
    expect(a.spaceId).not.toBe(b.spaceId);                                            // 修复前：两者相同（进程级 env，最后写入者胜）
    expect(resolveYunxiaoConfig("ws-a", cur, root).spaceId).toBe("SPACE-A");          // 中间解析过 B 也不影响 A
  });

  test("工单没写 project（旧工单 / 频道会话）→ 回落当前工作区", () => {
    expect(resolveYunxiaoConfig(undefined, () => "ws-b", root).spaceId).toBe("SPACE-B");
  });

  test("工作区没配云效 → 团队默认值（生产 6 个工作区里 5 个是这个形态）", () => {
    expect(resolveYunxiaoConfig("ws-bare", () => "ws-a", root)).toEqual({ orgId: YUNXIAO_TEAM.orgId, spaceId: YUNXIAO_TEAM.spaceId, explicit: false });
  });

  test("agents/<name> 形态的工作区也能解析；projects/ 优先于 agents/", () => {
    expect(resolveYunxiaoConfig("ops-agent", () => "ws-a", root).spaceId).toBe("SPACE-OPS");
    mkdirSync(join(root, "agents", "ws-a"), { recursive: true });
    writeFileSync(join(root, "agents", "ws-a", "workspace.json"), JSON.stringify({ yunxiao: { spaceId: "SHOULD-NOT-WIN" } }));
    expect(resolveYunxiaoConfig("ws-a", () => "ws-a", root).spaceId).toBe("SPACE-A");
  });

  test("工作区不存在 / workspace.json 损坏 → 默认值，不抛", () => {
    mkdirSync(join(root, "projects", "ws-broken"), { recursive: true });
    writeFileSync(join(root, "projects", "ws-broken", "workspace.json"), "{ 不是 JSON");
    expect(resolveYunxiaoConfig("ws-broken", () => "ws-a", root)).toEqual({ orgId: YUNXIAO_TEAM.orgId, spaceId: YUNXIAO_TEAM.spaceId, explicit: false });
    expect(resolveYunxiaoConfig("no-such-ws", () => "also-missing", root).orgId).toBe(YUNXIAO_TEAM.orgId);
  });
});

describe("URL 与工单号判定", () => {
  test("URL 全部由解析出的 org/space 拼出，不再有字面量", () => {
    expect(yunxiaoApiBase("ORG-A")).toBe("https://openapi-rdc.aliyuncs.com/oapi/v1/projex/organizations/ORG-A");
    expect(yunxiaoWorkitemUrl("SPACE-A", "w1")).toBe("https://devops.aliyun.com/projex/project/SPACE-A/workitem/w1");
    expect(yunxiaoSearchUrl("SPACE-A", "HLKCRM-1 x")).toBe("https://devops.aliyun.com/projex/project/SPACE-A/workitem/search?keyword=HLKCRM-1%20x");
  });
  test("工单号判定：只认本团队编号形态", () => {
    expect(isYunxiaoTicketId("HLKCRM-5020")).toBe(true);
    for (const bad of ["hlkcrm-5020", "HLKCRM-", "HLKCRM-5020x", "IT-5020", "", "SPRINT-IT", "wecom:x"]) expect(isYunxiaoTicketId(bad)).toBe(false);
  });
});
