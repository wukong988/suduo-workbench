import type { UserSummaryDto } from "@suduo/cloud-contracts";
import { CheckIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { AdaptiveMenuItem } from "@/components/ui/adaptive-menu";
import {
  BottomSheet,
  BottomSheetContent,
  BottomSheetDescription,
  BottomSheetHeader,
  BottomSheetTitle,
  BottomSheetTrigger,
} from "@/components/ui/bottom-sheet";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { useLayoutTier } from "@/ui/layout-tier";
import { useProjectPeople } from "../../project-members/queries.js";
import { UserAvatar } from "./UserAvatar.js";
import { useT } from "../../../i18n/provider.js";

/** 负责人候选分组（未指派、离项负责人、我、其他项目成员）：供 AssigneeMenu 与手机端行操作二级面板复用。 */
export function useAssigneeOptions(
  projectId: string,
  assignee: UserSummaryDto | null,
  currentUserId: string | null,
  enabled: boolean,
) {
  const users = useProjectPeople(projectId, enabled);
  const items = users.items.map((person) => ({
    id: person.id,
    displayName: person.displayName,
    loginName: person.loginName ?? "",
  }));
  const me = items.find((user) => user.id === currentUserId) ?? null;
  const others = items.filter((user) => user.id !== currentUserId);
  const departed = assignee !== null && users.isMember(assignee.id) === false ? assignee : null;
  return { users, me, others, departed };
}

/** 供手机端行操作 AdaptiveMenuSubContent 复用的负责人选项列表。 */
export function AssigneeSubMenuItems({
  projectId,
  assignee,
  currentUserId,
  onPick,
}: {
  projectId: string;
  assignee: UserSummaryDto | null;
  currentUserId: string | null;
  onPick(next: UserSummaryDto | null): void;
}) {
  const t = useT();
  const { users, me, others, departed } = useAssigneeOptions(projectId, assignee, currentUserId, true);
  const select = (next: UserSummaryDto | null) => {
    if ((next?.id ?? null) !== (assignee?.id ?? null)) {
      onPick(next === null ? null : { id: next.id, displayName: next.displayName });
    }
  };
  return (
    <>
      {users.isPending ? (
        <div className="flex items-center gap-2 px-4 py-3 text-small text-subtle-foreground">
          <Spinner size="sm" />
          {t.requirements.assignee.loading}
        </div>
      ) : null}
      {users.isError ? (
        <div className="px-4 py-3 text-small text-danger">{t.requirements.assignee.loadFailed}</div>
      ) : null}
      <AdaptiveMenuItem onSelect={() => select(null)}>
        <UserAvatar user={null} />
        <span data-assignee-option="unassigned" className="flex-1">{t.requirements.assignee.unassigned}</span>
        {assignee === null ? <CheckIcon className="size-4 text-primary-text!" /> : null}
      </AdaptiveMenuItem>
      {departed === null ? null : (
        <AdaptiveMenuItem onSelect={() => select(departed)}>
          <UserAvatar user={departed} />
          <span data-assignee-option={departed.id} className="flex-1 truncate">
            {departed.displayName}
            <span className="ml-1 text-subtle-foreground">{t.projectMembers.leftProject}</span>
          </span>
          <CheckIcon className="size-4 text-primary-text!" />
        </AdaptiveMenuItem>
      )}
      {me === null ? null : (
        <AdaptiveMenuItem onSelect={() => select(me)}>
          <UserAvatar user={me} />
          <span data-assignee-option={me.id} className="flex-1 truncate">
            {me.displayName}
            <span className="ml-1 text-subtle-foreground">{t.requirements.assignee.meSuffix}</span>
          </span>
          {assignee?.id === me.id ? <CheckIcon className="size-4 text-primary-text!" /> : null}
        </AdaptiveMenuItem>
      )}
      {others.map((user) => (
        <AdaptiveMenuItem key={user.id} onSelect={() => select(user)}>
          <UserAvatar user={user} />
          <span data-assignee-option={user.id} className="flex-1 truncate">{user.displayName}</span>
          {assignee?.id === user.id ? <CheckIcon className="size-4 text-primary-text!" /> : null}
        </AdaptiveMenuItem>
      ))}
    </>
  );
}

/**
 * 负责人选择：可搜索；「未指派」和「我」固定在最前。候选只列项目成员（项目成员与角色 4.5、K7）；
 * 现在的负责人已不在项目里时仍列在前面、标「已不在项目里」（名字照样显示，人决定改给谁，需求 4.6）。
 * 触发器由调用方提供（卡片、速览、详情属性栏、新建对话框外观各不相同）。
 * 电脑 / 平板渲染 Popover，手机档渲染 BottomSheet。
 */
export function AssigneeMenu({
  projectId,
  assignee,
  currentUserId,
  onChange,
  children,
  align = "start",
  disabled = false,
  title,
}: {
  /** 需求所在的项目：候选是它的成员。 */
  projectId: string;
  assignee: UserSummaryDto | null;
  currentUserId: string | null;
  onChange(next: UserSummaryDto | null): void;
  children: ReactNode;
  align?: "start" | "end";
  disabled?: boolean;
  /** 手机档底部面板标题（缺省「指派负责人」）。 */
  title?: string;
}) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const [open, setOpen] = useState(false);
  const { users, me, others, departed } = useAssigneeOptions(projectId, assignee, currentUserId, open);

  const pick = (next: UserSummaryDto | null) => {
    setOpen(false);
    if ((next?.id ?? null) !== (assignee?.id ?? null)) onChange(next === null ? null : { id: next.id, displayName: next.displayName });
  };

  const list = (
    <Command>
      <CommandInput placeholder={t.requirements.assignee.search} className={phone ? "h-11 text-[16px]" : undefined} />
      <CommandList className={phone ? "max-h-[55dvh]" : undefined}>
        {users.isPending ? (
          <div className="flex items-center gap-2 px-3 py-2.5 text-small text-subtle-foreground">
            <Spinner size="sm" />
            {t.requirements.assignee.loading}
          </div>
        ) : null}
        {users.isError ? (
          <div className="px-3 py-2.5 text-small text-danger">{t.requirements.assignee.loadFailed}</div>
        ) : null}
        <CommandEmpty>{t.requirements.assignee.empty}</CommandEmpty>
        <CommandGroup>
          <CommandItem
            value={t.requirements.assignee.unassignedKeywords}
            className={phone ? "min-h-12" : undefined}
            onSelect={() => pick(null)}
          >
            <UserAvatar user={null} />
            <span className="flex-1">{t.requirements.assignee.unassigned}</span>
            {assignee === null ? <CheckIcon className="size-4 text-primary-text!" /> : null}
          </CommandItem>
          {departed === null ? null : (
            <CommandItem
              value={`${departed.displayName} ${departed.id}`}
              className={phone ? "min-h-12" : undefined}
              onSelect={() => pick(departed)}
              data-testid="assignee-departed"
            >
              <UserAvatar user={departed} />
              <span className="flex-1 truncate">
                {departed.displayName}
                <span className="ml-1 text-subtle-foreground">{t.projectMembers.leftProject}</span>
              </span>
              <CheckIcon className="size-4 text-primary-text!" />
            </CommandItem>
          )}
          {me === null ? null : (
            <CommandItem
              value={t.requirements.assignee.meKeywords(me.displayName)}
              className={phone ? "min-h-12" : undefined}
              onSelect={() => pick(me)}
            >
              <UserAvatar user={me} />
              <span className="flex-1 truncate">
                {me.displayName}
                <span className="ml-1 text-subtle-foreground">{t.requirements.assignee.meSuffix}</span>
              </span>
              {assignee?.id === me.id ? <CheckIcon className="size-4 text-primary-text!" /> : null}
            </CommandItem>
          )}
          {others.map((user) => (
            <CommandItem
              key={user.id}
              value={`${user.displayName} ${user.loginName} ${user.id}`}
              className={phone ? "min-h-12" : undefined}
              onSelect={() => pick(user)}
            >
              <UserAvatar user={user} />
              <span className="flex-1 truncate">{user.displayName}</span>
              {assignee?.id === user.id ? <CheckIcon className="size-4 text-primary-text!" /> : null}
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </Command>
  );

  if (phone) {
    return (
      <BottomSheet open={open} onOpenChange={setOpen}>
        <BottomSheetTrigger asChild disabled={disabled}>
          {children}
        </BottomSheetTrigger>
        <BottomSheetContent showCloseButton className="p-0" data-testid="assignee-bottom-sheet">
          <BottomSheetHeader className="border-b border-border pb-2">
            <BottomSheetTitle>{title ?? t.requirements.mobile.assignTo}</BottomSheetTitle>
            <BottomSheetDescription className="sr-only">{t.requirements.assignee.search}</BottomSheetDescription>
          </BottomSheetHeader>
          <div className="-mx-4 -mb-4">{list}</div>
        </BottomSheetContent>
      </BottomSheet>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild disabled={disabled}>
        {children}
      </PopoverTrigger>
      <PopoverContent align={align} className="w-60 p-0">
        {list}
      </PopoverContent>
    </Popover>
  );
}
