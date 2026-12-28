/*
 * GBADE web player.
 *
 * Runs a GBA game exported by GBADE in the browser: the mGBA core compiled to
 * WebAssembly (gbade-core.js, global `GbadeCore`), the game data (game.js,
 * global `GBADE_GAME`), and this file, which does the screen, sound, buttons
 * and save files.
 *
 * Plain script on purpose: no modules, no fetch, so the page works when
 * opened from disk (file://) and inside itch.io's iframe.
 */
(function () {
  "use strict";

  var WIDTH = 240;
  var HEIGHT = 160;
  // The GBA draws 59.7275 frames per second (16.78 MHz clock / 280896 cycles per frame).
  var FRAME_MS = (1000 * 280896) / 16777216;
  // After a hiccup (slow frame, tab switch) run at most this many frames to
  // catch up, then forget the rest, instead of freezing to emulate seconds of game.
  var MAX_CATCH_UP = 4;
  var SAVE_INTERVAL_MS = 1000;

  // GBA button bits, as in crates/gbade-emu/src/lib.rs (Keys).
  var KEY = { A: 1, B: 2, SELECT: 4, START: 8, RIGHT: 16, LEFT: 32, UP: 64, DOWN: 128, R: 256, L: 512 };

  // Same default keys as the GBADE IDE (crates/gbade/src/settings.rs KeyMap).
  // Matched on the key's meaning (event.key), like the IDE does.
  var KEYBOARD = {
    x: KEY.A,
    z: KEY.B,
    backspace: KEY.SELECT,
    enter: KEY.START,
    arrowright: KEY.RIGHT,
    arrowleft: KEY.LEFT,
    arrowup: KEY.UP,
    arrowdown: KEY.DOWN,
    s: KEY.R,
    a: KEY.L
  };

  // "Standard" gamepad layout (https://w3c.github.io/gamepad/#remapping).
  // Face buttons go by position like on a GBA: right = A, bottom = B.
  var GAMEPAD = [
    KEY.B, KEY.A, KEY.B, KEY.A, // 0 bottom, 1 right, 2 left, 3 top
    KEY.L, KEY.R, KEY.L, KEY.R, // 4/5 shoulders, 6/7 triggers
    KEY.SELECT, KEY.START, 0, 0, // 8 back/select, 9 start, 10/11 stick clicks
    KEY.UP, KEY.DOWN, KEY.LEFT, KEY.RIGHT // 12-15 D-pad
  ];

  /* ---------------------------------------------------------------------- */
  /* Small helpers (also used by web/test/player.test.js under node)          */
  /* ---------------------------------------------------------------------- */

  // Copy the core's framebuffer into ImageData bytes. Each pixel is a 32-bit
  // little-endian value whose bytes are R, G, B, unused (same as
  // framebuffer_rgba in crates/gbade-emu/src/lib.rs). Reading bytes rather
  // than 32-bit words keeps this right whatever the CPU's byte order.
  function copyFrame(heap, ptr, out) {
    for (var i = 0, j = ptr, n = WIDTH * HEIGHT * 4; i < n; i += 4, j += 4) {
      out[i] = heap[j];
      out[i + 1] = heap[j + 1];
      out[i + 2] = heap[j + 2];
      out[i + 3] = 255;
    }
  }

  function base64ToBytes(text) {
    var bin = atob(text);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToBase64(bytes) {
    var parts = [];
    // In chunks: String.fromCharCode.apply has an argument count limit.
    for (var i = 0; i < bytes.length; i += 0x8000) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)));
    }
    return btoa(parts.join(""));
  }

  function sameBytes(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  // Size of the game screen (in CSS pixels) inside an area. Whole-number
  // zoom gives the sharpest pixels, so use it unless it wastes too much room
  // (then fill the area). Computed in device pixels so it stays sharp on
  // high-DPI screens.
  function fitScreen(areaW, areaH, dpr) {
    dpr = dpr || 1;
    var fit = Math.min(areaW / WIDTH, areaH / HEIGHT) * dpr;
    var whole = Math.floor(fit);
    var scale = whole >= 1 && whole / fit >= 0.8 ? whole : fit;
    return { width: (WIDTH * scale) / dpr, height: (HEIGHT * scale) / dpr };
  }

  // Audio ring buffer. Its source is also copied into the AudioWorklet (see
  // startAudio), so it must not use anything outside itself.
  function AudioRing(rate) {
    this.capacity = Math.ceil(rate * 0.25);
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.start = 0;
    this.count = 0;
    // Wait for ~2 frames of sound before playing (again), so small timing
    // jitter between the game loop and the sound card doesn't crackle.
    this.prime = Math.ceil(rate / 30);
    // More than this queued means sound lags behind the picture: drop the
    // oldest part to get back to a short delay.
    this.high = Math.ceil(rate * 0.12);
    this.target = Math.ceil(rate * 0.05);
    this.playing = false;
  }
  AudioRing.prototype.push = function (interleaved) {
    var frames = interleaved.length >> 1;
    for (var i = 0; i < frames; i++) {
      if (this.count === this.capacity) {
        this.start = (this.start + 1) % this.capacity;
        this.count--;
      }
      var at = (this.start + this.count) % this.capacity;
      this.left[at] = interleaved[2 * i];
      this.right[at] = interleaved[2 * i + 1];
      this.count++;
    }
    if (this.count > this.high) {
      var drop = this.count - this.target;
      this.start = (this.start + drop) % this.capacity;
      this.count -= drop;
    }
  };
  AudioRing.prototype.pull = function (outL, outR) {
    var n = outL.length;
    var i = 0;
    if (!this.playing && this.count >= this.prime) this.playing = true;
    if (this.playing) {
      for (; i < n && this.count > 0; i++) {
        outL[i] = this.left[this.start];
        outR[i] = this.right[this.start];
        this.start = (this.start + 1) % this.capacity;
        this.count--;
      }
      if (this.count === 0) this.playing = false;
    }
    for (; i < n; i++) {
      outL[i] = 0;
      outR[i] = 0;
    }
  };

  var helpers = {
    WIDTH: WIDTH,
    HEIGHT: HEIGHT,
    FRAME_MS: FRAME_MS,
    KEY: KEY,
    KEYBOARD: KEYBOARD,
    copyFrame: copyFrame,
    base64ToBytes: base64ToBytes,
    bytesToBase64: bytesToBase64,
    fitScreen: fitScreen,
    AudioRing: AudioRing
  };

  if (typeof module === "object" && module.exports) module.exports = helpers;
  if (typeof document === "undefined") return;

  /* ---------------------------------------------------------------------- */
  /* Page                                                                     */
  /* ---------------------------------------------------------------------- */

  var $ = function (id) {
    return document.getElementById(id);
  };
  var stage = $("stage");
  var canvas = $("screen");
  var ctx2d = canvas.getContext("2d", { alpha: false });
  var image = ctx2d.createImageData(WIDTH, HEIGHT);
  var overlay = $("overlay");
  var bar = $("bar");
  var help = $("help");
  var touchLayer = $("touch");

  var M = null; // the WebAssembly module
  var emu = 0; // pointer to the emulator
  var audioBuf = 0; // scratch buffer in wasm memory for read_audio
  var AUDIO_CHUNK = 2048; // frames per read_audio call
  var running = false; // started by the player and the page is visible
  var started = false;
  var rafId = 0;
  var lastTime = 0;
  var lag = 0;

  var keyboardKeys = {}; // event.code -> GBA bits, for keys held now
  var touchKeys = {}; // pointerId -> GBA bits
  var lastKeys = -1;

  function showError(message) {
    overlay.hidden = true;
    $("error-text").textContent = message;
    $("error").hidden = false;
    stop();
  }

  /* --- Layout ------------------------------------------------------------ */

  function layout() {
    var w = stage.clientWidth;
    var h = stage.clientHeight;
    var areaH = h;
    // Phones held upright: game at the top, buttons underneath.
    if (document.body.classList.contains("touch") && h > w * 1.1) {
      areaH = Math.max(HEIGHT, h - Math.min(Math.max(h * 0.42, 220), 340));
    }
    var size = fitScreen(w, areaH, window.devicePixelRatio || 1);
    canvas.style.width = size.width + "px";
    canvas.style.height = size.height + "px";
    canvas.style.left = Math.round((w - size.width) / 2) + "px";
    canvas.style.top = Math.round((areaH - size.height) / 2) + "px";
  }
  window.addEventListener("resize", layout);
  layout();

  /* --- Toolbar ------------------------------------------------------------ */

  var barTimer = 0;
  function showBar() {
    bar.classList.add("show");
    clearTimeout(barTimer);
    barTimer = setTimeout(function () {
      if (help.hidden) bar.classList.remove("show");
    }, 2500);
  }
  document.addEventListener("mousemove", showBar);
  // On touch screens: tapping anywhere except the game buttons shows the toolbar.
  document.addEventListener("pointerdown", function (e) {
    if (!touchLayer.contains(e.target)) showBar();
  });
  showBar();

  var muted = false;
  var gain = null;
  function setMuted(on) {
    muted = on;
    $("mute").setAttribute("aria-pressed", on ? "true" : "false");
    $("mute").setAttribute("aria-label", on ? "Unmute" : "Mute");
    if (gain) gain.gain.value = on ? 0 : 1;
  }
  $("mute").addEventListener("click", function () {
    setMuted(!muted);
  });

  var root = document.documentElement;
  var canFullscreen = !!(
    (document.fullscreenEnabled || document.webkitFullscreenEnabled) &&
    (root.requestFullscreen || root.webkitRequestFullscreen)
  );
  function toggleFullscreen() {
    if (!canFullscreen) return;
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    } else {
      var p = (root.requestFullscreen || root.webkitRequestFullscreen).call(root);
      if (p && p.catch) p.catch(function () {});
    }
  }
  $("fullscreen").hidden = !canFullscreen; // e.g. iPhone Safari has no Fullscreen API
  $("fullscreen").addEventListener("click", toggleFullscreen);

  $("help-button").addEventListener("click", function () {
    help.hidden = !help.hidden;
    $("help-button").setAttribute("aria-pressed", help.hidden ? "false" : "true");
    showBar();
  });

  /* --- Saves --------------------------------------------------------------- */

  var game = window.GBADE_GAME;
  var storage = null;
  try {
    // Can throw when the browser blocks storage (privacy settings, some iframes).
    storage = window.localStorage;
    storage.getItem("gbade:test");
  } catch (e) {
    storage = null;
  }
  var lastSave = null; // bytes of the save as last stored (or loaded)

  function loadSave() {
    if (!storage || !game.saveKey) return null;
    try {
      var text = storage.getItem(game.saveKey);
      return text ? base64ToBytes(text) : null;
    } catch (e) {
      console.warn("GBADE: could not read the saved game:", e);
      return null;
    }
  }

  function readSave() {
    var size = M._gbade_emu_savedata(emu, 0, 0);
    if (!size) return null;
    var ptr = M._malloc(size);
    M._gbade_emu_savedata(emu, ptr, size);
    var bytes = M.HEAPU8.slice(ptr, ptr + size);
    M._free(ptr);
    return bytes;
  }

  function allErased(bytes) {
    for (var i = 0; i < bytes.length; i++) if (bytes[i] !== 0xff) return false;
    return true;
  }

  function flushSave() {
    if (!emu || !storage || !game.saveKey) return;
    var bytes = readSave();
    if (!bytes || sameBytes(bytes, lastSave)) return;
    // Blank (erased) save memory the game only looked at: nothing worth
    // keeping yet. A game that erases a save it had stored is still kept.
    if (!lastSave && allErased(bytes)) return;
    try {
      storage.setItem(game.saveKey, bytesToBase64(bytes));
      lastSave = bytes;
    } catch (e) {
      // Storage full or blocked: keep playing, try again next time.
      console.warn("GBADE: could not store the saved game:", e);
    }
  }

  /* --- Sound -------------------------------------------------------------- */

  var audio = null; // AudioContext
  var sendAudio = null; // function(Float32Array interleaved) once sound is ready
  var pending = null; // samples gathered during one animation frame
  var pendingLen = 0;

  // Code that runs inside the AudioWorklet, built from AudioRing's source so
  // there is only one copy of the buffer logic.
  function workletSource() {
    return (
      AudioRing.toString() +
      "\nAudioRing.prototype.push = " + AudioRing.prototype.push.toString() +
      ";\nAudioRing.prototype.pull = " + AudioRing.prototype.pull.toString() +
      ";\nclass GbadeAudio extends AudioWorkletProcessor {\n" +
      "  constructor() { super(); this.ring = new AudioRing(sampleRate);\n" +
      "    this.port.onmessage = (e) => this.ring.push(e.data); }\n" +
      "  process(inputs, outputs) { const o = outputs[0];\n" +
      "    this.ring.pull(o[0], o[1] || new Float32Array(o[0].length)); return true; }\n" +
      "}\nregisterProcessor('gbade-audio', GbadeAudio);\n"
    );
  }

  function useScriptProcessor() {
    // Older path, works everywhere Web Audio does; runs on the page's thread.
    var ring = new AudioRing(audio.sampleRate);
    var node = audio.createScriptProcessor(1024, 1, 2);
    node.onaudioprocess = function (e) {
      ring.pull(e.outputBuffer.getChannelData(0), e.outputBuffer.getChannelData(1));
    };
    node.connect(gain);
    sendAudio = function (samples) {
      ring.push(samples);
    };
  }

  function startAudio() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      audio = new AC({ latencyHint: "interactive" });
    } catch (e) {
      try {
        audio = new AC();
      } catch (e2) {
        console.warn("GBADE: no sound:", e2);
        return;
      }
    }
    // Must happen during the click, or browsers keep the sound off.
    if (audio.resume) audio.resume();
    gain = audio.createGain();
    gain.gain.value = muted ? 0 : 1;
    gain.connect(audio.destination);
    M._gbade_emu_set_audio_rate(emu, Math.round(audio.sampleRate));

    if (!audio.audioWorklet || typeof Blob === "undefined" || !window.URL) {
      useScriptProcessor();
      return;
    }
    var url = URL.createObjectURL(new Blob([workletSource()], { type: "application/javascript" }));
    var done = false;
    var fallback = function (err) {
      if (done) return;
      done = true;
      if (err) console.warn("GBADE: AudioWorklet unavailable, using ScriptProcessor:", err);
      useScriptProcessor();
    };
    // Some browsers never settle addModule for blob: URLs from file://.
    var timer = setTimeout(function () {
      fallback("timed out");
    }, 3000);
    audio.audioWorklet.addModule(url).then(
      function () {
        clearTimeout(timer);
        if (done) return;
        try {
          var node = new AudioWorkletNode(audio, "gbade-audio", {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2]
          });
          node.connect(gain);
          done = true;
          sendAudio = function (samples) {
            node.port.postMessage(samples, [samples.buffer]);
          };
        } catch (e) {
          fallback(e);
        }
      },
      function (e) {
        clearTimeout(timer);
        fallback(e);
      }
    );
  }

  // Take the sound made by the last frame out of the core. Always drain it,
  // even with no sound card, or the core's buffer overflows.
  function drainAudio() {
    for (;;) {
      var got = M._gbade_emu_read_audio(emu, audioBuf, AUDIO_CHUNK);
      if (got > 0 && sendAudio) {
        var heap = M.HEAP16;
        var from = audioBuf >> 1;
        var n = got * 2;
        if (!pending || pendingLen + n > pending.length) {
          var bigger = new Float32Array(Math.max(8192, (pendingLen + n) * 2));
          if (pending) bigger.set(pending.subarray(0, pendingLen));
          pending = bigger;
        }
        for (var i = 0; i < n; i++) pending[pendingLen + i] = heap[from + i] / 32768;
        pendingLen += n;
      }
      if (got < AUDIO_CHUNK) break;
    }
  }

  function flushAudio() {
    if (!sendAudio || !pendingLen) return;
    sendAudio(pending.slice(0, pendingLen));
    pendingLen = 0;
  }

  /* --- Input -------------------------------------------------------------- */

  function keyName(e) {
    return (e.key || "").toLowerCase(); // "X" with Shift or Caps Lock is still x
  }

  window.addEventListener("keydown", function (e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return; // leave browser shortcuts alone
    var k = keyName(e);
    // Before the game starts, Enter and Space press the "Click to play" button.
    if (!started && (k === "enter" || k === " ")) return;
    var bit = KEYBOARD[k];
    if (bit) {
      keyboardKeys[e.code || e.key] = bit;
      e.preventDefault(); // no page scrolling / "back" on Backspace
      return;
    }
    if (e.repeat) return;
    if (k === "m") setMuted(!muted);
    else if (k === "f") toggleFullscreen();
    else if (k === " " || k === "pageup" || k === "pagedown" || k === "home" || k === "end") e.preventDefault();
  });
  window.addEventListener("keyup", function (e) {
    var id = e.code || e.key;
    if (keyboardKeys[id]) {
      delete keyboardKeys[id];
      e.preventDefault();
    }
  });
  // Keys released while another window had focus never send keyup.
  window.addEventListener("blur", function () {
    keyboardKeys = {};
  });

  function gamepadKeys() {
    var bits = 0;
    var pads;
    try {
      pads = navigator.getGamepads ? navigator.getGamepads() : [];
    } catch (e) {
      return 0; // blocked by the embedding page
    }
    for (var p = 0; p < pads.length; p++) {
      var pad = pads[p];
      if (!pad || !pad.connected) continue;
      for (var b = 0; b < GAMEPAD.length && b < pad.buttons.length; b++) {
        var btn = pad.buttons[b];
        if (GAMEPAD[b] && (btn.pressed || btn.value > 0.5)) bits |= GAMEPAD[b];
      }
      var x = pad.axes[0] || 0;
      var y = pad.axes[1] || 0;
      if (x < -0.5) bits |= KEY.LEFT;
      if (x > 0.5) bits |= KEY.RIGHT;
      if (y < -0.5) bits |= KEY.UP;
      if (y > 0.5) bits |= KEY.DOWN;
    }
    return bits;
  }

  function currentKeys() {
    var bits = gamepadKeys();
    var id;
    for (id in keyboardKeys) bits |= keyboardKeys[id];
    for (id in touchKeys) bits |= touchKeys[id];
    // A real D-pad can't press opposite directions; some games misbehave if it happens.
    if ((bits & (KEY.LEFT | KEY.RIGHT)) === (KEY.LEFT | KEY.RIGHT)) bits &= ~(KEY.LEFT | KEY.RIGHT);
    if ((bits & (KEY.UP | KEY.DOWN)) === (KEY.UP | KEY.DOWN)) bits &= ~(KEY.UP | KEY.DOWN);
    return bits;
  }

  /* --- Touch controls ----------------------------------------------------- */

  var DPAD_DIRS = [
    KEY.RIGHT, KEY.RIGHT | KEY.DOWN, KEY.DOWN, KEY.DOWN | KEY.LEFT,
    KEY.LEFT, KEY.LEFT | KEY.UP, KEY.UP, KEY.UP | KEY.RIGHT
  ];

  function enableTouch() {
    if (document.body.classList.contains("touch")) return;
    document.body.classList.add("touch");
    layout();
  }
  if (window.matchMedia && window.matchMedia("(pointer: coarse)").matches) enableTouch();
  window.addEventListener(
    "touchstart",
    function () {
      enableTouch();
    },
    { passive: true }
  );

  // Which buttons a finger at (x, y) presses. Looked up on every move, so a
  // finger can slide from one button (or D-pad direction) to another.
  function bitsAt(x, y) {
    var el = document.elementFromPoint(x, y);
    while (el && el !== touchLayer && el.parentNode !== touchLayer) el = el.parentNode;
    if (!el || el === touchLayer) return 0;
    if (el.id === "dpad") {
      var r = el.getBoundingClientRect();
      var dx = x - (r.left + r.width / 2);
      var dy = y - (r.top + r.height / 2);
      if (dx * dx + dy * dy < (r.width * 0.12) * (r.width * 0.12)) return 0; // dead centre
      var sector = Math.round(Math.atan2(dy, dx) / (Math.PI / 4));
      return DPAD_DIRS[(sector + 8) % 8];
    }
    return KEY[el.getAttribute("data-btn")] || 0;
  }

  function updateTouchHighlight() {
    var all = 0;
    for (var id in touchKeys) all |= touchKeys[id];
    var kids = touchLayer.children;
    for (var i = 0; i < kids.length; i++) {
      var el = kids[i];
      var bits = el.id === "dpad" ? KEY.UP | KEY.DOWN | KEY.LEFT | KEY.RIGHT : KEY[el.getAttribute("data-btn")];
      el.classList.toggle("down", (all & bits) !== 0);
    }
  }

  function onPointer(e) {
    if (e.type === "pointerdown") {
      enableTouch();
      if (e.target.releasePointerCapture) {
        // Without this the finger stays "on" the first button it touched.
        try {
          e.target.releasePointerCapture(e.pointerId);
        } catch (err) {}
      }
    }
    if (e.type === "pointerdown" || (e.type === "pointermove" && e.pointerId in touchKeys)) {
      touchKeys[e.pointerId] = bitsAt(e.clientX, e.clientY);
    } else if ((e.type === "pointerup" || e.type === "pointercancel") && e.pointerId in touchKeys) {
      delete touchKeys[e.pointerId];
    } else {
      return;
    }
    e.preventDefault();
    updateTouchHighlight();
  }
  ["pointerdown", "pointermove", "pointerup", "pointercancel"].forEach(function (type) {
    touchLayer.addEventListener(type, onPointer);
  });
  // A finger that slides off the controls onto the game still ends there.
  window.addEventListener("pointerup", onPointer);
  window.addEventListener("pointercancel", onPointer);
  window.addEventListener("pointermove", function (e) {
    if (e.pointerId in touchKeys && !touchLayer.contains(e.target)) onPointer(e);
  });
  touchLayer.addEventListener("contextmenu", function (e) {
    e.preventDefault();
  });

  /* --- Main loop ---------------------------------------------------------- */

  function present() {
    copyFrame(M.HEAPU8, M._gbade_emu_framebuffer(emu), image.data);
    ctx2d.putImageData(image, 0, 0);
  }

  function tick(now) {
    rafId = requestAnimationFrame(tick);
    if (!lastTime) lastTime = now;
    lag += now - lastTime;
    lastTime = now;
    if (lag > FRAME_MS * MAX_CATCH_UP) lag = FRAME_MS * MAX_CATCH_UP;

    var ran = 0;
    while (lag >= FRAME_MS) {
      var keys = currentKeys();
      if (keys !== lastKeys) {
        M._gbade_emu_set_keys(emu, keys);
        lastKeys = keys;
      }
      M._gbade_emu_run_frame(emu);
      drainAudio();
      lag -= FRAME_MS;
      ran++;
    }
    if (ran) {
      flushAudio();
      present();
    }
  }

  function run() {
    if (running || !started || document.hidden) return;
    running = true;
    lastTime = 0;
    lag = FRAME_MS; // draw a frame straight away
    rafId = requestAnimationFrame(tick);
    if (audio && audio.resume) audio.resume();
  }

  function stop() {
    if (!running) return;
    running = false;
    cancelAnimationFrame(rafId);
    if (audio && audio.suspend) audio.suspend();
  }

  document.addEventListener("visibilitychange", function () {
    if (document.hidden) {
      stop();
      flushSave();
    } else {
      run();
    }
  });
  window.addEventListener("pagehide", flushSave);
  window.addEventListener("beforeunload", flushSave);

  function start() {
    if (started || !emu) return;
    started = true;
    overlay.hidden = true;
    startAudio();
    try {
      canvas.focus({ preventScroll: true });
    } catch (e) {}
    setInterval(flushSave, SAVE_INTERVAL_MS);
    run();
  }
  overlay.addEventListener("click", start);

  /* --- Boot ---------------------------------------------------------------- */

  function boot() {
    if (!game || typeof game.rom !== "string" || !game.rom) {
      showError("The game data is missing. Make sure game.js is next to this page (export the game again from GBADE).");
      return;
    }
    if (typeof GbadeCore !== "function") {
      showError("The emulator is missing. Make sure gbade-core.js is next to this page (export the game again from GBADE).");
      return;
    }
    var rom;
    try {
      rom = base64ToBytes(game.rom);
    } catch (e) {
      showError("The game data is damaged (game.js could not be read). Export the game again from GBADE.");
      return;
    }

    GbadeCore().then(
      function (mod) {
        M = mod;
        emu = M._gbade_emu_create();
        var save = loadSave();
        var romPtr = M._malloc(rom.length);
        M.HEAPU8.set(rom, romPtr);
        var savePtr = 0;
        if (save && save.length) {
          savePtr = M._malloc(save.length);
          M.HEAPU8.set(save, savePtr);
        }
        // The core keeps its own copies of the ROM and save.
        var ok = M._gbade_emu_load_rom(emu, romPtr, rom.length, savePtr, save ? save.length : 0);
        M._free(romPtr);
        if (savePtr) M._free(savePtr);
        if (!ok) {
          M._gbade_emu_destroy(emu);
          emu = 0;
          showError("This file is not a GBA game the emulator can run.");
          return;
        }
        audioBuf = M._malloc(AUDIO_CHUNK * 4);
        // Remember what the save looks like now, so we only store real changes
        // (games without saves never touch localStorage).
        lastSave = readSave();

        $("overlay-label").textContent = "\u25B6 Click to play";
        $("overlay-hint").textContent = storage
          ? ""
          : "This browser blocks storage here, so progress will not be saved.";
        overlay.disabled = false;
        overlay.focus({ preventScroll: true });
        if (window.matchMedia && window.matchMedia("(pointer: coarse)").matches) {
          $("overlay-label").textContent = "\u25B6 Tap to play";
        }
      },
      function (e) {
        showError("The emulator could not start in this browser (" + (e && e.message ? e.message : e) + ").");
      }
    );
  }

  boot();
})();
