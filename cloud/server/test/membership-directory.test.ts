import { describe, expect, it, vi } from "vitest";
import { ProjectMembershipDirectory } from "../src/application/access/membership-directory.js";

/** 实时事件流的成员集合（技术设计 K4）：读库与成员变动交错时结果总是对的；同一人的多条连接共用一份；没有连接时不留。 */
describe("ProjectMembershipDirectory", () => {
  it("读库期间到来的变动读完后补上；同一人的多条连接共用一份、就地更新；都释放后不留", async () => {
    let finishLoad: (projects: Set<string>) => void = () => undefined;
    const load = vi.fn(
      () =>
        new Promise<Set<string>>((resolve) => {
          finishLoad = resolve;
        }),
    );
    const directory = new ProjectMembershipDirectory(load);
    const pending = directory.acquire("u1");
    // 变动都在提交之后才到：读库可能读到提交前或提交后的状态，补一遍都对。
    directory.apply({ projectId: "p2", userId: "u1", member: true });
    directory.apply({ projectId: "p1", userId: "u1", member: false });
    finishLoad(new Set(["p1"]));
    const first = await pending;
    expect([...first.projects]).toEqual(["p2"]);

    const second = await directory.acquire("u1");
    expect(load).toHaveBeenCalledTimes(1);
    expect(second.projects).toBe(first.projects);
    directory.apply({ projectId: "p3", userId: "u1", member: true });
    directory.apply({ projectId: "p9", userId: "someone-else", member: true });
    expect([...first.projects].sort()).toEqual(["p2", "p3"]);

    first.release();
    first.release();
    expect(second.projects.has("p3")).toBe(true);
    second.release();
    load.mockResolvedValueOnce(new Set(["p7"]));
    const third = await directory.acquire("u1");
    expect(load).toHaveBeenCalledTimes(2);
    expect([...third.projects]).toEqual(["p7"]);
    third.release();
  });

  it("读库失败：照常报错，不留半截，下次重新读", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("database down")).mockResolvedValueOnce(new Set(["p1"]));
    const directory = new ProjectMembershipDirectory(load);
    await expect(directory.acquire("u1")).rejects.toThrow("database down");
    const handle = await directory.acquire("u1");
    expect([...handle.projects]).toEqual(["p1"]);
    handle.release();
  });
});
