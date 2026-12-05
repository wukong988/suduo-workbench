import { createContext, useContext } from "react";

/**
 * 手机底部面板的层级（手机端适配对等修复 F1）：在已打开的底部面板 / 自适应菜单里再开一个时，
 * 里层用 vaul 的 `Drawer.NestedRoot`、层级比外层高一档，点里层不会被外层当成「点到外面」而关掉。
 * 0 表示不在任何底部面板里。
 */
export const SheetLayerContext = createContext(0);

export function useSheetLayer(): number {
  return useContext(SheetLayerContext);
}

/** 第 depth 层面板的 z-index：最外层与原来一样是 60，每嵌一层加 10。 */
export function sheetLayerZIndex(depth: number): number {
  return 60 + depth * 10;
}
