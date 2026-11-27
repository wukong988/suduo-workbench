import type { JsonValue, RuntimeInput } from "@suduo/client-contracts";
import { formatAttachedPathHint, formatAttachedTextBlock, tryReadInlineUtf8 } from "../file-input-helper.js";

export function mapRuntimeInputs(inputs: readonly RuntimeInput[]): JsonValue[] {
  return inputs.flatMap((input): JsonValue[] => {
    switch (input.type) {
      case "text":
        return [
          {
            type: "text",
            text: input.text,
            text_elements: [],
          },
        ];
      case "local-image":
        return [
          {
            type: "localImage",
            path: input.path,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
          },
        ];
      case "local-file": {
        const inlineText = tryReadInlineUtf8(input);
        return [
          {
            type: "mention",
            name: input.fileName,
            path: input.path,
          },
          {
            type: "text",
            text: inlineText !== null ? formatAttachedTextBlock(input, inlineText) : formatAttachedPathHint(input),
            text_elements: [],
          },
        ];
      }
      case "image-url":
        return [
          {
            type: "image",
            url: input.url,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
          },
        ];
      case "skill":
        return [
          {
            type: "skill",
            name: input.name,
            path: input.path,
          },
        ];
    }
  });
}
