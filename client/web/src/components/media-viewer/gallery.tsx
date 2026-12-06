import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { MediaItem } from "./model.js";

/**
 * 一处「可以左右切换」的范围（讨论房间、话题、需求详情、一条会话消息、一段 Markdown）。
 * 范围里的各个文件陈列登记自己的文件与位置，打开时按页面上的先后排成一列，查看器在它们之间切换。
 */

interface Registration {
  items: readonly MediaItem[];
  anchor: () => Element | null;
}

interface GalleryScope {
  register(id: symbol, registration: Registration): () => void;
  open(id: symbol, key: string): void;
}

const GalleryContext = createContext<GalleryScope | null>(null);

const MediaViewer = lazy(() => import("./MediaViewer.js").then((module) => ({ default: module.MediaViewer })));

/** 按页面上的先后排：没挂上页面的排最后，同一个登记里保持原顺序。 */
function ordered(registrations: Map<symbol, Registration>): Array<{ id: symbol; items: readonly MediaItem[] }> {
  return [...registrations.entries()]
    .map(([id, registration]) => ({ id, items: registration.items, element: registration.anchor() }))
    .sort((left, right) => {
      if (left.element === null || right.element === null) return left.element === null ? (right.element === null ? 0 : 1) : -1;
      if (left.element === right.element) return 0;
      return left.element.compareDocumentPosition(right.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });
}

/**
 * 切换范围。`inherit`：外面已经有范围时并进外面的（文件陈列、Markdown 这种自己不知道外面有没有的用它），
 * 没有时自己就是一个范围。
 */
export function MediaGallery({ children, inherit = false }: { children: ReactNode; inherit?: boolean }) {
  const outer = useContext(GalleryContext);
  if (inherit && outer !== null) return <>{children}</>;
  return <GalleryRoot>{children}</GalleryRoot>;
}

function GalleryRoot({ children }: { children: ReactNode }) {
  const registrations = useRef(new Map<symbol, Registration>());
  const [view, setView] = useState<{ items: readonly MediaItem[]; index: number } | null>(null);
  const scope = useMemo<GalleryScope>(
    () => ({
      register(id, registration) {
        registrations.current.set(id, registration);
        return () => {
          registrations.current.delete(id);
        };
      },
      open(id, key) {
        const items: MediaItem[] = [];
        let index = -1;
        for (const entry of ordered(registrations.current)) {
          for (const item of entry.items) {
            if (entry.id === id && item.key === key && index < 0) index = items.length;
            items.push(item);
          }
        }
        if (index >= 0) setView({ items, index });
      },
    }),
    [],
  );
  return (
    <GalleryContext.Provider value={scope}>
      {children}
      {view === null ? null : (
        <Suspense fallback={null}>
          <MediaViewer items={view.items} index={view.index} onClose={() => setView(null)} />
        </Suspense>
      )}
    </GalleryContext.Provider>
  );
}

/**
 * 登记一组文件，返回挂在它们外层元素上的 ref 与「打开第几个」。items 要稳定（调用方 useMemo），变了会重新登记。
 * 没有任何范围时（单独渲染的组件、测试）打开不做事：用到它的组件外面都包了 `<MediaGallery inherit>`。
 */
export function useMediaItems(items: readonly MediaItem[]): {
  anchorRef: (element: Element | null) => void;
  open(key: string): void;
} {
  const scope = useContext(GalleryContext);
  const id = useRef(Symbol("media-items")).current;
  const anchor = useRef<Element | null>(null);
  useEffect(() => scope?.register(id, { items, anchor: () => anchor.current }), [scope, id, items]);
  const anchorRef = useCallback((element: Element | null) => {
    anchor.current = element;
  }, []);
  const open = useCallback((key: string) => scope?.open(id, key), [scope, id]);
  return { anchorRef, open };
}
