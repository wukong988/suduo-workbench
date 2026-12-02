import type { DraftAttachment } from "../components/Composer.js";

/**
 * 会话输入框的草稿（按会话分开）：切到别的会话、再切回来，没发出去的字、传好的附件和选中的技能都还在
 * （未保存输入不丢，ADR-0004 红线）。会话区按会话 id 重挂，草稿不能只放在组件里。
 *
 * 同排队消息一样只承诺当前标签页：进 sessionStorage，刷新还在、关页即失效，不外发（queue.ts）；
 * sessionStorage 不可用时退化为本页内存。
 */
export interface ComposerDraft {
  text: string;
  attachments: DraftAttachment[];
  /** 选中的技能路径；没选为 ""。 */
  skillPath: string;
}

const STORAGE_KEY_PREFIX = "suduo.composer.draft.";
const memory = new Map<string, ComposerDraft>();

function isEmpty(draft: ComposerDraft): boolean {
  return draft.text === "" && draft.attachments.length === 0 && draft.skillPath === "";
}

/** 本页内存里那份最新（写存储可能失败）；刷新后内存为空，再从 sessionStorage 取。 */
export function loadComposerDraft(sessionId: string, storage: Pick<Storage, "getItem"> | null = defaultStorage()): ComposerDraft | null {
  const inMemory = memory.get(sessionId);
  if (inMemory !== undefined || storage === null) {
    return inMemory ?? null;
  }
  try {
    const raw = storage.getItem(STORAGE_KEY_PREFIX + sessionId);
    if (raw === null) return null;
    const stored = JSON.parse(raw) as Partial<ComposerDraft> | null;
    const draft: ComposerDraft = {
      text: typeof stored?.text === "string" ? stored.text : "",
      attachments: Array.isArray(stored?.attachments)
        ? stored.attachments.filter((item): item is DraftAttachment => typeof item?.id === "string")
        : [],
      skillPath: typeof stored?.skillPath === "string" ? stored.skillPath : "",
    };
    return isEmpty(draft) ? null : draft;
  } catch {
    return null;
  }
}

export function saveComposerDraft(
  sessionId: string,
  draft: ComposerDraft,
  storage: Pick<Storage, "setItem" | "removeItem"> | null = defaultStorage(),
): void {
  if (isEmpty(draft)) memory.delete(sessionId);
  else memory.set(sessionId, draft);
  if (storage === null) return;
  try {
    if (isEmpty(draft)) storage.removeItem(STORAGE_KEY_PREFIX + sessionId);
    else storage.setItem(STORAGE_KEY_PREFIX + sessionId, JSON.stringify(draft));
  } catch {
    // 配额满 / 隐私模式：内存里那份还在，本页内切换照样不丢。
  }
}

/**
 * 发出去之后从草稿里去掉发出的那一份：发送结果回来时输入框可能已经切走（组件已卸载，改不到它的状态），
 * 直接改存下的草稿，切回来才不会再看到一遍已发的字。规则同输入框——字没改过才清，附件只去掉发出的那几个。
 */
export function settleSentDraft(sessionId: string, sent: { text: string; attachmentIds: ReadonlySet<string>; skillPath: string }): void {
  const draft = loadComposerDraft(sessionId);
  if (draft === null) return;
  saveComposerDraft(sessionId, {
    text: draft.text === sent.text ? "" : draft.text,
    attachments: draft.attachments.filter((item) => !sent.attachmentIds.has(item.id)),
    skillPath: draft.skillPath === sent.skillPath ? "" : draft.skillPath,
  });
}

/** 测试用：清空全部草稿（内存与 sessionStorage 里的）。 */
export function resetComposerDrafts(storage: Storage | null = defaultStorage()): void {
  memory.clear();
  if (storage === null) return;
  try {
    for (const key of Object.keys(storage)) {
      if (key.startsWith(STORAGE_KEY_PREFIX)) storage.removeItem(key);
    }
  } catch {
    // 同上：存储不可用就只清内存。
  }
}

function defaultStorage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}
