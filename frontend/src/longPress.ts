import { useCallback, useEffect, useRef, type MouseEvent, type PointerEvent } from "react";

const MOVE_TOLERANCE = 10;   // px a finger may drift before the press counts as a scroll

/**
 * Press-and-hold for touch and pen (mouse users have the checkbox and modifier clicks).
 *
 * Spread the returned handlers on an element; ``onLongPress`` receives the element the press started
 * on, so one handler can serve a whole grid. Call ``consumeClick()`` at the top of the click handler:
 * it returns true (once) for the click that ends a long press, which must not also open the item.
 * Scrolling cancels the press: the browser fires pointercancel when it takes over the gesture.
 */
export function useLongPress(onLongPress: (target: HTMLElement) => void, delay = 450) {
  const callback = useRef(onLongPress);
  callback.current = onLongPress;
  const timer = useRef(0);
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const cancel = useCallback(() => {
    window.clearTimeout(timer.current);
    start.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);
  const onPointerDown = useCallback((event: PointerEvent<HTMLElement>) => {
    fired.current = false;
    if (event.pointerType === "mouse" || !event.isPrimary) return;
    const target = event.target as HTMLElement;
    start.current = { x: event.clientX, y: event.clientY };
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      start.current = null;
      fired.current = true;
      navigator.vibrate?.(12);
      callback.current(target);
    }, delay);
  }, [delay]);
  const onPointerMove = useCallback((event: PointerEvent<HTMLElement>) => {
    const origin = start.current;
    if (origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > MOVE_TOLERANCE) cancel();
  }, [cancel]);
  // Android opens a context menu on long press; iOS shows the image callout (blocked in CSS).
  const onContextMenu = useCallback((event: MouseEvent<HTMLElement>) => {
    if (fired.current || start.current) event.preventDefault();
  }, []);
  const consumeClick = useCallback(() => {
    if (!fired.current) return false;
    fired.current = false;
    return true;
  }, []);
  return {
    handlers: { onPointerDown, onPointerMove, onPointerUp: cancel, onPointerCancel: cancel, onContextMenu },
    cancel,
    consumeClick,
  };
}
