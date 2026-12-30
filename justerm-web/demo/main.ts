// Manual S4 + S8 harness — a scrolling log you can drag-select. The demo plays a
// tiny "backend": it holds the full log, renders the viewport window at the
// current display offset, and re-renders on scrollbar drag or selection change.
// A timer appends lines (following the bottom only when not scrolled up).
//
// S8 — try it: drag to select (char), double-click a word, triple-click a line,
// Alt-drag a block, drag past the top/bottom edge to auto-scroll, Ctrl/Cmd-C to
// copy, middle-click to paste the primary buffer, quick Alt-click to log a
// cursor-move. The selection model is a DEMO fake ({@link FakeSelectionEngine});
// the real one is the backend.
// Run: `pnpm demo` (NOT `vite demo`).
import {
  Accessibility,
  AccessibleViewController,
  BLINK_IDLE_TIMEOUT,
  CommandAnnounceController,
  CommandNavController,
  copySelection,
  DecorationRegistry,
  DomAccessibleView,
  JustermRenderer,
  loadDecoder,
  MarkerKind,
  MouseEvents,
  SCROLLBAR_THUMB_ATTRIBUTE,
  Scrollbar,
  ScreenReaderState,
  SearchController,
  SelectionController,
  StubCommandNavPort,
  StubSelectionPort,
  StubFrameSource,
  Terminal,
  TERSE_ANNOUNCE_TEXT,
  VERBOSE_ANNOUNCE_TEXT,
} from "../src/index";
import { FitController, composeRulerMarks, observeResize, searchRulerMarks } from "../src/index";
import type { AccessiblePort, CursorStyle, FontWeight, SignalSink } from "../src/index";
import type {
  CellGeometry,
  FitInput,
  InputSink,
  LogicalLine,
  ResizePort,
  SearchOptions,
  SearchPort,
  SearchResult,
  SelectionPort,
} from "../src/index";
import type { DecodedFrame } from "../src/types";
import { MarkerIndexCache } from "../src/marker-index";
import { FakeSelectionEngine } from "./fake-select";
import { FakeSearchEngine } from "./fake-search";

// #577: `create` runs once per page load, so the OPTION half of the knob is only reachable by
// reloading with it set — hence a query parameter rather than a button (the button drives the runtime
// setter, which is the other half). Absent ⇒ the option is genuinely omitted below, which is the
// state the "unset behaves exactly as today" check reads.
const bootParams = new URLSearchParams(location.search);
const bootBgAlpha = bootParams.get("bgAlpha");
// #578: same reason as `bgAlpha` above — `create` runs once per page load, so the OPTION half of a
// knob is only reachable by booting with it set. These two additionally have to be applied BEFORE the
// first `fit()`, which is the acceptance criterion a runtime setter cannot demonstrate.
const bootLetterSpacing = bootParams.get("letterSpacing");
const bootLineHeight = bootParams.get("lineHeight");
// #580: same reason again, and it is the *whole* acceptance for these two — "settable at
// construction" is a claim about `create`, which a runtime setter cannot stand in for. The pair also
// boots through two different doors, which is the point of booting both: `cursorThickness` is an
// option, `cursorContrast` rides the `theme` object below.
const bootCursorThickness = bootParams.get("cursorThickness");
const bootCursorContrast = bootParams.get("cursorContrast");
const bootCursorColor = bootParams.get("cursorColor");
// #927: the consumer's default caret shape, an option like `cursorThickness`.
const bootCursorStyle = bootParams.get("cursorStyle") as CursorStyle | null;
// #928: the two weights, options like `cursorStyle`. A digits-only value is passed as a number.
const bootWeight = (key: string): FontWeight | undefined => {
  const v = bootParams.get(key);
  if (v === null) return undefined;
  return /^\d+$/.test(v) ? Number(v) : (v as FontWeight);
};
const bootFontWeight = bootWeight("fontWeight");
const bootFontWeightBold = bootWeight("fontWeightBold");
// #961: subpixel text, an option like the weights. `?subpixelAntialiasing=1` boots with it on.
const bootSubpixel = bootParams.get("subpixelAntialiasing");
// #908: a `Terminal` construction option, so it too is only reachable by booting with it set.
const bootScrollSensitivity = bootParams.get("scrollSensitivity");
const bootScrollOnUserInput = bootParams.get("scrollOnUserInput");

const renderer = await JustermRenderer.create({
  canvasSelector: "#term",
  fontFamily: "monospace",
  fontSize: 16,
  ...(bootBgAlpha === null ? {} : { bgAlpha: Number(bootBgAlpha) }),
  ...(bootLetterSpacing === null ? {} : { letterSpacing: Number(bootLetterSpacing) }),
  ...(bootLineHeight === null ? {} : { lineHeight: Number(bootLineHeight) }),
  ...(bootCursorThickness === null ? {} : { cursorThickness: Number(bootCursorThickness) }),
  ...(bootCursorStyle === null ? {} : { cursorStyle: bootCursorStyle }),
  ...(bootFontWeight === undefined ? {} : { fontWeight: bootFontWeight }),
  ...(bootFontWeightBold === undefined ? {} : { fontWeightBold: bootFontWeightBold }),
  ...(bootSubpixel === null ? {} : { subpixelAntialiasing: bootSubpixel === "1" }),
  theme: {
    ansi: [
      0x000000, 0xcd0000, 0x00cd00, 0xcdcd00, 0x0000ee, 0xcd00cd, 0x00cdcd, 0xe5e5e5, 0x7f7f7f,
      0xff0000, 0x00ff00, 0xffff00, 0x5c5cff, 0xff00ff, 0x00ffff, 0xffffff,
    ],
    defaultFg: 0xcdd6f4,
    defaultBg: 0x1e1e2e,
    selectionBg: 0x45475a, // demo placeholder — #115 owns the real blend
    ...(bootCursorContrast === null ? {} : { cursorContrast: Number(bootCursorContrast) }),
    // Not a knob this slice adds — `cursorColor` has always been on `Theme`. It is bootable because
    // `cursorContrast` is otherwise unobservable at create: the default caret colour is `defaultFg`,
    // which contrasts with every cell the demo draws, so the guard never fires whatever the
    // threshold is. Booting the caret INTO the background is what gives the threshold something to
    // decide.
    ...(bootCursorColor === null ? {} : { cursorColor: Number(bootCursorColor) }),
  },
});

const canvas = document.querySelector<HTMLCanvasElement>("#term")!;

// The widget, assigned below once its wiring deps exist. Focus-restore paths
// (accessible view, control buttons) return focus HERE — the real input target is
// the widget's hidden IME textarea, not the canvas (#116).
let term: Terminal | undefined;
const focusTerminal = (): void => term?.focus();

// Size the renderer to the available CSS box, then read back the grid it fits. The
// JustermRenderer adapter takes a CSS box, divides by the cell to a grid, sizes the
// renderer's device buffer to a grid-exact multiple (#331) AND sets the canvas's CSS
// display box to `cssWidth/cssHeight` so the buffer is crisp, not scaled. Because the
// adapter shrinks the canvas to the grid, measure the VIEWPORT (the #term box is
// 100vw/vh), not the canvas — measuring the canvas would feed back its own shrunk size
// and never re-grow. Pointer→cell mapping stays CSS px (rect ÷ COLS), dpr-independent.
let COLS = 80;
let ROWS = 24;
function fit(): void {
  renderer.resize(Math.max(1, window.innerWidth), Math.max(1, window.innerHeight));
  const ts = renderer.terminalSize();
  COLS = ts.cols;
  ROWS = ts.rows;
}
fit();

// S16 (#133): the Terminal is created *after* its wiring deps (getGeometry,
// displayOffset, render) exist — see the `new Terminal(...)` below with options.
const source = new StubFrameSource();

// #120 S2: marker-anchored decorations. The registry is consumer-side; the
// renderer pulls its rects per frame (joined with the frame's markerPositions)
// and composes them into each cell's colour. The Decorate button below toggles a
// full-row bottom decoration on the last finished command's marker.
const decorations = new DecorationRegistry();
// #490 v16: the wire no longer carries every live marker's absolute line, so anchors above
// the viewport — and every overview-ruler mark — come from an index the consumer pulls and
// maintains. Wired here so `setMarkerIndex` has a caller outside the tests: without one the
// ruler silently empties the moment this demo's decoder pin reaches v16.
//
// **The port is a FAKE**, like `FakeSelectionEngine` and `FakeSearchEngine` above it, and for
// the same reason: this demo hand-builds its frames and runs no engine, so there is nothing
// real to pull from. It exercises the plumbing and the degradation path, not the round trip —
// that proof needs a consumer that actually runs `Engine::marker_index`.
const markerIndex = new MarkerIndexCache(
  {
    index: () =>
      Promise.resolve({
        markers: markerAnchors().map(([id, line]) => ({ id, line, kind: 1 })),
        evictedTotal: 0,
        epoch: markerEpoch,
      }),
  },
  // The index fills on a microtask, and this demo draws on demand — so without this the
  // ruler stays empty until some unrelated event redraws (#490).
  //
  // **No re-entry guard**, deliberately. One was written here on the theory that this
  // callback recurses through `render()` — `render()` drives `sync`, `sync` may pull, the
  // pull calls back — until the page dies. The theory was wrong twice over. Structurally:
  // `MarkerPort.index()` returns a `Promise`, so the `.then` reaching this always runs on a
  // later microtask, by which time `sync()` has returned; a synchronous re-entry cannot be
  // constructed. Empirically (2026-08-05): made to throw on re-entry it never fired across
  // the six specs that drive the index, while a control throwing unconditionally reddened
  // one of them — so the instrument could see a throw, and there was none to see.
  () => render(),
);
decorations.setMarkerIndex(markerIndex);
renderer.setDecorationSource((f) => decorations.decorationsForFrame(f));

// Seed a few lines so the accessible view has content immediately (an empty
// document at summon is poor UX) and the command-nav stub's lines (0/2/4) resolve
// to real document rows from the first frame.
//
// That is a property of *this stub*, not of production, and the comment here claimed
// otherwise until #743. Core's `command_lines` yields document lines into the
// `accessible_text` **it was asked beside**: an index can fall off the end of a
// document sampled at a later instant, and on the alt screen it indexes the primary
// document while the view is showing the alt one — where, if the TUI is tall enough,
// it resolves *in range* onto unrelated content rather than failing. The guard in
// `CommandNavController` catches the out-of-range half; only re-asking for the pair
// catches the rest.
const log: string[] = Array.from({ length: 8 }, (_, i) => `seed row ${i} — select · find=Ctrl-F`);
/** #934: the URI of the OSC 8 link the demo lays over each seed row's "select". */
const OSC8_DEMO_URI = "https://example.com/osc8-select";
let displayOffset = 0;

// S14 (#119): the screen-reader mirror. Mounted off-screen beside the canvas; it
// reads each frame's viewport text (its own CellMirror) into a hidden row tree
// and announces new output via aria-live. Turn on a screen reader (NVDA/VO) to
// hear appended rows; Tab into the hidden list to walk rows. Boundary focus
// scrolls the (demo) backend via onScroll.
// #161: one SR-active gate shared by the output announce (#119) and the command
// announce (#160), so the Screen reader button toggles both. Defaults active; a real host would set it
// from its platform screen-reader detection.
const srState = new ScreenReaderState();
const a11y = new Accessibility(document, renderer.cellPalette, renderer.cellFlags, {
  screenReaderState: srState,
  onScroll: (lines) => {
    displayOffset = Math.min(Math.max(displayOffset - lines, 0), maxOffset());
    render();
  },
  // #152: bridge an AT text selection in the row tree to the selection seam. A real
  // consumer passes the same SelectionPort the mouse uses; the demo logs the resulting
  // (row, col, side) so the DOM glue (getSelection → row/column resolution → bridge)
  // can be driven and asserted headlessly (the mouse path proves the port→core leg).
  selectionPort: {
    begin: (row, col, side, ty) => console.log(`[a11y-sel] begin ${row},${col} ${side} ${ty}`),
    extend: (row, col, side) => console.log(`[a11y-sel] extend ${row},${col} ${side}`),
    clear: () => console.log("[a11y-sel] clear"),
    text: () => Promise.resolve(null),
  },
});
document.body.appendChild(a11y.root);
canvas.addEventListener("blur", () => a11y.onBlur());

// S14/#149 end-to-end spike: the Alt screen button toggles the flag on emitted frames.
// With it ON, the controller must stop announcing new output (a TUI repaint isn't
// "new output") while the hidden row tree keeps mirroring — the alt-screen bit
// (#149 wire v9) driving the announce policy (#119), assembled.
let altScreen = false;

// S16 (#133) / #902: the "App mouse" button cycles the mouse-tracking mode the frame advertises (the
// #129 mouseWantedEvents mask). With any mode on, the widget reports presses and wheel notches to the
// app (logged via the input sink) instead of selecting or scrolling scrollback; ?1002 adds drags and
// ?1003 bare motion.
let appMouse = 0;
/** #902: the tracking modes the App mouse button cycles through, with the mask each one reports. */
const APP_MOUSE_MODES: ReadonlyArray<{ label: string; mask: number }> = [
  { label: "OFF", mask: 0 },
  { label: "?1000", mask: MouseEvents.Down | MouseEvents.Up | MouseEvents.Wheel },
  { label: "?1002", mask: MouseEvents.Down | MouseEvents.Up | MouseEvents.Wheel | MouseEvents.Drag },
  {
    label: "?1003",
    mask: MouseEvents.Down | MouseEvents.Up | MouseEvents.Wheel | MouseEvents.Drag | MouseEvents.Move,
  },
];

// #575: the APPLICATION's cursor blink mode, as core reports it on every frame (wire v4, #81 —
// written by both DECSCUSR `CSI Ps SP q` and att610 `CSI ?12 h/l`). The widget resolves it against
// its own three-state override (`JustermRendererOptions.cursorBlink`).
//
// The demo emitted **no cursor fields at all** until this slice, so `cursorCommand()` always
// returned `{kind:"none"}` and no cursor was ever drawn here. That is why nothing exercised the
// resolution — and plausibly why #575 survived: the only real-browser surface could not show it.
let cursorBlink = false;
let cursorShown = true;
/**
 * Where the demo parks its cursor.
 *
 * **Every other pixel probe on this page assumes a cursorless canvas**, so this must not land on a
 * cell any of them samples — a steady cursor paints the cell and their baselines come back as the
 * cursor colour instead of the background. Measured the moment the cursor was added: `(0,0)` broke
 * `__aboveTopProbe` (*"row 0: baseline rgb(205,214,244)"*). Currently sampled elsewhere:
 * `(0..3, 0)` by `__aboveTopProbe`, `(DECO_ROW, 1)` by `__precedenceProbe`, and
 * `(DECO_ROW, 0)` / `(DECO_ROW, COLS-1)` by `__decorationProbe`. Row 5 is clear of all of them.
 */
let s1SelOverride: number[] | undefined; // THROWAWAY (#249 S1)
const CURSOR_ROW = 5;
const CURSOR_COL = 2;

/**
 * #580 — the DECSCUSR shape the frame reports, mutable so `__cursorPolicyProbe` can ask for a stroke.
 *
 * **Unset** by default, as core reports it before any DECSCUSR (#927), so the renderer draws its
 * `cursorStyle` — a block unless the page was booted with `?cursorStyle=`. Every other pixel probe
 * on this page was calibrated against a block filling `(CURSOR_ROW, CURSOR_COL)`, and a bar would
 * change what they read. It is also the reason the thickness half needs this at all — a block
 * recolours its cell and draws no stroke, so `setCursorThickness` is a visual no-op until the shape
 * is `2` (bar). The probe restores it before returning, the same discipline `__cursorBlinkProbe`
 * follows with `cursorBlink`.
 */
let cursorShape: number | undefined = undefined;

/**
 * #911 — the column the emitted frames put the cursor at, so a probe can deliver an ECHO.
 *
 * `CURSOR_COL` everywhere else, and every other probe depends on that (see `CURSOR_ROW`'s note).
 * This exists because the origin a composition latches is a PREDICTION of where the committed text
 * will leave the engine's cursor, and with a constant cursor no arm of any test can compare the
 * prediction against the thing predicted — the page has no backend, so nothing ever echoes.
 * `__preeditOriginProbe` moves it by exactly one syllable and restores it, the same discipline
 * `__cursorBlinkProbe` follows with `cursorBlink`.
 */
let probeCursorCol = CURSOR_COL;

/**
 * #637 — unsolicited output that MOVES the cursor while an IME composition is open.
 *
 * Opt-in and off by default, because a *stationary* cursor is load-bearing everywhere else on this
 * page: every pixel probe assumes the cursor never leaves `CURSOR_ROW` (see its note), and #631's
 * `__imeAnchorProbe` reproduces its defect precisely *because* the cursor does not move. #637 is the
 * opposite condition, and this page could not produce it at all — `positionTextarea`'s cache is keyed
 * on the cursor *cell*, so 300ms of appended rows moved the anchor exactly zero times. That is why
 * "type Korean while output scrolls" observes nothing here without this flag.
 *
 * The advance rides `appendTick`, the same timer that appends output, which is what makes the motion
 * *unsolicited* — the composing user is not the one moving it. That is reachable mover #1 on #637.
 */
let cursorDrift = false;
let driftRow = CURSOR_ROW;

// #576: SGR 5 (blink) text. Split into the two halves the design splits it into — the APPLICATION
// asks for blinking cells (`sgr5Text`, which core would report as the cell flag), and the CONSUMER
// decides whether and how fast they blink (`setTextBlinkInterval`, off by default). Both start off,
// which is what a widget with no configuration does.
//
// The cells are `█` (U+2588) on purpose: a concealed cell collapses to background only, so the ink
// has to fill the cell for a single-pixel probe to tell the phases apart — a normal glyph leaves
// the sampled corner background in *both* phases. Row 7 is clear of every other probe's cells (see
// CURSOR_ROW's note: rows 0, 2 and 5 are taken).
let sgr5Text = false;
let textBlinkOn = false;
/** The demo's consumer-side cadence. Arbitrary on purpose — there is no reference default (only
 * xterm.js animates text blink and its `blinkIntervalDuration` defaults to `0`), so this number is
 * the demo's product choice, not a constant of the widget. */
const DEMO_TEXT_BLINK_INTERVAL = 600;
const BLINK_ROW = 7;
const BLINK_COL = 4;
const BLINK_WIDTH = 3;
const BLOCK_GLYPH = 0x2588;

// #928: a run of regular `M` and, one blank cell later, a run of bold `M`, drawn only while `__fontWeightProbe` asks
// for it. Row 9 is clear of the other probes' rows (0, 2, 5, 7).
let weightText = false;
const WEIGHT_ROW = 9;
const WEIGHT_COL = 4;
const WEIGHT_WIDTH = 4;
/** The bold run starts one blank cell past the regular run, so neither run's overhanging ink (the
 * renderer's horizontal bleed band, justerm#966) lands in the other's sample. */
const WEIGHT_BOLD_COL = WEIGHT_COL + WEIGHT_WIDTH + 1;
const WEIGHT_GLYPH = 0x4d;

// #577: the consumer's background opacity. Starts at `1` and the option is deliberately left OFF the
// `create` call below, so the page boots in the state a widget with no configuration is in — which is
// what `__bgAlphaProbe`'s first sample reads, and the only way to observe the unset default at all.
let bgAlpha = bootBgAlpha === null ? 1 : Number(bootBgAlpha);
/** What the demo's button drops to. Arbitrary, like the blink interval: the references disagree on a
 * default (alacritty ships `1.0`, xterm.js ships `allowTransparency: false`) and neither is a number
 * this widget could inherit, so it is a demo choice — low enough that the page behind clearly shows. */
const DEMO_BG_ALPHA = 0.5;

// #150 accessible view: the Accessible view button summons the whole-log document (a real backend runs
// core `accessible_text`; the demo joins its log), Escape closes + returns focus.
canvas.tabIndex = 0; // make the canvas a focus target for restore
const accessiblePort: AccessiblePort = { text: async () => log.join("\n") };
const accessibleView = new DomAccessibleView(document, () => viewCtrl.close());
document.body.appendChild(accessibleView.el);
const viewCtrl = new AccessibleViewController(accessiblePort, accessibleView, {
  restoreFocus: () => focusTerminal(),
});

// #160 command announce: an OSC-133 CommandFinished mark on a frame → a screen-
// reader announce + an exit-driven success/fail earcon. The Finish command button simulates a command
// finishing (toggling exit 0/1) so a real SR reads the outcome and the tones
// distinguish success from failure by ear. The mark rides `markerPositions` (the
// #159 wire); in a real backend it comes from core parsing OSC 133.
// A SEPARATE, *polite* live region (not #119's output region): VSCode speaks the
// outcome on a polite `status()` channel that doesn't interrupt ongoing speech,
// and sharing #119's region would let an output flush clobber the announce.
const cmdLive = document.createElement("div");
cmdLive.setAttribute("aria-live", "polite");
cmdLive.setAttribute("aria-atomic", "true");
cmdLive.setAttribute("data-testid", "command-live"); // e2e hook (#160 announce)
Object.assign(cmdLive.style, {
  position: "absolute",
  width: "1px",
  height: "1px",
  overflow: "hidden",
  clipPath: "inset(50%)",
  whiteSpace: "nowrap",
});
document.body.appendChild(cmdLive);
const audio = new AudioContext();
function beep(freq: number): void {
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.frequency.value = freq;
  osc.connect(gain).connect(audio.destination);
  gain.gain.setValueAtTime(0.1, audio.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.15);
  osc.start();
  osc.stop(audio.currentTime + 0.15);
}
const cmdSignal: SignalSink = {
  commandSucceeded: () => {
    console.log("[demo] signal: command succeeded");
    beep(880); // high tone = success
  },
  commandFailed: () => {
    console.log("[demo] signal: command failed");
    beep(220); // low tone = failure
  },
};
// #167: the controller owns SR-gating via the `auto` policy state, so the sinks
// are passed RAW (not wrapped by srState.gate*). `screenReaderActive` feeds the
// shared #161 state into the default all-`auto` policy — identical suppression to
// the old blanket wrap, but now an `on` modality could override SR-off. cmdCtrl
// still tracks every finished mark, so no backlog replays when SR flips on.
const cmdCtrl = new CommandAnnounceController(
  {
    announce: (text) => {
      cmdLive.textContent = text;
    },
    clear: () => {
      cmdLive.textContent = "";
    },
  },
  cmdSignal,
  {
    screenReaderActive: () => srState.isActive(),
    // #179: the announce *text* is consumer policy (ADR-0017). The injected
    // formatter dispatches to a preset by the live `terseAnnounce` toggle, so the
    // Terse button flips verbose ("Command failed, exit N") ↔ VSCode-parity terse
    // ("Command failed") through the real controller, not a fixed string.
    announceText: (outcome, exit) =>
      (terseAnnounce ? TERSE_ANNOUNCE_TEXT : VERBOSE_ANNOUNCE_TEXT)(outcome, exit),
  },
);
let nextMarkId = 1;
let commandMarks: number[] = [];
let cmdFailToggle = false;
let terseAnnounce = false;
// #120 S2: the Decorate button drops a marker at a visible content row and a
// full-row bottom decoration on it, so the green tint composes under real glyphs.
const DECO_MARKER_ID = 9000;
const DECO_ROW = 2;
// #480: the decoration anchors to a FIXED absolute buffer line — the content line under viewport
// row DECO_ROW at the moment it is registered — captured here, never re-derived from the viewport.
// Its viewport row is derived per frame (`decoAbsLine - top`), so the highlight scrolls WITH the
// content while the ruler mark stays at the buffer position, exactly as a real core marker does.
// Gated by `decorationOnScreen()`, so its value when no decoration is live is irrelevant.
// The #461 probe drives it above the viewport top (the "anchor scrolled off the top" case the
// seeded demo cannot otherwise reach) by setting it directly.
let decoAbsLine = 0;
let lineDecoration: { dispose(): void } | undefined;
// #458: two extra marker ids the precedence probe switches on, so a frame can carry TWO anchors
// covering the same cell — the only shape that can distinguish registration-order precedence from
// core's marker-emission order. Emitted (in this array's order, i.e. "core order") only while the
// probe sets `precedenceLine`; the seeded demo never has two decoration anchors otherwise.
const PRECEDENCE_MARKER_IDS = [9001, 9002] as const;
let precedenceLine: number | undefined;

// #490: the anchor set this demo would have shipped in the departed `markerLines` group,
// now the answer its fake `MarkerPort` gives. One source, read by both — so the migration
// window's two paths cannot drift apart while both exist.
function markerAnchors(): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  if (decorationOnScreen() && !altScreen) out.push([DECO_MARKER_ID, decoAbsLine]);
  if (precedenceLine !== undefined) {
    for (const id of PRECEDENCE_MARKER_IDS) out.push([id, precedenceLine]);
  }
  return out;
}

// The epoch a frame reports. Bumped whenever the anchor set changes in a way no eviction
// delta explains — which, for a demo that never evicts, is any change at all. Real engines
// derive this; here it is hand-maintained, which is the honest shape for a fake.
let markerEpoch = 0;
let lastAnchorKey = "";
function refreshMarkerEpoch(): void {
  const key = JSON.stringify(markerAnchors());
  if (key !== lastAnchorKey) {
    lastAnchorKey = key;
    markerEpoch++;
  }
}
// #189: the live decoration is scoped to the buffer it was created on (mirroring
// core's per-buffer markers, #187) — its marker only rides that buffer's frames,
// and an alt-scoped decoration is disposed on alt-leave (core's clearAllMarkers on
// ?1049l). Undefined ⇔ no live decoration.
let decorationBuffer: "primary" | "alt" | undefined;
// The decoration's marker rides the CURRENT frame only when its buffer is the active
// one — so a primary decoration is absent from the alt frame (no cross-buffer bleed,
// like core omitting primary markers on an alt frame) and vice versa.
const decorationOnScreen = () =>
  lineDecoration !== undefined && (decorationBuffer === "alt") === altScreen;

// #166 command navigation: Prev/Next walk the command history inside the
// accessible view. A real backend returns core `command_lines` (document line +
// text + exit); the demo presets three whose `line`s index into the log. Nav
// reveals the line (DomAccessibleView.reveal), announces the command on the same
// polite region (#160), and reuses the exit-driven earcon (cmdSignal). Summoning
// the view (re)loads the list and resets the cursor to the end.
const navPort = new StubCommandNavPort();
navPort.list = [
  { line: 0, command: "echo hello", exit: 0 },
  { line: 2, command: "false", exit: 1 },
  { line: 4, command: "ls -la", exit: 0 },
];
const navCtrl = new CommandNavController(
  navPort,
  {
    announce: (text) => {
      cmdLive.textContent = text;
    },
    clear: () => {
      cmdLive.textContent = "";
    },
  },
  cmdSignal,
  accessibleView,
);

// --- Demo control bar: clickable, labelled buttons instead of F-key shortcuts
// (discoverable, show current state, and no F5=refresh footgun). Each action is a
// named function; toggles reflect their state in the button label. ---
function toggleAltScreen(): void {
  altScreen = !altScreen;
  // #189: leaving the alt screen disposes any alt-scoped decoration. core fires
  // `MarkerDisposed` on any alt-leave (?47l/?1047l/?1049l all route through the
  // per-buffer `clearAllMarkers`, term.rs `switch_to_primary`, #187); a real consumer
  // forwards that to `decorations.onMarkerDisposed`. The demo forwards it directly so
  // the alt-line highlight clears on alt-leave, primary decorations untouched.
  if (!altScreen && decorationBuffer === "alt") {
    decorations.onMarkerDisposed(DECO_MARKER_ID);
    lineDecoration = undefined;
    decorationBuffer = undefined;
    decoBtn.textContent = "Decorate line: OFF";
    console.log("[demo] alt-leave disposed the alt-scoped decoration (#189)");
  }
  altBtn.textContent = `Alt screen: ${altScreen ? "ON" : "OFF"}`;
  console.log(`[demo] altScreen = ${altScreen} (announce ${altScreen ? "SUPPRESSED" : "on"})`);
  render(); // repaint: the frame's altScreen flips and any alt decoration clears
}
function summonAccessibleView(): void {
  // whole-buffer document for the screen reader; the query can reject (IPC).
  // On open, (re)load the command list so nav starts from the end (#166).
  viewCtrl
    .summon()
    .then(() => navCtrl.load())
    .catch((err) => console.error("[demo] accessible view failed", err));
}
function navPrevCommand(): void {
  navCtrl.previous().catch((err) => console.error("[demo] nav prev failed", err));
}
function navNextCommand(): void {
  navCtrl.next().catch((err) => console.error("[demo] nav next failed", err));
}
function finishCommand(): void {
  // Simulate a command finishing, alternating success/failure. A stride-5 marker
  // record `(id, row, kind, exitPresent, exitBits)` rides the next frame.
  const exit = cmdFailToggle ? 1 : 0;
  cmdFailToggle = !cmdFailToggle;
  commandMarks = [nextMarkId++, ROWS - 1, MarkerKind.CommandFinished, 1, exit];
  console.log(`[demo] simulated command finish, exit ${exit}`);
  render({ scrollCount: 0 }); // a Partial frame carries the mark → cmdCtrl announces
  cmdBtn.textContent = `Finish command (next exit ${cmdFailToggle ? 1 : 0})`;
}
// #417: a runtime font-size change exercises the wired setFontSize (#406). A bigger font makes a
// bigger cell, so the SAME viewport fits fewer columns — re-fit + repaint, and log the new grid so
// the effect is observable (a consumer would drive fit off this exactly like a container resize).
let demoFontSize = 16;
function toggleFontSize(): void {
  demoFontSize = demoFontSize === 16 ? 20 : 16;
  renderer.setFontSize(demoFontSize);
  fit(); // COLS/ROWS re-derive from the viewport ÷ the new (larger/smaller) cell
  render();
  fontBtn.textContent = `Font: ${demoFontSize}px`;
  console.log(`[demo] font size ${demoFontSize}px → grid ${COLS}x${ROWS}`);
}
// #578: the two typography knobs. Both MOVE THE CELL, so each follows `toggleFontSize`'s shape
// exactly — setter, then `fit()`, then `render()`. That order is the contract, not a convention: the
// renderer re-sizes its own drawing buffer inside the setter, so without the `fit()` the demo would
// keep driving the engine at the old grid while the canvas display box describes a buffer that no
// longer exists.
let demoLetterSpacing = bootLetterSpacing === null ? 0 : Number(bootLetterSpacing);
let demoLineHeight = bootLineHeight === null ? 1 : Number(bootLineHeight);

function toggleLetterSpacing(): void {
  demoLetterSpacing = demoLetterSpacing === 0 ? 4 : 0;
  renderer.setLetterSpacing(demoLetterSpacing);
  fit();
  render();
  letterSpacingBtn.textContent = `Letter spacing: ${demoLetterSpacing}px`;
  console.log(`[demo] setLetterSpacing(${demoLetterSpacing}) → grid ${COLS}x${ROWS} (#578)`);
}

function toggleLineHeight(): void {
  demoLineHeight = demoLineHeight === 1 ? 1.6 : 1;
  renderer.setLineHeight(demoLineHeight);
  fit();
  render();
  lineHeightBtn.textContent = `Line height: ${demoLineHeight}`;
  console.log(`[demo] setLineHeight(${demoLineHeight}) → grid ${COLS}x${ROWS} (#578)`);
}

// #420: a runtime theme swap exercises the wired setTheme (renderer setPalette #405). Two schemes
// with opposite defaults (dark ↔ light) so any sampled pixel changes; the demo samples the drawing
// buffer (device px — readPixels there is reliable, unlike a composited screenshot #352) and logs it.
const themeDark = {
  ansi: [0x000000, 0xcd0000, 0x00cd00, 0xcdcd00, 0x0000ee, 0xcd00cd, 0x00cdcd, 0xe5e5e5, 0x7f7f7f, 0xff0000, 0x00ff00, 0xffff00, 0x5c5cff, 0xff00ff, 0x00ffff, 0xffffff],
  defaultFg: 0xcdd6f4, defaultBg: 0x1e1e2e, selectionBg: 0x45475a,
};
const themeLight = {
  ansi: [0xffffff, 0xdd5555, 0x55aa55, 0xaaaa00, 0x5555dd, 0xaa55aa, 0x00aaaa, 0x202020, 0x808080, 0xff0000, 0x00aa00, 0xaaaa00, 0x0000ff, 0xaa00aa, 0x008888, 0x000000],
  defaultFg: 0x101010, defaultBg: 0xf0f0f0, selectionBg: 0xb0c4de,
};
let themeIsLight = false;
function toggleTheme(): void {
  themeIsLight = !themeIsLight;
  renderer.setTheme(themeIsLight ? themeLight : themeDark); // rebuilds palette → setPalette → renders
  // Sample the drawing buffer's centre after setTheme has re-resolved + presented.
  const gl = canvas.getContext("webgl2")!;
  const [w, h] = [gl.drawingBufferWidth, gl.drawingBufferHeight];
  const px = new Uint8Array(4);
  gl.readPixels(w >> 1, h >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  themeBtn.textContent = `Theme: ${themeIsLight ? "light" : "dark"}`;
  console.log(`[demo] theme=${themeIsLight ? "light" : "dark"} centre=rgb(${px[0]},${px[1]},${px[2]})`);
}
function toggleDecorateLine(): void {
  // #120 S2: toggle a full-row bottom decoration anchored to a marker at a visible
  // content row. It projects each frame (marker row × registry) and the renderer
  // composes its bg UNDER the glyphs — a green line highlight, legible text on top.
  if (lineDecoration) {
    lineDecoration.dispose();
    lineDecoration = undefined;
    decorationBuffer = undefined;
  } else {
    // #189: scope the decoration to the buffer it's created on. On the alt screen it
    // becomes an alt-scoped decoration (rides only alt frames, disposed on alt-leave);
    // on primary it's a primary decoration (absent from alt frames — no bleed).
    decorationBuffer = altScreen ? "alt" : "primary";
    decoAbsLine = viewTop() + DECO_ROW; // #480: capture the absolute buffer line under row DECO_ROW
    lineDecoration = decorations.register({
      markerId: DECO_MARKER_ID,
      x: 0,
      width: COLS,
      height: 3, // #202: a multi-row highlight — tints 3 rows from the marker down
      layer: "bottom",
      bg: 0x008f00, // green — distinct from defaultBg, glyphs stay readable above
      // #120 S3: also mark it on the overview ruler (orange), to demo the scrollbar
      // mark alongside the cell tint.
      overviewRulerOptions: { color: 0xff8800 },
    });
  }
  decoBtn.textContent = `Decorate line: ${lineDecoration ? "ON" : "OFF"}`;
  render(); // repaint (Full) so the decoration composes into the current cells
}
function toggleTerse(): void {
  // #179: flip the announce-text verbosity. Verbose (default) speaks the exit code
  // on failure; terse drops it (VSCode parity). Only the failure wording changes —
  // success is "Command succeeded" either way.
  terseAnnounce = !terseAnnounce;
  terseBtn.textContent = `Announce: ${terseAnnounce ? "TERSE" : "VERBOSE"}`;
  console.log(`[demo] announceText = ${terseAnnounce ? "terse" : "verbose"}`);
}
function toggleScreenReader(): void {
  // Route through the a11y seam (not srState directly) so reactivation re-syncs
  // the row tree (#169). The shared srState still updates, so the command
  // announce/signal gate (#160/#161) sees it too.
  a11y.setScreenReaderActive(!srState.isActive());
  srBtn.textContent = `Screen reader: ${srState.isActive() ? "ON" : "OFF"}`;
  console.log(
    `[demo] screenReaderActive = ${srState.isActive()} (announce/earcon ${srState.isActive() ? "on" : "SUPPRESSED"}, tree churn ${srState.isActive() ? "on" : "SKIPPED"})`,
  );
}

// #575: flip the APPLICATION's blink mode on the emitted frames — what `CSI 1 q` / `CSI 2 q` (or
// `CSI ?12 h` / `CSI ?12 l`) would do. With the widget's override left at its default
// (`undefined` = follow the application), this button is the whole decision.
function toggleCursorBlink(): void {
  cursorBlink = !cursorBlink;
  cursorBlinkBtn.textContent = `Cursor blink: ${cursorBlink ? "ON" : "OFF"}`;
  console.log(`[demo] frame.cursorBlink = ${cursorBlink} (the application's mode, #575)`);
  render(); // re-emit so the next frame carries the new mode
}

// #576, the application's half: emit a run of cells carrying SGR 5 — what `ESC[5m` would set.
function toggleSgr5Text(): void {
  sgr5Text = !sgr5Text;
  sgr5TextBtn.textContent = `SGR 5 text: ${sgr5Text ? "ON" : "OFF"}`;
  console.log(
    `[demo] cell BLINK flag = ${sgr5Text} at row ${BLINK_ROW}, cols ${BLINK_COL}..${BLINK_COL + BLINK_WIDTH - 1} (the application's half, #576)`,
  );
  render(); // re-emit so the next frame carries the flag
}

// #576, the consumer's half: the interval is the policy, and `0` (the default) means the text is
// shown steadily. This is the knob a consumer sets; nothing the application sends can turn it on.
/**
 * #637 — make the anchor and the input seam VISIBLE, so a human can perform the observation.
 *
 * Without this the page is unobservable for this question: the textarea is `opacity: 0` so the anchor
 * has no on-screen position, the demo has no backend so typing never echoes, and a Korean IME draws no
 * candidate window until Hanja conversion is requested. "Nothing happened" and "it worked and nothing
 * shows it" are the same picture — which is why the observation kept failing.
 *
 * **Does not touch the textarea.** It is the measurand: its `left`/`top` are what #637 is about, and its
 * width decides where the caret rect sits inside the box, which is what the OS reads to place the
 * candidate window. So the marker is a SEPARATE overlay that mirrors `getBoundingClientRect()`, and the
 * textarea keeps every style `makeHiddenTextarea` gave it. A revealed textarea would have been the
 * easier build and would have perturbed the thing under test.
 */
let imeHud: { box: HTMLDivElement; readout: HTMLDivElement; raf: number } | undefined;

function toggleImeHud(): void {
  if (imeHud) {
    cancelAnimationFrame(imeHud.raf);
    imeHud.box.remove();
    imeHud.readout.remove();
    imeHud = undefined;
    imeHudBtn.textContent = "IME HUD: OFF";
    return;
  }
  const ta = document.querySelector("textarea")!;
  ta.addEventListener(
    "keydown",
    (e) => {
      lastKeyCode = `${e.keyCode} (key=${JSON.stringify(e.key)} code=${e.code}) isComposing=${e.isComposing}`;
    },
    { capture: true },
  );
  const box = document.createElement("div");
  Object.assign(box.style, {
    position: "fixed",
    border: "2px solid #f38ba8",
    background: "rgba(243,139,168,0.25)",
    pointerEvents: "none",
    zIndex: "300",
  } satisfies Partial<CSSStyleDeclaration>);
  const readout = document.createElement("div");
  Object.assign(readout.style, {
    position: "fixed",
    top: "8px",
    left: "8px",
    padding: "6px 10px",
    background: "rgba(30,30,46,0.92)",
    color: "#cdd6f4",
    font: "12px ui-monospace, monospace",
    whiteSpace: "pre",
    border: "1px solid #45475a",
    borderRadius: "4px",
    pointerEvents: "none",
    zIndex: "300",
  } satisfies Partial<CSSStyleDeclaration>);
  document.body.append(box, readout);

  const tick = (): void => {
    const r = ta.getBoundingClientRect();
    // Minimum 8px wide so a 1px anchor is actually findable on screen; the box is an overlay, so
    // padding it out cannot move the textarea it is reporting on.
    Object.assign(box.style, {
      left: `${r.left}px`,
      top: `${r.top}px`,
      width: `${Math.max(r.width, 8)}px`,
      height: `${r.height}px`,
    });
    readout.textContent =
      `IME anchor  left=${ta.style.left} top=${ta.style.top}\n` +
      `focused     ${document.activeElement === ta ? "YES (typing reaches the widget)" : "NO — click the terminal"}\n` +
      `drift       ${cursorDrift ? "ON (output is moving the cursor)" : "OFF"}\n` +
      `last intent ${lastIntentLabel}\n` +
      `last keyCode ${lastKeyCode}\n` +
      `textarea    ${JSON.stringify(ta.value)}`;
    imeHud!.raf = requestAnimationFrame(tick);
  };
  imeHud = { box, readout, raf: requestAnimationFrame(tick) };
  imeHudBtn.textContent = "IME HUD: ON";
}

// #637: turn the unsolicited cursor motion on so a REAL IME can be observed against it. Resets the
// drift row to the parked cell on the way off, so the pixel probes get their constant back.
function toggleCursorDrift(): void {
  cursorDrift = !cursorDrift;
  if (!cursorDrift) driftRow = CURSOR_ROW;
  render();
  cursorDriftBtn.textContent = `Cursor drift: ${cursorDrift ? "ON" : "OFF"}`;
  console.log(`[demo] cursor drift ${cursorDrift ? "ON" : "OFF"} (#637: unsolicited anchor mover)`);
}

function toggleTextBlink(): void {
  textBlinkOn = !textBlinkOn;
  const ms = textBlinkOn ? DEMO_TEXT_BLINK_INTERVAL : 0;
  renderer.setTextBlinkInterval(ms);
  textBlinkBtn.textContent = `Text blink: ${textBlinkOn ? `${ms}ms` : "OFF"}`;
  console.log(`[demo] setTextBlinkInterval(${ms}) (the consumer's half, #576)`);
}

// #577: the consumer's background opacity. The page behind the canvas is what shows through, so the
// visible effect of this button is `index.html`'s checkerboard rising through the terminal — which is
// exactly the dependency the option's doc warns about: the widget only stops writing opaque pixels,
// it cannot make whatever is behind it transparent.
//
// That checkerboard is load-bearing, not decoration. The page background used to be `#1e1e2e`, the
// same value `defaultBg` is set to below, so this button was visually a no-op while the e2e stayed
// green — `readPixels` samples the drawing buffer before the compositor, so a passing pixel test and
// an invisible feature are compatible states. Anything added here that a human is meant to SEE needs
// a backdrop it can be seen against.
function toggleBgAlpha(): void {
  bgAlpha = bgAlpha === 1 ? DEMO_BG_ALPHA : 1;
  renderer.setBgAlpha(bgAlpha);
  bgAlphaBtn.textContent = `Bg alpha: ${bgAlpha === 1 ? "OPAQUE" : bgAlpha}`;
  console.log(`[demo] setBgAlpha(${bgAlpha}) (the consumer's policy, #577)`);
  // No `render()` here on purpose: the setter presents on its own, and a re-emit would hide it if it
  // ever stopped doing so.
}

function toggleAppMouse(): void {
  // S16 (#133) / #902: step to the next tracking mode; the next frame carries its mask.
  appMouse = (appMouse + 1) % APP_MOUSE_MODES.length;
  const mode = APP_MOUSE_MODES[appMouse]!;
  appMouseBtn.textContent = `App mouse: ${mode.label}`;
  console.log(`[demo] appMouse = ${mode.label} (mask ${mode.mask})`);
  render(); // re-emit so the next frame carries the new mask
}
// #117: push consumer events through the source's event channel (a real backend
// drains them from core). The widget routes each to the events handlers above.
let titleN = 0;
let cwdN = 0;
function emitTitle(): void {
  source.pushEvent({ type: "title", title: `justerm — tab ${++titleN}` });
}
function emitBell(): void {
  source.pushEvent({ type: "bell" });
}
function emitCwd(): void {
  source.pushEvent({ type: "cwd", cwd: `file://host/home/ki/dir${++cwdN}` });
}

// #841: the OSC 52 pair rides the SAME event channel. The store's text and the
// empty target are the bytes tmux 3.2a was measured emitting on the RHEL 9 VM
// (core #828, `tmux_clipboard.raw`) — core resolves that empty field to
// "clipboard", so this is what the widget actually receives from a real emitter.
function emitClipboardStore(): void {
  source.pushEvent({ type: "clipboardStore", target: "clipboard", text: "HELLOJUSTERM" });
}
// The terminator ALTERNATES bel/st across clicks. tmux used BEL, but a query button
// that only ever emits one of the two cannot tell "echoes the terminator" apart from
// "hard-codes bel" — so the button emits both and the e2e asserts each (#836).
let queryN = 0;
function emitClipboardQuery(): void {
  const terminator = ++queryN % 2 === 1 ? "bel" : "st";
  source.pushEvent({ type: "clipboardQuery", target: "clipboard", terminator });
}

const controls = document.createElement("div");
Object.assign(controls.style, {
  position: "fixed",
  bottom: "0",
  left: "0",
  right: "0",
  display: "flex",
  // #578: WRAP. Without it this row overflows the viewport once enough buttons accumulate, and a
  // button past the right edge is *visible to `toBeVisible()` but not clickable* — `locator.click`
  // just times out. Adding this slice's two buttons crossed that threshold and broke #420 and #429,
  // which had nothing to do with spacing; the bar had simply run out of room. Epic #583 has four more
  // slices, each of which adds controls.
  //
  // **This trades a horizontal limit for a vertical one on the same counter, and the new axis is the
  // one that matters.** The bar is `position: fixed; bottom: 0` with `zIndex: 200`, so each wrapped
  // row grows it UPWARD over the canvas and over the accessible-view overlay (z 100). It does not
  // resize the canvas, so the pixel probes are unaffected — they all sample the top rows. What it
  // eats is **pointer hit-testing near the bottom edge**, which is what broke in the first place:
  // scrollbar-track drags, selection drag-scroll past the last row, and clicks on the lower
  // accessible-view rows would be intercepted. Nothing in the suite reaches there today (its canvas
  // pointer work is all at y≈50, and the scrollbar tests read DOM state rather than dragging), so
  // this is headroom being spent, one row per slice, not a present failure. When a bottom-edge
  // pointer test does appear, move the bar into the layout instead of overlaying it.
  flexWrap: "wrap",
  gap: "8px",
  alignItems: "center",
  padding: "6px 10px",
  background: "#181825",
  borderTop: "1px solid #313244",
  font: "12px system-ui, sans-serif",
  // Above the accessible-view overlay (z 100) so command nav (#166) stays
  // reachable while the view is open.
  zIndex: "200",
});
function demoButton(
  label: string,
  onClick: () => void,
  restoreFocus = true,
): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  Object.assign(b.style, {
    cursor: "pointer",
    padding: "4px 10px",
    background: "#313244",
    color: "#cdd6f4",
    border: "1px solid #45475a",
    borderRadius: "4px",
    font: "inherit",
  });
  b.addEventListener("click", () => {
    onClick();
    // Return focus to the widget's input textarea so keyboard/IME continues — except
    // for command nav, which moves focus to the revealed accessible-view line (#166).
    if (restoreFocus) focusTerminal();
  });
  return b;
}
const viewBtn = demoButton("Accessible view (log)", summonAccessibleView);
const altBtn = demoButton("Alt screen: OFF", toggleAltScreen);
const cmdBtn = demoButton("Finish command (next exit 0)", finishCommand);
const decoBtn = demoButton("Decorate line: OFF", toggleDecorateLine);
const terseBtn = demoButton("Announce: VERBOSE", toggleTerse);
const srBtn = demoButton("Screen reader: ON", toggleScreenReader);
const appMouseBtn = demoButton("App mouse: OFF", toggleAppMouse);
const cursorBlinkBtn = demoButton("Cursor blink: OFF", toggleCursorBlink); // #575
const sgr5TextBtn = demoButton("SGR 5 text: OFF", toggleSgr5Text); // #576 (application half)
const textBlinkBtn = demoButton("Text blink: OFF", toggleTextBlink); // #576 (consumer half)
const cursorDriftBtn = demoButton("Cursor drift: OFF", toggleCursorDrift); // #637
const imeHudBtn = demoButton("IME HUD: OFF", toggleImeHud); // #637
// Label derived, not hardcoded: `?bgAlpha=` may have booted this page translucent, and a button that
// said OPAQUE then would be a false report of the state it is about to toggle.
const bgAlphaBtn = demoButton(
  `Bg alpha: ${bgAlpha === 1 ? "OPAQUE" : bgAlpha}`,
  toggleBgAlpha,
); // #577: runtime setBgAlpha
const titleBtn = demoButton("Set title", emitTitle); // #117
const bellBtn = demoButton("Bell", emitBell); // #117
const cwdBtn = demoButton("Set cwd", emitCwd); // #117
const clipStoreBtn = demoButton("Clipboard store", emitClipboardStore); // #841
const clipQueryBtn = demoButton("Clipboard query", emitClipboardQuery); // #841
const prevBtn = demoButton("Prev command", navPrevCommand, false);
const nextBtn = demoButton("Next command", navNextCommand, false);
const fontBtn = demoButton("Font: 16px", toggleFontSize); // #417: runtime setFontSize
const themeBtn = demoButton("Theme: dark", toggleTheme); // #420: runtime setTheme
// Labels derived, since `?letterSpacing=` / `?lineHeight=` may have booted this page away from the
// defaults — same reason as the Bg alpha button (#577).
const letterSpacingBtn = demoButton(`Letter spacing: ${demoLetterSpacing}px`, toggleLetterSpacing); // #578
const lineHeightBtn = demoButton(`Line height: ${demoLineHeight}`, toggleLineHeight); // #578
controls.append(
  viewBtn,
  altBtn,
  cmdBtn,
  decoBtn,
  terseBtn,
  srBtn,
  appMouseBtn,
  cursorBlinkBtn,
  sgr5TextBtn,
  textBlinkBtn,
  cursorDriftBtn,
  imeHudBtn,
  bgAlphaBtn,
  titleBtn,
  bellBtn,
  cwdBtn,
  clipStoreBtn,
  clipQueryBtn,
  prevBtn,
  nextBtn,
  fontBtn,
  letterSpacingBtn,
  lineHeightBtn,
  themeBtn,
);
document.body.appendChild(controls);

// Echo-dedup (#119) is fed from the OUTBOUND intents so it covers IME commits and
// pasted runs too (a `text` intent), not just single keydowns — otherwise a screen
// reader announces IME-typed characters twice (once as they're typed, once as the
// shell echoes them). Wired via the input sink below.

/** Absolute log line shown at viewport row 0 for the current scroll. */
const viewTop = (): number => Math.max(0, log.length - ROWS - displayOffset);
const maxOffset = (): number => Math.max(0, log.length - ROWS);

const engine = new FakeSelectionEngine(() => log, viewTop, () => ROWS);
const searchEngine = new FakeSearchEngine();

// #440: the overview ruler's search half. The colours are the CONSUMER's (ADR-0017) — a real host
// resolves them from its theme beside `matchBackground`; the demo picks two that read against the
// scrollbar track. Amber for a line carrying matches, salmon for the line the emphasis is on.
const SEARCH_RULER = { matchColor: 0xe5c07b, activeMatchColor: 0xe06c75 };
// The controller is constructed far below (it awaits the wasm regex validator), while `render` is
// callable before that — so the ruler reads through a holder rather than the binding, which would
// be in its temporal dead zone on the first frames.
let searchRulerLines: (() => { lines: readonly number[]; activeIndex: number | undefined }) | undefined;

// `out` set = an incremental output frame (Partial). `scrollCount > 0` only when
// the buffer is full and content actually scrolled off the top — sending a
// phantom scroll while the screen is still filling shifts the mirror wrongly
// (a real backend emits the scroll op only on a real scroll). A repaint
// (scrollbar/selection) passes nothing → a Full frame.
function viewportFrame(out?: { scrollCount: number }): DecodedFrame {
  // #490: settle the epoch BEFORE the literal reads it. Bumping it after the frame was
  // built shipped a frame one epoch behind what the port answers, and the two then never
  // agreed — which is exactly the mismatch the cache must not chase.
  refreshMarkerEpoch();
  const top = viewTop();
  const rows = log.slice(top, top + ROWS);
  const codepoints: number[] = [];
  const spans: number[] = [];
  let offset = 0;
  // #255: emit EVERY cell of every row (pad to COLS with spaces), like a real core —
  // which sends the whole viewport, not just non-empty content. Blank cells then paint
  // space-on-defaultBg (dark); a sparse frame left them unpainted, showing beamterm's
  // GL-default (blue) since `batch.clear` doesn't back-fill un-drawn cells.
  for (let line = 0; line < ROWS; line++) {
    const chars = [...(rows[line] ?? "")];
    chars.length = COLS; // clamp long lines; pad short ones (holes → spaces below)
    spans.push(line, 0, COLS - 1, offset, COLS);
    for (const c of chars) codepoints.push(c ? c.codePointAt(0)! : 0x20);
    offset += COLS;
  }
  const n = codepoints.length;
  const flags: number[] = new Array(n).fill(0);
  // #576: the application's half — a run of cells carrying SGR 5. Every row emitted COLS cells in
  // order above, so the flat index is row-major.
  if (sgr5Text) {
    for (let i = 0; i < BLINK_WIDTH; i++) {
      const at = BLINK_ROW * COLS + BLINK_COL + i;
      codepoints[at] = BLOCK_GLYPH;
      flags[at] = renderer.cellFlags.blink;
    }
  }
  // #934: an OSC 8 hyperlink over each seed row's "select", as an application's link arrives.
  const link: number[] = new Array(n).fill(0);
  for (let line = 0; line < ROWS; line++) {
    const text = rows[line] ?? "";
    const at = text.startsWith("seed row") ? [...text].indexOf("s", 9) : -1;
    if (at >= 0) for (let i = 0; i < "select".length; i++) link[line * COLS + at + i] = 1;
  }
  if (weightText) {
    for (let i = 0; i < WEIGHT_WIDTH; i++) {
      codepoints[WEIGHT_ROW * COLS + WEIGHT_COL + i] = WEIGHT_GLYPH;
      const bold = WEIGHT_ROW * COLS + WEIGHT_BOLD_COL + i;
      codepoints[bold] = WEIGHT_GLYPH;
      flags[bold] = renderer.cellFlags.bold;
    }
  }
  return {
    cols: COLS,
    rows: ROWS,
    // Incremental output → Partial; a repaint (scrollbar/selection) → Full.
    kind: out ? 1 : 0,
    codepoints,
    fg: new Array(n).fill(0),
    bg: new Array(n).fill(0),
    flags,
    extra: new Array(n).fill(0),
    spans,
    sideTable: [],
    link,
    linkTable: [OSC8_DEMO_URI],
    displayOffset,
    scrollbackLen: maxOffset(),
    altScreen, // #149: drives the a11y announce policy (Alt screen button)
    // S16/#129/#902: the pointer-routing mask of the App mouse mode.
    mouseWantedEvents: APP_MOUSE_MODES[appMouse]!.mask,
    selectionSpans: engine.range(), // S8: the live selection projected onto the view
    matchSpans: searchEngine.matchSpans(top, ROWS), // S9: search matches on the view
    // #429: the ACTIVE match rides its own wire group (also present in matchSpans;
    // the renderer's ranking paints it in the active colour, above the selection).
    activeMatchSpans: searchEngine.activeMatchSpans(top, ROWS),
    // #160 command marks (Finish command) + #120 S2 decoration marker (Decorate line).
    // #189: the decoration marker rides a frame only when its buffer is active, so a
    // primary decoration is omitted from alt frames (and vice versa) — no bleed.
    // #120 S2/#480: the decoration is anchored to a FIXED absolute buffer line (`decoAbsLine`),
    // so its viewport row is DERIVED here (`decoAbsLine - top`). markerPositions carries that row
    // only while it is on the viewport (`0 <= row < ROWS`), mirroring core's `marker_positions`
    // filter EXACTLY (term.rs: `m.line.checked_sub(top)?` drops an ABOVE-top marker, `row < rows`
    // drops a BELOW-viewport one). The wired marker index answers with the absolute line
    // unconditionally, so an off-viewport anchor (above-top, #461) still resolves from there —
    // which since v16 is the only place it can (#490).
    markerPositions: [
      ...commandMarks,
      ...(decorationOnScreen() && decoAbsLine - top >= 0 && decoAbsLine - top < ROWS
        ? [DECO_MARKER_ID, decoAbsLine - top, MarkerKind.Plain, 0, 0]
        : []),
      // #458 probe: both anchors on the SAME line, emitted in id order — "core order".
      ...(precedenceLine !== undefined && precedenceLine - top >= 0 && precedenceLine - top < ROWS
        ? PRECEDENCE_MARKER_IDS.flatMap((id) => [
            id,
            precedenceLine! - top,
            MarkerKind.Plain,
            0,
            0,
          ])
        : []),
    ],
    // #120 S3: every live marker's absolute buffer line — the FIXED `decoAbsLine`, so the ruler
    // mark stays at the buffer position as you scroll (the #480 slide is gone) and an above-top
    // anchor still resolves. Only a primary decoration on the primary screen: the ruler is a
    // scrollback navigator, suppressed on alt (rulerMarksForFrame), and alt has no scrollback.
    // #490 v16: the drift check a consumer compares against its index size.
    markerCount: markerAnchors().length,
    // #490: the basis the index rebases against, and the epoch that tells it to re-pull.
    // A real engine derives both; this demo never evicts, so the basis is fixed and the
    // epoch is bumped by `refreshMarkerEpoch()` whenever the anchor set changes.
    evictedTotal: 0,
    markerEpoch,
    // #575: the cursor rides every frame, like core emits it. `cursorBlink` is the application's
    // half of the blink decision; the widget resolves it against its consumer override.
    cursorRow: cursorDrift ? driftRow : CURSOR_ROW, // #637: drift is opt-in, see `cursorDrift`
    cursorCol: probeCursorCol, // CURSOR_COL, except while `__preeditOriginProbe` delivers an echo
    // Core couples these: `cursor_visible: self.cursor.visible && self.display_offset == 0`
    // (#48 — a cell-invert caret would ink over scrollback). Modelled here because a fake that
    // reports the caret visible while scrolled up cannot produce #921's precondition at all, and
    // an instrument that cannot see the defect reports the same thing as a fixed codebase.
    cursorVisible: cursorShown && displayOffset === 0,
    cursorShape, // unset by default (#927); `__cursorPolicyProbe` swaps in a bar (#580)
    cursorBlink,
    ...(out && out.scrollCount > 0
      ? { hasScroll: true, scrollTop: 0, scrollBottom: ROWS - 1, scrollCount: out.scrollCount }
      : {}),
  } as DecodedFrame;
}

const bar = new Scrollbar(document.body, {
  onScroll: (offset) => {
    displayOffset = offset;
    render();
  },
});

function render(out?: { scrollCount: number }): void {
  const frame = viewportFrame(out);
  source.push(frame);
  a11y.onFrame(frame); // S14: mirror the viewport + announce new output
  cmdCtrl.onFrame(frame); // #160: announce + signal a finished command
  bar.update({ displayOffset, scrollbackLen: maxOffset(), rows: ROWS });
  // #490: adopt the frame's basis before projecting — `lineOf` rebases against it, and a
  // changed epoch is what makes the index re-pull.
  markerIndex.sync(frame);
  // #120 S3 + #440: TWO mark sources — marker-anchored decorations and search matches — joined by
  // the library, never concatenated here. `composeRulerMarks` owns ADR-0024 R3's total order (class
  // partition first, then source rank); a host doing that join itself re-derives the rule per host,
  // and no unit test can see a violation because vitest has no layout — only `__rulerLayerProbe`.
  const searchRuler = searchRulerLines?.() ?? { lines: [], activeIndex: undefined };
  bar.setMarks(
    composeRulerMarks(
      decorations.rulerMarksForFrame(frame),
      searchRulerMarks(searchRuler.lines, searchRuler.activeIndex, frame, SEARCH_RULER),
    ),
  );
}

// --- S8 wiring: SelectionController → fake engine; the widget feeds it presses (#902) ---
/** #902: presses that became a selection, and pointer reports that reached the app — counted so a
 * probe can tell "went to the app", "stayed local" and "went nowhere" apart without reading logs. */
let selectionBeginCount = 0;
let mouseIntentCount = 0;

// The fake backend behind the write-side seam: apply each command, re-render so
// the new selection's overlay spans reach the renderer.
const port: SelectionPort = {
  begin: (r, c, s, ty) => {
    selectionBeginCount++;
    console.log(`[sel] begin ${ty} @${c},${r}`); // #902: observable proof of a LOCAL press
    engine.begin(r, c, s, ty);
    render();
  },
  extend: (r, c, s) => {
    engine.extend(r, c, s);
    render();
  },
  clear: () => {
    console.log("[sel] clear"); // #913: observable proof that typing dropped the selection
    engine.clear();
    render();
  },
  text: async () => engine.text(),
};

// Cell size in CSS px = the displayed box ÷ the grid — DPR-independent, so it
// matches the CSS-pixel pointer coords. (Reading cellSize() in buffer px would
// be off by devicePixelRatio and the selection would land on the wrong row.)
// `undefined` when the canvas has no box — `display: none`, detached, not yet laid out (#819). Every
// field of an absent box reads as `0`, and `0` is a legal origin, so this callback is the last place
// that can still tell "there is no box" from "the box is at the corner": one `getBoundingClientRect`
// answers both and only the code holding the element knows which it asked for. Testing the AREA and
// not the origin is the point — a canvas legitimately at (0, 0) must keep working.
const getGeometry = (): CellGeometry | undefined => {
  const r = canvas.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return undefined;
  return { originX: r.left, originY: r.top, cellWidth: r.width / COLS, cellHeight: r.height / ROWS, cols: COLS, rows: ROWS };
};

// S16 (#133): mount the widget as a COMPLETE terminal — it captures input, routes
// the wheel, and restarts the cursor blink on typing. In frame mode the sink
// forwards intents to the backend's encoders (encode_key/…); the demo has no
// backend, so it logs them — proving keys/paste/focus (and a wheel notch when
// "App mouse" is ON) reach the seam. The wheel's LOCAL branch scrolls scrollback
// via onScroll — the SAME shape the scrollbar drag uses (one coherent request).
/** #637: how many KEY intents have reached the seam. Read by `__imeDriftProbe` as its evidence that
 * a composition is genuinely open — a `CompositionController` in composing state swallows CapsLock
 * (keyCode 20) and an idle one passes it through, so the counter not moving IS the composing state.
 * Without that, the probe would assert its own premise (#337). */
let keyIntentCount = 0;
/** #637: the last intent that reached the seam, as text. The demo has no backend, so typing is
 * invisible on the grid and "nothing happened" and "it worked but nothing echoes" look identical —
 * which is exactly what made a human IME observation unperformable. The HUD below shows this. */
let lastIntentLabel = "(none yet)";
/**
 * #637 — the raw `keyCode` of the last keydown that reached the textarea, recorded so a key's identity
 * is a MEASUREMENT rather than an inference from a Windows VK constant. It decides behaviour: the
 * composition gate whitelists 229 (IME-consumed) and 16/17/18/20, and finalizes the composition on
 * anything else — so whether the Hanja key arrives as 229 or as 25 is the difference between "the IME
 * keeps composing" and "our gate ended it first".
 *
 * Passive by construction: capture phase, no `preventDefault`, no `stopPropagation`. It observes the
 * same event `captureInput` is about to handle and changes nothing about it.
 */
let lastKeyCode = "(none yet)";
const inputSink: InputSink = {
  send: (intent) => {
    if (intent.kind === "key") {
      keyIntentCount++;
      console.log(`[input] key ${JSON.stringify(intent.event.key)} mods=${intent.event.mods}`);
      // Feed printable typed chars to the a11y echo-dedup (#119).
      if (intent.event.key.type === "char") a11y.onKey(intent.event.key.char);
      lastIntentLabel = `key ${JSON.stringify(intent.event.key)}`;
    } else if (intent.kind === "mouse") {
      mouseIntentCount++;
      console.log(
        `[input] mouse ${intent.event.action} ${intent.event.button} @${intent.event.col},${intent.event.row} px=${intent.event.px},${intent.event.py}`,
      );
    }
    else if (intent.kind === "paste") console.log(`[input] paste ${JSON.stringify(intent.text)}`);
    else if (intent.kind === "text") {
      console.log(`[input] text ${JSON.stringify(intent.text)}`); // #116 IME commit
      a11y.onKey(intent.text); // dedup the committed run so its echo isn't re-announced
      lastIntentLabel = `text ${JSON.stringify(intent.text)} ← IME COMMIT`;
    } else console.log(`[input] focus ${intent.focused}`);
  },
};
// #116: the widget mounts its hidden IME textarea into `element`, which a canvas
// can't parent — so wrap the canvas in a relative container and hand THAT over. The
// canvas keeps the pointer (selection); the textarea is the keyboard/IME target.
const termContainer = document.createElement("div");
// The text cursor sits on the widget's element rather than the canvas, so the pointer cursor the
// widget sets over a hovered link (#934) is not hidden by a child's own.
Object.assign(termContainer.style, { position: "relative", width: "100vw", height: "100vh", cursor: "text" });
document.body.insertBefore(termContainer, canvas);
termContainer.appendChild(canvas);
/** The page's search chord (Ctrl/Cmd+F) — claimed from the terminal, handled by the search box. */
const isSearchChord = (e: KeyboardEvent): boolean => (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f";

let primaryBuffer = "";
let selectionChanges = 0;
const controller = new SelectionController(port, getGeometry, {
  getRows: () => ROWS,
  isAtBottom: () => displayOffset === 0,
  // Drag past an edge: positive = scroll toward newer (offset → 0).
  onScroll: (lines) => {
    console.log(`[sel] drag-scroll ${lines}`); // #902: observable proof the widget ticks a held drag
    displayOffset = Math.min(Math.max(displayOffset - lines, 0), maxOffset());
    render();
  },
  onMoveCursor: (c) => console.log(`[alt-click] move cursor to row ${c.row}, col ${c.col}`),
  onPrimarySelection: (t) => {
    primaryBuffer = t;
  },
  // #914: the second selection-out signal. Counted rather than logged because the point of the
  // proof is the *rate* as well as the fact — a de-dup that fired per pixel would still log.
  onSelectionChange: () => {
    selectionChanges++;
  },
  onPaste: () => {
    if (primaryBuffer) {
      log.push(`[middle-click paste] ${primaryBuffer.replace(/\n/g, " ⏎ ")}`);
      render();
    }
  },
});

// #902: count the widget's ticks. The controller ignores a tick with no drag, so a timer the widget
// failed to stop after the release would scroll nothing and be invisible — only the call count shows it.
let tickCount = 0;
const tickController = controller.tick.bind(controller);
controller.tick = () => {
  tickCount++;
  tickController();
};
window.__tickCount = () => tickCount;

// #914: proves both selection-out signals survive the REAL stack — Terminal -> PointerRouter ->
// LocalPointer — which a unit test driving the controller directly cannot reach.
window.__selectionProbe = () => ({ changes: selectionChanges, primary: primaryBuffer });

// #934: what the widget's link wiring did — the URIs it activated and the spans it last asked the
// renderer to underline (recorded here, since the published renderer may predate the binding).
const linkOpens: string[] = [];
let linkHover: number[] | null = null;
const linkTold: Array<string | null> = [];
const setLinkHover = renderer.setLinkHover.bind(renderer);
renderer.setLinkHover = (spans) => {
  linkHover = [...spans];
  setLinkHover(spans);
};
window.__linkProbe = () => ({
  opens: [...linkOpens],
  hover: linkHover,
  told: [...linkTold],
  cursor: termContainer.style.cursor,
  geom: getGeometry() ?? null,
  rows: log.slice(viewTop(), viewTop() + ROWS),
});

window.__endWidget = () => term?.dispose();

term = new Terminal(source, renderer, {
  element: termContainer,
  input: inputSink,
  getGeometry,
  // #902: the widget owns the pointer — it routes each press to the app or to this controller and
  // follows the gesture itself, so the page binds no mouse listeners for selection.
  selection: controller,
  // #934: links. The widget owns hover and click; opening is this page's policy — a new tab with
  // `opener` severed, as xterm's handler does. The port answers from the log the way a backend
  // answers from core's `viewport_logical_lines` (the demo's rows never wrap).
  links: {
    onActivate: (uri) => {
      linkOpens.push(uri);
      console.log(`[link] open ${uri}`);
      if (!window.__keepLinksHome) window.open(uri, "_blank", "noopener,noreferrer");
    },
    // #1129: an OSC 8 link's text can hide its address, so the page shows it as a tooltip.
    onHover: (uri) => {
      linkTold.push(uri);
      termContainer.title = uri;
    },
    // #1130: over an application that tracks the mouse, only a click with Shift opens it.
    onHoverNeedsShift: (uri, _ev, spans) => {
      linkTold.push(`Shift+click: ${uri} @${[...spans].join(",")}`);
      termContainer.title = `Shift+click: ${uri}`;
    },
    onLeave: () => {
      linkTold.push(null);
      termContainer.title = "";
    },
    port: {
      lineAt: (row) => {
        const text = [...(log[viewTop() + row] ?? "")].slice(0, COLS).join("").replace(/ +$/, "");
        const line: LogicalLine = { text, cells: [...text].map((_, c) => [row, c] as [number, number]) };
        return Promise.resolve(text === "" ? undefined : line);
      },
    },
  },
  // #901: the search chord is this page's, so the widget must not also send it to the shell. The
  // page's own `keydown` listener (below the search box) still opens the box as the event bubbles.
  // `__keyClaim` is the e2e's policy, asked only about the keys the page does not claim itself.
  beforeKey: (e) => !isSearchChord(e) && (window.__keyClaim?.(e) ?? true),
  // Local wheel scroll → move the demo backend's viewport and re-render. Clamped
  // by the widget already; this just applies the requested offset.
  ...(bootScrollSensitivity === null ? {} : { scroll: { scrollSensitivity: Number(bootScrollSensitivity) } }),
  ...(bootScrollOnUserInput === null ? {} : { scrollOnUserInput: bootScrollOnUserInput !== "0" }),
  onScroll: (offset) => {
    console.log(`[scroll] → displayOffset ${offset}`); // observable signal (e2e/live proxy)
    // The REQUEST is logged above; applying it is what `__deferScrollEcho` can postpone (#913).
    const apply = (): void => {
      displayOffset = offset;
      render();
    };
    const defer = window.__deferScrollEcho;
    if (defer === undefined) apply();
    else setTimeout(apply, defer);
  },
  // #117: fire-and-forget consumer notifications. A real backend drains core events
  // and pushes them through the source's event channel; the demo pushes them from the
  // buttons below. onTitle drives the document title (xterm parity), onBell/onCwd log.
  events: {
    onTitle: (t) => {
      document.title = t;
      console.log(`[event] title ${JSON.stringify(t)}`);
    },
    onBell: () => console.log("[event] bell"),
    onCwd: (uri) => console.log(`[event] cwd ${JSON.stringify(uri)}`),
  },
  // #841: OSC 52. A real embedder decides its policy here; the demo honours both
  // directions against the real browser clipboard so the round trip is drivable.
  // `readText` is permission-gated and generally wants a user gesture, and an OSC
  // 52 query arrives from the STREAM — so the reject path is the interesting one
  // and it is logged rather than swallowed silently.
  clipboard: {
    provider: {
      writeText: async (target, text) => {
        await navigator.clipboard.writeText(text);
        console.log(`[clipboard] wrote ${JSON.stringify(text)} to ${target}`);
      },
      readText: async (target) => {
        // Logged at CALL time, not only on the outcome: `readText()` was measured
        // hanging on the permission prompt (see src/clipboard.ts), so without this
        // the Clipboard query button looks unwired rather than blocked.
        console.log(`[clipboard] read requested for ${target}`);
        try {
          const text = await navigator.clipboard.readText();
          console.log(`[clipboard] read ${JSON.stringify(text)} from ${target}`);
          return text;
        } catch (e) {
          console.log(`[clipboard] read DENIED for ${target}: ${String(e)}`);
          throw e; // the controller turns this into silence — no reply is sent
        }
      },
    },
    // A real backend calls core `Engine::report_clipboard(target, text, terminator)`
    // and writes the drained reply to the pty. The demo has no engine, so it logs
    // the three values that would cross — the terminator being the one #836 added.
    port: {
      report: (target, text, terminator) =>
        console.log(
          `[clipboard] report ${target} ${JSON.stringify(text)} term=${terminator}`,
        ),
    },
  },
});
term.mount();

canvas.addEventListener("contextmenu", (e) => e.preventDefault());

window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
    void copySelection(port, (t) => navigator.clipboard.writeText(t)).then((ok) => {
      if (ok) console.log("[copy] selection → clipboard");
    });
  }
});

// --- S9 wiring: search box → SearchController → fake search engine ---

const searchPort: SearchPort = {
  search: async (q, options) => {
    const n = searchEngine.search(q, log, options);
    render(); // matchSpans now carry the highlights
    return n;
  },
  showMatch: async (i) => {
    const m = searchEngine.match(i);
    if (!m) return;
    // Off-screen match → scroll it to the viewport centre (xterm); on-screen →
    // leave the scroll. Then designate it on the ACTIVE channel (#429) so it
    // paints in its own colour above selection + matches — it is NOT selected:
    // the selection stays the user's, coexisting with search navigation.
    const row = m.startLine - viewTop();
    if (row < 0 || row >= ROWS) {
      const centred = log.length - ROWS - (m.startLine - Math.floor(ROWS / 2));
      displayOffset = Math.min(Math.max(centred, 0), maxOffset());
    }
    searchEngine.setActive(i);
    render();
  },
  // The scroll-free re-designation channel (#429): after an output re-search the
  // engine's active designation reset, so restore it without moving the viewport.
  designateMatch: async (i) => {
    searchEngine.setActive(i);
    render();
  },
  // Where the emphasis went after the last hand-over (#437/#441): the backend
  // owns the match positions, so only it can say which index still names the
  // occurrence the user was on. Without this the emphasis silently jumps to a
  // different piece of text whenever output shifts the set, and every keystroke
  // re-lands on match 0.
  anchoredIndex: async () => searchEngine.anchoredIndex(),
  // #440: every match's absolute buffer line for the overview ruler — the PRE-cap set (this fake
  // caps nothing, which is what the ruler wants: it is a whole-buffer distribution view, unlike
  // the viewport-only `matchSpans` above).
  matchLines: async () => searchEngine.matchLines(),
  // Drop the paint but keep the session (#687): the invalid-regex path (#316 D2)
  // needs the screen to stop showing a rejected query's matches, and typing `(`
  // in regex mode is not the user leaving the search box. The anchor survives,
  // so the character that completes the pattern returns to where they were.
  clearHighlights: () => {
    searchEngine.clearHighlights();
    render();
  },
  clear: () => {
    // Search state only — a live selection is the USER's (#429; pre-#429 the
    // selection was the active-match emphasis, which is why this used to clear it).
    searchEngine.clear();
    render();
  },
};

// Real wasm regex validator (core's dialect, #316 D2) — the search box red-flags
// an invalid regex-mode query as-you-type rather than showing a silent 0 matches.
// JS `RegExp` can't stand in: its grammar differs from core's `regex` crate.
const { isValidRegex } = await loadDecoder();
const search: SearchController = new SearchController(searchPort, {
  isValidRegex,
  // The debounced re-search moves the CURRENT index too, not just the total
  // (#437) — so the label has to refresh here or it shows the ordinal from
  // before the output while the overlay paints a different match. Label only:
  // #439's announce cadence stays user-driven, and speaking on every 200ms
  // re-search is exactly the spam that gate exists to prevent.
  onResults: () => updateCountLabel(),
});
searchRulerLines = () => search.rulerLines(); // #440: the ruler can read the set from here on

const box = document.createElement("div");
box.style.cssText =
  "position:fixed;top:8px;right:24px;display:none;gap:8px;align-items:center;background:#313244;color:#cdd6f4;font:14px monospace;padding:6px 10px;border-radius:6px;z-index:10";
const input = document.createElement("input");
input.placeholder = "search";
// An explicit name, matching every other AT-exposed control in the family (`terminal.ts`'s hidden
// textarea, `accessible-view.ts`'s document). Without it the name resolves from `placeholder` —
// accname's LOWEST-priority source — which worked, and became load-bearing the moment #448 gave
// this input a state and a description for AT to read alongside its name.
input.setAttribute("aria-label", "search");
input.style.cssText =
  "background:#1e1e2e;color:#cdd6f4;border:1px solid #45475a;padding:2px 6px;font:14px monospace;outline:none";

// Mode toggles (#316) — regex / whole-word / case-sensitive, mirroring xterm.
function modeToggle(id: string, label: string): HTMLInputElement {
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.id = `search-${id}`;
  cb.style.cssText = "margin:0;cursor:pointer";
  const l = document.createElement("label");
  l.htmlFor = cb.id;
  l.textContent = label;
  l.style.cssText = "cursor:pointer;user-select:none;font-size:12px";
  const wrap = document.createElement("span");
  wrap.style.cssText = "display:inline-flex;gap:3px;align-items:center";
  wrap.append(cb, l);
  box.append(wrap);
  return cb;
}
const countLabel = document.createElement("span");
countLabel.id = "search-count"; // e2e reads it to prove the wasm validator ran (#346)
countLabel.textContent = "0/0";

// #448: the invalid-regex state on the channel AT reads. #439 settled the ANNOUNCE half as
// visual-only — VS Code's SimpleFindWidget has no wording to mirror — but that reasoning covers
// only the announce; without these the state was a border colour and nothing else, so a screen
// reader could not tell a rejected pattern from a genuine no-match.
//
// `aria-describedby` is written ONCE and never toggled. `countLabel` is this box's status text in
// both states ("3/12" / "invalid"), so the association is structure and only the text varies —
// which also means `updateCountLabel` has exactly one piece of AT state to reset, not two. This
// territory's own convention (`docs/map/territory/accessibility.md`) is that every resettable a11y
// field must be reset in one place with nothing enforcing it, and it has been missed once already.
//
// Deliberately NOT gated on `srState.isActive()` (#161), unlike every announce here. That gate
// exists to stop a streaming terminal spamming a live region; an attribute makes no sound. Gating
// it would make the DOM state a lie to any AT that attached after the heuristic said "no SR", and
// it must likewise stay out of `reactivate()`'s reset — it is not announce state.
input.setAttribute("aria-describedby", countLabel.id);
// `aria-invalid` is NOT written here, and the reason is measured rather than stylistic. A
// construction-time "false" looks like it makes the DOM honest before the first query, but
// `updateCountLabel` writes the same value on every result and this demo's 300ms append tick calls
// it within a frame of boot — so the line is unreachable in practice, and no assertion in the suite
// can distinguish its presence from its absence (verified: deleting it leaves the #448 e2e green).
// ARIA reads an absent `aria-invalid` as "false" anyway, so the only thing it could have bought was
// assertability, and it does not buy that.

// #439: SR announce for the search count — a DEDICATED polite region (the #160
// precedent: sharing #119's output or #160's command region would let a flush
// clobber it), visually hidden like cmdLive. Post-#429 the current match is no
// longer a selection, so this is the only AT-perceivable side effect of search
// navigation.
const searchLive = document.createElement("div");
searchLive.setAttribute("aria-live", "polite");
searchLive.setAttribute("aria-atomic", "true");
searchLive.setAttribute("data-testid", "search-live"); // e2e hook (#439)
Object.assign(searchLive.style, {
  position: "absolute",
  width: "1px",
  height: "1px",
  overflow: "hidden",
  clipPath: "inset(50%)",
  whiteSpace: "nowrap",
});
document.body.append(searchLive);

// #439: VS Code's SimpleFindWidget wording VERBATIM ("{x} of {y} found for
// '{q}'" / "No results found for '{q}'", spoken on its polite `status()`
// channel). Spoken on user-driven count updates only (typing, Enter/Shift-
// Enter): a debounced background re-search updates neither the label nor the
// announce, so a streaming terminal cannot spam the SR. Gated by the SR-active
// state (#161). The invalid-regex state is not ANNOUNCED (updateCount returns
// before this — no reference wording exists to mirror), but since #448 it is no
// longer visual-only either: the input carries `aria-invalid` and points at this
// label through `aria-describedby`, which is the reference-independent half.
function announceSearchCount(r: SearchResult): void {
  // Closing the box (Escape) resets the count with the query text still in the
  // input — without the visibility guard that would falsely announce "No
  // results" for a query that merely closed (VS Code announces nothing on hide).
  if (!srState.isActive() || box.style.display === "none" || input.value === "") return;
  searchLive.textContent =
    r.total === 0
      ? `No results found for '${input.value}'`
      : `${r.current} of ${r.total} found for '${input.value}'`;
}
const regexToggle = modeToggle("regex", ".*");
const wordToggle = modeToggle("word", "W");
const caseToggle = modeToggle("case", "Aa");
box.insertBefore(input, box.firstChild);
box.append(countLabel);
document.body.append(box);

function currentOptions(): SearchOptions {
  return {
    regex: regexToggle.checked,
    wholeWord: wordToggle.checked,
    // Checked = force case-sensitive; unchecked = smart-case (omit the override).
    caseSensitive: caseToggle.checked || undefined,
  };
}

/** The VISIBLE half — safe to run on any result change, including background
 * ones (#437). The announce half is deliberately not here. */
function updateCountLabel(): void {
  if (search.isInvalidRegex()) {
    countLabel.textContent = "invalid";
    input.style.borderColor = "#f38ba8"; // red — regex the engine can't run
    input.setAttribute("aria-invalid", "true"); // #448 — the same flag, for AT
    return;
  }
  input.style.borderColor = "#45475a";
  input.setAttribute("aria-invalid", "false"); // #448 — beside the visual reset, so neither latches
  const r = search.result();
  countLabel.textContent = `${r.current}/${r.total}`;
}
function updateCount(): void {
  updateCountLabel();
  if (search.isInvalidRegex()) return;
  announceSearchCount(search.result()); // #439: user-driven cadence only
}
function runSearch(): void {
  void search.search(input.value, currentOptions()).then(updateCount);
}
input.addEventListener("input", runSearch);
for (const t of [regexToggle, wordToggle, caseToggle]) t.addEventListener("change", runSearch);
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void (e.shiftKey ? search.prev() : search.next()).then(updateCount);
  } else if (e.key === "Escape") {
    e.preventDefault();
    box.style.display = "none";
    search.clear();
    updateCount();
  }
});
window.addEventListener("keydown", (e) => {
  if (isSearchChord(e)) {
    e.preventDefault();
    box.style.display = "flex";
    input.focus();
    input.select();
  }
});

// --- #429 e2e probe: the active-match paint has no DOM proxy --------------
// Like the #420 theme sample, the proof reads the DRAWING BUFFER directly
// (readPixels on the device buffer is reliable where a composited screenshot
// is not, #352). Samples 2px inside a cell's top-left corner: under a SOLID
// highlight (#426) that corner is pure highlight bg — glyph ink sits mid-cell
// (probe with a query whose first glyph has no ascender, e.g. "select").
/** #457: real pixels for a right-anchored decoration that overflows the LEFT edge.
 * Before the viewport clip, the negative `left` wrapped in the u32 wire and the
 * decoration painted nothing — so both `overflow*` samples equalled the baseline. */
/** #461: rows 0..3 with a 5-row decoration anchored 2 rows ABOVE the viewport top. Rows 0-2
 * are the visible tail of its span and must be decorated; row 3 is past it and must not be. */
interface AboveTopProbe {
  /** Row 0 with no decoration — the undecorated colour. */
  baseline: string;
  /** Viewport rows 0, 1, 2, 3 with the above-top decoration registered. */
  rows: string[];
}

interface DecorationProbe {
  /** Row centre-left / centre-right with NO decoration — the undecorated colour. */
  baselineLeft: string;
  baselineRight: string;
  /** The same two cells with the overflowing right-anchored decoration registered. */
  overflowLeft: string;
  overflowRight: string;
}

interface SearchProbe {
  /** rgb of the active match's first cell; null when nothing is active/visible. */
  active: string | null;
  /** rgb of the first NON-active match cell on screen; null when none. */
  other: string | null;
  /** The active span `(row, left, right)` — navigation moves it. */
  activeSpan: number[];
  /** ALL on-screen match triples from the same snapshot — locating the active
   * span inside this list proves navigation drift-free (rows shift as the demo
   * appends, but both come from one probe). */
  matchSpans: number[];
  /** The live selection spans — coexistence with the search overlays (#429). */
  selectionSpans: number[];
}
/** #480: a decoration anchors to a BUFFER line, so scrolling moves its viewport row (and the
 * highlight with it) but NOT its overview-ruler mark, which stays at the buffer position. Reads
 * the frame the demo emits at two scroll offsets — the absolute line must be identical, the derived
 * viewport row must track the scroll. */
interface RulerAnchorProbe {
  /** The decoration's absolute buffer line (index → ruler mark) before / after scrolling. */
  line0: number;
  lineScrolled: number;
  /** Its derived viewport row (markerPositions) at those offsets — this DOES change. */
  row0: number;
  rowScrolled: number;
  /** Rows scrolled between the two reads. */
  scrolledBy: number;
}

/** #458: two decorations on DIFFERENT markers covering the SAME cell — the last registered must
 * win at the pixel. Each field is the rgb of that cell under one registration scenario, all read
 * from the real drawing buffer, so the whole chain (projection order → wire → renderer per-property
 * last-wins) is proven rather than just the emitted rects. */
interface PrecedenceProbe {
  /** The cell with no decoration at all. */
  baseline: string;
  /** Only the marker core emits FIRST is decorated. */
  firstMarkerOnly: string;
  /** Only the marker core emits SECOND is decorated. */
  secondMarkerOnly: string;
  /** Both, with the SECOND-emitted marker's decoration registered first — so registration order
   * and core's marker order disagree, and the first-emitted marker's colour must win. */
  bothFirstMarkerRegisteredLast: string;
  /** The same pair registered the other way round — the other colour must win. */
  bothSecondMarkerRegisteredLast: string;
}

/** #498: the ordered backgrounds of the overview-ruler mark elements the scrollbar actually built,
 * in DOM order — which is paint order for same-z-index positioned siblings. A full-width mark must
 * come after (i.e. above) a gutter one even when registered first.
 *
 * #500 §2/§3 widened it, because the geometry the marks are drawn with is now load-bearing rather
 * than uniform: a `full` mark is thinner than a gutter one, and a mark is CENTRED on its line
 * instead of hanging below it. Neither claim can be checked against a mark rect alone — "centred"
 * is a statement about the mark's position *within the track*, so the track's own box has to come
 * back with them. */
/** #440 — the two-source join, read off the real DOM. `backgrounds` is paint order (the array
 * `setMarks` was handed, one div per mark, no `z-index`), so the whole of `composeRulerMarks`'
 * claim is an ordering assertion over it: every gutter mark — decoration ones first, then the
 * search ones — and every `full` mark last, whatever registration order said. */
interface SearchRulerProbe {
  backgrounds: string[];
  searchMarkCount: number;
  decorationCenter: string;
  decorationFull: string;
  /** #440 element reuse: the horizontal properties of a `full` mark's element after the SAME
   * element has been reused for a `left` gutter mark. The three position classes set different
   * keys, so a stale `right` is what a reused element carries if nothing resets it — and it would
   * make the mark span the track instead of a third of it. */
  reusedAsLeft: { left: string; right: string; width: string };
  /** Marks still attached after `setMarks([])` — a pool that is not trimmed keeps painting the
   * previous frame's tail. */
  afterEmpty: number;
}

interface RulerLayerProbe {
  marks: { background: string; left: number; right: number; top: number; bottom: number }[];
  /** The track the marks are laid out in. `overflow` is read from the computed style rather than
   * inferred: it is the only containment a DOM ruler has, and unlike a canvas's backing store it
   * does not show up in any rect — `getBoundingClientRect` reports an element's border box whether
   * or not an ancestor clips it. So this is deliberately a CSS-level assertion, and it is labelled
   * as one rather than being dressed up as a pixel measurement. */
  track: { top: number; height: number; overflow: string };
  /** The `topRatio` both marks were projected at — `line / (scrollbackLen + rows)`, recomputed here
   * from the demo's own geometry rather than read back from the mark, so the e2e is comparing the
   * DOM against the projection's *input* and not against itself. */
  ratio: number;
}

/**
 * #579 — the context-loss surface driven against a real lost WebGL context.
 *
 * Everything here needs a context the browser actually destroys, so none of it is reachable from
 * vitest: `WEBGL_lose_context` is a real extension, the deadline is a real `setTimeout` armed inside
 * wasm, and the callback arrives from a Rust-scheduled closure.
 */
interface ContextLossProbe {
  /** The window ADR-0027 turns on, asserted to EXIST before anything is asserted inside it: the
   * browser kills a context synchronously and only *queues* `webglcontextlost`, so immediately
   * after `loseContext()` the driver says lost while the widget's report does not. If a browser
   * ever dispatches synchronously, this reports that instead of passing vacuously (#639's habit). */
  raceWindow: { glSaysLost: boolean; widgetSaysLost: boolean };
  /** Once the event has dispatched, the widget's report agrees. */
  reportedAfterEvent: boolean;
  /** …and nothing is overdue yet — the deadline has not passed. */
  overdueBeforeDeadline: boolean;
  /** A loss that comes back BEFORE the deadline: the consumer must hear nothing at all… */
  restoreCallbacks: number;
  /** …the report must clear… */
  lostAfterRestore: boolean;
  /** …and the surface must repaint. Counted as presenting rAF turns, per #606's probe. */
  presentsAfterRestore: number;
  /** A loss that stays lost PAST the deadline: exactly one notification… */
  overdueCallbacks: number;
  /** …still exactly one a further deadline later (at most once per loss)… */
  overdueCallbacksLater: number;
  /** …and the pull counterpart agrees with the push. */
  overdueFlag: boolean;
  /** After `Terminal.dispose()`, a fresh loss that outlives its deadline delivers NOTHING. The
   * renderer's own canvas listeners survive disposal (they belong to `free()`), so this is the
   * widget's gate being observed, not their absence. */
  callbacksAfterDispose: number;
  /** …while the queries keep answering truthfully, which is the half `dispose` must not break. */
  reportsLostAfterDispose: boolean;
}

declare global {
  interface Window {
    __searchProbe?: () => SearchProbe;
    __thumbPressProbe?: () => ThumbPressProbe;
    __scrollbarLaneProbe?: () => Promise<{ box: number; laned: ScrollbarLaneArm; overlay: ScrollbarLaneArm }>;
    __tickCount?: () => number;
    __selectionProbe?: () => { changes: number; primary: string };
    __linkProbe?: () => {
      opens: string[];
      hover: number[] | null;
      /** What the hover hooks told the page, in order: a URI, `Shift+click: <uri> @<spans>` from
       * `onHoverNeedsShift`, or `null` for an end. */
      told: Array<string | null>;
      cursor: string;
      geom: CellGeometry | null;
      rows: string[];
    };
    /** Stop (`false`) or restart (`true`) the 300 ms output timer — #934's links stand still under it. */
    __output?: (on: boolean) => void;
    /** Dispose the page's widget, for what it owes the page at its end. */
    __endWidget?: () => void;
    /** Set by the e2e so an activated link is recorded without opening a tab. */
    __keepLinksHome?: boolean;
    __contextLossProbe?: () => Promise<ContextLossProbe>;
    __rulerLayerProbe?: () => Promise<RulerLayerProbe>;
    __searchRulerProbe?: () => Promise<SearchRulerProbe>;
    __decorationProbe?: () => DecorationProbe;
    __precedenceProbe?: () => PrecedenceProbe;
    __cursorBlinkProbe?: () => Promise<CursorBlinkProbe>;
    __disposeProbe?: () => Promise<DisposeProbe>;
    __textBlinkProbe?: () => Promise<TextBlinkProbe>;
    __blinkIdleProbe?: () => Promise<BlinkIdleProbe>;
    __composeCaretProbe?: () => Promise<ComposeCaretProbe>;
    __aboveTopProbe?: () => Promise<AboveTopProbe>;
    __rulerAnchorProbe?: () => Promise<RulerAnchorProbe>;
    __bgAlphaProbe?: () => Promise<BgAlphaProbe>;
    __cursorPolicyProbe?: () => CursorPolicyProbe;
    __spacingProbe?: () => SpacingProbe;
    __fontWeightProbe?: () => FontWeightProbe;
    __subpixelProbe?: () => SubpixelProbe;
    __preeditProbe?: () => PreeditProbe;
    __preeditOriginProbe?: () => Promise<PreeditOriginProbe>;
    __scrolledPreeditProbe?: () => Promise<ScrolledPreeditProbe>;
    __preeditViewportProbe?: () => Promise<PreeditViewportProbe>;
    __imeAnchorProbe?: () => ImeAnchorProbe;
    __imeDriftProbe?: () => ImeDriftProbe;
    __imePointerProbe?: () => ImePointerProbe;
    __fitProbe?: () => FitProbe;
    __oversizeProbe?: (cssWidth: number) => OversizeProbe;
    __dprProbe?: () => DprSnapshot;
    __zeroBoxFitProbe?: () => {
      before: { cols: number; rows: number };
      afterZeroBox: { cols: number; rows: number };
      afterTinyBox: { cols: number; rows: number };
    };
    __soleTenantHideProbe?: () => {
      before: SoleTenantHideStep;
      hidden: SoleTenantHideStep;
      shown: SoleTenantHideStep;
    };
    __scrollbarZeroBoxProbe?: () => {
      trackWasVisible: boolean;
      before: ScrollbarDragStep;
      dragged: ScrollbarDragStep;
      hidden: ScrollbarDragStep;
      shown: ScrollbarDragStep;
      selfHidden: ScrollbarDragStep;
    };
    __thumbThemeProbe?: {
      mount: () => Record<ThumbPane, { x: number; y: number }>;
      read: () => Record<ThumbPane, ThumbReading>;
      unmount: () => void;
    };
    __geometryOriginProbe?: () => {
      silent: OriginDragArm;
      declares: OriginDragArm;
    };
    __seedRows?: (n: number) => { rows: number; scrollbackLen: number };
    /** #959: the widget's live wheel-sensitivity setter, as a settings page would call it. */
    __setScrollOptions?: (opts: { scrollSensitivity?: number; fastScrollSensitivity?: number }) => void;
    __setScrollOnUserInput?: (enabled: boolean) => void;
    __setDpr?: (dpr: number) => void;
    __setLineHeight?: (lh: number) => void;
    /** #901: a consumer key policy the e2e installs; the demo's `beforeKey` asks it last. */
    __keyClaim?: (e: KeyboardEvent) => boolean;
    /**
     * #913: delay (ms) before the demo APPLIES a scroll it was asked for, leaving the request
     * itself immediate. The demo otherwise echoes synchronously, which a frame-mode consumer
     * never does — and that difference is not cosmetic: it is the whole window in which the
     * widget's own tracked offset is the only thing that knows a scroll was already requested.
     * Unset = apply immediately, which is every other test.
     */
    __deferScrollEcho?: number;
  }
}

/**
 * #578 — one consistent snapshot of every quantity a cell-size change moves.
 *
 * The point of grouping them is that the interesting claim is not any single number but that they
 * still **agree**: the renderer's own grid, the grid the demo drives its engine at, and the device
 * drawing buffer are three values that a spacing change can desynchronise, and the failure is silent
 * (spans land outside the grid and the surface simply stops updating — the shape #547 describes).
 */
interface SpacingSnapshot {
  /** The cell in DEVICE px, as the renderer reports it. */
  cellW: number;
  cellH: number;
  /** The grid the RENDERER holds — what `resize` actually adopted, not what it was asked for. */
  cols: number;
  rows: number;
  /** The grid the DEMO is driving its engine at. Must equal the pair above after any `fit()`. */
  demoCols: number;
  demoRows: number;
  /** The device drawing buffer. Must equal grid x cell exactly (#331). */
  bufW: number;
  bufH: number;
}

/**
 * #580 — the two cursor policy knobs, each sampled across a change and back.
 *
 * They are one probe because they share a subject (the caret at `CURSOR_ROW`/`CURSOR_COL`) and
 * because sampling either one requires taking the page's cursor away from every other probe's
 * assumptions and putting it back. They are measured by two different means, though, and the split
 * is not cosmetic: a thickness is a *length*, so it is counted, while the contrast guard's whole
 * output is *which colour* the caret ends up, so it is read.
 */
interface CursorPolicyProbe {
  /**
   * Whether the GL context was lost while this probe ran — **read it before any other field**.
   *
   * A lost context does not throw. `readPixels` fills zeroes, `drawingBufferWidth/Height` go to `0`
   * and every sample below becomes `rgb(0,0,0)` or a stroke of width `0`, which is indistinguishable
   * from "the knob never reached the renderer". Measured here: headless Chromium on SwiftShader drops
   * the context sporadically — 2 of 6 runs in one session, 0 of 12 in the next, with the canvas still
   * a healthy `1278x703`. Reporting it is what lets the test say which of the two happened.
   */
  contextLost: boolean;
  /** The cell width in DEVICE px, as the renderer reports it. The expected stroke is derived from
   * this rather than written down: the cell is the ink box of the font's `█` (ADR-0022), so it
   * differs between this machine and CI, and a literal pixel count is not portable (#578). */
  cellW: number;
  /** Bar-stroke widths in device px, counted across the cursor cell. */
  thickness: {
    /** The boot state — the `cursorThickness` option if the page was booted with one, otherwise the
     * renderer's own default. The only sample that can observe the OPTION half at all. */
    boot: number;
    /** After `setCursorThickness(0.5)` — the runtime half. */
    thick: number;
    /** After `setCursorThickness(0.15)`, the renderer's default: must return to `boot` on a page
     * booted without the option, which is what makes `thick` a change rather than a drift. */
    back: number;
  };
  /** The cursor cell's inset corner under a red caret while the frame reports NO shape (#927),
   * except the last. A block fills it red; a bar leaves it background. */
  style: {
    /** The boot state — the `cursorStyle` option if the page was booted with one, else a block. */
    boot: string;
    /** After `setCursorStyle("block")`. */
    unsetBlock: string;
    /** After `setCursorStyle("bar")`, read without re-emitting a frame. */
    unsetBar: string;
    /** No cursor at all: the comparand for `unsetBar`. */
    background: string;
    /** The frame reports an explicit block (DECSCUSR 2) while the style is still `"bar"`. */
    appBlockOverBar: string;
  };
  /** The caret's colour under a theme whose `cursorColor` is deliberately the cell's own background
   * — the exact case the guard exists for, and invisible without it. */
  contrast: {
    /** **Read before this probe calls any setter** — the caret `create` left behind. The only way to
     * observe the `Theme.cursorContrast` field's CREATE half, since every sample below it has been
     * through `setTheme`. Only decides anything on a page booted with a caret colour that needs
     * rescuing; see the demo's `?cursorColor=`. */
    boot: string;
    /** No cursor at all: what the cell reads as, and the comparand for `guardOff`. */
    background: string;
    /** `cursorContrast: 1` — the floor, i.e. the guard OFF. The caret is painted its stated colour,
     * which is the cell's background, so it must be indistinguishable from `background`. */
    guardOff: string;
    /** `cursorContrast: 1.5` — the guard ON. The caret inverts to the theme's default fg. */
    guardOn: string;
    /** The same theme with `cursorContrast` **omitted**. A `Theme` is a complete description, so an
     * unset field must RESET to the default rather than keep the `1` set two samples ago — this is
     * `guardOn` again, and it goes red if `setTheme` pushes the field only when present. */
    guardReset: string;
  };
}

/** #928 — total red-channel ink of the regular run and of the bold run, and the device cell. */
interface WeightSample {
  regular: number;
  bold: number;
  cellW: number;
  cellH: number;
}

/** #961 — colour fringes in the weight probe's text, across the subpixel setting and back. */
interface SubpixelSample {
  /** Pixels whose per-channel coverage, between bg and fg, spreads by more than 0.1 — the colour
   * fringe of per-channel coverage, measured so that a coloured fg is not one. */
  fringe: number;
  cellW: number;
  cellH: number;
}
interface SubpixelProbe {
  /** Whether this browser draws LCD text for the demo's font at all: the same glyph drawn into an
   * opaque 2D canvas in the demo's colours shows fringes. Without it, no sample below can. */
  lcdAvailable: boolean;
  /** Before this probe touches the setting: what `create` applied. */
  boot: SubpixelSample;
  /** After `setSubpixelAntialiasing(true)`, read with no frame emitted — only the setter presents. */
  on: SubpixelSample;
  /** After `setSubpixelAntialiasing(false)`. */
  off: SubpixelSample;
  /** After the setter is handed the boot value back. */
  restored: SubpixelSample;
}

/** #928 — the two weights, sampled across a change and back. */
interface FontWeightProbe {
  /** Before this probe touches a weight: what `create` applied. */
  boot: WeightSample;
  /** After `setFontWeightBold(100)`, read with no frame emitted — only the setter could present it. */
  lightBold: WeightSample;
  /** After `setFontWeight(900)` on top of that, again with no frame emitted. */
  heavyRegular: WeightSample;
  /** After both setters are handed the boot values back. */
  restored: WeightSample;
}

/** #578 — the spacing knobs, sampled across a change and back. */
interface SpacingProbe {
  /** **Read before this probe touches anything** — the state `create` + the page's first `fit()` left
   * behind. The only way to observe the OPTION half of the knob, since everything after this point
   * has been through a setter. */
  boot: SpacingSnapshot;
  /** The renderer's defaults (`0` / `1`), reached by an explicit setter call rather than assumed. */
  base: SpacingSnapshot;
  /** After `setLetterSpacing(4)` + `fit()` — the cell widens, so fewer columns fit. */
  spaced: SpacingSnapshot;
  /** After `setLineHeight(1.6)` + `fit()` — the cell heightens, so fewer rows fit. */
  tall: SpacingSnapshot;
  /** After an absurd `setLineHeight(40)`: the renderer may adopt a SMALLER cell than asked because
   * the atlas cannot hold it (#359), or roll the change back entirely. Reported rather than
   * asserted-at, since which one happens is the renderer's to decide — what matters is that the
   * snapshot still agrees with itself. */
  huge: SpacingSnapshot;
  /** The requested multiplier for `huge`, so the e2e can state the adopted-vs-requested relation
   * without hardcoding the demo's number. */
  hugeRequested: number;
  /**
   * `window.devicePixelRatio` at the moment of sampling.
   *
   * Reported so a density test can assert the **condition** it set up rather than a font-derived
   * consequence of it. The first version of that test proved dpr 2 had taken effect by checking
   * `base.cellW === 18` (twice the 9 measured locally) — and CI's Linux fonts give a different glyph
   * advance, so the cell is 20 there and the check failed on a machine difference while the behaviour
   * it guards was correct. The cell comes from the font's `█` ink box (ADR-0022); **no absolute cell
   * dimension is portable**, only differences between two cells measured on the same machine.
   */
  dpr: number;
  /** Back at the defaults — must return to `base` exactly. */
  restored: SpacingSnapshot;
}
/**
 * #577 — the background opacity, read off the **alpha channel** of the drawing buffer.
 *
 * Every other probe on this page compares RGB, because every other feature changes a colour. This
 * one does not: the shader writes straight (non-premultiplied) colour, blending is never enabled,
 * and what `setBgAlpha` moves is the fourth channel — so alpha is not a proxy for the effect here,
 * it *is* the effect. Reading RGB would show no change and read as a failure.
 *
 * Deliberately not a screenshot: what a *composited* canvas looks like depends on what is behind it,
 * and the page behind this one is opaque. `readPixels` sees the buffer before the compositor gets
 * it, which is the only place the claim is observable at all (and the reason #352's white-canvas
 * trap does not apply).
 */
interface BgAlphaProbe {
  /** `[r,g,b,a]` of a blank default-background cell, with the option unset — the "as today" case. */
  defaultBg: number[];
  /** `[r,g,b,a]` inside a full-block glyph, with the option unset. */
  defaultInk: number[];
  /** The same background cell at `bgAlpha = 0.5`. */
  translucentBg: number[];
  /** The same glyph at `bgAlpha = 0.5` — ink must stay opaque, or text over a desktop is unreadable. */
  translucentInk: number[];
  /** The background cell after `setBgAlpha`, read with **no frame emitted and the demo's append
   * timer stopped** — so the only thing that could have presented it is the setter itself. */
  liveNoFrame: number[];
  /** Back at `bgAlpha = 1`: the round trip must return to `defaultBg` exactly. */
  restoredBg: number[];
}
/** #575 — the cursor cell's pixel under each blink authority. */
interface CursorBlinkProbe {
  /** Cursor hidden (DECTCEM off) — what the cell looks like with no cursor at all. */
  background: string;
  /** Application says STEADY, sampled twice across more than one blink interval. */
  steadyA: string;
  steadyB: string;
  /** Application says BLINK: just after a phase restart, then polled until the caret goes. */
  blinkOn: string;
  blinkOff: string;
  /** Application says BLINK but the consumer forces steady — the override, one interval later. */
  forcedSteady: string;
}

/** #606 — how many rAF turns the renderer presented in, before and after the widget was disposed. */
interface DisposeProbe {
  /** Whether `cellSize()` answered BEFORE dispose — the control for `geometryAfterDispose`. */
  geometryBeforeDispose: boolean;
  /** Whether it still answered AFTER, i.e. whether the grid survived (#773 follow-up). */
  geometryAfterDispose: boolean;
  /** Whether a second `dispose()` threw. The `Renderer` port requires it not to. */
  secondDisposeThrew: boolean;
  /** Presents while the widget is live and the caret is blinking — must be > 0, or the check below
   * is vacuous. */
  beforeDispose: number;
  /** Presents after `Terminal.dispose()`. The claim is zero. */
  afterDispose: number;
}

/** #576 — a blinking (`ESC[5m`) cell's pixel under each half of the decision. */
interface TextBlinkProbe {
  /** No SGR 5 cell at all — the background a concealed cell must match. */
  background: string;
  /** SGR 5 set, consumer opted OUT (the default): sampled over more than a full interval. */
  defaultA: string;
  defaultB: string;
  /** Consumer opted in: four samples a half-interval apart, so both phases are covered. */
  phases: string[];
  /** The blink loop's own presents over three intervals, with no frame re-emitted. Turns where the
   * loop did not present are dropped rather than reported as a colour. */
  loopSamples: string[];
  /** The last sample before the interval was cleared (should be the off phase). */
  beforeDisable: string;
  /** Immediately after clearing the interval, with no frame re-emitted. */
  afterDisable: string;
}

/** #593 — the cursor cell's pixel before and after the idle timeout fires. */
interface BlinkIdleProbe {
  /** Cursor hidden — the reference the samples below are read against. */
  background: string;
  /** Blinking: the caret drawn, then polled until it goes — all inside the idle window. */
  beforeOn: string;
  beforeOff: string;
  /** Past the idle timeout with NO input, sampled a full interval apart. */
  idleA: string;
  idleB: string;
  /** After simulated user input restarts the idle clock: polled until the caret goes. */
  afterInputOff: string;
}

/** #592 — the cursor cell while an IME composition is open. */
interface ComposeCaretProbe {
  /** Cursor hidden — the reference the samples are read against. */
  background: string;
  /** Application asked to blink, NOT composing: the caret drawn, then polled until it goes. */
  idleOn: string;
  idleOff: string;
  /** Same application state, but mid-composition — sampled a full interval apart. */
  composingA: string;
  composingB: string;
  /** After the composition ends: polled until the caret goes again. */
  afterEndOff: string;
}

/**
 * How long a blink probe keeps looking for the phase it is asserting (#706) — comfortably more
 * than one {@link BLINK_INTERVAL}, so a stalled runner shifts *when* the phase is observed rather
 * than *whether* it is.
 */
const BLINK_POLL_WINDOW = 2000;

/**
 * Sample until the caret is observed in the phase the assertion is about, or until `deadlineAt`
 * (on `performance.now()`'s clock). Returns the LAST sample either way, so the e2e assertion stays
 * a plain colour comparison and a poll that never saw the phase still reads as the wrong colour
 * rather than as a pass.
 *
 * **Why the blink probes do not sample at a fixed offset (#706).** The blink phase's origin is
 * neither the event the probe dispatches nor the `restartCursorBlink()` it calls: it is the frame
 * carrying the cursor's *move*, which reaches `updateCursor`'s move branch → the phase-only
 * `CursorBlink.restart()` at the widget's own cadence. A fixed `wait(750)` therefore asserts that
 * `750 - origin` still lands in the OFF half of a 600ms interval — a phase boundary, not a
 * behaviour — and the margin is only what is left of 150ms once the origin has drifted. Measured
 * on this probe: 100ms of margin before #249 put a render on the composition path, 45ms after
 * (#707), so a runner stalled for 60ms flips it — 0/8 passes against 8/8 unstalled. Polling for
 * the state the test is actually about survived every stall measured, out to 1000ms.
 *
 * The deadline is wall-clock rather than an iteration count — which is how `__textBlinkProbe`'s
 * step (5) writes the same idea — because each iteration costs a `render()` plus a `readPixels`,
 * so a count would shrink the real budget exactly when load makes each iteration longest.
 */
async function pollForCaret(
  sample: () => string,
  want: string,
  deadlineAt: number,
): Promise<string> {
  let seen = sample();
  while (seen !== want && performance.now() < deadlineAt) {
    await new Promise((r) => setTimeout(r, 40));
    seen = sample();
  }
  return seen;
}

window.__composeCaretProbe = async (): Promise<ComposeCaretProbe> => {
  // The demo's output timer stops first: each of its frames is a present the caret sample's
  // readPixels waits out, spacing the samples past the blink's OFF half on a slow runner
  // (`docs/map/territory/browser-proof-harness.md`).
  window.clearInterval(appendTimer);
  // #592: the caret must stop blinking while an IME composition is open. The composition events are
  // dispatched from the e2e side onto the real hidden textarea, so the real CompositionController
  // and the real Terminal wiring run — this probe only samples.
  const gl = canvas.getContext('webgl2')!;
  const { width: cw, height: ch } = renderer.cellSize();
  // Sample where the caret IS, not where it started. Since #249 a composition draws a preedit over
  // the cursor cell and the caret rides to the run's end, so a probe pinned to `CURSOR_COL` would
  // sample the preedit's glyph and keep passing — solid and unchanging for a reason that has
  // nothing to do with the blink this probe exists to measure. The widget writes the caret column
  // to the textarea's own anchor (ADR-0028 D4/D5), so reading it back is the one source that
  // tracks the rule instead of restating it.
  const caretCol = (): number => {
    const left = parseFloat(document.querySelector('textarea')!.style.left || '0');
    const cssCellW = cw / window.devicePixelRatio;
    return cssCellW > 0 ? Math.round(left / cssCellW) : CURSOR_COL;
  };
  const sample = (): string => {
    render();
    const x = Math.round(caretCol() * cw) + 2;
    const y = gl.drawingBufferHeight - 1 - (Math.round(CURSOR_ROW * ch) + 2);
    const px = new Uint8Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return 'rgb(' + px[0] + ',' + px[1] + ',' + px[2] + ')';
  };
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const ta = document.querySelector('textarea')!;

  const savedBlink = cursorBlink;
  const savedShown = cursorShown;

  cursorShown = false;
  const background = sample();
  cursorShown = true;

  cursorBlink = true; // the application asks to blink
  renderer.restartCursorBlink();
  const idleOn = sample();
  // Blinking, as a control — polled rather than sampled at a fixed offset (see {@link pollForCaret}).
  const idleOff = await pollForCaret(sample, background, performance.now() + BLINK_POLL_WINDOW);

  ta.dispatchEvent(new CompositionEvent('compositionstart'));
  ta.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'ㅎ' }));
  const composingA = sample();
  await wait(750);
  const composingB = sample(); // a full interval later and still solid

  ta.value = '한';
  ta.selectionStart = 1;
  ta.selectionEnd = 1;
  ta.dispatchEvent(new CompositionEvent('compositionend', { data: '한' }));
  // Blinking again. The tightest of these samples before #706: the phase origin here is downstream
  // of the controller's deferred commit read as well, so it drifts furthest from the dispatch.
  const afterEndOff = await pollForCaret(sample, background, performance.now() + BLINK_POLL_WINDOW);

  cursorBlink = savedBlink;
  cursorShown = savedShown;
  renderer.restartCursorBlink();
  render();
  return { background, idleOn, idleOff, composingA, composingB, afterEndOff };
};

window.__blinkIdleProbe = async (): Promise<BlinkIdleProbe> => {
  // The demo's output timer stops first: each of its frames is a present the caret sample's
  // readPixels waits out, spacing the samples past the blink's OFF half on a slow runner
  // (`docs/map/territory/browser-proof-harness.md`).
  window.clearInterval(appendTimer);
  // #593: with no user input the cursor stops blinking and parks solid. The default is five minutes,
  // which an e2e cannot wait out — so this drives the real consumer knob (`setCursorBlinkTimeout`)
  // down to a testable window. That is the same policy path a consumer uses, not a test backdoor.
  const gl = canvas.getContext("webgl2")!;
  const { width: cw, height: ch } = renderer.cellSize();
  const sample = (): string => {
    render(); // re-emit → the adapter redraws the cursor at its CURRENT phase, same turn as the read
    const x = Math.round(CURSOR_COL * cw) + 2;
    const y = gl.drawingBufferHeight - 1 - (Math.round(CURSOR_ROW * ch) + 2);
    const px = new Uint8Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return `rgb(${px[0]},${px[1]},${px[2]})`;
  };
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  const savedBlink = cursorBlink;
  const savedShown = cursorShown;

  cursorShown = false;
  const background = sample();
  cursorShown = true;

  cursorBlink = true; // the application asks to blink
  renderer.setCursorBlinkTimeout(2000); // …and the consumer shortens the idle window to 2s

  const inputAt = performance.now();
  renderer.restartCursorBlink(); // "the user typed" — phase and idle clock both start here
  const beforeOn = sample();
  // Still well inside the 2s window → blinking. Polled (#706), but on a deadline the *idle window*
  // sets rather than the usual budget: keep looking past 2s and the caret parks solid for the
  // reason the next section is about, and this control would go red for the wrong one.
  const beforeOff = await pollForCaret(sample, background, inputAt + 1400);

  // 2.35s since the last input → idled out. Measured from the input, not from the sample above:
  // the poll returns as soon as it sees the phase, so the elapsed time is no longer a constant.
  await wait(Math.max(0, inputAt + 2350 - performance.now()));
  const idleA = sample();
  await wait(650);
  const idleB = sample(); // a full interval later and still solid: the blink really stopped

  const secondInputAt = performance.now();
  renderer.restartCursorBlink(); // input resets the idle clock
  // Blinking again — same bounded deadline as `beforeOff`, and for the same reason.
  const afterInputOff = await pollForCaret(sample, background, secondInputAt + 1400);

  renderer.setCursorBlinkTimeout(BLINK_IDLE_TIMEOUT);
  cursorBlink = savedBlink;
  cursorShown = savedShown;
  renderer.restartCursorBlink();
  render();
  return { background, beforeOn, beforeOff, idleA, idleB, afterInputOff };
};

window.__cursorBlinkProbe = async (): Promise<CursorBlinkProbe> => {
  // The demo's output timer stops first: each of its frames is a present the caret sample's
  // readPixels waits out, spacing the samples past the blink's OFF half on a slow runner
  // (`docs/map/territory/browser-proof-harness.md`).
  window.clearInterval(appendTimer);
  // #575: the widget must resolve the cursor blink from the application's mode and the consumer's
  // override, instead of blinking unconditionally. The unit tests pin the resolution; this drives
  // the REAL wasm renderer through the real adapter and reads the cursor cell, which is the only
  // thing that proves the frame's `cursorBlink` actually reaches `CursorBlink` — the adapter's
  // private constructor puts that wiring out of vitest's reach.
  const gl = canvas.getContext("webgl2")!;
  const { width: cw, height: ch } = renderer.cellSize(); // device px
  // Read the cursor cell's own corner in the SAME synchronous turn as the draw — there is no
  // preserveDrawingBuffer, so a read on a later turn races the present and comes back black.
  const sample = (): string => {
    render(); // re-emit the frame → the adapter redraws the cursor at its CURRENT phase
    const x = Math.round(CURSOR_COL * cw) + 2;
    const y = gl.drawingBufferHeight - 1 - (Math.round(CURSOR_ROW * ch) + 2);
    const px = new Uint8Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return `rgb(${px[0]},${px[1]},${px[2]})`;
  };
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  // Past one full blink interval (600ms, `BLINK_INTERVAL`) — all this constant is asked to do is
  // exceed it, since every sample taken after it asserts the caret is STILL there. A sample that
  // asserts the caret is GONE cannot be taken at a fixed offset at all; see {@link pollForCaret}.
  const PAST_ONE_INTERVAL = 750;

  const savedBlink = cursorBlink;
  const savedShown = cursorShown;

  // (1) No cursor at all — the reference the other samples are compared against.
  cursorShown = false;
  const background = sample();
  cursorShown = true;

  // (2) The application asks for a STEADY cursor. Pre-#575 the widget ignored this and blinked, so
  //     `steadyB` came back as the background.
  cursorBlink = false;
  renderer.restartCursorBlink(); // phase origin = now, so the sample below is a full interval in
  const steadyA = sample();
  await wait(PAST_ONE_INTERVAL);
  const steadyB = sample();

  // (3) The application asks it to BLINK — the cursor must actually leave the cell.
  cursorBlink = true;
  renderer.restartCursorBlink();
  const blinkOn = sample();
  const blinkOff = await pollForCaret(sample, background, performance.now() + BLINK_POLL_WINDOW);

  // (4) The consumer override beats the application (alacritty's `blinking_override`): the app is
  //     still asking to blink, and the cursor stays put.
  renderer.setCursorBlink(false);
  renderer.restartCursorBlink();
  await wait(PAST_ONE_INTERVAL);
  const forcedSteady = sample();
  renderer.setCursorBlink(undefined); // back to following the application

  cursorBlink = savedBlink;
  cursorShown = savedShown;
  render();
  return { background, steadyA, steadyB, blinkOn, blinkOff, forcedSteady };
};

window.__cursorPolicyProbe = (): CursorPolicyProbe => {
  // #580: `setCursorContrast` / `setCursorThickness` had no consumer call site, so two working
  // renderer mechanisms were unreachable through the widget. Both are decided at DRAW time against
  // the resolved cell, which is why this drives the real wasm renderer instead of asserting on a
  // fake: nothing below `create` can tell you what colour the caret came out.
  const gl = canvas.getContext("webgl2")!;
  const { width: cw, height: ch } = renderer.cellSize(); // device px
  const cellW = Math.round(cw);

  const savedShown = cursorShown;
  const savedShape = cursorShape;
  // Steady, so no sample can land on the blink's off phase and read an empty cell as a thin stroke.
  renderer.setCursorBlink(false);

  // A block fills its cell, so its own corner carries the caret's colour with no glyph in it — the
  // point `__cursorBlinkProbe` samples, for the same reason.
  const corner = (): string => {
    render(); // re-emit → the adapter re-pushes the cursor; read in the SAME synchronous turn
    return readCorner();
  };
  // No re-emit: reads whatever the last present left, so a setter's own redraw is what is measured.
  const readCorner = (): string => {
    const x = Math.round(CURSOR_COL * cw) + 2;
    const y = gl.drawingBufferHeight - 1 - (Math.round(CURSOR_ROW * ch) + 2);
    const px = new Uint8Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return `rgb(${px[0]},${px[1]},${px[2]})`;
  };

  // FIRST, before any setter runs: the caret `create` produced. Everything after this line has been
  // through `setTheme`, so this is the one sample that can speak for the option/theme half.
  cursorShown = true;
  const bootCaret = corner();

  // ---- thickness: counted, because the answer is a length -------------------------------------
  //
  // A BAR (DECSCUSR 2), because a block draws no stroke. Its rect is `thickness` device px wide at
  // the cell's left edge and the full cell tall (alacritty's `beam`), so one scanline across the
  // cell's vertical middle contains the whole answer.
  //
  // Painted RED, which is neither the background (`0x1e1e2e`) nor the glyph ink (`0xcdd6f4`). The
  // obvious alternative — diffing against a cursorless baseline — cannot tell a stroke pixel from a
  // glyph pixel when the caret takes the theme's default fg, which is exactly the colour the ink
  // already is. A distinct hue makes the count unambiguous instead of usually-right.
  cursorShown = true;
  cursorShape = 2;
  renderer.setTheme({ ...themeDark, cursorColor: 0xff0000 });
  const strokeWidth = (): number => {
    render(); // re-emit → the adapter re-pushes the cursor; read in the SAME synchronous turn
    const x0 = Math.round(CURSOR_COL * cw);
    const y = gl.drawingBufferHeight - 1 - (Math.round(CURSOR_ROW * ch) + Math.floor(ch / 2));
    const row = new Uint8Array(cellW * 4);
    gl.readPixels(x0, y, cellW, 1, gl.RGBA, gl.UNSIGNED_BYTE, row);
    let n = 0;
    // Leading run only: the stroke starts at the cell's left edge, so a red pixel further in would
    // be something else and must not be added to the width.
    while (n < cellW) {
      const r = row[n * 4]!;
      const g = row[n * 4 + 1]!;
      const b = row[n * 4 + 2]!;
      if (!(r > g + 64 && r > b + 64)) break;
      n++;
    }
    return n;
  };
  const boot = strokeWidth();
  renderer.setCursorThickness(0.5);
  const thick = strokeWidth();
  renderer.setCursorThickness(0.15); // the renderer's own default, restated by the probe not the widget
  const back = strokeWidth();

  // ---- style: the consumer's default shape (#927) ---------------------------------------------
  //
  // Read, not counted: a stroke count cannot separate the two, because a block draws no stroke and
  // its leading run on a narrow cell is as short as a bar's. The corner can — a block fills it with
  // the (red) caret colour, while a bar's stroke at the left edge leaves it background.
  cursorShape = undefined; // the application has not spoken
  const styleBoot = corner(); // the `cursorStyle` option, or the block default
  renderer.setCursorStyle("block");
  const unsetBlock = corner();
  renderer.setCursorStyle("bar");
  const unsetBar = readCorner(); // the setter's redraw, with no frame behind it
  cursorShown = false;
  const styleBackground = corner();
  cursorShown = true;
  cursorShape = 0; // an explicit DECSCUSR block outranks the consumer's bar
  const appBlockOverBar = corner();
  renderer.setCursorStyle(bootCursorStyle ?? "block");

  // ---- contrast: read, because the answer is a colour -----------------------------------------
  //
  // Back to a BLOCK, so `corner()` reads the caret's fill rather than a stroke's neighbourhood.
  cursorShape = 0;
  cursorShown = false;
  const background = corner();
  cursorShown = true;
  // `cursorColor` set to the cell's OWN background is the degenerate case the guard exists for: the
  // caret is painted, and invisible, unless something rescues it.
  const invisible = { ...themeDark, cursorColor: themeDark.defaultBg };
  renderer.setTheme({ ...invisible, cursorContrast: 1.5 });
  const guardOn = corner();
  renderer.setTheme({ ...invisible, cursorContrast: 1 });
  const guardOff = corner();
  // Field OMITTED — a complete description must reset it to the default.
  //
  // **The order above is load-bearing, and was wrong first.** With `guardOff` sampled LAST of the two
  // stated thresholds, a widget that pushed the field only when present would leave `1` standing here
  // and this sample would come back invisible — which is the failure. Sampling `guardOn` last instead
  // leaves `1.5` standing, which is *also* the default, so the two shapes agree and the assertion
  // passes either way. Measured: with the push made conditional, the original order stayed green.
  renderer.setTheme(invisible);
  const guardReset = corner();

  cursorShown = savedShown;
  cursorShape = savedShape;
  renderer.setCursorBlink(undefined); // back to following the application
  renderer.setTheme(themeIsLight ? themeLight : themeDark);
  render();
  return {
    contextLost: gl.isContextLost(),
    cellW,
    thickness: { boot, thick, back },
    style: { boot: styleBoot, unsetBlock, unsetBar, background: styleBackground, appBlockOverBar },
    contrast: { boot: bootCaret, background, guardOff, guardOn, guardReset },
  };
};

window.__textBlinkProbe = async (): Promise<TextBlinkProbe> => {
  // #576: SGR 5 text must alternate between drawn and background-only, on the CONSUMER's interval
  // and never by default. The unit tests pin the phase arithmetic; this drives the real wasm
  // renderer through the real adapter and reads a blinking cell — the only thing that proves the
  // cell flag, the header bit and the re-pack actually meet.
  const gl = canvas.getContext("webgl2")!;
  const { width: cw, height: ch } = renderer.cellSize(); // device px
  // The blinking cells are `█`, so any pixel inside one is ink on the on phase and background on
  // the off phase. Read in the SAME synchronous turn as the draw (no preserveDrawingBuffer).
  const readCell = (): string => {
    const x = Math.round(BLINK_COL * cw) + 2;
    const y = gl.drawingBufferHeight - 1 - (Math.round(BLINK_ROW * ch) + 2);
    const px = new Uint8Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return `rgb(${px[0]},${px[1]},${px[2]})`;
  };
  const sample = (): string => {
    render(); // re-emit → the adapter packs at its CURRENT text-blink phase
    return readCell();
  };
  /**
   * Samples read in the blink loop's own rAF turns over `ms`, with **no frame re-emitted** — the
   * only reads here that could not have come from a frame, and the path an idle terminal depends
   * on.
   *
   * rAF callbacks run in registration order within a frame and the loop re-registers itself at the
   * end of each tick, so a callback registered now runs after the loop's next tick, before the
   * browser composites. But the loop only *presents* on a turn where a phase actually flipped —
   * every other turn there is no draw and the read comes back `rgb(0,0,0)` (there is no
   * `preserveDrawingBuffer`). Those are dropped: black is not a colour anything here paints (the
   * background is `rgb(30,30,46)`), so it is an unambiguous "the loop did not present this turn",
   * and what survives is precisely the loop's own output. The yield is **one present per
   * interval** — the phase changes value once per half-period, not twice — so sample over several
   * intervals or the count comes back at the edge of the assertion.
   */
  const NO_PRESENT = "rgb(0,0,0)";
  const sampleFromLoop = async (ms: number): Promise<string[]> => {
    const out: string[] = [];
    const deadline = performance.now() + ms;
    while (performance.now() < deadline) {
      const v = await new Promise<string>((r) => requestAnimationFrame(() => r(readCell())));
      if (v !== NO_PRESENT) out.push(v);
    }
    return out;
  };
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const PAST_ONE_INTERVAL = DEMO_TEXT_BLINK_INTERVAL + 150;

  const savedSgr5 = sgr5Text;
  const savedInterval = textBlinkOn ? DEMO_TEXT_BLINK_INTERVAL : 0;

  // (1) No SGR 5 anywhere — the background the concealed phase must match.
  sgr5Text = false;
  renderer.setTextBlinkInterval(0);
  const background = sample();

  // (2) The application asks for blinking text, the consumer has NOT opted in. Sampled across more
  //     than a full interval: text stays drawn, which is the default this widget ships.
  sgr5Text = true;
  const defaultA = sample();
  await wait(PAST_ONE_INTERVAL);
  const defaultB = sample();

  // (3) The consumer opts in. Now the same cells must leave and come back. The phase is a free
  //     clock (`floor(now / interval) % 2`), so the samples are taken a full interval apart and
  //     one of them necessarily lands on each phase.
  renderer.setTextBlinkInterval(DEMO_TEXT_BLINK_INTERVAL);
  const phases: string[] = [];
  for (let i = 0; i < 4; i++) {
    phases.push(sample());
    await wait(DEMO_TEXT_BLINK_INTERVAL / 2 + 60);
  }

  // (4) The loop's own presents, with no frame behind them (see `sampleFromLoop`) — three
  //     intervals (one present per interval), so both phases are reached with margin. The demo's own
  //     300ms append timer has to stop first: it presents a frame each tick, and a frame carries
  //     the phase too, so leaving it running makes this section pass with the loop disabled.
  //     The cursor is forced steady for the same reason: it shares the loop, so a blinking caret
  //     would present on its own schedule and those turns would read as text-blink presents.
  window.clearInterval(appendTimer);
  renderer.setCursorBlink(false);
  const loopSamples = await sampleFromLoop(DEMO_TEXT_BLINK_INTERVAL * 5);
  renderer.setCursorBlink(undefined);
  appendTimer = window.setInterval(appendTick, 300);

  // (5) Turning it off must leave the text SHOWN, not stuck in whatever phase it was in — the
  //     failure xterm.js avoids by forcing its phase true and re-rendering when the interval stops.
  //     Timed to land while the phase is off: poll until a sample reads as background, and report
  //     what the last poll saw so the e2e can tell a real off phase from a vacuous pass.
  let beforeDisable = sample();
  for (let i = 0; i < 10 && beforeDisable !== background; i++) {
    await wait(80);
    beforeDisable = sample();
  }
  renderer.setTextBlinkInterval(0);
  const afterDisable = readCell(); // no render() — the disable itself must have presented

  sgr5Text = savedSgr5;
  renderer.setTextBlinkInterval(savedInterval);
  render();
  return { background, defaultA, defaultB, phases, loopSamples, beforeDisable, afterDisable };
};

window.__bgAlphaProbe = async (): Promise<BgAlphaProbe> => {
  // #577: the consumer half of #298. The renderer has drawn translucent backgrounds since #298 and
  // the GL context has been created for it (`alpha: true`, `premultipliedAlpha: false`) all along —
  // what was missing was any way to ask for it through the widget. This drives the real knob.
  const gl = canvas.getContext("webgl2")!;
  const { width: cw, height: ch } = renderer.cellSize(); // device px

  // `readPixels` counts rows from the BOTTOM of the buffer, like every other probe here.
  const readPx = (x: number, y: number): number[] => {
    const px = new Uint8Array(4);
    gl.readPixels(x, gl.drawingBufferHeight - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return [px[0]!, px[1]!, px[2]!, px[3]!];
  };
  // The LAST column of a row: `viewportFrame` pads every short line out to COLS with spaces, so this
  // cell is a blank default-background cell whatever the log happens to hold — which is what makes it
  // a stable read rather than one that depends on the glyph that landed there.
  const readBg = (): number[] => readPx(Math.round((COLS - 1) * cw) + 2, Math.round(BLINK_ROW * ch) + 2);
  // The CENTRE of a full-block cell — `█` covers its cell completely, so this is ink under any font.
  const readInk = (): number[] =>
    readPx(Math.round(BLINK_COL * cw + cw / 2), Math.round(BLINK_ROW * ch + ch / 2));

  const savedSgr5 = sgr5Text;
  const savedAlpha = bgAlpha;

  // Borrow the SGR-5 run purely for its `█` glyphs — with the interval at 0 they never blink, so this
  // is a block of ink at a known cell and nothing to do with #576's behaviour.
  renderer.setTextBlinkInterval(0);
  sgr5Text = true;
  // (1) Deliberately NO `setBgAlpha` here. The demo omits `bgAlpha` from its `create` options and
  //     nothing has pressed the button, so this reads the state a widget with no configuration boots
  //     in — the "unset behaves exactly as today" claim. Calling `setBgAlpha(1)` first would prove
  //     only that the setter can restore opacity, which is a different (weaker) statement.
  render();
  const defaultBg = readBg();
  const defaultInk = readInk();

  // (2) Ask for translucency. Frame re-emitted here so this pair is about the *pixels*, not about
  //     what presented them — (3) below is the one that isolates the presenting.
  renderer.setBgAlpha(0.5);
  render();
  const translucentBg = readBg();
  const translucentInk = readInk();

  // (3) The live claim: a change with NO content frame behind it. The demo's 300ms append timer
  //     presents a frame every tick, and a frame re-packs and presents at the current alpha too — so
  //     with it running this section would pass with the setter's own `render()` deleted. #576 was
  //     caught by exactly that and the lesson is written into the epic; stop the timer first.
  window.clearInterval(appendTimer);
  renderer.setBgAlpha(1);
  render(); // establish the opaque baseline, then change it with nothing else touching the canvas
  renderer.setBgAlpha(0.25);
  const liveNoFrame = readBg();

  // (4) Round-trip back to opaque — a knob that cannot be turned off is a one-way door.
  renderer.setBgAlpha(1);
  const restoredBg = readBg();

  appendTimer = window.setInterval(appendTick, 300);
  sgr5Text = savedSgr5;
  renderer.setBgAlpha(savedAlpha);
  render();
  return { defaultBg, defaultInk, translucentBg, translucentInk, liveNoFrame, restoredBg };
};

window.__fontWeightProbe = (): FontWeightProbe => {
  // #928. Synchronous: the setters re-bake and present immediately, so no timer can interleave.
  const gl = canvas.getContext("webgl2")!;
  const inkOf = (col: number): number => {
    const { width: cw, height: ch } = renderer.cellSize(); // device px
    const w = Math.round(WEIGHT_WIDTH * cw);
    const h = Math.round(ch);
    const buf = new Uint8Array(w * h * 4);
    const x = Math.round(col * cw);
    const y = gl.drawingBufferHeight - Math.round((WEIGHT_ROW + 1) * ch); // readPixels counts from the bottom
    gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i += 4) sum += buf[i]!;
    return sum;
  };
  const sample = (): WeightSample => {
    const cell = renderer.cellSize();
    return {
      regular: inkOf(WEIGHT_COL),
      bold: inkOf(WEIGHT_BOLD_COL),
      cellW: cell.width,
      cellH: cell.height,
    };
  };

  const savedText = weightText;
  weightText = true;
  render();
  const boot = sample();

  renderer.setFontWeightBold(100);
  const lightBold = sample();
  renderer.setFontWeight(900);
  const heavyRegular = sample();

  renderer.setFontWeight(bootFontWeight ?? "normal");
  renderer.setFontWeightBold(bootFontWeightBold ?? "bold");
  const restored = sample();

  weightText = savedText;
  render();
  return { boot, lightBold, heavyRegular, restored };
};

window.__subpixelProbe = (): SubpixelProbe => {
  // #961. Reuses the weight probe's row of `M`s, drawn in the default fg over the opaque default bg.
  // That fg is itself a colour, so a fringe is not "the channels differ" but "the channels are at
  // different points between bg and fg": per-channel coverage spread by more than 0.1.
  const FG = [0xcd, 0xd6, 0xf4], BG = [0x1e, 0x1e, 0x2e];
  const fringeOf = (d: Uint8Array | Uint8ClampedArray): number => {
    let n = 0;
    for (let i = 0; i < d.length; i += 4) {
      const cov = [0, 1, 2].map((k) => (d[i + k]! - BG[k]!) / (FG[k]! - BG[k]!));
      if (Math.max(...cov) - Math.min(...cov) > 0.1) n++;
    }
    return n;
  };
  const gl = canvas.getContext("webgl2")!;
  const sample = (): SubpixelSample => {
    const { width: cw, height: ch } = renderer.cellSize(); // device px
    const w = Math.round((WEIGHT_BOLD_COL + WEIGHT_WIDTH - WEIGHT_COL) * cw);
    const h = Math.round(ch);
    const buf = new Uint8Array(w * h * 4);
    const x = Math.round(WEIGHT_COL * cw);
    const y = gl.drawingBufferHeight - Math.round((WEIGHT_ROW + 1) * ch); // readPixels counts from the bottom
    gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    return { fringe: fringeOf(buf), cellW: cw, cellH: ch };
  };
  const lcdAvailable = ((): boolean => {
    const size = 16 * devicePixelRatio;
    const c = new OffscreenCanvas(Math.ceil(size * 4), Math.ceil(size * 2));
    const x = c.getContext("2d", { alpha: false, willReadFrequently: true })!;
    x.fillStyle = "#1e1e2e";
    x.fillRect(0, 0, c.width, c.height);
    x.font = `${size}px monospace`;
    x.fillStyle = "#cdd6f4";
    x.fillText("MMMM", 0, size * 1.5);
    return fringeOf(x.getImageData(0, 0, c.width, c.height).data) > 0;
  })();

  const savedText = weightText;
  weightText = true;
  render();
  const boot = sample();
  renderer.setSubpixelAntialiasing(true);
  const on = sample();
  renderer.setSubpixelAntialiasing(false);
  const off = sample();
  renderer.setSubpixelAntialiasing(bootSubpixel === "1");
  const restored = sample();
  weightText = savedText;
  render();
  return { lcdAvailable, boot, on, off, restored };
};

window.__spacingProbe = (): SpacingProbe => {
  // #578: the consumer half of #338. Both knobs move the CELL, and the cell is what the grid, the
  // drawing buffer and every px->cell conversion are derived from — so the thing worth proving is not
  // that the setter took, but that everything downstream of it moved together.
  //
  // Synchronous on purpose: `setLetterSpacing` / `setLineHeight` / `fit` / `render` are all immediate,
  // so there is no clock to wait on and nothing to sample over time. That also makes this the one
  // probe on this page with no timer to stop.
  const snap = (): SpacingSnapshot => {
    const cell = renderer.cellSize(); // device px
    const ts = renderer.terminalSize(); // what the renderer ADOPTED, not what it was asked
    return {
      cellW: cell.width,
      cellH: cell.height,
      cols: ts.cols,
      rows: ts.rows,
      demoCols: COLS,
      demoRows: ROWS,
      bufW: canvas.width,
      bufH: canvas.height,
    };
  };
  // The consumer's obligation, in one place: change the cell, then re-fit. Deliberately spelled out
  // here rather than reusing the buttons — the buttons toggle, and a probe that toggled would depend
  // on the state it happened to start in (`?letterSpacing=` can boot this page anywhere).
  const apply = (ls: number, lh: number): SpacingSnapshot => {
    renderer.setLetterSpacing(ls);
    renderer.setLineHeight(lh);
    fit();
    render();
    return snap();
  };

  const savedLs = demoLetterSpacing;
  const savedLh = demoLineHeight;

  // FIRST, before any setter runs: what `create` applied and the page's initial `fit()` adopted.
  // Acceptance criterion "the option is applied before the first fit" is only observable here — one
  // `apply()` later and this page is indistinguishable from one that booted at the defaults.
  const boot = snap();

  const base = apply(0, 1);
  const spaced = apply(4, 1);
  const tall = apply(0, 1.6);
  // An absurd multiplier: the renderer either shrinks the cell to one the atlas can hold (#359) or
  // rolls the change back. Both are legal; the probe reports what happened rather than assuming.
  const HUGE = 40;
  const huge = apply(0, HUGE);
  const restored = apply(0, 1);

  demoLetterSpacing = savedLs;
  demoLineHeight = savedLh;
  renderer.setLetterSpacing(savedLs);
  renderer.setLineHeight(savedLh);
  fit();
  render();
  return {
    boot,
    base,
    spaced,
    tall,
    huge,
    hugeRequested: HUGE,
    dpr: window.devicePixelRatio,
    restored,
  };
};

/**
 * #631 — where the hidden textarea (the OS IME candidate window's anchor) sits across a cell-size
 * change with a STATIONARY cursor. The demo's cursor is a constant (`CURSOR_ROW`/`CURSOR_COL`), which
 * is what makes this page able to reproduce the defect at all: the widget's per-frame cache is keyed
 * on the cursor *cell*, so a spacing change never invalidates it.
 *
 * Only observable in a real browser — `ta.style.top` is a DOM side effect, and no synthetic unit can
 * see it (theflow Step 4). The composition event is dispatched by the e2e side onto the real
 * textarea, so the real `Terminal` wiring runs; this probe only reads.
 */
interface ImeAnchorSnapshot {
  /** The cell the widget's own `getGeometry` reports, in CSS px — the divisor it anchors with. */
  cellW: number;
  cellH: number;
  /** `ta.style.left` / `ta.style.top`, parsed back to numbers. */
  left: number;
  top: number;
}
interface ImeAnchorProbe {
  cursorRow: number;
  cursorCol: number;
  /** Before the cell moves. */
  base: ImeAnchorSnapshot;
  /** After `setLineHeight(1.6)` + the consumer's re-fit, cursor unmoved. */
  afterCellMove: ImeAnchorSnapshot;
  /** After a real `compositionstart` — the point-of-use re-sync. */
  afterCompositionStart: ImeAnchorSnapshot;
}

window.__imeAnchorProbe = (): ImeAnchorProbe => {
  const ta = document.querySelector('textarea')!;
  const snap = (): ImeAnchorSnapshot => {
    // `!` — a probe runs against a laid-out page, so the callback has a box to report (#819). If
    // it ever does not, the probe should crash rather than report a number it did not measure.
    const g = getGeometry()!; // the SAME callback the widget anchors with, not renderer.cellSize()
    return {
      cellW: g.cellWidth,
      cellH: g.cellHeight,
      left: parseFloat(ta.style.left || '0'),
      top: parseFloat(ta.style.top || '0'),
    };
  };
  // The consumer's obligation spelled out, as in `__spacingProbe` — not the toggle buttons, which
  // depend on the state `?lineHeight=` happened to boot this page in.
  const apply = (lh: number): void => {
    renderer.setLineHeight(lh);
    fit();
    render();
  };

  const savedLh = demoLineHeight;

  apply(1);
  const base = snap();
  apply(1.6);
  const afterCellMove = snap(); // the cell moved; the cursor did not

  ta.dispatchEvent(new CompositionEvent('compositionstart'));
  const afterCompositionStart = snap();
  ta.value = '';
  ta.dispatchEvent(new CompositionEvent('compositionend', { data: '' })); // empty ⇒ no intent

  apply(savedLh);
  demoLineHeight = savedLh;
  return { cursorRow: CURSOR_ROW, cursorCol: CURSOR_COL, base, afterCellMove, afterCompositionStart };
};

/**
 * #637 — does an output frame move the IME anchor while a composition is OPEN?
 *
 * This probe answers the *mechanism* half only, and the distinction is the whole point of the issue's
 * `UNADJUDICATED` grade: it can show that `positionTextarea` writes `ta.style.left/top` mid-composition,
 * because that is a DOM fact. It cannot show whether the OS IME re-reads the anchor and moves its
 * candidate window, because a dispatched `CompositionEvent` runs our listeners and not the OS's query
 * path. The second half needs a real IME and a human — the `Cursor drift` button is there for that.
 *
 * Deliberately NOT asserting a defect: if `duringComposition` differs from `atCompositionStart`, the
 * frame stream moved the anchor under an open composition. Whether that is harm is the open question.
 */
interface ImeDriftProbe {
  /** Anchor right after a real `compositionstart` — #631's point-of-use re-sync. */
  atCompositionStart: { left: number; top: number; row: number };
  /** Anchor after an output frame carrying a MOVED cursor, composition still open. */
  duringComposition: { left: number; top: number; row: number };
  /** Anchor after the same unsolicited cursor move with NO composition open — the in-run control.
   * The frame stream is *supposed* to drive the anchor normally; the claim is only that it keeps
   * doing so when it should not. Equal deltas here and above = `positionTextarea` is composition-blind. */
  noComposition: { left: number; top: number; row: number };
  /** Evidence the composition was genuinely open at the second read, not assumed: a CapsLock keydown
   * is swallowed by a composing controller and passed through by an idle one, so `false` here means
   * the controller really was composing. Reads the KEY-intent counter, not our own flag. */
  capsLockSwallowedWhileComposing: boolean;
  /** The cell height the widget anchors with, so a row delta can be checked against a px delta
   * instead of asserting an absolute px value (no absolute cell dimension is portable, ADR-0022). */
  cellHeight: number;
}

window.__imeDriftProbe = (): ImeDriftProbe => {
  const ta = document.querySelector("textarea")!;
  const savedDrift = cursorDrift;
  const savedRow = driftRow;

  /** A keydown the composing controller swallows and an idle one forwards. `keyCode` is not a
   * `KeyboardEventInit` member, so it has to be defined onto the instance. */
  const capsLockReaches = (): boolean => {
    const e = new KeyboardEvent("keydown", { key: "CapsLock", bubbles: true, cancelable: true });
    Object.defineProperty(e, "keyCode", { get: () => 20 });
    const before = keyIntentCount;
    ta.dispatchEvent(e);
    return keyIntentCount > before;
  };

  cursorDrift = true;
  driftRow = CURSOR_ROW;
  render();

  // CONTROL: no composition open, cursor moves — the anchor is expected to follow.
  driftRow = (driftRow + 3) % ROWS;
  render();
  const noComposition = {
    left: parseFloat(ta.style.left || "0"),
    top: parseFloat(ta.style.top || "0"),
    row: driftRow,
  };

  // A REAL compositionstart on the real textarea, so the widget's own `onStart` runs (#631 re-sync,
  // then the controller is told). Same shape as `__imeAnchorProbe`.
  ta.dispatchEvent(new CompositionEvent("compositionstart"));
  const atCompositionStart = {
    left: parseFloat(ta.style.left || "0"),
    top: parseFloat(ta.style.top || "0"),
    row: driftRow,
  };

  // Unsolicited output moves the cursor. The composing user did nothing.
  driftRow = (driftRow + 3) % ROWS;
  render();
  const duringComposition = {
    left: parseFloat(ta.style.left || "0"),
    top: parseFloat(ta.style.top || "0"),
    row: driftRow,
  };
  const capsLockSwallowedWhileComposing = !capsLockReaches();

  ta.value = "";
  ta.dispatchEvent(new CompositionEvent("compositionend", { data: "" })); // empty ⇒ no intent
  cursorDrift = savedDrift;
  driftRow = savedDrift ? savedRow : CURSOR_ROW;
  render();

  return {
    atCompositionStart,
    duringComposition,
    noComposition,
    capsLockSwallowedWhileComposing,
    cellHeight: getGeometry()!.cellHeight, // laid-out page — see the note in `__imeAnchorProbe`
  };
};

/**
 * #649 — the FORCED entrance to #637's harm, and the predicate the guard keys on.
 *
 * Two things the unit suite structurally cannot reach, both measured here because they are DOM facts:
 *
 * 1. **The pointer path.** `element` mousedown → `onDown` → `Terminal.focus()` → a *forced* re-sync.
 *    `force` used to beat the composing guard, so this re-anchored to the superseded cursor cell —
 *    #637's harm through another door, and reachable from the public `focus()` too (a consumer
 *    restoring focus after a dialog), not only from a pointer.
 * 2. **`composing` vs `active`.** The wiring choice is invisible to `pnpm test`: swapping the two at
 *    the call site leaves all 398 unit tests green, because `Terminal` needs a DOM. The control below
 *    is what discriminates them — right after `compositionend` the candidate window is gone
 *    (`composing === false`) while the deferred commit read is still queued (`active === true`), so a
 *    pointer-down there MUST move the anchor again. Keyed on `active` it would stay frozen.
 *
 * The demo can host this at all because a real pointer-down here does not blur the textarea: the
 * widget `preventDefault`s the mousedown it hands to the selection (#902), which cancels the focusing
 * steps for the whole dispatch. That is the page's ordinary configuration rather than a rig.
 */
interface ImePointerProbe {
  /** Anchor right after a real `compositionstart` — the frozen reference point. */
  atCompositionStart: { left: number; top: number };
  /** After unsolicited output moved the cursor, composition open — #637's guard holds this equal. */
  afterDrift: { left: number; top: number };
  /** After a real `mousedown` on the widget's element, composition still open. The defect moved it. */
  afterPointerDown: { left: number; top: number };
  /** Evidence the composition was still open at that read, taken from behaviour rather than our own
   * flag: a composing controller swallows CapsLock (keyCode 20), an idle one forwards it. */
  capsLockSwallowedAtPointerDown: boolean;
  /** CONTROL, in the same run: the same pointer-down immediately after `compositionend`, while the
   * deferred commit read is still queued. Must have MOVED to the drifted cell — that is what proves
   * the guard reopened on `composing` and not on `active`, and that the probe can see a move at all. */
  afterPointerDownPostEnd: { left: number; top: number };
  /** The drifted cursor cell the two pointer-downs were offered, so a test can say which one the
   * anchor landed on without asserting absolute px (no absolute cell dimension is portable). */
  driftedCell: { left: number; top: number };
  cellHeight: number;
}

window.__imePointerProbe = (): ImePointerProbe => {
  const ta = document.querySelector("textarea")!;
  const savedDrift = cursorDrift;
  const savedRow = driftRow;
  const snap = (): { left: number; top: number } => ({
    left: parseFloat(ta.style.left || "0"),
    top: parseFloat(ta.style.top || "0"),
  });
  const capsLockReaches = (): boolean => {
    const e = new KeyboardEvent("keydown", { key: "CapsLock", bubbles: true, cancelable: true });
    Object.defineProperty(e, "keyCode", { get: () => 20 });
    const before = keyIntentCount;
    ta.dispatchEvent(e);
    return keyIntentCount > before;
  };
  const pointerDown = (): void => {
    termContainer.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  };

  cursorDrift = true;
  driftRow = CURSOR_ROW;
  render();

  ta.dispatchEvent(new CompositionEvent("compositionstart"));
  const atCompositionStart = snap();

  // Unsolicited output moves the cursor. The guard freezes the DOM anchor, but `cursorAnchor` keeps
  // advancing underneath — which is what a forced re-sync would then hand to the OS.
  driftRow = (driftRow + 3) % ROWS;
  render();
  const afterDrift = snap();

  pointerDown();
  const afterPointerDown = snap();
  const capsLockSwallowedAtPointerDown = !capsLockReaches();

  // The cell the anchor WOULD land on if the guard let the forced move through.
  const g = getGeometry()!; // laid-out page — see the note in `__imeAnchorProbe`
  const driftedCell = { left: CURSOR_COL * g.cellWidth, top: driftRow * g.cellHeight };

  ta.value = "";
  ta.dispatchEvent(new CompositionEvent("compositionend", { data: "" })); // empty ⇒ no intent
  pointerDown(); // `composing` is already false here; `active` is not
  const afterPointerDownPostEnd = snap();

  cursorDrift = savedDrift;
  driftRow = savedDrift ? savedRow : CURSOR_ROW;
  render();

  return {
    atCompositionStart,
    afterDrift,
    afterPointerDown,
    capsLockSwallowedAtPointerDown,
    afterPointerDownPostEnd,
    driftedCell,
    cellHeight: g.cellHeight,
  };
};

/**
 * #632 — everything an e2e needs to compute what `FitController` will propose, WITHOUT perturbing
 * anything. The arithmetic has to happen in the browser because the cell derives from the font's
 * `█` ink box (ADR-0022), so no absolute cell dimension is portable across machines — CI's Linux
 * fonts measure differently from a local one.
 *
 * Mirrors what `readFitInput` above actually feeds the controller: zero padding, zero scrollbar
 * width, so the proposal is just `floor(inner / cssCell)` under the `MINIMUM_*` floors.
 */
/** What an oversized fit came back with (#339, re-homed by #773) — see `window.__oversizeProbe`. */
interface OversizeProbe {
  askedCols: number;
  cols: number;
  rows: number;
  cellW: number;
  bufW: number;
  appliedW: number;
  dpr: number;
  maxTexture: number;
}

interface FitProbe {
  dpr: number;
  /** The cell in CSS px — `cellSize()` (device px) ÷ dpr, exactly as `readFitInput` computes it. */
  cssCellW: number;
  cssCellH: number;
  innerWidth: number;
  innerHeight: number;
  /** The grid the RENDERER currently holds, and the one the demo drives its engine at. */
  cols: number;
  rows: number;
  demoCols: number;
  demoRows: number;
}

/**
 * #325 — everything a device-pixel-ratio change moves, in one snapshot.
 *
 * The interesting claim is not any single number but that the canvas's **display box still describes
 * the buffer that exists**. The renderer re-derives its drawing buffer at the new density and never
 * touches the DOM, so `applied` and `reported` are written by different layers and drift apart the
 * moment the widget forgets to re-apply the box — silently, as a browser-scaled (blurry) canvas
 * rather than an error.
 */
interface DprSnapshot {
  /** What the page's density actually is, read live. */
  dpr: number;
  /** The renderer's cell in DEVICE px — `round(metric * dpr)`, so it moves with the density. */
  cellW: number;
  cellH: number;
  /** The grid the renderer holds. A DPR change must NOT move it (no re-fit — see the setter's doc). */
  cols: number;
  rows: number;
  /** The CSS size actually on the element, parsed back from `canvas.style`.
   *
   * Checked against the DRAWING BUFFER rather than against the renderer's own `cssWidth()`: the
   * property that matters is `applied x dpr === buffer` (a 1:1, unscaled canvas), and its three terms
   * come from three different places — the DOM, WebGL and the browser. Comparing our report to our
   * application would agree in exactly the case the report is wrong.
   */
  appliedW: number;
  appliedH: number;
  /** The device drawing buffer, which must stay grid x cell. */
  bufW: number;
  bufH: number;
}

window.__dprProbe = (): DprSnapshot => {
  const gl = canvas.getContext("webgl2")!;
  const cell = renderer.cellSize();
  const grid = renderer.terminalSize();
  return {
    dpr: window.devicePixelRatio,
    cellW: cell.width,
    cellH: cell.height,
    cols: grid.cols,
    rows: grid.rows,
    appliedW: parseFloat(canvas.style.width),
    appliedH: parseFloat(canvas.style.height),
    bufW: gl.drawingBufferWidth,
    bufH: gl.drawingBufferHeight,
  };
};

/** #325 — drive the DPR path directly, the way the renderer's own `demo/dpr-change.html` does. The
 * browser's real ratio cannot be moved from inside the page, so this is how the *plumbing* is
 * exercised where the CDP-driven test cannot run. */
/** One reading of the SOLE TENANT during a hide/show trip — see `window.__soleTenantHideProbe`. */
export interface SoleTenantHideStep {
  /** The renderer's own answer, not the widget's flag. */
  drawn: boolean;
  /** A pixel at the middle of the canvas, `r,g,b,a`. */
  centre: string;
  /** The drawing buffer, which a sole tenant sizes itself — it must survive the trip. */
  bufW: number;
  bufH: number;
  /** The grid, which must also survive: coming back is a placement, not a re-fit. */
  cols: number;
  rows: number;
}

/**
 * #801 — **hide and show the single-terminal widget**, the arrangement every consumer of this
 * package uses today.
 *
 * The two-terminal page proves the shared case; this one exists because the sole-tenant path is
 * genuinely different and `show()` was added for it. `applyGrid` re-sizes the shared drawing buffer
 * for a sole tenant *before* it consults the hidden flag, and a resized buffer is a cleared one — so
 * this asserts the buffer and the grid are unchanged across the trip rather than assuming the shared
 * page's result transfers.
 *
 * It is also the only place `show()` is exercised at all: a shared tenant comes back through
 * `setViewportRect`, because its box is what was taken away.
 */
window.__soleTenantHideProbe = (): {
  before: SoleTenantHideStep;
  hidden: SoleTenantHideStep;
  shown: SoleTenantHideStep;
} => {
  const gl = canvas.getContext("webgl2")!;
  const step = (): SoleTenantHideStep => {
    // Present first, in the same turn as the read: without `preserveDrawingBuffer` a read that loses
    // the race to the compositor comes back all zeroes, which reads exactly like "nothing was drawn".
    renderer.render();
    const px = new Uint8Array(4);
    const x = gl.drawingBufferWidth >> 1;
    const y = gl.drawingBufferHeight >> 1;
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const grid = renderer.terminalSize();
    return {
      drawn: renderer.isDrawn(),
      centre: `${px[0]},${px[1]},${px[2]},${px[3]}`,
      bufW: gl.drawingBufferWidth,
      bufH: gl.drawingBufferHeight,
      cols: grid.cols,
      rows: grid.rows,
    };
  };
  const before = step();
  renderer.hide();
  const hidden = step();
  renderer.show();
  const shown = step();
  return { before, hidden, shown };
};

/**
 * #810 — **fitting a pane whose box has gone away must not re-grid it.**
 *
 * `JustermRenderer.resize` takes a CSS box and divides it by the cell, which is the same arithmetic
 * `proposeDimensions` runs; a host that hides a pane and keeps fitting it hands over a `0x0` box,
 * because that is what a `display: none` element measures. This drives the consumer-visible half of
 * that: the widget call, against the real wasm renderer.
 *
 * Reported as a grid rather than a pixel, because the harm is not on screen — the engine reflows
 * through the proposed columns, and on the alt screen a resize drops rows outright
 * (`docs/map/territory/reflow.md`, #567) with nothing to restore them from.
 */
window.__zeroBoxFitProbe = (): {
  before: { cols: number; rows: number };
  afterZeroBox: { cols: number; rows: number };
  afterTinyBox: { cols: number; rows: number };
} => {
  const before = renderer.terminalSize();
  renderer.resize(0, 0);
  const afterZeroBox = renderer.terminalSize();
  // The control, and the side condition in one: a box that IS measured and merely tiny must still
  // re-grid, or the guard has been widened into "any small box refuses" and this probe would pass
  // for the wrong reason.
  renderer.resize(1, 1);
  const afterTinyBox = renderer.terminalSize();
  return { before, afterZeroBox, afterTinyBox };
};

/** One arm of {@link window.__scrollbarLaneProbe}: a pane, its grid and where the grid and the track sit. */
interface ScrollbarLaneArm {
  cols: number;
  /** CSS px, from the canvas display box ÷ `cols`. */
  cell: number;
  canvasRight: number;
  trackLeft: number;
  trackRight: number;
}

/**
 * #1029 — a terminal built with `scrollbarWidth` leaves the scrollbar's lane free on `resize(box)`.
 *
 * Two fresh sole-tenant renderers in two panes of the same box, one with an 8 px lane and one without,
 * each with an 8 px `Scrollbar` mounted in the pane and showing. The box is chosen from the measured
 * cell so its remainder (3 px) is smaller than the track: without the lane the last column is under
 * it, which is the control.
 */
window.__scrollbarLaneProbe = async (): Promise<{ box: number; laned: ScrollbarLaneArm; overlay: ScrollbarLaneArm }> => {
  const LANE = 8;
  const arm = async (lane: number | undefined, box: number | undefined): Promise<ScrollbarLaneArm & { dispose(): void }> => {
    const id = `lane-probe-${lane ?? 0}`;
    const pane = document.createElement("div");
    pane.style.cssText = `position:fixed;left:0;top:0;width:${box ?? 800}px;height:200px;`;
    const cv = document.createElement("canvas");
    cv.id = id;
    pane.appendChild(cv);
    document.body.appendChild(pane);
    const r = await JustermRenderer.create({
      canvasSelector: `#${id}`,
      fontFamily: "monospace",
      fontSize: 16,
      ...(lane === undefined ? {} : { scrollbarWidth: lane }),
      theme: { ansi: new Array(16).fill(0x808080), defaultFg: 0xffffff, defaultBg: 0x000000 },
    });
    r.resize(box ?? 800, 200);
    const bar = new Scrollbar(pane, { width: LANE, onScroll: () => {} });
    bar.update({ displayOffset: 0, scrollbackLen: 100, rows: r.terminalSize().rows });
    const c = cv.getBoundingClientRect();
    const t = pane.lastElementChild!.getBoundingClientRect();
    const cols = r.terminalSize().cols;
    return {
      cols,
      cell: c.width / cols,
      canvasRight: c.right,
      trackLeft: t.left,
      trackRight: t.right,
      dispose: () => {
        bar.dispose();
        r.dispose();
        pane.remove();
      },
    };
  };
  // Measure the cell, then pick a box whose remainder is under the track.
  const sizing = await arm(undefined, undefined);
  sizing.dispose();
  const box = sizing.cell * 40 + 3;
  const { dispose: endLaned, ...laned } = await arm(LANE, box);
  const { dispose: endOverlay, ...overlay } = await arm(undefined, box);
  endLaned();
  endOverlay();
  return { box, laned, overlay };
};

/** One observation of the scrollbar drag: what the host was handed, and how often (#814). */
interface ScrollbarDragStep {
  /** The host's current display offset — what `onScroll` last wrote. */
  displayOffset: number;
  /** Cumulative `onScroll` calls. The side condition: a refused move must not grow this. */
  calls: number;
  /** Whether the last offset the host holds is a usable number at all. */
  finite: boolean;
}

/**
 * #814 — drive a real scrollbar drag that outlives its track's box.
 *
 * The library's own `update()` hides the track with `display: none` when there is nothing to
 * scroll, and a host hiding a pane (README, #801) puts an ancestor in the same state; both give
 * `getBoundingClientRect()` all zeros, which is the input under test. This drives the track
 * directly so the step is unambiguous.
 *
 * `trackWasVisible` asserts the WINDOW EXISTS before anything is asserted inside it: with no
 * scrollback the track is already hidden, no `mousedown` can land on the thumb, and every later
 * step would pass vacuously.
 */
window.__scrollbarZeroBoxProbe = (): {
  trackWasVisible: boolean;
  before: ScrollbarDragStep;
  dragged: ScrollbarDragStep;
  hidden: ScrollbarDragStep;
  shown: ScrollbarDragStep;
  selfHidden: ScrollbarDragStep;
} => {
  // A pane of its own, so the drag can be hidden the way a HOST hides one — `display: none` on an
  // ANCESTOR, which is what `justerm-web`'s README documents and what #801 made supported.
  //
  // Hiding the track *itself* was the first attempt and it does not model the route: the very
  // first bad request reaches this host's `onScroll`, which re-renders, which calls
  // `Scrollbar.update()`, which sets `display: "block"` again — so the library un-hides its own
  // track in response to the defect and the second move lands on a measured track. Measured with
  // the guard off: 2 requests, final offset 60, and the `0/0` input never ran. An ancestor's
  // `display: none` leaves the track's own style alone, so `update()` cannot fight it.
  const pane = document.createElement("div");
  pane.style.cssText = "position:absolute;top:0;right:40px;width:14px;height:100%;";
  document.body.appendChild(pane);

  let calls = 0;
  let offset = 40; // scrolled UP into history: the position the defect used to destroy
  let scrollback = 60;
  const probeBar = new Scrollbar(pane, {
    onScroll: (o) => {
      calls++;
      offset = o;
      probeBar.update({ displayOffset: offset, scrollbackLen: scrollback, rows: ROWS });
    },
  });
  const track = pane.lastElementChild as HTMLElement;
  const thumb = track.firstElementChild as HTMLElement;

  const step = (): ScrollbarDragStep => ({
    displayOffset: offset,
    calls,
    finite: Number.isFinite(offset),
  });
  const move = (clientY: number): void => {
    // `buttons: 1`: the button is held throughout, and a move without it ends the drag (#926).
    window.dispatchEvent(new MouseEvent("mousemove", { clientY, buttons: 1, bubbles: true }));
  };

  probeBar.update({ displayOffset: offset, scrollbackLen: scrollback, rows: ROWS });
  const trackWasVisible = track.style.display === "block";
  const before = step();

  thumb.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  // The control: a move against a MEASURED track must still scroll, or every later step passes
  // because the drag never started rather than because the guard held.
  move(Math.round(window.innerHeight * 0.25));
  const dragged = step();

  pane.style.display = "none";
  move(Math.round(window.innerHeight * 0.75));
  move(0); // the `0/0` input: exactly the hidden track's `top`
  const hidden = step();

  pane.style.display = "";
  move(Math.round(window.innerHeight * 0.9));
  const shown = step();

  // Route B, and it involves no host at all: `visible` means `scrollbackLen > 0`, and core's
  // `full_reset` (RIS) takes `scrollback_len()` to 0 — so the widget hides its OWN track under the
  // drag. `update()` cannot un-hide it here, because it hides *because* the scrollback is empty.
  // The offset harm is absent by construction (0 is the only legal offset); the `NaN` is not.
  scrollback = 0;
  probeBar.update({ displayOffset: offset, scrollbackLen: scrollback, rows: ROWS });
  move(0); // the `0/0` input, against the track's own `display: none`
  const selfHidden = step();

  window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  probeBar.dispose();
  pane.remove();
  return { trackWasVisible, before, dragged, hidden, shown, selfHidden };
};

/** The three panes of {@link window.__thumbThemeProbe}: every state property set, only the rest one
 * set, and none set. */
type ThumbPane = "all" | "restOnly" | "unset";

/** One pane's thumb, as the browser resolved it (#926). */
interface ThumbReading {
  /** `getComputedStyle(thumb).backgroundColor`. */
  color: string;
  /** How many elements under the pane carry `SCROLLBAR_THUMB_ATTRIBUTE`. */
  tagged: number;
  scrollRequests: number;
}

/**
 * #926 — side-by-side scrollbars whose thumbs take their colour from custom properties set on each
 * pane. `mount` returns each thumb's centre in client px so the spec drives a real pointer over it;
 * `read` reports what the browser resolved.
 */
window.__thumbThemeProbe = (() => {
  const panes: Partial<Record<ThumbPane, { pane: HTMLElement; bar: Scrollbar }>> = {};
  const scrollRequests: Record<ThumbPane, number> = { all: 0, restOnly: 0, unset: 0 };
  const vars: Record<ThumbPane, Record<string, string>> = {
    all: {
      "--justerm-scrollbar-thumb": "rgb(255, 0, 0)",
      "--justerm-scrollbar-thumb-hover": "rgb(0, 255, 0)",
      "--justerm-scrollbar-thumb-active": "rgb(0, 0, 255)",
    },
    restOnly: { "--justerm-scrollbar-thumb": "rgb(200, 100, 0)" },
    unset: {},
  };
  const order: ThumbPane[] = ["all", "restOnly", "unset"];
  const thumbOf = (name: ThumbPane): HTMLElement =>
    panes[name]!.pane.querySelector<HTMLElement>(`[${SCROLLBAR_THUMB_ATTRIBUTE}]`)!;
  return {
    mount: () => {
      const centres = {} as Record<ThumbPane, { x: number; y: number }>;
      order.forEach((name, i) => {
        const pane = document.createElement("div");
        pane.style.cssText = `position:fixed;top:40px;left:${80 + i * 60}px;width:14px;height:300px;z-index:1000;`;
        for (const [k, v] of Object.entries(vars[name])) pane.style.setProperty(k, v);
        document.body.appendChild(pane);
        scrollRequests[name] = 0;
        const bar = new Scrollbar(pane, { onScroll: () => void scrollRequests[name]++ });
        bar.update({ displayOffset: 0, scrollbackLen: 60, rows: ROWS });
        panes[name] = { pane, bar };
        const r = thumbOf(name).getBoundingClientRect();
        centres[name] = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      return centres;
    },
    read: () => {
      const out = {} as Record<ThumbPane, ThumbReading>;
      for (const name of order) {
        out[name] = {
          color: getComputedStyle(thumbOf(name)).backgroundColor,
          tagged: panes[name]!.pane.querySelectorAll(`[${SCROLLBAR_THUMB_ATTRIBUTE}]`).length,
          scrollRequests: scrollRequests[name],
        };
      }
      return out;
    },
    unmount: () => {
      for (const name of order) {
        panes[name]?.bar.dispose();
        panes[name]?.pane.remove();
        delete panes[name];
      }
    },
  };
})();

/** One reading of a selection drag that may have outlived its element's box (#815). */
interface OriginDragStep {
  /** The cell the seam was last asked to extend to — what the user would see highlighted. */
  extend: { row: number; col: number; side: string } | null;
  /** Cumulative `extend` calls. The side condition: a refused move must not grow this. */
  calls: number;
  /** Cumulative `onScroll` calls and the total lines they asked for. A pane the user cannot see
   * must ask for neither — the harm `scrollbar.ts` refuses one territory over. */
  scrollCalls: number;
  scrollLines: number;
  /** Every precondition warning the widget has emitted since this arm began. */
  warned: string[];
  /** The geometry the callback answered at this step — the input under test, recorded rather than
   * assumed, because which field goes to zero is the whole difference between the two arms. */
  geom: { originX: number; originY: number; cellWidth: number; cellHeight: number } | null;
}

/** One geometry shape driven through the whole drag (#815). */
interface OriginDragArm {
  /** The element had a box before anything was driven. Asserts the window exists. */
  boxWasVisible: boolean;
  /** The press landed — without it every later step passes vacuously. */
  pressBegan: boolean;
  /** The DISCRIMINATING window exists: the move point is inside the real viewport and outside the
   * one a lost origin fabricates. If this is false, every later claim is vacuous. */
  windowExists: boolean;
  /** A move against a MEASURED box, at the discriminating point: the control. */
  before: OriginDragStep;
  /** The same move, same coordinates, with an ancestor set to `display: none`. */
  hidden: OriginDragStep;
  /** Three auto-scroll ticks while still hidden. */
  ticked: OriginDragStep;
  /** The same move again once the box is back. */
  shown: OriginDragStep;
}

/**
 * #815 — drive a real selection drag that outlives its element's box, once per GEOMETRY SHAPE.
 *
 * The two shapes are not a style choice, and the difference between them is the finding. This demo
 * derives the cell from the measured box (`r.width / COLS`); this package's README derives it from
 * the renderer (`cellSize() / dpr`). When the box goes away the first takes the CELL to zero — a
 * documented precondition, so `checkGeometry` warns — while the second leaves the cell positive and
 * moves only the ORIGIN, which has no precondition to violate, since a position may legitimately be
 * zero or negative. So the arms are expected to differ in whether anything is SAID, not in whether
 * the answer is wrong.
 *
 * **The move point is chosen, not convenient.** It sits INSIDE the real viewport and OUTSIDE the one
 * a lost origin fabricates. A first version of this probe moved to a point inside both, which cannot
 * separate them: `dragScrollSpeed` answered 0 either way, the auto-scroll branch never ran, and the
 * whole episode read as a single wrong `extend`. `windowExists` asserts that window rather than
 * assuming it, so a geometry that stops producing it makes this report say so instead of passing.
 *
 * A fresh controller on its own pane, for #814's reason: the page's own controller closes over the
 * page's geometry callback, and hiding the page's container would also drive its fit and its
 * `ResizeObserver`, so the step would not be attributable. Listeners are bound the way this demo
 * binds them — press on the element, move on `window` — because that binding is exactly what lets a
 * drag outlive its element.
 *
 * The `rect` arm runs FIRST as the instrument's own control: it must produce warnings, or a silent
 * `renderer` arm proves nothing about the widget and only that this probe cannot hear it.
 */
function runOriginArm(shape: "declares" | "silent"): OriginDragArm {
  const cell = renderer.cellSize(); // device px
  const dpr = window.devicePixelRatio || 1;
  const cw = cell.width / dpr;
  const ch = cell.height / dpr;
  // A grid small enough that the discriminating window lands on a real screen, and a NON-ZERO
  // origin, so "the origin went to zero" is a MOVE rather than a coincidence: at left 0 / top 0 the
  // defect and correct behaviour agree and every arm would pass.
  const armCols = 40;
  const armRows = 20;
  const paneLeft = 200;
  const paneTop = 100;

  const pane = document.createElement("div");
  pane.style.cssText =
    "position:absolute;left:" +
    paneLeft +
    "px;top:" +
    paneTop +
    "px;width:" +
    armCols * cw +
    "px;height:" +
    armRows * ch +
    "px;";
  const el = document.createElement("div");
  el.style.cssText = "width:100%;height:100%;";
  pane.appendChild(el);
  document.body.appendChild(pane);

  const warned: string[] = [];
  const realWarn = console.warn.bind(console);
  console.warn = (...a: unknown[]): void => {
    warned.push(String(a[0]));
    realWarn(...a);
  };

  // Both arms derive the cell from the RENDERER, which is what this package's README recommends and
  // the construction under which nothing else can notice the box is gone: the cell stays positive,
  // so #672's precondition is satisfied and #680's `cellHeight > 0` guard passes. The ONLY
  // difference between them is whether the consumer says so.
  const geomOf = (): CellGeometry | undefined => {
    const r = el.getBoundingClientRect();
    // `silent` is the pre-#819 recipe, kept as this probe's control: it answers a geometry for a box
    // that is not there, and must still show the defect.
    if (shape === "declares" && (r.width <= 0 || r.height <= 0)) return undefined;
    return { originX: r.left, originY: r.top, cellWidth: cw, cellHeight: ch, cols: armCols, rows: armRows };
  };

  const armPort = new StubSelectionPort();
  let scrollCalls = 0;
  let scrollLines = 0;
  const ctl = new SelectionController(armPort, geomOf, {
    getRows: () => armRows,
    onScroll: (lines) => {
      scrollCalls++;
      scrollLines += lines;
    },
  });
  const onDown = (e: globalThis.MouseEvent): void => ctl.mouseDown(e, e.detail || 1);
  const onMove = (e: globalThis.MouseEvent): void => ctl.mouseMove(e);
  el.addEventListener("mousedown", onDown);
  window.addEventListener("mousemove", onMove);

  const step = (): OriginDragStep => {
    const extendCalls = armPort.calls.filter((c) => c.kind === "extend");
    const last = extendCalls[extendCalls.length - 1];
    const g = geomOf();
    return {
      extend: last && last.kind === "extend" ? { row: last.row, col: last.col, side: last.side } : null,
      calls: extendCalls.length,
      scrollCalls,
      scrollLines,
      warned: warned.slice(),
      geom: g
        ? { originX: g.originX, originY: g.originY, cellWidth: g.cellWidth, cellHeight: g.cellHeight }
        : null,
    };
  };

  const downX = Math.round(paneLeft + 2.5 * cw);
  const downY = Math.round(paneTop + 2.5 * ch);
  const moveX = Math.round(paneLeft + 10.5 * cw);
  const viewportH = armRows * ch;
  const moveY = Math.round(viewportH + paneTop / 2);
  const windowExists = moveY > viewportH && moveY < paneTop + viewportH;
  const move = (): void => {
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: moveX, clientY: moveY, buttons: 1, bubbles: true }));
  };

  const boxWasVisible = el.getBoundingClientRect().width > 0;
  el.dispatchEvent(
    new MouseEvent("mousedown", { clientX: downX, clientY: downY, button: 0, detail: 1, bubbles: true, cancelable: true }),
  );
  const pressBegan = armPort.calls.some((c) => c.kind === "begin");

  move();
  const before = step();

  // The route the README documents and #801 made supported: `display: none` on an ANCESTOR, so the
  // element's own style is untouched and nothing the widget does can un-hide it.
  pane.style.display = "none";
  move();
  const hidden = step();

  // A timer drives this while the button is down (`Terminal` at 50ms since #902).
  ctl.tick();
  ctl.tick();
  ctl.tick();
  const ticked = step();

  pane.style.display = "";
  move();
  const shown = step();

  window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  el.removeEventListener("mousedown", onDown);
  window.removeEventListener("mousemove", onMove);
  pane.remove();
  console.warn = realWarn;
  return { boxWasVisible, pressBegan, windowExists, before, hidden, ticked, shown };
}

/** What one press did on the page's real widget: pointer reports sent, selections begun, and whether
 * an ancestor of the widget's element still saw the press. */
interface PressOutcome {
  reports: number;
  selections: number;
  ancestorSaw: number;
}
interface ThumbPressProbe {
  /** A press on a scrollbar thumb mounted inside the widget's element. */
  thumb: PressOutcome;
  /** A press on that scrollbar's track, beside the thumb. */
  track: PressOutcome;
  /** Pointer reports from buttonless motion over the track, and over the grid (the control). */
  trackHoverReports: number;
  gridHoverReports: number;
  /** The same press on the grid beside it — the control: it must do something, or `thumb` proves nothing. */
  grid: PressOutcome;
}
/**
 * #902: a scrollbar mounted INSIDE the widget's element (PenTerm's arrangement; the page's own bar is
 * on `body`, so it cannot show this) must keep its thumb's press to itself. The press goes through the
 * page's real `Terminal`, under whatever App mouse mode is current.
 */
window.__thumbPressProbe = (): ThumbPressProbe => {
  const probeBar = new Scrollbar(termContainer, { onScroll: () => {} });
  probeBar.update({ displayOffset: 0, scrollbackLen: 100, rows: ROWS });
  const track = termContainer.lastElementChild as HTMLElement;
  const thumb = track.firstElementChild as HTMLElement;
  // The thumb covers the top of the track when scrolled to the bottom; this leaves a track strip above.
  probeBar.update({ displayOffset: 100, scrollbackLen: 100, rows: ROWS });
  let ancestor = 0;
  const onAncestor = (): void => void ancestor++;
  document.body.addEventListener("mousedown", onAncestor);
  const press = (target: HTMLElement, x: number, y: number): PressOutcome => {
    const reports = mouseIntentCount;
    const selections = selectionBeginCount;
    const saw = ancestor;
    const at = { clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true };
    target.dispatchEvent(new MouseEvent("mousedown", { ...at, buttons: 1, detail: 1 }));
    window.dispatchEvent(new MouseEvent("mouseup", { ...at, buttons: 0 }));
    return {
      reports: mouseIntentCount - reports,
      selections: selectionBeginCount - selections,
      ancestorSaw: ancestor - saw,
    };
  };
  const t = thumb.getBoundingClientRect();
  const thumbOutcome = press(thumb, t.left + t.width / 2, t.top + t.height / 2);
  const k = track.getBoundingClientRect();
  const trackOutcome = press(track, k.left + k.width / 2, k.bottom - 4);
  const c = canvas.getBoundingClientRect();
  const gridOutcome = press(canvas, c.left + 20, c.top + 20);
  const hover = (target: HTMLElement, x: number, y: number): number => {
    const reports = mouseIntentCount;
    target.dispatchEvent(new MouseEvent("mousemove", { clientX: x, clientY: y, buttons: 0, bubbles: true }));
    return mouseIntentCount - reports;
  };
  const trackHoverReports = hover(track, k.left + k.width / 2, k.bottom - 4);
  const gridHoverReports = hover(canvas, c.left + 20, c.top + 20);
  document.body.removeEventListener("mousedown", onAncestor);
  track.remove();
  return { thumb: thumbOutcome, track: trackOutcome, grid: gridOutcome, trackHoverReports, gridHoverReports };
};

window.__geometryOriginProbe = (): { silent: OriginDragArm; declares: OriginDragArm } => {
  // The pre-#819 recipe FIRST, as this probe's own control: it must still show the defect, or a
  // clean `declares` arm proves only that the probe stopped looking.
  const silent = runOriginArm("silent");
  const declares = runOriginArm("declares");
  return { silent, declares };
};

window.__setDpr = (dpr: number): void => {
  renderer.setDevicePixelRatio(dpr);
};

/**
 * #339, re-homed by #773 — ask for a grid the drawing buffer provably cannot hold and report what
 * the widget adopted.
 *
 * WebGL is free to grant a smaller buffer than asked for. Until renderer 0.15.0 the renderer read
 * that back and shrank the *grid*, so `terminalSize()` was "the grid actually adopted". It clamps
 * only the **surface** now — a buffer belongs to no grid — so the read-back moved into the widget's
 * own fit path, and this is the only thing that exercises it. Without the read-back nothing errors:
 * the grid keeps the columns it asked for and the cells past the buffer's edge are clipped by the
 * scissor, drawn nowhere, while `terminalSize()` still counts them.
 *
 * Restores the page's real fit before returning, so the tests after this one are unaffected.
 */
window.__oversizeProbe = (cssWidth: number): OversizeProbe => {
  const gl = canvas.getContext("webgl2")!;
  const dpr = window.devicePixelRatio || 1;
  const askedCols = Math.floor(cssWidth / (renderer.cellSize().width / dpr));
  renderer.resize(cssWidth, window.innerHeight);
  const ts = renderer.terminalSize();
  const out: OversizeProbe = {
    askedCols,
    cols: ts.cols,
    rows: ts.rows,
    cellW: renderer.cellSize().width,
    bufW: gl.drawingBufferWidth,
    appliedW: parseFloat(canvas.style.width),
    dpr,
    maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
  };
  fit();
  render();
  return out;
};

window.__fitProbe = (): FitProbe => {
  const dpr = window.devicePixelRatio || 1;
  const cell = renderer.cellSize();
  const ts = renderer.terminalSize();
  return {
    dpr,
    cssCellW: cell.width / dpr,
    cssCellH: cell.height / dpr,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    cols: ts.cols,
    rows: ts.rows,
    demoCols: COLS,
    demoRows: ROWS,
  };
};

/**
 * #632 — move the cell to an absolute line height, following the consumer contract (setter, then
 * `fit()`, then `render()`). Absolute rather than a toggle, so an e2e does not depend on the state
 * `?lineHeight=` happened to boot this page in — the same reason `__spacingProbe` spells the
 * obligation out instead of clicking the buttons.
 */
window.__setLineHeight = (lh: number): void => {
  demoLineHeight = lh;
  renderer.setLineHeight(lh);
  fit();
  render();
  lineHeightBtn.textContent = `Line height: ${demoLineHeight}`;
};

window.__disposeProbe = async (): Promise<DisposeProbe> => {
  // #606: after `Terminal.dispose()` nothing the widget started may still reach the renderer. The
  // unit tests prove the *call* happens against a fake; only here can the consequence be observed —
  // the renderer's rAF loop is real, it is what repaints the canvas, and `JustermRenderer`'s
  // constructor is private, so vitest cannot reach any of it.
  //
  // Counted, not sampled for colour: a turn in which the loop presented reads as a real pixel, and a
  // turn in which it did not reads black (no `preserveDrawingBuffer`). So "presents per second" is
  // directly observable, and the claim under test — *zero* after dispose — is the one number that
  // cannot be faked by a lucky sample. Technique carried over from #576's blink probe.
  const gl = canvas.getContext("webgl2")!;
  const { width: cw, height: ch } = renderer.cellSize();
  const NO_PRESENT = "rgb(0,0,0)";
  const countPresents = async (ms: number): Promise<number> => {
    let n = 0;
    const deadline = performance.now() + ms;
    while (performance.now() < deadline) {
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      const x = Math.round(CURSOR_COL * cw) + 2;
      const y = gl.drawingBufferHeight - 1 - (Math.round(CURSOR_ROW * ch) + 2);
      const px = new Uint8Array(4);
      gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      if (`rgb(${px[0]},${px[1]},${px[2]})` !== NO_PRESENT) n++;
    }
    return n;
  };

  // The demo's own 300ms timer presents frames too, and a frame is not what this measures — stop it
  // so every present counted below came from the loop the widget started. (#576 learned this the
  // hard way: with the timer running, a disabled loop still looked alive.)
  window.clearInterval(appendTimer);
  cursorBlink = true; // the application asks to blink → the loop has something to flip
  render();
  renderer.restartCursorBlink();

  const beforeDispose = await countPresents(1500);
  // Geometry answers while the widget is alive — the control for the check below, so "it threw"
  // cannot be satisfied by a widget that was already broken.
  const geometryBeforeDispose = (() => {
    try { return renderer.cellSize().width > 0; } catch { return false; }
  })();
  term.dispose();
  const afterDispose = await countPresents(1500);
  // #773 follow-up: dispose hands the grid back, so every per-grid path throws afterwards. This is
  // the only thing observable from outside that says the grid was released — WebGL exposes no
  // memory query — and the renderer's own `per-config-atlas.html` is what proves that releasing
  // the last grid on a configuration deletes its atlas.
  const geometryAfterDispose = (() => {
    try { renderer.cellSize(); return true; } catch { return false; }
  })();
  // …and dispose stays idempotent, which `removeGrid` is not on its own.
  let secondDisposeThrew = false;
  try { term.dispose(); } catch { secondDisposeThrew = true; }

  // Deliberately not restored: the widget is disposed and this page is done. Playwright navigates
  // fresh per test, so nothing leaks to the next one.
  return {
    beforeDispose,
    afterDispose,
    geometryBeforeDispose,
    geometryAfterDispose,
    secondDisposeThrew,
  };
};

window.__contextLossProbe = async (): Promise<ContextLossProbe> => {
  // #579: the widget's half of #269/#327. The unit tests prove the relay's rules against a fake;
  // only here is there a context the browser can actually take away, a deadline that actually
  // elapses, and a callback that actually arrives from wasm.
  const gl = canvas.getContext("webgl2")!;
  const ext = gl.getExtension("WEBGL_lose_context");
  if (!ext) throw new Error("WEBGL_lose_context unavailable — this probe cannot run");

  // The demo's own timer presents frames; stop it so `presentsAfterRestore` counts repaints caused
  // by the restore rather than by the clock (#606's probe learned this).
  window.clearInterval(appendTimer);

  let calls = 0;
  renderer.setOnContextLoss(() => {
    calls++;
  });
  // Short enough to fit in a test, long enough that the restore below wins the race. Also the only
  // way this probe demonstrates the setter at all: at the renderer's 3000 ms default, "past the
  // deadline" costs three seconds per phase.
  const DEADLINE = 150;
  renderer.setContextRestoreTimeout(DEADLINE);

  // Every await here is on a browser event that is *permitted* not to arrive — `webglcontextrestored`
  // most of all ("may later fire" is the whole difficulty this territory is about). So each one names
  // itself on expiry: a probe that hangs tells you only that something did, and the phase it died in
  // is the entire diagnosis.
  const once = (event: string, budget = 5000): Promise<void> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`#579 probe: no ${event} within ${budget}ms`)), budget);
      canvas.addEventListener(
        event,
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  // A macrotask yield between a loss and its `restoreContext()`. Not optional and not a settling
  // fudge: without it Chromium never fires `webglcontextrestored` at all — measured here, the probe
  // hung on that event until this was added. The renderer's own GL proofs do the same at every
  // restore (`justerm-renderer/demo/context-loss-race.html`, `yieldTask`), which is where it is from.
  const yieldTask = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  // ── the race window ────────────────────────────────────────────────────────────────────────
  // Read BOTH answers with no `await` between the call and the reads: the point is the instant in
  // which they disagree, and awaiting `webglcontextlost` first is exactly how #639's proof missed
  // the window it was written for.
  const lostEvent = once("webglcontextlost");
  ext.loseContext();
  const raceWindow = { glSaysLost: gl.isContextLost(), widgetSaysLost: renderer.isContextLost() };

  await lostEvent;
  const reportedAfterEvent = renderer.isContextLost();
  const overdueBeforeDeadline = renderer.isRestoreOverdue();

  // ── a loss that comes back in time ─────────────────────────────────────────────────────────
  await yieldTask();
  const restoredEvent = once("webglcontextrestored");
  ext.restoreContext();
  await restoredEvent;
  const lostAfterRestore = renderer.isContextLost();

  // Count presents the way #606's probe does: with no `preserveDrawingBuffer`, a turn in which the
  // renderer presented reads as a real pixel and one in which it did not reads black. The first
  // `render()` is what runs the deferred rebuild — `restore()` lives inside `render`, not in the
  // restored listener — so the repaint is a consequence of driving it, not of the event.
  const NO_PRESENT = "rgb(0,0,0)";
  const { width: cw, height: ch } = renderer.cellSize();
  let presentsAfterRestore = 0;
  const untilDeadlinePassed = performance.now() + DEADLINE * 2;
  while (performance.now() < untilDeadlinePassed) {
    await new Promise<void>((r) => requestAnimationFrame(() => r()));
    render();
    const px = new Uint8Array(4);
    const x = Math.round(CURSOR_COL * cw) + 2;
    const y = gl.drawingBufferHeight - 1 - (Math.round(CURSOR_ROW * ch) + 2);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    if (`rgb(${px[0]},${px[1]},${px[2]})` !== NO_PRESENT) presentsAfterRestore++;
  }
  // The stale deadline from the first loss has now had twice its grace period to misfire. It must
  // not have: the renderer stamps each deadline with the loss it belongs to (`loss_epoch`).
  const restoreCallbacks = calls;

  // ── a loss that stays lost ─────────────────────────────────────────────────────────────────
  const secondLost = once("webglcontextlost");
  ext.loseContext();
  await secondLost;
  await wait(DEADLINE * 2);
  const overdueCallbacks = calls;
  const overdueFlag = renderer.isRestoreOverdue();
  await wait(DEADLINE * 2);
  const overdueCallbacksLater = calls;

  // ── after the widget has ended ─────────────────────────────────────────────────────────────
  // Restore first, so the next loss is a genuinely new episode with its own deadline rather than a
  // continuation of one already notified (which would pass for the wrong reason — the renderer
  // notifies at most once per loss regardless of who is listening).
  await yieldTask();
  const backAgain = once("webglcontextrestored");
  ext.restoreContext();
  await backAgain;
  render();

  const before = calls;
  term.dispose();
  const thirdLost = once("webglcontextlost");
  ext.loseContext();
  await thirdLost;
  await wait(DEADLINE * 3);
  const callbacksAfterDispose = calls - before;
  const reportsLostAfterDispose = renderer.isContextLost();

  // Deliberately not restored: the widget is disposed and this page is done (as `__disposeProbe`).
  return {
    raceWindow,
    reportedAfterEvent,
    overdueBeforeDeadline,
    restoreCallbacks,
    lostAfterRestore,
    presentsAfterRestore,
    overdueCallbacks,
    overdueCallbacksLater,
    overdueFlag,
    callbacksAfterDispose,
    reportsLostAfterDispose,
  };
};

window.__aboveTopProbe = async (): Promise<AboveTopProbe> => {

  // #461: a multi-row decoration whose marker sits ABOVE the viewport top must paint the rows
  // of it that are still visible, not vanish. Drive it for real: shift the marker's absolute
  // line up by 2 with height 5, so it spans viewport rows -2..2 and rows 0..2 are on screen.
  const gl = canvas.getContext("webgl2")!;
  const { width: cw, height: ch } = renderer.cellSize();
  const sample = (row: number, col: number): string => {
    const x = Math.round(col * cw) + 2;
    const y = gl.drawingBufferHeight - 1 - (Math.round(row * ch) + 2);
    const px = new Uint8Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return `rgb(${px[0]},${px[1]},${px[2]})`;
  };
  if (lineDecoration) {
    lineDecoration.dispose();
    lineDecoration = undefined;
    decorationBuffer = undefined;
    decoBtn.textContent = "Decorate line: OFF";
  }
  render();
  const baseline = sample(0, 0);

  decorationBuffer = altScreen ? "alt" : "primary";
  decoAbsLine = viewTop() - 2; // #480/#461: absolute line = viewport row -2 (2 above the top)
  lineDecoration = decorations.register({
    markerId: DECO_MARKER_ID,
    x: 0,
    width: COLS,
    height: 5,
    layer: "bottom",
    bg: 0x008f00,
  });
  // #490 — two constraints meet here and the order is the only one that satisfies both.
  // The marker index answers a *pull*, so the anchor this probe just moved is a microtask
  // away: the first `render()` is what issues that pull, and drawing again after it lands
  // is what puts the decoration on screen. But the read must stay in the SAME turn as its
  // draw — this canvas has no `preserveDrawingBuffer`, so a sample taken in a later task
  // reads a presented (black) buffer. Hence: draw (issues the pull), await (it lands),
  // draw again, sample.
  render();
  await new Promise((r) => setTimeout(r, 0));
  render();
  const rows = [sample(0, 0), sample(1, 0), sample(2, 0), sample(3, 0)];
  lineDecoration.dispose();
  lineDecoration = undefined;
  decorationBuffer = undefined;
  render();
  return { baseline, rows };
};
window.__rulerAnchorProbe = async (): Promise<RulerAnchorProbe> => {

  // #480: the decoration's absolute buffer line (index → ruler mark) must be invariant under
  // scroll; only its viewport row moves. The seeded demo has no scrollback, so force some, decorate
  // at the current view, and read the frame the demo emits at two scroll offsets. Demo state is
  // restored afterwards so the visible UI is unchanged.
  const savedLen = log.length;
  const savedOffset = displayOffset;
  if (lineDecoration) {
    lineDecoration.dispose();
    lineDecoration = undefined;
    decorationBuffer = undefined;
    decoBtn.textContent = "Decorate line: OFF";
  }
  const scrolledBy = 3;
  while (maxOffset() < scrolledBy) log.push(`ruler-anchor pad ${log.length}`);

  displayOffset = 0;
  decorationBuffer = "primary";
  decoAbsLine = viewTop() + DECO_ROW; // anchor to the buffer line under row DECO_ROW at offset 0
  lineDecoration = decorations.register({
    markerId: DECO_MARKER_ID,
    x: 0,
    width: COLS,
    layer: "bottom",
    bg: 0x008f00,
    overviewRulerOptions: { color: 0xff8800 },
  });
  const rowOf = (mp: number[]): number => {
    for (let i = 0; i + 5 <= mp.length; i += 5) if (mp[i] === DECO_MARKER_ID) return mp[i + 1]!;
    return Number.NaN; // omitted → off-viewport
  };
  // #490: the absolute line comes from the pulled index now — the wire group this used to
  // read left in v16. Same property, one layer over: the mark must stay on its buffer line
  // while the viewport moves under it.
  //
  // The index answers a **pull**, and `sync` is what starts one — so reading `lineOf` in the
  // same synchronous turn as the `sync` that started it always answers `undefined`. The first
  // version of this probe did exactly that behind one `setTimeout(0)` taken *before* the first
  // frame, on the assumption that registering the decoration had already triggered a pull. It
  // has not: nothing renders on `register`, so the epoch had not moved yet and there was no
  // flight to wait for. Both reads returned `NaN`, and `expect(NaN).toBe(NaN)` is *true*
  // (`Object.is`), so the test passed while measuring nothing.
  //
  // So drive the round trip explicitly: emit a frame, let the answer land, and look again.
  const read = async (): Promise<{ line: number; row: number }> => {
    let f = viewportFrame();
    for (let i = 0; i < 20; i++) {
      markerIndex.sync(f);
      const line = markerIndex.lineOf(DECO_MARKER_ID);
      if (line !== undefined) return { line, row: rowOf(f.markerPositions as number[]) };
      await new Promise((r) => setTimeout(r, 0));
      f = viewportFrame();
    }
    // Bounded, and it reports the failure rather than hanging — a `NaN` here means the pull
    // never landed, which the e2e asserts against explicitly.
    return { line: Number.NaN, row: rowOf(f.markerPositions as number[]) };
  };
  const a = await read();
  displayOffset = scrolledBy; // scroll up by `scrolledBy` rows → the buffer line sits that much lower
  const b = await read();

  lineDecoration.dispose();
  lineDecoration = undefined;
  decorationBuffer = undefined;
  log.length = savedLen;
  displayOffset = savedOffset;
  render();
  return { line0: a.line, lineScrolled: b.line, row0: a.row, rowScrolled: b.row, scrolledBy };
};
window.__rulerLayerProbe = async (): Promise<RulerLayerProbe> => {
  // #498: a `full`-width ruler mark must paint ABOVE the gutter ones. The registry orders the array;
  // `scrollbar.setMarks` turns that into DOM order; CSS then paints later same-z-index siblings on
  // top. A unit test can only see the array, so read the real DOM the demo built (vitest runs in a
  // `node` environment, so this link has no unit-level home at all).
  if (lineDecoration) {
    lineDecoration.dispose();
    lineDecoration = undefined;
    decorationBuffer = undefined;
    decoBtn.textContent = "Decorate line: OFF";
  }
  // The scrollbar hides itself with no scrollback (`scrollbarMetrics.visible`), and a hidden track
  // lays its marks out at zero size — which would make any geometric claim about them vacuous.
  // Force some scrollback first, exactly as the #480 ruler-anchor probe does, and restore after.
  const savedLen = log.length;
  const savedOffset = displayOffset;
  while (maxOffset() < 3) log.push(`ruler-layer pad ${log.length}`);
  const [a, b] = PRECEDENCE_MARKER_IDS;
  precedenceLine = viewTop() + DECO_ROW;
  // Registered full-FIRST, gutter-SECOND: registration order alone would put the gutter mark last.
  const full = decorations.register({
    markerId: a,
    overviewRulerOptions: { color: 0xaa0000 },
  });
  const gutter = decorations.register({
    markerId: b,
    overviewRulerOptions: { color: 0x00aa00, position: "left" },
  });
  render();
  // #490: the marker index answers a *pull*, so the anchors this probe just created are
  // one microtask away. Awaiting a macrotask lets the pull land and `onUpdated` redraw
  // before the measurement — a synchronous read here would measure an empty ruler and
  // call it a defect.
  //
  // The sentence that used to close this comment — *"`page.evaluate` awaits a returned promise, so
  // the specs are unchanged"* — was true and is now a trap (#731). It reads as a licence to write
  // an async probe and let a spec `await page.evaluate(() => probe())`, which is the shape that
  // produced a CI failure reported as a navigation that never happened. A spec reads this through
  // `readAsyncProbe`, and `test/e2e-async-probe-shape.test.ts` fails if one does not.
  await new Promise((r) => setTimeout(r, 0));
  // `track` is private to Scrollbar; the demo reaches it to observe what it built (TS `private` is
  // compile-time only). The mark elements are the ones the scrollbar paints through.
  const track = (bar as unknown as { track: HTMLDivElement }).track;
  // Select by the marker attribute `setMarks` stamps, not by an incidental style: any future
  // non-interactive child of the track would join a `pointer-events` filter.
  const marks = [...track.querySelectorAll<HTMLElement>("[data-ruler-mark]")].map((el) => {
    const r = el.getBoundingClientRect();
    return { background: el.style.background, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  });
  // #500 §3: measured while the marks are still live, and from the SAME geometry the projection
  // divided by (`maxOffset()` is this demo's `scrollbackLen`), so the expected centre is derived
  // from the projection's input rather than from the element the assertion is about.
  const trackRect = track.getBoundingClientRect();
  const trackInfo = {
    top: trackRect.top,
    height: trackRect.height,
    overflow: getComputedStyle(track).overflow,
  };
  const ratio = precedenceLine! / (maxOffset() + ROWS);
  full.dispose();
  gutter.dispose();
  precedenceLine = undefined;
  log.length = savedLen;
  displayOffset = savedOffset;
  render();
  return { marks, track: trackInfo, ratio };
};
// #440: the search source reaching the real track, and the join's order surviving the trip. The
// sibling probe above proves the DECORATION source only — it runs no query — so without this the
// second source has array-level unit tests and no browser proof at all, which is the shape
// `composeRulerMarks`' own doc-comment argues is unacceptable for the ordering rule.
window.__searchRulerProbe = async (): Promise<SearchRulerProbe> => {
  if (lineDecoration) {
    lineDecoration.dispose();
    lineDecoration = undefined;
    decorationBuffer = undefined;
    decoBtn.textContent = "Decorate line: OFF";
  }
  // A hidden track lays its marks out at zero size, which makes any claim about them vacuous.
  const savedLen = log.length;
  const savedOffset = displayOffset;
  while (maxOffset() < 3) log.push(`search-ruler pad ${log.length}`);
  const [a, b] = PRECEDENCE_MARKER_IDS;
  precedenceLine = viewTop() + DECO_ROW;
  // Registered full-FIRST, gutter-SECOND, and the search marks arrive LAST of all three sources —
  // so DOM order can only come out right if the join re-partitions by class rather than appending.
  const full = decorations.register({ markerId: a, overviewRulerOptions: { color: 0xaa0000 } });
  const gutter = decorations.register({
    markerId: b,
    overviewRulerOptions: { color: 0x00aa00, position: "left" },
  });
  await search.search("select"); // a real hand-over through the port, not a synthesised set
  render();
  // #490: the marker index answers a pull, so the anchors just created are one microtask away.
  await new Promise((r) => setTimeout(r, 0));
  render();
  const track = (bar as unknown as { track: HTMLDivElement }).track;
  const els = [...track.querySelectorAll<HTMLElement>("[data-ruler-mark]")];
  const decorationCenter = "rgb(0, 170, 0)";
  const decorationFull = "rgb(170, 0, 0)";
  const backgrounds = els.map((el) => el.style.background);
  const searchMarkCount = backgrounds.filter(
    (bg) => bg !== decorationCenter && bg !== decorationFull,
  ).length;
  // #440: the pool is reused across calls, so drive the two transitions that reuse makes reachable
  // and re-creation did not. Done here rather than in a unit test because vitest runs in a `node`
  // environment and neither claim exists without a layout engine.
  bar.setMarks([{ topRatio: 0.5, color: 0x123456, position: "full" }]);
  bar.setMarks([{ topRatio: 0.5, color: 0x123456, position: "left" }]);
  const reusedEl = track.querySelector<HTMLElement>("[data-ruler-mark]")!;
  const reusedAsLeft = {
    left: reusedEl.style.left,
    right: reusedEl.style.right,
    width: reusedEl.style.width,
  };
  bar.setMarks([]);
  const afterEmpty = track.querySelectorAll("[data-ruler-mark]").length;
  search.clear();
  full.dispose();
  gutter.dispose();
  precedenceLine = undefined;
  log.length = savedLen;
  displayOffset = savedOffset;
  render();
  return { backgrounds, searchMarkCount, decorationCenter, decorationFull, reusedAsLeft, afterEmpty };
};
window.__precedenceProbe = (): PrecedenceProbe => {
  // #458: precedence between decorations on DIFFERENT markers is REGISTRATION order — the last
  // registered wins. A projection unit test only sees the emitted rect order; this drives the real
  // wasm renderer and reads the pixel, so it also proves the renderer resolves per-property
  // last-in-wire-order (#452) the way the projection assumes.
  const gl = canvas.getContext("webgl2")!;
  const { width: cw, height: ch } = renderer.cellSize(); // device px
  const sample = (): string => {
    // Read the cell's own corner, away from glyph ink, in the SAME synchronous turn as the draw
    // (no preserveDrawingBuffer — a later read races the present and returns black).
    const x = Math.round(1 * cw) + 2;
    const y = gl.drawingBufferHeight - 1 - (Math.round(DECO_ROW * ch) + 2);
    const px = new Uint8Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return `rgb(${px[0]},${px[1]},${px[2]})`;
  };
  // Clear any live demo decoration so the baseline is genuinely undecorated.
  if (lineDecoration) {
    lineDecoration.dispose();
    lineDecoration = undefined;
    decorationBuffer = undefined;
    decoBtn.textContent = "Decorate line: OFF";
  }
  render();
  const baseline = sample();

  const [first, second] = PRECEDENCE_MARKER_IDS; // the order the frame emits them ("core order")
  const RED = 0x99_00_00;
  const BLUE = 0x00_00_99;
  precedenceLine = viewTop() + DECO_ROW; // both anchors on one line → both cover the same cell
  // Each scenario registers from scratch, so registration order is exactly what it says.
  const run = (regs: { markerId: number; bg: number }[]): string => {
    const live = regs.map((r) =>
      decorations.register({ markerId: r.markerId, x: 0, width: COLS, layer: "bottom", bg: r.bg }),
    );
    render();
    const rgb = sample();
    for (const d of live) d.dispose();
    return rgb;
  };
  const firstMarkerOnly = run([{ markerId: first, bg: RED }]);
  const secondMarkerOnly = run([{ markerId: second, bg: BLUE }]);
  // Register the SECOND-emitted marker's decoration first: core order says blue wins, registration
  // order says red. (Pre-#458 this returned blue.)
  const bothFirstMarkerRegisteredLast = run([
    { markerId: second, bg: BLUE },
    { markerId: first, bg: RED },
  ]);
  // The mirror: same two markers, opposite registration order → blue must win.
  const bothSecondMarkerRegisteredLast = run([
    { markerId: first, bg: RED },
    { markerId: second, bg: BLUE },
  ]);

  precedenceLine = undefined;
  render();
  return {
    baseline,
    firstMarkerOnly,
    secondMarkerOnly,
    bothFirstMarkerRegisteredLast,
    bothSecondMarkerRegisteredLast,
  };
};
window.__decorationProbe = (): DecorationProbe => {
  // #457: a right-anchored decoration WIDER than the viewport overflows the left edge.
  // Its raw `left` is negative; the wire carries u32 columns, so an unclipped value
  // wraps and the decoration paints nothing (or, for a negative `right`, the whole
  // row). Register the real thing and read real pixels — the projection unit test
  // cannot see whether anything reached the screen.
  const gl = canvas.getContext("webgl2")!;
  const { width: cw, height: ch } = renderer.cellSize(); // device px
  const sample = (row: number, col: number): string => {
    const x = Math.round(col * cw) + 2;
    // readPixels counts rows from the BOTTOM of the buffer.
    const y = gl.drawingBufferHeight - 1 - (Math.round(row * ch) + 2);
    const px = new Uint8Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return `rgb(${px[0]},${px[1]},${px[2]})`;
  };
  // Draw and read in the SAME synchronous turn (no preserveDrawingBuffer).
  // Clear any live demo decoration first so the baseline is genuinely undecorated —
  // and leave the UI truthful about it rather than pretending to restore it.
  if (lineDecoration) {
    lineDecoration.dispose();
    lineDecoration = undefined;
    decorationBuffer = undefined;
    decoBtn.textContent = "Decorate line: OFF";
  }
  render();
  const baselineLeft = sample(DECO_ROW, 0);
  const baselineRight = sample(DECO_ROW, COLS - 1);

  decoAbsLine = viewTop() + DECO_ROW; // #480: on-viewport at row DECO_ROW
  // Assign to `lineDecoration` (not a local): `decorationOnScreen()` gates the marker
  // onto the frame by it, so a locally-held handle would leave `markerPositions` empty
  // and the registry would project nothing — a false negative that looks exactly like
  // the #457 bug.
  decorationBuffer = altScreen ? "alt" : "primary";
  lineDecoration = decorations.register({
    markerId: DECO_MARKER_ID,
    anchor: "right",
    x: 0,
    width: COLS + 5, // wider than the screen → overflows the LEFT edge
    layer: "bottom",
    bg: 0x008f00,
  });
  render();
  const overflowLeft = sample(DECO_ROW, 0);
  const overflowRight = sample(DECO_ROW, COLS - 1);
  lineDecoration.dispose();
  lineDecoration = undefined;
  decorationBuffer = undefined;
  render();
  return { baselineLeft, baselineRight, overflowLeft, overflowRight };
};
window.__searchProbe = (): SearchProbe => {
  // Draw and read in the SAME synchronous turn: without preserveDrawingBuffer
  // the buffer may be cleared after present, so a readPixels in a later task
  // races (transparent black). The #420 theme sample reads right after its own
  // render for the same reason.
  renderer.render();
  const gl = canvas.getContext("webgl2")!;
  const { width: cw, height: ch } = renderer.cellSize(); // device px
  const sample = (row: number, col: number): string => {
    const x = Math.round(col * cw) + 2;
    // readPixels counts rows from the BOTTOM of the buffer.
    const y = gl.drawingBufferHeight - 1 - (Math.round(row * ch) + 2);
    const px = new Uint8Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return `rgb(${px[0]},${px[1]},${px[2]})`;
  };
  const top = viewTop();
  const active = searchEngine.activeMatchSpans(top, ROWS);
  const all = searchEngine.matchSpans(top, ROWS);
  // The active match is also present in matchSpans (the ranking, not exclusion,
  // resolves the overlap) — skip it to find a plain-match cell to compare.
  let other: number[] | undefined;
  for (let i = 0; i + 2 < all.length; i += 3) {
    if (all[i] !== active[0] || all[i + 1] !== active[1]) {
      other = [all[i]!, all[i + 1]!, all[i + 2]!];
      break;
    }
  }
  return {
    active: active.length >= 3 ? sample(active[0]!, active[1]!) : null,
    other: other ? sample(other[0]!, other[1]!) : null,
    activeSpan: active,
    matchSpans: all,
    selectionSpans: engine.range(),
  };
};

// --- S10 wiring moved into the widget (#934): `links` on the Terminal options above. ---

// Append a line every 300ms; follow the bottom only when not scrolled up. Each
// append is "output" — search re-highlights (debounced) and links re-detect.
let next = 0;
function appendTick(): void {
  log.push(`row ${next++} — select · find=Ctrl-F · link: https://github.com/kihyun1998/justerm`);
  // #637: when drift is on, the SAME unsolicited tick that appends output also moves the cursor, so
  // the widget's cell cache is invalidated and `positionTextarea` writes the anchor mid-composition.
  if (cursorDrift) driftRow = (driftRow + 1) % ROWS;
  search.onFrame();
  // The LABEL only. `updateCount` is the announcing wrapper, and calling it here spoke a new
  // "x of y" into the polite live region on every 300ms tick with the box open and nobody
  // touching it — the exact SR spam #161's gate and #439's user-driven cadence exist to prevent,
  // and the opposite of what both of their comments claim happens. The tick's call predates the
  // announce living inside `updateCount` (#142 before #439).
  updateCountLabel();
  // Real scroll amount: 0 while the screen is still filling, 1 once full (the top
  // line actually scrolls off). Following → emit it; scrolled up → scrollbar only.
  const scrollCount = Math.max(0, log.length - ROWS) - Math.max(0, log.length - 1 - ROWS);
  if (seeding) return; // `__seedRows` presents once, after its last tick
  if (displayOffset === 0) render({ scrollCount });
  else bar.update({ displayOffset, scrollbackLen: maxOffset(), rows: ROWS });
}
/** Set while `__seedRows` runs its ticks: they append, and the one frame comes after the last. */
let seeding = false;
// Named + handle-held so a probe can stop it: this timer *presents a frame* three times a second,
// which is invisible to every other probe here (they sample in the same turn as their own draw)
// but silently answers for the blink loop — #576's probe measured the phase alternating with the
// loop's re-pack disabled, because these frames were carrying it.
let appendTimer = window.setInterval(appendTick, 300);
render();
window.__output = (on) => {
  window.clearInterval(appendTimer);
  if (on) appendTimer = window.setInterval(appendTick, 300);
};

/**
 * #818 — run `n` output ticks **synchronously**, the way the 300 ms timer would have, so a test can
 * reach a scrollback state without waiting in wall-clock time for it.
 *
 * The measurement this exists for: two e2e tests poll for `thumbTop >= 50` — enough scrollback that
 * a wheel of 12 lines cannot clamp against the top — against a 25 s budget. On an **idle** machine
 * that state arrives at **19.7 s** (thumb pinned at `0` for the first 8.5 s, then climbing), so the
 * budget was 79 % consumed before any load. A full suite run costs the remaining 5.3 s, and the
 * failure is a *budget exhaustion* that reads as a flake — measured at exactly 25.0 s.
 *
 * Calling the real `appendTick` rather than pushing rows into `log` is the point: it is the same
 * function the timer drives, so the state a test starts from is the state 65 ticks produce, not an
 * approximation of it. Raising the budget instead would have moved the cliff rather than removed
 * it, and this repo's gate rule refuses a threshold moved to make a run green.
 *
 * The ticks append without presenting; one full frame follows the last of them
 * (`docs/map/territory/browser-proof-harness.md`).
 */
window.__setScrollOptions = (opts) => term?.setScrollOptions(opts);
window.__setScrollOnUserInput = (enabled) => term?.setScrollOnUserInput(enabled);

window.__seedRows = (n: number): { rows: number; scrollbackLen: number } => {
  seeding = true;
  try {
    for (let i = 0; i < n; i++) appendTick();
  } finally {
    seeding = false;
  }
  if (displayOffset === 0) render();
  else bar.update({ displayOffset, scrollbackLen: maxOffset(), rows: ROWS });
  return { rows: log.length, scrollbackLen: maxOffset() };
};

// #114 S11: auto-fit. On container (viewport) resize, compute the grid from the CSS box +
// the renderer's cell size and drive a debounced resize INTENT — the backend's job is to
// apply Engine::resize + PTY SIGWINCH (here the demo just logs the intent so the fit path
// is observable). The demo's renderer is built with no scrollbar lane, so scrollbarWidth 0 — the
// same value as its `JustermRendererOptions.scrollbarWidth`, which keeps this path and `resize` agreeing.
const readFitInput = (): FitInput => {
  // Measure the VIEWPORT, not the canvas: the JustermRenderer adapter pins the canvas's CSS box to
  // a grid-exact size, so measuring the canvas would feed back its own pinned size and never see the
  // container shrink/grow (the #term box is 100vw/vh, so the viewport IS the available space).
  const dpr = window.devicePixelRatio || 1;
  const cell = renderer.cellSize(); // device px → CSS px per cell (÷ dpr)
  return {
    parentWidth: window.innerWidth,
    parentHeight: window.innerHeight,
    padding: { top: 0, bottom: 0, left: 0, right: 0 },
    cellWidth: cell.width / dpr,
    cellHeight: cell.height / dpr,
    scrollbarWidth: 0,
    // The scrollback LIMIT, not the current history length: this page's log keeps every line.
    scrollback: Number.POSITIVE_INFINITY,
  };
};
const fitPort: ResizePort = {
  resize: (cols, rows) => {
    console.log(`[fit] resize ${cols}x${rows}`);
    // A resize mutates the buffer too (reflow drops engine highlights), so the
    // search re-runs — the same debounced path as output (#429; xterm hooks
    // onResize into its re-find identically). The demo's fake buffer never
    // reflows, so this is convention-modelling here, load-bearing in a real
    // consumer.
    search.onFrame();
  },
};
const fitController = new FitController({ port: fitPort });
// Keep the disposer + controller so a real consumer tears them down on unmount (the
// ResizeObserver + the pending debounce timer). The demo lives for the page lifetime so it
// never calls these, but capturing them models the convention — and Terminal-level fit
// ownership (who calls disposeFit + fitController.dispose) lands with the widget integration
// in S16 (#133), which this demo wiring stands in for.
// Observe the document element (tracks the viewport), not the canvas — the adapter pins the
// canvas size, so a canvas ResizeObserver would never fire on a viewport change.
const disposeFit = observeResize(document.documentElement, readFitInput, fitController);
void disposeFit;

/** #249 — the composed run drawn into the grid, sampled at the cursor cell. */
interface PreeditProbe {
  /** Ink pixels per cell, eight cells from the cursor, before any composition — the reference. */
  idle: number[];
  /** The same eight cells with a three-syllable Korean composition open. */
  composing: number[];
  /** After the composition ends: back to idle, and NOT still showing the run. */
  ended: number[];
  /** The hidden textarea's anchor at each step — it must ride the run's end (#249 D4). */
  anchorIdle: string;
  anchorComposing: string;
  anchorEnded: string;
  /** The same cells after a settling `compositionupdate` carrying UNCHANGED data — a real IME emits
   * one per syllable (measured, #249). Must equal `composing`. */
  unchangedUpdate: number[];
}

window.__preeditProbe = (): PreeditProbe => {
  // Every sample renders FIRST and reads in the same turn: the context has no
  // `preserveDrawingBuffer`, so a read after the browser presents returns a cleared buffer and the
  // diff reads as "everything changed" (#249 measured exactly that before this probe existed).
  const gl = canvas.getContext("webgl2")!;
  const { width: cw, height: ch } = renderer.cellSize();
  const ta = document.querySelector("textarea")!;
  // Eight cells from the cursor: three Korean syllables are six, so the sample also shows that the
  // run STOPS — a probe that only covered the run could not tell a preedit from a repaint.
  //
  // Per CELL, not per row. A single scanline through the middle of a Hangul syllable can miss every
  // stroke: sampling one row read 글 and 날 as blank while both were drawn, and the first version of
  // this probe reported it as "only one syllable rendered" (#249). A glyph is a 2-D thing and only a
  // 2-D sample can say whether it is there.
  const strip = (): number[] => {
    render();
    const cells: number[] = [];
    for (let c = 0; c < 8; c++) {
      const px = new Uint8Array(4 * Math.round(cw) * Math.round(ch));
      const y = gl.drawingBufferHeight - 1 - Math.round((CURSOR_ROW + 1) * ch) + 1;
      gl.readPixels(Math.round((CURSOR_COL + c) * cw), y, Math.round(cw), Math.round(ch), gl.RGBA, gl.UNSIGNED_BYTE, px);
      let ink = 0;
      for (let i = 0; i < px.length; i += 4) {
        const r = px[i] ?? 0;
        const g = px[i + 1] ?? 0;
        const b = px[i + 2] ?? 0;
        if (r > 60 || g > 60 || b > 60) ink++;
      }
      cells.push(ink);
    }
    return cells;
  };
  const anchor = (): string => `${ta.style.left},${ta.style.top}`;

  const idle = strip();
  const anchorIdle = anchor();
  ta.dispatchEvent(new CompositionEvent("compositionstart"));
  ta.dispatchEvent(new CompositionEvent("compositionupdate", { data: "한글날" }));
  const composing = strip();
  const anchorComposing = anchor();
  ta.dispatchEvent(new CompositionEvent("compositionupdate", { data: "한글날" }));
  const unchangedUpdate = strip();
  ta.dispatchEvent(new CompositionEvent("compositionend", { data: "한글날" }));
  const ended = strip();
  const anchorEnded = anchor();
  return { idle, composing, ended, anchorIdle, anchorComposing, anchorEnded, unchangedUpdate };
};

/** #911 — where a composition's run is drawn when the PREVIOUS syllable's commit is still in flight. */
interface PreeditOriginProbe {
  /** Ink pixels per cell, eight cells from the cursor, with no composition open — the reference. */
  idle: number[];
  /** One strip per syllable of a CONTINUOUS burst, each read while that syllable's run is open and
   * the previous syllable's commit is still queued behind the deferred read. */
  burst: number[][];
  /** The same reading for a composition started once the burst's commits have drained. */
  settled: number[];
  /** The same reading again, but with a composition that DREW NOTHING (a start and an end with no
   * update) immediately before it — whose own commit is what is in flight. */
  afterAbort: number[];
  /** The same reading for a composition that starts with NOTHING in flight, after the engine's
   * cursor has actually been advanced by one syllable. This is where the prediction gets compared
   * against the thing it predicts: it must land on the same cell `burst[1]` did. */
  echoed: number[];
}

window.__preeditOriginProbe = async (): Promise<PreeditOriginProbe> => {
  // Same per-cell 2-D sampling as `__preeditProbe`, and for the same two reasons: a read after the
  // browser presents returns a cleared buffer, and a single scanline through a Hangul syllable can
  // miss every stroke.
  const gl = canvas.getContext("webgl2")!;
  const { width: cw, height: ch } = renderer.cellSize();
  const ta = document.querySelector("textarea")!;
  const strip = (): number[] => {
    render();
    const cells: number[] = [];
    for (let c = 0; c < 8; c++) {
      const px = new Uint8Array(4 * Math.round(cw) * Math.round(ch));
      const y = gl.drawingBufferHeight - 1 - Math.round((CURSOR_ROW + 1) * ch) + 1;
      gl.readPixels(Math.round((CURSOR_COL + c) * cw), y, Math.round(cw), Math.round(ch), gl.RGBA, gl.UNSIGNED_BYTE, px);
      let ink = 0;
      for (let i = 0; i < px.length; i += 4) {
        const r = px[i] ?? 0;
        const g = px[i + 1] ?? 0;
        const b = px[i + 2] ?? 0;
        if (r > 60 || g > 60 || b > 60) ink++;
      }
      cells.push(ink);
    }
    return cells;
  };
  const syllable = (data: string, value: string): void => {
    ta.dispatchEvent(new CompositionEvent("compositionstart"));
    ta.dispatchEvent(new CompositionEvent("compositionupdate", { data }));
    ta.value = value;
    ta.selectionStart = value.length;
    ta.selectionEnd = value.length;
  };

  const idle = strip();

  // The burst runs in ONE task, with no `await` between the syllables. That is not a shortcut: the
  // committed text leaves on a deferred read (`setTimeout(0)`, #116), and a real IME's
  // `compositionend` and the next `compositionstart` land in the same millisecond (measured,
  // ADR-0028). So the commit is still queued when the next composition starts — which is the
  // condition, and awaiting anything here would drain it and destroy the case under test.
  const burst: number[][] = [];
  let value = "";
  for (const s of ["안", "녕", "하"]) {
    value += s;
    syllable(s, value);
    burst.push(strip());
    ta.dispatchEvent(new CompositionEvent("compositionend", { data: s }));
  }

  // Let every queued commit read run, so the next composition starts with nothing in flight.
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  syllable("안", `${value}안`);
  const settled = strip();
  ta.dispatchEvent(new CompositionEvent("compositionend", { data: "안" }));

  // An IME can open and close a composition without ever emitting an update. Such a composition has
  // no run end of its own, and the one before it may be arbitrarily old — so the latch after it must
  // fall back to the frame stream rather than reach past it. Its own commit read IS in flight here
  // (no `await` between its end and the next start), so the fallback is the only thing producing it.
  await new Promise((r) => setTimeout(r, 0));
  ta.dispatchEvent(new CompositionEvent("compositionstart"));
  ta.dispatchEvent(new CompositionEvent("compositionend", { data: "" }));
  syllable("녕", `${value}안녕`);
  const afterAbort = strip();
  ta.dispatchEvent(new CompositionEvent("compositionend", { data: "녕" }));

  // The premise the whole fix rests on, made falsifiable: the run end is claimed to be where the
  // committed text will leave the ENGINE's cursor. So advance the engine's cursor by exactly one
  // syllable, let it reach the widget as a real frame, and start a composition with nothing in
  // flight — this arm latches from `cursorAnchor`, the OTHER branch, and must agree with the arm
  // that latched from the run end. Without it every reading in this probe comes from the same
  // branch and the prediction is never compared with anything.
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  probeCursorCol = CURSOR_COL + 2;
  render(); // the echo has to REACH the widget as a frame; moving the variable is not the echo
  syllable("안", `${value}안녕안`);
  const echoed = strip();
  ta.dispatchEvent(new CompositionEvent("compositionend", { data: "안" }));
  probeCursorCol = CURSOR_COL;
  render();

  return { idle, burst, settled, afterAbort, echoed };
};

/**
 * #921 — where a composition's run is drawn when the view was scrolled up and the cursor MOVED
 * while it was away.
 *
 * The condition is a product of three things, and the middle one is what the issue's own body
 * left out: the view is away, *the cursor moved meanwhile*, and the first input on the way back
 * is a `compositionstart`. With the cursor stationary the frozen anchor is accidentally right,
 * which is why an excursion alone proves nothing and the control arm below exists.
 *
 * Only e2e can see it, for the same reason as #911's probe: the origin is read out of the drawn
 * run, and the widget has no `wcwidth` to compute it with.
 */
interface ScrolledPreeditProbe {
  /** Ink per cell, eight cells from the cursor, nothing composing, at the bottom. */
  idle: number[];
  /** The same cells with a composition open, begun right after a scroll-up excursion. */
  afterExcursion: number[];
  /** CONTROL — the identical sequence with NO excursion: the cursor moves at the bottom. Isolates
   * the excursion from the cursor motion, which move together in the arm above. */
  noExcursion: number[];
  /** The same sequence WITH an excursion but with the cursor stationary throughout. The freeze is
   * invisible here, because the cell it froze at is still the right one — which is the third
   * condition the issue's body omitted, and the reason the two arms above are not enough. */
  excursionNoMotion: number[];
  /** PRECONDITION — what the frame said while the view was away. A fake reporting the caret
   * visible there would make the arm above a test of nothing. */
  hiddenWhileAway: boolean;
  /** PRECONDITION — the IME-swallowed keydown really did reach the snap (#913). If the synthetic
   * `keyCode: 229` failed to take, no scroll is requested and the reading below is produced by a
   * view that never came back, not by a stale anchor. */
  snappedBack: boolean;
}

/**
 * Which VIEWPORT row a composition's run actually lands on while the view is scrolled up.
 *
 * `preeditOrigin.row` is a GRID row — core samples `cursor_row` from `self.cursor` with no
 * `display_offset` term — while the renderer draws the viewport. At offset `d` a grid row `r` is on
 * screen only while `r < rows - d`, and it appears at viewport row `r + d`. Nothing in the widget
 * performs that mapping, so a run drawn during an excursion lands `d` rows above where its own cell
 * is being shown, or off the bottom of the screen entirely.
 *
 * Read as a COLUMN of cells at one x, because the question is *which row*. Compared against an idle
 * column taken at the same offset, so the scrolled content is the baseline and only the run is the
 * difference.
 */
interface PreeditViewportProbe {
  /** Grid row the cursor was parked at, and the offsets the two arms used. */
  gridRow: number;
  rows: number;
  offsetOnScreen: number;
  offsetOffScreen: number;
  /** Ink per viewport row at the run's column, with the view scrolled and nothing composing. */
  idleOnScreen: number[];
  /** The same column with a composition open — the mapped row `gridRow + offsetOnScreen` must be
   * the one that changed, and the raw `gridRow` must not have. */
  composingOnScreen: number[];
  /** The same pair for an offset that puts the mapped row off the bottom: nothing may change. */
  idleOffScreen: number[];
  composingOffScreen: number[];
  /** The same pair read INSIDE the window where the widget has optimistically advanced its own
   * `displayOffset` to 0 (#913) but the echo has not landed, so the screen still shows the scrolled
   * frame. The mapping must use the frame's offset, not the widget's intention. */
  idlePending: number[];
  composingPending: number[];
  /** Diagnostics for arm 3: the demo's own offset at each step, and the log length, so a reading
   * that moved for a reason other than the mapping can be told apart from one that did not. */
  pendingTrace: {
    beforeIdle: number;
    afterKeydown: number;
    afterCompose: number;
    logLen: number[];
    /** The row the widget itself wrote the anchor at, read back off the textarea rather than out of
     * the framebuffer — a direct reading of the mapping, with no glyph in the way. */
    anchorRowOnScreen: number;
    anchorRowPending: number;
    /** The anchor before and immediately after a composition opens with its cell off the bottom.
     * Read with no frame in between: `column()` renders, and that frame's re-assert repairs a wrong
     * first paint before any pixel can show it. The DOM anchor is the only channel that sees the
     * paint the widget actually made. */
    anchorRowOffScreenBefore: number;
    anchorRowOffScreenAfter: number;
  };
  /** #917 — the anchor `compositionstart` itself writes, read back with no update and no frame after
   * it. Each reading is the IME anchor at the instant an IME that opens its candidate window at
   * `compositionstart` would look for it. */
  startAnchor: {
    /** Arm 1's anchor row straight after `compositionstart`, view scrolled with the cell on screen. */
    onScreen: number;
    /** Arm 2's anchor row just BEFORE `compositionstart`, with the cell off the bottom — what a
     * withheld write must leave in place (`pendingTrace.anchorRowOffScreenBefore` is after it). */
    offScreenPrior: number;
    /** Arm 3's anchor row straight after `compositionstart`, inside the #913 optimistic window: the
     * widget's own offset is already 0, the screen still shows `offsetOnScreen`. */
    pending: number;
    /** Arm 4, at offset 0: a composition that starts while the previous syllable's commit is still in
     * flight. `runEnd` is the anchor the previous syllable's update left (its run's end, in cells);
     * `atStart` is the anchor straight after the next `compositionstart`; `cursor` is the frame's
     * cursor, which the commit has not moved yet. */
    inFlight: { cursor: { col: number; row: number }; runEnd: { col: number; row: number }; atStart: { col: number; row: number } };
    /** Arm 5: `Terminal.focus()` with the view scrolled and the cell on screen, nothing composing. */
    focusOnScreen: number;
    /** Arm 5, then a frame at offset 0 with the cursor unmoved: the anchor must be back on `gridRow`. */
    focusReturned: number;
  };
}

window.__preeditViewportProbe = async (): Promise<PreeditViewportProbe> => {
  const gl = canvas.getContext("webgl2")!;
  const { width: cw, height: ch } = renderer.cellSize();
  const ta = document.querySelector("textarea")!;
  const COL = 3;
  // Near the bottom, so a small offset maps it onto the screen and a larger one walks it off.
  const gridRow = ROWS - 4;
  const offsetOnScreen = 2; // gridRow + 2 = ROWS - 2 → on screen
  const offsetOffScreen = 6; // gridRow + 6 = ROWS + 2 → off the bottom

  const savedLen = log.length;
  const savedDrift = cursorDrift;
  const savedRow = driftRow;
  while (maxOffset() < offsetOffScreen) log.push(`preedit-viewport pad ${log.length}`);
  // **Stop the 300 ms tick for the duration.** `cursorDrift` is the only way to put the cursor on a
  // chosen row, and it is #637's mechanism: the same tick that appends a line also does
  // `driftRow = (driftRow + 1) % ROWS`. Measured the hard way — this probe read the run one row
  // lower than its first arm, and the anchor read back off the textarea said 36 where the arm said
  // 35, because the fixture had moved between them. A probe whose subject drifts is measuring the
  // drift.
  window.clearInterval(appendTimer);
  cursorDrift = true;
  driftRow = gridRow;
  probeCursorCol = COL;

  /** Ink per viewport row at `COL`. The run is two cells wide, so one column through its lead
   * carries it; a 2-D read per cell, for `__preeditProbe`'s reason. */
  const column = (): number[] => {
    render();
    const rows: number[] = [];
    for (let r = 0; r < ROWS; r++) {
      const px = new Uint8Array(4 * Math.round(cw) * Math.round(ch));
      const y = gl.drawingBufferHeight - 1 - Math.round((r + 1) * ch) + 1;
      gl.readPixels(Math.round(COL * cw), y, Math.round(cw), Math.round(ch), gl.RGBA, gl.UNSIGNED_BYTE, px);
      let ink = 0;
      for (let i = 0; i < px.length; i += 4) {
        const r0 = px[i] ?? 0;
        const g0 = px[i + 1] ?? 0;
        const b0 = px[i + 2] ?? 0;
        if (r0 > 60 || g0 > 60 || b0 > 60) ink++;
      }
      rows.push(ink);
    }
    return rows;
  };
  const settle = (): Promise<unknown> => new Promise((r) => setTimeout(r, 0));
  const startOnly = (): void => {
    ta.dispatchEvent(new CompositionEvent("compositionstart"));
  };
  const updateOnly = (): void => {
    ta.dispatchEvent(new CompositionEvent("compositionupdate", { data: "안" }));
  };
  const compose = (): void => {
    startOnly();
    updateOnly();
  };
  const endCompose = (): void => {
    ta.dispatchEvent(new CompositionEvent("compositionend", { data: "" }));
    ta.value = "";
  };

  const anchorRow = (): number => Math.round(parseFloat(ta.style.top || "0") / ch);
  displayOffset = offsetOnScreen;
  const idleOnScreen = column();
  startOnly();
  const startOnScreen = anchorRow(); // after `compositionstart` alone — #917's instant
  updateOnly();
  const anchorRowOnScreen = anchorRow(); // BEFORE any further render — see the field docs
  const composingOnScreen = column();
  endCompose();
  await settle();

  displayOffset = offsetOffScreen;
  const idleOffScreen = column();
  const startOffScreenPrior = anchorRow();
  startOnly();
  const anchorRowOffScreenBefore = anchorRow();
  updateOnly();
  const anchorRowOffScreenAfter = anchorRow();
  const composingOffScreen = column();
  endCompose();
  await settle();

  // ARM 3 — the optimistic window. An IME-swallowed keydown asks for the bottom (#913) and the
  // widget advances its OWN offset to 0 at once; the echo is deferred, so what is on screen is
  // still the scrolled frame. Read before the echo lands: a mapping computed from the widget's
  // intention would put the run back on the raw grid row, over scrollback.
  displayOffset = offsetOnScreen;
  const logLen: number[] = [log.length];
  const beforeIdle = displayOffset;
  const idlePending = column();
  logLen.push(log.length);
  window.__deferScrollEcho = 0;
  ta.dispatchEvent(new KeyboardEvent("keydown", { keyCode: 229, key: "Process", bubbles: true }));
  const afterKeydown = displayOffset;
  startOnly();
  const startPending = anchorRow(); // #917: the start anchor must read the frame's offset too
  updateOnly();
  const afterCompose = displayOffset;
  const anchorRowPending = anchorRow(); // BEFORE `column()` renders and the re-assert repairs it
  const composingPending = column(); // still inside the window — no `await` above
  logLen.push(log.length);
  const pendingTrace = {
    beforeIdle,
    afterKeydown,
    afterCompose,
    logLen,
    anchorRowOnScreen,
    anchorRowPending,
    anchorRowOffScreenBefore,
    anchorRowOffScreenAfter,
  };
  endCompose();
  window.__deferScrollEcho = undefined;
  await settle();

  // ARM 4 — #917 at offset 0: continuous CJK. The next `compositionstart` lands while the previous
  // syllable's commit is still queued behind its deferred read (no `await` between end and start),
  // so the frame's cursor has not moved and the composition really starts at the previous run's end.
  const anchorCell = (): { col: number; row: number } => ({
    col: Math.round(parseFloat(ta.style.left || "0") / cw),
    row: anchorRow(),
  });
  displayOffset = 0;
  column();
  const inFlightCursor = anchorCell(); // the frame writer just placed it on the cursor
  compose();
  const inFlightRunEnd = anchorCell();
  endCompose();
  startOnly();
  const inFlightAtStart = anchorCell();
  endCompose();
  await settle();

  // ARM 5 — #917: `Terminal.focus()` re-anchors from the retained cursor, and must map it too.
  displayOffset = offsetOnScreen;
  column();
  focusTerminal();
  const focusOnScreen = anchorRow();
  // Back at the bottom with the cursor unmoved: the frame writer must not take the scrolled write's
  // cache entry for its own cell.
  displayOffset = 0;
  column();
  const focusReturned = anchorRow();
  const startAnchor = {
    onScreen: startOnScreen,
    offScreenPrior: startOffScreenPrior,
    pending: startPending,
    inFlight: { cursor: inFlightCursor, runEnd: inFlightRunEnd, atStart: inFlightAtStart },
    focusOnScreen,
    focusReturned,
  };

  displayOffset = 0;
  cursorDrift = savedDrift;
  driftRow = savedRow;
  probeCursorCol = CURSOR_COL;
  log.length = savedLen;
  appendTimer = window.setInterval(appendTick, 300);
  render();
  return {
    gridRow,
    rows: ROWS,
    offsetOnScreen,
    offsetOffScreen,
    idleOnScreen,
    composingOnScreen,
    idleOffScreen,
    composingOffScreen,
    idlePending,
    composingPending,
    pendingTrace,
    startAnchor,
  };
};

window.__scrolledPreeditProbe = async (): Promise<ScrolledPreeditProbe> => {
  const gl = canvas.getContext("webgl2")!;
  const { width: cw, height: ch } = renderer.cellSize();
  const ta = document.querySelector("textarea")!;
  // Per-cell 2-D sampling, as `__preeditProbe` — a single scanline through a Hangul syllable can
  // miss every stroke, and a read after the browser presents returns a cleared buffer.
  const strip = (): number[] => {
    render();
    const cells: number[] = [];
    for (let c = 0; c < 8; c++) {
      const px = new Uint8Array(4 * Math.round(cw) * Math.round(ch));
      const y = gl.drawingBufferHeight - 1 - Math.round((CURSOR_ROW + 1) * ch) + 1;
      gl.readPixels(Math.round((CURSOR_COL + c) * cw), y, Math.round(cw), Math.round(ch), gl.RGBA, gl.UNSIGNED_BYTE, px);
      let ink = 0;
      for (let i = 0; i < px.length; i += 4) {
        const r = px[i] ?? 0;
        const g = px[i + 1] ?? 0;
        const b = px[i + 2] ?? 0;
        if (r > 60 || g > 60 || b > 60) ink++;
      }
      cells.push(ink);
    }
    return cells;
  };
  /** The user types with an IME active: the gate swallows the key, so #913's snap is the only
   * thing the keystroke produces. `keyCode` is what `CompositionController.keydown` reads. */
  const imeKeydown = (): void => {
    ta.dispatchEvent(new KeyboardEvent("keydown", { keyCode: 229, key: "Process", bubbles: true }));
  };
  const openComposition = (): void => {
    ta.dispatchEvent(new CompositionEvent("compositionstart"));
    ta.dispatchEvent(new CompositionEvent("compositionupdate", { data: "안" }));
  };
  const closeComposition = (): void => {
    ta.dispatchEvent(new CompositionEvent("compositionend", { data: "" }));
    ta.value = "";
  };

  const settle = (): Promise<unknown> => new Promise((r) => setTimeout(r, 0));

  // Pad until there is really something to scroll into, as this file's other scrolled probes do
  // (`__rulerAnchorProbe` and its two siblings). Without it `maxOffset()` is 0 this early in the
  // page's life, and the arm below would hand the widget `{ displayOffset: 3, scrollbackLen: 0 }` —
  // a pair `Term::frame` cannot produce and no wheel gesture on this page could reach. The code
  // under test only asks `displayOffset !== 0`, so the readings would be identical either way; the
  // point is that a probe should stage a state the engine can actually be in.
  const savedLen = log.length;
  while (maxOffset() < 3) log.push(`scrolled-preedit pad ${log.length}`);

  probeCursorCol = CURSOR_COL;
  displayOffset = 0;
  const idle = strip();

  // ---- ARM 1: the excursion ----
  displayOffset = 3; // the user wheels up
  render();
  const hiddenWhileAway = viewportFrame().cursorVisible === false;
  // Output arrives while the user is away and moves the cursor. **Whether such a frame is SENT is
  // the consumer's cadence, not the engine's**, and the two artifacts answer different halves:
  // `justerm-core/tests/cursor_coordinate_while_hidden.rs` shows the header stays live while the
  // caret is hidden, and penterm's `NativeEngine` shows a consumer sending it — `feed` sets
  // `dirty` unconditionally and `tick` encodes `engine.frame()` whenever `dirty`, with no
  // `display_offset` term. Core's *damage* is empty while scrolled up (`docs/architecture.md`), so
  // a consumer that skips a send on empty damage would not, and this demo is exactly that consumer
  // (`appendTick` renders only at offset 0). Hence the probe supplies the frame.
  probeCursorCol = CURSOR_COL + 4;
  render();
  // The echo is deferred, which is what frame mode's round trip through the consumer, the PTY and
  // the application actually is. Without it the demo applies the snap synchronously, a frame with
  // the live cursor reaches the widget BEFORE `compositionstart`, and the window under test never
  // opens — the same property that makes the defect invisible to a direct-mode consumer.
  window.__deferScrollEcho = 0;
  imeKeydown();
  openComposition(); // ← the latch, in the same task, before the echo lands
  await settle(); // the deferred echo runs: displayOffset 0, cursor where it really is
  const snappedBack = displayOffset === 0;
  const afterExcursion = strip();
  closeComposition();
  window.__deferScrollEcho = undefined;
  await settle();

  // ---- ARM 2: the control, same cursor motion, no excursion ----
  probeCursorCol = CURSOR_COL;
  displayOffset = 0;
  render();
  probeCursorCol = CURSOR_COL + 4;
  render();
  imeKeydown();
  openComposition();
  await settle();
  const noExcursion = strip();
  closeComposition();

  // ---- ARM 3: an excursion with a STATIONARY cursor ----
  // Everything arm 1 does except the output that moves the cursor. The anchor still freezes; the
  // cell it freezes at is still correct, so nothing is visible. This arm is why "scrolled up and
  // then typed Korean" is not on its own a reproduction.
  await settle();
  probeCursorCol = CURSOR_COL;
  displayOffset = 0;
  render();
  displayOffset = 3;
  render();
  window.__deferScrollEcho = 0;
  imeKeydown();
  openComposition();
  await settle();
  const excursionNoMotion = strip();
  closeComposition();
  window.__deferScrollEcho = undefined;

  probeCursorCol = CURSOR_COL;
  displayOffset = 0;
  log.length = savedLen;
  render();
  return { idle, afterExcursion, noExcursion, excursionNoMotion, hiddenWhileAway, snappedBack };
};
