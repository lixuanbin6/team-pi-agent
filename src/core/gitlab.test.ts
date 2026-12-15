// gitlab.test.ts — GitLab API 轻封装（合并收尾）：项目路径解析 / 建 MR / 合并 / 失败分类
import { describe, expect, test } from "bun:test";
import { gitlabCfgFromEnv, resolveProjectPath, createMergeRequest, mergeMergeRequest, type GitlabCfg } from "./gitlab";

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
      return new Response(JSON.stringify({ iid: 7, web_url: `${base}/gitlab/hlk/hlk-be-parent/-/merge_requests/7` }), { status: 201 });
    }), { projectPath: "gitlab/hlk/hlk-be-parent", source: "feat", target: "prestg", title: "t", description: "d" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.iid).toBe(7);
      expect(r.mrUrl).toContain("merge_requests/7");
    }
    expect(calls[0].url).toContain("/projects/gitlab%2Fhlk%2Fhlk-be-parent/merge_requests");
    expect((calls[0].init.headers as any)["PRIVATE-TOKEN"]).toBe("t");
    const body = JSON.parse(calls[0].init.body as string);
    expect(body.source_branch).toBe("feat");
    expect(body.target_branch).toBe("prestg");
    expect(body.description).toBe("d");
  });
  test("4xx → business + message 原文（token 失效场景）", async () => {
    const r = await createMergeRequest(cfg(async () => new Response(JSON.stringify({ message: "401 Unauthorized" }), { status: 401 })),
      { projectPath: "p", source: "a", target: "b", title: "t" });
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.kind).toBe("business"); expect(r.text).toContain("HTTP 401"); }
  });
  test("5xx → transport（结果未知，绝不 failed）", async () => {
    const r = await createMergeRequest(cfg(async () => new Response("bad gateway", { status: 502 })),
      { projectPath: "p", source: "a", target: "b", title: "t" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("transport");
  });
  test("fetch 抛异常 → transport", async () => {
    const r = await createMergeRequest(cfg(async () => { throw new Error("connection reset"); }),
      { projectPath: "p", source: "a", target: "b", title: "t" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("transport");
  });
});

describe("mergeMergeRequest", () => {
  test("2xx → ok", async () => {
    const r = await mergeMergeRequest(cfg(async () => new Response(JSON.stringify({ state: "merged" }), { status: 200 })),
      { projectPath: "p", iid: 7 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.mrUrl).toContain("merge_requests/7");
  });
  test("405 不可合并 → business", async () => {
    const r = await mergeMergeRequest(cfg(async () => new Response(JSON.stringify({ message: "Method Not Allowed" }), { status: 405 })),
      { projectPath: "p", iid: 7 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("business");
  });
});
