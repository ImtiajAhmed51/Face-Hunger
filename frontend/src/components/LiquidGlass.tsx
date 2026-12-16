import { useEffect } from "react";

// Real Liquid Glass refraction for the floating bars that content scrolls beneath. Each bar gets a
// displacement map sized to it, which bends the backdrop along the rim like the edge of a lens.
// Only Chromium can use an SVG filter in backdrop-filter; other browsers keep the plain blur.
// Persistent chrome only. Virtualized media cells never need a lens.
const TARGETS = ".shell-bar, .shell-sidebar, .gallery-topbar, .sidebar, .topline, .bottom-nav-tabs, .bottom-nav-search, .selection-bar";
const RIM = 8;
const STRENGTH = 9;
const NS = "http://www.w3.org/2000/svg";

function displacementMap(width: number, height: number, radius: number) {
  // Half resolution is plenty: the map is smooth and is scaled back up by the filter.
  const w = Math.max(1, Math.ceil(width / 2)), h = Math.max(1, Math.ceil(height / 2));
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const image = ctx.createImageData(w, h);
  const r = Math.min(radius, width / 2, height / 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const px = (x + 0.5) * 2, py = (y + 0.5) * 2;
      // Signed distance to the rounded rectangle, and the direction of its nearest edge.
      const qx = Math.abs(px - width / 2) - (width / 2 - r), qy = Math.abs(py - height / 2) - (height / 2 - r);
      const ax = Math.max(qx, 0), ay = Math.max(qy, 0), corner = Math.hypot(ax, ay);
      const depth = Math.max(0, r - corner - Math.min(Math.max(qx, qy), 0));
      let nx = 0, ny = 0;
      if (corner > 0) { nx = ax / corner; ny = ay / corner; } else if (qx > qy) nx = 1; else ny = 1;
      nx *= Math.sign(px - width / 2); ny *= Math.sign(py - height / 2);
      const bend = depth >= RIM ? 0 : (1 - depth / RIM) ** 2;
      const i = (y * w + x) * 4;
      // Sample inward, so the rim gathers the scene from behind the bar as a lens does.
      image.data[i] = 128 - nx * bend * 127;
      image.data[i + 1] = 128 - ny * bend * 127;
      image.data[i + 2] = 128;
      image.data[i + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas.toDataURL("image/png");
}

export function LiquidGlass({ home }: { home: boolean }) {
  useEffect(() => {
    const enabled = matchMedia("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference) and (prefers-reduced-transparency: no-preference) and (forced-colors: none) and (prefers-contrast: no-preference)");
    const bars = document.querySelectorAll<HTMLElement>(TARGETS);
    let frame = 0;
    const move = (event: PointerEvent) => {
      if (!enabled.matches) return;
      const bar = event.currentTarget as HTMLElement;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const bounds = bar.getBoundingClientRect();
        bar.style.setProperty("--light-x", event.clientX - bounds.left + "px");
      });
    };
    const clear = (event: PointerEvent) => {
      cancelAnimationFrame(frame);
      (event.currentTarget as HTMLElement).style.removeProperty("--light-x");
    };
    bars.forEach(bar => {
      bar.addEventListener("pointermove", move, { passive: true });
      bar.addEventListener("pointerleave", clear);
    });
    return () => {
      cancelAnimationFrame(frame);
      bars.forEach(bar => {
        bar.removeEventListener("pointermove", move);
        bar.removeEventListener("pointerleave", clear);
        bar.style.removeProperty("--light-x");
      });
    };
  }, [home]);
  useEffect(() => {
    const quiet = window.matchMedia("(prefers-reduced-transparency: reduce), (forced-colors: active), (prefers-contrast: more)");
    if (!/Chrome\//.test(navigator.userAgent)) return;
    const bars = Array.from(document.querySelectorAll<HTMLElement>("[data-glass-lens]"));
    if (!bars.length) return;
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("width", "0"); svg.setAttribute("height", "0");
    svg.style.position = "absolute";
    document.body.appendChild(svg);
    const sizes = new Map<Element, string>();
    const apply = (element: HTMLElement, index: number) => {
      const { offsetWidth: width, offsetHeight: height } = element;
      const key = `${width}x${height}`;
      if (sizes.get(element) === key) return;
      sizes.set(element, key);
      const id = `liquid-glass-${index}`;
      svg.querySelector(`#${id}`)?.remove();
      if (!width || !height) {
        element.classList.remove("has-lens");
        element.style.removeProperty("--glass-lens");
        return;
      }
      const href = displacementMap(width, height, parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0);
      if (!href) return;
      const filter = document.createElementNS(NS, "filter");
      filter.id = id;
      filter.setAttribute("x", "0"); filter.setAttribute("y", "0");
      filter.setAttribute("width", "100%"); filter.setAttribute("height", "100%");
      filter.setAttribute("color-interpolation-filters", "sRGB");
      const map = document.createElementNS(NS, "feImage");
      map.setAttribute("href", href);
      map.setAttribute("x", "0"); map.setAttribute("y", "0");
      map.setAttribute("width", String(width)); map.setAttribute("height", String(height));
      map.setAttribute("preserveAspectRatio", "none");
      map.setAttribute("result", "map");
      const bend = document.createElementNS(NS, "feDisplacementMap");
      bend.setAttribute("in", "SourceGraphic"); bend.setAttribute("in2", "map");
      bend.setAttribute("scale", String(STRENGTH));
      bend.setAttribute("xChannelSelector", "R"); bend.setAttribute("yChannelSelector", "G");
      filter.append(map, bend);
      svg.appendChild(filter);
      element.style.setProperty("--glass-lens", `url(#${id})`);
      element.classList.add("has-lens");
    };
    const update = () => {
      bars.forEach((bar, index) => {
        if (quiet.matches) {
          bar.classList.remove("has-lens");
          bar.style.removeProperty("--glass-lens");
          svg.querySelector(`#liquid-glass-${index}`)?.remove();
          sizes.delete(bar);
        } else {
          apply(bar, index);
        }
      });
    };
    const observer = new ResizeObserver(update);
    bars.forEach(bar => observer.observe(bar));
    quiet.addEventListener("change", update);
    update();
    return () => {
      quiet.removeEventListener("change", update);
      observer.disconnect();
      svg.remove();
      bars.forEach((element) => { element.classList.remove("has-lens"); element.style.removeProperty("--glass-lens"); });
    };
  }, [home]);
  return null;
}
