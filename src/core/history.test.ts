// history.test.ts — CU-1 #1：多段会话 key（wecom:频道:chatId:role）的历史文件名拆解不再撞车。
// 此前按第一个冒号拆 key，四段 key 会让所有频道/群聊的瘦历史落到同一批文件（互相覆盖）。
// 同批修复：文件名清洗正则曾写坏（CJK 未保留，同长度中文名折叠后全部撞名——不同频道互开对方
// sessionFile 串历史）。现清洗规则单射：保留字母数字/_/-/CJK；存量文件全 ASCII 名，零迁移影响。
import { describe, expect, test } from "bun:test";
import { histFile } from "./history";

const base = (p: string) => p.split("/").pop()!; // 只看文件名段，不依赖 HIST_DIR 具体值

describe("histFile：多段 key 末段=角色，其余整段=ticket", () => {
  test("四段 key：不同 chatId 落不同文件，不互相覆盖", () => {
    const ga = base(histFile("wecom:测试频道:ga:assistant", 2));
    const gb = base(histFile("wecom:测试频道:gb:assistant", 2));
    const uc = base(histFile("wecom:测试频道:uc:assistant", 2));
    expect(ga).toBe("wecom_测试频道_ga__assistant__2.json");
    expect(gb).toBe("wecom_测试频道_gb__assistant__2.json");
    expect(uc).toBe("wecom_测试频道_uc__assistant__2.json");
    expect(new Set([ga, gb, uc]).size).toBe(3);
  });
  test("同长度中文名频道不再折叠撞名（CU-1 根因回归）", () => {
    const a = base(histFile("wecom:测试频道:u1:assistant", 1));
    const b = base(histFile("wecom:空闲频道:u1:assistant", 1));
    expect(a).toBe("wecom_测试频道_u1__assistant__1.json");
    expect(b).toBe("wecom_空闲频道_u1__assistant__1.json");
    expect(a).not.toBe(b);
  });
  test("两段 key（普通工单）拆解行为不变", () => {
    expect(base(histFile("TEST-1:developer", 3))).toBe("TEST-1__developer__3.json");
  });
});
