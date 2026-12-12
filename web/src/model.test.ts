import { describe, expect, test } from "bun:test";
import { groupTickets, stageAction, devKickoffPrompt, deployBadgeOf } from "./model";

const tickets = {
  A: { id: "A", stage: "picked", updatedAt: "2026-01-01" },
  B: { id: "B", stage: "done", updatedAt: "2026-01-02" },
  C: { id: "C", stage: "picked", updatedAt: "2026-01-03" },
} as const;

describe("workflow board", () => {
  test("groups tickets by workflow stage", () => {
    expect(groupTickets(tickets).picked.map((t) => t.id)).toEqual(["C", "A"]);
    expect(groupTickets(tickets).done.map((t) => t.id)).toEqual(["B"]);
  });

  test("shows the single valid next action", () => {
    expect(stageAction("picked")).toEqual({ to: "confirmed", label: "确认需求", confirm: true });
    expect(stageAction("done")).toEqual({ to: "cased", label: "生成 Case", confirm: false });
    expect(stageAction("deployed")).toBeNull();
  });
});

describe("devKickoffPrompt：开始开发指令按工单规模分档（G3）", () => {
  const light = devKickoffPrompt({ id: "HLKCRM-3952", scale: "light" });
  const full = devKickoffPrompt({ id: "HLKCRM-3952", scale: "full" });
  const legacy = devKickoffPrompt({ id: "HLKCRM-3952" }); // 旧票无 scale 字段

  test("light：不建云效任务，先确认范围再直接实现", () => {
    expect(light).toContain("light 档");
    expect(light).not.toContain("创建父任务");      // 无云效建任务步骤（防模型自由发挥去建父子任务）
    expect(light).not.toContain("确认创建");
    expect(light).toContain("ask_user");
    expect(light).toContain("按范围实现");
    expect(light).toContain("HLKCRM-3952");          // 设计要点按工单号寻址
    expect(light).toContain("按确认范围直接实现");
  });

  test("full/缺省（旧票）：云效任务改确认制——起草后 ask_user 确认再创建，不再直接建", () => {
    for (const p of [full, legacy]) {
      expect(p).toContain("云效");
      expect(p).toContain("ask_user");
      expect(p).toContain("[确认创建, 需要修改]");
      expect(p).toContain("先不要创建");           // 确认制：起草≠创建
      expect(p).toContain("云效任务建完后再开始编码");
      expect(p).toContain("HLKCRM-3952");
    }
    expect(full).toEqual(legacy);                    // 缺省 = full（向后兼容）
  });

  test("两档结构分明：light 无云效写入话术，full 保留父子任务起草", () => {
    expect(light).not.toContain("确认创建");
    expect(full).toContain("父任务");
  });
});

// ---------- FE-BE §5C/P2.1：project.type 分流（开始开发按钮双通道镜像） ----------
import { isFrontendProject, feKickoffPrompt } from "./model";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("isFrontendProject：project.type 前端判定（仓库名启发式，后端权威分流兜底）", () => {
  test("识别 -fe 后缀 / front / web；其余视为后端", () => {
    expect(isFrontendProject("hlk-touch-fe")).toBe(true);
    expect(isFrontendProject("hlkcrm-frontend")).toBe(true);
    expect(isFrontendProject("web-console")).toBe(true);
    expect(isFrontendProject("MiniProgram-fe")).toBe(true);
    expect(isFrontendProject("hlk-service-core")).toBe(false);
    expect(isFrontendProject("gateway")).toBe(false);
    expect(isFrontendProject(undefined)).toBe(false);
    expect(isFrontendProject("")).toBe(false);
  });
});

describe("feKickoffPrompt：前端票开发指令镜像 workflow.json developing.frontend", () => {
  // 双通道镜像看护：直接对 workflow.json 原文逐字比对（与 devKickoffPrompt 同模式，防两通道漂移）
  const wfFePrompt = (JSON.parse(readFileSync(join(import.meta.dir, "../../pi-workflows-bootstrap/workflow.json"), "utf8")) as any).developing.frontend.prompt;

  test("与 workflow.json developing.frontend.prompt 逐字一致", () => {
    expect(feKickoffPrompt()).toBe(wfFePrompt);
  });

  test("关键语义在场：ask_user 确认制 + 契约 consumer 约束 + 构建/lint 验证", () => {
    const p = feKickoffPrompt();
    expect(p).toContain("ask_user");
    expect(p).toContain("[按范围实现, 需要调整]");
    expect(p).toContain("consumers 含本端的端点");
    expect(p).toContain("构建+lint");
    expect(p).toContain("不建云效父子任务");
  });
});

// G-1：发布徽标展示口径（看板卡片 / 列表行 / 详情弹窗共用同一套文案与配色）
describe("deployBadgeOf", () => {
  const at = "2026-12-12T10:00:00.000Z";
  const base = { at, adapter: "x", environment: "prestg", deployId: "j#1" } as const;

  test("四种状态各自的标签与配色类（复用 verdict-badge 的 pass/fail/doc）", () => {
    expect(deployBadgeOf({ ...base, state: "running" })).toMatchObject({ label: "⟳ 发布中", cls: "doc" });
    expect(deployBadgeOf({ ...base, state: "success" })).toMatchObject({ label: "✓ 已发布", cls: "pass" });
    expect(deployBadgeOf({ ...base, state: "failure" })).toMatchObject({ label: "✕ 发布失败", cls: "fail" });
    expect(deployBadgeOf({ ...base, state: "unknown" })).toMatchObject({ label: "? 发布未知", cls: "doc" });
  });

  test("title 里带环境/适配器/发布号，人不用点开就知道发到哪了", () => {
    const t = deployBadgeOf({ ...base, state: "success", detail: "发布成功" }).title;
    expect(t).toContain("环境 prestg");
    expect(t).toContain("适配器 x");
    expect(t).toContain("发布号 j#1");
    expect(t).toContain("发布成功");
  });

  test("unknown 的文案必须诚实：不写成失败也不写成成功（回读超时/队列过期都落这里）", () => {
    const t = deployBadgeOf({ ...base, state: "unknown" }).title;
    expect(t).toContain("未知");
    expect(t).not.toContain("成功");
    expect(t).not.toContain("失败");
  });

  test("缺环境/发布号时降级文案不出现 undefined", () => {
    const b = deployBadgeOf({ at, state: "running", adapter: "x" });
    expect(b.title).toContain("环境未指定");
    expect(b.title).not.toContain("undefined");
  });
});
