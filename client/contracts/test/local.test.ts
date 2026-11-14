import { describe, expect, expectTypeOf, it } from "vitest";
import type { RequirementDetailDto, RequirementDto } from "@suduo/cloud-contracts";
import {
  ATTACHMENT_INLINE_PREVIEW_TYPES,
  LOCAL_PATH_ERROR_CODES,
  attachmentInlinePreviewType,
  attachmentInlinePreviewTypeForFileName,
  isAttachmentInlinePreviewType,
  larkColumnEndKind,
  larkColumnLooksEnded,
} from "../src/index.js";
import type {
  LocalDirectoryEntryDto,
  LocalDirectoryListQuery,
  RequirementDetailItemDto,
  RequirementListItemDto,
} from "../src/index.js";

describe("本机需求条目", () => {
  it("在远程需求 DTO 上只追加 localSessionCount", () => {
    expectTypeOf<RequirementListItemDto>().toEqualTypeOf<
      RequirementDto & { localSessionCount: number }
    >();
    expectTypeOf<RequirementDetailItemDto>().toEqualTypeOf<
      RequirementDetailDto & { localSessionCount: number }
    >();
  });
});

describe("本机目录浏览", () => {
  it("hidden 取值与路由一致；未探测的条目以 probed: false 标记", () => {
    expectTypeOf<LocalDirectoryListQuery["hidden"]>().toEqualTypeOf<"1" | "0" | undefined>();
    expectTypeOf<LocalDirectoryEntryDto["probed"]>().toEqualTypeOf<false | undefined>();
  });

  it("错误码固定为四个", () => {
    expect(LOCAL_PATH_ERROR_CODES).toEqual([
      "LOCAL_PATH_INVALID",
      "LOCAL_PATH_NOT_FOUND",
      "LOCAL_PATH_NOT_DIRECTORY",
      "LOCAL_PATH_PERMISSION_DENIED",
    ]);
  });
});

describe("附件在线预览白名单", () => {
  it("只含图片、PDF 与纯文本，不含可执行脚本的类型", () => {
    expect(ATTACHMENT_INLINE_PREVIEW_TYPES).toEqual([
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "application/pdf",
      "text/plain",
    ]);
  });

  it("按声明的 MIME 判断：去参数、不分大小写", () => {
    expect(attachmentInlinePreviewType("Text/Plain; charset=utf-8")).toBe("text/plain");
    expect(isAttachmentInlinePreviewType("IMAGE/PNG")).toBe(true);
    for (const contentType of [
      "image/svg+xml",
      "text/html",
      "application/xhtml+xml",
      "text/xml",
      "application/javascript",
      "text/markdown",
      "application/octet-stream",
      "",
      null,
      undefined,
    ]) {
      expect(isAttachmentInlinePreviewType(contentType), String(contentType)).toBe(false);
    }
  });

  it("按文件名扩展名推断", () => {
    expect(attachmentInlinePreviewTypeForFileName("截图.PNG")).toBe("image/png");
    expect(attachmentInlinePreviewTypeForFileName("photo.jpg")).toBe("image/jpeg");
    expect(attachmentInlinePreviewTypeForFileName("a.b.jpeg")).toBe("image/jpeg");
    expect(attachmentInlinePreviewTypeForFileName("说明.txt")).toBe("text/plain");
    expect(attachmentInlinePreviewTypeForFileName("需求.pdf")).toBe("application/pdf");
    for (const fileName of ["logo.svg", "page.html", "data.xml", "app.js", "README", ".png", "x."]) {
      expect(attachmentInlinePreviewTypeForFileName(fileName), fileName).toBeNull();
    }
  });
});

describe("按列名认 Lark 看板的结束列（K4，KB3）", () => {
  it("做完了的一类：整个名字是结束的词，或以「已完成」这类开头；前后的序号、符号、表情不算；尾巴上的英文得也是结束的词", () => {
    for (const name of ["已上线", "已完成", "已发布", "已交付", "已验收", "已解决", "完成", "上线", "关闭", "验收通过", "Done", "CLOSED", "Released", "Resolved", "Finished", "9. 已上线 ✅", "✅ Done", "【已交付】", "已完成 (Done)", "已上线 2026", "已上線", "已關閉"]) {
      expect(larkColumnEndKind(name), name).toBe("done");
      expect(larkColumnLooksEnded(name), name).toBe(true);
    }
  });

  it("不做了的一类：取消、归档、废弃、不做", () => {
    for (const name of ["已取消", "已归档", "已废弃", "已拒绝", "取消", "归档", "不做", "Cancelled", "canceled", "Archived", "Won't do", "Rejected", "🗑 已取消", "已歸檔"]) {
      expect(larkColumnEndKind(name), name).toBe("cancelled");
      expect(larkColumnLooksEnded(name), name).toBe(true);
    }
  });

  it("宁可少认：过程中的阶段、带「完成」「上线」字样但没结束的都不算；空的不算", () => {
    for (const name of ["开发完成", "测试完成", "待上线", "准备上线", "上线中", "完成度", "已完成设计", "已上线前检查", "未完成", "需求评审", "开发中", "In progress", "Done review", "Ready to release", "", "  ", "✅"]) {
      expect(larkColumnLooksEnded(name), name).toBe(false);
    }
    expect(larkColumnEndKind(null)).toBeNull();
    expect(larkColumnEndKind(undefined)).toBeNull();
  });

  it("团队指定过哪几列算结束（K3）：只认指定的，不再按列名认；没指定过（不传）才按列名认", () => {
    const configured = { done: ["验收OK", "开发完成"], cancelled: ["搁置"] };
    expect(larkColumnEndKind("验收OK", configured)).toBe("done");
    expect(larkColumnEndKind(" 开发完成 ", configured)).toBe("done");
    expect(larkColumnEndKind("搁置", configured)).toBe("cancelled");
    // 列名看着像结束、但团队没指定：不算。
    expect(larkColumnEndKind("已上线", configured)).toBeNull();
    expect(larkColumnLooksEnded("Done", configured)).toBe(false);
    // 团队指定了「一列都不算」。
    expect(larkColumnEndKind("已上线", { done: [], cancelled: [] })).toBeNull();
    // 没指定过。
    expect(larkColumnEndKind("已上线", undefined)).toBe("done");
    expect(larkColumnEndKind("已上线", null)).toBe("done");
  });

  it("带进度、问号、没做成的记号，或「已完成」后面还跟着待验收、灰度这类说明的：不认（复核 B-中1）", () => {
    for (const name of [
      "50% 完成",
      "80%完成",
      "90% Done",
      "3/5 done",
      "❌ 完成",
      "🚫 上线",
      "⏳ 上线",
      "× 完成",
      "完成？",
      "Complete?",
      "完成（50%）",
      "已完成（待验收）",
      "已完成，未验收",
      "已完成-待验收",
      "已上线（待验证）",
      "已上线（观察中）",
      "已上线-灰度",
      "已上线 10%",
      "已发布(灰度)",
      "已交付 待客户验收",
      "已发布 v2",
      "已完成 pending QA",
    ]) {
      expect(larkColumnLooksEnded(name), name).toBe(false);
    }
  });
});
