import { describe, expect, it } from "vitest";
import {
  DEFAULT_ROOM_FILE_EXTENSIONS,
  normalizeRoomFile,
  roomFileDisposition,
  roomFileKind,
} from "../src/application/rooms/file-types.js";

describe("room file types & inline disposition policy", () => {
  const allowed = new Set(DEFAULT_ROOM_FILE_EXTENSIONS);

  it("allows common source code, patch, config, data, and audio files", () => {
    const samples: Array<[string, string, "image" | "video" | "file"]> = [
      ["App.tsx", "text/typescript", "file"],
      ["worker.py", "text/plain", "file"],
      ["fix.patch", "text/plain", "file"],
      ["schema.sql", "text/plain", "file"],
      ["Cargo.toml", "text/plain", "file"],
      ["events.jsonl", "application/x-ndjson", "file"],
      ["meeting.mp3", "audio/mpeg", "file"],
      ["diagram.png", "image/png", "image"],
      ["demo.mp4", "video/mp4", "video"],
    ];
    for (const [name, expectedMime, expectedKind] of samples) {
      const normalized = normalizeRoomFile(name, "application/octet-stream", allowed);
      expect(normalized.contentType).toBe(expectedMime);
      expect(roomFileKind(normalized.contentType)).toBe(expectedKind);
    }
  });

  it("serves code/text/json inline as safe text/plain; charset=utf-8 and blocks html/svg inline execution", () => {
    expect(roomFileDisposition("text/typescript", "inline")).toEqual({
      inline: true,
      contentType: "text/plain; charset=utf-8",
    });
    expect(roomFileDisposition("text/javascript", "inline")).toEqual({
      inline: true,
      contentType: "text/plain; charset=utf-8",
    });
    expect(roomFileDisposition("application/x-ndjson", "inline")).toEqual({
      inline: true,
      contentType: "text/plain; charset=utf-8",
    });
    expect(roomFileDisposition("audio/mpeg", "inline")).toEqual({
      inline: true,
      contentType: "audio/mpeg",
    });
    expect(roomFileDisposition("application/pdf", "inline")).toEqual({
      inline: true,
      contentType: "application/pdf",
    });
    // XSS risky types are never served inline
    expect(roomFileDisposition("text/html", "inline")).toEqual({
      inline: false,
      contentType: "application/octet-stream",
    });
    expect(roomFileDisposition("image/svg+xml", "inline")).toEqual({
      inline: false,
      contentType: "application/octet-stream",
    });
  });

  it("rejects executable extensions not in allowlist", () => {
    expect(() => normalizeRoomFile("installer.exe", "application/octet-stream", allowed)).toThrow();
    expect(() => normalizeRoomFile("bundle.dmg", "application/octet-stream", allowed)).toThrow();
  });
});
