import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const playwright = await import("playwright");
const { chromium, devices, webkit } = playwright.default ?? playwright;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const options = {
    allowHeadAssetFallback: false,
    baseUrl: process.env.JII_KOBUSHI_URL || "",
    pagesStrict: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--allow-head-asset-fallback") {
      options.allowHeadAssetFallback = true;
    } else if (arg === "--pages-strict") {
      options.pagesStrict = true;
    } else if (arg === "--base-url") {
      options.baseUrl = argv[index + 1] || "";
      index += 1;
    } else if (arg.startsWith("--base-url=")) {
      options.baseUrl = arg.slice("--base-url=".length);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const explicitUrl = options.baseUrl.trim();

const mimeTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"],
  [".mp3", "audio/mpeg"],
  [".mp4", "video/mp4"],
  [".woff2", "font/woff2"],
  [".ttf", "font/ttf"],
]);

function assertNoDeletedTrackedFiles() {
  const result = spawnSync("git", ["ls-files", "--deleted"], { cwd: repoRoot, encoding: "utf8" });
  if (result.status !== 0) throw new Error("failed to inspect deleted tracked files");
  const deleted = result.stdout.trim();
  if (deleted) throw new Error(`tracked files are missing from the worktree:\n${deleted}`);
}

async function startStaticServer({ allowHeadAssetFallback = false } = {}) {
  const server = createServer(async (request, response) => {
    let requestedPath = "";
    try {
      const parsed = new URL(request.url ?? "/", "http://127.0.0.1");
      const pathname = decodeURIComponent(parsed.pathname === "/" ? "/index.html" : parsed.pathname);
      requestedPath = path.resolve(repoRoot, `.${pathname}`);
      if (!requestedPath.startsWith(`${repoRoot}${path.sep}`) && requestedPath !== repoRoot) {
        response.writeHead(403);
        response.end("forbidden");
        return;
      }
      const fileStat = await stat(requestedPath);
      if (!fileStat.isFile()) {
        response.writeHead(404);
        response.end("not found");
        return;
      }
      response.writeHead(200, {
        "content-type": mimeTypes.get(path.extname(requestedPath).toLowerCase()) ?? "application/octet-stream",
        "cache-control": "no-store",
      });
      createReadStream(requestedPath).pipe(response);
    } catch {
      if (allowHeadAssetFallback) {
        const relPath = path.relative(repoRoot, requestedPath).replaceAll(path.sep, "/");
        const gitShow = relPath && !relPath.startsWith("..")
          ? spawnSync("git", ["show", `HEAD:${relPath}`], { cwd: repoRoot, encoding: "buffer", maxBuffer: 80 * 1024 * 1024 })
          : null;
        if (gitShow?.status === 0 && gitShow.stdout?.length) {
          response.writeHead(200, {
            "content-type": mimeTypes.get(path.extname(requestedPath).toLowerCase()) ?? "application/octet-stream",
            "cache-control": "no-store",
          });
          response.end(gitShow.stdout);
          return;
        }
      }
      response.writeHead(404);
      response.end("not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return { server, url: `http://127.0.0.1:${address.port}/` };
}

function pageOptionsFor(optionsOrViewport) {
  if (optionsOrViewport?.viewport) return optionsOrViewport;
  return { viewport: optionsOrViewport };
}

async function withPage(browser, optionsOrViewport, test) {
  const page = await browser.newPage(pageOptionsFor(optionsOrViewport));
  const pageErrors = [];
  const consoleErrors = [];
  const networkErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("response", (response) => {
    if (response.status() >= 400) networkErrors.push(`${response.status()} ${response.url()}`);
  });
  await test(page, { pageErrors, consoleErrors, networkErrors });
  await page.close();
  if (pageErrors.length || consoleErrors.length || networkErrors.length) {
    throw new Error([
      "browser errors:",
      `page=${pageErrors.join("\n") || "none"}`,
      `console=${consoleErrors.join("\n") || "none"}`,
      `network=${networkErrors.join("\n") || "none"}`,
    ].join("\n"));
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// page.evaluate and keyboard calls have no timeout of their own, so a stalled page would hang the smoke run.
async function withinMs(ms, label, run) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const MOBILE_PORTRAIT_PAGE = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
};

const NARROW_DESKTOP_PAGE = {
  viewport: { width: 390, height: 844 },
};

const TOUCH_DESKTOP_NARROW_PAGE = {
  viewport: { width: 500, height: 900 },
  isMobile: false,
  hasTouch: true,
};

const IPHONE_WEBKIT_PAGE = devices["iPhone 13"] ?? {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
};

async function assertElementInViewport(page, selector, label = selector) {
  const box = await page.locator(selector).boundingBox();
  const viewport = page.viewportSize();
  assert(box, `${label} has no bounding box`);
  assert(viewport, `${label}: missing viewport size`);
  assert(box.width > 0 && box.height > 0, `${label} is not visible: ${JSON.stringify(box)}`);
  assert(box.x >= -1 && box.y >= -1, `${label} starts outside viewport: ${JSON.stringify(box)}`);
  assert(box.x + box.width <= viewport.width + 1, `${label} exceeds viewport width: ${JSON.stringify({ box, viewport })}`);
  assert(box.y + box.height <= viewport.height + 1, `${label} exceeds viewport height: ${JSON.stringify({ box, viewport })}`);
}

async function assertElementClickable(page, selector, label = selector) {
  await assertElementInViewport(page, selector, label);
  await page.locator(selector).click({ trial: true });
}

function localHeadCommit() {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : "";
}

async function assertProductionVersion(url) {
  if (!url.includes("minougun.github.io/jijii-kobushi")) return;
  const versionUrl = new URL("version.json", url).toString();
  const response = await fetch(versionUrl, { cache: "no-store" });
  assert(response.ok, `production version metadata missing: ${response.status} ${versionUrl}`);
  const payload = await response.json();
  assert(payload.gameId === "jii-kobushi", `unexpected production gameId: ${payload.gameId}`);
  assert(/^[0-9a-f]{40}$/i.test(payload.commit ?? ""), `invalid production commit: ${payload.commit}`);
  const expected = process.env.JII_KOBUSHI_EXPECT_COMMIT || localHeadCommit();
  if (expected) {
    assert(payload.commit === expected, `production commit mismatch: expected ${expected}, got ${payload.commit}`);
  }
}

async function openTitle(page) {
  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.locator("#primaryButton").waitFor({ state: "visible" });
  const phase = await page.evaluate(() => document.documentElement.dataset.phase);
  if (phase === "opening") {
    await page.locator("#primaryButton").click();
    await page.locator("#openSettingsButton").waitFor({ state: "visible" });
  }
}

async function isVisibleButton(page, selector) {
  return page.locator(selector).evaluate((button) => !button.hidden && getComputedStyle(button).display !== "none").catch(() => false);
}

async function reachBattle(page) {
  await openTitle(page);
  await page.locator("#primaryButton").click();
  for (let attempt = 0; attempt < 24; attempt += 1) {
    const phase = await page.evaluate(() => document.documentElement.dataset.phase);
    if (phase === "battle") break;
    if (await isVisibleButton(page, "#skipButton")) {
      await page.locator("#skipButton").click();
    } else if (await isVisibleButton(page, "#primaryButton")) {
      await page.locator("#primaryButton").click();
    }
    await page.waitForTimeout(140);
  }
  await page.waitForFunction(() => document.documentElement.dataset.phase === "battle", null, { timeout: 10000 });
}

async function reachPausedBattle(page) {
  await reachBattle(page);
  await page.keyboard.press("Escape");
  await page.locator("#pauseMenu").waitFor({ state: "visible" });
}

async function assertStorageFailureAnnounced(page, expected = "保存できませんでした") {
  await page.waitForFunction((text) => document.querySelector("#srJudgeStatus")?.textContent?.includes(text), expected, { timeout: 2500 });
}

async function runWebKitMobileSmoke() {
  let browser = null;
  try {
    browser = await webkit.launch();
  } catch (error) {
    if (process.env.JII_KOBUSHI_REQUIRE_WEBKIT === "1") throw error;
    console.warn(`webkit mobile smoke skipped: ${error.message}`);
    return;
  }
  try {
    await withPage(browser, IPHONE_WEBKIT_PAGE, async (page) => {
      await page.addInitScript(() => {
        Object.defineProperty(Element.prototype, "requestFullscreen", {
          configurable: true,
          value: undefined,
        });
        try {
          Object.defineProperty(screen, "orientation", {
            configurable: true,
            value: {},
          });
        } catch {
        }
      });
      await page.goto(baseUrl, { waitUntil: "networkidle" });
      await page.waitForFunction(() => document.documentElement.classList.contains("mobileLandscapeDefault"));
      await assertElementClickable(page, "#primaryButton", "webkit mobile opening primary");
      await reachBattle(page);
      await page.waitForFunction(() => document.documentElement.classList.contains("mobileLandscapeDefault"));
      await assertElementClickable(page, "#mobileTapPad", "webkit mobile battle tap pad");
      await assertElementClickable(page, "#pauseButton", "webkit mobile pause button");
    });
  } finally {
    await browser.close();
  }
}

if (options.pagesStrict && !explicitUrl) assertNoDeletedTrackedFiles();
const local = explicitUrl ? null : await startStaticServer({ allowHeadAssetFallback: options.allowHeadAssetFallback });
const baseUrl = explicitUrl || local.url;
if (explicitUrl) await assertProductionVersion(baseUrl);
const browser = await chromium.launch();

try {
  await withPage(browser, { width: 1280, height: 720 }, async (page) => {
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.locator("#primaryButton").waitFor({ state: "visible" });
    assert(await page.locator('meta[property="og:title"]').count() === 1, "missing og:title");
    assert(await page.locator("#difficultySelect[role='radiogroup']").count() === 1, "difficulty radiogroup missing");
    assert(await page.locator("#srGameNarration").count() === 1, "sr narration region missing");
    assert(await page.locator("#srJudgeStatus").count() === 1, "sr judge region missing");
  });

  await withPage(browser, MOBILE_PORTRAIT_PAGE, async (page) => {
    await page.addInitScript(() => {
      window.__orientationRequests = { fullscreen: 0, lock: 0 };
      Element.prototype.requestFullscreen = () => {
        window.__orientationRequests.fullscreen += 1;
        return Promise.reject(new DOMException("stub fullscreen denied", "NotAllowedError"));
      };
      try {
        Object.defineProperty(screen, "orientation", {
          configurable: true,
          value: {
            lock: () => {
              window.__orientationRequests.lock += 1;
              return Promise.reject(new DOMException("stub orientation denied", "NotAllowedError"));
            },
          },
        });
      } catch {
      }
    });
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.documentElement.classList.contains("mobileLandscapeDefault"));
    const shellMetrics = await page.locator(".shell").evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        offsetWidth: element.offsetWidth,
        offsetHeight: element.offsetHeight,
        transform: style.transform,
      };
    });
    assert(shellMetrics.offsetWidth > shellMetrics.offsetHeight, `mobile portrait did not use landscape layout: ${JSON.stringify(shellMetrics)}`);
    assert(shellMetrics.transform !== "none", `mobile landscape shell is not rotated: ${JSON.stringify(shellMetrics)}`);
    const hintVisible = await page.locator("#portraitHint").evaluate((element) => !element.hidden && getComputedStyle(element).display !== "none");
    assert(!hintVisible, "portrait hint should not cover default landscape display");
    await assertElementClickable(page, "#primaryButton", "mobile opening primary");
    await page.locator("#primaryButton").click();
    await page.waitForFunction(() => window.__orientationRequests?.fullscreen === 1 && window.__orientationRequests?.lock === 1);
    await page.locator("#openSettingsButton").waitFor({ state: "visible" });
    await assertElementClickable(page, "#openSettingsButton", "mobile title settings");
    await assertElementClickable(page, "#openHelpButton", "mobile title help");
    await assertElementClickable(page, "button[data-difficulty='easy']", "mobile difficulty easy");
    await assertElementClickable(page, "#primaryButton", "mobile title start");
  });

  await withPage(browser, NARROW_DESKTOP_PAGE, async (page) => {
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.documentElement.dataset.phase === "opening");
    const rotated = await page.evaluate(() => document.documentElement.classList.contains("mobileLandscapeDefault"));
    assert(!rotated, "narrow desktop viewport should not use mobile landscape default");
  });

  await withPage(browser, TOUCH_DESKTOP_NARROW_PAGE, async (page) => {
    await page.addInitScript(() => {
      const nativeMatchMedia = window.matchMedia.bind(window);
      window.matchMedia = (query) => {
        const normalized = String(query).replace(/\s+/g, "");
        const forcedMatches = new Map([
          ["(pointer:coarse)", false],
          ["(hover:none)", false],
          ["(pointer:fine)", true],
          ["(hover:hover)", true],
        ]);
        if (!forcedMatches.has(normalized)) return nativeMatchMedia(query);
        return {
          matches: forcedMatches.get(normalized),
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => true,
        };
      };
      Object.defineProperty(navigator, "maxTouchPoints", {
        configurable: true,
        get: () => 10,
      });
      window.__orientationRequests = { fullscreen: 0, lock: 0 };
      Element.prototype.requestFullscreen = () => {
        window.__orientationRequests.fullscreen += 1;
        return Promise.resolve();
      };
      try {
        Object.defineProperty(screen, "orientation", {
          configurable: true,
          value: {
            lock: () => {
              window.__orientationRequests.lock += 1;
              return Promise.resolve();
            },
          },
        });
      } catch {
      }
    });
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.documentElement.dataset.phase === "opening");
    const rotated = await page.evaluate(() => document.documentElement.classList.contains("mobileLandscapeDefault"));
    assert(!rotated, "touch desktop narrow viewport should not use mobile landscape default");
    await page.locator("#primaryButton").click();
    await page.waitForTimeout(100);
    const requests = await page.evaluate(() => window.__orientationRequests);
    assert(
      requests.fullscreen === 0 && requests.lock === 0,
      `touch desktop should not request fullscreen/orientation lock: ${JSON.stringify(requests)}`,
    );
  });

  await withPage(browser, { width: 844, height: 390 }, async (page) => {
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.evaluate(() => {
      document.documentElement.dataset.phase = "battle";
    });
    const box = await page.locator("#mobileTapPad").boundingBox();
    assert(box && box.width >= 80 && box.height >= 80, `mobile tap pad too small: ${JSON.stringify(box)}`);
  });

  await withPage(browser, MOBILE_PORTRAIT_PAGE, async (page) => {
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.documentElement.classList.contains("mobileLandscapeDefault"));
    await reachBattle(page);
    await assertElementClickable(page, "#mobileTapPad", "mobile battle tap pad");
    await page.locator("#mobileTapPad").click();
    await assertElementClickable(page, "#quickSaveButton", "mobile quick save");
    await assertElementClickable(page, "#pauseButton", "mobile pause button");
    await page.locator("#pauseButton").click();
    await page.locator("#pauseMenu").waitFor({ state: "visible" });
    await assertElementClickable(page, "#resumeButton", "mobile resume button");
    await assertElementClickable(page, "#pauseOffsetButton", "mobile pause offset button");
    await assertElementClickable(page, "#pauseHelpButton", "mobile pause help button");
    await assertElementClickable(page, "#pauseSettingsButton", "mobile pause settings button");
    await page.locator("#pauseOffsetButton").click();
    await assertElementInViewport(page, ".settings", "mobile settings popout");
    await page.keyboard.press("Escape");
    await page.locator("#pauseHelpButton").click();
    await assertElementInViewport(page, "#helpGuide", "mobile help popout");
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      const pauseMenu = document.querySelector("#pauseMenu");
      if (pauseMenu) pauseMenu.hidden = true;
      document.documentElement.dataset.phase = "results";
      const resultSummary = document.querySelector("#resultSummary");
      const overlay = document.querySelector("#overlay");
      const primary = document.querySelector("#primaryButton");
      if (resultSummary) resultSummary.hidden = false;
      if (overlay) {
        overlay.hidden = false;
        overlay.className = "overlay resultOverlay";
      }
      if (primary) {
        primary.hidden = false;
        primary.textContent = "次へ";
      }
    });
    await assertElementClickable(page, "#primaryButton", "mobile results primary");
    await page.evaluate(() => {
      document.documentElement.dataset.phase = "endingVideo";
      const layer = document.querySelector("#endingVideoLayer");
      const skip = document.querySelector("#endingVideoSkip");
      if (layer) layer.hidden = false;
      if (skip) skip.hidden = false;
    });
    await assertElementClickable(page, "#endingVideoSkip", "mobile ending video skip");
  });

  await withPage(browser, { width: 1280, height: 720 }, async (page, observed) => {
    await page.addInitScript(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("forced quota failure", "QuotaExceededError");
      };
    });
    await openTitle(page);
    await page.locator("#openSettingsButton").click();
    await page.locator("#offsetRange").evaluate((input) => {
      input.value = "80";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForTimeout(100);
    assert(observed.pageErrors.length === 0, `storage failure leaked pageerror: ${observed.pageErrors.join("\n")}`);
    await assertStorageFailureAnnounced(page);
  });

  await withPage(browser, { width: 1280, height: 720 }, async (page) => {
    await page.addInitScript(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("forced save failure", "QuotaExceededError");
      };
    });
    await reachPausedBattle(page);
    await page.locator("#saveRunButton").click();
    await assertStorageFailureAnnounced(page);
    const firstDisabled = await page.locator("#pauseLoadFirstButton").evaluate((button) => button.disabled);
    assert(firstDisabled, "failed persistent save should not enable first-loop load slot");
  });

  await withPage(browser, { width: 1280, height: 720 }, async (page) => {
    await page.addInitScript(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("forced quick save failure", "QuotaExceededError");
      };
    });
    await reachPausedBattle(page);
    await page.locator("#quickSaveButton").click();
    await assertStorageFailureAnnounced(page);
    const label = await page.locator("#quickSaveButton").textContent();
    assert(!label.includes("保存済み"), `quick save failure showed success label: ${label}`);
  });

  await withPage(browser, MOBILE_PORTRAIT_PAGE, async (page) => {
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.documentElement.classList.contains("mobileLandscapeDefault"));
    const hintVisible = await page.locator("#portraitHint").evaluate((element) => !element.hidden && getComputedStyle(element).display !== "none");
    assert(!hintVisible, "portrait hint should stay hidden when mobile landscape is default");
  });

  await withPage(browser, { width: 1280, height: 720 }, async (page) => {
    await page.addInitScript(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("forced language save failure", "QuotaExceededError");
      };
    });
    await openTitle(page);
    await page.locator("#openSettingsButton").click();
    await page.locator("#langEnButton").click();
    await page.waitForFunction(() => document.querySelector("#srJudgeStatus")?.textContent?.includes("Could not save"), null, { timeout: 2500 });
  });

  await withPage(browser, { width: 1280, height: 720 }, async (page) => {
    await page.addInitScript(() => {
      Storage.prototype.removeItem = () => {
        throw new DOMException("forced remove failure", "QuotaExceededError");
      };
    });
    page.on("dialog", (dialog) => dialog.accept());
    await openTitle(page);
    await page.locator("#openSettingsButton").click();
    await page.locator("#resetButton").click();
    await page.waitForFunction(() => document.querySelector("#srJudgeStatus")?.textContent?.includes("記録を削除できませんでした"), null, { timeout: 2500 });
  });

  await withPage(browser, { width: 1280, height: 720 }, async (page) => {
    await page.addInitScript(() => {
      Storage.prototype.getItem = () => {
        throw new DOMException("forced load failure", "SecurityError");
      };
    });
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.locator("#primaryButton").waitFor({ state: "visible" });
  });

  await withPage(browser, { width: 1280, height: 720 }, async (page) => {
    await page.addInitScript(() => {
      localStorage.setItem("jiiKobushi:v1", "{broken-json");
    });
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.locator("#primaryButton").waitFor({ state: "visible" });
  });

  await withPage(browser, { width: 1280, height: 720 }, async (page) => {
    await reachPausedBattle(page);
    await page.locator("#pauseOffsetButton").click();
    await page.locator("#settingsRoot, .settings").first().waitFor({ state: "visible" });
    const settingsHidden = await page.locator(".settings").evaluate((element) => element.getAttribute("aria-hidden"));
    assert(settingsHidden !== "true", "open settings popout is aria-hidden");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.documentElement.classList.contains("show-settings-popout"));
    await page.waitForFunction(() => document.activeElement?.id === "pauseOffsetButton", null, { timeout: 1500 });
    const activeAfterSettings = await page.evaluate(() => document.activeElement?.id);
    assert(activeAfterSettings === "pauseOffsetButton", `focus did not return to pause offset button: ${activeAfterSettings}`);

    await page.locator("#pauseHelpButton").click();
    const helpHidden = await page.locator("#helpGuide").evaluate((element) => element.getAttribute("aria-hidden"));
    assert(helpHidden !== "true", "open help popout is aria-hidden");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.documentElement.classList.contains("show-help-popout"));
    await page.waitForFunction(() => document.activeElement?.id === "pauseHelpButton", null, { timeout: 1500 });
    const activeAfterHelp = await page.evaluate(() => document.activeElement?.id);
    assert(activeAfterHelp === "pauseHelpButton", `focus did not return to pause help button: ${activeAfterHelp}`);

    await page.locator("#pauseSettingsButton").click();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.documentElement.classList.contains("show-settings-popout"));
    await page.waitForFunction(() => document.activeElement?.id === "pauseSettingsButton", null, { timeout: 1500 });
    const activeAfterSettingsButton = await page.evaluate(() => document.activeElement?.id);
    assert(activeAfterSettingsButton === "pauseSettingsButton", `focus did not return to pause settings button: ${activeAfterSettingsButton}`);
  });

  await withPage(browser, { width: 1280, height: 720 }, async (page) => {
    await page.addInitScript(() => {
      if (sessionStorage.getItem("legacySettingsSeeded")) return;
      sessionStorage.setItem("legacySettingsSeeded", "1");
      localStorage.setItem("jiiKobushi:v1", JSON.stringify({
        version: 1,
        runLoop: 1,
        runLoops: { easy: 1, normal: 1, hard: 1 },
        runSaves: { firstLoop: null, loopPlus: null },
        clearedStages: [],
        bestScores: {},
        settings: {
          audioEnabled: true,
          inputOffsetMs: -60,
          reducedMotionOverride: "auto",
          difficulty: "normal",
          uiLang: "ja",
          portraitHintDismissed: true,
        },
      }));
    });
    const readSettingsUi = () => page.evaluate(() => ({
      offset: document.querySelector("#offsetRange")?.value,
      bgm: document.querySelector("#bgmVolumeRange")?.value,
      cue: document.querySelector("#cueVolumeRange")?.value,
      bgmLabel: document.querySelector("#bgmVolumeLabel")?.textContent,
      bgmText: document.querySelector("#bgmVolumeText")?.textContent,
      cueText: document.querySelector("#cueVolumeText")?.textContent,
    }));
    await openTitle(page);
    await page.locator("#openSettingsButton").click();
    const legacy = await readSettingsUi();
    assert(legacy.offset === "-60", `saved input offset was discarded by the settings upgrade: ${JSON.stringify(legacy)}`);
    assert(legacy.bgm === "100" && legacy.cue === "100", `volume sliders did not default to 100: ${JSON.stringify(legacy)}`);
    await page.locator("#bgmVolumeRange").evaluate((input) => {
      input.value = "40";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("jiiKobushi:v1")).settings);
    assert(
      saved.inputOffsetMs === -60 && saved.bgmVolume === 40 && saved.cueVolume === 100,
      `volume change was not saved next to the existing settings: ${JSON.stringify(saved)}`,
    );
    await openTitle(page);
    await page.locator("#openSettingsButton").click();
    const reloaded = await readSettingsUi();
    assert(reloaded.bgm === "40" && reloaded.bgmLabel === "40%", `saved music volume was not restored: ${JSON.stringify(reloaded)}`);
    assert(reloaded.bgmText === "曲" && reloaded.cueText === "効果音・合図", `volume labels missing: ${JSON.stringify(reloaded)}`);
    await page.locator("#langEnButton").click();
    const english = await readSettingsUi();
    assert(english.bgmText === "Music" && english.cueText === "Effects & cues", `volume labels are not translated: ${JSON.stringify(english)}`);
  });

  await withPage(browser, { width: 1280, height: 720 }, async (page) => {
    // Holding Space must not count as mashing. Stage 1 Easy opens with 7 tap/hold notes, then a mash
    // at about 8.1 s with a target of 4, so even one extra tap turns its Miss into a Bad.
    await page.addInitScript(() => {
      localStorage.setItem("jiiKobushi:v1", JSON.stringify({
        version: 1,
        runLoop: 1,
        runLoops: { easy: 1, normal: 1, hard: 1 },
        runSaves: { firstLoop: null, loopPlus: null },
        clearedStages: [],
        bestScores: {},
        settings: { audioEnabled: true, inputOffsetMs: 0, difficulty: "easy", uiLang: "ja", portraitHintDismissed: true },
      }));
    });
    const battleState = () => page.evaluate(() => ({
      ...window.__JII_KOBUSHI_DIAGNOSTICS__.snapshot(),
      result: window.__JII_KOBUSHI_DIAGNOSTICS__.runtimeState().result,
    }));
    await withinMs(90000, "held-Space run", async () => {
      await reachBattle(page);
      await page.evaluate(() => {
        window.addEventListener("keydown", (event) => {
          if (event.code === "Space" && !event.repeat && !window.__firstSpacePress) {
            window.__firstSpacePress = window.__JII_KOBUSHI_DIAGNOSTICS__.snapshot();
          }
        }, true);
      });
      await page.keyboard.down("Space");
      const pressed = await page.evaluate(() => window.__firstSpacePress);
      assert(pressed?.difficulty === "easy", `held-Space run is not on Easy: ${JSON.stringify(pressed)}`);
      assert(!pressed.battleClockReady || pressed.currentMs < 0, `first Space press landed after the count-in: ${JSON.stringify(pressed)}`);
      let held = await battleState();
      while (held.phase === "battle" && held.currentMs < 9800) {
        await page.keyboard.down("Space");
        await page.waitForTimeout(33);
        held = await battleState();
      }
      await page.keyboard.up("Space");
      assert(held.phase === "battle" && held.nextUnresolvedIndex >= 8, `held-Space run did not pass the first mash: ${JSON.stringify(held)}`);
      const { perfect, good, bad } = held.result.stats;
      assert(perfect + good + bad === 0, `holding Space scored notes without presses: ${JSON.stringify(held.result.stats)}`);
    });
  });

  await withPage(browser, { width: 1280, height: 720 }, async (page) => {
    // Holding Escape pauses once; key repeat must never resume the game, even for a moment.
    await withinMs(60000, "held-Escape run", async () => {
      await reachBattle(page);
      await page.evaluate(() => {
        const menu = document.querySelector("#pauseMenu");
        let shown = false;
        window.__pauseMenuHiddenAgain = 0;
        new MutationObserver(() => {
          if (!menu.hidden) shown = true;
          else if (shown) window.__pauseMenuHiddenAgain += 1;
        }).observe(menu, { attributes: true, attributeFilter: ["hidden"] });
      });
      await page.keyboard.down("Escape");
      await page.locator("#pauseMenu").waitFor({ state: "visible", timeout: 5000 });
      for (let repeat = 0; repeat < 5; repeat += 1) {
        await page.keyboard.down("Escape");
        await page.waitForTimeout(60);
      }
      await page.keyboard.up("Escape");
      await page.waitForTimeout(300);
      const hiddenAgain = await page.evaluate(() => window.__pauseMenuHiddenAgain);
      const paused = await page.locator("#pauseMenu").isVisible();
      assert(paused && hiddenAgain === 0, `holding Escape resumed the game (pause menu hidden ${hiddenAgain} times, visible at end: ${paused})`);
    });
  });

  await withPage(browser, { width: 1280, height: 720 }, async (page) => {
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
  });

  await runWebKitMobileSmoke();

  console.log(`web ui smoke ok: ${baseUrl}`);
} finally {
  await browser.close();
  await new Promise((resolve) => local?.server.close(resolve) ?? resolve());
}
