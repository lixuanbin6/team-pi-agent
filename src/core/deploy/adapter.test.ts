// adapter.test.ts — G-1 发布适配器注册表（纯内存，无 IO）
// 覆盖：注册/按名查找/清单/摘除、空名拒绝、同名后注册覆盖先注册（单测替身与热换实现依赖此语义）。
import { describe, expect, test, afterEach } from "bun:test";
import { registerDeployAdapter, getDeployAdapter, listDeployAdapters, unregisterDeployAdapter, type DeployAdapter } from "./adapter";

const fake = (name: string): DeployAdapter => ({
  name,
  async deploy() { return { deployId: `${name}-1` }; },
  async status() { return { state: "success" as const }; },
});

const NAME = "reg-test";
afterEach(() => { unregisterDeployAdapter(NAME); unregisterDeployAdapter(`${NAME}-2`); });

describe("DeployAdapter 注册表", () => {
  test("注册后可按名查找；未注册的名字返回 undefined（不抛错——编排层据此判「未启用」）", () => {
    const a = registerDeployAdapter(fake(NAME));
    expect(getDeployAdapter(NAME)).toBe(a);
    expect(getDeployAdapter("never-registered")).toBeUndefined();
  });

  test("空 name / 全是空白的 name 直接拒绝（配置按名查找，没名字的适配器永远找不到）", () => {
    expect(() => registerDeployAdapter(fake(""))).toThrow(/name 必填/);
    expect(() => registerDeployAdapter(fake("   "))).toThrow(/name 必填/);
    expect(() => registerDeployAdapter({} as DeployAdapter)).toThrow(/name 必填/);
  });

  test("name 前后空白被裁掉：' foo ' 与 'foo' 是同一个键（配置手写空格不该导致找不到）", () => {
    registerDeployAdapter(fake(` ${NAME} `));
    expect(getDeployAdapter(NAME)).toBeDefined();
  });

  test("同名后注册覆盖先注册（单测替身 / 热换实现依赖此语义）", () => {
    const first = registerDeployAdapter(fake(NAME));
    const second = registerDeployAdapter(fake(NAME));
    expect(getDeployAdapter(NAME)).toBe(second);
    expect(getDeployAdapter(NAME)).not.toBe(first);
  });

  test("listDeployAdapters 含已注册名且有序；unregister 后消失", () => {
    registerDeployAdapter(fake(`${NAME}-2`));
    registerDeployAdapter(fake(NAME));
    const names = listDeployAdapters();
    expect(names).toContain(NAME);
    expect([...names].sort()).toEqual(names);
    expect(unregisterDeployAdapter(NAME)).toBe(true);
    expect(listDeployAdapters()).not.toContain(NAME);
    expect(unregisterDeployAdapter(NAME)).toBe(false); // 重复摘除：false 而非抛错
  });

  test("getDeployAdapter 的入参容错：null / undefined / 空串 → undefined（不炸编排入口）", () => {
    expect(getDeployAdapter(null)).toBeUndefined();
    expect(getDeployAdapter(undefined)).toBeUndefined();
    expect(getDeployAdapter("")).toBeUndefined();
  });
});
