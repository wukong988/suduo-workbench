import { LARK_SCOPES } from "@suduo/client-contracts";
import { FakeLark, type FakeRecord } from "../helpers/fake-lark.js";

/**
 * gate-c 用的假 Lark（需求看板接入 Lark X7，技术设计第五节「端到端：gate-c 不接真实 Lark」）：
 * 复用测试的本地假服务（`test/helpers/fake-lark.ts`），放一张虚构团队的「需求」表；本机服务经开发钩子
 * `SUDUO_LARK_DEV_ENDPOINT`（只认 loopback）把开放接口与登录接口都指到这里。设备授权第一次轮询就发令牌（相当于成员已在授权页点了同意）。
 * 表里的字段名、选项、行标题、表名等都是演示数据（人写内容），英文界面里原样显示，其中的中文登记在 `GATE_C_LARK_HUMAN_TEXTS`。
 * 字段名与选项用英文、行的内容用中文：中文全量与英文冒烟共用一张表，又不把「状态」「优先级」这类界面上也会出现的常用词
 * 放进英文漏翻检查的允许列表（放进去会把真正漏翻的界面文字一并放过）。
 */
const BASE_TOKEN = "bascnGateC0001";
const TABLE_ID = "tblGateC0001";
const VIEW_ID = "vewGateC0001";

export const GATE_C_LARK = {
  /** 设置 › Lark 里填的应用（假的；假服务不核对）。 */
  appId: "cli_gatec0123456789",
  appSecret: "gate-c-lark-app-secret-0123456789",
  baseToken: BASE_TOKEN,
  tableId: TABLE_ID,
  viewId: VIEW_ID,
  baseName: "Gate C 迭代计划",
  tableName: "需求池",
  viewName: "按阶段看",
  /** 接入时粘贴的表链接（虚构的租户子域名；只当文字解析，不会被访问）。 */
  url: `https://gate-c.larksuite.com/base/${BASE_TOKEN}?table=${TABLE_ID}&view=${VIEW_ID}`,
  /** 登录后的 Lark 账号。 */
  userName: "Gate C Lark 用户",
  openId: "ou_gatec0001",
  records: {
    /** 开工、建讨论、改动提案都挂在这一行上。 */
    main: "recGateCSignup",
    other: "recGateCExport",
    /** 删除提案的目标（另一行）：删除只验到二次确认，不真删。 */
    legacy: "recGateCLegacy",
  },
  titles: {
    main: "注册流程简化",
    other: "订单导出",
    legacy: "旧版积分页下线",
  },
  fields: {
    title: "Title",
    status: "Stage",
    priority: "Priority",
    owner: "Owner",
    module: "Module",
    progress: "Progress",
    decide: "Open question",
    doc: "PRD",
  },
  /** 主行所在的列（单选 Stage 的选项）。 */
  mainColumn: "In dev",
} as const;

const STATUS_OPTIONS = ["Todo", "In dev", "Testing", "Released"] as const;
const PRIORITY_OPTIONS = ["P0", "P1", "P2"] as const;
const MODULE_OPTIONS = ["Account", "Orders"] as const;
/** 负责人（Lark 的人员字段）：头像用名字的第一个字，以拉丁字母开头，英文界面里不单出一个中文字。 */
const OWNER_NAME = "PM 小李";
const MAIN_PROGRESS = "10/16 完成手机号登录改造；验证码服务在联调。";
const MAIN_DECIDE = "验证码有效期定 5 分钟还是 10 分钟？";
const DOC_TOKEN = "doxcnGateCPrd";
const DOC_TITLE = "注册流程简化 PRD";
const DOC_CONTENT = "# 注册流程简化\n\n目标：把注册从 4 步减到 2 步。";

/** 假 Lark 里带中文的人写内容（英文冒烟的漏翻检查把它们当成允许原样出现的中文）。 */
export const GATE_C_LARK_HUMAN_TEXTS: readonly string[] = [
  GATE_C_LARK.baseName,
  GATE_C_LARK.tableName,
  GATE_C_LARK.viewName,
  GATE_C_LARK.userName,
  ...Object.values(GATE_C_LARK.titles),
  OWNER_NAME,
  MAIN_PROGRESS,
  MAIN_DECIDE,
  DOC_TITLE,
];

const text = (value: string) => [{ type: "text", text: value }];

function initialRecords(): FakeRecord[] {
  const { fields, records, titles } = GATE_C_LARK;
  return [
    {
      record_id: records.main,
      fields: {
        [fields.title]: text(titles.main),
        [fields.status]: GATE_C_LARK.mainColumn,
        [fields.priority]: "P1",
        [fields.owner]: [{ id: "ou_gatec_owner", name: OWNER_NAME }],
        [fields.module]: ["Account"],
        [fields.progress]: text(MAIN_PROGRESS),
        [fields.decide]: text(MAIN_DECIDE),
        [fields.doc]: { link: `https://gate-c.larksuite.com/docx/${DOC_TOKEN}`, text: fields.doc },
      },
    },
    { record_id: records.other, fields: { [fields.title]: text(titles.other), [fields.status]: "Todo", [fields.priority]: "P2", [fields.module]: ["Orders"] } },
    { record_id: records.legacy, fields: { [fields.title]: text(titles.legacy), [fields.status]: "Todo", [fields.priority]: "P2", [fields.module]: ["Account"] } },
  ];
}

export interface GateCLark {
  /** 假服务地址（`SUDUO_LARK_DEV_ENDPOINT`）。 */
  origin: string;
  fake: FakeLark;
  /** 一行现在的字段（步骤核对写入结果用）。 */
  recordFields(recordId: string): Record<string, unknown> | null;
  close(): Promise<void>;
}

export async function startGateCLark(): Promise<GateCLark> {
  const fake = new FakeLark();
  fake.userName = GATE_C_LARK.userName;
  fake.openId = GATE_C_LARK.openId;
  // 授予 SuDuo 要的全部用户身份权限（必需的 REQUIRED_LARK_SCOPES + 行评论用的可选 OPTIONAL_LARK_SCOPES），设置 › Lark 不出「缺少权限」。
  fake.scope = [...LARK_SCOPES].join(" ");
  let optionId = 0;
  const options = (names: readonly string[]) => names.map((name, color) => ({ id: `opt${String((optionId += 1))}`, name, color }));
  const { fields } = GATE_C_LARK;
  fake.bases.set(GATE_C_LARK.baseToken, {
    name: GATE_C_LARK.baseName,
    tables: [
      {
        table_id: GATE_C_LARK.tableId,
        name: GATE_C_LARK.tableName,
        fields: [
          { field_id: "fldGateCTitle", field_name: fields.title, type: 1, ui_type: "Text", is_primary: true, property: null },
          { field_id: "fldGateCStatus", field_name: fields.status, type: 3, ui_type: "SingleSelect", property: { options: options(STATUS_OPTIONS) } },
          { field_id: "fldGateCPriority", field_name: fields.priority, type: 3, ui_type: "SingleSelect", property: { options: options(PRIORITY_OPTIONS) } },
          { field_id: "fldGateCOwner", field_name: fields.owner, type: 11, ui_type: "User", property: null },
          { field_id: "fldGateCModule", field_name: fields.module, type: 4, ui_type: "MultiSelect", property: { options: options(MODULE_OPTIONS) } },
          { field_id: "fldGateCProgress", field_name: fields.progress, type: 1, ui_type: "Text", property: null },
          { field_id: "fldGateCDecide", field_name: fields.decide, type: 1, ui_type: "Text", property: null },
          { field_id: "fldGateCDoc", field_name: fields.doc, type: 15, ui_type: "Url", property: null },
        ],
        views: [{ view_id: GATE_C_LARK.viewId, view_name: GATE_C_LARK.viewName, view_type: "kanban" }],
        records: initialRecords(),
      },
    ],
  });
  fake.docs.set(DOC_TOKEN, { title: DOC_TITLE, content: DOC_CONTENT });
  // 账号信息不带头像：头像地址在外网，gate-c 不出网取它（本机服务取不到头像时照常登录、显示首字母）。
  fake.on("GET /open-apis/authen/v1/user_info", (request) => {
    const token = (request.headers.authorization ?? "").replace(/^Bearer /u, "");
    if (!fake.liveAccess.has(token)) return { status: 401, json: { code: 99991668, msg: "Invalid access token for authorization" } };
    return {
      json: {
        code: 0,
        data: { name: fake.userName, en_name: fake.userName, open_id: fake.openId, union_id: "on_gatec0001", tenant_key: "tenant-gate-c" },
      },
    };
  });
  await fake.start();
  return {
    origin: fake.base,
    fake,
    recordFields(recordId) {
      const table = fake.bases.get(GATE_C_LARK.baseToken)?.tables.find((candidate) => candidate.table_id === GATE_C_LARK.tableId);
      return table?.records.find((record) => record.record_id === recordId)?.fields ?? null;
    },
    close: () => fake.close(),
  };
}
