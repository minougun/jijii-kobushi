import { spawn } from "node:child_process";
import * as audio from "../src/audio.js";
import { STAGES } from "../src/stages.js";

// The same file must stay within this many LU of its recorded measurement.
const LUFS_TOLERANCE = 0.3;
// Stages may get louder toward the boss, but only by a small, even lift.
const MAX_STAGE_SPREAD_DB = 2;
const MAX_STAGE_STEP_DB = 1.5;

const failures = [];

function check(condition, message) {
  if (!condition) failures.push(message);
}

function measureIntegratedLufs(src) {
  const file = src.replace(/^\.\//, "");
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-af", "ebur128", "-f", "null", "-"]);
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => reject(new Error(`ffmpeg failed for ${file}: ${error.message}`)));
    child.on("close", (code) => {
      const summary = stderr.slice(stderr.lastIndexOf("Summary:"));
      const match = summary.match(/I:\s+(-?\d+(?:\.\d+)?) LUFS/);
      if (code !== 0 || !match) reject(new Error(`could not measure ${file} (exit ${code})`));
      else resolve(Number(match[1]));
    });
  });
}

const gainDb = (gain) => 20 * Math.log10(gain);

if (typeof audio.volumeGain !== "function") {
  failures.push("audio.js does not export volumeGain(sliderValue)");
} else {
  // Slider positions 0-100 become gain by squaring the position; 0 is silence.
  check(audio.volumeGain(0) === 0, `volumeGain(0) must be silent, got ${audio.volumeGain(0)}`);
  check(audio.volumeGain(50) === 0.25, `volumeGain(50) must be 0.25, got ${audio.volumeGain(50)}`);
  check(audio.volumeGain(100) === 1, `volumeGain(100) must be 1, got ${audio.volumeGain(100)}`);
  check(audio.volumeGain(140) === 1 && audio.volumeGain(-20) === 0, "volumeGain must clamp to the 0-100 slider range");
}

const trackEntries = Object.entries(audio.BGM_TRACKS);
const measured = new Map(
  await Promise.all(trackEntries.map(async ([id, track]) => [id, await measureIntegratedLufs(track.src)])),
);

for (const [id, track] of trackEntries) {
  const lufs = measured.get(id);
  check(
    typeof track.lufs === "number" && Math.abs(track.lufs - lufs) <= LUFS_TOLERANCE,
    `BGM_TRACKS.${id}.lufs is ${track.lufs} but ${track.src} measures ${lufs} LUFS`,
  );
}

const stageLevels = STAGES.map((stage) => {
  const track = audio.BGM_TRACKS[stage.bgm.track];
  const level = measured.get(stage.bgm.track) + gainDb(track.volume) + gainDb(stage.bgm.gain);
  return { id: stage.id, track: stage.bgm.track, level };
});
const levels = stageLevels.map((stage) => stage.level);
const spread = Math.max(...levels) - Math.min(...levels);
check(spread <= MAX_STAGE_SPREAD_DB, `stage BGM levels spread ${spread.toFixed(1)} dB (limit ${MAX_STAGE_SPREAD_DB} dB)`);
for (let index = 1; index < stageLevels.length; index += 1) {
  const step = stageLevels[index].level - stageLevels[index - 1].level;
  check(
    Math.abs(step) <= MAX_STAGE_STEP_DB,
    `${stageLevels[index - 1].id} -> ${stageLevels[index].id} BGM level jumps ${step.toFixed(1)} dB (limit ${MAX_STAGE_STEP_DB} dB)`,
  );
}

const table = stageLevels.map((stage) => `${stage.id}=${stage.level.toFixed(1)}dB`).join(" ");
if (failures.length) {
  console.error(`audio levels failed (${table}):\n${failures.map((failure) => `- ${failure}`).join("\n")}`);
  process.exit(1);
}
console.log(`audio levels ok: spread=${spread.toFixed(1)}dB ${table}`);
