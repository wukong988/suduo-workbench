import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProjectDto, RequirementsEventDto, RoomEventDto } from "@suduo/cloud-contracts";
import {
  addMember,
  createProject,
  createRequirement,
  createUser,
  defaultRoom,
  registerAgent,
  sendMessage,
  setupRoomsTest,
  type RoomsTestContext,
  type TestUser,
} from "./rooms-test-support.js";

/**
 * 实时事件按连接的成员身份过滤（项目成员与角色，技术设计 K4 / K5 与第五节云端 ⑥）：
 * 带项目的事件只推给这个项目的成员；不带项目的（在线状态）照发；补发（Last-Event-ID）同样过滤；
 * 成员变动即时生效，`project.members_changed` 推给项目成员与当事人。用真实的 HTTP 连接读 SSE 流。
 */

let context: RoomsTestContext;
let baseUrl: string;

beforeAll(async () => {
  context = await setupRoomsTest({ name: "members_realtime" });
  await context.server.listen({ host: "127.0.0.1", port: 0 });
  baseUrl = `http://127.0.0.1:${String((context.server.server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  await context?.close();
});

interface Frame {
  event: string;
  id: string | null;
  data: unknown;
}

/** 一条 `/v2/events` 连接：后台读帧，按条件等待。 */
class EventStream {
  readonly frames: Frame[] = [];
  private readonly waiters = new Set<() => void>();
  private readonly abort = new AbortController();

  private constructor() {}

  static async open(user: TestUser, options: { lastEventId?: number; epoch?: string } = {}): Promise<EventStream> {
    const stream = new EventStream();
    const query = options.epoch === undefined ? "" : `?epoch=${encodeURIComponent(options.epoch)}`;
    const response = await fetch(`${baseUrl}/v2/events${query}`, {
      headers: {
        authorization: user.headers.authorization,
        ...(options.lastEventId === undefined ? {} : { "last-event-id": String(options.lastEventId) }),
      },
      signal: stream.abort.signal,
    });
    expect(response.status).toBe(200);
    void stream.pump(response.body!.getReader());
    await stream.waitFor((frame) => frame.event === "ready");
    return stream;
  }

  get epoch(): string {
    const ready = this.frames.find((frame) => frame.event === "ready");
    return (ready?.data as { epoch: string }).epoch;
  }

  requirementEvents(): RequirementsEventDto[] {
    return this.frames.filter((frame) => frame.event === "message").map((frame) => frame.data as RequirementsEventDto);
  }

  roomEvents(): RoomEventDto[] {
    return this.frames.filter((frame) => frame.event === "room").map((frame) => frame.data as RoomEventDto);
  }

  async waitFor(predicate: (frame: Frame) => boolean, timeoutMs = 5_000): Promise<Frame> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.frames.find(predicate);
      if (found !== undefined) return found;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for a frame; got ${JSON.stringify(this.frames.map((frame) => frame.event))}`);
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, remaining);
        this.waiters.add(wake);
      });
    }
  }

  close(): void {
    this.abort.abort();
  }

  private async pump(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const frame = parseFrame(block);
          if (frame !== null) {
            this.frames.push(frame);
            for (const wake of [...this.waiters]) wake();
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // 关闭连接（abort）时读取报错：忽略。
    }
  }
}

function parseFrame(block: string): Frame | null {
  let event = "message";
  let id: string | null = null;
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith(":") || line.startsWith("retry:")) continue;
    if (line.startsWith("event: ")) event = line.slice("event: ".length);
    else if (line.startsWith("id: ")) id = line.slice("id: ".length);
    else if (line.startsWith("data: ")) data.push(line.slice("data: ".length));
  }
  if (data.length === 0) return null;
  return { event, id, data: JSON.parse(data.join("\n")) as unknown };
}

/** 收尾标记：新登记一个 Agent（在线状态事件不带项目，所有连接都收到），等每条连接都收到它，之前的事件就都到了。 */
async function settle(...streams: EventStream[]): Promise<void> {
  const marker = await createUser(context, "收尾标记");
  const agent = await registerAgent(context, marker);
  for (const stream of streams) {
    await stream.waitFor((frame) => frame.event === "room" && (frame.data as RoomEventDto).type === "agent.presence" && (frame.data as RoomEventDto).agent?.id === agent.id);
  }
}

function projectIdsOf(events: ReadonlyArray<{ projectId: string | null }>): Array<string | null> {
  return [...new Set(events.map((event) => event.projectId))];
}

interface TwoProjects {
  alice: TestUser;
  bob: TestUser;
  carol: TestUser;
  projectA: ProjectDto;
  projectB: ProjectDto;
}

/** A：alice 管理员、bob 成员；B：carol 管理员。 */
async function twoProjects(label: string): Promise<TwoProjects> {
  const alice = await createUser(context, `${label}甲`);
  const bob = await createUser(context, `${label}乙`);
  const carol = await createUser(context, `${label}丙`);
  const projectA = await createProject(context, alice, `${label} A`, [bob]);
  const projectB = await createProject(context, carol, `${label} B`);
  return { alice, bob, carol, projectA, projectB };
}

describe("实时事件按成员身份过滤（K5）", () => {
  it("需求事件、房间事件只推给项目成员；在线状态（不带项目）照发", async () => {
    const { alice, bob, carol, projectA, projectB } = await twoProjects("过滤");
    const roomA = await defaultRoom(context, alice, projectA.id);
    const roomB = await defaultRoom(context, carol, projectB.id);
    const bobStream = await EventStream.open(bob);
    const carolStream = await EventStream.open(carol);
    try {
      await createRequirement(context, alice, projectA.id, { title: "A 的需求" });
      await createRequirement(context, carol, projectB.id, { title: "B 的需求" });
      await sendMessage(context, alice, roomA.id, { body: "A 的消息" });
      await sendMessage(context, carol, roomB.id, { body: "B 的消息" });
      await settle(bobStream, carolStream);

      expect(projectIdsOf(bobStream.requirementEvents())).toEqual([projectA.id]);
      expect(projectIdsOf(carolStream.requirementEvents())).toEqual([projectB.id]);
      const roomProjects = (stream: EventStream) => projectIdsOf(stream.roomEvents().filter((event) => event.projectId !== null));
      expect(roomProjects(bobStream)).toEqual([projectA.id]);
      expect(roomProjects(carolStream)).toEqual([projectB.id]);
      expect(bobStream.roomEvents().some((event) => event.type === "room.message" && event.message?.body === "A 的消息")).toBe(true);
      expect(carolStream.roomEvents().some((event) => event.type === "room.message" && event.message?.body === "B 的消息")).toBe(true);
    } finally {
      bobStream.close();
      carolStream.close();
    }
  });

  it("补发（Last-Event-ID + epoch）同样过滤：断线期间别的项目的房间事件补不过来", async () => {
    const { alice, carol, projectA, projectB } = await twoProjects("补发");
    const roomA = await defaultRoom(context, alice, projectA.id);
    const roomB = await defaultRoom(context, carol, projectB.id);
    const first = await EventStream.open(carol);
    const epoch = first.epoch;
    first.close();
    const lastEventId = context.rooms.realtime.eventsAfter(0).at(-1)?.id ?? 0;
    await sendMessage(context, alice, roomA.id, { body: "断线时 A 的消息" });
    await sendMessage(context, carol, roomB.id, { body: "断线时 B 的消息" });

    const resumed = await EventStream.open(carol, { lastEventId, epoch });
    try {
      await settle(resumed);
      const replayed = resumed.roomEvents().filter((event) => event.type === "room.message").map((event) => event.message?.body);
      expect(replayed).toEqual(["断线时 B 的消息"]);
      expect(projectIdsOf(resumed.roomEvents().filter((event) => event.projectId !== null))).toEqual([projectB.id]);
    } finally {
      resumed.close();
    }
  });

  it("成员变动即时生效：加入后马上收到这个项目的事件；移出后马上收不到；project.members_changed 推给成员与当事人", async () => {
    const { alice, bob, carol, projectA, projectB } = await twoProjects("变动");
    const roomA = await defaultRoom(context, alice, projectA.id);
    const bobStream = await EventStream.open(bob);
    const carolStream = await EventStream.open(carol);
    const membersChanged = (stream: EventStream) =>
      stream.requirementEvents().filter((event) => event.type === "project.members_changed").map((event) => [event.projectId, event.userId]);
    try {
      // 加入：当事人与已有成员都收到成员变动；之后的需求事件、房间事件当事人都收到。
      await addMember(context, alice, projectA.id, carol);
      await createRequirement(context, alice, projectA.id, { title: "加入后的需求" });
      await sendMessage(context, alice, roomA.id, { body: "加入后的消息" });
      await settle(bobStream, carolStream);
      expect(membersChanged(carolStream)).toEqual([[projectA.id, carol.id]]);
      expect(membersChanged(bobStream)).toEqual([[projectA.id, carol.id]]);
      expect(carolStream.requirementEvents().some((event) => event.type === "requirement.changed" && event.projectId === projectA.id)).toBe(true);
      expect(carolStream.roomEvents().some((event) => event.type === "room.message" && event.message?.body === "加入后的消息")).toBe(true);

      // 改角色：成员变动照推。
      const roleChange = await context.server.inject({
        method: "PATCH",
        url: `/v2/projects/${projectA.id}/members/${carol.id}`,
        headers: alice.headers,
        payload: { role: "admin" },
      });
      expect(roleChange.statusCode).toBe(200);
      await settle(bobStream, carolStream);
      expect(membersChanged(carolStream)).toHaveLength(2);
      expect(membersChanged(bobStream)).toHaveLength(2);

      // 移出：当事人收到最后这一条成员变动，之后这个项目的事件一概收不到；别的项目照常。
      const removed = await context.server.inject({
        method: "DELETE",
        url: `/v2/projects/${projectA.id}/members/${carol.id}`,
        headers: alice.headers,
      });
      expect(removed.statusCode).toBe(204);
      const removalIndex = carolStream.frames.length;
      await carolStream.waitFor((frame) => frame.event === "message" && (frame.data as RequirementsEventDto).type === "project.members_changed" && carolStream.frames.indexOf(frame) >= removalIndex);
      await createRequirement(context, alice, projectA.id, { title: "移出后的需求" });
      await sendMessage(context, alice, roomA.id, { body: "移出后的消息" });
      await createRequirement(context, carol, projectB.id, { title: "自己项目的需求" });
      await settle(bobStream, carolStream);
      const afterRemoval = carolStream.frames.slice(removalIndex + 1);
      const leaked = afterRemoval.filter((frame) => (frame.data as { projectId?: string | null }).projectId === projectA.id);
      expect(leaked).toEqual([]);
      expect(afterRemoval.some((frame) => frame.event === "message" && (frame.data as RequirementsEventDto).projectId === projectB.id)).toBe(true);
      expect(membersChanged(carolStream)).toEqual([
        [projectA.id, carol.id],
        [projectA.id, carol.id],
        [projectA.id, carol.id],
      ]);
      expect(bobStream.roomEvents().some((event) => event.type === "room.message" && event.message?.body === "移出后的消息")).toBe(true);
    } finally {
      bobStream.close();
      carolStream.close();
    }
  });

  it("用大写的项目 id、成员 id 移出：成员集合照样更新，之后这个项目的事件收不到", async () => {
    const { alice, bob, projectA } = await twoProjects("大写");
    const roomA = await defaultRoom(context, alice, projectA.id);
    const bobStream = await EventStream.open(bob);
    try {
      const removed = await context.server.inject({
        method: "DELETE",
        url: `/v2/projects/${projectA.id.toUpperCase()}/members/${bob.id.toUpperCase()}`,
        headers: alice.headers,
      });
      expect(removed.statusCode).toBe(204);
      await sendMessage(context, alice, roomA.id, { body: "移出后的秘密" });
      await createRequirement(context, alice, projectA.id, { title: "移出后的需求" });
      await settle(bobStream);
      expect(bobStream.requirementEvents().map((event) => [event.type, event.projectId, event.userId])).toEqual([["project.members_changed", projectA.id, bob.id]]);
      expect(bobStream.roomEvents().some((event) => event.projectId === projectA.id)).toBe(false);
    } finally {
      bobStream.close();
    }
  });

  it("新建项目：创建者马上收到这个项目的事件（不用重连）；别人收不到", async () => {
    const creator = await createUser(context, "新建者");
    const other = await createUser(context, "旁人");
    const creatorStream = await EventStream.open(creator);
    const otherStream = await EventStream.open(other);
    try {
      const project = await createProject(context, creator, "刚建的项目");
      await createRequirement(context, creator, project.id, { title: "刚建项目的需求" });
      await settle(creatorStream, otherStream);
      expect(creatorStream.requirementEvents().map((event) => [event.type, event.projectId])).toEqual([
        ["project.members_changed", project.id],
        ["project.changed", project.id],
        ["requirement.changed", project.id],
      ]);
      expect(otherStream.requirementEvents()).toEqual([]);
    } finally {
      creatorStream.close();
      otherStream.close();
    }
  });
});
