// End-to-end checks of an exported game: the real index.html, gbade-core.js,
// game.js and player.js running together in a small fake browser
// (fake-browser.js), with time driven by the test. Run with:
//
//   node --test web/test/
//
// Which game it plays, in this order:
//   GBADE_TEST_EXPORT=/path/to/build/web   a folder written by `gbade export-web`
//   GBADE_TEST_ROM=/path/to/game.gba       packed here like the exporter does,
//                                          with web/index.html, player.js, gbade-core.js
//   examples/*/build/*.gba                 the first built example (pong preferred)
// Skipped when there is no core (`cargo xtask web-runtime`) or no game.
// Pong (examples/pong) gets a few extra checks: it saves its best rally and
// moves its paddle with the D-pad. Not shipped in exported games.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { openPage, MemoryStorage, FullStorage } = require("./fake-browser.js");

const web = path.join(__dirname, "..");
const repo = path.join(web, "..");
const KEY = { A: 1, B: 2, SELECT: 4, START: 8, RIGHT: 16, LEFT: 32, UP: 64, DOWN: 128, R: 256, L: 512 };

/* --- Finding (or making) an export ---------------------------------------- */

function findRom() {
  if (process.env.GBADE_TEST_ROM) return process.env.GBADE_TEST_ROM;
  const examples = path.join(repo, "examples");
  const found = [];
  for (const name of fs.existsSync(examples) ? fs.readdirSync(examples) : []) {
    const build = path.join(examples, name, "build");
    if (!fs.existsSync(build)) continue;
    const gba = fs.readdirSync(build).find((f) => f.endsWith(".gba"));
    if (gba) found.push(path.join(build, gba));
  }
  return found.find((f) => path.basename(f) === "pong.gba") || found[0] || null;
}

function escapeHtml(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Writes an export folder like `gbade export-web` does (see the contract in
// web/index.html and player.js): title substituted, game.js with the ROM.
function makeExport(romPath) {
  const stem = path.basename(romPath, ".gba");
  // The project's name from gbade.toml when the ROM sits in <project>/build/.
  let title = stem;
  const toml = path.join(path.dirname(romPath), "..", "gbade.toml");
  if (fs.existsSync(toml)) {
    const m = /^\s*name\s*=\s*"([^"]*)"/m.exec(fs.readFileSync(toml, "utf8"));
    if (m) title = m[1];
  }
  const slug = stem.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "game";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbade-page-test-"));
  const template = fs.readFileSync(path.join(web, "index.html"), "utf8");
  fs.writeFileSync(path.join(dir, "index.html"), template.split("{{TITLE}}").join(escapeHtml(title)));
  for (const f of ["player.js", "gbade-core.js"]) fs.copyFileSync(path.join(web, f), path.join(dir, f));
  const game = { title, saveKey: "gbade:" + slug, rom: fs.readFileSync(romPath).toString("base64") };
  fs.writeFileSync(path.join(dir, "game.js"), "window.GBADE_GAME = " + JSON.stringify(game) + ";\n");
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function findExport() {
  if (process.env.GBADE_TEST_EXPORT) {
    const dir = path.resolve(process.env.GBADE_TEST_EXPORT);
    // Asked for explicitly: a broken folder is a failure, not a skip.
    for (const f of ["index.html", "player.js", "gbade-core.js", "game.js"]) {
      if (!fs.existsSync(path.join(dir, f))) throw new Error(`GBADE_TEST_EXPORT: ${f} is missing in ${dir}`);
    }
    return { dir };
  }
  if (!fs.existsSync(path.join(web, "gbade-core.js"))) return { skip: "web/gbade-core.js not built (cargo xtask web-runtime)" };
  const rom = findRom();
  if (!rom) return { skip: "no GBA ROM found (set GBADE_TEST_EXPORT or GBADE_TEST_ROM, or build an example)" };
  return { dir: makeExport(rom) };
}

const found = findExport();
const dir = found.dir;
const skip = found.skip || false;

// The GBADE_GAME object from the export's game.js.
const game = (() => {
  if (!dir) return null;
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(dir, "game.js"), "utf8"), sandbox);
  return sandbox.window.GBADE_GAME;
})();
const isPong = !!game && (/^pong$/i.test(game.title) || game.saveKey === "gbade:pong");
const skipPong = skip || (isPong ? false : `only for examples/pong (this game is "${game && game.title}")`);

/* --- Helpers --------------------------------------------------------------- */

async function startedPage(options) {
  const page = await openPage(dir, options).ready();
  assert.ok(page.$("error").hidden, "error shown: " + page.$("error-text").textContent);
  page.click(page.$("overlay"));
  return page;
}

function noErrors(page) {
  assert.deepStrictEqual(page.errors, [], "exceptions in the page");
}

function colourCount(pixels) {
  const colours = new Set();
  for (let i = 0; i < pixels.length; i += 4) colours.add((pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2]);
  return colours.size;
}

// Hold keys (by event.key) for `seconds`, then release them.
function hold(page, keys, seconds) {
  for (const k of keys) assert.ok(page.key("keydown", k).defaultPrevented, `${k} keydown not prevented`);
  page.play(seconds);
  for (const k of keys) page.key("keyup", k);
}

// The cartridge save as the core has it now.
function coreSave(page) {
  const { M, emu } = page.core;
  const size = M._gbade_emu_savedata(emu, 0, 0);
  if (!size) return Buffer.alloc(0);
  const ptr = M._malloc(size);
  M._gbade_emu_savedata(emu, ptr, size);
  const bytes = Buffer.from(M.HEAPU8.slice(ptr, ptr + size));
  M._free(ptr);
  return bytes;
}

// Pong: top row of the player's paddle (x 8..11, white), or -1.
function pongPaddleTop(pixels) {
  for (let y = 16; y < 160; y++) {
    const i = (y * 240 + 9) * 4;
    if (pixels[i] > 200 && pixels[i + 1] > 200 && pixels[i + 2] > 200) return y;
  }
  return -1;
}

const PONG_MAGIC = 0x504f4e47; // "PONG", first 4 bytes of its save

function isPongSave(bytes) {
  return bytes.length >= 8 && bytes.readUInt32LE(0) === PONG_MAGIC;
}

// Pong: starts a match and plays it, one animation frame at a time, until
// `done()`. Pong stores its best rally at the first point whose rally beat
// the old best (~3 s with nobody moving).
function playPongUntil(page, done) {
  assert.ok(page.key("keydown", "Enter").defaultPrevented);
  page.play(0.1);
  page.key("keyup", "Enter");
  for (let i = 0; i < 60 * 60 && !done(); i++) page.tick();
  assert.ok(done(), "pong did not save within 60 s of play");
}

/* --- Tests ----------------------------------------------------------------- */

test("the page loads and offers to play the game", { skip }, async () => {
  const page = openPage(dir);
  // Before the core is ready: a disabled "Loading…" button.
  assert.strictEqual(page.$("overlay").disabled, true);
  assert.strictEqual(page.$("overlay-label").textContent, "Loading\u2026");
  page.click(page.$("overlay")); // ignored while disabled
  await page.ready();

  noErrors(page);
  assert.deepStrictEqual(page.missing, []);
  assert.deepStrictEqual(page.scripts, ["gbade-core.js", "game.js", "player.js"]);
  assert.strictEqual(page.$("overlay").hidden, false);
  assert.strictEqual(page.$("overlay").disabled, false);
  assert.strictEqual(page.$("overlay").querySelector(".title").textContent, game.title);
  const html = fs.readFileSync(path.join(dir, "index.html"), "utf8");
  assert.ok(!html.includes("{{TITLE}}"), "index.html still has the {{TITLE}} placeholder");
  assert.strictEqual(/<title>([^<]*)<\/title>/.exec(html)[1], escapeHtml(game.title));
  assert.strictEqual(page.$("overlay-label").textContent, "\u25B6 Click to play");
  assert.strictEqual(page.$("overlay-hint").textContent, "", "no storage warning expected");
  assert.strictEqual(page.$("error").hidden, true);
  assert.strictEqual(page.document.activeElement, page.$("overlay"), "Enter/Space should press the play button");
  assert.strictEqual(page.core.loads.length, 1);
  assert.strictEqual(page.core.loads[0].ok, 1);
  assert.strictEqual(page.core.frames, 0, "the game must not run before the click");
  page.play(1);
  assert.strictEqual(page.core.frames, 0, "the game must not run before the click");

  // Phones get the "Tap" wording and the on-screen buttons.
  const phone = await openPage(dir, { coarse: true }).ready();
  assert.strictEqual(phone.$("overlay-label").textContent, "\u25B6 Tap to play");
  assert.ok(phone.document.body.classList.contains("touch"));
  noErrors(phone);
});

test("after the click it draws frames at the GBA's 59.73 fps", { skip }, async () => {
  const page = await startedPage();
  assert.strictEqual(page.$("overlay").hidden, true);
  page.tick();
  assert.strictEqual(page.core.frames, 1, "the first animation frame draws a frame straight away");

  for (let i = 0; i < 119; i++) page.tick(); // 120 ticks in all, ~2 s
  const screen = page.screen();
  assert.ok(screen.puts > 100 && screen.puts <= 120, `${screen.puts} pictures drawn in 120 ticks`);
  assert.strictEqual(screen.lastImage.x, 0);
  assert.strictEqual(screen.lastImage.image.width, 240);
  assert.strictEqual(screen.lastImage.image.height, 160);
  assert.ok(colourCount(page.pixels()) > 1, "the screen is a single colour");
  assert.ok(page.core.M._gbade_emu_frame_counter(page.core.emu) >= page.core.frames);

  // One second of 60 Hz display = 59.7 GBA frames.
  let before = page.core.frames;
  page.play(1);
  let ran = page.core.frames - before;
  assert.ok(Math.abs(ran - 59.7275) <= 2, `${ran} frames in 1 s`);
  // A 144 Hz display gets the same game speed.
  before = page.core.frames;
  for (let i = 0; i < 144 * 2; i++) page.tick(1000 / 144);
  ran = page.core.frames - before;
  assert.ok(Math.abs(ran - 2 * 59.7275) <= 2, `${ran} frames in 2 s at 144 Hz`);

  // A 10 s hiccup (debugger, sleeping laptop): a few catch-up frames, not 600.
  before = page.core.frames;
  page.tick(10000);
  ran = page.core.frames - before;
  assert.ok(ran >= 1 && ran <= 4, `${ran} frames after a 10 s gap`);
  before = page.core.frames;
  page.play(1);
  ran = page.core.frames - before;
  assert.ok(Math.abs(ran - 59.7275) <= 2, `${ran} frames in the second after the gap`);
  noErrors(page);
});

test("keyboard buttons reach the game, other keys stay with the browser", { skip }, async () => {
  // Two copies of the page in lockstep; only one gets the D-pad and A.
  // The emulator is deterministic, so any difference comes from the keys.
  const pages = [openPage(dir), openPage(dir)];
  await Promise.all(pages.map((p) => p.ready()));
  const [quiet, pressed] = pages;

  // Before the game starts, Enter belongs to the play button.
  assert.strictEqual(pressed.key("keydown", "Enter").defaultPrevented, false);
  pressed.key("keyup", "Enter");
  for (const p of pages) {
    p.click(p.$("overlay"));
    p.play(1);
    hold(p, ["Enter"], 0.1); // START: pong starts a match
    p.play(0.5);
  }
  assert.ok(quiet.pixels().equals(pressed.pixels()), "the two copies should match before the keys");

  for (let i = 0; i < 30; i++) {
    if (i === 0) {
      assert.ok(pressed.key("keydown", "ArrowUp").defaultPrevented, "ArrowUp not prevented (page would scroll)");
      assert.ok(pressed.key("keydown", "x", { code: "KeyX" }).defaultPrevented, "x not prevented");
    }
    quiet.tick();
    pressed.tick();
  }
  assert.ok(pressed.core.keys.some((k) => k & KEY.UP && k & KEY.A), "Up+A never reached the core");
  assert.ok(!quiet.pixels().equals(pressed.pixels()), "holding Up and A changed nothing on screen");
  if (isPong) {
    const quietTop = pongPaddleTop(quiet.pixels());
    const pressedTop = pongPaddleTop(pressed.pixels());
    assert.strictEqual(quietTop, 66, "pong's paddle starts at y=66");
    assert.ok(pressedTop >= 16 && pressedTop < quietTop - 30, `paddle at y=${pressedTop} after holding Up`);
  }

  // Releasing: keyup is prevented too and the core sees no buttons.
  assert.ok(pressed.key("keyup", "ArrowUp").defaultPrevented);
  pressed.key("keyup", "x", { code: "KeyX" });
  pressed.tick();
  pressed.tick();
  assert.strictEqual(pressed.core.keys[pressed.core.keys.length - 1], 0);

  // Keys the game doesn't use, and browser shortcuts, are left alone.
  assert.strictEqual(pressed.key("keydown", "q", { code: "KeyQ" }).defaultPrevented, false);
  assert.strictEqual(pressed.key("keydown", "Tab").defaultPrevented, false);
  assert.strictEqual(pressed.key("keydown", "x", { code: "KeyX", ctrlKey: true }).defaultPrevented, false);
  assert.strictEqual(pressed.key("keydown", "r", { code: "KeyR", metaKey: true }).defaultPrevented, false);
  // Shift/Caps Lock: "X" is still the A button.
  assert.ok(pressed.key("keydown", "X", { code: "KeyX", shiftKey: true }).defaultPrevented);
  pressed.key("keyup", "X", { code: "KeyX" });
  // Space would scroll the page: prevented although it is not a GBA button.
  assert.ok(pressed.key("keydown", " ", { code: "Space" }).defaultPrevented);
  noErrors(quiet);
  noErrors(pressed);
});

test("a stored save is given back to the game", { skip }, async () => {
  // Works for any game: the player passes the stored bytes to the core.
  const bytes = Buffer.alloc(32768, 0xff);
  bytes.write("GBADE test save", 0);
  const storage = new MemoryStorage({ [game.saveKey]: bytes.toString("base64") });
  const page = await openPage(dir, { storage }).ready();
  noErrors(page);
  assert.strictEqual(page.core.loads.length, 1);
  assert.ok(page.core.loads[0].save, "no save passed to the core");
  assert.ok(page.core.loads[0].save.equals(bytes), "the core got different bytes than were stored");

  // A broken stored value doesn't stop the game (it starts without a save).
  const broken = new MemoryStorage({ [game.saveKey]: "this is not base64!" });
  const page2 = await openPage(dir, { storage: broken }).ready();
  assert.strictEqual(page2.$("error").hidden, true);
  assert.strictEqual(page2.core.loads[0].save, null);
  assert.ok(page2.console.some((c) => c.level === "warn" && /could not read the saved game/.test(c.text)));
  noErrors(page2);
});

test("pong's save goes to localStorage and comes back after a reload", { skip: skipPong }, async () => {
  const storage = new MemoryStorage();
  const page = await startedPage({ storage });
  page.play(3);
  // Pong only *reads* its save on the title screen. mGBA then creates the
  // SRAM, blank (all 0xFF): nothing is stored until the game really saves.
  assert.strictEqual(storage.getItem(game.saveKey), null, "a blank save was stored");
  assert.strictEqual(storage.length, 0);

  const stored0 = () => Buffer.from(storage.getItem(game.saveKey) || "", "base64");
  playPongUntil(page, () => isPongSave(stored0()));
  const stored = stored0();
  const best = stored.readInt32LE(4);
  assert.ok(best >= 1, `best rally ${best}`);
  assert.ok(stored.equals(coreSave(page)), "stored bytes differ from the cartridge save");
  assert.strictEqual(storage.length, 1, "only the game's own key is used");
  noErrors(page);

  // "Reload": a new window with the same storage, and one with none, run in lockstep.
  const reloaded = await startedPage({ storage });
  const fresh = await startedPage({ storage: new MemoryStorage() });
  assert.ok(reloaded.core.loads[0].save.equals(stored), "the reloaded page did not pass the save to the core");
  assert.strictEqual(fresh.core.loads[0].save, null);
  reloaded.play(1);
  fresh.play(1);
  assert.ok(coreSave(reloaded).subarray(0, stored.length).equals(stored), "the core lost the save");
  // The title screen shows "Best rally: N" instead of 0.
  assert.ok(!reloaded.pixels().equals(fresh.pixels()), "the title screen ignores the saved best rally");
  noErrors(reloaded);
  noErrors(fresh);

  // Hiding the page stores the save at once (phones may kill hidden tabs).
  const quick = new MemoryStorage();
  const page3 = await startedPage({ storage: quick });
  // Stop on the very frame the game saves, before the once-a-second store.
  playPongUntil(page3, () => isPongSave(coreSave(page3)));
  assert.ok(!isPongSave(Buffer.from(quick.getItem(game.saveKey) || "", "base64")), "stored too early for this check");
  page3.setHidden(true);
  assert.ok(isPongSave(Buffer.from(quick.getItem(game.saveKey) || "", "base64")), "not saved when the page was hidden");
  noErrors(page3);
});

test("blocked storage: the game runs and the player warns that progress is not saved", { skip }, async () => {
  const page = await openPage(dir, { storage: "blocked" }).ready();
  assert.strictEqual(page.$("error").hidden, true, page.$("error-text").textContent);
  assert.match(page.$("overlay-hint").textContent, /blocks storage.*will not be saved/);
  assert.strictEqual(page.core.loads[0].ok, 1);
  page.click(page.$("overlay"));
  page.play(2);
  assert.ok(page.core.frames > 100, `${page.core.frames} frames`);
  assert.ok(colourCount(page.pixels()) > 1);
  if (isPong) {
    // The game saves, the player has nowhere to put it: still no trouble.
    playPongUntil(page, () => isPongSave(coreSave(page)));
    page.setHidden(true);
    page.setHidden(false);
    page.play(1);
  }
  noErrors(page);
});

test("full storage: the game keeps running and the player retries", { skip }, async () => {
  const page = await startedPage({ storage: new FullStorage() });
  assert.strictEqual(page.$("overlay-hint").textContent, "");
  page.play(2);
  if (isPong) {
    playPongUntil(page, () => isPongSave(coreSave(page)));
    page.play(2);
    const warnings = page.console.filter((c) => c.level === "warn" && /could not store the saved game/.test(c.text));
    assert.ok(warnings.length >= 2, `${warnings.length} warnings: it should retry every second`);
  }
  const frames = page.core.frames;
  page.play(1);
  assert.ok(page.core.frames - frames >= 58, "the game stopped");
  noErrors(page);
});

test("missing or damaged files give a readable error on the page", { skip }, async () => {
  const gameJs = (g) => "window.GBADE_GAME = " + JSON.stringify(Object.assign({}, game, g)) + ";";
  const cases = [
    { name: "no game.js", files: { "game.js": null }, message: /game data is missing.*game\.js/ },
    { name: "empty ROM", files: { "game.js": gameJs({ rom: "" }) }, message: /game data is missing/ },
    { name: "not base64", files: { "game.js": gameJs({ rom: "%%% not base64 %%%" }) }, message: /damaged/ },
    {
      name: "not a GBA game",
      files: { "game.js": gameJs({ rom: Buffer.alloc(4096, 0x5a).toString("base64") }) },
      message: /not a GBA game/,
    },
    { name: "no gbade-core.js", files: { "gbade-core.js": null }, message: /emulator is missing.*gbade-core\.js/ },
  ];
  for (const c of cases) {
    const page = await openPage(dir, { files: c.files }).ready();
    assert.strictEqual(page.$("error").hidden, false, `${c.name}: no error shown`);
    assert.match(page.$("error-text").textContent, c.message, c.name);
    assert.strictEqual(page.$("overlay").hidden, true, `${c.name}: the play button is still there`);
    page.play(1);
    assert.strictEqual(page.rafQueue.size, 0, `${c.name}: animation running after an error`);
    noErrors(page);
  }
});

test("a hidden tab pauses the game and resumes without a jump", { skip }, async () => {
  const page = await startedPage();
  page.play(1);
  page.setHidden(true);
  const frames = page.core.frames;
  const puts = page.screen().puts;
  assert.strictEqual(page.rafQueue.size, 0, "animation frame still requested while hidden");
  page.play(5);
  assert.strictEqual(page.core.frames, frames, "frames ran while hidden");
  assert.strictEqual(page.screen().puts, puts);

  page.setHidden(false);
  page.tick();
  assert.strictEqual(page.core.frames, frames + 1, "resuming should run exactly one frame, not catch up 5 s");
  const before = page.core.frames;
  page.play(1);
  assert.ok(Math.abs(page.core.frames - before - 59.7275) <= 2, "normal speed after resuming");
  // Showing an already visible page again doesn't start a second loop.
  page.setHidden(false);
  page.tick();
  assert.ok(page.rafQueue.size <= 1, `${page.rafQueue.size} animation loops`);
  noErrors(page);
});
