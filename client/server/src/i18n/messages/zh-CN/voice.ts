/** 语音输入（本机 agy 转写）的中文报错文案与转写提示词。 */
export const voice = {
  agyMissing: "未检测到 Antigravity CLI（agy）：请先安装 agy 后再使用语音输入（设置 › AI Agent › Antigravity CLI）。",
  agyUnavailable: (detail: string | null) =>
    detail === null || detail.trim() === ""
      ? "Antigravity CLI（agy）当前不可用：请检查登录状态或额度（设置 › AI Agent › Antigravity CLI）。"
      : `Antigravity CLI（agy）当前不可用（${detail}）：请检查登录状态或额度（设置 › AI Agent › Antigravity CLI）。`,
  transcribeFailed: (detail: string) => `语音转写失败：${detail}`,
  transcribeEmpty: "语音转写未识别出文字，请重试。",
  bodyMustBeAudio: "请求体必须是音频二进制流（Content-Type: application/octet-stream）。",
  audioEmpty: "录音内容为空，请重新录制。",
  audioTooLarge: "录音文件超过大小上限（最大 10 MiB）。",
  mediaTypeInvalid: "不支持的录音类型：X-SuDuo-Media-Type 必须以 audio/ 开头。",
  modeInvalid: "X-SuDuo-Voice-Mode 只能是 clean 或 verbatim。",
  termsInvalid: "X-SuDuo-Voice-Terms 必须是经 encodeURIComponent 编码的 JSON 字符串数组。",
  /** 发给 agy 的中文转写提示词（无论界面语言，VoiceService 统一取中文版发给模型）。 */
  transcribePrompt: (fileName: string, terms: readonly string[]) => {
    const lines = [
      `请听当前目录下的音频文件 ${fileName}，按 JSON Schema 输出 verbatim 和 clean 两个字段：`,
      "- verbatim：逐字转写原话，只补标点，不做改写。",
      "- clean：把要发出去的一段文字整理清楚。说话人中途改口、否定、补充时，只保留最终确定的意思（以后说的为准）；去掉「嗯」「那个」「不对」这类口头语；不加原话没有的意思，标点完整。",
    ];
    if (terms.length > 0) {
      lines.push(`- 词表（同音或近音时按词表写）：${terms.join("、")}`);
    }
    lines.push("两段都只写文字本身，不要加任何说明、引号或前后缀。");
    return lines.join("\n");
  },
};
