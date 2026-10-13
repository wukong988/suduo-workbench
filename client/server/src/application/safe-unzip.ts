import { inflateRawSync } from "node:zlib";

/**
 * 有上限的 zip 解压（Skill 安装用：能力库与 0.11.0 的 Skills 页）。
 *
 * 不用 fflate 的 unzipSync：它解 stored 条目按 zip 里登记的「压缩后大小」复制、解 deflate 条目按登记的「解压后大小」
 * 分配输出缓冲，两个数都是 zip 自己写的，可以造假——登记 0、上千个目录项指向同一段数据，30 MiB 的 zip 能让它分配几十 GiB
 * （C1-1 独立复核）；登记偏小的 deflate 条目它照样解到底（写不进缓冲的字节丢掉，CPU 照烧）。这里自己读中央目录：
 * 每一项在分配之前按它真正要分配的字节数记账，stored 照登记大小切片（越界就算坏文件），deflate 用 zlib 的
 * maxOutputLength 解到剩余额度为止——超出立刻停，内存有上限。
 *
 * CPU：解出来的字节有上限还不够——一条全是空块（解出 0 字节）的 deflate 流，目录里登记上千项都指向它，每项都要重解一遍
 * （第二轮复核：约 29 MiB × 2000 项能同步卡住本机服务几分钟）。所以各项的数据区间不许重叠、压缩后大小的合计不许超过
 * zip 本身：每个输入字节最多解一次，解压的工作量不超过「zip 大小 + 解出额度」。
 */

export interface SafeUnzipLimits {
  /** 最多多少个文件（目录项与 skip 掉的不算）。 */
  maxFiles: number;
  /** 解出来的总字节数上限。 */
  maxBytes: number;
}

export type SafeUnzipFailure = "corrupted" | "too_many_files" | "too_large";

export class SafeUnzipError extends Error {
  constructor(readonly reason: SafeUnzipFailure) {
    super(`unzip ${reason}`);
    this.name = "SafeUnzipError";
  }
}

export interface SafeUnzipEntry {
  /** zip 里的原始路径（调用方自己检查目录穿越）。 */
  path: string;
  data: Uint8Array;
}

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_U32 = 0xffffffff;

export function safeUnzip(bytes: Uint8Array, limits: SafeUnzipLimits, skip: (path: string) => boolean = () => false): SafeUnzipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset: number) => (offset + 2 <= bytes.length ? view.getUint16(offset, true) : corrupted());
  const u32 = (offset: number) => (offset + 4 <= bytes.length ? view.getUint32(offset, true) : corrupted());
  const u64 = (offset: number) => {
    const value = Number(offset + 8 <= bytes.length ? view.getBigUint64(offset, true) : corrupted());
    return Number.isSafeInteger(value) ? value : corrupted();
  };

  // 目录结尾记录在最后 22 字节起往前（后面最多跟 65535 字节的注释）。
  let eocd = bytes.length - 22;
  const stop = Math.max(0, bytes.length - 22 - 65_535);
  while (eocd >= stop && u32(eocd) !== EOCD) eocd -= 1;
  if (eocd < stop) corrupted();
  let count = u16(eocd + 10);
  let offset = u32(eocd + 16);
  if ((count === 0xffff || offset === MAX_U32) && eocd >= 20 && u32(eocd - 20) === ZIP64_LOCATOR) {
    const zip64 = u64(eocd - 12);
    if (u32(zip64) !== ZIP64_EOCD) corrupted();
    count = u64(zip64 + 32);
    offset = u64(zip64 + 48);
  }

  const entries: SafeUnzipEntry[] = [];
  let files = 0;
  let total = 0;
  let compressedTotal = 0;
  /** 已经解过的数据区间 [起, 止)。 */
  const ranges: Array<[number, number]> = [];
  for (let index = 0; index < count; index += 1) {
    if (u32(offset) !== CENTRAL) corrupted();
    const flags = u16(offset + 8);
    const method = u16(offset + 10);
    let compressedSize = u32(offset + 20);
    let size = u32(offset + 24);
    const nameLength = u16(offset + 28);
    const extraLength = u16(offset + 30);
    const commentLength = u16(offset + 32);
    let localOffset = u32(offset + 42);
    const nameBytes = slice(bytes, offset + 46, nameLength);
    const path = flags & 0x800 ? new TextDecoder("utf-8", { fatal: false }).decode(nameBytes) : Buffer.from(nameBytes).toString("latin1");
    // ZIP64：登记为 0xFFFFFFFF 的字段按顺序在扩展字段 0x0001 里。
    if (size === MAX_U32 || compressedSize === MAX_U32 || localOffset === MAX_U32) {
      let extra = offset + 46 + nameLength;
      const extraEnd = extra + extraLength;
      while (extra + 4 <= extraEnd) {
        const id = u16(extra);
        const length = u16(extra + 2);
        if (id === 0x0001) {
          let field = extra + 4;
          if (size === MAX_U32) {
            size = u64(field);
            field += 8;
          }
          if (compressedSize === MAX_U32) {
            compressedSize = u64(field);
            field += 8;
          }
          if (localOffset === MAX_U32) localOffset = u64(field);
          break;
        }
        extra += 4 + length;
      }
    }
    offset += 46 + nameLength + extraLength + commentLength;
    if (path.endsWith("/") || skip(path)) continue;
    // 加密的不认。
    if (flags & 0x1) corrupted();
    files += 1;
    if (files > limits.maxFiles) throw new SafeUnzipError("too_many_files");
    if (u32(localOffset) !== LOCAL) corrupted();
    const dataStart = localOffset + 30 + u16(localOffset + 26) + u16(localOffset + 28);
    const compressed = slice(bytes, dataStart, compressedSize);
    // 每个输入字节最多解一次：合计不超过 zip 本身，区间不与解过的重叠（多项指向同一段数据的算坏文件）。
    compressedTotal += compressedSize;
    if (compressedTotal > bytes.length) corrupted();
    if (compressedSize > 0) {
      const end = dataStart + compressedSize;
      if (ranges.some(([start, stop]) => dataStart < stop && start < end)) corrupted();
      ranges.push([dataStart, end]);
    }
    const remaining = limits.maxBytes - total;
    let data: Uint8Array;
    if (method === 0) {
      // stored：按真正要复制的字节数记账，先记再复制。
      if (compressedSize > remaining) throw new SafeUnzipError("too_large");
      data = new Uint8Array(compressed);
    } else if (method === 8) {
      if (size > remaining) throw new SafeUnzipError("too_large");
      try {
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, remaining) });
      } catch (error) {
        if ((error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE") throw new SafeUnzipError("too_large");
        corrupted();
      }
    } else {
      corrupted();
    }
    total += data.length;
    if (total > limits.maxBytes) throw new SafeUnzipError("too_large");
    entries.push({ path, data });
  }
  return entries;
}

function slice(bytes: Uint8Array, start: number, length: number): Uint8Array {
  if (start < 0 || length < 0 || start + length > bytes.length) corrupted();
  return bytes.subarray(start, start + length);
}

function corrupted(): never {
  throw new SafeUnzipError("corrupted");
}
