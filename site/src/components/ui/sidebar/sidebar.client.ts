/** Keeps the sidebar's scroll across pages, and the current page in view when the phone's drawer opens. */
import { mount } from "@cloudflare/nimbus-docs/client";

const STORAGE_KEY = "sidebar-state";

mount("[data-nb-sidebar][data-nb-sidebar-persist]", (root) => {
  // The tree's scrollable wrapper, shared between the desktop rail and the drawer.
  const host = root.closest<HTMLElement>("[data-nb-sidebar-tree]") ?? root;
  const hash = root.dataset.nbSidebarHash ?? "";

  const saved = (): number | null => {
    try {
      const state = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "null");
      return state?.hash === hash && typeof state.scroll === "number" ? state.scroll : null;
    } catch {
      return null;
    }
  };
  // A hidden tree (the rail on a phone) reads scrollTop 0: its last visible scroll stays.
  const save = () => {
    if (host.clientHeight === 0) return;
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ hash, scroll: host.scrollTop }));
    } catch {}
  };
  const restore = () => {
    const scroll = saved();
    if (scroll !== null) host.scrollTop = scroll;
    const active = root.querySelector("[aria-current='page']");
    if (!active) return;
    const box = host.getBoundingClientRect();
    const item = active.getBoundingClientRect();
    if (item.top < box.top || item.bottom > box.bottom) {
      host.scrollTop += item.top - box.top - box.height / 2 + item.height / 2;
    }
  };

  let visible = host.clientHeight > 0;
  const resize = new ResizeObserver(() => {
    const now = host.clientHeight > 0;
    if (now && !visible) restore();
    visible = now;
  });
  resize.observe(host);

  let raf = 0;
  const onScroll = () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(save);
  };
  host.addEventListener("scroll", onScroll);
  window.addEventListener("pagehide", save);

  return () => {
    resize.disconnect();
    cancelAnimationFrame(raf);
    host.removeEventListener("scroll", onScroll);
    window.removeEventListener("pagehide", save);
  };
});
