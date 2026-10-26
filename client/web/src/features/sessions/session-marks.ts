import type {
  ListSessionMarksResponse,
  SessionMarkDto,
  SessionMarkKind,
  UpdateSessionMarkRequest,
  UpdateSessionMarkResponse,
} from "@suduo/client-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { api } from "../../api/client.js";
import { reportFailure } from "../../feedback/report.js";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { freshDoneClears, sessionMarkKeys, sessionMarksQuery, toSessionMarks } from "./session-list.js";

/**
 * 已经提示过的「已完成被自动取消」（会话列表标记与备注卡片 4.7）：同一次只提示一回，换页面、整页刷新回来也不重复（复核 L1）。
 * 记在浏览器里，只留最近的一些（键里带取消时间，过了提示窗口的用不着）。
 */
const ANNOUNCED_KEY = "suduo.sessions.doneClearsAnnounced";
const ANNOUNCED_MAX = 200;
const announcedDoneClears = new Set<string>(readAnnounced());

function readAnnounced(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(ANNOUNCED_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function rememberAnnounced(key: string): void {
  announcedDoneClears.add(key);
  try {
    window.localStorage.setItem(ANNOUNCED_KEY, JSON.stringify([...announcedDoneClears].slice(-ANNOUNCED_MAX)));
  } catch {
    // 记不住只是可能多提示一次。
  }
}

/**
 * 会话页用的标记与备注（会话列表标记与备注卡片）：从本机服务取（照列表一样轮询）；改的时候先改界面，失败只撤这一条并提示。
 * 以最后一次保存为准，不比对版本（ADR-0004，R11；备注被别处改过时由接口带回那一版，卡片里告知）。
 * - 标成已完成：提示「已把 … 标为已完成」，可撤销（回到原来的标记，4.5）。
 * - 本机服务因为你又在里面干活自动取消了已完成：提示一次，可撤销（4.7）。nameOf 给提示里的名字；当前列表里没有它（别的项目的）返回 null，不提示。
 * - 同一条连着改几次：只认最后一次的结果（复核 L4），前面的回来不改界面、失败也不回滚。
 */
export function useSessionMarks(nameOf: (mark: SessionMarkDto) => string | null) {
  const text = useT().conversation.page;
  const queryClient = useQueryClient();
  const query = useQuery(sessionMarksQuery());
  const marks = useMemo(() => toSessionMarks(query.data?.items), [query.data]);
  const sequence = useRef(new Map<string, number>());

  const update = async (kind: SessionMarkKind, targetId: string, change: UpdateSessionMarkRequest, name: string): Promise<UpdateSessionMarkResponse | null> => {
    // 先停掉路上的查询，免得它回来盖掉乐观数据。
    await queryClient.cancelQueries({ queryKey: sessionMarkKeys.list });
    const previous = queryClient.getQueryData<ListSessionMarksResponse>(sessionMarkKeys.list)?.items.find(
      (entry) => entry.kind === kind && entry.targetId === targetId,
    );
    const withEntry = (entry: SessionMarkDto | null | undefined) =>
      queryClient.setQueryData<ListSessionMarksResponse>(sessionMarkKeys.list, (current) => {
        const rest = (current?.items ?? []).filter((item) => item.kind !== kind || item.targetId !== targetId);
        return { items: entry == null ? rest : [entry, ...rest] };
      });
    const key = `${kind}:${targetId}`;
    const mine = (sequence.current.get(key) ?? 0) + 1;
    sequence.current.set(key, mine);
    const latest = () => sequence.current.get(key) === mine;
    withEntry(optimistic(previous, kind, targetId, change, Date.now()));
    try {
      const response = await api.updateSessionMark(kind, targetId, change);
      if (latest()) withEntry(response.item);
      if (change.mark === "done" && previous?.mark !== "done") {
        const before = previous?.mark ?? null;
        showMessage(text.markedDone(name), "success", {
          action: { label: text.undo, onClick: () => void update(kind, targetId, { mark: before }, name) },
        });
      }
      return response;
    } catch (cause) {
      // 后面还有改动在路上时不回滚（回滚会连后面那次一起撤掉）；最后由重读按本机服务的真值为准。
      if (latest()) withEntry(previous);
      reportFailure(cause, { surface: "action", title: change.note === undefined ? text.markFailed : text.noteFailed });
      return null;
    } finally {
      if (latest()) void queryClient.invalidateQueries({ queryKey: sessionMarkKeys.list });
    }
  };

  // 名字取提示那一刻的列表（列表比标记晚到时也用最新的）。
  const nameRef = useRef(nameOf);
  nameRef.current = nameOf;
  const updateRef = useRef(update);
  updateRef.current = update;
  useEffect(() => {
    const items = query.data?.items;
    if (items === undefined) return;
    for (const { key, mark } of freshDoneClears(items, announcedDoneClears, Date.now())) {
      rememberAnnounced(key);
      const name = nameRef.current(mark);
      if (name === null) continue;
      showMessage(text.doneCleared(name), "info", {
        action: { label: text.undo, onClick: () => void updateRef.current(mark.kind, mark.targetId, { mark: "done" }, name) },
      });
    }
  }, [query.data, text]);

  // 读到了（成功或失败）：列表据此决定什么时候展开打开的会话所在的折叠（复核 M1）。
  return { marks, update, ready: !query.isPending };
}

/** 改完之后大概的样子（等本机服务回来再换成真值）：规则同本机服务（标记换了才换时间、只有空白的备注 = 删掉）。 */
function optimistic(
  previous: SessionMarkDto | undefined,
  kind: SessionMarkKind,
  targetId: string,
  change: UpdateSessionMarkRequest,
  now: number,
): SessionMarkDto {
  const base: SessionMarkDto = previous ?? { kind, targetId, mark: null, markedAt: null, note: null, noteUpdatedAt: null, doneClearedAt: null };
  const mark = change.mark === undefined ? base.mark : change.mark;
  const note = change.note === undefined ? base.note : change.note === null || change.note.trim() === "" ? null : change.note.trimEnd();
  return {
    ...base,
    mark,
    markedAt: mark === null ? null : mark === base.mark ? base.markedAt : now,
    note,
    noteUpdatedAt: note === null ? null : note === base.note ? base.noteUpdatedAt : now,
    doneClearedAt: change.mark === undefined ? base.doneClearedAt : null,
  };
}
