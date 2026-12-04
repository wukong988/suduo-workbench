import { queryOptions } from "@tanstack/react-query";
import { api } from "../../api/client.js";

/**
 * 服务端「需要我」统一汇总查询（手机端适配技术设计 §7.1 / §7.3）：
 * 顶栏铃铛、App 图标角标、`/attention` 页与「我的工作」共用同一份缓存。
 * 每 15 秒刷新（页面不可见时暂停），窗口获得焦点时立即刷新。
 */
export const attentionQuery = queryOptions({
  queryKey: ["attention"] as const,
  queryFn: () => api.attention(),
  refetchInterval: 15_000,
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: true,
});
