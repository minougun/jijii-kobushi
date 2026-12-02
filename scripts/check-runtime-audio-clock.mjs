import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const playwright = await import("playwright");
const { chromium, errors } = playwright.default ?? playwright;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function startStaticServer() {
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
      response.writeHead(404);
      response.end("not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return { server, url: `http://127.0.0.1:${address.port}/` };
}

function runLoops(loop) {
  return { easy: loop, normal: loop, hard: loop };
}

function savedRunFor(stageIndex, loop = 1, audioEnabled = true) {
  return {
    version: 1,
    runLoop: loop,
    runLoops: runLoops(loop),
    runSaves: {
      firstLoop: {
        difficulty: "normal",
        runLoop: loop,
        stageIndex,
        hp: 12,
        maxHp: 12,
        spirit: 0,
        totalScore: 0,
        stageScores: [],
      },
      loopPlus: null,
    },
    clearedStages: [],
    bestScores: {},
    settings: {
      audioEnabled,
      inputOffsetMs: -60,
      reducedMotionOverride: "on",
      difficulty: "normal",
      uiLang: "ja",
      portraitHintDismissed: true,
    },
  };
}

async function advanceToBattle(page) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const phase = await page.evaluate(() => document.documentElement.dataset.phase);
    if (phase === "battle") break;
    const skipVisible = await page.locator("#skipButton").evaluate((button) => !button.hidden && getComputedStyle(button).display !== "none").catch(() => false);
    if (skipVisible) await page.locator("#skipButton").click();
    else {
      const primaryVisible = await page.locator("#primaryButton").evaluate((button) => !button.hidden && getComputedStyle(button).display !== "none").catch(() => false);
      if (primaryVisible) await page.locator("#primaryButton").click();
    }
    await page.waitForTimeout(120);
  }
  await page.waitForFunction(() => document.documentElement.dataset.phase === "battle", null, { timeout: 10000 });
  await page.waitForFunction(() => window.__JII_KOBUSHI_DIAGNOSTICS__?.snapshot().battleClockReady, null, { timeout: 15000 });
}

async function openBattle(page, baseUrl, stageIndex = 0, loop = 1, { audioEnabled = true } = {}) {
  await page.addInitScript((payload) => {
    localStorage.setItem("jiiKobushi:v1", JSON.stringify(payload));
  }, savedRunFor(stageIndex, loop, audioEnabled));
  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.locator("#primaryButton").waitFor({ state: "visible" });
  if ((await page.evaluate(() => document.documentElement.dataset.phase)) === "opening") {
    await page.locator("#primaryButton").click();
    await page.locator("#openSettingsButton").waitFor({ state: "visible" });
  }
  await page.locator("#loadFirstButton").click();
  await advanceToBattle(page);
}

// Records the game's AudioContext, taps everything that reaches the speakers, and counts started oscillators (note cues).
function installAudioProbe() {
  const NativeAudioContext = window.AudioContext;
  const probe = { contexts: [], oscillatorStarts: 0 };
  window.__audioProbe = probe;
  window.AudioContext = class extends NativeAudioContext {
    constructor(...args) {
      super(...args);
      probe.contexts.push(this);
    }
  };
  const nativeConnect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function connect(destination, ...rest) {
    const result = nativeConnect.call(this, destination, ...rest);
    if (destination instanceof AudioDestinationNode) {
      const ctx = this.context;
      if (!ctx.__outputTap) {
        ctx.__outputTap = ctx.createAnalyser();
        ctx.__outputTap.fftSize = 2048;
      }
      nativeConnect.call(this, ctx.__outputTap);
    }
    return result;
  };
  const nativeStart = OscillatorNode.prototype.start;
  OscillatorNode.prototype.start = function start(...args) {
    probe.oscillatorStarts += 1;
    return nativeStart.apply(this, args);
  };
}

async function battleProbe(page) {
  return page.evaluate(() => {
    const diagnostics = window.__JII_KOBUSHI_DIAGNOSTICS__;
    const snapshot = diagnostics.snapshot();
    const runtime = diagnostics.runtimeState();
    return {
      phase: runtime.phase,
      hp: runtime.hp,
      resolvedNoteCount: runtime.resolvedNoteCount,
      currentMs: snapshot.currentMs,
      bgmPlaying: snapshot.bgmSync?.playing === true,
      paused: document.querySelector("#pauseMenu")?.hidden === false,
      ctxState: window.__audioProbe.contexts[0]?.state ?? "none",
      oscillatorStarts: window.__audioProbe.oscillatorStarts,
    };
  });
}

async function outputPeak(page, windowMs = 900) {
  return page.evaluate(async (durationMs) => {
    const tap = window.__audioProbe.contexts[0]?.__outputTap;
    if (!tap) return 0;
    const samples = new Float32Array(tap.fftSize);
    let peak = 0;
    const endAt = performance.now() + durationMs;
    while (performance.now() < endAt) {
      tap.getFloatTimeDomainData(samples);
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return peak;
  }, windowMs);
}

async function waitForBattleMs(page, battleMs) {
  await page.waitForFunction((target) => window.__JII_KOBUSHI_DIAGNOSTICS__.snapshot().currentMs >= target, battleMs, { timeout: 15000 });
}

async function setPageHidden(page, hidden) {
  await page.evaluate((isHidden) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (isHidden ? "hidden" : "visible") });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => isHidden });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

async function pauseBattle(page) {
  await page.keyboard.press("Escape");
  await page.locator("#pauseMenu").waitFor({ state: "visible" });
}

async function resumeBattle(page) {
  await page.locator("#resumeButton").click();
  await page.waitForFunction(() => document.querySelector("#pauseMenu")?.hidden === true, null, { timeout: 5000 });
}

async function changeSettingsDuringBattle(page, change) {
  await pauseBattle(page);
  await page.locator("#pauseSettingsButton").click();
  await page.waitForFunction(() => document.documentElement.classList.contains("show-settings-popout"));
  await change();
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.documentElement.classList.contains("show-settings-popout"));
  await resumeBattle(page);
}

async function setRange(page, selector, value) {
  await page.locator(selector).evaluate((input, nextValue) => {
    input.value = String(nextValue);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
}

const AUDIBLE_PEAK = 0.01;
const SILENT_PEAK = 0.001;
// Stage 1 music peaks near 0.3 at full volume; the short wood-block cues stay under 0.03.
const MUSIC_PEAK = 0.08;

const interruptionScenarios = [
  {
    name: "hidden tab pauses the battle instead of missing notes",
    async run(page, baseUrl) {
      await openBattle(page, baseUrl, 0);
      await waitForBattleMs(page, 0);
      const before = await battleProbe(page);
      await setPageHidden(page, true);
      await page.waitForTimeout(3000);
      const hidden = await battleProbe(page);
      assert(hidden.paused, "hidden tab did not pause the battle");
      assert(hidden.ctxState === "suspended", `hidden tab left the AudioContext ${hidden.ctxState}`);
      assert(
        hidden.resolvedNoteCount === before.resolvedNoteCount && hidden.hp === before.hp,
        `notes were judged while the tab was hidden: ${JSON.stringify({ before, hidden })}`,
      );
      await setPageHidden(page, false);
      await page.evaluate(() => {
        const ctx = window.__audioProbe.contexts[0];
        const nativeResume = ctx.resume.bind(ctx);
        ctx.resume = () => new Promise((resolve) => setTimeout(resolve, 400)).then(nativeResume);
        ctx.restoreResume = () => {
          ctx.resume = nativeResume;
        };
      });
      await page.locator("#resumeButton").click();
      await setPageHidden(page, true);
      await page.waitForTimeout(1200);
      const hiddenDuringResume = await battleProbe(page);
      assert(
        hiddenDuringResume.paused && hiddenDuringResume.ctxState === "suspended",
        `hiding the tab during a pending resume left the battle running: ${JSON.stringify(hiddenDuringResume)}`,
      );
      await setPageHidden(page, false);
      await page.evaluate(() => window.__audioProbe.contexts[0].restoreResume());
      await resumeBattle(page);
      const resumed = await battleProbe(page);
      assert(resumed.currentMs < before.currentMs + 1000, `battle clock jumped over the hidden time: ${before.currentMs} -> ${resumed.currentMs}`);
      assert(resumed.resolvedNoteCount === before.resolvedNoteCount, `notes were missed on return: ${JSON.stringify({ before, resumed })}`);
    },
  },
  {
    name: "pausing during a platform interruption keeps the clock stopped",
    async run(page, baseUrl) {
      await openBattle(page, baseUrl, 0);
      await waitForBattleMs(page, 0);
      const before = await battleProbe(page);
      // The platform reports "interrupted" and later lets the context run again on its own.
      await page.evaluate(() => {
        Object.defineProperty(window.__audioProbe.contexts[0], "state", { configurable: true, get: () => "interrupted" });
      });
      await pauseBattle(page);
      await page.evaluate(() => {
        delete window.__audioProbe.contexts[0].state;
      });
      await page.waitForTimeout(2000);
      const paused = await battleProbe(page);
      assert(paused.ctxState === "suspended", `AudioContext ran under the pause menu after an interruption: ${paused.ctxState}`);
      await resumeBattle(page);
      const resumed = await battleProbe(page);
      assert(resumed.currentMs < before.currentMs + 1000, `battle clock advanced during the pause: ${before.currentMs} -> ${resumed.currentMs}`);
      assert(resumed.resolvedNoteCount === before.resolvedNoteCount, `notes were missed during the pause: ${JSON.stringify({ before, resumed })}`);
    },
  },
  {
    name: "resume leaves the pause only once the AudioContext runs",
    async run(page, baseUrl) {
      await openBattle(page, baseUrl, 0);
      await waitForBattleMs(page, 0);
      const before = await battleProbe(page);
      await pauseBattle(page);
      await page.waitForTimeout(5000);
      await page.evaluate(() => {
        const ctx = window.__audioProbe.contexts[0];
        ctx.nativeResume = ctx.resume.bind(ctx);
        ctx.resume = () => Promise.resolve();
      });
      await page.locator("#resumeButton").click();
      await page.waitForTimeout(300);
      assert((await battleProbe(page)).paused, "resume left the pause while the AudioContext stayed suspended");
      await page.evaluate(() => {
        const ctx = window.__audioProbe.contexts[0];
        ctx.resume = () => new Promise((resolve) => setTimeout(resolve, 500)).then(ctx.nativeResume);
      });
      await page.locator("#resumeButton").click();
      await page.waitForTimeout(200);
      assert((await battleProbe(page)).paused, "resume left the pause before the AudioContext was running");
      await page.waitForFunction(() => document.querySelector("#pauseMenu")?.hidden === true, null, { timeout: 5000 });
      await page.waitForTimeout(200);
      const resumed = await battleProbe(page);
      assert(resumed.phase === "battle", `slow AudioContext resume ended the battle: ${resumed.phase}`);
      assert(resumed.currentMs < before.currentMs + 1500, `battle clock jumped during a slow resume: ${before.currentMs} -> ${resumed.currentMs}`);
      assert(resumed.resolvedNoteCount === before.resolvedNoteCount, `notes were missed during a slow resume: ${JSON.stringify({ before, resumed })}`);
    },
  },
  {
    name: "a stopped AudioContext freezes the battle clock instead of switching to wall time",
    async run(page, baseUrl) {
      await openBattle(page, baseUrl, 0);
      await waitForBattleMs(page, 0);
      await page.evaluate(() => window.__audioProbe.contexts[0].suspend());
      const before = await battleProbe(page);
      await page.waitForTimeout(2500);
      const frozen = await battleProbe(page);
      assert(Math.abs(frozen.currentMs - before.currentMs) < 50, `battle clock moved while the AudioContext was stopped: ${before.currentMs} -> ${frozen.currentMs}`);
      assert(
        frozen.resolvedNoteCount === before.resolvedNoteCount && frozen.hp === before.hp,
        `notes were judged while the AudioContext was stopped: ${JSON.stringify({ before, frozen })}`,
      );
      await page.evaluate(() => window.__audioProbe.contexts[0].resume());
      await page.waitForTimeout(300);
      const running = await battleProbe(page);
      assert(
        running.currentMs > frozen.currentMs && running.currentMs < frozen.currentMs + 1000,
        `battle clock did not continue from the frozen point: ${frozen.currentMs} -> ${running.currentMs}`,
      );
    },
  },
  {
    name: "BGM keeps playing after a pause longer than the stage padding",
    async run(page, baseUrl) {
      await page.clock.install();
      await openBattle(page, baseUrl, 0);
      await waitForBattleMs(page, 0);
      assert((await battleProbe(page)).bgmPlaying, "BGM did not start");
      await pauseBattle(page);
      await page.clock.fastForward(5 * 60 * 1000);
      await resumeBattle(page);
      await page.waitForTimeout(300);
      const resumed = await battleProbe(page);
      assert(resumed.bgmPlaying, "BGM stopped while the battle was paused");
    },
  },
  {
    name: "mute silences output and unmute brings back BGM and note cues",
    async run(page, baseUrl) {
      await openBattle(page, baseUrl, 0);
      await waitForBattleMs(page, 0);
      assert((await outputPeak(page)) > AUDIBLE_PEAK, "battle output is silent before muting");
      await changeSettingsDuringBattle(page, () => page.locator("#muteButton").click());
      await page.waitForTimeout(200);
      const mutedStart = await battleProbe(page);
      const mutedPeak = await outputPeak(page);
      const mutedEnd = await battleProbe(page);
      assert(mutedPeak < SILENT_PEAK, `muted output is still audible: ${mutedPeak}`);
      assert(mutedEnd.currentMs > mutedStart.currentMs + 500, `battle clock stopped while muted: ${mutedStart.currentMs} -> ${mutedEnd.currentMs}`);
      await changeSettingsDuringBattle(page, () => page.locator("#muteButton").click());
      const unmuted = await battleProbe(page);
      // Stage 1 has a 1.875 s gap between notes and cues are scheduled every 0.55 s, so a fixed wait can fall
      // entirely inside the gap. Wait for the next scheduled cue instead, and still give BGM 1.5 s to cut out.
      const [cueScheduled] = await Promise.all([
        page
          .waitForFunction((before) => window.__audioProbe.oscillatorStarts > before, unmuted.oscillatorStarts, { timeout: 8000 })
          .then(
            () => true,
            (error) => {
              if (error instanceof errors.TimeoutError) return false;
              throw error;
            },
          ),
        page.waitForTimeout(1500),
      ]);
      assert(cueScheduled, "note cues stopped being scheduled after mute and unmute");
      const later = await battleProbe(page);
      assert(later.bgmPlaying, "BGM did not survive mute and unmute");
      const unmutedPeak = await outputPeak(page);
      assert(unmutedPeak > MUSIC_PEAK, `music stayed silent after unmute: ${unmutedPeak}`);
    },
  },
  {
    name: "a battle started muted keeps the audio clock and plays music after unmute",
    async run(page, baseUrl) {
      await openBattle(page, baseUrl, 0, 1, { audioEnabled: false });
      await waitForBattleMs(page, 0);
      const muted = await battleProbe(page);
      assert(muted.ctxState === "running", `muted battle did not run the AudioContext clock: ${muted.ctxState}`);
      assert((await outputPeak(page)) < SILENT_PEAK, "muted battle start is audible");
      await changeSettingsDuringBattle(page, () => page.locator("#muteButton").click());
      const unmutedPeak = await outputPeak(page);
      assert((await battleProbe(page)).bgmPlaying && unmutedPeak > MUSIC_PEAK, `unmuting a battle started muted gave no music: ${unmutedPeak}`);
    },
  },
  {
    name: "music and cue volume sliders control their own sounds",
    async run(page, baseUrl) {
      await openBattle(page, baseUrl, 0);
      await waitForBattleMs(page, 0);
      await changeSettingsDuringBattle(page, async () => {
        await setRange(page, "#bgmVolumeRange", 0);
        await setRange(page, "#cueVolumeRange", 0);
      });
      await page.waitForTimeout(200);
      const silentPeak = await outputPeak(page, 1500);
      assert(silentPeak < SILENT_PEAK, `both sliders at 0 still produce sound: ${silentPeak}`);
      await changeSettingsDuringBattle(page, () => setRange(page, "#cueVolumeRange", 100));
      const cuePeak = await outputPeak(page, 2000);
      assert(cuePeak > SILENT_PEAK && cuePeak < MUSIC_PEAK, `cue slider alone should play only the quiet cues: ${cuePeak}`);
      await changeSettingsDuringBattle(page, async () => {
        await setRange(page, "#bgmVolumeRange", 100);
        await setRange(page, "#cueVolumeRange", 0);
      });
      const musicPeak = await outputPeak(page);
      assert(musicPeak > MUSIC_PEAK, `music slider alone should play the music: ${musicPeak}`);
    },
  },
];

async function runInterruptionScenarios(browser, baseUrl) {
  const failures = [];
  for (const scenario of interruptionScenarios) {
    currentStep = `interruption: ${scenario.name}`;
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.addInitScript(installAudioProbe);
    try {
      await scenario.run(page, baseUrl);
      assert(pageErrors.length === 0, `page errors:\n${pageErrors.join("\n")}`);
    } catch (error) {
      // A timeout alone does not say whether the pause menu stayed up or the AudioContext never ran again.
      // page.evaluate has no timeout, so a hung page must not stop the failure from being reported.
      const stateAtFailure = await Promise.race([
        battleProbe(page).catch((probeError) => `probe failed: ${probeError.message.split("\n")[0]}`),
        new Promise((resolve) => setTimeout(() => resolve("probe timed out"), 2000)),
      ]);
      failures.push(`${scenario.name}: ${error.message.split("\n")[0]} | state: ${JSON.stringify(stateAtFailure)}`);
      // Print now: if closing the page hangs, the deadline exits before the summary below.
      console.error(`- ${failures.at(-1)}`);
    } finally {
      currentStep = `closing the page for: ${scenario.name}`;
      await page.close();
    }
  }
  if (failures.length) throw new Error(`battle interruption checks failed:\n${failures.map((failure) => `- ${failure}`).join("\n")}`);
  return interruptionScenarios.length;
}

// page.evaluate has no timeout, and one run under load never finished, so a stuck step fails the check
// with its name instead of hanging `npm run check`.
const CHECK_DEADLINE_MS = 10 * 60 * 1000;
let currentStep = "starting";
setTimeout(() => {
  console.error(`runtime audio clock check did not finish in ${CHECK_DEADLINE_MS / 1000} s; stuck at: ${currentStep}`);
  process.exit(1);
}, CHECK_DEADLINE_MS).unref();

const local = await startStaticServer();
const browser = await chromium.launch();

try {
  const summaries = [];
  for (const stageIndex of [0, 1, 2, 3, 4, 5, 6]) {
    currentStep = `stage ${stageIndex} clock`;
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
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
    await openBattle(page, local.url, stageIndex, stageIndex === 1 ? 2 : 1);
    const snapshots = [];
    for (let i = 0; i < 5; i += 1) {
      // 時計が止まって落ちたとき、画面が隠れて自動の一時停止に入ったのか、音の時計が止まったのかを見分けるために一緒に記録する
      snapshots.push(await page.evaluate(() => {
        // snapshot() reads AudioContext.currentTime several times, and the audio thread can advance it
        // between two reads in the same task. audioNow is the first read and bgmSync.ctxNow the last,
        // so when they match, every value in the snapshot comes from one audio instant.
        let snapshot;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          snapshot = window.__JII_KOBUSHI_DIAGNOSTICS__.snapshot();
          if (!snapshot.bgmSync || snapshot.audioNow === snapshot.bgmSync.ctxNow) break;
        }
        return {
          ...snapshot,
          consistentRead: snapshot.audioNow === snapshot.bgmSync?.ctxNow,
          visibility: document.visibilityState,
          pauseMenuShown: !document.getElementById("pauseMenu")?.hidden,
        };
      }));
      await page.waitForTimeout(180);
    }

    for (const snapshot of snapshots) {
      assert(snapshot.phase === "battle", `unexpected phase: ${snapshot.phase}`);
      assert(snapshot.battleClockReady, "battle clock is not ready");
      assert(snapshot.bgmSync?.clockSource === "AudioContext", `unexpected clock source: ${snapshot.bgmSync?.clockSource}`);
      assert(snapshot.consistentRead, `audio clock moved during every snapshot read: ${snapshot.audioNow} vs ${snapshot.bgmSync.ctxNow}`);
      assert(snapshot.bgmSync?.driftMeasurement === "scheduled-buffer-source-position", `unexpected drift measurement: ${snapshot.bgmSync?.driftMeasurement}`);
      assert(snapshot.bgmSync?.correctionLocked === true, "BGM correction is not locked");
      assert(Math.abs(snapshot.bgmCorrectionMs) <= 1, `unexpected BGM correction: ${snapshot.bgmCorrectionMs}`);
      assert(Math.abs(snapshot.currentMs - snapshot.expectedCurrentMs) <= 6, `battle clock mismatch: ${snapshot.currentMs} vs ${snapshot.expectedCurrentMs}`);
      assert(Math.abs(snapshot.battleToBgmMediaDeltaMs) <= 3, `battle/BGM media position mismatch: ${snapshot.battleToBgmMediaDeltaMs}ms`);
      assert(snapshot.bgmSync.scheduledLeadMs >= 30, `BGM scheduled too close to current time: ${snapshot.bgmSync.scheduledLeadMs}ms`);
      assert(snapshot.noteCount > 0, "active chart is empty");
    }
    for (let i = 1; i < snapshots.length; i += 1) {
      const pick = (s) => ({ currentMs: s.currentMs, expectedCurrentMs: s.expectedCurrentMs, visibility: s.visibility,
        pauseMenuShown: s.pauseMenuShown, mediaMs: s.bgmSync?.chartMediaPositionMs });
      assert(snapshots[i].currentMs > snapshots[i - 1].currentMs,
        `battle clock is not monotonic (stage ${stageIndex}, sample ${i}): ${JSON.stringify(pick(snapshots[i - 1]))} -> ${JSON.stringify(pick(snapshots[i]))}`);
      assert(snapshots[i].bgmSync.chartMediaPositionMs > snapshots[i - 1].bgmSync.chartMediaPositionMs, "BGM media position is not monotonic");
    }
    assert(pageErrors.length === 0, `page errors:\n${pageErrors.join("\n")}`);
    assert(consoleErrors.length === 0, `console errors:\n${consoleErrors.join("\n")}`);
    assert(networkErrors.length === 0, `network errors:\n${networkErrors.join("\n")}`);
    summaries.push(`${snapshots[0].stageId}: delta=${snapshots.at(-1).battleToBgmMediaDeltaMs}ms loop=${snapshots[0].runLoop}`);
    currentStep = `closing the page for stage ${stageIndex}`;
    await page.close();
  }
  const interruptionCount = await runInterruptionScenarios(browser, local.url);
  console.log(`runtime audio clock ok: ${local.url} ${summaries.join(" | ")} | interruptions=${interruptionCount}`);
} finally {
  currentStep = "closing the browser";
  await browser.close().catch(() => {});
  currentStep = "closing the static server";
  await new Promise((resolve) => local.server.close(resolve));
}
