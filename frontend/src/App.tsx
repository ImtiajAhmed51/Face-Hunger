import { MediaFilterRail } from "./components/MediaFilterRail";
import { Button } from "@/components/primitives/button";
import { Component, Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Link,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom";
import { useResource } from "./hooks";
import { useDrawerSwipe } from "./useDrawerSwipe";
import { useMobileChrome } from "./useMobileChrome";
import type { Dashboard, Theme } from "./types";
import { useApp } from "./context";
import { saveSettings } from "./queryClient";
import { Icon } from "./components/Icon";
import type { IconName } from "./components/Icon";
import { JobCard } from "./components/JobCard";
import { LiquidGlass } from "./components/LiquidGlass";
import { CommandPalette } from "./components/CommandPalette";
import { Dialog, Empty, Loading } from "./components/ui";
import { Home } from "./pages/Home";
import { Photos, Timeline } from "./pages/Timeline";
import { Libraries, OfflineBanner } from "./components/Libraries";
const Cleanup = lazy(() => import("./pages/Cleanup").then((m) => ({ default: m.Cleanup })));
const CheckPeople = lazy(() => import("./pages/CheckPeople").then((m) => ({ default: m.CheckPeople })));
const NamePeople = lazy(() => import("./pages/NamePeople").then((m) => ({ default: m.NamePeople })));
const UnknownPeople = lazy(() => import("./pages/UnknownPeople").then((m) => ({ default: m.UnknownPeople })));
const PeopleGraph = lazy(() => import("./pages/PeopleGraph").then((m) => ({ default: m.PeopleGraph })));
const Together = lazy(() => import("./pages/Together").then((m) => ({ default: m.Together })));
const Duplicates = lazy(() => import("./pages/Duplicates").then((m) => ({ default: m.Duplicates })));
const Clusters = lazy(() => import("./pages/Clusters").then((m) => ({ default: m.Clusters })));
const People = lazy(() => import("./pages/People").then((m) => ({ default: m.People })));
const PersonProfile = lazy(() => import("./pages/People").then((m) => ({ default: m.PersonProfile })));
const Review = lazy(() => import("./pages/Review").then((m) => ({ default: m.Review })));
const Search = lazy(() => import("./pages/Search").then((m) => ({ default: m.Search })));
const Settings = lazy(() => import("./pages/Settings").then((m) => ({ default: m.Settings })));
const Health = lazy(() => import("./pages/Health").then((m) => ({ default: m.Health })));
const Storage = lazy(() => import("./pages/Storage").then((m) => ({ default: m.Storage })));
const PersonFolders = lazy(() => import("./pages/PersonFolders"));
const Dataset = lazy(() => import("./pages/Dataset").then((m) => ({ default: m.Dataset })));
const GalleryHome = lazy(() => import("./pages/GalleryHome"));
const Events = lazy(() => import("./pages/Events").then((m) => ({ default: m.Events })));
const EventDetail = lazy(() => import("./pages/Events").then((m) => ({ default: m.EventDetail })));
const Albums = lazy(() => import("./pages/Albums").then((m) => ({ default: m.Albums })));
const AlbumDetail = lazy(() => import("./pages/Albums").then((m) => ({ default: m.AlbumDetail })));
const CollectionDetail = lazy(() => import("./pages/Albums").then((m) => ({ default: m.CollectionDetail })));
const Favorites = lazy(() => import("./pages/Albums").then((m) => ({ default: m.Favorites })));
const PlacesMap = lazy(() => import("./pages/PlacesMap"));
const MediaBrowser = lazy(() => import("./pages/MediaBrowser").then((m) => ({ default: m.MediaBrowser })));
const NoFaces = lazy(() => import("./pages/MediaBrowser").then((m) => ({ default: m.NoFaces })));
const DeletedMedia = lazy(() => import("./pages/MediaBrowser").then((m) => ({ default: m.DeletedMedia })));

type NavItem = { to: string; label: string; icon: IconName };
const searchNav: NavItem = { to: "/search", label: "Search", icon: "search" };
const primaryNav: NavItem[] = [
  { to: "/photos", label: "Photos", icon: "photo" },
  searchNav,
  { to: "/people", label: "People", icon: "people" },
  { to: "/albums", label: "Albums", icon: "folder" },
];
const sidebarGroups: { label: string; items: NavItem[] }[] = [
  { label: "Library", items: [
    { to: "/overview", label: "Overview", icon: "home" },
    { to: "/browse", label: "Media browser", icon: "grid" },
    { to: "/favorites", label: "Favorites", icon: "star" },
    { to: "/events", label: "Events", icon: "calendar" },
    { to: "/map", label: "Places", icon: "pin" },
    { to: "/no-faces", label: "No faces", icon: "hidden" },
    { to: "/deleted", label: "Deleted", icon: "trash" },
  ] },
  { label: "Organize", items: [
    { to: "/review", label: "Face review", icon: "review" },
    { to: "/duplicates", label: "Duplicates", icon: "merge" },
    { to: "/cleanup", label: "Cleanup", icon: "cleanup" },
    { to: "/storage", label: "Storage", icon: "drive" },
    { to: "/health", label: "Health", icon: "shield" },
    { to: "/settings", label: "Settings", icon: "settings" },
  ] },
];
const peopleSubViews: { to: string; label: string }[] = [
  { to: "/people", label: "All people" },
  { to: "/together", label: "Together" },
  { to: "/connections", label: "Connections" },
  { to: "/clusters", label: "Clusters" },
];
const reviewSubViews: { to: string; label: string }[] = [
  { to: "/review", label: "Confirm matches" },
  { to: "/name-people", label: "Name people" },
  { to: "/unknown-people", label: "Unknown faces" },
  { to: "/check-people", label: "Check people" },
];
const extraPalettePages = [
  ...peopleSubViews.slice(1),
  ...reviewSubViews.slice(1),
  { to: "/person-folders", label: "Person folders" },
  { to: "/dataset", label: "Face dataset" },
];
const photoViews = [
  { to: "/photos?view=videos", label: "Videos" },
  { to: "/photos?view=recently-added", label: "Recently added" },
];
const navigation = [...primaryNav, ...photoViews, ...sidebarGroups.flatMap(group => group.items), ...extraPalettePages];

const THEME_CHOICES: { value: Theme; label: string; icon: IconName }[] = [
  { value: "light", label: "Light", icon: "sun" },
  { value: "dark", label: "Dark", icon: "moon" },
  { value: "system", label: "Match system", icon: "monitor" },
];
function ThemeSwitch({ showLabels = false }: { showLabels?: boolean }) {
  const { theme, setTheme, notify } = useApp();
  const [saving, setSaving] = useState(false);
  const choose = async (value: Theme) => {
    if (saving || theme === value) return;
    setSaving(true);
    try {
      const saved = await saveSettings({ theme: value });
      document.documentElement.classList.add("theme-switching");
      setTheme(saved.theme);
      window.setTimeout(() => document.documentElement.classList.remove("theme-switching"), 280);
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not save appearance", true);
    } finally {
      setSaving(false);
    }
  };
  return (
    <span className="theme-switch" role="group" aria-label="Appearance" aria-busy={saving || undefined}>
      {THEME_CHOICES.map((choice) => (
        <button key={choice.value} type="button" aria-pressed={theme === choice.value}
          aria-label={choice.label} title={choice.label} disabled={saving} onClick={() => void choose(choice.value)}>
          <Icon name={choice.icon} size={16} />
          {showLabels && <span>{choice.value === "system" ? "System" : choice.label}</span>}
        </button>
      ))}
    </span>
  );
}
function isPrimaryPath(pathname: string, to: string) {
  if (to === "/photos" && ["/videos", "/recently-added", "/timeline"].includes(pathname)) return true;
  if (to === "/people" && ["/together", "/connections", "/clusters"].includes(pathname)) return true;
  if (to === "/review" && ["/name-people", "/unknown-people", "/check-people"].includes(pathname)) return true;
  if (to === "/albums" && pathname.startsWith("/collections/")) return true;
  return pathname === to || pathname.startsWith(`${to}/`);
}

function ContextualSubnav() {
  const { pathname } = useLocation();
  const items = ["/people", "/together", "/connections", "/clusters"].includes(pathname)
    ? peopleSubViews
    : ["/review", "/name-people", "/unknown-people", "/check-people"].includes(pathname)
      ? reviewSubViews
      : null;
  if (!items) return null;
  const icons = items === peopleSubViews
    ? ["people", "merge", "layers", "photo"] as const
    : ["review", "edit", "people", "search"] as const;
  return <div className="photos-page"><MediaFilterRail label="Section views" selected={pathname}
    choices={items.map((item, index) => ({ ...item, key: item.to, icon: icons[index] }))} /></div>;
}

function Brand() {
  return (
    <Link className="brand" to="/" aria-label="Face Hunger home">
      <span className="brand-mark" aria-hidden="true">
        <svg viewBox="0 0 32 32" width="24" height="24" fill="none">
          <path d="M16 4.2c3.2 0 5.8 2.6 5.8 5.8 0 .5-.4.9-.9.9H16V4.2Z" fill="#EA4335" />
          <path d="M27.8 16c0 3.2-2.6 5.8-5.8 5.8-.5 0-.9-.4-.9-.9V16h6.7Z" fill="#FBBC04" />
          <path d="M16 27.8c-3.2 0-5.8-2.6-5.8-5.8 0-.5.4-.9.9-.9H16v6.7Z" fill="#34A853" />
          <path d="M4.2 16c0-3.2 2.6-5.8 5.8-5.8.5 0 .9.4.9.9V16H4.2Z" fill="#4285F4" />
          <circle cx="16" cy="16" r="3.1" fill="currentColor" opacity="0.92" />
        </svg>
      </span>
      <span className="brand-copy">
        <span className="brand-title">Face Hunger</span>
        <small className="brand-sub">Photos</small>
      </span>
    </Link>
  );
}
function SidebarLinks({ onNavigate }: { onNavigate?: () => void }) {
  const { data } = useResource<Dashboard>("/dashboard");
  const { pathname } = useLocation();
  const link = ({ to, label, icon }: NavItem) => {
    const active = isPrimaryPath(pathname, to);
    const reviewCount = to === "/review" && data?.review_count
      ? data.review_count > 999 ? "999+" : String(data.review_count) : "";
    return (
      <Link key={to} to={to} title={label} aria-label={reviewCount ? `${label}, ${reviewCount} awaiting review` : label} onClick={onNavigate}
        aria-current={active ? "page" : undefined} className={`nav-link${active ? " active" : ""}`}>
        <Icon name={icon} size={17} />
        <span>{label}</span>
        {reviewCount && <span className="nav-count">{reviewCount}</span>}
      </Link>
    );
  };
  return (
    <nav className="navigation sidebar-links" aria-label="Main navigation">
      <div className="sidebar-primary">{primaryNav.map(link)}</div>
      {sidebarGroups.map(({ label, items }) => (
        <section key={label} className="sidebar-link-group" aria-label={label}>
          <h2>{label}</h2>
          {items.map(link)}
        </section>
      ))}
    </nav>
  );
}

function BottomNav() {
  const { pathname } = useLocation();
  const libraryTabs = primaryNav.filter(item => item !== searchNav);
  const activeTab = libraryTabs.findIndex(item => isPrimaryPath(pathname, item.to));
  const searchActive = isPrimaryPath(pathname, searchNav.to);
  return (
    <nav className="bottom-nav" aria-label="Primary">
      <div className="bottom-nav-tabs" data-active-tab={activeTab} data-glass-lens>
        <span className="bottom-nav-selection" aria-hidden="true" />
        {libraryTabs.map(({ to, label, icon }, index) => (
          <Link key={to} to={to} aria-current={activeTab === index ? "page" : undefined}
            className="bottom-nav-item">
            <span className="bottom-nav-icon"><Icon name={icon} size={23} /></span>
            <span>{label}</span>
          </Link>
        ))}
      </div>
      <Link className="bottom-nav-item bottom-nav-search" to={searchNav.to}
        data-glass-lens aria-current={searchActive ? "page" : undefined}>
        <span className="bottom-nav-icon"><Icon name={searchNav.icon} size={23} /></span>
        <span>{searchNav.label}</span>
      </Link>
    </nav>
  );
}
export class ErrorBoundary extends Component<
  { children: ReactNode },
  { error: string }
> {
  state = { error: "" };
  static getDerivedStateFromError(error: Error) {
    return { error: error.message };
  }
  componentDidCatch() {
    const page = (window.location.hash || window.location.pathname).split("?", 1)[0];
    void fetch("/api/client-error", {
      method: "POST", headers: { "Content-Type": "application/json", "X-LFS-Request": "1" },
      body: JSON.stringify({ page }),
    }).catch(() => {});
  }
  render() {
    return this.state.error ? (
      <main className="fatal-error">
        <h1>The collection couldn't open.</h1>
        <p>{this.state.error}</p>
        <p>Your files have not been changed. Reload to try again.</p>
        <Button
          className="button primary"
          onClick={() => window.location.reload()}
        >
          Reload application
        </Button>
      </main>
    ) : (
      this.props.children
    );
  }
}

export function App({ sessionBanner }: { sessionBanner?: ReactNode }) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return localStorage.getItem("lfs-sidebar-collapsed") === "true"; } catch { return false; }
  });
  const changeSidebar = (collapsed: boolean) => {
    setSidebarCollapsed(collapsed);
    try { localStorage.setItem("lfs-sidebar-collapsed", String(collapsed)); } catch { /* optional */ }
  };
  useEffect(() => {
    document.documentElement.classList.toggle("sidebar-collapsed", sidebarCollapsed);
    return () => document.documentElement.classList.remove("sidebar-collapsed");
  }, [sidebarCollapsed]);
  const [mobileNav, setMobileNav] = useState<"closed" | "open" | "closing">("closed");
  const mobileNavOpen = mobileNav !== "closed";
  const openMobileNav = useCallback(() => setMobileNav("open"), []);
  const closeMobileNav = useCallback(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    setMobileNav(state => state === "open" && !reduced ? "closing" : reduced ? "closed" : state);
  }, []);
  useDrawerSwipe(mobileNav, openMobileNav, closeMobileNav);
  useEffect(() => {
    if (mobileNav !== "closing") return;
    // Finish closing if the animation is disabled or cancelled while running.
    const timer = window.setTimeout(() => setMobileNav("closed"), 300);
    return () => window.clearTimeout(timer);
  }, [mobileNav]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const focusSearch = useRef(false);
  const [searchFocusRequest, setSearchFocusRequest] = useState(0);
  const consumeSearchFocus = useCallback(() => {
    queueMicrotask(() => {
      focusSearch.current = false;
      setSearchFocusRequest(0);
    });
  }, []);
  const location = useLocation();
  const galleryHome = location.pathname === "/";
  const navigate = useNavigate();
  const main = useRef<HTMLElement>(null);
  const mobileHeader = useRef<HTMLElement>(null);
  useMobileChrome(location.pathname, mobileHeader);
  // Keep the current destination visible when the sidebar is taller than the window.
  useEffect(() => {
    document.querySelector('.sidebar .nav-link.active')?.scrollIntoView?.({ block: 'nearest' });
  }, [location.pathname, sidebarCollapsed]);
  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 721px)");
    const dismissOnDesktop = () => { if (desktop.matches) setMobileNav("closed"); };
    desktop.addEventListener("change", dismissOnDesktop);
    return () => desktop.removeEventListener("change", dismissOnDesktop);
  }, []);
  useEffect(() => {
    closeMobileNav();
    if (location.pathname !== "/search" || !focusSearch.current) main.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: "instant" });
  }, [location.pathname, closeMobileNav]);
  useEffect(() => {
    const page =
      (location.pathname === "/photos" ? photoViews.find(item => item.to === location.pathname + location.search)?.label : undefined) ??
      navigation.find(item => item.to === location.pathname)?.label ??
      ({ "/videos": "Videos", "/recently-added": "Recently added", "/timeline": "Timeline" } as Record<string, string>)[location.pathname] ??
      (location.pathname === "/" ? "Gallery" : location.pathname.startsWith("/people/") ? "Person" : "Collection");
    document.title = `${page} - Face Hunger`;
  }, [location.pathname, location.search]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey) && !event.altKey) {
        if (document.querySelector("dialog[open]:not(.command-palette)")) return;
        event.preventDefault();
        setPaletteOpen((value) => !value);
        return;
      }
      if (
        event.key !== "/" ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        document.querySelector("dialog[open]")
      )
        return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("input,textarea,select,[contenteditable=true]")
      )
        return;
      event.preventDefault();
      focusSearch.current = true;
      setSearchFocusRequest(value => value + 1);
      if (location.pathname !== "/search") navigate("/search");
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [navigate, location.pathname]);
  return (
    <>
      <LiquidGlass home={galleryHome} />
      <a
        className="skip-link"
        href="#main-content"
        onClick={(event) => {
          event.preventDefault();
          main.current?.focus();
        }}
      >
        Skip to content
      </a>
      <div aria-hidden="true" className="shell-mesh" />
      <header className="topline shell-bar" ref={mobileHeader}>
          <Button className="icon-button sidebar-toggle" type="button" onClick={() => changeSidebar(!sidebarCollapsed)}
            aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!sidebarCollapsed} aria-controls="desktop-navigation" title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}>
            <Icon name="menu" />
          </Button>
          <Button type="button" className="icon-button shell-menu" aria-label="Open navigation" title="Open navigation" aria-haspopup="dialog" aria-expanded={mobileNavOpen} onClick={openMobileNav}><Icon name="menu" /></Button>
          <Brand />
          <form className="topbar-search" role="search" onSubmit={(event) => {
            event.preventDefault();
            const q = new FormData(event.currentTarget).get("q")?.toString().trim() ?? "";
            navigate(q ? `/search?q=${encodeURIComponent(q)}` : "/search");
          }}>
            <Icon name="search" size={20} />
            <input name="q" type="search" aria-label="Search your photos" placeholder="Search your photos" autoComplete="off" />
          </form>
          <span className="inline-actions">
            <ThemeSwitch />
            <Button type="button" className="button ghost small" onClick={() => setPaletteOpen(true)}
              aria-keyshortcuts="Control+K Meta+K">
              <Icon name="search" size={14} />
              Quick actions <kbd>⌘K</kbd>
            </Button>
            <Link className="device-pill" to="/settings">
              <span className="device-pill-dot" aria-hidden="true" />
              <Icon name="shield" size={14} />
              <span>On your device</span>
            </Link>
          </span>
      </header>
      <aside className="sidebar shell-sidebar" id="desktop-navigation">
        <SidebarLinks />
        <div className="sidebar-bottom"><JobCard compact /></div>
      </aside>
      <Dialog
        open={mobileNavOpen}
        onClose={closeMobileNav}
        title="Face Hunger"
        busy={mobileNav === "closing"}
        className={`navigation-drawer${mobileNav === "closing" ? " is-closing" : ""}`}
        onAnimationEnd={event => {
          if (event.target === event.currentTarget && event.animationName === "navigation-drawer-out") setMobileNav("closed");
        }}
      >
        <div inert={mobileNav === "closing"}>
          <div className="drawer-theme-row"><span aria-hidden="true">Appearance</span><ThemeSwitch showLabels /></div>
          <SidebarLinks onNavigate={closeMobileNav} />
        </div>
      </Dialog>
      <main id="main-content" className="main-content shell-content" tabIndex={-1} ref={main}>
        {sessionBanner}
        <OfflineBanner />
        <div className="page-content" data-library-page={location.pathname.split("/")[1]}>
        <ContextualSubnav />
        <div key={location.pathname} className="route-stage">
        <Suspense fallback={<Loading />}>
        <Routes>
          <Route path="/" element={<GalleryHome />} />
          <Route path="/overview" element={<Home />} />
          <Route path="/photos" element={<Photos />} />
          <Route path="/recently-added" element={<Photos legacyView="recently-added" />} />
          <Route path="/people" element={<People />} />
          <Route path="/people/:id" element={<PersonProfile />} />
          <Route path="/clusters" element={<Clusters />} />
          <Route path="/browse" element={<MediaBrowser />} />
          <Route path="/videos" element={<Photos legacyView="videos" />} />
          <Route path="/no-faces" element={<NoFaces />} />
          <Route path="/deleted" element={<DeletedMedia />} />
          <Route path="/search" element={<Search focusRequest={searchFocusRequest} onFocusHandled={consumeSearchFocus} />} />
          <Route path="/review" element={<Review />} />
          <Route path="/check-people" element={<CheckPeople />} />
          <Route path="/name-people" element={<NamePeople />} />
          <Route path="/unknown-people" element={<UnknownPeople />} />
          <Route path="/connections" element={<PeopleGraph />} />
          <Route path="/together" element={<Together />} />
          <Route path="/duplicates" element={<Duplicates />} />
          <Route path="/cleanup" element={<Cleanup />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/health" element={<Health />} />
          <Route path="/storage" element={<Storage />} />
          <Route path="/person-folders" element={<PersonFolders />} />
          <Route path="/dataset" element={<Dataset />} />
          <Route path="/libraries" element={<Libraries standalone />} />
          <Route path="/timeline" element={<Timeline />} />
          <Route path="/events" element={<Events />} />
          <Route path="/map" element={<PlacesMap />} />
          <Route path="/albums" element={<Albums />} />
          <Route path="/albums/:id" element={<AlbumDetail />} />
          <Route path="/collections/:id" element={<CollectionDetail />} />
          <Route path="/favorites" element={<Favorites />} />
          <Route path="/events/:id" element={<EventDetail />} />
          <Route
            path="*"
            element={
              <Empty
                icon="search"
                title="This room hasn't been found"
                description="That page isn't part of this collection."
              >
                <Link className="button primary" to="/photos">
                  Back to photos
                </Link>
              </Empty>
            }
          />
        </Routes>
        </Suspense>
        </div>
        </div>
      </main>
      <BottomNav />
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)}
        pages={navigation.map((item) => ({ to: item.to, label: item.label, icon: "icon" in item ? (item.icon as IconName) : undefined }))} />
    </>
  );
}
