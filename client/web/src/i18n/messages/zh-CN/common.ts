export const common = {
  /** 语言选项的名称：各语言按自己的写法显示，便于看不懂当前语言的人找到自己的语言。 */
  localeOption: {
    system: "跟随系统",
    "zh-CN": "简体中文",
    en: "English",
  },
  /** 需求状态名（契约里的状态值不变，显示名按语言）。 */
  requirementStatus: {
    draft: "草稿",
    in_refinement: "梳理中",
    ready_for_development: "待开发",
    in_development: "开发中",
    in_testing: "测试中",
    completed: "已完成",
    on_hold: "暂缓",
  },
  /** 需求优先级名（从急到缓）；没有优先级时显示 noPriority。 */
  requirementPriority: {
    urgent: "紧急",
    high: "高",
    medium: "中",
    low: "低",
  },
  noPriority: "无优先级",
  time: {
    justNow: "刚刚",
    minutesAgo: (minutes: number) => `${String(minutes)} 分钟前`,
    yesterdayAt: (clock: string) => `昨天 ${clock}`,
    today: "今天",
    yesterday: "昨天",
  },
  duration: {
    seconds: (seconds: number) => `${String(seconds)} 秒`,
    minutes: (minutes: number) => `${String(minutes)} 分钟`,
    minutesSeconds: (minutes: number, seconds: number) => `${String(minutes)} 分 ${String(seconds)} 秒`,
  },
  /** 文件查看器（讨论、需求、会话里的图片与文件，弹窗看、左右切换）。 */
  mediaViewer: {
    dialogLabel: "文件查看器",
    previous: "上一个",
    next: "下一个",
    close: "关闭",
    download: "下载",
    zoomIn: "放大",
    zoomOut: "缩小",
    reveal: "在访达中显示",
    loading: "正在加载…",
    loadFailed: "没能加载这个文件，可以下载后查看。",
    noPreview: "这种文件没法在这里预览，可以下载后查看。",
    textTruncated: (shown: string, total: string) => `文件较大，只显示了前 ${shown}（共 ${total}）。`,
    pdfPage: (page: number, total: number) => `第 ${String(page)} / ${String(total)} 页`,
    open: (name: string) => `查看 ${name}`,
  },
  /** 语音输入（需求：语音输入-用Gemini转写并整理）。 */
  voice: {
    start: "语音输入",
    stop: "结束录音并转写",
    cancel: "取消录音",
    recording: (seconds: string) => `正在录音 ${seconds}`,
    transcribing: "正在转写…",
    cancelTranscribe: "不要这次的转写",
    retry: "重新转写",
    cleaned: "已整理",
    showVerbatim: "看原话",
    verbatimTitle: "这次的原话",
    copyVerbatim: "复制原话",
    copied: "已复制原话",
    failed: (message: string) => `没能转写：${message}`,
    denied: "没有麦克风权限：请在手机的「设置 › 浏览器 › 麦克风」里允许后重试。",
    unsupported: "这个浏览器不支持录音，可以用输入法自带的语音输入。",
    unavailable: {
      agy_missing: "语音输入要用 Mac 上的 Antigravity CLI（agy）：还没检测到它。可以用输入法自带的语音输入。",
      agy_unavailable: "Antigravity CLI（agy）现在用不了（没登录或额度用完），去「设置 › AI Agent」看看。也可以用输入法自带的语音输入。",
    },
  },
};
