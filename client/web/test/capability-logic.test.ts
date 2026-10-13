import { describe, expect, it } from "vitest";
import type { CapabilityDto } from "@suduo/client-contracts";
import {
  buildMcpUpdate,
  credentialItems,
  draftsEqual,
  fieldInputs,
  hiddenDisabledCount,
  keepsStoredSecret,
  mcpDraftFrom,
  newFieldDraft,
  nextOverrides,
  projectOptions,
  toolStatsText,
  undefinedVarRefs,
  validateMcpDraft,
  withProjects,
  type FieldDraft,
} from "../src/features/settings/sections/capabilities/capability-logic.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/** 我的能力（C1-4）的纯逻辑：密钥字段「留空 = 保留」、只发改了的部分、校验、按项目启用。 */

const zh = messagesFor("zh-CN");

function capability(overrides: Partial<NonNullable<CapabilityDto["mcp"]>> = {}): CapabilityDto {
  return {
    id: "cap-1",
    kind: "mcp",
    name: "jira",
    shortName: "jira",
    source: { type: "manual", location: null, ref: null, subdir: null },
    projects: { allProjects: true, overrides: [] },
    support: [],
    mcp: {
      transport: "http",
      command: null,
      args: [],
      env: [],
      url: "https://mcp.example.com/${TENANT}",
      headers: [
        { name: "Authorization", secret: true, value: null, filled: true, masked: "••••wxyz" },
        { name: "X-Team", secret: false, value: "shop", filled: true, masked: null },
      ],
      secretVars: [{ name: "TENANT", secret: true, value: null, filled: true, masked: "••••" }],
      tools: null,
      ...overrides,
    },
    skill: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

const row = (patch: Partial<FieldDraft>): FieldDraft => ({ ...newFieldDraft("env"), ...patch });

describe("密钥字段：留空 = 保留已存的值", () => {
  it("名字没改、值留空、仍是密钥才保留；请求头名不分大小写；改了名或改成非密钥就不保留", () => {
    const stored = { name: "Authorization", masked: "••••wxyz" };
    expect(keepsStoredSecret(row({ name: "Authorization", secret: true, stored }), "header")).toBe(true);
    expect(keepsStoredSecret(row({ name: "authorization", secret: true, stored }), "header")).toBe(true);
    expect(keepsStoredSecret(row({ name: "authorization", secret: true, stored }), "env")).toBe(false);
    expect(keepsStoredSecret(row({ name: "Auth", secret: true, stored }), "header")).toBe(false);
    expect(keepsStoredSecret(row({ name: "Authorization", secret: true, value: "new", stored }), "header")).toBe(false);
    expect(keepsStoredSecret(row({ name: "Authorization", secret: false, stored }), "header")).toBe(false);
  });

  it("编辑行 → 接口字段：空行忽略；保留的不带值；新填的带值；密钥变量不带 secret", () => {
    const stored = { name: "TOKEN", masked: "••••" };
    expect(
      fieldInputs(
        [
          row({ name: "TOKEN", secret: true, stored }),
          row({ name: "NEW_SECRET", secret: true, value: "v" }),
          row({ name: "PLAIN", value: "p" }),
          row({ name: "", value: "" }),
        ],
        "env",
      ),
    ).toEqual([
      { name: "TOKEN", secret: true },
      { name: "NEW_SECRET", secret: true, value: "v" },
      { name: "PLAIN", value: "p" },
    ]);
    expect(fieldInputs([row({ name: "PW", secret: true, stored: { name: "PW", masked: "••••" } }), row({ name: "X", secret: true, value: "1" })], "var")).toEqual([
      { name: "PW" },
      { name: "X", value: "1" },
    ]);
  });
});

describe("修改时只发改了的部分", () => {
  it("没改 → null；只改名称 → 只有 name；改了请求头 → 带 config，已存的密钥不带值", () => {
    const original = capability();
    const draft = mcpDraftFrom(original);
    expect(draft.headers[0]).toMatchObject({ name: "Authorization", value: "", secret: true, stored: { name: "Authorization", masked: "••••wxyz" } });
    expect(draft.headers[1]).toMatchObject({ name: "X-Team", value: "shop", secret: false, stored: null });
    expect(buildMcpUpdate(original, draft)).toBeNull();
    expect(buildMcpUpdate(original, { ...draft, name: " jira-cloud " })).toEqual({ name: "jira-cloud" });
    const changed = { ...draft, headers: draft.headers.map((field) => (field.name === "X-Team" ? { ...field, value: "admin" } : field)) };
    expect(buildMcpUpdate(original, changed)).toEqual({
      config: {
        transport: "http",
        url: "https://mcp.example.com/${TENANT}",
        headers: [
          { name: "Authorization", secret: true },
          { name: "X-Team", value: "admin" },
        ],
        secretVars: [{ name: "TENANT" }],
      },
    });
  });

  it("换成命令行方式：带上新的命令与参数（请求头随之不再发）", () => {
    const original = capability();
    const draft = { ...mcpDraftFrom(original), transport: "stdio" as const, command: "npx", args: 'server "--root=/a b"' };
    expect(buildMcpUpdate(original, draft)?.config).toEqual({
      transport: "stdio",
      command: "npx",
      args: ["server", "--root=/a b"],
      env: [],
      secretVars: [{ name: "TENANT" }],
    });
  });

  it("有没有未保存的更改：渲染用的键不算", () => {
    const draft = mcpDraftFrom(capability());
    expect(draftsEqual(draft, { ...draft, headers: draft.headers.map((field) => ({ ...field, key: `${field.key}-x` })) })).toBe(true);
    expect(draftsEqual(draft, { ...draft, url: "https://other" })).toBe(false);
  });
});

describe("校验", () => {
  it("请求头与密钥变量的值不能有换行；环境变量可以多行；重名按请求头不分大小写", () => {
    const base = { ...mcpDraftFrom(capability()), headers: [] as FieldDraft[], secretVars: [] as FieldDraft[] };
    expect(validateMcpDraft({ ...base, headers: [row({ key: "h1", name: "X-A", value: "a\nb" })] }, zh).rows.header).toEqual({
      message: "X-A 的值不能有换行",
      rowKey: "h1",
    });
    expect(validateMcpDraft({ ...base, headers: [row({ key: "h1", name: "X-A" }), row({ key: "h2", name: "x-a" })] }, zh).rows.header?.rowKey).toBe("h2");
    expect(validateMcpDraft({ ...base, transport: "stdio", command: "node", env: [row({ name: "KEY", value: "-----BEGIN\nkey" })] }, zh).rows.env).toBeUndefined();
    expect(validateMcpDraft({ ...base, transport: "stdio", command: "node", env: [row({ key: "e1", name: "", value: "orphan" })] }, zh).rows.env).toEqual({
      message: "这一项填了值，还要填名字",
      rowKey: "e1",
    });
    expect(validateMcpDraft({ ...base, transport: "stdio", command: "node", args: '"open' }, zh).fields.args).toBeDefined();
    expect(validateMcpDraft({ ...base, name: "a\nb" }, zh).fields.name).toBe("名称最多 64 个字符，不能有换行");
  });

  it("参数 / 地址里引用了没定义的 ${名} 时提醒（不拦）", () => {
    const draft = mcpDraftFrom(capability());
    expect(undefinedVarRefs(draft)).toEqual([]);
    expect(undefinedVarRefs({ ...draft, url: "https://x/${TENANT}/${REGION}/${REGION}" })).toEqual(["REGION"]);
    expect(undefinedVarRefs({ ...draft, transport: "stdio", args: "--dsn ${DSN}", url: "https://x/${NOPE}" })).toEqual(["DSN"]);
  });
});

describe("展示", () => {
  it("工具统计与凭据摘要（只有当前连接方式下的密钥，加密钥变量）", () => {
    const text = zh.settingsCapabilities.list;
    expect(toolStatsText(null, text)).toContain("还没测试");
    expect(toolStatsText({ total: 6, read: 6, write: 0, testedAt: 1 }, text)).toBe("工具 6 个（全部只读）");
    expect(toolStatsText({ total: 2, read: 0, write: 2, testedAt: 1 }, text)).toBe("工具 2 个（全部会写）");
    expect(credentialItems(capability().mcp!)).toEqual([
      { name: "Authorization", filled: true, masked: "••••wxyz" },
      { name: "TENANT", filled: true, masked: "••••" },
    ]);
  });
});

describe("按项目启用", () => {
  it("打开 = 去掉单独设置，关掉 = 记一条 enabled = false；别的项目原样带上", () => {
    const projects = { allProjects: false, overrides: [{ projectId: "a", enabled: false }] };
    expect(nextOverrides(projects, "b", false)).toEqual([
      { projectId: "a", enabled: false },
      { projectId: "b", enabled: false },
    ]);
    expect(nextOverrides(projects, "a", true)).toEqual([]);
    const list = { items: [capability()], agents: [] };
    expect(withProjects(list, "cap-1", [{ projectId: "a", enabled: false }])?.items[0]?.projects).toEqual({
      allProjects: false,
      overrides: [{ projectId: "a", enabled: false }],
    });
  });

  it("项目清单：同一个本机项目只列一次，名字优先用需求服务上的；没列出的关掉项单独计数", () => {
    const options = projectOptions(
      [
        { localProjectId: "p1", localProjectName: "local", remoteProjectId: "r1" },
        { localProjectId: "p1", localProjectName: "local", remoteProjectId: "r2" },
        { localProjectId: "p2", localProjectName: "fallback", remoteProjectId: "r9" },
      ],
      [{ id: "r1", name: "商城" }],
    );
    expect(options).toEqual([
      { id: "p1", name: "商城" },
      { id: "p2", name: "fallback" },
    ]);
    expect(hiddenDisabledCount({ allProjects: false, overrides: [{ projectId: "p1", enabled: false }, { projectId: "gone", enabled: false }] }, options)).toBe(1);
  });
});
