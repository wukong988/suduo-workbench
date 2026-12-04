import { useT } from "../../../../i18n/provider.js";
import { useLayoutTier } from "../../../../ui/layout-tier.js";
import {
  DETAILED_PROFILES,
  isDetailedProfile,
  PERMISSION_ASPECTS,
  PERMISSION_MODES,
  profileName,
  type DetailedProfile,
  type PermissionProfile,
} from "../../agent-permissions.js";

const TH = "py-1.5 pr-3 align-bottom font-normal";
const TD = "py-1.5 pr-3 align-top";

/**
 * 一家 Agent 在四种确认方式下的实际效果（Agent 详情页「权限」，需求 4.3）。
 * 有逐项说明的四家（Codex、Claude Code、Antigravity CLI、OpenCode）按文件 / 命令 / 联网分列；其余 ACP Agent 只写 SuDuo 为它选的模式。
 * 手机档（< 768px）改为单列卡片，避免窄屏横向挤压表格。
 */
export function AgentPermissionTable({ profile, agentName }: { profile: PermissionProfile; agentName: string }) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const text = t.settingsAgent.permissions;
  const modes = t.settingsAgent.execution.modes;
  if (!isDetailedProfile(profile)) {
    if (phone) {
      return (
        <div className="flex flex-col gap-2" data-testid="agent-permission-table" data-profile={profile}>
          <ul aria-label={text.tableLabel(agentName)} className="m-0 flex list-none flex-col gap-2 p-0">
            {PERMISSION_MODES.map((mode) => (
              <li key={mode} className="flex flex-col gap-1 rounded-lg border border-border bg-card px-3.5 py-3 text-small">
                <span className="font-medium text-foreground">{modes[mode].label}</span>
                <span className="text-caption text-muted-foreground">{text.generic.modes[mode]}</span>
              </li>
            ))}
          </ul>
          <p className="m-0 text-caption text-subtle-foreground">{text.generic.note}</p>
        </div>
      );
    }
    return (
      <div className="flex flex-col gap-2" data-testid="agent-permission-table" data-profile={profile}>
        <table className="w-full border-collapse text-small" aria-label={text.tableLabel(agentName)}>
          <thead>
            <tr className="text-left text-caption text-subtle-foreground">
              <th className={TH}>{text.mode}</th>
              <th className={TH}>{text.generic.column}</th>
            </tr>
          </thead>
          <tbody>
            {PERMISSION_MODES.map((mode) => (
              <tr key={mode} className="border-t border-border">
                <td className={`${TD} whitespace-nowrap text-foreground`}>{modes[mode].label}</td>
                <td className={`${TD} text-muted-foreground`}>{text.generic.modes[mode]}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="m-0 text-caption text-subtle-foreground">{text.generic.note}</p>
      </div>
    );
  }
  const effects = text.effects[profile];
  if (phone) {
    return (
      <div className="flex flex-col gap-2" data-testid="agent-permission-table" data-profile={profile}>
        <ul aria-label={text.tableLabel(agentName)} className="m-0 flex list-none flex-col gap-2 p-0">
          {PERMISSION_MODES.map((mode) => (
            <li key={mode} className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3.5 py-3 text-small">
              <span className="font-medium text-foreground">{modes[mode].label}</span>
              <dl className="m-0 flex flex-col gap-1 text-caption">
                {PERMISSION_ASPECTS.map((aspect) => (
                  <div key={aspect} className="flex items-start justify-between gap-3">
                    <dt className="shrink-0 text-subtle-foreground">{text.aspects[aspect]}</dt>
                    <dd className="m-0 text-right text-muted-foreground">{effects[mode][aspect]}</dd>
                  </div>
                ))}
              </dl>
            </li>
          ))}
        </ul>
        <p className="m-0 text-caption text-subtle-foreground">{text.notes[profile]}</p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2" data-testid="agent-permission-table" data-profile={profile}>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-small" aria-label={text.tableLabel(agentName)}>
          <thead>
            <tr className="text-left text-caption text-subtle-foreground">
              <th className={TH}>{text.mode}</th>
              {PERMISSION_ASPECTS.map((aspect) => (
                <th key={aspect} className={TH}>
                  {text.aspects[aspect]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {PERMISSION_MODES.map((mode) => (
              <tr key={mode} className="border-t border-border">
                <td className={`${TD} whitespace-nowrap text-foreground`}>{modes[mode].label}</td>
                {PERMISSION_ASPECTS.map((aspect) => (
                  <td key={aspect} className={`${TD} text-muted-foreground`}>
                    {effects[mode][aspect]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="m-0 text-caption text-subtle-foreground">{text.notes[profile]}</p>
    </div>
  );
}

/**
 * 「执行与安全」里按 Agent 分列的效果表（需求 4.7）：一行一种方式，一列一家（Codex、Claude Code、Antigravity CLI、OpenCode），
 * 格子里逐项写文件 / 命令 / 联网；其余 Agent 一句通用说明。数据与详情页的权限表是同一份。
 * 手机档改为按模式分卡的单列列表。
 */
export function PermissionMatrix() {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const text = t.settingsAgent.permissions;
  const modes = t.settingsAgent.execution.modes;
  if (phone) {
    return (
      <div className="flex flex-col gap-2" data-testid="execution-permission-matrix">
        <ul aria-label={text.matrixLabel} className="m-0 flex list-none flex-col gap-2.5 p-0">
          {PERMISSION_MODES.map((mode) => (
            <li key={mode} className="flex flex-col gap-2 rounded-lg border border-border bg-card px-3.5 py-3 text-small">
              <div className="flex flex-col gap-0.5">
                <span className="font-medium text-foreground">{modes[mode].label}</span>
                {mode === "readonly" ? (
                  <span className="text-caption text-subtle-foreground" data-testid="permission-readonly-note">
                    {text.readonlyNote}
                  </span>
                ) : null}
              </div>
              <div className="flex flex-col divide-y divide-border">
                {DETAILED_PROFILES.map((profile) => {
                  const effects = text.effects[profile][mode];
                  return (
                    <div key={profile} data-profile={profile} className="flex flex-col gap-1 py-2 first:pt-0 last:pb-0">
                      <span className="text-caption font-medium text-foreground">{profileName(profile)}</span>
                      <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-caption">
                        {PERMISSION_ASPECTS.map((aspect) => (
                          <li key={aspect}>
                            <span className="text-subtle-foreground">{text.aspects[aspect]}</span>{" "}
                            <span className="text-muted-foreground">{effects[aspect]}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </div>
            </li>
          ))}
        </ul>
        <p className="m-0 text-caption text-subtle-foreground">
          <span className="font-medium text-muted-foreground">{text.otherAgentsTitle}</span>
          {" · "}
          {text.otherAgents}
        </p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2" data-testid="execution-permission-matrix">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[560px] border-collapse text-small" aria-label={text.matrixLabel}>
          <thead>
            <tr className="text-left text-caption text-subtle-foreground">
              <th className={TH}>{text.mode}</th>
              {DETAILED_PROFILES.map((profile) => (
                <th key={profile} className={TH} data-profile={profile}>
                  {profileName(profile)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {PERMISSION_MODES.map((mode) => (
              <tr key={mode} className="border-t border-border">
                <td className={`${TD} text-foreground`}>
                  <span className="whitespace-nowrap">{modes[mode].label}</span>
                  {/* 只读不在上面的默认选项里：注明它用在哪里。 */}
                  {mode === "readonly" ? (
                    <span className="mt-0.5 block max-w-28 text-caption text-subtle-foreground" data-testid="permission-readonly-note">
                      {text.readonlyNote}
                    </span>
                  ) : null}
                </td>
                {DETAILED_PROFILES.map((profile) => (
                  <MatrixCell key={profile} profile={profile} mode={mode} />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="m-0 text-caption text-subtle-foreground">
        <span className="font-medium text-muted-foreground">{text.otherAgentsTitle}</span>
        {" · "}
        {text.otherAgents}
      </p>
    </div>
  );
}

function MatrixCell({ profile, mode }: { profile: DetailedProfile; mode: (typeof PERMISSION_MODES)[number] }) {
  const text = useT().settingsAgent.permissions;
  const effects = text.effects[profile][mode];
  return (
    <td className={`${TD} text-caption`}>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {PERMISSION_ASPECTS.map((aspect) => (
          <li key={aspect}>
            <span className="text-subtle-foreground">{text.aspects[aspect]}</span>{" "}
            <span className="text-muted-foreground">{effects[aspect]}</span>
          </li>
        ))}
      </ul>
    </td>
  );
}
