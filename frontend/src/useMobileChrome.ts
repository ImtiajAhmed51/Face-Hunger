import { useEffect, type RefObject } from "react";

/** Keep the painted top edge and the browser's fallback theme color in step. */
export function useMobileChrome(pathname: string, header: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = document.documentElement;
    const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const mobile = window.matchMedia("(max-width: 720px)");
    let frame = 0;

    const sync = () => {
      frame = 0;
      const scrolling = window.scrollY > 8 && mobile.matches;
      const hero = pathname === "/" ? document.querySelector(".gallery-hero") : null;
      const overHero = scrolling && hero && hero.getBoundingClientRect().bottom > (header.current?.offsetHeight ?? 0);
      const tone = overHero ? "hero" : scrolling ? "scrolled" : "top";
      if (root.dataset.mobileChrome !== tone) root.dataset.mobileChrome = tone;
      const styles = getComputedStyle(root);
      const color = styles.getPropertyValue("--mobile-chrome-color").trim()
        || styles.getPropertyValue("--pu-bg").trim();
      if (themeColor && color && themeColor.content !== color) themeColor.content = color;
    };

    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(sync); };
    const theme = new MutationObserver(schedule);
    theme.observe(root, { attributes: true, attributeFilter: ["data-theme", "data-viewer-open"] });
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    mobile.addEventListener("change", schedule);
    sync();
    return () => {
      window.cancelAnimationFrame(frame);
      theme.disconnect();
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      mobile.removeEventListener("change", schedule);
      delete root.dataset.mobileChrome;
    };
  }, [pathname, header]);
}
