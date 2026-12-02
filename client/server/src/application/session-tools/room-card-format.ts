import { randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Locale } from "@suduo/client-contracts";
import {
  agentKindName,
  type RoomShareCardDto,
  type RoomShareCardExcerptContent,
  type RoomShareCardRoundsContent,
} from "@suduo/cloud-contracts";
import { messagesFor } from "../../i18n/messages/index.js";
import {
  SUDUO_DIR,
  assertWritableInsideProject,
  ensureSuDuoDir,
} from "../../infrastructure/workspace/suduo-dir.js";
import { fullTime } from "../room-agent/message-format.js";
import { TOOL_TEXT_LIMIT, wellFormed } from "./format.js";
import type { ToolSessionContext } from "./requirement-tools.js";

/**
 * 格式化讨论分享卡片全文（`suduo_room_read(view=card)` 与 `suduo_room_history(cardId=...)` 共用）：
 * - 已撤回：说明「已撤回」、撤回人与撤回时间；
 * - rounds：逐轮输出问题、回答、改动的文件、运行的命令；
 * - excerpt：输出摘录来源与原文。
 */
export function formatShareCard(card: RoomShareCardDto, locale: Locale): string {
  const c = messagesFor(locale).roomShare.card;
  if (card.retractedAt !== null || card.content === null) {
    return c.retracted(
      card.title,
      card.retractedBy?.displayName ?? null,
      card.retractedAt === null ? null : fullTime(card.retractedAt),
    );
  }
  const roundRange =
    card.roundFrom === card.roundTo
      ? c.roundSingle(card.roundFrom)
      : c.roundRange(card.roundFrom, card.roundTo);
  const header = c.header({
    title: card.title,
    publishedBy: card.publishedBy.displayName,
    agentName: agentKindName(card.agentKind),
    sessionLabel: card.sessionLabel,
    roundRange,
    publishedAt: fullTime(card.publishedAt),
  });

  if (card.kind === "excerpt") {
    const excerpt = card.content as RoomShareCardExcerptContent;
    const roleLabel = c.excerptRole[excerpt.role] ?? excerpt.role;
    return [header, "", c.excerptHeading(excerpt.roundIndex, roleLabel), excerpt.text].join("\n");
  }

  const roundsContent = card.content as RoomShareCardRoundsContent;
  const contiguous = roundsContent.rounds.length === card.roundTo - card.roundFrom + 1;
  const sections: string[] = [header];
  for (let index = 0; index < roundsContent.rounds.length; index += 1) {
    const round = roundsContent.rounds[index]!;
    const startedAt = round.startedAt === null ? null : fullTime(new Date(round.startedAt).toISOString());
    const heading = contiguous
      ? c.roundHeading(card.roundFrom + index, startedAt)
      : c.roundOrdinalHeading(index + 1, startedAt);
    const block: string[] = [heading];
    if (round.userText.trim() !== "") {
      block.push(`${c.question}\n${round.userText}`);
    }
    if (round.answer !== null && round.answer.trim() !== "") {
      block.push(`${c.answer}\n${round.answer}`);
    }
    if (round.files.length > 0) {
      block.push(`${c.files}\n${round.files.map((file) => `- ${file}`).join("\n")}`);
    }
    if (round.commands.length > 0) {
      const commandLines = round.commands.map((command) => {
        const suffix = command.exitCode === null ? "" : c.exitCode(command.exitCode);
        return `- \`${command.command}\`${suffix}`;
      });
      block.push(`${c.commands}\n${commandLines.join("\n")}`);
    }
    sections.push("", block.join("\n\n"));
  }
  return sections.join("\n");
}

/**
 * 放得下就原样返回；超过单次工具文本上限时整份存到 `.suduo/rooms/<dirSegment>/<fileName>`，
 * 回包给保存路径、开头预览与可选的结束标记（`suduo_room_read` 与 `suduo_room_history(cardId)` 共用）。
 */
export async function fitOrSaveRoomText(
  ctx: ToolSessionContext,
  dirSegment: string,
  fileName: string,
  text: string,
  options: {
    savedNotice: (chars: number, path: string) => string;
    evidenceEnd?: string;
  },
): Promise<string> {
  if (text.length <= TOOL_TEXT_LIMIT) return text;
  try {
    const directory = join(ctx.projectRoot, SUDUO_DIR, "rooms", dirSegment);
    await ensureSuDuoDir(ctx.projectRoot);
    await assertWritableInsideProject(ctx.projectRoot, directory);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, fileName);
    const staging = `${file}.${randomUUID()}.part`;
    try {
      await writeFile(staging, text, { mode: 0o600 });
      await rename(staging, file);
    } catch (error) {
      await unlink(staging).catch(() => undefined);
      throw error;
    }
    const head = options.savedNotice(text.length, relative(ctx.projectRoot, file));
    const tail = options.evidenceEnd === undefined ? "" : `\n\n${options.evidenceEnd}`;
    const previewBudget = Math.max(0, TOOL_TEXT_LIMIT - head.length - tail.length - 20);
    return `${head}\n\n${wellFormed(text.slice(0, previewBudget))}${tail}`;
  } catch {
    // 存不了（目录只读等）：退回截断，至少给出开头。
    return text;
  }
}
