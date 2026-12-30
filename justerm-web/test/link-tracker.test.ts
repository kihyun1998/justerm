import { describe, expect, it } from "vitest";
import type { MouseEventLike } from "../src/input";
import { hoverSpans, LinkTracker } from "../src/link-tracker";
import type { Link, LinkOptions, LinkPort, LogicalLine } from "../src/links";
import type { DecodedFrame } from "../src/types";
import { COLS, F, frame, ROWS, WIDE } from "./fixtures/link-frame";

/** The logical line core would report for `texts` written from column 0 of `row` on, one row each,
 * each but the last soft-wrapped into the next — spacers skipped, as core skips them. */
function wrapped(row: number, ...texts: string[]): LogicalLine {
  const cells: Array<[number, number]> = [];
  let text = "";
  texts.forEach((t, i) => {
    let col = 0;
    for (const c of t) {
      text += c;
      cells.push([row + i, col]);
      col += WIDE.has(c) ? 2 : 1;
    }
  });
  return { text: text.replace(/ +$/, ""), cells: cells.slice(0, [...text.replace(/ +$/, "")].length) };
}

/** The logical line core would report for a single unwrapped row holding `text`. */
function lineOf(row: number, text: string): LogicalLine {
  return wrapped(row, text);
}

/** A port whose answers the test releases by hand. */
class HeldPort implements LinkPort {
  readonly asked: number[] = [];
  private pending: Array<(line: LogicalLine | undefined) => void> = [];
  lineAt(row: number): Promise<LogicalLine | undefined> {
    this.asked.push(row);
    return new Promise((resolve) => this.pending.push(resolve));
  }
  async answer(line: LogicalLine | undefined): Promise<void> {
    this.pending.shift()!(line);
    await Promise.resolve();
    await Promise.resolve();
  }
}

const ev = (over: Partial<MouseEventLike> = {}): MouseEventLike =>
  ({ clientX: 0, clientY: 0, button: 0, buttons: 0, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...over }) as MouseEventLike;

function tracker(options: Partial<LinkOptions> = {}, inFrame: () => boolean = () => false) {
  const hovers: Array<Link | "leave"> = [];
  const opened: Array<[string, MouseEventLike]> = [];
  const t = new LinkTracker({
    flagBits: F,
    options: { onActivate: (uri, e) => opened.push([uri, e]), ...options },
    onHover: (l) => hovers.push(l),
    onLeave: () => hovers.push("leave"),
    inFrame,
  });
  return { t, hovers, opened };
}

describe("hoverSpans (#934)", () => {
  it("runs each row's consecutive columns into one span and drops rows off the viewport", () => {
    const cells: Array<[number, number]> = [
      [-1, 7], [-1, 8], // wrapped in from above the top
      [0, 3], [0, 4], [0, 5], [0, 9], // a gap splits the row
      [1, 0], [1, 1],
      [3, 0], // past the bottom of a 3-row viewport
    ];

    expect([...hoverSpans(cells, 3)]).toEqual([0, 3, 5, 0, 9, 9, 1, 0, 1]);
  });
});

describe("LinkTracker — OSC 8 links from the frame stream (#934)", () => {
  it("hovers a link whole after a Partial frame repainted part of it", () => {
    const { t, hovers } = tracker();
    t.applyFrame(frame(0, { 1: { text: "docs", link: 1 } }, ["http://a.io"]));
    t.applyFrame(frame(1, { 0: { text: "prompt" } }));

    t.pointer([1, 2]);

    expect(hovers).toEqual([{ uri: "http://a.io", cells: [[1, 0], [1, 1], [1, 2], [1, 3]] }]);
  });

  it("opens the link on a press and release on it, passing the release's event", () => {
    const { t, opened } = tracker();
    t.applyFrame(frame(0, { 0: { text: "docs", link: 1 } }, ["http://a.io"]));
    const up = ev({ ctrlKey: true });

    t.press([0, 0], ev());
    t.release([0, 3], up);

    expect(opened).toEqual([["http://a.io", up]]);
  });

  it("a press the consumer's gate refuses opens nothing", () => {
    const { t, opened } = tracker({ activates: (e) => e.ctrlKey });
    t.applyFrame(frame(0, { 0: { text: "docs", link: 1 } }, ["http://a.io"]));

    t.press([0, 0], ev());
    t.release([0, 0], ev());

    expect(opened).toEqual([]);
  });

  it("a pointer that stops counting drops the hover", () => {
    const { t, hovers } = tracker();
    t.applyFrame(frame(0, { 0: { text: "docs", link: 1 } }, ["http://a.io"]));
    t.pointer([0, 0]);

    t.pointer(undefined);

    expect(hovers.at(-1)).toBe("leave");
  });
});

describe("LinkTracker — plain-text URLs through the port (#934)", () => {
  const url = "see http://b.io";

  it("asks for the hovered row's line once and hovers the URL in it", async () => {
    const port = new HeldPort();
    const { t, hovers } = tracker({ port });
    t.applyFrame(frame(0, { 1: { text: url } }));

    t.pointer([1, 6]);
    t.pointer([1, 7]);
    await port.answer(lineOf(1, url));
    t.applyFrame(frame(1, { 0: { text: "unrelated" } }));

    expect(port.asked).toEqual([1]);
    expect(hovers).toHaveLength(1);
    expect((hovers[0] as Link).uri).toBe("http://b.io");
  });

  it("discards an answer the screen has moved past, and asks again when the pointer moves", async () => {
    const port = new HeldPort();
    const { t, hovers } = tracker({ port });
    t.applyFrame(frame(0, { 1: { text: url } }));
    t.pointer([1, 6]);

    t.applyFrame(frame(1, { 1: { text: "rewritten" } })); // lands while the question is out
    await port.answer(lineOf(1, url));
    expect(hovers).toEqual([]);
    expect(port.asked).toEqual([1]);
    t.pointer([1, 7]);

    expect(port.asked).toEqual([1, 1]);
  });

  it("a frame never asks, however much output streams under a resting pointer", async () => {
    const port = new HeldPort();
    const { t } = tracker({ port });
    t.applyFrame(frame(0, { 1: { text: url } }));
    t.pointer([1, 6]);
    await port.answer(lineOf(1, url));

    for (let i = 0; i < 50; i++) {
      t.applyFrame(frame(1, { 2: { text: `line ${i} http://c${i}.io` } }, [], { top: 0, bottom: ROWS - 1, count: 1 }));
    }

    expect(port.asked).toEqual([1]);
  });

  it("keeps one question out at a time", async () => {
    const port = new HeldPort();
    const { t } = tracker({ port });
    t.applyFrame(frame(0, { 0: { text: "a" }, 1: { text: "b" }, 2: { text: "c" } }));

    t.pointer([0, 0]);
    t.pointer([1, 0]);
    t.pointer([2, 0]);
    expect(port.asked).toEqual([0]);

    await port.answer(lineOf(0, "a"));
    expect(port.asked).toEqual([0, 2]);
  });

  it("does not re-ask a blank row the pointer moves along while other rows change", async () => {
    const port = new HeldPort();
    const { t } = tracker({ port });
    t.applyFrame(frame(0, { 0: { text: "x" } }));
    t.pointer([2, 3]);
    await port.answer(undefined);

    t.applyFrame(frame(1, { 0: { text: "y" } }));
    t.pointer([2, 4]);
    t.applyFrame(frame(1, { 0: { text: "z" } }));
    t.pointer([2, 5]);

    expect(port.asked).toEqual([2]);
  });

  it("asks again once the cached line's row changes", async () => {
    const port = new HeldPort();
    const { t } = tracker({ port });
    t.applyFrame(frame(0, { 1: { text: url } }));
    t.pointer([1, 6]);
    await port.answer(lineOf(1, url));

    t.applyFrame(frame(1, { 1: { text: "gone" } }));
    t.pointer([1, 7]);

    expect(port.asked).toEqual([1, 1]);
  });

  it("asks again once the cached line's row gains text past its end", async () => {
    const port = new HeldPort();
    const { t } = tracker({ port });
    t.applyFrame(frame(0, { 1: { text: url } }));
    t.pointer([1, 6]);
    await port.answer(lineOf(1, url));

    t.applyFrame(frame(1, { 1: { text: `${url}/x` } })); // the URL grew
    t.pointer([1, 7]);

    expect(port.asked).toEqual([1, 1]);
  });

  it("an answer the screen never showed is asked again only after a frame and a motion", async () => {
    const port = new HeldPort();
    const { t } = tracker({ port });
    t.applyFrame(frame(0, { 1: { text: url } }));
    t.pointer([1, 6]);

    await port.answer(lineOf(1, "something else"));
    t.pointer([1, 7]);
    expect(port.asked).toEqual([1]); // same row, same frame

    t.applyFrame(frame(1, { 0: { text: "tick" } }));
    expect(port.asked).toEqual([1]);
    t.pointer([1, 8]);
    expect(port.asked).toEqual([1, 1]);
  });

  it("runs the consumer's pattern", async () => {
    const port = new HeldPort();
    const { t, hovers } = tracker({ port, regex: /https?:\/\/[a-z.]+/ });
    t.applyFrame(frame(0, { 0: { text: "go http://c.io/x" } }));
    t.pointer([0, 4]);

    await port.answer(lineOf(0, "go http://c.io/x"));

    expect((hovers[0] as Link).uri).toBe("http://c.io");
  });

  it("a resize forgets every cached line", async () => {
    const port = new HeldPort();
    const { t } = tracker({ port });
    t.applyFrame(frame(0, { 1: { text: url } }));
    t.pointer([1, 6]);
    await port.answer(lineOf(1, url));

    t.applyFrame({ ...frame(0, { 1: { text: url } }), cols: COLS } as DecodedFrame); // same size
    t.pointer([1, 7]);
    expect(port.asked).toEqual([1]);
    // A taller grid still showing the same row: only the resize can make it ask again.
    t.applyFrame({ ...frame(0, { 1: { text: url } }), rows: ROWS + 1 } as DecodedFrame);
    t.pointer([1, 8]);

    expect(port.asked).toEqual([1, 1]);
  });

  it("ignores an answer that lands after dispose", async () => {
    const port = new HeldPort();
    const { t, hovers } = tracker({ port });
    t.applyFrame(frame(0, { 1: { text: url } }));
    t.pointer([1, 6]);

    t.dispose();
    await port.answer(lineOf(1, url));

    expect(hovers).toEqual([]);
  });
});

describe("LinkTracker — what keeps a port answer current (#934 check pass)", () => {
  const FULL = "https://ex.com/aaaaa"; // exactly COLS wide

  it("a cached line whose row starts to wrap is asked again, and the longer answer is the link", async () => {
    const port = new HeldPort();
    const { t, hovers } = tracker({ port });
    t.applyFrame(frame(0, { 1: { text: FULL } }));
    t.pointer([1, 10], ev());
    await port.answer(lineOf(1, FULL));

    // The next keystroke goes to row 2; row 1's text is unchanged and it now soft-wraps.
    t.applyFrame(frame(1, { 1: { text: FULL, wraps: true }, 2: { text: "bbb" } }));
    t.pointer([1, 11], ev());
    expect(port.asked).toEqual([1, 1]);
    await port.answer(wrapped(1, FULL, "bbb"));

    expect((hovers.at(-1) as Link).uri).toBe(`${FULL}bbb`);
  });

  it("a cached line whose next row stopped continuing it is asked again", async () => {
    const port = new HeldPort();
    const { t } = tracker({ port });
    t.applyFrame(frame(0, { 1: { text: FULL, wraps: true }, 2: { text: "bbb" } }));
    t.pointer([1, 10], ev());
    await port.answer(wrapped(1, FULL, "bbb"));

    t.applyFrame(frame(1, { 1: { text: FULL }, 2: { text: "bbb" } })); // same text, no wrap any more
    t.pointer([1, 11], ev());

    expect(port.asked).toEqual([1, 1]);
  });

  it("a cached line that the row above now wraps into is asked again", async () => {
    const port = new HeldPort();
    const { t } = tracker({ port });
    t.applyFrame(frame(0, { 1: { text: "http://b.io" } }));
    t.pointer([1, 4], ev());
    await port.answer(lineOf(1, "http://b.io"));

    // Row 0 fills and soft-wraps into row 1, whose text is unchanged: row 1 is no longer a line's start.
    t.applyFrame(frame(1, { 0: { text: "x".repeat(COLS), wraps: true } }));
    t.pointer([1, 5], ev());

    expect(port.asked).toEqual([1, 1]);
  });

  it("an answer whose cells do not sit where its text is shown is dropped", async () => {
    const port = new HeldPort();
    const { t, hovers } = tracker({ port });
    t.applyFrame(frame(0, { 0: { text: "  see http://b.io" } }));
    t.pointer([0, 8], ev());

    // Right text, but mapped one column left of where the screen shows it.
    const line = lineOf(0, "  see http://b.io");
    await port.answer({ text: line.text, cells: line.cells.map(([r, c]) => [r, c - 1] as [number, number]) });

    expect(hovers).toEqual([]);
  });

  it("a short answer that misses its row's wrap is not kept, and the whole line is", async () => {
    const port = new HeldPort();
    const { t, hovers } = tracker({ port });
    t.applyFrame(frame(0, { 1: { text: FULL, wraps: true }, 2: { text: "bbb" } }));
    t.pointer([1, 10], ev());
    await port.answer(lineOf(1, FULL)); // a stale, short answer that still matches the text…
    expect(hovers).toEqual([]); // …but not the wrap, so it is not kept
    t.applyFrame(frame(1, { 0: { text: "tick" } }));
    t.pointer([1, 11], ev());
    await port.answer(wrapped(1, FULL, "bbb"));

    expect((hovers.at(-1) as Link).uri).toBe(`${FULL}bbb`);
  });

  it("a scroll carries the cached line with it, without asking again", async () => {
    const port = new HeldPort();
    const { t, hovers } = tracker({ port });
    const url = "see http://b.io";
    t.applyFrame(frame(0, { 2: { text: url } }));
    t.pointer([2, 6], ev());
    await port.answer(lineOf(2, url));

    // Output scrolls the whole screen up a row: the line is now on row 1, and so is the pointer.
    t.applyFrame(frame(1, { 2: { text: "" } }, [], { top: 0, bottom: ROWS - 1, count: 1 }));
    t.pointer([1, 6], ev());

    expect(port.asked).toEqual([2]);
    expect((hovers.at(-1) as Link).cells[0]).toEqual([1, 4]);
  });

  it("a line that went stale while the pointer was away is asked again when it returns", async () => {
    const port = new HeldPort();
    const { t } = tracker({ port });
    const url = "see http://b.io";
    t.applyFrame(frame(0, { 1: { text: url } }));
    t.pointer([1, 6], ev());
    await port.answer(lineOf(1, url));
    t.pointer(undefined);

    t.applyFrame(frame(1, { 1: { text: "gone" } }));
    expect(port.asked).toEqual([1]);
    t.pointer([1, 2], ev());

    expect(port.asked).toEqual([1, 1]);
  });

  it("the trailing half of a wide char inside a URL is part of the link", async () => {
    const port = new HeldPort();
    const { t, hovers, opened } = tracker({ port });
    const url = "https://a.org/한x"; // 한 on columns 14-15
    t.applyFrame(frame(0, { 0: { text: url } }));
    t.pointer([0, 15], ev());
    await port.answer(wrapped(0, url));

    expect((hovers.at(-1) as Link).uri).toBe(url);
    t.press([0, 15], ev());
    t.release([0, 15], ev());
    expect(opened.map(([u]) => u)).toEqual([url]);
  });

  it("a port that throws is an answer of no line, not a stuck question", () => {
    let calls = 0;
    const { t } = tracker({
      port: {
        lineAt: () => {
          calls++;
          throw new Error("ipc down");
        },
      },
    });
    t.applyFrame(frame(0, { 0: { text: "x" } }));

    expect(() => t.pointer([0, 0], ev())).not.toThrow();
    t.applyFrame(frame(1, { 0: { text: "y" } }));
    t.pointer([0, 1], ev());

    expect(calls).toBe(2);
  });
});

describe("LinkTracker — press, drag and the consumer's gate (#934 check pass)", () => {
  it("a press that moves off its cell before the release opens nothing", () => {
    const { t, opened } = tracker();
    t.applyFrame(frame(0, { 0: { text: "docs", link: 1 } }, ["http://a.io"]));

    t.press([0, 0], ev());
    t.drag([0, 2]);
    t.release([0, 2], ev());

    expect(opened).toEqual([]);
  });

  it("a drag that stays on the pressed cell still opens", () => {
    const { t, opened } = tracker();
    t.applyFrame(frame(0, { 0: { text: "docs", link: 1 } }, ["http://a.io"]));

    t.press([0, 1], ev());
    t.drag([0, 1]);
    t.release([0, 1], ev());

    expect(opened.map(([u]) => u)).toEqual(["http://a.io"]);
  });

  it("hover asks the consumer's gate the press asks", () => {
    const { t, hovers } = tracker({ activates: (e) => e.ctrlKey });
    t.applyFrame(frame(0, { 0: { text: "docs", link: 1 } }, ["http://a.io"]));

    t.pointer([0, 1], ev());
    expect(hovers).toEqual([]);
    t.pointer([0, 1], ev({ ctrlKey: true }));

    expect((hovers.at(-1) as Link).uri).toBe("http://a.io");
  });
});

describe("LinkTracker — a pointer cell outside the mirror (#934 reopen)", () => {
  // The pointer's grid is the consumer's geometry; the mirror's is the last frame's. They differ
  // until the frame after a resize lands.
  it("a row below the mirror is no cell: no throw, the hover drops, the port is not asked", () => {
    const port = new HeldPort();
    const { t, hovers } = tracker({ port });
    t.applyFrame(frame(0, { 0: { text: "docs", link: 1 } }, ["http://a.io"]));
    t.pointer([0, 1]);

    // The first row past the mirror, and one far past it.
    expect(() => t.pointer([ROWS, COLS - 1])).not.toThrow();
    expect(() => t.pointer([ROWS + 8, 0])).not.toThrow();

    expect(hovers.at(-1)).toBe("leave");
    expect(port.asked).toEqual([0]);
  });

  it("a column past the mirror's width is no cell, not the next row's cell", () => {
    const port = new HeldPort();
    const { t, hovers } = tracker({ port });
    t.applyFrame(frame(0, { 1: { text: "한docs", link: 1 } }, ["http://a.io"]));

    // Row-major, (0, COLS + 1) lands on (1, 1) — the spacer of 한, inside the link.
    t.pointer([0, COLS]);
    t.pointer([0, COLS + 1]);

    expect(hovers).toEqual([]);
    expect(port.asked).toEqual([]);
  });

  it("a press and release below the mirror open nothing and do not throw", () => {
    const { t, opened } = tracker();
    t.applyFrame(frame(0, { 0: { text: "docs", link: 1 } }, ["http://a.io"]));

    expect(() => {
      t.press([ROWS + 8, 1], ev());
      t.drag([ROWS + 8, 2]);
      t.release([ROWS + 8, 1], ev());
      t.press([0, 1], ev());
      t.release([ROWS + 8, 1], ev());
    }).not.toThrow();

    expect(opened).toEqual([]);
  });
});

describe("LinkTracker — telling the consumer which link is hovered (#1129)", () => {
  /** A tracker whose consumer records what it is told, as `[uri, event]` or `"leave"`. */
  function listening(options: Partial<LinkOptions> = {}) {
    const told: Array<[string, MouseEventLike] | "leave"> = [];
    const { t } = tracker({
      onHover: (uri, e) => told.push([uri, e]),
      onLeave: () => told.push("leave"),
      ...options,
    });
    return { t, told };
  }
  const docs = () => frame(0, { 0: { text: "docs", link: 1 } }, ["http://a.io"]);

  it("hands over the link's URI with the motion that reached it, once while it stays there", () => {
    const { t, told } = listening();
    t.applyFrame(docs());
    const first = ev({ clientX: 1 });

    t.pointer([0, 1], first);
    t.pointer([0, 2], ev({ clientX: 2 }));

    expect(told).toEqual([["http://a.io", first]]);
  });

  it("a URL found under a resting pointer is handed over with the last motion", async () => {
    const port = new HeldPort();
    const { t, told } = listening({ port });
    t.applyFrame(frame(0, { 0: { text: "see http://b.io" } }));
    const last = ev({ clientX: 2 });
    t.pointer([0, 5], ev({ clientX: 1 }));
    t.pointer([0, 6], last);
    expect(told).toEqual([]);

    await port.answer(lineOf(0, "see http://b.io"));

    expect(told).toEqual([["http://b.io", last]]);
  });

  it("says the hover ended when the pointer is over no cell, once", () => {
    const { t, told } = listening();
    t.applyFrame(docs());
    t.pointer([0, 1], ev());

    t.pointer(undefined);
    t.pointer(undefined);

    expect(told.slice(1)).toEqual(["leave"]);
  });

  it("says the hover ended when a frame removes the link under a resting pointer", () => {
    const { t, told } = listening();
    t.applyFrame(docs());
    t.pointer([0, 1], ev());

    t.applyFrame(frame(1, { 0: { text: "gone" } }));
    t.announce();

    expect(told.slice(1)).toEqual(["leave"]);
  });

  it("says the hover ended when the consumer's gate answers no", () => {
    const { t, told } = listening({ activates: (e) => e.ctrlKey });
    t.applyFrame(docs());
    t.pointer([0, 1], ev({ ctrlKey: true }));

    t.pointer([0, 1], ev());

    expect(told.slice(1)).toEqual(["leave"]);
  });

  it("says the hover ended when the widget is disposed on a link, and nothing when it is not", () => {
    const on = listening();
    on.t.applyFrame(docs());
    on.t.pointer([0, 1], ev());
    const off = listening();
    off.t.applyFrame(docs());

    on.t.dispose();
    off.t.dispose();

    expect(on.told.slice(1)).toEqual(["leave"]);
    expect(off.told).toEqual([]);
  });

  it("ends one link before the next begins", () => {
    const { t, told } = listening();
    t.applyFrame(frame(0, { 0: { text: "docs", link: 1 }, 1: { text: "site", link: 2 } }, ["http://a.io", "http://b.io"]));
    const second = ev({ clientX: 2 });

    t.pointer([0, 1], ev());
    t.pointer([1, 1], second);

    expect(told.slice(1)).toEqual(["leave", ["http://b.io", second]]);
  });

  it("during a frame waits for `announce`, and tells only what the frame left standing", () => {
    const told: string[] = [];
    let inFrame = false;
    const { t } = tracker({ onHover: (uri) => told.push(uri), onLeave: () => told.push("leave") }, () => inFrame);
    t.applyFrame(frame(0, {}));
    t.pointer([0, 1], ev());

    // A frame that draws a link under the pointer and hands presses to the application.
    inFrame = true;
    t.applyFrame(frame(1, { 0: { text: "docs", link: 1 } }, ["http://a.io"]));
    t.pointer(undefined);
    inFrame = false;
    t.announce();
    expect(told).toEqual([]);

    inFrame = true;
    t.pointer([0, 1], ev());
    expect(told).toEqual([]);
    inFrame = false;
    t.announce();
    expect(told).toEqual(["http://a.io"]);
  });

  it("a hook that disposes the widget hears the end of that hover and no more", () => {
    const told: string[] = [];
    const { t } = tracker({
      onHover: (uri) => {
        told.push(uri);
        t.dispose();
      },
      onLeave: () => told.push("leave"),
    });
    t.applyFrame(docs());

    t.pointer([0, 1], ev());
    t.pointer([0, 9], ev());

    expect(told).toEqual(["http://a.io", "leave"]);
  });

  it("disposing from the end of one hover does not begin the next", () => {
    const told: string[] = [];
    const { t } = tracker({
      onHover: (uri) => told.push(uri),
      onLeave: () => {
        told.push("leave");
        t.dispose();
      },
    });
    t.applyFrame(frame(0, { 0: { text: "docs", link: 1 }, 1: { text: "site", link: 2 } }, ["http://a.io", "http://b.io"]));

    t.pointer([0, 1], ev());
    t.pointer([1, 1], ev());

    expect(told).toEqual(["http://a.io", "leave"]);
  });
});

describe("LinkTracker — a link only a click with Shift would open (#1130)", () => {
  type Told = [hook: "onHover" | "onHoverNeedsShift", uri: string, ev: MouseEventLike, spans: number[]] | "leave";
  function listening(options: Partial<LinkOptions> = {}, inFrame: () => boolean = () => false) {
    const told: Told[] = [];
    const { t, hovers } = tracker(
      {
        onHover: (uri, e, spans) => told.push(["onHover", uri, e, [...spans]]),
        onHoverNeedsShift: (uri, e, spans) => told.push(["onHoverNeedsShift", uri, e, [...spans]]),
        onLeave: () => told.push("leave"),
        ...options,
      },
      inFrame,
    );
    return { t, told, hovers };
  }
  const URI = "http://a.io";
  const docs = () => frame(0, { 0: { text: "docs", link: 1 } }, [URI]);
  const hook = (e: Told): string => (e === "leave" ? e : e[0]);

  it("comes through its own hook with the motion and the link's cells, and nothing is drawn", () => {
    const { t, told, hovers } = listening();
    t.applyFrame(docs());
    const first = ev({ clientX: 1 });

    t.pointer([0, 1], first, true);
    t.pointer([0, 2], ev({ clientX: 2 }), true);

    expect(told).toEqual([["onHoverNeedsShift", URI, first, [0, 0, 3]]]);
    expect(hovers).toEqual([]);

    t.pointer([0, 9], ev(), true);

    expect(told.slice(1)).toEqual(["leave"]);
    expect(hovers).toEqual([]);
  });

  it("`onHover` hands over the link's cells too, one span per row it covers", () => {
    const { t, told } = listening();
    t.applyFrame(frame(0, { 0: { text: "x".repeat(COLS), link: 1, wraps: true }, 1: { text: "docs", link: 1 } }, [URI]));
    const e = ev();

    t.pointer([1, 1], e);

    expect(told).toEqual([["onHover", URI, e, [0, 0, COLS - 1, 1, 0, 3]]]);
  });

  it("goes from one hook to the other as Shift comes and goes with the motion, and the drawing with it", () => {
    const { t, told, hovers } = listening();
    t.applyFrame(docs());

    t.pointer([0, 1], ev(), true);
    t.pointer([0, 1], ev({ shiftKey: true }), false);
    expect(told.map(hook)).toEqual(["onHoverNeedsShift", "leave", "onHover"]);
    expect(hovers.map((h) => (h === "leave" ? h : h.uri))).toEqual([URI]);
    t.pointer([0, 1], ev(), true);

    expect(told.map(hook).slice(3)).toEqual(["leave", "onHoverNeedsShift"]);
    expect(hovers.at(-1)).toBe("leave");
  });

  it.each([
    ["starts", false, true, "onHover", "onHoverNeedsShift"],
    ["stops", true, false, "onHoverNeedsShift", "onHover"],
  ])("a frame that %s the tracking tells the change once it is presented", (_name, was, is, before, after) => {
    let inFrame = false;
    const { t, told } = listening({}, () => inFrame);
    t.applyFrame(docs());
    const e = ev();
    t.pointer([0, 1], e, was);

    inFrame = true;
    t.applyFrame(frame(1, { 2: { text: "tick" } }));
    t.pointer([0, 1], e, is);
    expect(told.map(hook)).toEqual([before]);
    inFrame = false;
    t.announce();

    expect(told.map(hook)).toEqual([before, "leave", after]);
  });

  it("without the hook is no hover: nothing told or drawn, and neither the port nor the gate is asked", () => {
    const port = new HeldPort();
    let gate = 0;
    const { t, told, hovers } = listening({ onHoverNeedsShift: undefined, port, activates: () => (gate++, true) });
    t.applyFrame(docs());

    t.pointer([0, 1], ev(), true);
    t.pointer([1, 1], ev(), true);

    expect({ told, hovers, asked: port.asked, gate }).toEqual({ told: [], hovers: [], asked: [], gate: 0 });
  });

  it("asks the port, and hands over the URL it answers", async () => {
    const port = new HeldPort();
    const { t, told } = listening({ port });
    t.applyFrame(frame(0, { 0: { text: "see http://b.io" } }));
    const e = ev();

    t.pointer([0, 5], e, true);
    expect(port.asked).toEqual([0]);
    await port.answer(lineOf(0, "see http://b.io"));

    expect(told).toEqual([["onHoverNeedsShift", "http://b.io", e, [0, 4, 14]]]);
  });

  it("asks the consumer's gate about the click that would open it: this motion's fields, with Shift", () => {
    // A DOM event's fields are getters on its prototype.
    class DomLike {
      get clientX() { return 7; }
      get clientY() { return 8; }
      get button() { return 0; }
      get buttons() { return 0; }
      get shiftKey() { return false; }
      get altKey() { return true; }
      get ctrlKey() { return true; }
      get metaKey() { return true; }
      get timeStamp() { return 9; }
    }
    const asked: MouseEventLike[] = [];
    let answer = true;
    const { t, told } = listening({ activates: (e) => (asked.push(e), answer) });
    t.applyFrame(docs());
    const motion = new DomLike();

    t.pointer([0, 1], motion, true);
    expect(asked).toEqual([
      { clientX: 7, clientY: 8, button: 0, buttons: 0, shiftKey: true, altKey: true, ctrlKey: true, metaKey: true, timeStamp: 9 },
    ]);
    expect(told).toEqual([["onHoverNeedsShift", URI, motion, [0, 0, 3]]]);
    answer = false;
    t.pointer([0, 1], motion, true);
    expect(told.slice(1)).toEqual(["leave"]);

    // Of a click the widget keeps anyway, the motion itself.
    t.pointer([0, 1], motion, false);
    expect(asked.at(-1)).toBe(motion);
  });

  it("ends and begins again where a frame moves the link, with its new cells", () => {
    const { t, told } = listening();
    t.applyFrame(docs());
    t.pointer([0, 1], ev(), true);

    t.applyFrame(frame(1, { 0: { text: "documents", link: 1 } }, [URI]));
    t.announce();

    expect(told.map((e) => (e === "leave" ? e : e[3]))).toEqual([[0, 0, 3], "leave", [0, 0, 8]]);
  });

  it("ends when the widget is disposed on it", () => {
    const { t, told } = listening();
    t.applyFrame(docs());
    t.pointer([0, 1], ev(), true);

    t.dispose();

    expect(told.map(hook)).toEqual(["onHoverNeedsShift", "leave"]);
  });

  it.each([
    ["ends in a wide char", "http://a.io/한", [1, 0, 13]],
    ["goes on after one", "http://a.io/한x", [1, 0, 14]],
    ["holds two in a row", "http://a.io/한한", [1, 0, 15]],
  ])("hands over both halves of a wide char, found in text or declared: a link that %s", async (_name, text, spans) => {
    const port = new HeldPort();
    const found = listening({ port });
    found.t.applyFrame(frame(0, { 1: { text } }));
    found.t.pointer([1, 0], ev(), true);
    await port.answer(lineOf(1, text));
    const declared = listening();
    declared.t.applyFrame(frame(0, { 1: { text, link: 1 } }, [text]));
    declared.t.pointer([1, 0], ev(), true);

    expect(found.told.map((e) => (e === "leave" ? e : e[3]))).toEqual([spans]);
    expect(declared.told.map((e) => (e === "leave" ? e : e[3]))).toEqual([spans]);
  });

  it("hands over a cell that holds two characters once", async () => {
    const port = new HeldPort();
    const { t, told } = listening({ port });
    // Core names the cell of a combining mark once per character in it.
    const plain = frame(0, { 1: { text: "http://a.io/ex" } });
    t.applyFrame({ ...plain, extra: [...Array(12).fill(0), 1, ...Array(COLS - 13).fill(0)], sideTable: ["\u0301"] });
    t.pointer([1, 0], ev(), true);
    const cells = [...Array(13).keys(), 12, 13].map((col) => [1, col] as [number, number]);
    await port.answer({ text: "http://a.io/e\u0301x", cells });

    expect(told.map((e) => (e === "leave" ? e : e[3]))).toEqual([[1, 0, 13]]);
  });

  it("hands over only the rows on screen of a link that wraps in from above, and stops at the last column", async () => {
    const port = new HeldPort();
    const { t, told } = listening({ port });
    const tail = "한".repeat(COLS / 2);
    t.applyFrame(frame(0, { 0: { text: tail } }));
    t.pointer([0, 0], ev(), true);
    await port.answer(wrapped(-1, "http://a.io/".padEnd(COLS, "x"), tail));

    expect(told.map((e) => (e === "leave" ? e : e[3]))).toEqual([[0, 0, COLS - 1]]);
  });

  it("hands over only the rows on screen of a link that wraps out past the bottom", async () => {
    const port = new HeldPort();
    const { t, told } = listening({ port });
    const head = "http://a.io/".padEnd(COLS, "x");
    t.applyFrame(frame(0, { [ROWS - 1]: { text: head, wraps: true } }));
    t.pointer([ROWS - 1, 0], ev(), true);
    await port.answer(wrapped(ROWS - 1, head, "한한"));

    expect(told.map((e) => (e === "leave" ? e : e[3]))).toEqual([[ROWS - 1, 0, COLS - 1]]);
  });

  it("hands over a wide char with a mark on it as its two cells", async () => {
    const port = new HeldPort();
    const { t, told } = listening({ port });
    const plain = frame(0, { 1: { text: "http://a.io/한x" } });
    t.applyFrame({ ...plain, extra: [...Array(12).fill(0), 1, ...Array(COLS - 13).fill(0)], sideTable: ["\u0301"] });
    t.pointer([1, 0], ev(), true);
    const cells = [...Array(13).keys(), 12, 14].map((col) => [1, col] as [number, number]);
    await port.answer({ text: "http://a.io/한\u0301x", cells });

    expect(told.map((e) => (e === "leave" ? e : e[3]))).toEqual([[1, 0, 14]]);
  });

  it("hears nothing after dispose, whatever the pointer does", () => {
    const { t, told, hovers } = listening();
    t.applyFrame(docs());

    t.dispose();
    t.pointer([0, 1], ev(), true);
    t.pointer([0, 1], ev());

    expect({ told, hovers }).toEqual({ told: [], hovers: [] });
  });

  it("counts the two halves of a wide char as one cell, and no cell as none", () => {
    const { t } = listening();
    t.applyFrame(frame(0, { 0: { text: "한docs", link: 1 } }, [URI]));

    expect([t.sameCell([0, 0], [0, 1]), t.sameCell([0, 1], [0, 0]), t.sameCell([0, 2], [0, 2])]).toEqual([true, true, true]);
    expect([
      t.sameCell([0, 0], [0, 2]),
      t.sameCell([0, 0], [1, 0]),
      t.sameCell([0, 0], undefined),
      t.sameCell(undefined, undefined),
      t.sameCell([ROWS, 0], [ROWS, 0]),
    ]).toEqual([false, false, false, false, false]);
  });
});
