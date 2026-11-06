import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { opensAsFolder } from "@suduo/client-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { LocalFileService } from "../src/application/local-file-service.js";
import { prepareOutputDir, withOutputFilesRule } from "../src/application/output-files.js";
import { WorkspaceService } from "../src/application/workspace-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { buildOpenCommand, safeOpenMode, type SystemOpenMode } from "../src/infrastructure/platform/system-open.js";
import { guardExistingPath } from "../src/infrastructure/workspace/path-guard.js";

/**
 * 会话回答里的文件路径可点击：批量确认路径存在（只认项目目录内的普通文件与目录），
 * ⌘ 点击用 VS Code 打开时跳到行。
 * 会话回答里生成文件与项目外路径可点击：项目外路径的存在确认、只读预览，开场说明与 `.suduo/`。
 */

const temporaryPaths: string[] = [];
afterEach(() => {
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function temporaryDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), "suduo-existing-files-"));
  temporaryPaths.push(path);
  return path;
}

function setup() {
  const root = temporaryDirectory();
  mkdirSync(join(root, "Appreciation-admin/src/views"), { recursive: true });
  writeFileSync(join(root, "Appreciation-admin/src/views/Order.vue"), "<template />");
  writeFileSync(join(root, "订单说明.md"), "# 说明");
  const outside = temporaryDirectory();
  writeFileSync(join(outside, "secret.txt"), "x");
  symlinkSync(join(outside, "secret.txt"), join(root, "link-out.txt"));
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  const projects = new ProjectRepository(database);
  const project = projects.create({ name: "p", rootPath: root, rootPathKey: root });
  const service = new WorkspaceService(projects, new SessionRepository(database), { roots: () => [] }, undefined, {
    baselineRoot: temporaryDirectory(),
  });
  return { service, project };
}

describe("existingFiles", () => {
  it("项目目录内确实存在的普通文件进 files、目录进 directories；不存在、越界、符号链接出项目的都不算，也不报错", async () => {
    const { service, project } = setup();
    const result = await service.existingFiles(project.id, [
      "Appreciation-admin/src/views/Order.vue",
      "订单说明.md",
      "Appreciation-admin/src/views",
      "receiverSnapshot",
      "../etc/passwd",
      "/etc/hosts",
      "link-out.txt",
      "Appreciation-admin/src/views/Order.vue",
    ]);
    expect(result.files).toEqual(["Appreciation-admin/src/views/Order.vue", "订单说明.md"]);
    expect(result.directories).toEqual(["Appreciation-admin/src/views"]);
  });
});

describe("项目外的路径（LocalFileService）", () => {
  function local() {
    const home = temporaryDirectory();
    mkdirSync(join(home, "Downloads/out"), { recursive: true });
    writeFileSync(join(home, "Downloads/out/a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(home, "Downloads/out/说明.md"), "# 说明");
    return { home, service: new LocalFileService(() => home) };
  }

  it("绝对路径与 ~/ 开头的都认，文件与目录分开、原样返回写法；相对路径、不存在的算不存在", async () => {
    const { home, service } = local();
    const result = await service.existing([
      join(home, "Downloads/out/a.png"),
      "~/Downloads/out/说明.md",
      "~/Downloads/out",
      join(home, "Downloads/out/../out/"),
      "Downloads/out/a.png",
      "~sue/Downloads",
      join(home, "nope.png"),
      "~/Downloads/out/a.png\0",
    ]);
    expect(result.files).toEqual([join(home, "Downloads/out/a.png"), "~/Downloads/out/说明.md"]);
    expect(result.directories).toEqual(["~/Downloads/out", join(home, "Downloads/out/../out/")]);
  });

  it("预览：图片给本机 raw 地址，文本给内容；path 是展开后的绝对路径；目录与不存在的报错", async () => {
    const { home, service } = local();
    const image = await service.readContent("~/Downloads/out/a.png");
    expect(image).toMatchObject({ type: "image", path: join(home, "Downloads/out/a.png"), mediaType: "image/png", size: 4 });
    expect(image.type === "image" ? image.url : "").toBe(`/api/v2/local/files/raw?path=${encodeURIComponent(join(home, "Downloads/out/a.png"))}`);
    expect(await service.readContent(join(home, "Downloads/out/说明.md"))).toMatchObject({ type: "text", text: "# 说明" });
    await expect(service.readContent("~/Downloads/out")).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.readContent("~/nope.md")).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.readContent("Downloads/out/a.png")).rejects.toMatchObject({ statusCode: 400 });
    expect(await service.resolveRawFile("~/Downloads/out/a.png")).toEqual({
      absolutePath: join(home, "Downloads/out/a.png"),
      mediaType: "image/png",
      size: 4,
    });
  });

  it("目录在文件管理器里直接打开，名字带扩展名的目录（程序包）只显示位置", () => {
    for (const path of ["/tmp/lk19-mockup/out", "/tmp/out/", "C:\\work\\out", "/Users/x/.config", "/Users/x/v2"]) expect(opensAsFolder(path)).toBe(true);
    for (const path of ["/Applications/Foo.app", "/Applications/Foo.app/", "/x/Plugin.bundle", "C:\\x\\a.pkg"]) expect(opensAsFolder(path)).toBe(false);
    // 开头的点不算：点开头的隐藏程序包照样只显示位置，.git 照常打开。
    expect(opensAsFolder("/tmp/x/.evil.app")).toBe(false);
    expect(opensAsFolder("/code/p/.git")).toBe(true);
  });

  it("在文件管理器里显示：按真实路径判断，普通目录打开；文件、程序包、点开头的程序包、指向程序包的链接、有程序包结构的目录都只定位", async () => {
    const { home } = local();
    const real = realpathSync(home);
    mkdirSync(join(home, "Foo.app/Contents"), { recursive: true });
    mkdirSync(join(home, ".evil.app"));
    mkdirSync(join(home, "Plain/Contents"), { recursive: true });
    writeFileSync(join(home, "Plain/Contents/Info.plist"), "<plist/>");
    symlinkSync(join(home, "Foo.app"), join(home, "preview"));
    const opened: Array<[string, SystemOpenMode]> = [];
    const service = new LocalFileService(
      () => home,
      async (path, mode) => {
        opened.push([path, mode]);
      },
    );
    for (const path of ["~/Downloads/out", "~/Downloads/out/a.png", "~/Foo.app", "~/.evil.app", "~/preview", "~/Plain"]) {
      await service.reveal(path);
    }
    expect(opened).toEqual([
      [join(real, "Downloads/out"), "open"],
      [join(real, "Downloads/out/a.png"), "reveal"],
      [join(real, "Foo.app"), "reveal"],
      [join(real, ".evil.app"), "reveal"],
      [join(real, "Foo.app"), "reveal"],
      [join(real, "Plain"), "reveal"],
    ]);
    await expect(service.reveal("~/nope")).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.reveal("Downloads/out")).rejects.toMatchObject({ statusCode: 400 });
  });

  it("项目内指向程序包的目录链接：守卫给真实路径，「打开」降级为只显示位置；其余模式与文件不变", async () => {
    const root = temporaryDirectory();
    mkdirSync(join(root, "tools/Evil.app"), { recursive: true });
    mkdirSync(join(root, "docs"));
    symlinkSync(join(root, "tools/Evil.app"), join(root, "docs/preview"));
    writeFileSync(join(root, "docs/a.md"), "# a");
    const guarded = await guardExistingPath(root, "docs/preview");
    expect(await safeOpenMode(guarded.absolutePath, "open")).toBe("reveal");
    expect(await safeOpenMode(join(root, "docs"), "open")).toBe("open");
    expect(await safeOpenMode(join(root, "docs/a.md"), "open")).toBe("open");
    expect(await safeOpenMode(guarded.absolutePath, "terminal")).toBe("terminal");
  });

  it("读不了的文件报权限不足（403），不是 500；网络挂载的路径不去确认", async () => {
    const { home, service } = local();
    const locked = join(home, "Downloads/out/locked.txt");
    writeFileSync(locked, "x");
    chmodSync(locked, 0o000);
    try {
      if (process.getuid?.() !== 0) {
        await expect(service.readContent(locked)).rejects.toMatchObject({ statusCode: 403, code: "LOCAL_PATH_PERMISSION_DENIED" });
        await expect(service.resolveRawFile(locked)).rejects.toMatchObject({ statusCode: 403 });
      }
    } finally {
      chmodSync(locked, 0o600);
    }
    expect(await service.existing(["/net/fileserver/a.png", "/Network/Servers/x", "//server/share/a.png"])).toEqual({ files: [], directories: [] });
  });
});

describe("生成的文件放 .suduo/out/（开场说明与目录）", () => {
  it("开场说明最后追加一条，按会话语言；房间任务不加", () => {
    const normal = { kind: "normal" as const, locale: "zh-CN" as const };
    expect(withOutputFilesRule(undefined, normal)).toContain(".suduo/out/");
    expect(withOutputFilesRule("# SuDuo 项目会话", normal)).toMatch(/^# SuDuo 项目会话\n\n.*\.suduo\/out\//);
    expect(withOutputFilesRule(undefined, { kind: "normal", locale: "en" })).toContain("relative path");
    expect(withOutputFilesRule("x", { kind: "room_task", locale: "zh-CN" })).toBe("x");
    expect(withOutputFilesRule(undefined, { kind: "room_task", locale: "zh-CN" })).toBeUndefined();
  });

  it("建线程前确保工作目录下有带 .gitignore 的 .suduo/；房间任务不建；失败不抛错", async () => {
    const root = temporaryDirectory();
    await prepareOutputDir(root, { id: "s1", kind: "normal" });
    expect(readFileSync(join(root, ".suduo/.gitignore"), "utf8")).toContain("*");
    const roomRoot = temporaryDirectory();
    await prepareOutputDir(roomRoot, { id: "s2", kind: "room_task" });
    expect(existsSync(join(roomRoot, ".suduo"))).toBe(false);
    // .suduo 指到项目外：不建、不抛错。
    const escaped = temporaryDirectory();
    const outside = temporaryDirectory();
    symlinkSync(outside, join(escaped, ".suduo"));
    await expect(prepareOutputDir(escaped, { id: "s3", kind: "normal" })).resolves.toBeUndefined();
    expect(existsSync(join(realpathSync(outside), ".gitignore"))).toBe(false);
  });
});

describe("用 VS Code 打开时跳到行", () => {
  it("带行号时用 code -g 文件:行；不带行号照旧", () => {
    expect(buildOpenCommand({ platform: "darwin", wsl: false, mode: "vscode", path: "/p/a.vue", line: 401 })).toEqual({
      command: "code",
      args: ["-g", "/p/a.vue:401"],
    });
    expect(buildOpenCommand({ platform: "win32", wsl: false, mode: "vscode", path: "C:\\p\\a.vue", line: 3 })).toEqual({
      command: "cmd",
      args: ["/c", "code", "-g", "C:\\p\\a.vue:3"],
    });
    expect(buildOpenCommand({ platform: "darwin", wsl: false, mode: "vscode", path: "/p/a.vue" })).toEqual({
      command: "code",
      args: ["/p/a.vue"],
    });
  });
});
