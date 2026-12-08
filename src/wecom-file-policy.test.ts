import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { checkSendableFile, parseAttachmentLines, splitReplyAndFiles } from "./wecom-file-policy";

// 隔离沙箱：所有用例在自己的临时目录里造文件，不碰 ~/workspace 与生产配置
let sandbox: string;
let project: string;      // 允许的根（模拟一个项目 repo）
let outsider: string;     // 不允许的根（模拟 ~/workspace 下的别的仓库）

beforeAll(() => {
  // mkdtemp 结果先 realpath：macOS 下 tmpdir() 给的是 /var/folders/…，而 /var 是指向 /private/var 的软链。
  // 不解链的话测试变量 project 是软链路径，而实现按设计返回真实路径——「根目录是软链」用例的
  // r.path.startsWith(project + sep) 断言永远不成立（实现被误判，安全语义并未放宽）。
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "wecom-policy-")));
  project = join(sandbox, "allowed", "hlk-be-parent");
  outsider = join(sandbox, "outside", "other-repo");
  for (const d of [join(project, "docs", "v62"), join(project, "src"), join(outsider, "docs")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(project, "docs", "v62", "设计.md"), "# 设计");
  writeFileSync(join(project, "docs", "根文档.md"), "# 根");
  writeFileSync(join(project, "src", "Main.java"), "class Main {}");
  writeFileSync(join(project, "auth.json"), '{"key":"SECRET"}');
  writeFileSync(join(outsider, "docs", "别的项目的文档.md"), "# 别人的");
});

afterAll(() => { try { rmSync(sandbox, { recursive: true, force: true }); } catch {} });

// 注意：不能写成模块顶层 const policy = { roots: [project] }——那时 beforeAll 还没跑，project 是 undefined，
// 策略会正确地拒绝「根为空」，测试却会误以为是策略误拒。用 getter 延迟求值。
const policy = () => ({ roots: [project] });

describe("checkSendableFile：正常路径", () => {
  test("根下 docs/ 里的 .md 放行，返回真实路径", () => {
    const r = checkSendableFile(join(project, "docs", "v62", "设计.md"), policy());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.name).toBe("设计.md");
  });
  test("相对路径按进程 cwd 解析后判定（不在根内则拒）", () => {
    const r = checkSendableFile("docs/v62/设计.md", policy());
    expect(r.ok).toBe(false);
  });
});

describe("checkSendableFile：越界一律拒绝", () => {
  test("根下的源码不放行（不在 docs/ 内）", () => {
    expect(checkSendableFile(join(project, "src", "Main.java"), policy()).ok).toBe(false);
  });
  test("根下伪装成 .md 的密钥文件不放行（不在 docs/ 内）", () => {
    writeFileSync(join(project, "auth.md"), '{"key":"SECRET"}');
    expect(checkSendableFile(join(project, "auth.md"), policy()).ok).toBe(false);
  });
  test("别的仓库的 docs 文档不放行——频道成员不能凭路径取走任意文档", () => {
    expect(checkSendableFile(join(outsider, "docs", "别的项目的文档.md"), policy()).ok).toBe(false);
  });
  test(".. 穿越出根后落在 docs/ 也不放行", () => {
    const rel = join(project, "docs", "..", "..", "outside", "other-repo", "docs", "别的项目的文档.md");
    expect(checkSendableFile(rel, policy()).ok).toBe(false);
  });
  test("mydocs/ 这种名字里含 docs 的目录不算 docs", () => {
    mkdirSync(join(project, "mydocs"), { recursive: true });
    writeFileSync(join(project, "mydocs", "x.md"), "# x");
    expect(checkSendableFile(join(project, "mydocs", "x.md"), policy()).ok).toBe(false);
  });
});

describe("checkSendableFile：符号链接", () => {
  test("docs/ 下指向根外文件的软链被拒（realpath 后不在根内）", () => {
    const link = join(project, "docs", "v62", "外链.md");
    try { symlinkSync(join(outsider, "docs", "别的项目的文档.md"), link); } catch { return; } // 无权限建软链的环境跳过
    expect(checkSendableFile(link, policy()).ok).toBe(false);
  });
  test("docs/ 下指向根内非 docs 文件的软链被拒（realpath 后不在 docs/ 内）", () => {
    const link = join(project, "docs", "v62", "源码.md");
    try { symlinkSync(join(project, "src", "Main.java"), link); } catch { return; }
    expect(checkSendableFile(link, policy()).ok).toBe(false);
  });
});

describe("checkSendableFile：其他边界", () => {
  test("不存在的文件、非 .md、空路径、未配置根 都拒绝且不抛", () => {
    expect(checkSendableFile(join(project, "docs", "不存在.md"), policy()).ok).toBe(false);
    expect(checkSendableFile(join(project, "docs", "v62", "设计.txt"), policy()).ok).toBe(false);
    expect(checkSendableFile("", policy()).ok).toBe(false);
    expect(checkSendableFile(join(project, "docs", "v62", "设计.md"), { roots: [] }).ok).toBe(false);
  });
  test("超过大小上限被拒，且上限可配置", () => {
    const big = join(project, "docs", "大文件.md");
    writeFileSync(big, "x".repeat(2048));
    expect(checkSendableFile(big, { ...policy(), maxBytes: 1024 }).ok).toBe(false);
    expect(checkSendableFile(big, policy()).ok).toBe(true);
  });
  test("根目录是软链时两侧都按真实路径比，不误拒", () => {
    const linkRoot = join(sandbox, "allowed-link");
    try { symlinkSync(project, linkRoot, "dir"); } catch { return; }
    const r = checkSendableFile(join(linkRoot, "docs", "v62", "设计.md"), { roots: [linkRoot] });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.path.startsWith(project + sep)).toBe(true); // 返回的是真实路径，不是软链路径
  });
});

describe("parseAttachmentLines / splitReplyAndFiles：只认模型显式写出的行", () => {
  test("只解析以 📎文件: 开头的行，正文里提到的路径不算", () => {
    const text = "分析完成。\n📎文件: /p/docs/a.md\n详见 /p/docs/b.md 的说明\n📎文件：/p/docs/c.md";
    expect(parseAttachmentLines(text)).toEqual(["/p/docs/a.md", "/p/docs/c.md"]);
  });
  test("去重 + 最多 3 个", () => {
    const text = ["a", "b", "a", "c", "d"].map((x) => `📎文件: /p/docs/${x}.md`).join("\n");
    expect(parseAttachmentLines(text)).toEqual(["/p/docs/a.md", "/p/docs/b.md", "/p/docs/c.md"]);
  });
  test("split：摘掉文件行后的正文 + 文件列表", () => {
    const { body, files } = splitReplyAndFiles("结论如下\n📎文件: /p/docs/a.md\n完");
    expect(body).toBe("结论如下\n完");
    expect(files).toEqual(["/p/docs/a.md"]);
  });
  test("用户在正文里写路径不会被当成附件指令（函数根本不接收用户消息）", () => {
    // 这是设计约束的体现：签名里没有 userText 参数，调用方无从把用户文本喂进来
    expect(splitReplyAndFiles("").files).toEqual([]);
  });
});
