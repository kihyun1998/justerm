import { describe, expect, it } from "vitest";
import {
  dragStillHeld,
  dragToDisplayOffset,
  dragTrackRatio,
  endsThumbDrag,
  rulerMarkHeightPx,
  scrollbarMetrics,
  startsThumbDrag,
  thumbBackground,
  thumbState,
} from "../src/scrollbar";
import type { RulerMark } from "../src/decorations";

describe("SCROLLBAR_THUMB_ATTRIBUTE (#926)", () => {
  it("is published from the package entry with its documented value", async () => {
    // Through the entry point, so dropping the export reddens too; the literal is what a consumer
    // hard-codes.
    const { SCROLLBAR_THUMB_ATTRIBUTE } = await import("../src/index");
    expect(SCROLLBAR_THUMB_ATTRIBUTE).toBe("data-justerm-scrollbar-thumb");
  });
});

describe("thumb drag buttons (#926)", () => {
  it("starts a drag on the primary button only", () => {
    expect(startsThumbDrag(0)).toBe(true);
    expect(startsThumbDrag(1)).toBe(false); // middle
    expect(startsThumbDrag(2)).toBe(false); // secondary: a context menu may swallow its release
  });

  it("holds a drag only while a move still reports the primary button down", () => {
    expect(dragStillHeld(1)).toBe(true);
    expect(dragStillHeld(1 | 2)).toBe(true); // secondary pressed as well
    // A release the page never received: the pointer moves with no button held.
    expect(dragStillHeld(0)).toBe(false);
    expect(dragStillHeld(2)).toBe(false);
  });

  it("keeps a drag past another button's release while the primary one is down (#1129)", () => {
    expect(endsThumbDrag(2, 1)).toBe(false);
    expect(endsThumbDrag(1, 1 | 2)).toBe(false);
  });

  it("ends a drag at the primary button's release, whatever `buttons` lists (#1129)", () => {
    expect(endsThumbDrag(0, 0)).toBe(true);
    expect(endsThumbDrag(0, 2)).toBe(true);
    expect(endsThumbDrag(0, 1)).toBe(true);
  });

  it("ends a drag at another button's release when the primary one's never arrived (#1129)", () => {
    expect(endsThumbDrag(2, 0)).toBe(true);
  });
});

describe("thumbState (#926)", () => {
  it("is rest, hover, or active — and a drag stays active off the thumb", () => {
    expect(thumbState(false, false)).toBe("rest");
    expect(thumbState(true, false)).toBe("hover");
    expect(thumbState(true, true)).toBe("active");
    // The pointer leaves the thumb mid-drag: the `window` listeners still own the drag.
    expect(thumbState(false, true)).toBe("active");
  });
});

describe("thumbBackground (#926)", () => {
  const REST = "var(--justerm-scrollbar-thumb, rgba(255,255,255,0.25))";

  it("reads the rest colour from a custom property, with the pre-#926 colour as fallback", () => {
    expect(thumbBackground("rest")).toBe(REST);
  });

  it("falls back hover → rest and active → hover, so an unset state looks like the one before it", () => {
    const HOVER = `var(--justerm-scrollbar-thumb-hover, ${REST})`;
    expect(thumbBackground("hover")).toBe(HOVER);
    expect(thumbBackground("active")).toBe(`var(--justerm-scrollbar-thumb-active, ${HOVER})`);
  });
});

describe("scrollbarMetrics", () => {
  // Thumb geometry from the frame's scroll position, mirroring xterm Viewport
  // (scrollHeight = total lines, thumb = viewport/total, top = ydisp/total).
  // total = scrollbackLen + rows. At the bottom (displayOffset 0) the thumb sits
  // at the end: 24-row viewport over 100 total → height 0.24, top 0.76.
  it("sizes and positions the thumb from scroll position", () => {
    const m = scrollbarMetrics({ displayOffset: 0, scrollbackLen: 76, rows: 24 });

    expect(m).toEqual({
      visible: true,
      thumbHeightRatio: 0.24, // rows / total
      thumbTopRatio: 0.76, // (scrollbackLen - displayOffset) / total
    });
  });

  it("puts the thumb at the top when fully scrolled up, and hides with no scrollback", () => {
    // displayOffset == scrollbackLen = fully scrolled up → thumb at the top
    expect(scrollbarMetrics({ displayOffset: 76, scrollbackLen: 76, rows: 24 }).thumbTopRatio).toBe(0);
    // no history → nothing to scroll → bar hidden (Auto visibility)
    expect(scrollbarMetrics({ displayOffset: 0, scrollbackLen: 0, rows: 24 }).visible).toBe(false);
  });
});

describe("rulerMarkHeightPx (#500 §2)", () => {
  const GUTTER: RulerMark["position"][] = ["left", "center", "right"];

  // The REASON this function exists, not an incidental value. ADR-0024 R3 partitions the ruler
  // by position class and paints `full` above the gutter classes; its recorded validity
  // condition is that the payoff "is gated on mark geometry" — class-last-wins is only visible
  // once the full mark is THINNER than the gutter one it overlaps. A flat height made R3 decide
  // nothing but which colour showed on an exact overlap. Assert the relation, so a future edit
  // that equalises the two fails here rather than silently voiding R3.
  it("makes a gutter mark strictly taller than a full one, which is what R3's layering needs", () => {
    for (const p of GUTTER) {
      expect(rulerMarkHeightPx(p)).toBeGreaterThan(rulerMarkHeightPx("full"));
    }
  });

  // `full` was already right and stays put: xterm's `drawHeight.full` is `round(2 * dpr)` DEVICE
  // px (`OverviewRulerRenderer.ts:124` @ 699f553), which is 2 CSS px — exactly what this file has
  // always written. §2 is "gutter marks should be taller", one class, not four. Pinned so the
  // slice cannot drift into changing the class that never diverged.
  it("leaves the full class at 2 CSS px", () => {
    expect(rulerMarkHeightPx("full")).toBe(2);
  });

  // All three gutter classes are one class geometrically — xterm gives them a single
  // `nonFullHeight` (`OverviewRulerRenderer.ts:128-131`), and they differ only in x.
  it("gives every gutter class the same height", () => {
    const [h] = GUTTER.map(rulerMarkHeightPx);
    for (const p of GUTTER) expect(rulerMarkHeightPx(p)).toBe(h);
  });

  // `rulerMarkX`'s `switch` renders anything unrecognised full-WIDTH. The two functions must not
  // disagree about which marks are the full-width ones, or a mark would be laid out as `full`
  // horizontally and as a gutter mark vertically. Unreachable from typed code (the union is
  // closed) — the cast is the point, mirroring the same note in `decorations.ts`.
  it("treats an unrecognised position as full, agreeing with rulerMarkX", () => {
    expect(rulerMarkHeightPx("nonsense" as RulerMark["position"])).toBe(rulerMarkHeightPx("full"));
  });
});

describe("dragToDisplayOffset", () => {
  // Dragging the thumb to a track ratio picks the viewport's top line, which maps
  // back to a display offset (clamped to [0, scrollbackLen]). The backend then
  // scrolls there. total = 100; top line = ratio × total; offset = scrollbackLen − topLine.
  it("converts a drag track ratio to a clamped display offset", () => {
    const pos = { displayOffset: 0, scrollbackLen: 76, rows: 24 };
    expect(dragToDisplayOffset(0, pos)).toBe(76); // top → fully scrolled up
    expect(dragToDisplayOffset(1, pos)).toBe(0); // bottom → following the screen
    expect(dragToDisplayOffset(0.5, pos)).toBe(26); // middle: 76 − 50
  });
});

describe("dragTrackRatio (#814)", () => {
  const TRACK = { top: 100, height: 300 };

  // The working case, and it is the control: the guard below must not eat it.
  it("converts a pointer position into the track ratio it always did", () => {
    expect(dragTrackRatio(100, TRACK)).toBe(0); // exactly the top
    expect(dragTrackRatio(400, TRACK)).toBe(1); // exactly the bottom
    expect(dragTrackRatio(250, TRACK)).toBe(0.5);
    // Outside the track still clamps — a drag leaves the track whenever the pointer does.
    expect(dragTrackRatio(-500, TRACK)).toBe(0);
    expect(dragTrackRatio(9000, TRACK)).toBe(1);
  });

  // An element with no box reports every field as 0, and 0 is finite — so the ratio is
  // `Infinity` (or `NaN` at exactly `top`) and the clamp turns it into a plausible end of
  // the track. Measured against the real arithmetic before the fix, with a hidden pane's
  // all-zero rect: any clientY > 0 gave ratio 1 → display offset 0, i.e. the viewport
  // slammed to the live bottom on every mouse move; clientY === 0 gave NaN.
  it("refuses a track with no height instead of answering an end of it", () => {
    expect(dragTrackRatio(200, { top: 0, height: 0 })).toBeUndefined(); // was Infinity → 1
    expect(dragTrackRatio(0, { top: 0, height: 0 })).toBeUndefined(); // was 0/0 → NaN
    expect(dragTrackRatio(50, { top: 100, height: 0 })).toBeUndefined(); // -Infinity → 0
  });

  // Pins `<= 0` rather than `=== 0`, matching the family's other absent-box refusals
  // (`proposeDimensions` #810, the renderer's grant check #639) rather than inventing a
  // third predicate. A `DOMRect` cannot produce this, but the signature admits it, and it
  // is the one input on which `height <= 0` and a finiteness test **on the un-clamped
  // quotient** disagree. A finiteness test on the RETURNED ratio disagrees far more
  // widely — it accepts every zero-height box, because the clamp turns `Infinity` into a
  // perfectly finite `1` (the general form is recorded with `wheelScrollTarget` in
  // docs/map/invariant/pointer-coordinates-are-bounded-by-their-producer.md).
  it("refuses a negative height, which a finiteness test would accept", () => {
    expect(dragTrackRatio(200, { top: 100, height: -300 })).toBeUndefined();
  });
});

describe("dragToDisplayOffset totality (#814)", () => {
  const POS = { displayOffset: 0, scrollbackLen: 60, rows: 24 };

  // The control: the arithmetic is untouched.
  it("still converts a healthy position", () => {
    expect(dragToDisplayOffset(0.5, POS)).toBe(18);
    // `displayOffset` is not read by this function — pinned so a poisoned one is not mistaken
    // for a case the guard has to cover.
    expect(dragToDisplayOffset(0.5, { ...POS, displayOffset: NaN })).toBe(18);
  });

  // Same rule as the sibling on this seam (#675): a producer owes its consumer a value the
  // consumer's type can mean, and `wheelScrollTarget` is total for the reason this function
  // inherits — it is EXPORTED, so it owes its own totality rather than trusting its one in-repo
  // caller (docs/map/invariant/pointer-coordinates-are-bounded-by-their-producer.md).
  it("refuses a position it cannot answer for", () => {
    expect(dragToDisplayOffset(0.5, { ...POS, scrollbackLen: NaN })).toBeUndefined();
    expect(dragToDisplayOffset(0.5, { ...POS, rows: NaN })).toBeUndefined();
    expect(dragToDisplayOffset(0.5, { ...POS, scrollbackLen: Infinity })).toBeUndefined();
    expect(dragToDisplayOffset(NaN, POS)).toBeUndefined();
  });

  // The one that decides the guard's PLACEMENT, and the reason a result check will not do.
  // Measured before the fix: `rows: Infinity` gave `0` — finite, plausible, and a silent jump to
  // the live edge — because `Math.max(0, Math.min(60, -Infinity))` is `0`. The other three gave
  // `NaN`. Only `NaN` survives to the output, so guarding there fixes half the cases and reads
  // as if it fixed all of them (the general form is recorded with `wheelScrollTarget` in
  // docs/map/invariant/pointer-coordinates-are-bounded-by-their-producer.md).
  it("refuses the input whose result the clamp would rescue into a plausible wrong number", () => {
    expect(dragToDisplayOffset(0.5, { ...POS, rows: Infinity })).toBeUndefined();
  });
});

describe("scrollbarMetrics totality (#814, #463's other half)", () => {
  // #463 hardened `rulerMarksForFrame` for exactly this and recorded why: `total <= 0` is a size
  // COMPARISON and NaN slips through every comparison, so the ratios reach `scrollbar.ts`'s style
  // writes as `"NaN%"`. That fix landed on the marks half; the thumb half kept the comparison.
  it("answers zero ratios for a position it cannot measure, never NaN", () => {
    for (const pos of [
      { displayOffset: 0, scrollbackLen: NaN, rows: 24 },
      { displayOffset: 0, scrollbackLen: 60, rows: NaN },
      { displayOffset: 0, scrollbackLen: Infinity, rows: 24 },
      { displayOffset: 0, scrollbackLen: 60, rows: Infinity },
      { displayOffset: 0, scrollbackLen: 0, rows: 0 },
    ]) {
      const m = scrollbarMetrics(pos);
      expect(m.visible, JSON.stringify(pos)).toBe(false);
      expect(Number.isFinite(m.thumbHeightRatio), JSON.stringify(pos)).toBe(true);
      expect(Number.isFinite(m.thumbTopRatio), JSON.stringify(pos)).toBe(true);
    }
  });

  // The control: nothing about a measurable position moves, including the one that is legitimately
  // invisible (no scrollback) and whose ratios are still meaningful numbers.
  it("leaves every measurable position exactly as it was", () => {
    expect(scrollbarMetrics({ displayOffset: 0, scrollbackLen: 76, rows: 24 })).toEqual({
      visible: true,
      thumbHeightRatio: 0.24,
      thumbTopRatio: 0.76,
    });
    expect(scrollbarMetrics({ displayOffset: 0, scrollbackLen: 0, rows: 24 })).toEqual({
      visible: false,
      thumbHeightRatio: 1,
      thumbTopRatio: 0,
    });
  });
});
