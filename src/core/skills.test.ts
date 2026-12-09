// skills.test.ts — F2-3：SKILL.md 解析健壮化（frontmatter/CRLF/缺 description 兜底）+ 同名遮蔽 shadowed 标记
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadSkillsList, parseSkillMd, type SkillRootEntry } from "./skills";

const tmpRoot = () => mkdtempSync(join(tmpdir(), "team-pi-skills-"));

const root = (dir: string, label: SkillRootEntry["label"]): SkillRootEntry => ({ dir, label });

function makeSkill(dir: string, name: string, md: string) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), md);
}

describe("parseSkillMd：解析健壮化", () => {
  test("标准 frontmatter", () => {
    const md = "---\nname: demo\n---\n\ndescription: 用标准流程生成周报\n\n# 周报生成\n正文";
    expect(parseSkillMd(md).description).toBe("用标准流程生成周报");
  });
  test("CRLF 行尾不残留 \\r", () => {
    const md = "---\r\ndescription: Windows 编辑器写的技能\r\n---\r\n\r\n# 标题\r\n";
    expect(parseSkillMd(md).description).toBe("Windows 编辑器写的技能");
    expect(parseSkillMd(md).description.includes("\r")).toBe(false);
  });
  test("缩进与引号包裹", () => {
    expect(parseSkillMd("  description:   \"带引号的描述\"  \n").description).toBe("带引号的描述");
    expect(parseSkillMd("description: '单引号'\n").description).toBe("单引号");
  });
  test("缺 description → 兜底取首个标题", () => {
    expect(parseSkillMd("# 缺描述的技能\n正文").description).toBe("缺描述的技能");
    expect(parseSkillMd("完全没有 frontmatter 和标题").description).toBe("");
  });
  test("YAML 块标量（> / |）走兜底不残留符号", () => {
    expect(parseSkillMd("description: >\n  多行第一行\n").description).toBe("多行第一行");
  });
  test("超长描述截 120 字符", () => {
    expect(parseSkillMd(`description: ${"长".repeat(300)}\n`).description).toHaveLength(120);
  });
});

describe("loadSkillsList：同名遮蔽 shadowed 标记 + source 来源标签", () => {
  test("同名技能：后根生效（shadowed:false），先根被遮蔽（shadowed:true 仍列出）", () => {
    const user = tmpRoot(), shared = tmpRoot(), project = tmpRoot();
    makeSkill(user, "log-routing", "description: 用户级版本\n");
    makeSkill(shared, "log-routing", "description: 共享版本\n");
    makeSkill(shared, "case-templates", "description: 只在共享区\n");
    makeSkill(project, "log-routing", "description: 项目定制版本\n");
    const list = loadSkillsList("no-such-workspace-for-test", [root(user, "user"), root(shared, "shared"), root(project, "project")]);
    const routing = list.filter((x) => x.name === "log-routing");
    expect(routing).toHaveLength(3); // 三份都在：UI 可见来源与遮蔽关系
    const eff = routing.find((x) => !x.shadowed)!;
    expect(eff.source).toBe("project"); // 后根覆盖（注入语义不变）
    expect(eff.description).toBe("项目定制版本");
    expect(new Set(routing.filter((x) => x.shadowed).map((x) => x.source))).toEqual(new Set(["user", "shared"]));
    // 注入面：!shadowed 过滤后每个名字只剩一条
    const injectable = list.filter((x) => !x.shadowed);
    expect(injectable.filter((x) => x.name === "log-routing")).toHaveLength(1);
    expect(injectable.find((x) => x.name === "case-templates")!.source).toBe("shared");
  });
  test("非同名技能互不遮蔽；path 指向真实目录", () => {
    const a = tmpRoot(), b = tmpRoot();
    makeSkill(a, "skill-a", "description: A\n");
    makeSkill(b, "skill-b", "# 只有标题\n");
    const list = loadSkillsList("no-such-workspace-for-test", [root(a, "user"), root(b, "shared")]);
    expect(list.map((x) => x.shadowed)).toEqual([false, false]);
    expect(list[0].path).toBe(join(a, "skill-a"));
    expect(list[1].description).toBe("只有标题"); // 缺 description 兜底走通
  });
});
