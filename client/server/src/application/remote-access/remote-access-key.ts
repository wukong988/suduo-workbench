import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  normalizeRemoteAccessKey,
  validateRemoteAccessKey,
  type RemoteAccessKeyState,
} from "@suduo/client-contracts";
import { ApiError } from "../api-error.js";
import { writePrivateJson } from "../../infrastructure/requirements-v2/local-json-store.js";

/** 远程访问密钥文件名（位于数据目录的 `secrets/` 下，600 权限）。 */
export const REMOTE_ACCESS_KEY_FILE = "remote-access-key.json";

/** 自动生成访问密钥所用字母表（去掉易混字符 0 O 1 I L）。 */
export const REMOTE_ACCESS_KEY_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

/** 自动生成访问密钥的默认长度。 */
export const REMOTE_ACCESS_KEY_GENERATED_LENGTH = 6;

/** 同一来源连续错误达到此次数后锁定。 */
export const REMOTE_KEY_SOURCE_MAX_FAILURES = 5;

/** 同一来源被锁定的时长（15 分钟）。 */
export const REMOTE_KEY_SOURCE_LOCK_MS = 15 * 60_000;

/** 同一来源未锁定记录超过此时长无新失败后自动清零回收（15 分钟）。 */
export const REMOTE_KEY_SOURCE_FAILURE_WINDOW_MS = 15 * 60_000;

/** 全局错误统计滑动窗口（10 分钟）。 */
export const REMOTE_KEY_GLOBAL_WINDOW_MS = 10 * 60_000;

/** 全局滑动窗口内错误达到此次数后暂停密钥登录。 */
export const REMOTE_KEY_GLOBAL_MAX_FAILURES = 10;

/** 全局暂停密钥登录的时长（30 分钟）。 */
export const REMOTE_KEY_GLOBAL_PAUSE_MS = 30 * 60_000;

/** 内存中来源限速表上限（超出时先清过期记录，再按最早插入顺序淘汰）。 */
export const MAX_SOURCE_ENTRIES = 1_000;

export interface StoredRemoteAccessKey {
  key: string;
  custom: boolean;
  enabled: boolean;
  createdAt: string;
}

export type RemoteAccessKeyAttemptOutcome = "ok" | "invalid" | "locked";

export interface RemoteAccessKeyAttemptResult {
  outcome: RemoteAccessKeyAttemptOutcome;
  /** 本次失败是否刚好触发了全局暂停（用于记一条 key_login_paused 记录并发通知）。 */
  justPaused: boolean;
  pausedUntil: string | null;
}

export interface RemoteAccessKeyServiceOptions {
  filePath: string;
  now?: () => number;
  /** 内存中来源限速表上限（默认 MAX_SOURCE_ENTRIES，供测试设小验证淘汰）。 */
  maxSourceEntries?: number;
}

interface SourceRateState {
  consecutiveFailures: number;
  lastFailureAtMs: number;
  lockedUntilMs: number | null;
}

/**
 * 远程访问的访问密钥服务（技术设计 11.1）：
 * - 存储：`<secrets>/remote-access-key.json`（writePrivateJson，目录 700 / 文件 600）；
 * - 生成：6 位、字母表去掉 0 O 1 I L、`crypto.randomInt`；首次建隧道成功时自动生成；
 * - 校验：规整（去空白、大写）后常量时间比较；
 * - 限速（内存）：同来源连续错 5 次锁 15 分钟；全局 10 分钟错 10 次暂停 30 分钟；成功清该来源计数；解除暂停清全部计数。
 */
export class RemoteAccessKeyService {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly maxSourceEntries: number;
  private stored: StoredRemoteAccessKey | null;
  private readonly sourceFailures = new Map<string, SourceRateState>();
  private globalFailureTimestamps: number[] = [];
  private globalPausedUntilMs: number | null = null;

  constructor(options: RemoteAccessKeyServiceOptions) {
    this.filePath = options.filePath;
    this.now = options.now ?? Date.now;
    this.maxSourceEntries = options.maxSourceEntries ?? MAX_SOURCE_ENTRIES;
    this.stored = loadStoredKey(this.filePath);
  }

  /** 是否已经生成或保存过访问密钥。 */
  hasKey(): boolean {
    return this.stored !== null;
  }

  /** 还没有密钥时自动生成并落盘（首次建隧道成功时调用）；已有密钥则保持不变。 */
  ensureGenerated(): StoredRemoteAccessKey {
    if (this.stored !== null) {
      return { ...this.stored };
    }
    const created: StoredRemoteAccessKey = {
      key: generateRemoteAccessKey(),
      custom: false,
      enabled: true,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.stored = created;
    this.persist(created);
    return { ...created };
  }

  /** 读取当前访问密钥状态（若尚未生成则自动生成）。 */
  getState(): RemoteAccessKeyState {
    const record = this.ensureGenerated();
    return this.toState(record);
  }

  /** 重新生成 6 位随机密钥（旧密钥立刻失效，已登录设备不受影响）。 */
  regenerate(): RemoteAccessKeyState {
    const enabled = this.stored?.enabled ?? true;
    const next: StoredRemoteAccessKey = {
      key: generateRemoteAccessKey(),
      custom: false,
      enabled,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.stored = next;
    this.persist(next);
    return this.toState(next);
  }

  /** 自设访问密钥：规整后 6–64 位且同时含字母与数字；旧密钥立刻失效，已登录设备不受影响。 */
  setKey(rawKey: string): RemoteAccessKeyState {
    const validation = validateRemoteAccessKey(rawKey);
    if (!validation.ok) {
      if (validation.reason === "too_short") {
        throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.keyTooShort);
      }
      if (validation.reason === "too_long") {
        throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.keyTooLong);
      }
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.keyNeedLetterAndDigit);
    }
    const enabled = this.stored?.enabled ?? true;
    const next: StoredRemoteAccessKey = {
      key: validation.key,
      custom: true,
      enabled,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.stored = next;
    this.persist(next);
    return this.toState(next);
  }

  /** 开启或关闭访问密钥登录。 */
  setEnabled(enabled: boolean): RemoteAccessKeyState {
    const base = this.ensureGenerated();
    const next: StoredRemoteAccessKey = {
      ...base,
      enabled,
    };
    this.stored = next;
    this.persist(next);
    return this.toState(next);
  }

  /** 解除暂停并清空全部来源与全局错误计数。 */
  unpause(): RemoteAccessKeyState {
    this.globalPausedUntilMs = null;
    this.globalFailureTimestamps = [];
    this.sourceFailures.clear();
    return this.getState();
  }

  /**
   * 校验一次远程密钥登录尝试：
   * - 密钥未开启或未生成：视为错误，不计入限速；
   * - 处于全局暂停或来源锁定期间：直接返回 locked；
   * - 规整后常量时间比对：通过则清零该来源计数，失败则累计来源与全局计数并在达阈值时锁定或暂停。
   */
  verifyAttempt(candidate: string, source: string): RemoteAccessKeyAttemptResult {
    const nowMs = this.now();
    if (this.stored === null || !this.stored.enabled) {
      return { outcome: "invalid", justPaused: false, pausedUntil: null };
    }

    if (this.globalPausedUntilMs !== null) {
      if (nowMs < this.globalPausedUntilMs) {
        return {
          outcome: "locked",
          justPaused: false,
          pausedUntil: new Date(this.globalPausedUntilMs).toISOString(),
        };
      }
      this.globalPausedUntilMs = null;
    }

    const sourceKey = source.trim() === "" ? "unknown" : source.trim();
    const existingSource = this.sourceFailures.get(sourceKey);
    if (existingSource !== undefined) {
      if (existingSource.lockedUntilMs !== null) {
        if (nowMs < existingSource.lockedUntilMs) {
          return { outcome: "locked", justPaused: false, pausedUntil: null };
        }
        this.sourceFailures.delete(sourceKey);
      } else if (nowMs - existingSource.lastFailureAtMs >= REMOTE_KEY_SOURCE_FAILURE_WINDOW_MS) {
        this.sourceFailures.delete(sourceKey);
      }
    }

    const normalizedCandidate = normalizeRemoteAccessKey(candidate);
    if (normalizedCandidate !== "" && constantTimeKeyEquals(normalizedCandidate, this.stored.key)) {
      this.sourceFailures.delete(sourceKey);
      return { outcome: "ok", justPaused: false, pausedUntil: null };
    }

    const currentSource = this.sourceFailures.get(sourceKey) ?? {
      consecutiveFailures: 0,
      lastFailureAtMs: nowMs,
      lockedUntilMs: null,
    };
    currentSource.consecutiveFailures += 1;
    currentSource.lastFailureAtMs = nowMs;
    if (currentSource.consecutiveFailures >= REMOTE_KEY_SOURCE_MAX_FAILURES) {
      currentSource.lockedUntilMs = nowMs + REMOTE_KEY_SOURCE_LOCK_MS;
    }
    this.sourceFailures.set(sourceKey, currentSource);
    this.pruneSourceFailures(nowMs);

    const windowStart = nowMs - REMOTE_KEY_GLOBAL_WINDOW_MS;
    this.globalFailureTimestamps = this.globalFailureTimestamps.filter((ts) => ts > windowStart);
    this.globalFailureTimestamps.push(nowMs);

    let justPaused = false;
    let pausedUntil: string | null = null;
    if (this.globalFailureTimestamps.length >= REMOTE_KEY_GLOBAL_MAX_FAILURES) {
      this.globalPausedUntilMs = nowMs + REMOTE_KEY_GLOBAL_PAUSE_MS;
      this.globalFailureTimestamps = [];
      justPaused = true;
      pausedUntil = new Date(this.globalPausedUntilMs).toISOString();
    }

    return { outcome: "invalid", justPaused, pausedUntil };
  }

  private toState(record: StoredRemoteAccessKey): RemoteAccessKeyState {
    const nowMs = this.now();
    if (this.globalPausedUntilMs !== null && nowMs >= this.globalPausedUntilMs) {
      this.globalPausedUntilMs = null;
    }
    return {
      key: record.key,
      custom: record.custom,
      enabled: record.enabled,
      paused:
        this.globalPausedUntilMs === null
          ? null
          : { until: new Date(this.globalPausedUntilMs).toISOString() },
    };
  }

  private pruneSourceFailures(nowMs: number): void {
    for (const [key, value] of this.sourceFailures.entries()) {
      if (value.lockedUntilMs !== null) {
        if (nowMs >= value.lockedUntilMs) {
          this.sourceFailures.delete(key);
        }
      } else if (nowMs - value.lastFailureAtMs >= REMOTE_KEY_SOURCE_FAILURE_WINDOW_MS) {
        this.sourceFailures.delete(key);
      }
    }
    while (this.sourceFailures.size > this.maxSourceEntries) {
      const oldestKey = this.sourceFailures.keys().next().value;
      if (oldestKey === undefined) break;
      this.sourceFailures.delete(oldestKey);
    }
  }

  private persist(record: StoredRemoteAccessKey): void {
    writePrivateJson(this.filePath, record);
  }
}

/** 用 crypto.randomInt 从无易混字符的字母表里生成 6 位访问密钥。 */
export function generateRemoteAccessKey(): string {
  let result = "";
  for (let index = 0; index < REMOTE_ACCESS_KEY_GENERATED_LENGTH; index += 1) {
    result += REMOTE_ACCESS_KEY_ALPHABET[randomInt(REMOTE_ACCESS_KEY_ALPHABET.length)]!;
  }
  return result;
}

/** 用 SHA-256 摘要做固定长度常量时间比较，避免不同长度输入产生时序差异。 */
function constantTimeKeyEquals(candidateNormalized: string, storedNormalized: string): boolean {
  const left = createHash("sha256").update(candidateNormalized, "utf8").digest();
  const right = createHash("sha256").update(storedNormalized, "utf8").digest();
  return timingSafeEqual(left, right);
}

function loadStoredKey(filePath: string): StoredRemoteAccessKey | null {
  if (!existsSync(filePath)) {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (
    typeof record["key"] !== "string" ||
    typeof record["custom"] !== "boolean" ||
    typeof record["enabled"] !== "boolean" ||
    typeof record["createdAt"] !== "string"
  ) {
    return null;
  }
  const normalized = normalizeRemoteAccessKey(record["key"]);
  if (normalized === "") {
    return null;
  }
  return {
    key: normalized,
    custom: record["custom"],
    enabled: record["enabled"],
    createdAt: record["createdAt"],
  };
}
