// nav.test.tsx — 插件独立菜单（owner：「把插件增加个菜单独立出来」）：
// ① SETTINGS_SECTIONS 含 plugins 且排在首位（左栏顺序即数组顺序）② NAV settings desc 同步含插件
// ③ 深链解析：#/plugins → 设置中心 plugins 分区；#/mcp 保留（老书签不 404，只显连接器）
// 纯逻辑断言（无 DOM），因 vitest include 仅收 .test.tsx 而用此扩展名。
import { describe, test, expect, vi, beforeEach } from "vitest";
import { NAV, SETTINGS_SECTIONS, isSettingsSection } from "./nav";

describe("nav：插件独立菜单", () => {
  test("SETTINGS_SECTIONS 含 plugins 且排在首位；mcp 保留为连接器语义（深链不 404）", () => {
    expect(SETTINGS_SECTIONS[0]?.id).toBe("plugins");
    expect(SETTINGS_SECTIONS[0]).toMatchObject({ label: "插件" });
    expect(SETTINGS_SECTIONS.map((s) => s.id)).toContain("mcp");
    expect(SETTINGS_SECTIONS.find((s) => s.id === "mcp")?.desc).toContain("连接器");
    expect(isSettingsSection("plugins")).toBe(true);
    expect(isSettingsSection("mcp")).toBe(true);
    expect(isSettingsSection("nonexistent")).toBe(false);
  });

  test("顶部 NAV settings 的 desc 含插件（⌘K 分区跳转/页头副标题共用 SETTINGS_SECTIONS）", () => {
    const settings = NAV.find((n) => n.id === "settings");
    expect(settings?.desc).toContain("插件");
  });

  test("PLAN-DEPLOY-CONFIG-UI：deploy 分区存在、label「发布配置」、紧跟 agents 之后（左栏顺序即数组顺序）", () => {
    const ids = SETTINGS_SECTIONS.map((s) => s.id);
    expect(ids).toContain("deploy");
    expect(isSettingsSection("deploy")).toBe(true);
    expect(SETTINGS_SECTIONS.find((s) => s.id === "deploy")).toMatchObject({ label: "发布配置" });
    expect(ids.indexOf("deploy")).toBe(ids.indexOf("agents") + 1);
  });

  test("顶部 NAV settings 的 desc 含发布配置（与 SETTINGS_SECTIONS 同步）", () => {
    const settings = NAV.find((n) => n.id === "settings");
    expect(settings?.desc).toContain("发布配置");
  });
});

describe("深链：#/plugins 与 #/mcp（stores/ui tabFromHash，模块加载时读 hash）", () => {
  beforeEach(() => vi.resetModules());

  test("#/plugins 解析为 tab=settings + sec=plugins", async () => {
    location.hash = "#/plugins";
    const { useUi } = await import("./stores/ui");
    expect(useUi.getState().tab).toBe("settings");
    expect(useUi.getState().settingsSec).toBe("plugins");
  });

  test("#/mcp 仍解析为 settings+mcp（老书签不 404，页内只剩连接器）", async () => {
    location.hash = "#/mcp";
    const { useUi } = await import("./stores/ui");
    expect(useUi.getState().tab).toBe("settings");
    expect(useUi.getState().settingsSec).toBe("mcp");
  });

  test("无 hash 落默认分区 plugins（左栏首项）", async () => {
    location.hash = "";
    const { useUi } = await import("./stores/ui");
    expect(useUi.getState().tab).toBe("board");
    expect(useUi.getState().settingsSec).toBe("plugins");
  });
});
