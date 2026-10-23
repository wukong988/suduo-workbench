// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client.js";
import { reportFailure } from "../src/feedback/report.js";
import { useSessionListOrder, type ListOrder } from "../src/features/sessions/session-order.js";

vi.mock("../src/feedback/report.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  reportFailure: vi.fn(),
}));

/** 会话列表拖动排序：会话页的顺序读写——先改界面，按先后一条条写；写不进去提示并按本机服务重读（R9，复核 L2、L3）。 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.mocked(reportFailure).mockClear();
});

/** 写一次，再等查询缓存把变化通知出来（TanStack Query 用 setTimeout 0 批量通知）。 */
async function write(state: { write: ReturnType<typeof useSessionListOrder>["write"] }, container: string | undefined, keys: string[]) {
  await act(async () => state.write(container, keys));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

async function mount(projectId: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const state: { order: ListOrder; ready: boolean; write: ReturnType<typeof useSessionListOrder>["write"] } = { order: new Map(), ready: false, write: async () => undefined };
  function Probe() {
    const result = useSessionListOrder(projectId, "顺序没保存上");
    state.order = result.order;
    state.ready = result.ready;
    state.write = result.write;
    return null;
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root?.render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  return { state, queryClient };
}

/** 有状态的假本机服务：写成了才改；失败的那次不改。 */
function fakeServer(initial: Array<{ container: string; items: string[] }>) {
  const stored = new Map(initial.map((entry) => [entry.container, entry.items]));
  const list = vi.spyOn(api, "listSessionListOrder").mockImplementation(async () => ({ items: [...stored].map(([container, items]) => ({ container, items })) }));
  const put = vi.spyOn(api, "putSessionListOrder").mockImplementation(async (input) => {
    stored.set(input.container, input.items);
    return { container: input.container, items: input.items };
  });
  const clear = vi.spyOn(api, "clearSessionListOrder").mockImplementation(async (_projectId, container) => {
    if (container === undefined) stored.clear();
    else stored.delete(container);
  });
  return { stored, list, put, clear };
}

describe("会话页的顺序读写", () => {
  it("读到之前 ready 为 false；拖动先改缓存再写；写失败提示「顺序没保存上」并按本机服务重读，别的处不受影响", async () => {
    const server = fakeServer([
      { container: "groups", items: ["general", "requirement:r1"] },
      { container: "group:general", items: ["session:b", "session:a"] },
    ]);
    let release: () => void = () => undefined;
    server.list.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve({ items: [...server.stored].map(([container, items]) => ({ container, items })) }))),
    );
    const { state } = await mount("p1");
    expect(state.ready).toBe(false);
    await act(async () => release());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(state.ready).toBe(true);
    expect(server.list).toHaveBeenCalledWith("p1", expect.anything());
    expect(state.order.get("groups")).toEqual(["general", "requirement:r1"]);

    await write(state, "groups", ["requirement:r1", "general"]);
    expect(server.put).toHaveBeenCalledWith({ projectId: "p1", container: "groups", items: ["requirement:r1", "general"] });
    expect(state.order.get("groups")).toEqual(["requirement:r1", "general"]);

    server.put.mockRejectedValueOnce(new Error("offline"));
    await write(state, "group:general", ["session:a", "session:b"]);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    // 按本机服务的真值重读：这一处是写之前的；别的处（刚写好的组这一层）不动。
    expect(state.order.get("group:general")).toEqual(["session:b", "session:a"]);
    expect(state.order.get("groups")).toEqual(["requirement:r1", "general"]);
    expect(reportFailure).toHaveBeenCalledWith(expect.any(Error), { surface: "action", title: "顺序没保存上" });
  });

  it("连着写：按先后一条条发，后一次等前一次回来；前一次失败不挡后一次", async () => {
    const server = fakeServer([]);
    const events: string[] = [];
    let finishFirst: () => void = () => undefined;
    server.put.mockImplementationOnce(
      (input) =>
        new Promise((resolve, reject) => {
          events.push(`start ${input.items.join(",")}`);
          finishFirst = () => {
            events.push("fail first");
            reject(new Error("offline"));
          };
        }),
    );
    server.put.mockImplementationOnce(async (input) => {
      events.push(`start ${input.items.join(",")}`);
      server.stored.set(input.container, input.items);
      return { container: input.container, items: input.items };
    });
    const { state } = await mount("p1");
    let first: Promise<void> = Promise.resolve();
    let second: Promise<void> = Promise.resolve();
    await act(async () => {
      first = state.write("groups", ["a", "b"]);
      second = state.write("groups", ["b", "a"]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(events).toEqual(["start a,b"]);
    await act(async () => {
      finishFirst();
      await first;
      await second;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(events).toEqual(["start a,b", "fail first", "start b,a"]);
    expect(server.stored.get("groups")).toEqual(["b", "a"]);
    expect(state.order.get("groups")).toEqual(["b", "a"]);
  });

  it("恢复默认：组内只清这一处，全部清掉整个项目；失败时按本机服务重读", async () => {
    const server = fakeServer([
      { container: "groups", items: ["general"] },
      { container: "group:general", items: ["session:b", "session:a"] },
    ]);
    const { state } = await mount("p1");

    await write(state, "group:general", []);
    expect(server.clear).toHaveBeenCalledWith("p1", "group:general");
    expect([...state.order.keys()]).toEqual(["groups"]);

    server.clear.mockRejectedValueOnce(new Error("offline"));
    await write(state, undefined, []);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(server.clear).toHaveBeenLastCalledWith("p1", undefined);
    expect([...state.order.keys()]).toEqual(["groups"]);
    expect(reportFailure).toHaveBeenCalledTimes(1);

    await write(state, undefined, []);
    expect(state.order.size).toBe(0);
  });
});
