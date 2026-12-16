import { useEffect } from "react";

type DrawerState = "closed" | "open" | "closing";

export function useDrawerSwipe(state: DrawerState, open: () => void, close: () => void) {
  useEffect(() => {
    if (state === "closing") return;

    const mobile = window.matchMedia("(max-width: 720px)");
    let start: Touch | undefined;
    const clear = () => { start = undefined; };

    const onStart = (event: TouchEvent) => {
      clear();
      if (!mobile.matches || event.touches.length !== 1 || !(event.target instanceof Element)) return;
      if (event.target.closest("input, textarea, select, [contenteditable=true]")) return;

      const touch = event.touches[0];
      if (state === "open") {
        if (!event.target.closest("dialog.navigation-drawer[open]")) return;
      } else {
        if (touch.clientX > 24 || document.querySelector('dialog[open], [aria-modal="true"]')) return;
      }
      start = touch;
    };

    const onMove = (event: TouchEvent) => {
      if (!start) return;
      const touch = event.touches[0];
      if (event.touches.length !== 1 || touch.identifier !== start.identifier) {
        clear();
        return;
      }
      const dx = Math.abs(touch.clientX - start.clientX);
      const dy = Math.abs(touch.clientY - start.clientY);
      if (dy > 12 && dy >= dx) clear();
    };

    const onEnd = (event: TouchEvent) => {
      const origin = start;
      clear();
      if (!origin || event.touches.length) return;
      const touch = Array.from(event.changedTouches).find(item => item.identifier === origin.identifier);
      if (!touch) return;
      const dx = touch.clientX - origin.clientX;
      const dy = touch.clientY - origin.clientY;
      if (Math.abs(dx) < 54 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      if (state === "closed" && dx > 0) open();
      if (state === "open" && dx < 0) close();
    };

    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: true });
    document.addEventListener("touchend", onEnd, { passive: true });
    document.addEventListener("touchcancel", clear, { passive: true });
    return () => {
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", clear);
    };
  }, [state, open, close]);
}
