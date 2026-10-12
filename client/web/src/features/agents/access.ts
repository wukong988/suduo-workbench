import type { AgentSettingDto } from "@suduo/client-contracts";

/**
 * 这家 Agent 现在用 SuDuo 保管的 Key（Agent 接入整合 A2）：选了「使用 SuDuo 保管的 Key」且 Key 在。
 * 选了却没填 Key 时会话用 Agent 自己的登录（与服务端 launch-access.ts 同一判定）。导航提示点、诊断、接入块、会话模型菜单都用它。
 */
export function usesSuDuoKey(setting: AgentSettingDto | undefined): boolean {
  return setting !== undefined && setting.access === "suduo_key" && setting.keyMasked !== null;
}
