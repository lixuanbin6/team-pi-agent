// gitlab.test.ts — GitLab API 轻封装（合并收尾）：项目路径解析 / 建 MR / 合并 / 失败分类
import { describe, expect, test } from "bun:test";
import { gitlabCfgFromEnv, resolveProjectPath, searchProjectId, createMergeRequest, mergeMergeRequest, type GitlabCfg } from "./gitlab";

const base = "https://git.meiguanjia.net";
const okCfg: GitlabCfg = { base, token: "t" };
const cfg = (fetchFn: any): GitlabCfg => ({ ...okCfg, fetchFn });

describe("resolveProjectPath", () => {
  test("https / ssh 两形态 → group/repo；非公司 host / 空 → null", () => {
    expect(resolveProjectPath("https://git.meiguanjia.net/gitlab/hlk/hlk-be-parent.git")).toBe("gitlab/hlk/hlk-be-parent");
    expect(resolveProjectPath("https://git.meiguanjia.net/gitlab/hlk/hlk-be-parent")).toBe("gitlab/hlk/hlk-be-parent");
    expect(resolveProjectPath("git@git.meiguanjia.net:gitlab/hlk/hlk-be-parent.git")).toBe("gitlab/hlk/hlk-be-parent");
    expect(resolveProjectPath("https://github.com/lixuanbin6/team-pi-agent.git")).toBeNull(); // 非公司 host：越界防线
    expect(resolveProjectPath("git@github.com:lixuanbin6/team-pi-agent.git")).toBeNull();
    expect(resolveProjectPath("")).toBeNull();
  });
});

describe("gitlabCfgFromEnv", () => {
  test("缺失 → null；齐全 → cfg（base 去尾斜杠）", () => {
    const oldT = process.env.GITLAB_TOKEN, oldB = process.env.GITLAB_BASE_URL;
    try {
      delete process.env.GITLAB_TOKEN;
      delete process.env.GITLAB_BASE_URL;
      expect(gitlabCfgFromEnv()).toBeNull();
      process.env.GITLAB_TOKEN = "t";
      process.env.GITLAB_BASE_URL = "https://git.meiguanjia.net/";
      const c = gitlabCfgFromEnv()!;
      expect(c.token).toBe("t");
      expect(c.base).toBe("https://git.meiguanjia.net");
    } finally {
      if (oldT !== undefined) process.env.GITLAB_TOKEN = oldT;
      if (oldB !== undefined) process.env.GITLAB_BASE_URL = oldB;
    }
  });
});

describe("createMergeRequest", () => {
  test("2xx → ok + mrUrl + 请求形状（路径 encode / token header / 分支体）", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const r = await createMergeRequest(cfg(async (url: any, init: any) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ iid: 7, web_url: `${base}/hlk/hlk-be-parent/-/merge_requests/7` }), { status: 201 });
    }), { projectId: 471, source: "feat", target: "prestg", title: "t", description: "d" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.iid).toBe(7);
      expect(r.mrUrl).toContain("merge_requests/7");
    }
    expect(calls[0].url).toContain("/projects/471/merge_requests"); // 数字 id（本实例代理解码 %2F，编码路径不可用——真机验证）
    expect((calls[0].init.headers as any)["PRIVATE-TOKEN"]).toBe("t");
    const body = JSON.parse(calls[0].init.body as string);
    expect(body.source_branch).toBe("feat");
    expect(body.target_branch).toBe("prestg");
    expect(body.description).toBe("d");
  });
  test("4xx → business + message 原文（token 失效场景）", async () => {
    const r = await createMergeRequest(cfg(async () => new Response(JSON.stringify({ message: "401 Unauthorized" }), { status: 401 })),
      { projectId: 1, source: "a", target: "b", title: "t" });
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.kind).toBe("business"); expect(r.text).toContain("HTTP 401"); }
  });
  test("5xx → transport（结果未知，绝不 failed）", async () => {
    const r = await createMergeRequest(cfg(async () => new Response("bad gateway", { status: 502 })),
      { projectId: 1, source: "a", target: "b", title: "t" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("transport");
  });
  test("fetch 抛异常 → transport", async () => {
    const r = await createMergeRequest(cfg(async () => { throw new Error("connection reset"); }),
      { projectId: 1, source: "a", target: "b", title: "t" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("transport");
  });
});

describe("mergeMergeRequest", () => {
  test("2xx → ok", async () => {
    const r = await mergeMergeRequest(cfg(async () => new Response(JSON.stringify({ state: "merged" }), { status: 200 })),
      { projectId: 1, iid: 7 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.mrUrl).toContain("merge_requests/7");
  });
  test("405 不可合并 → business", async () => {
    const r = await mergeMergeRequest(cfg(async () => new Response(JSON.stringify({ message: "Method Not Allowed" }), { status: 405 })),
      { projectId: 1, iid: 7 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("business");
  });
});

describe("searchProjectId", () => {
  const list = (rows: any[]) => async () => new Response(JSON.stringify(rows), { status: 200 });
  test("精确匹配尾段 → ok + id + path", async () => {
    const r = await searchProjectId(cfg(list([{ id: 471, path_with_namespace: "hlk/hlk-be-parent" }, { id: 9, path_with_namespace: "hlk/hlk-mcp-service" }])), "hlk-be-parent");
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.id).toBe(471); expect(r.path).toBe("hlk/hlk-be-parent"); }
  });
  test("零候选 → business「未找到」；多候选 → business「多候选」；transport → verify 语义", async () => {
    const none = await searchProjectId(cfg(list([])), "nope");
    expect(none.ok).toBe(false);
    if (!none.ok) { expect(none.kind).toBe("business"); expect(none.text).toContain("未找到"); }
    const multi = await searchProjectId(cfg(list([{ id: 1, path_with_namespace: "a/repo" }, { id: 2, path_with_namespace: "b/repo" }])), "repo");
    expect(multi.ok).toBe(false);
    if (!multi.ok) expect(multi.text).toContain("多个候选");
    const tr = await searchProjectId(cfg(async () => { throw new Error("down"); }), "repo");
    expect(tr.ok).toBe(false);
    if (!tr.ok) expect(tr.kind).toBe("transport");
  });
});
