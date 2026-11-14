import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { KNOWLEDGE_LIMITS } from "@suduo/client-contracts";
import { splitSections, type SectionedDoc } from "./doc-sections.js";

export interface KnowledgeContent {
  doc: SectionedDoc;
  /**
   * 全文按行、小写、去掉空白（搜索用）；第一次搜到这篇时才算。去掉空白是为了不受排版影响：
   * 文档里写「5 万行」，搜「5万」也要能搜到。
   */
  lower(): readonly string[];
  /** 全文多少字（读进来的部分）。 */
  chars: number;
  /** 文件太大，只读了前面一部分。 */
  truncated: boolean;
}

interface CachedContent {
  modifiedAt: number;
  changedAt: number;
  size: number;
  /** 占预算多少：原文的字数；搜过（算了小写的那一份）再加一份。 */
  weight: number;
  content: KnowledgeContent;
}

/** 一行文字变成可比对的样子：小写、去掉全部空白。关键字也已经按空白拆开、转成小写。 */
export function searchable(line: string): string {
  return line.toLowerCase().replace(/\s+/gu, "");
}

/** 单篇最多读多少字节的正文（再大的只读前面这些，并标出来）。 */
const CONTENT_BYTES = 8 * 1024 * 1024;
/** 不跟符号链接打开（Windows 上没有这个标志，为 0）：清点之后文件被换成指向目录外的链接时读不到，而不是读到外面的文件。 */
const NO_FOLLOW: number = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

/**
 * 知识库文档的正文缓存（需求「项目记忆、知识库与工作方式」K2-2；技术设计 11.1）：搜索、看大纲、按章节读都要正文，
 * 按「路径 + 修改时间 + 变更时间 + 大小」缓存切好节的结果。有总量预算（原文字数，搜过的再算一份），超出的按最近使用淘汰，
 * 用到时现读。同一篇同时来的几次读合并成一次。只读文件，不写任何东西。调用方要先确认路径在知识库目录之内
 * （`ProjectKnowledgeService.resolveDoc`，或清点结果里的路径）。
 */
export class KnowledgeContentCache {
  private readonly entries = new Map<string, CachedContent>();
  private readonly loading = new Map<string, Promise<KnowledgeContent | null>>();
  private total = 0;

  constructor(private readonly budget: number = KNOWLEDGE_LIMITS.contentCacheChars) {}

  /** 读一篇并切节；文件没动用缓存。读不了（刚被删、没权限、成了符号链接）返回 null。 */
  get(absolutePath: string): Promise<KnowledgeContent | null> {
    const pending = this.loading.get(absolutePath);
    if (pending !== undefined) return pending;
    const started = this.load(absolutePath)
      .catch(() => null)
      .finally(() => this.loading.delete(absolutePath));
    this.loading.set(absolutePath, started);
    return started;
  }

  private async load(absolutePath: string): Promise<KnowledgeContent | null> {
    const handle = await open(absolutePath, constants.O_RDONLY | NO_FOLLOW);
    try {
      // 用打开的句柄看文件信息：看的和读的是同一个文件。
      const info = await handle.stat();
      if (!info.isFile()) return null;
      const modifiedAt = Math.round(info.mtimeMs);
      const changedAt = Math.round(info.ctimeMs);
      const cached = this.entries.get(absolutePath);
      if (cached !== undefined && cached.modifiedAt === modifiedAt && cached.changedAt === changedAt && cached.size === info.size) {
        // 最近用过的排到后面（淘汰从前面开始）。
        this.entries.delete(absolutePath);
        this.entries.set(absolutePath, cached);
        return cached.content;
      }
      const length = Math.min(info.size, CONTENT_BYTES);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, 0);
      const text = buffer.subarray(0, bytesRead).toString("utf8");
      const doc = splitSections(text);
      let lowered: readonly string[] | null = null;
      const entry: CachedContent = {
        modifiedAt,
        changedAt,
        size: info.size,
        weight: text.length,
        content: {
          doc,
          lower: () => {
            if (lowered === null) {
              lowered = doc.lines.map(searchable);
              this.grow(absolutePath, entry, text.length);
            }
            return lowered;
          },
          chars: text.length,
          truncated: info.size > bytesRead,
        },
      };
      this.store(absolutePath, entry);
      return entry.content;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private store(absolutePath: string, entry: CachedContent): void {
    const previous = this.entries.get(absolutePath);
    if (previous !== undefined) {
      this.total -= previous.weight;
      this.entries.delete(absolutePath);
    }
    // 一篇就超过预算的不缓存（用到时现读）。
    if (entry.weight > this.budget) return;
    this.entries.set(absolutePath, entry);
    this.total += entry.weight;
    this.evict();
  }

  /** 这篇多占了一份（算了小写的那一份）：还在缓存里就记上，超了照常淘汰。 */
  private grow(absolutePath: string, entry: CachedContent, extra: number): void {
    if (this.entries.get(absolutePath) !== entry) return;
    entry.weight += extra;
    this.total += extra;
    this.evict();
  }

  private evict(): void {
    while (this.total > this.budget) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.total -= this.entries.get(oldest)!.weight;
      this.entries.delete(oldest);
    }
  }
}
