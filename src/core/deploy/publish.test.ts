// publish.test.ts — 项目 publish 块读写（workspace.json 合并写：写前重读 + 原子写 + 审计零敏感值）
// PI_WORKFLOWS_ROOT 已被 bunfig preload 指向临时目录，projectConfigFile 落在临时 WF_ROOT 下，不碰生产。
import { describe, expect, test, afterAll } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "../paths";
import { loadPublishBlock, writePublishBlock } from "./publish";
import { readAudit } from "../audit";

const P = "pub-ws-x"; // 本文件专用项目名（避免与同进程其他测试的工作区互踩）
const wsFile = () => join(WF_ROOT, "projects", P, "workspace.json");
const seed = (obj: unknown) => {
  mkdirSync(join(WF_ROOT, "projects", P), { recursive: true });
  writeFileSync(wsFile(), `${JSON.stringify(obj, null, 2)}\n`);
};
afterAll(() => { rmSync(join(WF_ROOT, "projects", P), { recursive: true, force: true }); });

describe("loadPublishBlock", () => {
  test("文件不存在 / 坏 JSON / 非 publish 对象 → null（= 未配置，走现状）", () => {
    try { rmSync(wsFile(), { force: true }); } catch {}
    expect(loadPublishBlock(P)).toBeNull();
    seed("{ 坏 json");
    expect(loadPublishBlock(P)).toBeNull();
    seed({ name: P, kind: "project" });
    expect(loadPublishBlock(P)).toBeNull();
    seed({ name: P, publish: { connection: "dev", target: "" } }); // 形状非法（缺 target）→ null
    expect(loadPublishBlock(P)).toBeNull();
  });
  test("合法块读回并规范化（trim；envParams/params 原样）", () => {
    seed({ name: P, kind: "project", publish: { connection: " dev ", target: " job-a ", envParams: { test: "prestg-hlk" }, params: { branch: "origin/main" } } });
    expect(loadPublishBlock(P)).toEqual({ connection: "dev", target: "job-a", envParams: { test: "prestg-hlk" }, params: { branch: "origin/main" } });
    expect(loadPublishBlock("no-such-project")).toBeNull();
    expect(loadPublishBlock(undefined)).toBeNull();
  });
});

describe("writePublishBlock", () => {
  test("文件不存在 → 创建最小结构（name/kind/publish），原子写无 .tmp 残留", () => {
    try { rmSync(join(WF_ROOT, "projects", P), { recursive: true, force: true }); } catch {}
    const { file, block } = writePublishBlock(P, { connection: "dev", target: "job-a" });
    expect(file).toBe(wsFile());
    expect(block).toEqual({ connection: "dev", target: "job-a" });
    const onDisk = JSON.parse(readFileSync(wsFile(), "utf8"));
    expect(onDisk).toMatchObject({ name: P, kind: "project", publish: { connection: "dev", target: "job-a" } });
    expect(existsSync(`${wsFile()}.tmp`)).toBe(false);
  });
  test("合并写：只动 publish 键，其余键（name/kind/mcp/memory…）原样保留（写前重读防覆盖）", () => {
    seed({ name: P, kind: "project", mcp: [{ name: "x", path: "/x" }], description: "手工描述", publish: { connection: "old", target: "old-job" } });
    writePublishBlock(P, { connection: "dev", target: "job-a", envParams: { test: "prestg-hlk" } });
    const onDisk = JSON.parse(readFileSync(wsFile(), "utf8"));
    expect(onDisk.mcp).toEqual([{ name: "x", path: "/x" }]);
    expect(onDisk.description).toBe("手工描述");
    expect(onDisk.publish).toEqual({ connection: "dev", target: "job-a", envParams: { test: "prestg-hlk" } });
  });
  test("非法块 → 抛错且不落盘（400 语义：校验失败不写）", () => {
    seed({ name: P, kind: "project" });
    const before = readFileSync(wsFile(), "utf8");
    expect(() => writePublishBlock(P, { connection: "dev", target: "" })).toThrow(/target 不能为空/);
    expect(() => writePublishBlock(P, "x")).toThrow(/publish 必须是对象/);
    expect(() => writePublishBlock("", { connection: "dev", target: "j" })).toThrow(/项目名不能为空/);
    expect(readFileSync(wsFile(), "utf8")).toBe(before);
  });
  test("既有 workspace.json 坏 JSON → 拒绝覆盖（不吞掉手工文件）", () => {
    seed("{ 坏 json");
    expect(() => writePublishBlock(P, { connection: "dev", target: "job-a" })).toThrow(/拒绝覆盖/);
  });
  test("审计留痕：action=deploy.publish.save，detail 只含连接名/目标名（零参数值零敏感）", () => {
    seed({ name: P, kind: "project" }); // 前面用例留过坏 JSON：先恢复干净状态
    const n0 = readAudit().length;
    writePublishBlock(P, { connection: "dev-audit", target: "job-secret-nope", envParams: { test: "param-value-x" } });
    const fresh = readAudit().slice(0, readAudit().length - n0);
    const hit = fresh.find((e) => e.action === "deploy.publish.save" && e.object === P);
    expect(hit).toBeTruthy();
    expect(hit?.detail).toContain("connection=dev-audit");
    expect(hit?.detail).toContain("target=job-secret-nope");
    expect(hit?.detail).not.toContain("param-value-x"); // 翻译表值不进审计
  });
});
