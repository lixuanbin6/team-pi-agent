// PinSuggest.test.tsx — FE-BE P2.3：pin 智能拆票 UI
// ① 建议卡渲染（后端锚 + 前端 N，alias/project 可编辑） ② 缺 id 确认被前端拦下（不发 confirm 请求）
// ③ 确认走两段协议第二段（confirm:true + 编辑后的 suggestion）→ onCreated 回调
import { describe, test, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { PinSuggestModal } from "./PinSuggest";
import { useConfigStore } from "../stores/config";

const apiMock = vi.fn();
vi.mock("../api", () => ({ api: (...args: unknown[]) => apiMock(...args), base: "/api" }));

const suggestion = {
  type: "fullstack",
  backend: { id: "", project: "hlk-service-core", alias: "工单状态契约与写接口", brief: "提供状态回写端点" },
  frontends: [
    { id: "", project: "hlk-touch-fe", alias: "看板认领交互", brief: "认领按钮+徽标" },
  ],
  reason: "后端出契约，触屏端消费",
};

beforeEach(() => {
  apiMock.mockReset();
  useConfigStore.setState({ ws: { current: "hlk-service-core", list: [{ name: "hlk-service-core", kind: "project" }, { name: "hlk-touch-fe", kind: "project" }] } });
});

async function openModal() {
  const onCreated = vi.fn();
  const view = render(<PinSuggestModal onClose={vi.fn()} onCreated={onCreated} onError={vi.fn()} />);
  fireEvent.change(screen.getByLabelText("需求描述"), { target: { value: "工单认领要多端同步" } });
  fireEvent.click(screen.getByRole("button", { name: "获取拆票建议" }));
  await vi.waitFor(() => expect(screen.getByLabelText("后端票云效子项号")).toBeInTheDocument());
  return { onCreated, ...view };
}

describe("PinSuggestModal（两段拆票协议）", () => {
  test("第一段：describe → suggestOnly 建议卡（后端锚+前端行，alias/project 可编辑）", async () => {
    apiMock.mockResolvedValue({ suggestOnly: true, suggestion, hint: "回填云效子项号后确认" });
    await openModal();
    expect(apiMock.mock.calls[0][0]).toBe("/pin");
    expect(apiMock.mock.calls[0][1]).toEqual({ describe: "工单认领要多端同步" }); // 第一段只带 describe，不建票
    expect(screen.getByLabelText("后端票云效子项号")).toBeInTheDocument();
    expect((screen.getByLabelText("后端票项目") as HTMLSelectElement).value).toBe("hlk-service-core");
    expect(screen.getByText("拆分理由：后端出契约，触屏端消费")).toBeInTheDocument();
    // 前端行 alias 可编辑
    fireEvent.change(screen.getByLabelText("前端票 1 别名"), { target: { value: "触屏看板认领" } });
    expect(screen.getByLabelText("前端票 1 别名")).toHaveValue("触屏看板认领");
  });

  test("缺云效子项号时确认被前端拦下（不发 confirm 请求）", async () => {
    apiMock.mockResolvedValue({ suggestOnly: true, suggestion });
    const { onCreated } = await openModal();
    fireEvent.click(screen.getByRole("button", { name: /确认建票/ }));
    expect(screen.getByRole("alert")).toHaveTextContent("缺云效子项号");
    expect(apiMock).toHaveBeenCalledTimes(1); // 只有第一段
    expect(onCreated).not.toHaveBeenCalled();
  });

  test("第二段：回填 id 后 confirm:true + 编辑后的 suggestion → onCreated", async () => {
    apiMock.mockResolvedValueOnce({ suggestOnly: true, suggestion });
    apiMock.mockResolvedValueOnce({ ok: true, created: ["HLKCRM-5001", "HLKCRM-5002"], anchor: "HLKCRM-5001" });
    const { onCreated } = await openModal();
    fireEvent.change(screen.getByLabelText("后端票云效子项号"), { target: { value: "HLKCRM-5001" } });
    fireEvent.change(screen.getByLabelText("前端票 1 云效子项号"), { target: { value: "HLKCRM-5002" } });
    fireEvent.click(screen.getByRole("button", { name: /确认建票/ }));
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalledWith({ created: ["HLKCRM-5001", "HLKCRM-5002"], anchor: "HLKCRM-5001" }));
    expect(apiMock.mock.calls[1][0]).toBe("/pin");
    expect(apiMock.mock.calls[1][1].confirm).toBe(true);
    expect(apiMock.mock.calls[1][1].suggestion.backend.id).toBe("HLKCRM-5001");
    expect(apiMock.mock.calls[1][1].suggestion.frontends[0].alias).toBe("看板认领交互"); // 未改动的字段原样回传
  });

  test("建议带 consumers 消费端时展示在锚行，并随确认原样回传（批次 3 任务 3.2）", async () => {
    apiMock.mockResolvedValue({ suggestOnly: true, suggestion: { ...suggestion, backend: { ...suggestion.backend, consumers: ["hlk-touch-fe"] } } });
    await openModal();
    expect(screen.getByTitle("消费端：哪些前端项目消费本票契约（确认后随票落盘）")).toHaveTextContent("→ 消费端：hlk-touch-fe");
    fireEvent.change(screen.getByLabelText("后端票云效子项号"), { target: { value: "HLKCRM-5001" } });
    fireEvent.change(screen.getByLabelText("前端票 1 云效子项号"), { target: { value: "HLKCRM-5002" } });
    fireEvent.click(screen.getByRole("button", { name: /确认建票/ }));
    await vi.waitFor(() => expect(apiMock.mock.calls[1]).toBeTruthy());
    expect(apiMock.mock.calls[1][1].suggestion.backend.consumers).toEqual(["hlk-touch-fe"]); // 编辑后的 draft 原样带回
  });
});
