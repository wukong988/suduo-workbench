import { readFileSync } from "node:fs";

/** 经 createSuDuoApplication 装配的本机服务的脚本口令请求头（ADR-0026）：读本次启动写下的口令文件。 */
export function localAuthHeader(application: { localApiKeyFile: string }): { authorization: string } {
  return { authorization: "Bearer " + readFileSync(application.localApiKeyFile, "utf8").trim() };
}
