// A very small fake browser for web/test/page.test.js: just enough of the
// DOM for web/player.js to run a real exported game under node, with time
// (requestAnimationFrame, timers) driven by the test instead of a clock.
//
// It reads the export's index.html for the page markup and the <script src>
// list, then runs those files in order inside one `vm` context whose global
// object is the fake `window`, like a browser does. Not shipped in exports.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

/* --- HTML ------------------------------------------------------------------ */

const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
  hellip: "\u2026", larr: "\u2190", uarr: "\u2191", rarr: "\u2192", darr: "\u2193",
};
const VOID_TAGS = new Set(["area", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "wbr"]);

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (all, name) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return String.fromCodePoint(code);
    }
    return ENTITIES[name] !== undefined ? ENTITIES[name] : all;
  });
}

function parseAttributes(text) {
  const attrs = {};
  const re = /([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m;
  while ((m = re.exec(text))) {
    const value = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : "";
    attrs[m[1].toLowerCase()] = decodeEntities(value);
  }
  return attrs;
}

// Builds the <body> children into `body`. Enough for well-formed markup like
// web/index.html, not a general HTML parser.
function parseBody(doc, html, body) {
  const start = html.search(/<body[^>]*>/i);
  const end = html.search(/<\/body>/i);
  let markup = html.slice(start, end).replace(/^<body[^>]*>/i, "");
  markup = markup
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "");
  const stack = [body];
  const re = /<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(markup))) {
    const top = stack[stack.length - 1];
    if (m[5] !== undefined) {
      top.appendChild(doc.createTextNode(decodeEntities(m[5])));
    } else if (m[1]) {
      const tag = m[2].toLowerCase();
      const at = stack.map((el) => el.localName).lastIndexOf(tag);
      if (at > 0) stack.length = at;
    } else {
      const el = doc.createElement(m[2], parseAttributes(m[3]));
      top.appendChild(el);
      if (!m[4] && !VOID_TAGS.has(el.localName)) stack.push(el);
    }
  }
}

function scriptSources(html) {
  const out = [];
  const re = /<script\b([^>]*)>/gi;
  let m;
  while ((m = re.exec(html))) {
    const src = parseAttributes(m[1]).src;
    if (src) out.push(src);
  }
  return out;
}

/* --- DOM ------------------------------------------------------------------- */

class FakeEvent {
  constructor(type, props) {
    this.type = type;
    this.target = null;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    Object.assign(this, props);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.propagationStopped = true;
  }
}

// addEventListener / dispatchEvent, shared by elements, document and window.
class Listeners {
  constructor() {
    this.map = new Map();
  }
  add(type, fn) {
    if (!this.map.has(type)) this.map.set(type, []);
    this.map.get(type).push(fn);
  }
  remove(type, fn) {
    const list = this.map.get(type) || [];
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  call(self, event) {
    for (const fn of (this.map.get(event.type) || []).slice()) fn.call(self, event);
  }
}

class FakeCanvasContext {
  constructor(canvas) {
    this.canvas = canvas;
    this.puts = 0; // number of putImageData calls
    this.lastImage = null;
  }
  createImageData(width, height) {
    return { width, height, data: new Uint8ClampedArray(width * height * 4) };
  }
  putImageData(image, x, y) {
    this.puts++;
    this.lastImage = { image, x, y };
  }
}

class FakeNode {
  constructor(doc) {
    this.ownerDocument = doc;
    this.parentNode = null;
    this.childNodes = [];
  }
  appendChild(node) {
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  get textContent() {
    return this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(text) {
    this.childNodes = [];
    if (text !== "") this.appendChild(this.ownerDocument.createTextNode(String(text)));
  }
}

class FakeText extends FakeNode {
  constructor(doc, text) {
    super(doc);
    this.nodeType = 3;
    this.data = text;
  }
  get textContent() {
    return this.data;
  }
  set textContent(text) {
    this.data = String(text);
  }
}

class FakeElement extends FakeNode {
  constructor(doc, tag, attrs) {
    super(doc);
    this.nodeType = 1;
    this.localName = tag.toLowerCase();
    this.tagName = tag.toUpperCase();
    this.attributes = Object.assign({}, attrs);
    this.style = {};
    this.listeners = new Listeners();
    this.clientWidth = 0;
    this.clientHeight = 0;
    const el = this;
    const classes = () => (el.attributes.class || "").split(/\s+/).filter(Boolean);
    const setClasses = (list) => {
      el.attributes.class = list.join(" ");
    };
    this.classList = {
      contains: (c) => classes().includes(c),
      add: (c) => {
        if (!classes().includes(c)) setClasses(classes().concat(c));
      },
      remove: (c) => setClasses(classes().filter((x) => x !== c)),
      toggle: (c, force) => {
        const on = force === undefined ? !classes().includes(c) : !!force;
        if (on) el.classList.add(c);
        else el.classList.remove(c);
        return on;
      },
    };
    if (this.localName === "canvas") {
      this.width = Number(attrs.width || 300);
      this.height = Number(attrs.height || 150);
      this.context2d = new FakeCanvasContext(this);
    }
  }
  get id() {
    return this.attributes.id || "";
  }
  get className() {
    return this.attributes.class || "";
  }
  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  getAttribute(name) {
    return name in this.attributes ? this.attributes[name] : null;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  // Boolean attributes reflected as properties, like the real DOM.
  get hidden() {
    return "hidden" in this.attributes;
  }
  set hidden(on) {
    if (on) this.attributes.hidden = "";
    else delete this.attributes.hidden;
  }
  get disabled() {
    return "disabled" in this.attributes;
  }
  set disabled(on) {
    if (on) this.attributes.disabled = "";
    else delete this.attributes.disabled;
  }
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  querySelector(selector) {
    // Only ".class", which is all the tests need.
    const name = selector.replace(/^\./, "");
    const walk = (el) => {
      for (const child of el.children) {
        if (child.classList.contains(name)) return child;
        const found = walk(child);
        if (found) return found;
      }
      return null;
    };
    return walk(this);
  }
  getContext(kind) {
    return kind === "2d" && this.context2d ? this.context2d : null;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight };
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  addEventListener(type, fn) {
    this.listeners.add(type, fn);
  }
  removeEventListener(type, fn) {
    this.listeners.remove(type, fn);
  }
  // Calls listeners on the element, then on its parents, the document and the window.
  dispatchEvent(event) {
    if (event.type === "click" && this.disabled) return true; // disabled buttons ignore clicks
    if (!event.target) event.target = this;
    const doc = this.ownerDocument;
    for (let n = this; n && !event.propagationStopped; n = n.parentNode) {
      if (n.listeners) n.listeners.call(n, event);
    }
    if (!event.propagationStopped) doc.listeners.call(doc, event);
    if (!event.propagationStopped) doc.windowListeners.call(doc.defaultView, event);
    return !event.defaultPrevented;
  }
}

class FakeDocument {
  constructor(win, windowListeners) {
    this.defaultView = win;
    this.windowListeners = windowListeners;
    this.listeners = new Listeners();
    this.hidden = false;
    this.activeElement = null;
    this.currentScript = null;
    this.documentElement = this.createElement("html", {});
    this.body = this.documentElement.appendChild(this.createElement("body", {}));
  }
  get visibilityState() {
    return this.hidden ? "hidden" : "visible";
  }
  createElement(tag, attrs) {
    return new FakeElement(this, tag, attrs || {});
  }
  createTextNode(text) {
    return new FakeText(this, text);
  }
  getElementById(id) {
    const walk = (el) => {
      if (el.id === id) return el;
      for (const child of el.children) {
        const found = walk(child);
        if (found) return found;
      }
      return null;
    };
    return walk(this.documentElement);
  }
  elementFromPoint() {
    return null; // no layout here
  }
  addEventListener(type, fn) {
    this.listeners.add(type, fn);
  }
  removeEventListener(type, fn) {
    this.listeners.remove(type, fn);
  }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    this.listeners.call(this, event);
    if (!event.propagationStopped) this.windowListeners.call(this.defaultView, event);
    return !event.defaultPrevented;
  }
}

/* --- Storage --------------------------------------------------------------- */

// In-memory localStorage. Pass the same one to two pages to "reload".
class MemoryStorage {
  constructor(entries) {
    this.data = new Map(Object.entries(entries || {}));
  }
  get length() {
    return this.data.size;
  }
  key(i) {
    return Array.from(this.data.keys())[i] ?? null;
  }
  getItem(key) {
    return this.data.has(key) ? this.data.get(key) : null;
  }
  setItem(key, value) {
    this.data.set(key, String(value));
  }
  removeItem(key) {
    this.data.delete(key);
  }
  clear() {
    this.data.clear();
  }
}

// Storage that refuses writes, like a full quota.
class FullStorage extends MemoryStorage {
  setItem() {
    const e = new Error("The quota has been exceeded.");
    e.name = "QuotaExceededError";
    throw e;
  }
}

/* --- Page ------------------------------------------------------------------ */

const scriptCache = new Map(); // compiled once, run in each page's context

function compiled(file, source) {
  const key = file + "\0" + source.length;
  if (!scriptCache.has(key)) scriptCache.set(key, new vm.Script(source, { filename: file }));
  return scriptCache.get(key);
}

/**
 * Opens dir/index.html in a new fake window.
 *
 * options.storage   a MemoryStorage (default: a new empty one), or "blocked"
 *                   to make `window.localStorage` throw like a privacy setting does.
 * options.files     { "game.js": null } pretends a file is missing,
 *                   { "game.js": "..." } replaces its contents.
 * options.coarse    matchMedia("(pointer: coarse)") answer (default false: a mouse).
 * options.startTime first requestAnimationFrame timestamp, in ms.
 */
function openPage(dir, options) {
  options = options || {};
  const files = options.files || {};
  const read = (name) => {
    if (Object.prototype.hasOwnProperty.call(files, name)) return files[name];
    const file = path.join(dir, name);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  };
  const html = read("index.html");
  if (html === null) throw new Error("no index.html in " + dir);

  const page = {
    now: options.startTime || 10000,
    errors: [], // exceptions from scripts, listeners or callbacks
    console: [], // { level, text }
    rafQueue: new Map(),
    timers: new Map(),
    gamepads: [],
    core: null, // filled in once the player starts the emulator (see wrapCore)
  };
  let nextId = 1;

  const win = {};
  const winListeners = new Listeners();
  const record = (level) => (...args) => page.console.push({ level, text: args.map(String).join(" ") });
  const fakeConsole = { log: record("log"), info: record("info"), warn: record("warn"), error: record("error"), debug: record("debug") };

  let storage = options.storage === undefined ? new MemoryStorage() : options.storage;
  Object.assign(win, {
    console: fakeConsole,
    atob,
    btoa,
    URL: { createObjectURL: () => "blob:fake", revokeObjectURL() {} },
    Blob: class Blob {
      constructor(parts, opts) {
        this.parts = parts;
        this.type = (opts && opts.type) || "";
      }
    },
    TextDecoder,
    TextEncoder,
    performance: { now: () => page.now },
    devicePixelRatio: 1,
    navigator: { userAgent: "fake-browser", getGamepads: () => page.gamepads },
    matchMedia: (query) => ({ media: query, matches: !!options.coarse && query === "(pointer: coarse)", addEventListener() {} }),
    addEventListener(type, fn) {
      winListeners.add(type, fn);
    },
    removeEventListener(type, fn) {
      winListeners.remove(type, fn);
    },
    dispatchEvent(event) {
      if (!event.target) event.target = win;
      winListeners.call(win, event);
      return !event.defaultPrevented;
    },
    requestAnimationFrame(fn) {
      const id = nextId++;
      page.rafQueue.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      page.rafQueue.delete(id);
    },
    setTimeout(fn, ms) {
      const id = nextId++;
      page.timers.set(id, { fn, at: page.now + (ms || 0), every: 0 });
      return id;
    },
    setInterval(fn, ms) {
      const id = nextId++;
      page.timers.set(id, { fn, at: page.now + (ms || 0), every: Math.max(1, ms || 0) });
      return id;
    },
    clearTimeout(id) {
      page.timers.delete(id);
    },
    clearInterval(id) {
      page.timers.delete(id);
    },
  });
  Object.defineProperty(win, "localStorage", {
    get() {
      if (storage === "blocked") {
        const e = new Error("The operation is insecure.");
        e.name = "SecurityError";
        throw e;
      }
      return storage;
    },
  });
  // No AudioContext on purpose: the player must cope without sound.

  const doc = new FakeDocument(win, winListeners);
  win.document = doc;
  win.window = win;
  win.self = win;
  parseBody(doc, html, doc.body);
  const stage = doc.getElementById("stage");
  if (stage) {
    // itch.io's usual embed size.
    stage.clientWidth = 960;
    stage.clientHeight = 640;
  }
  vm.createContext(win);

  const guard = (what, fn) => {
    try {
      return fn();
    } catch (e) {
      page.errors.push(what + ": " + (e && e.stack ? e.stack : e));
      return undefined;
    }
  };

  // Watch the emulator the player creates, so tests can count frames and
  // see what the player passes to it. Only wraps calls, changes nothing.
  function wrapCore() {
    const original = win.GbadeCore;
    if (typeof original !== "function") return;
    win.GbadeCore = function (arg) {
      return original(arg).then((M) => {
        const core = { M, emu: 0, frames: 0, keys: [], loads: [] };
        page.core = core;
        const wrap = (name, after) => {
          const fn = M[name];
          M[name] = function (...args) {
            const result = fn.apply(this, args);
            after(args, result);
            return result;
          };
        };
        wrap("_gbade_emu_create", (args, emu) => {
          core.emu = emu;
        });
        wrap("_gbade_emu_run_frame", () => {
          core.frames++;
        });
        wrap("_gbade_emu_set_keys", (args) => {
          core.keys.push(args[1]);
        });
        wrap("_gbade_emu_load_rom", (args, ok) => {
          const [, romPtr, romLen, savePtr, saveLen] = args;
          core.loads.push({
            romLength: romLen,
            save: savePtr ? Buffer.from(M.HEAPU8.slice(savePtr, savePtr + saveLen)) : null,
            ok,
          });
        });
        return M;
      });
    };
  }

  page.scripts = scriptSources(html);
  page.missing = [];
  for (const src of page.scripts) {
    const source = read(src);
    if (source === null) {
      page.missing.push(src); // like a 404: the page goes on without it
      continue;
    }
    guard(src, () => compiled(path.join(dir, src), source).runInContext(win));
    if (src.includes("gbade-core")) wrapCore();
  }

  Object.assign(page, {
    window: win,
    document: doc,
    storage: () => storage,
    $: (id) => doc.getElementById(id),
    screen: () => doc.getElementById("screen").context2d,

    // The current picture, as RGBA bytes (a copy).
    pixels() {
      const last = page.screen().lastImage;
      return last ? Buffer.from(last.image.data) : null;
    },

    // Waits (real time) until the player is ready to play or shows an error.
    async ready(timeoutMs = 15000) {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        if (!page.$("overlay").disabled || !page.$("error").hidden) return page;
        await new Promise((r) => setTimeout(r, 2));
      }
      throw new Error("the player did not get ready in time");
    },

    click(el) {
      return guard("click", () => el.dispatchEvent(new FakeEvent("click", { bubbles: true })));
    },

    // Sends a keydown/keyup to the page; returns the event to check preventDefault.
    key(type, key, props) {
      const target = doc.activeElement || doc.body;
      const event = new FakeEvent(type, Object.assign({ key, code: key, repeat: false }, props));
      guard(type, () => target.dispatchEvent(event));
      return event;
    },

    setHidden(hidden) {
      doc.hidden = hidden;
      guard("visibilitychange", () => doc.dispatchEvent(new FakeEvent("visibilitychange")));
    },

    // Moves time forward by `ms`: runs due timers, then one animation frame.
    tick(ms) {
      page.now += ms === undefined ? 1000 / 60 : ms;
      for (;;) {
        let due = null;
        for (const [id, t] of page.timers) if (t.at <= page.now && (!due || t.at < due[1].at)) due = [id, t];
        if (!due) break;
        const [id, t] = due;
        if (t.every) t.at += t.every;
        else page.timers.delete(id);
        guard("timer", () => t.fn());
      }
      const callbacks = Array.from(page.rafQueue.values());
      page.rafQueue.clear();
      for (const fn of callbacks) guard("requestAnimationFrame", () => fn(page.now));
    },

    // `seconds` of animation frames at a 60 Hz display rate.
    play(seconds) {
      for (let i = 0, n = Math.round(seconds * 60); i < n; i++) page.tick();
    },
  });
  return page;
}

module.exports = { openPage, MemoryStorage, FullStorage, FakeEvent, parseAttributes, decodeEntities };
