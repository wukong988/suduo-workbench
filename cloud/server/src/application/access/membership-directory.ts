/**
 * 实时事件流的「我所在的项目」（技术设计 K4 / K5）：每条 `/v2/events` 连接持有请求人所在项目的集合，连接建立时从库里读；
 * 成员变动在事务提交后、推事件之前就地更新（`apply`），所以紧接着推出的事件已经按新的成员身份过滤。
 * 云端是单进程（compose 一个实例），进程内更新足够。同一个人的多条连接共用一份集合；没有连接时不留。
 */
export interface MembershipChange {
  projectId: string;
  userId: string;
  /** true = 成为成员；false = 不再是成员。 */
  member: boolean;
}

interface Entry {
  projects: Set<string>;
  refs: number;
  ready: Promise<void>;
  /** 正在从库里读时到来的变动：读完后按顺序补上（变动都在提交之后才到，补一遍结果总是对的）。 */
  pending: MembershipChange[] | null;
}

export interface MembershipHandle {
  /** 这个人当下所在的项目（随成员变动就地更新，不要自己缓存副本）。 */
  readonly projects: ReadonlySet<string>;
  release(): void;
}

export class ProjectMembershipDirectory {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly load: (userId: string) => Promise<Set<string>>) {}

  async acquire(userId: string): Promise<MembershipHandle> {
    let entry = this.entries.get(userId);
    if (entry === undefined) {
      const created: Entry = { projects: new Set(), refs: 0, ready: Promise.resolve(), pending: [] };
      created.ready = this.load(userId).then(
        (loaded) => {
          for (const projectId of loaded) created.projects.add(projectId);
          for (const change of created.pending ?? []) applyTo(created.projects, change);
          created.pending = null;
        },
        (error: unknown) => {
          if (this.entries.get(userId) === created) this.entries.delete(userId);
          throw error;
        },
      );
      this.entries.set(userId, created);
      entry = created;
    }
    const current = entry;
    current.refs += 1;
    try {
      await current.ready;
    } catch (error) {
      current.refs -= 1;
      throw error;
    }
    let released = false;
    return {
      projects: current.projects,
      release: () => {
        if (released) return;
        released = true;
        current.refs -= 1;
        if (current.refs <= 0 && this.entries.get(userId) === current) this.entries.delete(userId);
      },
    };
  }

  /** 成员变动已提交：更新这个人的集合（没有连接时什么都不做）。 */
  apply(change: MembershipChange): void {
    const entry = this.entries.get(change.userId);
    if (entry === undefined) return;
    if (entry.pending !== null) entry.pending.push(change);
    else applyTo(entry.projects, change);
  }
}

function applyTo(projects: Set<string>, change: MembershipChange): void {
  if (change.member) projects.add(change.projectId);
  else projects.delete(change.projectId);
}
