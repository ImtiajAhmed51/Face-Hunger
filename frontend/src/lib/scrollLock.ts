let lockCount = 0;
let savedBodyOverflow = "";
let savedRootOverflow = "";
let savedRootOverscroll = "";

function canScrollInModal(target: EventTarget | null): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== document.body && node !== document.documentElement) {
    const style = window.getComputedStyle(node);
    const overflowY = style.overflowY;
    const overflowX = style.overflowX;
    if (
      ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight + 1) ||
      ((overflowX === "auto" || overflowX === "scroll") && node.scrollWidth > node.clientWidth + 1)
    ) {
      return true;
    }
    if (node.tagName === "DIALOG") break;
    node = node.parentElement;
  }
  return false;
}

function blockBackgroundWheel(event: WheelEvent) {
  if (!canScrollInModal(event.target)) {
    event.preventDefault();
  }
}

/**
 * Ref-counted scroll lock shared by Dialog and PhotoViewer so stacked
 * modals lock both <html> and <body>, block background wheel bleed-through,
 * and never leave scroll stuck on unmount.
 */
export function lockBodyScroll(): () => void {
  if (lockCount++ === 0) {
    savedBodyOverflow = document.body.style.overflow;
    savedRootOverflow = document.documentElement.style.overflow;
    savedRootOverscroll = document.documentElement.style.overscrollBehavior;
    document.body.style.overflow = "hidden";
    document.documentElement.style.overflow = "hidden";
    document.documentElement.style.overscrollBehavior = "none";
    window.addEventListener("wheel", blockBackgroundWheel, { passive: false });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--lockCount === 0) {
      document.body.style.overflow = savedBodyOverflow;
      document.documentElement.style.overflow = savedRootOverflow;
      document.documentElement.style.overscrollBehavior = savedRootOverscroll;
      window.removeEventListener("wheel", blockBackgroundWheel);
    }
  };
}
