import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  geometryViolations,
  isSystemClipboardChord,
  keyFromDom,
  leftToBrowser,
  Mod,
  mouseFromDom,
  resetGeometryWarnings,
  StubInputSink,
  wheelMouseFromDom,
} from "../src/input";
import type { CellGeometry, KeyboardEventLike, MouseEventLike } from "../src/input";

function key(over: Partial<KeyboardEventLike> & { key: string }): KeyboardEventLike {
  return { shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, ...over };
}

describe("keyFromDom", () => {
  // A printable key becomes Key::Char with no modifiers (core input.rs Key::Char).
  it("maps a printable key to a Char intent", () => {
    const ev = keyFromDom(key({ key: "a" }));

    expect(ev).toEqual({
      key: { type: "char", char: "a" },
      mods: Mod.None,
      action: "press",
    });
  });

  // Arrow keys map to their named Key variants (core Key::Up/Down/Left/Right).
  // The DECCKM (app-cursor) byte choice is the backend's; the web only names it.
  it("maps arrow keys to named intents", () => {
    expect(keyFromDom(key({ key: "ArrowUp" })).key).toEqual({ type: "up" });
    expect(keyFromDom(key({ key: "ArrowDown" })).key).toEqual({ type: "down" });
    expect(keyFromDom(key({ key: "ArrowLeft" })).key).toEqual({ type: "left" });
    expect(keyFromDom(key({ key: "ArrowRight" })).key).toEqual({ type: "right" });
  });

  // The editing / navigation keys core Key names as unit variants.
  it("maps editing and navigation keys to named intents", () => {
    const t = (k: string): unknown => keyFromDom(key({ key: k })).key;
    expect(t("Enter")).toEqual({ type: "enter" });
    expect(t("Tab")).toEqual({ type: "tab" });
    expect(t("Backspace")).toEqual({ type: "backspace" });
    expect(t("Escape")).toEqual({ type: "escape" });
    expect(t("Delete")).toEqual({ type: "delete" });
    expect(t("Insert")).toEqual({ type: "insert" });
    expect(t("Home")).toEqual({ type: "home" });
    expect(t("End")).toEqual({ type: "end" });
    expect(t("PageUp")).toEqual({ type: "pageup" });
    expect(t("PageDown")).toEqual({ type: "pagedown" });
  });

  // Function keys carry their number (core Key::F(n), n in 1..=12).
  it("maps function keys to F(n) intents", () => {
    expect(keyFromDom(key({ key: "F1" })).key).toEqual({ type: "f", n: 1 });
    expect(keyFromDom(key({ key: "F12" })).key).toEqual({ type: "f", n: 12 });
  });

  // DOM modifier booleans → the kitty bitmask core uses. metaKey (Cmd/Win) is
  // Super in the kitty scheme.
  it("extracts modifier bits", () => {
    expect(keyFromDom(key({ key: "a", ctrlKey: true, shiftKey: true })).mods).toBe(Mod.Ctrl | Mod.Shift);
    expect(keyFromDom(key({ key: "a", altKey: true })).mods).toBe(Mod.Alt);
    expect(keyFromDom(key({ key: "a", metaKey: true })).mods).toBe(Mod.Super);
  });
});

function mouse(over: Partial<MouseEventLike> & { clientX: number; clientY: number }): MouseEventLike {
  return { button: 0, buttons: 0, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, ...over };
}

// 10×20 px cells, terminal at the origin.
const geom = { originX: 0, originY: 0, cellWidth: 10, cellHeight: 20, cols: 40, rows: 24 };

describe("mouseFromDom", () => {
  // Pixel coords → 0-based cell (col, row); DOM button 0/1/2 → Left/Middle/Right.
  // The encoding shifts to 1-based on the wire — that's the backend's job.
  it("maps pixel coords to a cell and the button to a named intent", () => {
    const ev = mouseFromDom(mouse({ clientX: 105, clientY: 45, button: 0 }), "press", geom);

    expect(ev).toEqual({
      button: "left",
      action: "press",
      col: 10, // floor(105 / 10)
      row: 2, // floor(45 / 20)
      px: 105,
      py: 45,
      mods: Mod.None,
    });
  });

  // On motion the trigger `button` is meaningless; the held button comes from the
  // `buttons` bitmask (1 = left, 2 = right, 4 = middle). A drag reports it; bare
  // motion (no button held) reports null (core MouseEvent.button = None).
  it("uses the held button on drag and null on bare motion", () => {
    expect(mouseFromDom(mouse({ clientX: 5, clientY: 5, buttons: 1 }), "motion", geom).button).toBe("left");
    expect(mouseFromDom(mouse({ clientX: 5, clientY: 5, buttons: 2 }), "motion", geom).button).toBe("right");
    expect(mouseFromDom(mouse({ clientX: 5, clientY: 5, buttons: 0 }), "motion", geom).button).toBeNull();
  });

  // A mouse outside the grid clamps to the edge cell (#266) — never a negative or
  // past-the-end col/row, which would wrap to a huge value in core's
  // `MouseEvent.col: usize` / `encode_mouse` and leak a garbage SGR mouse report.
  // Terminal convention: a drag past the edge stays on the last cell.
  it("clamps a mouse outside the grid to the edge cell", () => {
    const bounded = { originX: 0, originY: 0, cellWidth: 10, cellHeight: 20, cols: 40, rows: 24 };
    const above = mouseFromDom(mouse({ clientX: -5, clientY: -5, button: 0 }), "press", bounded);
    expect([above.col, above.row]).toEqual([0, 0]); // left/above → first cell, not -1
    const below = mouseFromDom(mouse({ clientX: 900, clientY: 900, button: 0 }), "press", bounded);
    expect([below.col, below.row]).toEqual([39, 23]); // right/below → last cell, not 90/45
  });

  // A real browser hands fractional `clientX` and a fractional canvas origin, and core's
  // `MouseEvent.px: usize` cannot take a fraction (#907). The pixels are floored CSS px.
  const fractional = { originX: 10.5, originY: 3.25, cellWidth: 8.5, cellHeight: 17.25, cols: 81, rows: 24 };

  it("reports integer pixels, floored, from fractional geometry", () => {
    const at = mouse({ clientX: 164.9, clientY: 50.8, button: 0, buttons: 1 });
    const intents = [
      mouseFromDom(at, "press", fractional),
      mouseFromDom(at, "release", fractional),
      mouseFromDom(at, "motion", fractional),
      wheelMouseFromDom(at, -1, fractional),
    ];
    for (const ev of intents) {
      expect({ col: ev.col, row: ev.row, px: ev.px, py: ev.py }).toEqual({
        col: 18, // floor(154.4 / 8.5)
        row: 2, // floor(47.55 / 17.25)
        px: 154, // floor(164.9 - 10.5), not 154.4
        py: 47, // floor(50.8 - 3.25), not 47.55
      });
    }
  });

  it("bounds pixels to the last pixel inside the grid", () => {
    const below = mouseFromDom(mouse({ clientX: 2000, clientY: 2000 }), "press", fractional);
    // Extent 688.5 × 414: the last pixel is 688 (fractional extent) and 413 (integer extent).
    expect([below.px, below.py]).toEqual([688, 413]);
    const inside = mouseFromDom(mouse({ clientX: 10.5 + 688.2, clientY: 3.25 + 413.9 }), "press", fractional);
    expect([inside.px, inside.py]).toEqual([688, 413]);
    const above = mouseFromDom(mouse({ clientX: -40.7, clientY: -3.1 }), "press", fractional);
    expect([above.px, above.py]).toEqual([0, 0]);
  });

  // When the app requests wheel reporting, a wheel notch is a button press
  // (xterm's 64-base wheel group). deltaY < 0 scrolls up.
  it("maps a wheel notch to a wheel-button press", () => {
    const up = wheelMouseFromDom(mouse({ clientX: 5, clientY: 25 }), -1, geom);
    expect({ button: up.button, action: up.action, row: up.row }).toEqual({
      button: "wheelUp",
      action: "press",
      row: 1, // floor(25 / 20)
    });
    expect(wheelMouseFromDom(mouse({ clientX: 5, clientY: 25 }), 1, geom).button).toBe("wheelDown");
  });
});

describe("InputSink", () => {
  // The outbound seam: normalised intents are pushed to a sink the backend wires
  // to core's encoders. StubInputSink collects them for tests/demos (the analog
  // of StubFrameSource on the inbound side).
  it("collects sent intents in order", () => {
    const sink = new StubInputSink();

    sink.send({ kind: "key", event: keyFromDom({ key: "a", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }) });
    sink.send({ kind: "paste", text: "hi" });
    sink.send({ kind: "focus", focused: true });

    expect(sink.sent).toEqual([
      { kind: "key", event: { key: { type: "char", char: "a" }, mods: Mod.None, action: "press" } },
      { kind: "paste", text: "hi" },
      { kind: "focus", focused: true },
    ]);
  });
});

// #672 — `CellGeometry` documented its *unit* meticulously (#578) and its *value
// range* not at all, so one `NaN` field silently poisoned every pointer event:
// `clampTo` propagates it (`Math.max(0, Math.min(Math.max(0, max), NaN))` is
// `NaN`), and downstream that is an empty selection (`[1,2,3].slice(0, NaN)` is
// `[]`) or a `null` over JSON — never an error anyone can see. The reach is the
// whole event stream, not one pixel.
//
// Only the *first* of the three fields pairs is measurable as a unit; the second
// is the reason this is a precondition and not a bound, so read them together:
// `cols: 0` stays legal (#667 pinned a zero-sized grid resolving to (0,0)) while
// `cols: NaN` does not.
const okGeom: CellGeometry = { originX: 0, originY: 0, cellWidth: 10, cellHeight: 20, cols: 40, rows: 24 };
const fields = (g: Partial<CellGeometry>): string[] =>
  geometryViolations({ ...okGeom, ...g }).map((v) => v.field);

describe("geometryViolations — the CellGeometry precondition (#672)", () => {
  // The control: without it a checker that returns every field always would pass
  // every case below. (Step 3, "right reason".)
  it("reports nothing for a measured geometry", () => {
    expect(geometryViolations(okGeom)).toEqual([]);
  });

  // #672 chose diagnosis over correction, and a diagnosis nobody can reach is not one. This
  // deliberately imports from the PACKAGE ENTRY POINT rather than from `../src/input`, because the
  // claim is about the published surface: every other test in this file would stay green if the
  // re-export were dropped from `index.ts`, which is exactly how it went unexported until #819's
  // sweep. `GeometryViolation` was already an exported interface with no way to obtain one.
  it("is reachable from the package entry point, with its violation type", async () => {
    const pkg = await import("../src/index");
    const violations: import("../src/index").GeometryViolation[] = pkg.geometryViolations({
      ...okGeom,
      cellWidth: 0,
    });
    expect(violations.map((v) => v.field)).toEqual(["cellWidth"]);
    // …and the internals stay internal: `checkGeometry` would double the widget's own warning, and
    // `resetGeometryWarnings` is this package's test-only lever, like `clampTo`.
    expect(pkg).not.toHaveProperty("checkGeometry");
    expect(pkg).not.toHaveProperty("resetGeometryWarnings");
  });

  // The measured defect. All six fields, because all six arrive from the
  // consumer's `getGeometry()` — a wider surface than xterm's, whose converter
  // takes only the cell from a measurement it owns and `colCount`/`rowCount`
  // from its own BufferService (`Mouse.ts:33`).
  it("reports NaN in any of the six fields", () => {
    expect(fields({ originX: NaN })).toEqual(["originX"]);
    expect(fields({ originY: NaN })).toEqual(["originY"]);
    expect(fields({ cellWidth: NaN })).toEqual(["cellWidth"]);
    expect(fields({ cellHeight: NaN })).toEqual(["cellHeight"]);
    expect(fields({ cols: NaN })).toEqual(["cols"]);
    expect(fields({ rows: NaN })).toEqual(["rows"]);
  });

  // A cell is a positive finite length. `0` is xterm's own unmeasured-cell tell
  // (`hasValidSize` = `width > 0 && height > 0`, `CharSizeService.ts:18`), which
  // catches NaN by the same predicate since `NaN > 0` is false. `Infinity` is
  // added on `fit.ts`'s grounds one file over: a non-finite box means "not
  // measured", exactly when we must not compute from it.
  it("reports a cell that is not a positive finite length", () => {
    expect(fields({ cellWidth: 0 })).toEqual(["cellWidth"]);
    expect(fields({ cellHeight: 0 })).toEqual(["cellHeight"]);
    expect(fields({ cellWidth: -10 })).toEqual(["cellWidth"]);
    expect(fields({ cellWidth: Infinity })).toEqual(["cellWidth"]);
  });

  // A count is a non-negative integer. **`0` is deliberately legal** — #667 pins
  // a zero-sized grid resolving to (0, 0) rather than a negative cell, and
  // `clampTo` floors its own bound for exactly that case. Tightening this to
  // `>= 1` would falsify that pin, which is why the precondition is stated at
  // the value the code already keeps rather than at the one that reads tidier.
  it("accepts a zero-sized grid but reports a fractional or negative count", () => {
    expect(fields({ cols: 0, rows: 0 })).toEqual([]);
    expect(fields({ cols: -1 })).toEqual(["cols"]);
    expect(fields({ rows: 23.5 })).toEqual(["rows"]);
    expect(fields({ cols: Infinity })).toEqual(["cols"]);
  });

  // The origin is a position, not a length: a canvas scrolled above the viewport
  // has a negative `top`, which is ordinary. Only non-finite is a violation.
  it("accepts a negative origin", () => {
    expect(fields({ originX: -300, originY: -12.5 })).toEqual([]);
  });

  // Reporting only the first violation would let a second bad field hide behind
  // it for as long as the first is unfixed — and the signal below warns once per
  // field, so a masked field would never be reported at all.
  it("reports every violated field, not just the first", () => {
    expect(fields({ cellWidth: NaN, cols: NaN })).toEqual(["cellWidth", "cols"]);
  });
});

describe("the geometry signal (#672)", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetGeometryWarnings();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  // What the measurement actually asked for: a consumer feeding garbage finds
  // out. `console.warn` and not a configurable logger, because xterm's own
  // LogService defaults to OFF and its *defect* warns bypass it — a converter
  // that meets a NaN coordinate warns directly (`AccessibilityManager.ts:332`,
  // `'row is invalid. Race condition?'`).
  it("names the offending field and its value on a poisoned event", () => {
    mouseFromDom({ clientX: 5, clientY: 5, button: 0, buttons: 0, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }, "press", { ...okGeom, cellWidth: NaN });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("cellWidth");
    expect(String(warn.mock.calls[0]?.[0])).toContain("NaN");
  });

  // **Behaviour is unchanged, and that is the decision, not an oversight.**
  // Refusing (xterm's `getCoords` → `undefined`) imports an ownership model this
  // widget does not have: xterm guards because it *measures* the cell and can
  // re-measure to recover (`CoreBrowserTerminal.ts:1058` and
  // `RenderService.ts:145` both call `measure()` on an invalid size), while
  // `getGeometry()` is the consumer's callback, read per event (#578,
  // ADR-0017).
  //
  // This note used to end *"dropping the gesture would buy the drop without the
  // recovery"*. #819 retired that one clause and nothing else: the recovery is
  // free here, because `getGeometry` is pulled per event, so a refused gesture
  // resumes as soon as the box comes back (measured in a real browser). What
  // stands is the scope — a bad **cell** is a violated precondition this
  // converter signals, and the refusal the widget does make is at the producer
  // of the measurement, on an axis (an absent box) that leaves every field in
  // range and so is invisible to `geometryViolations`.
  //
  // This assertion is also the tripwire: an implementation that starts refusing
  // reds here and has to make that decision deliberately.
  it("still answers, with the same value as before the signal existed", () => {
    const ev = mouseFromDom({ clientX: 105, clientY: 45, button: 0, buttons: 0, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }, "press", { ...okGeom, cols: NaN });

    expect(ev.col).toBeNaN();
    expect(ev.row).toBe(2); // the unpoisoned axis is untouched
  });

  // The reach measured in #672 is *every* pointer event for as long as the field
  // is bad, and `mousemove` fires at pointer rate — so an undeduped warn would
  // bury its own first line. This is a deliberate divergence from xterm, which
  // does not dedupe because its warn sites are selection-change, not per-motion.
  it("warns once per field, however many events arrive", () => {
    const geom = { ...okGeom, cellHeight: 0 };
    for (let i = 0; i < 50; i++) {
      mouseFromDom({ clientX: i, clientY: i, button: 0, buttons: 0, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }, "motion", geom);
    }

    expect(warn).toHaveBeenCalledTimes(1);
  });

  // Discriminating power: the signal must be silent on the ordinary path, or the
  // three assertions above would pass against a converter that always warns.
  it("says nothing for a measured geometry", () => {
    wheelMouseFromDom({ clientX: 5, clientY: 25, button: 0, buttons: 0, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }, -1, okGeom);

    expect(warn).not.toHaveBeenCalled();
  });
});

// #1068 — on Windows and Linux, Shift+Insert pastes and Ctrl+Insert copies, through the browser
// default a keydown triggers. Only those two exact chords are left to it; Insert with any other
// modifier set is still a key the application can bind.
describe("isSystemClipboardChord", () => {
  it("leaves Shift+Insert and Ctrl+Insert to the browser", () => {
    expect(isSystemClipboardChord(key({ key: "Insert", shiftKey: true }))).toBe(true);
    expect(isSystemClipboardChord(key({ key: "Insert", ctrlKey: true }))).toBe(true);
  });

  it("keeps bare Insert and every other Insert chord as a key", () => {
    expect(isSystemClipboardChord(key({ key: "Insert" }))).toBe(false);
    expect(isSystemClipboardChord(key({ key: "Insert", shiftKey: true, ctrlKey: true }))).toBe(false);
    expect(isSystemClipboardChord(key({ key: "Insert", shiftKey: true, altKey: true }))).toBe(false);
    expect(isSystemClipboardChord(key({ key: "Insert", ctrlKey: true, metaKey: true }))).toBe(false);
    expect(isSystemClipboardChord(key({ key: "Insert", altKey: true }))).toBe(false);
  });

  it("is about Insert alone", () => {
    expect(isSystemClipboardChord(key({ key: "Delete", shiftKey: true }))).toBe(false);
    expect(isSystemClipboardChord(key({ key: "c", ctrlKey: true }))).toBe(false);
  });
});

// #1117 — on macOS, Cmd with no other modifier is the app-shortcut chord (Cmd+V pastes, Cmd+C copies),
// so a keydown that produces a letter with Cmd alone is left to the browser. Off macOS the same chord is
// Super, a key the application can bind.
describe("leftToBrowser", () => {
  const MAC = true;
  const OTHER = false;

  it("leaves Cmd+<letter> to the browser on macOS", () => {
    for (const k of ["v", "c", "a", "q", "V", "м", "ä"]) {
      expect(leftToBrowser(key({ key: k, metaKey: true }), MAC), k).toBe(true);
    }
  });

  it("keeps Cmd+<letter> as a key off macOS", () => {
    expect(leftToBrowser(key({ key: "v", metaKey: true }), OTHER)).toBe(false);
    expect(leftToBrowser(key({ key: "c", metaKey: true }), OTHER)).toBe(false);
  });

  it("keeps Cmd with Shift, Ctrl or Alt as a key on macOS", () => {
    expect(leftToBrowser(key({ key: "v", metaKey: true, shiftKey: true }), MAC)).toBe(false);
    expect(leftToBrowser(key({ key: "v", metaKey: true, ctrlKey: true }), MAC)).toBe(false);
    expect(leftToBrowser(key({ key: "v", metaKey: true, altKey: true }), MAC)).toBe(false);
  });

  it("keeps a Cmd key that is not a letter as a key on macOS", () => {
    for (const k of ["1", ",", "=", "ArrowLeft", "Enter", "Backspace", "Meta", "F5"]) {
      expect(leftToBrowser(key({ key: k, metaKey: true }), MAC), k).toBe(false);
    }
  });

  it("keeps a letter without Cmd as a key on macOS", () => {
    expect(leftToBrowser(key({ key: "v" }), MAC)).toBe(false);
    expect(leftToBrowser(key({ key: "v", ctrlKey: true }), MAC)).toBe(false);
  });

  it("leaves Shift+Insert and Ctrl+Insert to the browser on every platform", () => {
    for (const mac of [MAC, OTHER]) {
      expect(leftToBrowser(key({ key: "Insert", shiftKey: true }), mac)).toBe(true);
      expect(leftToBrowser(key({ key: "Insert", ctrlKey: true }), mac)).toBe(true);
      expect(leftToBrowser(key({ key: "Insert" }), mac)).toBe(false);
    }
  });
});
