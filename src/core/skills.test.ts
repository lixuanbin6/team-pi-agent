// skills.test.ts — F2-3：SKILL.md 解析健壮化（frontmatter/CRLF/缺 description 兜底）+ 同名遮蔽 shadowed 标记
// F3（BATCH-EXEC 任务 2.3）：列表 mtime 缓存——未变更不重复解析、增删改刷新、缓存按路径隔离多根
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadSkillsList, parseSkillMd, skillsCacheStats, clearSkillsParseCache, type SkillRootEntry } from "./skills";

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

describe("loadSkillsList：F3 列表 mtime 缓存（解析结果按文件 stat 缓存）", () => {
  test("未变更不重复解析：第二次调用 0 次解析、全部命中（计数 spy）", () => {
    clearSkillsParseCache();
    const dir = tmpRoot();
    makeSkill(dir, "demo", "description: 缓存版\n");
    const roots = [root(dir, "user")];
    const first = loadSkillsList("no-such-workspace-for-test", roots);
    expect(first[0].description).toBe("缓存版");
    expect(skillsCacheStats()).toEqual({ hits: 0, parses: 1, entries: 1 });
    loadSkillsList("no-such-workspace-for-test", roots);
    loadSkillsList("no-such-workspace-for-test", roots);
    const after = skillsCacheStats();
    expect(after.parses).toBe(1); // 未变更：不再读文件解析
    expect(after.hits).toBe(2);
    expect(after.entries).toBe(1);
  });

  test("文件增删改后列表正确刷新：改内容重新解析、新增/删除条目同步出现消失", () => {
    clearSkillsParseCache();
    const dir = tmpRoot();
    makeSkill(dir, "demo", "description: 旧描述\n");
    const roots = [root(dir, "user")];
    expect(loadSkillsList("no-such-workspace-for-test", roots)[0].description).toBe("旧描述");
    // 改（长度不同 → size 必变，mtimeMs 同毫秒也刷新）：重新解析，不吐旧缓存
    writeFileSync(join(dir, "demo", "SKILL.md"), "description: 新描述更长\n");
    const afterEdit = loadSkillsList("no-such-workspace-for-test", roots);
    expect(afterEdit[0].description).toBe("新描述更长");
    expect(skillsCacheStats().parses).toBe(2);
    // 增：新文件立即出现在列表（且只解析新文件，旧文件走缓存）
    makeSkill(dir, "extra", "description: 新增技能\n");
    const afterAdd = loadSkillsList("no-such-workspace-for-test", roots);
    expect(afterAdd.map((x) => x.name).sort()).toEqual(["demo", "extra"]);
    expect(skillsCacheStats().parses).toBe(3);
    // 删：条目消失
    rmSync(join(dir, "extra"), { recursive: true });
    expect(loadSkillsList("no-such-workspace-for-test", roots).map((x) => x.name)).toEqual(["demo"]);
  });

  test("缓存按路径隔离：多根同名技能各自解析互不串扰，改 A 根不影响 B 根缓存", () => {
    clearSkillsParseCache();
    const a = tmpRoot(), b = tmpRoot();
    makeSkill(a, "demo", "description: A根版本\n");
    makeSkill(b, "demo", "description: B根版本\n");
    const roots = [root(a, "user"), root(b, "shared")];
    const list = loadSkillsList("no-such-workspace-for-test", roots);
    expect(list.map((x) => x.description).sort()).toEqual(["A根版本", "B根版本"]); // 同名不同根各自缓存
    expect(skillsCacheStats()).toEqual({ hits: 0, parses: 2, entries: 2 }); // key 含路径：两条独立条目
    // 第二次调用全命中且描述仍各归各根（缓存不跨路径污染）
    expect(loadSkillsList("no-such-workspace-for-test", roots).map((x) => x.description).sort())
      .toEqual(["A根版本", "B根版本"]);
    expect(skillsCacheStats().hits).toBe(2);
    // 改 A 根：只 A 根重新解析，B 根仍命中旧缓存
    writeFileSync(join(a, "demo", "SKILL.md"), "description: A根改版\n");
    const refreshed = loadSkillsList("no-such-workspace-for-test", roots);
    expect(refreshed.find((x) => x.path === join(a, "demo"))!.description).toBe("A根改版");
    expect(refreshed.find((x) => x.path === join(b, "demo"))!.description).toBe("B根版本");
  });

  test("shadowed 语义不受缓存影响：同名遮蔽标记在缓存命中路径下保持正确", () => {
    clearSkillsParseCache();
    const user = tmpRoot(), shared = tmpRoot();
    makeSkill(user, "log-routing", "description: 用户级\n");
    makeSkill(shared, "log-routing", "description: 共享级\n");
    const roots = [root(user, "user"), root(shared, "shared")];
    for (let i = 0; i < 2; i++) { // 第二次全命中（缓存路径）
      const list = loadSkillsList("no-such-workspace-for-test", roots);
      const eff = list.filter((x) => !x.shadowed);
      expect(eff).toHaveLength(1);
      expect(eff[0].source).toBe("shared"); // 后根生效不变
      expect(eff[0].description).toBe("共享级");
      expect(list.filter((x) => x.shadowed).map((x) => x.source)).toEqual(["user"]);
    }
  });
});
