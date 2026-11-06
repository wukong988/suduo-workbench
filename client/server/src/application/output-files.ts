import { messagesFor } from "../i18n/messages/index.js";
import type { SessionRecord } from "../infrastructure/db/repositories/session-repository.js";
import { ensureSuDuoDir } from "../infrastructure/workspace/suduo-dir.js";

/**
 * 生成给人看的文件放哪（会话回答里生成文件与项目外路径可点击）：开场说明最后追加一条「放工作目录下的 `.suduo/out/`」。
 * 房间任务（只读、回答在房间里显示，路径点不开）不加。
 */
export function withOutputFilesRule(instructions: string | undefined, session: Pick<SessionRecord, "kind" | "locale">): string | undefined {
  if (session.kind === "room_task") return instructions;
  const rule = messagesFor(session.locale).prompt.outputFiles;
  return instructions === undefined || instructions.trim() === "" ? rule : `${instructions}\n\n${rule}`;
}

/**
 * 新建线程前确保工作目录下有 `.suduo/`（带忽略全部内容的 .gitignore）：Agent 自己建 `.suduo/out/` 时，
 * 里面的文件也不进 git。失败（目录不可写、`.suduo` 指到项目外）只记一行日志，不影响开会话。
 */
export async function prepareOutputDir(root: string, session: Pick<SessionRecord, "id" | "kind">): Promise<void> {
  if (session.kind === "room_task") return;
  try {
    await ensureSuDuoDir(root);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "workspace.output_dir_prepare_failed",
        sessionId: session.id,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}
