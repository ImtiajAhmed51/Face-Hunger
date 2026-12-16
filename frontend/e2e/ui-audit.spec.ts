import { expect, test, type Page } from "@playwright/test";

type ViewportName = "mobile" | "tablet" | "desktop";
type ThemeName = "light" | "dark";

const VIEWPORTS: Record<ViewportName, { width: number; height: number }> = {
  mobile: { width: 390, height: 844 },
  tablet: { width: 820, height: 1180 },
  desktop: { width: 1440, height: 900 },
};

const THEMES: ThemeName[] = ["light", "dark"];

const MOCK_ALBUM_ID = 9001;
const MOCK_COLLECTION_ID = 9002;

interface DiscoveredIds {
  personId: number | null;
  eventId: number | null;
  sampleMedia: Array<Record<string, unknown>>;
}

async function discoverFixtureData(page: Page): Promise<DiscoveredIds> {
  return page.evaluate(async () => {
    const fetchJson = async (url: string) => {
      try {
        const res = await fetch(url);
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      }
    };
    const [people, events, media] = await Promise.all([
      fetchJson("/api/people?limit=1"),
      fetchJson("/api/events?limit=1"),
      fetchJson("/api/media?limit=6"),
    ]);
    const personId = people?.items?.[0]?.id ?? null;
    const eventId = events?.items?.[0]?.id ?? null;
    const sampleMedia = Array.isArray(media?.items) ? media.items.slice(0, 6) : [];
    return { personId, eventId, sampleMedia };
  });
}

async function installPopulatedDetailMocks(page: Page, sampleMedia: Array<Record<string, unknown>>) {
  const coverId = (sampleMedia[0]?.id as number | undefined) ?? null;

  await page.route(`**/api/albums/${MOCK_ALBUM_ID}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: MOCK_ALBUM_ID,
        name: "E2E Sample Album",
        item_count: sampleMedia.length,
        cover_media_id: coverId,
        created_at: "2026-12-14T00:00:00Z",
      }),
    });
  });

  await page.route(`**/api/media?*album=${MOCK_ALBUM_ID}*`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: sampleMedia,
        total: sampleMedia.length,
        page: 1,
        limit: 120,
      }),
    });
  });

  await page.route("**/api/collections", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: [
          {
            id: MOCK_COLLECTION_ID,
            name: "E2E Smart Collection",
            item_count: sampleMedia.length,
            preview_ids: coverId ? [coverId] : [],
          },
        ],
      }),
    });
  });

  await page.route(`**/api/collections/${MOCK_COLLECTION_ID}/items*`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: sampleMedia,
        total: sampleMedia.length,
        page: 1,
        limit: 120,
      }),
    });
  });
}

async function switchThemeInApp(page: Page, viewport: ViewportName, theme: ThemeName) {
  const label = theme === "light" ? "Light" : "Dark";
  if (viewport === "mobile") {
    const openBtn = page.locator('button[aria-label="Open navigation"]');
    await expect(openBtn).toBeVisible();
    await openBtn.click();
    const drawer = page.locator("dialog.navigation-drawer[open]");
    await expect(drawer).toBeVisible();
    await drawer.locator(`button[aria-label="${label}"]`).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
  } else {
    const btn = page.locator(`header.shell-bar button[aria-label="${label}"]`);
    await expect(btn).toBeVisible();
    await btn.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  }
}

async function waitForRouteSettled(page: Page) {
  await page.waitForTimeout(350);
  await page
    .waitForFunction(() => !document.querySelector(".gallery-skeleton"), null, { timeout: 3000 })
    .catch(() => {});
  await page.waitForTimeout(150);
}

async function assertLayoutInvariants(page: Page, viewport: ViewportName, routeLabel: string) {
  const metrics = await page.evaluate((vp) => {
    const scrollWidth = document.documentElement.scrollWidth;
    const innerWidth = window.innerWidth;
    const overflow = scrollWidth > innerWidth + 1;

    const header = document.querySelector<HTMLElement>("header.shell-bar");
    const sidebar = document.querySelector<HTMLElement>("aside.shell-sidebar");
    const headerRect = header ? header.getBoundingClientRect() : null;
    const sidebarRect = sidebar ? sidebar.getBoundingClientRect() : null;

    let sidebarOverlapsHeader = false;
    if (
      vp !== "mobile" &&
      headerRect &&
      sidebarRect &&
      headerRect.height > 0 &&
      sidebarRect.width > 0 &&
      sidebarRect.height > 0
    ) {
      const horizOverlap = sidebarRect.left < headerRect.right - 1 && sidebarRect.right > headerRect.left + 1;
      const vertOverlap = sidebarRect.top < headerRect.bottom - 1 && sidebarRect.bottom > headerRect.top + 1;
      sidebarOverlapsHeader = horizOverlap && vertOverlap;
    }

    let mobileHeaderVisible = true;
    let mobileBottomNavOk = true;
    let mobileBottomNavDetails = "";
    if (vp === "mobile") {
      const openNav = document.querySelector<HTMLElement>('button[aria-label="Open navigation"]');
      const openNavRect = openNav ? openNav.getBoundingClientRect() : null;
      mobileHeaderVisible = Boolean(
        headerRect && headerRect.height > 0 && openNavRect && openNavRect.width > 0 && openNavRect.height > 0,
      );

      const navLinks = Array.from(document.querySelectorAll<HTMLElement>('nav[aria-label="Primary"].bottom-nav a'));
      if (navLinks.length >= 4) {
        const rects = navLinks.map((el) => el.getBoundingClientRect());
        for (let i = 0; i < rects.length; i++) {
          if (rects[i].width < 48) {
            mobileBottomNavOk = false;
            mobileBottomNavDetails = `tab ${i} width=${Math.round(rects[i].width)}px`;
            break;
          }
          if (i > 0 && rects[i].left < rects[i - 1].right - 2) {
            mobileBottomNavOk = false;
            mobileBottomNavDetails = `tab ${i - 1} right=${Math.round(rects[i - 1].right)} overlaps tab ${i} left=${Math.round(rects[i].left)}`;
            break;
          }
        }
      }
    }

    const brokenImages = Array.from(document.querySelectorAll<HTMLImageElement>("img"))
      .filter((img) => {
        const rect = img.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && img.complete && img.naturalWidth === 0;
      })
      .map((img) => img.getAttribute("src") || img.alt || "img");

    return {
      scrollWidth,
      innerWidth,
      overflow,
      sidebarOverlapsHeader,
      mobileHeaderVisible,
      mobileBottomNavOk,
      mobileBottomNavDetails,
      brokenImages,
    };
  }, viewport);

  expect(metrics.overflow, `${routeLabel} (${viewport}): horizontal overflow ${metrics.scrollWidth} > ${metrics.innerWidth}`).toBe(false);
  expect(metrics.sidebarOverlapsHeader, `${routeLabel} (${viewport}): sidebar overlaps topbar header`).toBe(false);
  expect(metrics.mobileHeaderVisible, `${routeLabel} (${viewport}): mobile header / drawer trigger hidden`).toBe(true);
  expect(metrics.mobileBottomNavOk, `${routeLabel} (${viewport}): bottom nav collision (${metrics.mobileBottomNavDetails})`).toBe(true);
  expect(metrics.brokenImages, `${routeLabel} (${viewport}): broken images`).toEqual([]);
}

test.describe("Multi-viewport UI/UX & overlay regression audit", () => {
  let initialTheme: ThemeName = "dark";
  let fixtureData: DiscoveredIds = { personId: null, eventId: null, sampleMedia: [] };

  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext({ viewport: VIEWPORTS.desktop });
    const page = await context.newPage();
    await page.goto("/#/photos", { waitUntil: "domcontentloaded" });
    await waitForRouteSettled(page);
    const current = await page.locator("html").getAttribute("data-theme");
    if (current === "light" || current === "dark") {
      initialTheme = current;
    }
    fixtureData = await discoverFixtureData(page);
    await context.close();
  });

  test.afterAll(async ({ browser }) => {
    const context = await browser.newContext({ viewport: VIEWPORTS.desktop });
    const page = await context.newPage();
    await page.goto("/#/photos", { waitUntil: "domcontentloaded" });
    await waitForRouteSettled(page);
    await switchThemeInApp(page, "desktop", initialTheme);
    await context.close();
  });

  for (const viewportName of Object.keys(VIEWPORTS) as ViewportName[]) {
    for (const theme of THEMES) {
      test(`all 30+ routes pass layout, cascade, and error checks on ${viewportName} (${theme})`, async ({ page }) => {
        const errors: string[] = [];
        page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
        page.on("console", (msg) => {
          if (msg.type() === "error") {
            const text = msg.text();
            if (!text.includes("ERR_ABORTED")) errors.push(`console.error: ${text}`);
          }
        });

        await page.setViewportSize(VIEWPORTS[viewportName]);
        await installPopulatedDetailMocks(page, fixtureData.sampleMedia);

        await page.goto("/#/photos", { waitUntil: "domcontentloaded" });
        await waitForRouteSettled(page);
        await switchThemeInApp(page, viewportName, theme);

        // Verify top-layer toast stack always uses popover="manual" (guards React 19 coercion)
        await expect(page.locator('.toast-stack[popover="manual"]')).toHaveCount(1);
        await expect(page.locator('.toast-stack[popover=""]')).toHaveCount(0);

        const routes = [
          "",
          "overview",
          "photos",
          "timeline",
          "people",
          ...(fixtureData.personId ? [`people/${fixtureData.personId}`] : []),
          "albums",
          `albums/${MOCK_ALBUM_ID}`,
          `collections/${MOCK_COLLECTION_ID}`,
          "events",
          ...(fixtureData.eventId ? [`events/${fixtureData.eventId}`] : []),
          "search",
          "browse",
          "favorites",
          "no-faces",
          "deleted",
          "review",
          "name-people",
          "unknown-people",
          "check-people",
          "together",
          "clusters",
          "cleanup",
          "duplicates",
          "connections",
          "map",
          "person-folders",
          "dataset",
          "storage",
          "health",
          "settings",
          "libraries",
        ];

        for (const route of routes) {
          await page.evaluate((target) => {
            window.location.hash = `#/${target}`;
          }, route);
          await waitForRouteSettled(page);

          if (route === `albums/${MOCK_ALBUM_ID}`) {
            await expect(page.getByRole("heading", { name: "E2E Sample Album" })).toBeVisible();
            await expect(page.locator("a.back-link")).toBeVisible();
          }
          if (route === `collections/${MOCK_COLLECTION_ID}`) {
            await expect(page.getByRole("heading", { name: "E2E Smart Collection" })).toBeVisible();
            await expect(page.locator("a.back-link")).toBeVisible();
          }

          await assertLayoutInvariants(page, viewportName, `#/${route || "(root)"} [${theme}]`);
        }

        expect(errors, `Runtime errors on ${viewportName} (${theme})`).toEqual([]);
      });
    }
  }

  test("Guest mode (ViewerLibrary) routes pass layout checks across all 3 viewports", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));

    await page.route("**/api/auth/status", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          pin_enabled: true,
          guest_enabled: true,
          is_local_host: false,
          authenticated: true,
          role: "guest",
          viewer_enabled: true,
          viewer_name: "Guest",
        }),
      });
    });
    await installPopulatedDetailMocks(page, fixtureData.sampleMedia);

    for (const viewportName of Object.keys(VIEWPORTS) as ViewportName[]) {
      await page.setViewportSize(VIEWPORTS[viewportName]);
      await page.goto("/#/photos", { waitUntil: "domcontentloaded" });
      await waitForRouteSettled(page);
      await expect(page.getByRole("heading", { name: "Viewer library" })).toBeVisible();
      // Owner-only sidebar must not appear in Guest mode
      await expect(page.locator("aside.shell-sidebar")).toHaveCount(0);

      for (const route of ["photos", "people", "albums", `albums/${MOCK_ALBUM_ID}`]) {
        await page.evaluate((target) => {
          window.location.hash = `#/${target}`;
        }, route);
        await waitForRouteSettled(page);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
        expect(overflow, `Guest #/${route} (${viewportName}): horizontal overflow`).toBe(false);
      }
    }

    expect(errors).toEqual([]);
  });

  test("Interactive overlays: PhotoViewer + stacked ConfirmDialog scroll lock, CommandPalette, and Mobile Drawer", async ({
    page,
  }) => {
    // 1. Desktop: PhotoViewer + stacked ConfirmDialog + wheel scroll lock + two-step Escape
    await page.setViewportSize(VIEWPORTS.desktop);
    await page.goto("/#/photos", { waitUntil: "domcontentloaded" });
    await waitForRouteSettled(page);

    // Toast stack invariant
    await expect(page.locator('.toast-stack[popover="manual"]')).toHaveCount(1);

    // Open first photo tile
    const firstTile = page.locator("main .media-card button, main .timeline-tile, main button:has(img)").first();
    await expect(firstTile).toBeVisible();
    await firstTile.click();

    const viewer = page.locator("dialog.pv-root[open]");
    await expect(viewer).toBeVisible();

    // Both html and body must be scroll-locked
    const lockedStyles = await page.evaluate(() => ({
      htmlOverflow: document.documentElement.style.overflow,
      bodyOverflow: document.body.style.overflow,
      htmlOverscroll: document.documentElement.style.overscrollBehavior,
    }));
    expect(lockedStyles.htmlOverflow).toBe("hidden");
    expect(lockedStyles.bodyOverflow).toBe("hidden");
    expect(lockedStyles.htmlOverscroll).toBe("none");

    // Background page must NOT scroll on mouse.wheel while PhotoViewer is open
    const h1TopBefore = await page.locator("main h1").first().evaluate((el) => el.getBoundingClientRect().top);
    await page.mouse.move(720, 450);
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(150);
    const h1TopAfter = await page.locator("main h1").first().evaluate((el) => el.getBoundingClientRect().top);
    expect(Math.abs(h1TopAfter - h1TopBefore)).toBeLessThan(1);

    // Open stacked ConfirmDialog via viewer menu (Move to trash — do not confirm)
    const moreBtn = viewer.locator('button[aria-label*="More" i], button[aria-haspopup="menu"]').first();
    await expect(moreBtn).toBeVisible();
    await moreBtn.click();
    const deleteMenuItem = viewer.getByRole("menuitem", { name: /delete|trash|remove/i }).first();
    await expect(deleteMenuItem).toBeVisible();
    await deleteMenuItem.click();

    await expect(page.locator("dialog[open]")).toHaveCount(2);

    // Escape #1 closes ConfirmDialog; PhotoViewer stays open and scroll remains locked
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(1);
    await expect(viewer).toBeVisible();
    const stillLocked = await page.evaluate(() => document.documentElement.style.overflow);
    expect(stillLocked).toBe("hidden");

    // Escape #2 closes PhotoViewer and cleanly restores html/body scroll styles
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    const unlockedStyles = await page.evaluate(() => ({
      htmlOverflow: document.documentElement.style.overflow,
      bodyOverflow: document.body.style.overflow,
      htmlOverscroll: document.documentElement.style.overscrollBehavior,
    }));
    expect(unlockedStyles.htmlOverflow).toBe("");
    expect(unlockedStyles.bodyOverflow).toBe("");
    expect(unlockedStyles.htmlOverscroll).toBe("");

    // Verify page scrolls normally again
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(150);
    const h1TopScrolled = await page.locator("main h1").first().evaluate((el) => el.getBoundingClientRect().top);
    expect(h1TopScrolled).toBeLessThan(h1TopBefore - 10);

    // 2. Desktop: CommandPalette (Meta+K / Control+K)
    const modKey = process.platform === "darwin" ? "Meta+k" : "Control+k";
    await page.keyboard.press(modKey);
    const palette = page.locator("dialog[open]");
    await expect(palette).toBeVisible();
    await palette.locator("input").first().fill("settings");
    await expect(palette.getByText(/settings/i).first()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(palette).toHaveCount(0);

    // 3. Mobile: Navigation Drawer
    await page.setViewportSize(VIEWPORTS.mobile);
    await page.waitForTimeout(200);
    const menuBtn = page.locator('button[aria-label="Open navigation"]');
    await expect(menuBtn).toBeVisible();
    await menuBtn.click();
    const drawer = page.locator("dialog.navigation-drawer[open]");
    await expect(drawer).toBeVisible();
    const drawerOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(drawerOverflow).toBe(false);
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
  });
});
