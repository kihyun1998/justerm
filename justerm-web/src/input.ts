// DOM input events → intent objects the backend feeds to justerm-core's pure
// encoders (`encode_key` / `encode_mouse` / …). In frame mode the web only
// normalises events; the protocol/encoding bytes are the backend's job. These
// intent types mirror `justerm-core/src/input.rs` (the backend contract).

/**
 * Mouse event categories the active tracking mode reports — the frame's
 * {@link import("./types").DecodedFrame.mouseWantedEvents} mask (#129, mirroring
 * core `MouseEvents`). A set bit routes that category to the app; else it stays
 * local (selection / scrollback). `Wheel` is the bit S16's wheel routing reads.
 */
export const MouseEvents = {
  /** Button press (every protocol except Off). */
  Down: 1 << 0,
  /** Button release (`?1000`+). */
  Up: 1 << 1,
  /** Wheel turn (`?1000`+ — X10 excludes it). */
  Wheel: 1 << 2,
  /** Motion while a button is held — drag (`?1002`+). */
  Drag: 1 << 3,
  /** Bare motion, no button held (`?1003`). */
  Move: 1 << 4,
} as const;

/**
 * Which modified presses of Enter, Tab, Backspace and Escape reach the application distinct
 * from the bare key under the keyboard modes it has asked for — the frame's
 * {@link import("./types").DecodedFrame.modifiedKeys} mask (#941, mirroring core
 * `ModifiedKeys`). A clear bit means the application receives exactly what the bare key sends,
 * so `(frame.modifiedKeys & ModifiedKeys.ShiftEnter) === 0` is "Shift on Enter is lost".
 */
export const ModifiedKeys = {
  ShiftEnter: 1 << 0,
  ShiftTab: 1 << 1,
  ShiftBackspace: 1 << 2,
  ShiftEscape: 1 << 3,
  AltEnter: 1 << 4,
  AltTab: 1 << 5,
  AltBackspace: 1 << 6,
  AltEscape: 1 << 7,
  CtrlEnter: 1 << 8,
  CtrlTab: 1 << 9,
  CtrlBackspace: 1 << 10,
  CtrlEscape: 1 << 11,
} as const;

/** Modifier bitmask — the kitty scheme core uses (Shift=1, Alt=2, Ctrl=4, …). */
export const Mod = {
  None: 0,
  Shift: 1,
  Alt: 2,
  Ctrl: 4,
  Super: 8,
  Hyper: 16,
  Meta: 32,
  CapsLock: 64,
  NumLock: 128,
} as const;

/** A named key (no payload) — mirrors core `Key`'s unit variants. */
export type NamedKey =
  | "up"
  | "down"
  | "left"
  | "right"
  | "home"
  | "end"
  | "pageup"
  | "pagedown"
  | "insert"
  | "delete"
  | "enter"
  | "tab"
  | "backspace"
  | "escape";

/** A logical key (mirrors core `Key`). */
export type Key =
  | { type: "char"; char: string }
  | { type: "f"; n: number }
  | { type: NamedKey };

/** DOM `KeyboardEvent.key` → named {@link Key} variant. */
const NAMED: Readonly<Record<string, NamedKey>> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
  Insert: "insert",
  Delete: "delete",
  Enter: "enter",
  Tab: "tab",
  Backspace: "backspace",
  Escape: "escape",
};

export type KeyAction = "press" | "repeat" | "release";

/** A key event intent (mirrors core `KeyEvent`). */
export interface KeyEvent {
  key: Key;
  /** Modifier bitmask ({@link Mod}). */
  mods: number;
  action: KeyAction;
}

/** The subset of a DOM `KeyboardEvent` the normaliser reads. */
export interface KeyboardEventLike {
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}

/**
 * A normalised input intent — the outbound unit. The backend feeds it to
 * justerm-core's pure encoders (`encode_key` / `encode_mouse` / `encode_paste` /
 * `encode_focus`) and writes the bytes to the PTY. The web never encodes.
 */
export type Intent =
  | { kind: "key"; event: KeyEvent }
  | { kind: "mouse"; event: MouseEvent }
  | { kind: "paste"; text: string }
  | { kind: "focus"; focused: boolean }
  /** Text sent as typed: committed text from an IME composition
   * ([#116](https://github.com/kihyun1998/justerm/issues/116)), or text a consumer sends with
   * `Terminal.input`, such as a macro. RAW, unbracketed, unlike a clipboard `paste` (?2004). The
   * backend sends its bytes as typed, not through justerm-core's `encode_paste`, which brackets
   * under ?2004 and turns every line ending into CR. Distinct kind because such text behaves like
   * typing, not a paste. */
  | { kind: "text"; text: string };

/** The subset of a DOM `<textarea>` the IME composition controller reads (#116).
 * A real `HTMLTextAreaElement` satisfies it; tests pass a mutable plain object so
 * the controller is exercised without a DOM. */
export interface TextareaLike {
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
}

/**
 * The outbound seam — where normalised intents go. Frame mode wires this to the
 * consumer's IPC channel (→ backend → core encoders → PTY); the future in-wasm
 * mode wires it to the in-browser engine. The inbound analog is `FrameSource`.
 */
export interface InputSink {
  send(intent: Intent): void;
}

/** An in-memory {@link InputSink} that records intents — for tests and demos. */
export class StubInputSink implements InputSink {
  readonly sent: Intent[] = [];
  send(intent: Intent): void {
    this.sent.push(intent);
  }
}

/** A mouse button (mirrors core `MouseButton`). */
export type MouseButton =
  | "left"
  | "middle"
  | "right"
  | "wheelUp"
  | "wheelDown"
  | "wheelLeft"
  | "wheelRight"
  | "back"
  | "forward";

export type MouseAction = "press" | "release" | "motion";

/** A mouse event intent in viewport cell coords (mirrors core `MouseEvent`). */
export interface MouseEvent {
  /** The button, or `null` for bare motion with no button held. */
  button: MouseButton | null;
  action: MouseAction;
  /** 0-based cell coordinates (the encoding shifts to 1-based on the wire). */
  col: number;
  row: number;
  /** 0-based pixel coordinates (used only by the `?1016` SGR-pixels encoding): whole **CSS** px
   * relative to the grid's top-left, floored, and within the grid — so each is an integer in
   * `[0, ceil(cols × cellWidth) − 1]` / `[0, ceil(rows × cellHeight) − 1]`, fitting core's `usize`. */
  px: number;
  py: number;
  mods: number;
}

/** The subset of a DOM `MouseEvent` the normaliser reads. */
export interface MouseEventLike {
  clientX: number;
  clientY: number;
  /** DOM button: 0 = left, 1 = middle, 2 = right (the press/release trigger). */
  button: number;
  /** DOM buttons bitmask of held buttons: 1 = left, 2 = right, 4 = middle. */
  buttons: number;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  /** DOM event timestamp (ms). Used to tell a quick alt-click (cursor move) from
   * a slow one. Optional — only the selection controller's alt-click path reads
   * it; events that never take that path may omit it. */
  timeStamp?: number;
}

/**
 * The geometry a pointer event is resolved against. `cols`/`rows` bound the result, so a pointer
 * outside the grid clamps to the edge cell instead of a negative / past-the-end coordinate — which
 * would wrap to a huge value in core's `MouseEvent.col: usize`.
 *
 * **Every length here is in CSS pixels**, because that is the space `clientX`/`clientY` arrive in
 * and this struct is subtracted from and divided into them directly (see {@link cellEvent} below).
 * `renderer.cellSize()` is **device** px: use `cssCellWidth()`/`cssCellHeight()`, or divide by
 * `devicePixelRatio`.
 *
 * `NaN` in *any* field propagates through {@link clampTo} and poisons every pointer event silently,
 * so the preconditions below are *signalled* at the converters ({@link geometryViolations}), not
 * enforced.
 *
 * Every field must be finite. Beyond that:
 */
export interface CellGeometry {
  /** The canvas's top-left in CSS px, viewport-relative — typically `getBoundingClientRect()`.
   * A *position*, so negative is ordinary: a canvas scrolled above the viewport has a negative top. */
  originX: number;
  originY: number;
  /** One cell, in **CSS** px, and **strictly positive** — `0` is how an unmeasured cell arrives
   * (`fit.ts` refuses to fit on it, and it is xterm's own tell: `hasValidSize` is
   * `width > 0 && height > 0`). Not `renderer.cellSize()`, which is device px. */
  cellWidth: number;
  cellHeight: number;
  /** Grid dimensions — **non-negative integers**. `0` is deliberately legal: a zero-sized grid
   * resolves to cell (0, 0) rather than a negative one, which is the state a consumer is in
   * before it has fitted anything. */
  cols: number;
  rows: number;
}

/** A violated {@link CellGeometry} precondition. */
export interface GeometryViolation {
  field: keyof CellGeometry;
  /** Names the field, what it must be, and the value that arrived. */
  message: string;
}

/**
 * Check a {@link CellGeometry} against the preconditions its fields document — **all** of them, so a
 * second bad field cannot hide behind the first (the signal below warns once per field, so a masked
 * one would never be reported at all).
 *
 * It reports rather than refuses, deliberately: this widget does not measure the cell — the
 * consumer's `getGeometry()` does, per event (pixel→cell is the consumer's under
 * [ADR-0017](https://github.com/kihyun1998/justerm/blob/master/docs/adr/0017-core-consumer-boundary-mechanism-vs-policy.md)).
 * An absent box is refused at that callback instead (see {@link CaptureOptions.getGeometry}).
 */
export function geometryViolations(geom: CellGeometry): GeometryViolation[] {
  const out: GeometryViolation[] = [];
  const violated = (field: keyof CellGeometry, must: string): void => {
    out.push({ field, message: `CellGeometry.${field} must be ${must} (got ${geom[field]})` });
  };
  for (const field of ["originX", "originY"] as const) {
    if (!Number.isFinite(geom[field])) violated(field, "a finite number");
  }
  for (const field of ["cellWidth", "cellHeight"] as const) {
    // `> 0` rejects NaN by itself (`NaN > 0` is false) — the same predicate xterm's `hasValidSize`
    // uses. `Number.isFinite` adds Infinity, on `fit.ts`'s grounds: a non-finite box means "not
    // measured", exactly when we must not compute from it.
    if (!(Number.isFinite(geom[field]) && geom[field] > 0)) violated(field, "a positive finite number");
  }
  for (const field of ["cols", "rows"] as const) {
    if (!(Number.isInteger(geom[field]) && geom[field] >= 0)) violated(field, "a non-negative integer");
  }
  return out;
}

/** Fields already warned about — at most six entries, so it cannot grow with the event stream. */
const warnedGeometryFields = new Set<string>();

/**
 * Signal a violated precondition to whoever is feeding the geometry, then answer anyway — with a
 * bare `console.warn`, deduped per field (it fires at pointer rate).
 */
export function checkGeometry(geom: CellGeometry): void {
  for (const { field, message } of geometryViolations(geom)) {
    if (warnedGeometryFields.has(field)) continue;
    warnedGeometryFields.add(field);
    console.warn(
      `justerm-web: ${message} — every pointer event resolves to a garbage cell until getGeometry() returns a measured value.`,
    );
  }
}

/** Forget which fields have been warned about. Test-only — deliberately absent from the package
 * entry point, like {@link clampTo}, since a consumer has no use for it. */
export function resetGeometryWarnings(): void {
  warnedGeometryFields.clear();
}

/** Clamp `n` to `[0, max]` (with `max` floored to 0 for a degenerate 0-dimension grid).
 * Shared with the selection converter (`selection.ts`) so the two agree by
 * construction rather than by each remembering to bound its own axes (#667). */
export const clampTo = (n: number, max: number): number => Math.max(0, Math.min(Math.max(0, max), n));

const DOM_BUTTON: Readonly<Record<number, MouseButton>> = { 0: "left", 1: "middle", 2: "right" };

/** Which button an event concerns: the trigger on press/release, the *held*
 * button (from the `buttons` bitmask) on motion — `null` for bare motion. */
function buttonOf(ev: MouseEventLike, action: MouseAction): MouseButton | null {
  if (action === "motion") {
    if (ev.buttons & 1) return "left";
    if (ev.buttons & 2) return "right";
    if (ev.buttons & 4) return "middle";
    return null;
  }
  return DOM_BUTTON[ev.button] ?? null;
}

/** Normalise a DOM mouse event into a {@link MouseEvent} intent. */
export function mouseFromDom(ev: MouseEventLike, action: MouseAction, geom: CellGeometry): MouseEvent {
  return cellEvent(ev, buttonOf(ev, action), action, geom);
}

/** Normalise a wheel notch into a wheel-button press {@link MouseEvent} (the
 * app-mouse-reporting case). `deltaY < 0` is up. */
export function wheelMouseFromDom(ev: MouseEventLike, deltaY: number, geom: CellGeometry): MouseEvent {
  return cellEvent(ev, deltaY < 0 ? "wheelUp" : "wheelDown", "press", geom);
}

function cellEvent(
  ev: MouseEventLike,
  button: MouseButton | null,
  action: MouseAction,
  geom: CellGeometry,
): MouseEvent {
  checkGeometry(geom); // #672 — the clamps below propagate a NaN field rather than catching it
  const px = ev.clientX - geom.originX;
  const py = ev.clientY - geom.originY;
  // Clamp to the grid: a pointer outside it (a drag past the edge) reports the edge cell, never a
  // negative / out-of-range coord that would wrap to a huge `usize` in core's `encode_mouse`
  // (#266). px/py are floored to whole CSS px and bounded to the last pixel inside the grid, since
  // `?1016` SGR-pixels sends them into core's `usize` fields too (#907).
  return {
    button,
    action,
    col: clampTo(Math.floor(px / geom.cellWidth), geom.cols - 1),
    row: clampTo(Math.floor(py / geom.cellHeight), geom.rows - 1),
    px: clampTo(Math.floor(px), Math.ceil(geom.cols * geom.cellWidth) - 1),
    py: clampTo(Math.floor(py), Math.ceil(geom.rows * geom.cellHeight) - 1),
    mods: modsOf(ev),
  };
}

/** Normalise a DOM keyboard event into a {@link KeyEvent} intent. */
export function keyFromDom(ev: KeyboardEventLike): KeyEvent {
  return { key: keyOf(ev.key), mods: modsOf(ev), action: "press" };
}

/**
 * Whether this keydown is Shift+Insert or Ctrl+Insert, the system paste and copy chords on Windows
 * and Linux (#1068). {@link captureInput} leaves such a key to the browser — no intent, no
 * `preventDefault` — so its `paste` or `copy` event fires. Insert with any other modifier set is
 * still a key.
 */
export function isSystemClipboardChord(ev: KeyboardEventLike): boolean {
  if (ev.key !== "Insert" || ev.altKey || ev.metaKey) return false;
  return ev.shiftKey !== ev.ctrlKey;
}

/**
 * Whether {@link captureInput} leaves this keydown to the browser — no intent, no `preventDefault` —
 * so the browser's own action for it runs. That is Shift+Insert and Ctrl+Insert on every platform
 * ({@link isSystemClipboardChord}), and on macOS (`mac`) any key that produces a letter with Cmd
 * and no other modifier: Cmd+V pastes, Cmd+C copies, and the rest are the browser's or the app's
 * shortcuts (#1117). Off macOS the same chord is Super, a key the application can bind.
 */
export function leftToBrowser(ev: KeyboardEventLike, mac: boolean): boolean {
  return isSystemClipboardChord(ev) || (mac && isCommandLetter(ev));
}

function isCommandLetter(ev: KeyboardEventLike): boolean {
  if (!ev.metaKey || ev.shiftKey || ev.ctrlKey || ev.altKey) return false;
  return /^\p{L}$/u.test(ev.key);
}

export interface CaptureOptions {
  /**
   * Current canvas origin + cell size (read per event — it changes on resize).
   *
   * **`undefined` means "I could not measure it"**, and it is a real answer rather than a failure:
   * an element with no box (`display: none`, detached, not yet laid out) reports every field as `0`,
   * which is indistinguishable from a box at the origin to anyone but the code that measured it.
   *
   * Answering `undefined` makes the gesture request nothing at all: no cell for the app, no
   * selection change, no scroll. It does **not** end the gesture — a pane shown again under a held
   * button goes on following the pointer.
   */
  getGeometry(): CellGeometry | undefined;
  /**
   * Whether mouse/wheel events on `target` should be *reported to the app*. When false they stay
   * local; default `false`. {@link import("./terminal").Terminal} does not use this: it routes the
   * pointer itself from the frame's `mouseWantedEvents` mask. It is for a consumer building
   * its own widget from these parts.
   */
  mouseReporting?(): boolean;
  /**
   * A gate consulted on each keydown before it becomes a key intent. When
   * it returns `false` the key is left alone — no intent, no `preventDefault` — so
   * an IME can own it (a `keyCode` 229 composition key, or a key that finalizes a
   * composition). Return `true` (the default when absent) to send it as a key —
   * except Shift+Insert and Ctrl+Insert, and on macOS a key that produces a letter with Cmd
   * alone, which are left to the browser's paste, copy and shortcuts.
   */
  beforeKey?(ev: KeyboardEvent): boolean;
}

/**
 * Attach DOM listeners to `target` that normalise events and push intents to
 * `sink`. Keys report unless {@link CaptureOptions.beforeKey} vetoes them, except
 * Shift+Insert and Ctrl+Insert, and — when `navigator.platform` names a Mac — any
 * key that produces a letter with Cmd and no other modifier: the browser keeps
 * their default, so its paste, copy and Cmd shortcuts run. Mouse/wheel report only
 * when `mouseReporting()` (else the consumer handles them locally). Returns a disposer.
 *
 * Browser-only glue — not unit-tested; the per-event normalisation it calls
 * ({@link keyFromDom} / {@link mouseFromDom} / {@link wheelMouseFromDom} / the
 * test for which keys keep their default) is.
 */
export function captureInput(target: HTMLElement, sink: InputSink, opts: CaptureOptions): () => void {
  const reporting = (): boolean => opts.mouseReporting?.() ?? false;
  const mac = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");
  const onKey = (e: KeyboardEvent): void => {
    if (opts.beforeKey && !opts.beforeKey(e)) return; // an IME owns this key
    if (leftToBrowser(e, mac)) return;
    e.preventDefault();
    sink.send({ kind: "key", event: keyFromDom(e) });
  };
  // #819 — an unmeasured box means there is no coordinate to report. The converters themselves keep
  // taking a `CellGeometry`: they are total on a real one, and the refusal belongs at the site that
  // asked for the measurement, not at the arithmetic downstream of it.
  const onMouse =
    (action: MouseAction) =>
    (e: globalThis.MouseEvent): void => {
      if (!reporting()) return;
      const geom = opts.getGeometry();
      if (!geom) return;
      sink.send({ kind: "mouse", event: mouseFromDom(e, action, geom) });
    };
  const onWheel = (e: WheelEvent): void => {
    if (!reporting()) return;
    const geom = opts.getGeometry();
    if (!geom) return;
    sink.send({ kind: "mouse", event: wheelMouseFromDom(e, e.deltaY, geom) });
  };
  const onPaste = (e: ClipboardEvent): void => {
    // preventDefault so the pasted text doesn't also land in the (hidden IME) textarea
    // and accumulate there (#116); we forward it as an intent instead. xterm does the same.
    e.preventDefault();
    sink.send({ kind: "paste", text: e.clipboardData?.getData("text") ?? "" });
  };
  const onFocus = (): void => sink.send({ kind: "focus", focused: true });
  const onBlur = (): void => sink.send({ kind: "focus", focused: false });

  const mousedown = onMouse("press");
  const mouseup = onMouse("release");
  const mousemove = onMouse("motion");
  target.addEventListener("keydown", onKey);
  target.addEventListener("mousedown", mousedown);
  target.addEventListener("mouseup", mouseup);
  target.addEventListener("mousemove", mousemove);
  target.addEventListener("wheel", onWheel);
  target.addEventListener("paste", onPaste);
  target.addEventListener("focus", onFocus);
  target.addEventListener("blur", onBlur);

  return () => {
    target.removeEventListener("keydown", onKey);
    target.removeEventListener("mousedown", mousedown);
    target.removeEventListener("mouseup", mouseup);
    target.removeEventListener("mousemove", mousemove);
    target.removeEventListener("wheel", onWheel);
    target.removeEventListener("paste", onPaste);
    target.removeEventListener("focus", onFocus);
    target.removeEventListener("blur", onBlur);
  };
}

/** DOM modifier booleans → the kitty modifier bitmask (core `Modifiers`). */
function modsOf(ev: {
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}): number {
  return (
    (ev.shiftKey ? Mod.Shift : 0) |
    (ev.altKey ? Mod.Alt : 0) |
    (ev.ctrlKey ? Mod.Ctrl : 0) |
    (ev.metaKey ? Mod.Super : 0)
  );
}

function keyOf(domKey: string): Key {
  const named = NAMED[domKey];
  if (named) return { type: named };
  const fn = /^F(\d{1,2})$/.exec(domKey);
  if (fn) return { type: "f", n: Number(fn[1]) };
  return { type: "char", char: domKey };
}

/**
 * DOM `KeyboardEvent.key` values that name a modifier. `keyOf` maps every key it does
 * not recognise to a `char`, so a bare modifier press arrives as `Char("Shift")` and is
 * indistinguishable from typing without this list.
 */
const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  "Alt",
  "AltGraph",
  "CapsLock",
  "Control",
  "Fn",
  "FnLock",
  "Hyper",
  "Meta",
  "NumLock",
  "ScrollLock",
  "Shift",
  "Super",
  "Symbol",
  "SymbolLock",
]);

/**
 * What the input path saw, for the scroll-on-user-input decision: an {@link Intent} on its
 * way to the application, or `imeKey` — a keydown the IME gate swallowed, which produces no
 * intent at all. `imeKey` carries its DOM `KeyboardEvent.key` because the gate swallows bare
 * modifiers too, and they are not input on either path.
 */
export type InputScrollSignal = Intent | { kind: "imeKey"; key: string };

/** A bare modifier press. `keyOf` maps it to a `char` carrying the DOM key name. */
function isBareModifier(key: Key): boolean {
  return key.type === "char" && MODIFIER_KEYS.has(key.char);
}

/**
 * Whether this signal is the user providing input at all: a key or an IME-swallowed keydown that is
 * not a bare modifier, text sent as typed, or a paste. The question the scroll snap and the
 * selection drop share — and only that: the snap also asks where the view is, the drop does not.
 * Why: [`docs/map/territory/selection.md`](https://github.com/kihyun1998/justerm/blob/master/docs/map/territory/selection.md).
 */
export function isUserInput(signal: InputScrollSignal): boolean {
  switch (signal.kind) {
    case "key":
      return !isBareModifier(signal.event.key);
    case "imeKey":
      return !MODIFIER_KEYS.has(signal.key);
    case "text":
    case "paste":
      return true;
    default:
      return false;
  }
}
