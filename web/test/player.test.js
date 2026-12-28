// Checks for the web player, run with:  node --test web/test/*.test.js
//
// Needs web/gbade-core.js (build it with `cargo xtask web-runtime`) and a
// built GBA game: set GBADE_TEST_ROM=/path/to/game.gba, or build one of the
// examples (e.g. `cargo run -p gbade -- build examples/pong`). Tests that
// need them are skipped otherwise. Not shipped in exported games.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const web = path.join(__dirname, "..");
const player = require(path.join(web, "player.js"));
const corePath = path.join(web, "gbade-core.js");

function findRom() {
  if (process.env.GBADE_TEST_ROM) return process.env.GBADE_TEST_ROM;
  const examples = path.join(web, "..", "examples");
  for (const name of fs.existsSync(examples) ? fs.readdirSync(examples) : []) {
    const build = path.join(examples, name, "build");
    if (!fs.existsSync(build)) continue;
    const gba = fs.readdirSync(build).find((f) => f.endsWith(".gba"));
    if (gba) return path.join(build, gba);
  }
  return null;
}

const romPath = findRom();
const skipCore = !fs.existsSync(corePath)
  ? "web/gbade-core.js not built"
  : !romPath
    ? "no GBA ROM found (set GBADE_TEST_ROM)"
    : false;

// Start the core with a ROM, like player.js does.
async function startCore() {
  const M = await require(corePath)();
  const rom = fs.readFileSync(romPath);
  const emu = M._gbade_emu_create();
  const ptr = M._malloc(rom.length);
  M.HEAPU8.set(rom, ptr);
  assert.strictEqual(M._gbade_emu_load_rom(emu, ptr, rom.length, 0, 0), 1, "load_rom failed");
  M._free(ptr);
  return { M, emu };
}

// Reference conversion written like framebuffer_rgba in
// crates/gbade-emu/src/lib.rs: each pixel is a u32, its little-endian bytes are [r, g, b, _].
function rustStyleRgba(M, emu) {
  const fb = M._gbade_emu_framebuffer(emu);
  const view = new DataView(M.HEAPU8.buffer, fb, 240 * 160 * 4);
  const out = new Uint8Array(240 * 160 * 4);
  for (let i = 0; i < 240 * 160; i++) {
    const px = view.getUint32(i * 4, true);
    out[i * 4] = px & 0xff;
    out[i * 4 + 1] = (px >>> 8) & 0xff;
    out[i * 4 + 2] = (px >>> 16) & 0xff;
    out[i * 4 + 3] = 255;
  }
  return out;
}

test("copyFrame takes R, G, B from the low bytes of each pixel", () => {
  const heap = new Uint8Array(16 + 240 * 160 * 4);
  const view = new DataView(heap.buffer);
  view.setUint32(16, 0xff332211, true); // first pixel: r=0x11 g=0x22 b=0x33
  view.setUint32(16 + 4 * 239, 0x00fedcba, true); // last pixel of row 0
  const out = new Uint8Array(240 * 160 * 4);
  player.copyFrame(heap, 16, out);
  assert.deepStrictEqual(Array.from(out.subarray(0, 4)), [0x11, 0x22, 0x33, 255]);
  assert.deepStrictEqual(Array.from(out.subarray(4 * 239, 4 * 240)), [0xba, 0xdc, 0xfe, 255]);
  assert.deepStrictEqual(Array.from(out.subarray(4, 8)), [0, 0, 0, 255]);
});

test("base64 round trip, including large saves", () => {
  const bytes = new Uint8Array(131072);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7 + (i >> 8)) & 0xff;
  const text = player.bytesToBase64(bytes);
  assert.strictEqual(text, Buffer.from(bytes).toString("base64"));
  assert.deepStrictEqual(player.base64ToBytes(text), bytes);
});

test("frame time matches the GBA refresh rate", () => {
  assert.ok(Math.abs(1000 / player.FRAME_MS - 59.7275) < 0.0001);
});

test("screen uses whole-number zoom when it fits well", () => {
  assert.deepStrictEqual(player.fitScreen(960, 640, 1), { width: 960, height: 640 });
  assert.deepStrictEqual(player.fitScreen(720, 480, 1), { width: 720, height: 480 });
  assert.deepStrictEqual(player.fitScreen(1920, 1080, 1), { width: 1440, height: 960 });
  // A phone: 1.6x would lose too much as 1x, so it fills the width instead.
  const phone = player.fitScreen(390, 600, 1);
  assert.ok(Math.abs(phone.width - 390) < 1e-9);
  // High-DPI: whole numbers of device pixels (3x on a 2x screen = 1.5 CSS px per pixel).
  assert.deepStrictEqual(player.fitScreen(400, 300, 2), { width: 360, height: 240 });
});

test("keyboard mapping matches the IDE defaults", () => {
  const K = player.KEY;
  assert.deepStrictEqual(player.KEYBOARD, {
    x: K.A, z: K.B, backspace: K.SELECT, enter: K.START,
    arrowright: K.RIGHT, arrowleft: K.LEFT, arrowup: K.UP, arrowdown: K.DOWN, s: K.R, a: K.L,
  });
});

test("audio ring waits before playing and never grows without bound", () => {
  const rate = 48000;
  const ring = new player.AudioRing(rate);
  const L = new Float32Array(128);
  const R = new Float32Array(128);
  // Less than the start threshold: silence, nothing consumed.
  ring.push(new Float32Array(2 * 100).fill(0.5));
  ring.pull(L, R);
  assert.strictEqual(L[0], 0);
  assert.strictEqual(ring.count, 100);
  // Enough to start: samples come out in order, left and right separate.
  const frames = new Float32Array(2 * 2000);
  for (let i = 0; i < 2000; i++) {
    frames[2 * i] = 0.25;
    frames[2 * i + 1] = -0.25;
  }
  ring.push(frames);
  ring.pull(L, R);
  assert.strictEqual(L[0], 0.5);
  assert.strictEqual(L[127], 0.25);
  assert.strictEqual(R[127], -0.25);
  // Way too much queued (game ran ahead of the sound card): trimmed back.
  for (let i = 0; i < 20; i++) ring.push(new Float32Array(2 * 1600));
  assert.ok(ring.count <= ring.high, `ring holds ${ring.count} frames`);
});

test("core runs a game and draws a picture", { skip: skipCore }, async () => {
  const { M, emu } = await startCore();
  M._gbade_emu_set_audio_rate(emu, 48000);
  const audio = M._malloc(4096 * 4);
  let samples = 0;
  for (let i = 0; i < 120; i++) {
    M._gbade_emu_run_frame(emu);
    samples += M._gbade_emu_read_audio(emu, audio, 4096);
  }
  assert.ok(M._gbade_emu_frame_counter(emu) >= 120);
  // ~803.6 sound frames per video frame at 48 kHz.
  assert.ok(Math.abs(samples / 120 - 48000 / 59.7275) < 20, `${samples} audio frames`);

  const out = new Uint8Array(240 * 160 * 4);
  player.copyFrame(M.HEAPU8, M._gbade_emu_framebuffer(emu), out);
  assert.deepStrictEqual(out, rustStyleRgba(M, emu), "player colours differ from the Rust conversion");
  const colours = new Set();
  for (let i = 0; i < out.length; i += 4) colours.add((out[i] << 16) | (out[i + 1] << 8) | out[i + 2]);
  assert.ok(colours.size > 1, "screen is a single colour");

  // Asking for the save size with no buffer must work (0 for games without saves).
  assert.ok(M._gbade_emu_savedata(emu, 0, 0) >= 0);
  M._gbade_emu_destroy(emu);
});

test("buttons reach the game", { skip: skipCore }, async () => {
  // Two copies of the game, run in lockstep; only one has buttons held.
  // The emulator is deterministic, so any difference comes from the buttons.
  const a = await startCore();
  const b = await startCore();
  const screen = ({ M, emu }) => {
    const fb = M._gbade_emu_framebuffer(emu);
    return Buffer.from(M.HEAPU8.slice(fb, fb + 240 * 160 * 4));
  };
  for (let i = 0; i < 60; i++) {
    a.M._gbade_emu_run_frame(a.emu);
    b.M._gbade_emu_run_frame(b.emu);
  }
  assert.ok(screen(a).equals(screen(b)), "the two copies should match before any button is pressed");
  // Pong moves its paddle with Up; most games react to one of these.
  b.M._gbade_emu_set_keys(b.emu, player.KEY.UP | player.KEY.A | player.KEY.START);
  for (let i = 0; i < 30; i++) {
    a.M._gbade_emu_run_frame(a.emu);
    b.M._gbade_emu_run_frame(b.emu);
  }
  assert.ok(!screen(a).equals(screen(b)), "holding buttons changed nothing");
  a.M._gbade_emu_destroy(a.emu);
  b.M._gbade_emu_destroy(b.emu);
});
