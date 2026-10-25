/** 经 createSuDuoApplication 装配的本机服务的脚本口令请求头（ADR-0026）：口令文件在开始监听时才写，inject 的测试从进程里取。 */
export function localAuthHeader(application: { localAuthHeader(): { authorization: string } }): { authorization: string } {
  return application.localAuthHeader();
}
