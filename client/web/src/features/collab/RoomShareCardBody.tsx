import type {
  RoomShareCardContent,
  RoomShareCardExcerptContent,
  RoomShareCardKind,
  RoomShareCardRoundsContent,
} from "@suduo/cloud-contracts";
import { useT } from "../../i18n/provider.js";
import { SharedContentView } from "./SharedContentView.js";

/**
 * 讨论分享卡片的正文展示（讨论与会话互通 S3）：
 * 分享对话框预览与讨论里的展开卡片共用这一份。
 * - rounds：直接复用需求共享对象快照的 `SharedContentView`（逐轮显示问题、回答，有文件和命令时一并显示）；
 * - excerpt：展示选中的原文与所在回合、角色标注。
 */
export function RoomShareCardBody({
  kind,
  content,
}: {
  kind: RoomShareCardKind;
  content: RoomShareCardContent;
}) {
  const t = useT();
  const sc = t.rooms.shareCard;

  if (kind === "rounds") {
    return <SharedContentView kind="snapshot" content={content as RoomShareCardRoundsContent} />;
  }

  const excerpt = content as RoomShareCardExcerptContent;
  const roleLabel = sc.excerptRole[excerpt.role];
  return (
    <div className="flex flex-col gap-1.5 text-small" data-testid="room-share-card-excerpt">
      <p className="m-0 text-caption text-muted-foreground">{sc.excerptMeta(roleLabel, excerpt.roundIndex)}</p>
      <blockquote className="m-0 rounded-sm border-l-2 border-border-strong bg-muted px-3 py-2 break-words whitespace-pre-wrap text-foreground">
        {excerpt.text}
      </blockquote>
    </div>
  );
}
