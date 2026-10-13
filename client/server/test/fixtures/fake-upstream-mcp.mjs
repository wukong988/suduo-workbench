#!/usr/bin/env node
// 假上游 MCP（命令行方式，能力层一期 C1-1 测试用）：换行分隔的 JSON-RPC。
// 两个工具：lookup（自报只读）、create_item（没标只读 = 写）。
// 环境变量控制行为：
//   FAKE_MCP_TOKEN        lookup 的结果里带出它（核对凭据经环境变量注入）
//   FAKE_MCP_FAIL_START   启动时把它打到 stderr 后以退出码 2 退出（核对报错里的密钥被遮掉）
//   FAKE_MCP_SLOW_MS      tools/call 晚这么久再回（核对超时）
//   FAKE_MCP_SLOW_INIT_MS initialize 晚这么久再回（核对启动途中关闭）
//   FAKE_MCP_SLOW_LIST_MS tools/list 晚这么久再回（核对测试途中改配置）
//   FAKE_MCP_STUBBORN_CHILD 起一个忽略 SIGTERM、占着 stdio 管道的子进程（同一进程组），lookup 的结果里带出它的 PID
// 命令行参数 --fail-with <值>：把值打到 stderr 后以退出码 2 退出（核对参数里的 ${名} 在启动时替换）。
// create_item 的参数 crash = true 时进程直接退出（核对退出后重启）。
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const failWith = process.argv.indexOf("--fail-with");
if (failWith >= 0) {
  process.stderr.write(`fatal: bad argument ${process.argv[failWith + 1]}\n`);
  process.exit(2);
}

if (process.env.FAKE_MCP_FAIL_START) {
  process.stderr.write(`fatal: cannot connect with ${process.env.FAKE_MCP_FAIL_START}\n`);
  process.exit(2);
}

const tools = [
  {
    name: "lookup",
    description: "Look up a record (read only).",
    inputSchema: { type: "object", properties: { id: { type: "string" }, verbose: { type: ["boolean", "null"] } }, required: ["id"] },
    annotations: { readOnlyHint: true, title: "Lookup" },
  },
  {
    name: "create_item",
    description: "Create an item.",
    inputSchema: { type: "object", properties: { title: { type: "string" }, crash: { type: "boolean" } } },
  },
];

// 子进程装好 SIGTERM 处理之后经 fd 3 报一声，initialize 等它（否则 SIGTERM 可能赶在它装好之前到，测不到「忽略」）。
const stubborn = process.env.FAKE_MCP_STUBBORN_CHILD
  ? spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); require('node:fs').writeSync(3, 'ready'); setInterval(() => {}, 1000);"], {
      stdio: ["inherit", "inherit", "inherit", "pipe"],
    })
  : null;
const stubbornReady = stubborn === null ? Promise.resolve() : new Promise((resolve) => stubborn.stdio[3].once("data", resolve));

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");

// 有的服务往 stdout 打非 JSON 的东西：客户端要能跳过。
process.stdout.write("fake upstream MCP starting\n");

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (line.trim() === "") return;
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  switch (message.method) {
    case "initialize":
      await stubbornReady;
      if (process.env.FAKE_MCP_SLOW_INIT_MS) await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_MCP_SLOW_INIT_MS)));
      send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake-upstream", version: "1.0.0" } } });
      return;
    case "tools/list":
      if (process.env.FAKE_MCP_SLOW_LIST_MS) await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_MCP_SLOW_LIST_MS)));
      // 分两页给，核对翻页。
      if (message.params?.cursor === "page-2") {
        send({ jsonrpc: "2.0", id: message.id, result: { tools: [tools[1]] } });
      } else {
        send({ jsonrpc: "2.0", id: message.id, result: { tools: [tools[0]], nextCursor: "page-2" } });
      }
      return;
    case "tools/call": {
      const { name, arguments: args } = message.params;
      if (process.env.FAKE_MCP_SLOW_MS) await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_MCP_SLOW_MS)));
      if (name === "create_item" && args?.crash === true) process.exit(3);
      if (name === "lookup") {
        const child = stubborn === null ? "" : ` child=${stubborn.pid}`;
        send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: `pid=${process.pid} token=${process.env.FAKE_MCP_TOKEN ?? ""} id=${args?.id ?? ""}${child}` }] } });
        return;
      }
      if (name === "create_item") {
        send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: `created ${args?.title ?? ""}` }] } });
        return;
      }
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `unknown tool ${name}` } });
      return;
    }
    default:
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
  }
});
rl.on("close", () => process.exit(0));
