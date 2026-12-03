import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";
import type { RoomMentionsController } from "../useRoomMentions.js";
import { MentionPicker } from "./MentionPicker.js";
import { NewRoomSessionDialog } from "./SendToSessionDialog.js";

/**
 * 带 @ 候选面板与「＋ 新会话…」弹窗的输入框：
 * 由 `useRoomMentions` 驱动，供讨论输入框（RoomComposer）与分享对话框附言共用。
 */
export interface RoomMentionTextareaProps
  extends Omit<
    ComponentProps<"textarea">,
    | "value"
    | "onChange"
    | "onSelect"
    | "onKeyDown"
    | "onBlur"
    | "role"
    | "aria-expanded"
    | "aria-autocomplete"
    | "aria-controls"
    | "aria-activedescendant"
  > {
  mentions: RoomMentionsController;
  /** 候选列表弹出方向：讨论输入框向上（默认），对话框里向下以免被顶部滚动区域裁切。 */
  pickerPlacement?: "top" | "bottom";
  /** 外层包裹容器样式。 */
  wrapperClassName?: string;
}

export function RoomMentionTextarea({
  mentions,
  pickerPlacement = "top",
  wrapperClassName,
  className,
  ...textareaProps
}: RoomMentionTextareaProps) {
  return (
    <div className={cn("relative", wrapperClassName)}>
      {mentions.pickerProps === null ? null : (
        <MentionPicker {...mentions.pickerProps} placement={pickerPlacement} />
      )}
      <textarea
        ref={mentions.textareaRef}
        {...mentions.textareaProps}
        {...textareaProps}
        className={cn(className, "touch:text-[16px]")}
      />
      {mentions.newSessionDialogOpen && mentions.room !== null ? (
        <NewRoomSessionDialog
          room={mentions.room}
          purpose="mention"
          onClose={mentions.closeNewSessionDialog}
          onCreated={mentions.handleNewSessionCreated}
        />
      ) : null}
    </div>
  );
}
