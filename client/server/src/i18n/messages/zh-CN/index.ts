import { common } from "./common.js";
import { checkpoint } from "./checkpoint.js";
import { session } from "./session.js";
import { activity } from "./activity.js";
import { remote } from "./remote.js";
import { workspace } from "./workspace.js";
import { config } from "./config.js";
import { doctor } from "./doctor.js";
import { http } from "./http.js";
import { room } from "./room.js";
import { toolText } from "./toolText.js";
import { prompt } from "./prompt.js";
import { toolSpec } from "./toolSpec.js";
import { roomPrompt } from "./roomPrompt.js";
import { toolReply } from "./toolReply.js";
import { cli } from "./cli.js";
import { sessionContext } from "./sessionContext.js";
import { delegation } from "./delegation.js";
import { acceptance } from "./acceptance.js";
import { review } from "./review.js";
import { trial } from "./trial.js";
import { sharedDraft } from "./sharedDraft.js";
import { codexAccount } from "./codexAccount.js";
import { capability } from "./capability.js";
import { skillMount } from "./skillMount.js";
import { lark } from "./lark.js";
import { larkTools } from "./larkTools.js";
import { opsTools } from "./opsTools.js";
import { memory } from "./memory.js";
import { knowledge } from "./knowledge.js";
import { playbook } from "./playbook.js";
import { roomSession } from "./roomSession.js";
import { roomRead } from "./roomRead.js";
import { roomShare } from "./roomShare.js";
import { remoteAccess } from "./remoteAccess.js";
import { attention } from "./attention.js";
import { voice } from "./voice.js";
import { desk } from "./desk.js";

/**
 * 本机服务的中文字典，也是英文字典必须对齐的样板（中英双语技术设计 §4.2）。
 * 按功能区分文件；英文各分区用 `satisfies ServerMessages["分区"]` 约束，少键、多键、参数不一致都是类型错误。
 */
export const zhCN = { common, checkpoint, session, activity, remote, workspace, config, doctor, http, room, toolText, prompt, toolSpec, roomPrompt, toolReply, cli, sessionContext, delegation, acceptance, review, trial, sharedDraft, codexAccount, capability, skillMount, lark, larkTools, opsTools, memory, knowledge, playbook, roomSession, roomRead, roomShare, remoteAccess, attention, voice, desk };

export type ServerMessages = typeof zhCN;
