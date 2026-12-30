import { describe, expect, it } from "vitest";
import { MouseEvents, type CellGeometry } from "../src/input";
import { LinkTracker } from "../src/link-tracker";
import type { LinkPort, LogicalLine } from "../src/links";
import { PointerRouter, type PointerEventLike } from "../src/pointer";
import { SelectionController, StubSelectionPort } from "../src/selection";
import type { DecodedFrame } from "../src/types";
import { COLS, F, frame, ROWS } from "./fixtures/link-frame";
import { at, GEOM, shift } from "./fixtures/pointer-event";

const BOX: CellGeometry = { ...GEOM, cols: COLS, rows: ROWS };
const TRACKING = MouseEvents.Down | MouseEvents.Up;
const URI = "http://a.io";

/** The widget's own router, selection and links over one screen: a link on row 0, columns 0..3
 * (`docs`), plain text on rows 1 and 2. */
function rig(
  opts: { mask?: number; activates?: (ev: { ctrlKey: boolean }) => boolean; port?: LinkPort; needsShift?: boolean } = {},
) {
  const state = { mask: opts.mask ?? 0 };
  const port = new StubSelectionPort();
  const primary: string[] = [];
  const opened: string[] = [];
  /** What the consumer's hover hooks heard, and what the widget draws: a URI, or "leave". */
  const told: string[] = [];
  const shown: string[] = [];
  const selection = new SelectionController(port, () => BOX, {
    getRows: () => ROWS,
    onPrimarySelection: (text) => primary.push(text),
  });
  const links = new LinkTracker({
    flagBits: F,
    options: {
      onActivate: (uri) => opened.push(uri),
      onHover: (uri) => told.push(uri),
      onLeave: () => told.push("leave"),
      ...(opts.needsShift ? { onHoverNeedsShift: (uri: string) => told.push(`Shift: ${uri}`) } : {}),
      ...(opts.activates ? { activates: opts.activates } : {}),
      ...(opts.port ? { port: opts.port } : {}),
    },
    onHover: (link) => shown.push(link.uri),
    onLeave: () => shown.push("leave"),
    inFrame: () => false,
  });
  links.applyFrame(frame(0, { 0: { text: "docs", link: 1 }, 1: { text: "plain" }, 2: { text: "more" } }, [URI]));
  const router = new PointerRouter({
    mask: () => state.mask,
    getGeometry: () => BOX,
    send: () => {},
    local: selection,
    links,
    setTicking: () => {},
  });
  /** A frame as `Terminal` feeds one: the links, the hover's question again, then the hooks. */
  const feed = (f: DecodedFrame): void => {
    links.applyFrame(f);
    router.refresh();
    links.announce();
  };
  const click = (down: PointerEventLike): void => {
    router.down(down);
    router.up({ ...down, buttons: 0 });
  };
  /** Select columns 0..3 of row 2, and forget the calls that took. */
  const selectText = (): void => {
    selection.mouseDown(at(0, 2), 1);
    selection.mouseMove(at(3, 2));
    selection.mouseUp(at(3, 2));
    port.calls.length = 0;
  };
  return { router, links, selection, port, primary, opened, told, shown, state, feed, click, selectText };
}

describe("Shift and a click on a link (#1129)", () => {
  it("opens the link and leaves the selection a drag made as it was", () => {
    const { click, port, opened, selectText } = rig();
    selectText();

    click(shift(1, 0));

    expect(opened).toEqual([URI]);
    expect(port.calls).toEqual([]);
  });

  it("opens the link and begins no selection where there was none", () => {
    const { click, port, opened } = rig();

    click(shift(1, 0));

    expect(opened).toEqual([URI]);
    expect(port.calls).toEqual([]);
  });

  it("does the same over an application that tracks presses", () => {
    const { click, port, opened, selectText } = rig({ mask: TRACKING });
    selectText();

    click(shift(1, 0));

    expect(opened).toEqual([URI]);
    expect(port.calls).toEqual([]);
  });

  it("a hand that shakes inside the pressed cell is still a click", () => {
    const { router, port, opened, selectText } = rig();
    selectText();

    router.down(shift(1, 0));
    router.move(shift(1, 0, { clientX: 17 }));
    router.up(shift(1, 0, { clientX: 17, buttons: 0 }));

    expect(opened).toEqual([URI]);
    expect(port.calls).toEqual([]);
  });

  it("after a drag whose release never arrived, ends that drag: typing then drops the selection", () => {
    const { router, selection, port, opened, click } = rig();
    router.down(at(0, 2));
    router.move(at(3, 2, { buttons: 1 }));
    port.calls.length = 0;

    click(shift(1, 0));
    expect(opened).toEqual([URI]);
    expect(port.calls).toEqual([]);
    selection.clear();

    expect(port.calls).toEqual([{ kind: "clear" }]);
  });

  it("a click where a frame took the link away meanwhile does nothing at all", () => {
    const { router, links, port, opened, selectText } = rig();
    selectText();

    router.down(shift(1, 0));
    links.applyFrame(frame(1, { 0: { text: "gone" } }));
    router.up(shift(1, 0, { buttons: 0 }));

    expect(opened).toEqual([]);
    expect(port.calls).toEqual([]);
  });
});

describe("Shift and a drag that starts on a link (#1129)", () => {
  it("extends the selection from the pressed cell once the pointer leaves it, and opens nothing", () => {
    const { router, port, opened, selectText } = rig();
    selectText();

    router.down(shift(1, 0));
    router.move(shift(2, 0));
    router.move(shift(4, 1));
    router.up(shift(4, 1, { buttons: 0 }));

    expect(opened).toEqual([]);
    expect(port.calls).toEqual([
      { kind: "extend", row: 0, col: 1, side: "left" },
      { kind: "extend", row: 0, col: 2, side: "left" },
      { kind: "extend", row: 1, col: 4, side: "left" },
    ]);
  });

  it("begins a selection at the pressed cell over an application that tracks presses", () => {
    const { router, port, opened, selectText } = rig({ mask: TRACKING });
    selectText();

    router.down(shift(1, 0));
    router.move(shift(3, 0));
    router.up(shift(3, 0, { buttons: 0 }));

    expect(opened).toEqual([]);
    expect(port.calls).toEqual([
      { kind: "begin", row: 0, col: 1, side: "left", ty: "char" },
      { kind: "extend", row: 0, col: 3, side: "left" },
    ]);
  });

  it("feeds the primary buffer at its release, as any drag does", async () => {
    const { router, port, primary } = rig();
    port.textValue = "docs";

    router.down(shift(0, 0));
    router.move(shift(3, 0));
    router.up(shift(3, 0, { buttons: 0 }));
    await Promise.resolve();
    await Promise.resolve();

    expect(primary).toEqual(["docs"]);
  });
});

describe("what a press on a link still does as before (#1129)", () => {
  it("Shift and a click off any link extends the selection", () => {
    const { click, port, opened, selectText } = rig();
    selectText();

    click(shift(2, 1));

    expect(opened).toEqual([]);
    expect(port.calls).toEqual([{ kind: "extend", row: 1, col: 2, side: "left" }]);
  });

  it("Shift and a click on a link the consumer's gate refuses extends the selection", () => {
    const { click, port, opened, selectText } = rig({ activates: (ev) => ev.ctrlKey });
    selectText();

    click(shift(1, 0));

    expect(opened).toEqual([]);
    expect(port.calls).toEqual([{ kind: "extend", row: 0, col: 1, side: "left" }]);
  });

  it("a click on a link without Shift begins a selection and opens it", () => {
    const { click, port, opened, selectText } = rig();
    selectText();

    click(at(1, 0));

    expect(opened).toEqual([URI]);
    expect(port.calls).toEqual([{ kind: "begin", row: 0, col: 1, side: "left", ty: "char" }]);
  });
});

describe("another button released while the primary one is held on a link (#1129)", () => {
  it.each([
    ["without Shift", at],
    ["with Shift", shift],
  ])("opens nothing, and the primary release still does, %s", (_name, ev) => {
    const { router, opened } = rig();

    router.down(ev(1, 0, { buttons: 1 }));
    router.down(ev(1, 0, { button: 2, buttons: 3 }));
    router.up(ev(1, 0, { button: 2, buttons: 1 }));
    expect(opened).toEqual([]);
    router.up(ev(1, 0, { buttons: 0 }));

    expect(opened).toEqual([URI]);
  });

  it("leaves a selection drag running", () => {
    const { router, port, opened } = rig();

    router.down(at(1, 0, { buttons: 1 }));
    router.move(at(3, 0, { buttons: 1 }));
    router.down(at(3, 0, { button: 2, buttons: 3 }));
    router.up(at(3, 0, { button: 2, buttons: 1 }));
    router.move(at(4, 1, { buttons: 1 }));

    expect(opened).toEqual([]);
    expect(port.calls.at(-1)).toEqual({ kind: "extend", row: 1, col: 4, side: "left" });
  });

  it("opens nothing even where the primary release never arrived", () => {
    const { router, opened } = rig();

    router.down(at(1, 0, { buttons: 1 }));
    router.down(at(1, 0, { button: 2, buttons: 2 }));
    router.up(at(1, 0, { button: 2, buttons: 0 }));

    expect(router.active).toBe(false);
    expect(opened).toEqual([]);
  });
});

describe("a double click on a link (#1129)", () => {
  it.each([
    ["", 0],
    [" over an application that tracks presses", TRACKING],
  ])("with Shift opens it once and leaves the selection as it was%s", (_where, mask) => {
    const { click, port, opened, selectText } = rig({ mask });
    selectText();

    click(shift(1, 0));
    click(shift(1, 0, { detail: 2 }));
    click(shift(1, 0, { detail: 3 }));

    expect(opened).toEqual([URI]);
    expect(port.calls).toEqual([]);
  });

  it("with Shift, dragged off the cell by its second press, begins a word selection there", () => {
    const { router, click, port, opened, selectText } = rig({ mask: TRACKING });
    selectText();
    click(shift(1, 0));

    router.down(shift(1, 0, { detail: 2 }));
    router.move(shift(3, 0));
    router.up(shift(3, 0, { buttons: 0 }));

    expect(opened).toEqual([URI]);
    expect(port.calls).toEqual([
      { kind: "begin", row: 0, col: 1, side: "left", ty: "word" },
      { kind: "extend", row: 0, col: 3, side: "left" },
    ]);
  });

  it("without Shift opens it once and selects the word", () => {
    const { click, port, opened } = rig();

    click(at(1, 0));
    click(at(1, 0, { detail: 2 }));

    expect(opened).toEqual([URI]);
    expect(port.calls.at(-1)).toEqual({ kind: "begin", row: 0, col: 1, side: "left", ty: "word" });
  });

  it("keeps the hover while its second press shakes inside the cell", () => {
    const { router, click, told } = rig();
    router.hover(at(1, 0));
    click(at(1, 0));

    router.down(at(1, 0, { detail: 2 }));
    router.move(at(1, 0, { clientX: 17, buttons: 1 }));
    expect(told).toEqual([URI]);
    router.move(at(2, 0, { buttons: 1 }));

    expect(told).toEqual([URI, "leave"]);
  });
});

describe("a drag that starts on a link ends its hover (#1129)", () => {
  const held = { buttons: 1 };

  it.each([
    ["without Shift", at],
    ["with Shift", shift],
  ])("once the pointer leaves the pressed cell, %s", (_name, ev) => {
    const { router, told, shown } = rig();
    router.hover(ev(1, 0, { buttons: 0 }));

    router.down(ev(1, 0, held));
    router.move(ev(1, 0, { ...held, clientX: 17 }));
    expect(told).toEqual([URI]);
    router.move(ev(2, 0, held));

    expect(told).toEqual([URI, "leave"]);
    expect(shown).toEqual([URI, "leave"]);
  });

  it("no frame brings it back, during the drag or after its release; the next motion over a link does", () => {
    const { router, told, shown, feed } = rig();
    router.hover(at(1, 0));
    router.down(at(1, 0, held));
    router.move(at(4, 1, held));

    feed(frame(1, { 2: { text: "tick" } }));
    router.move(at(2, 0, held));
    feed(frame(1, { 2: { text: "tock" } }));
    router.up(at(4, 1));
    feed(frame(1, { 2: { text: "tick" } }));
    expect(told).toEqual([URI, "leave"]);
    expect(shown).toEqual([URI, "leave"]);
    router.hover(at(3, 0));

    expect(told).toEqual([URI, "leave", URI]);
  });

  it("a port answer that lands during the drag begins no hover", async () => {
    const text = "see http://b.io";
    let answer!: (line: LogicalLine) => void;
    const { router, told, shown, feed } = rig({ port: { lineAt: () => new Promise((resolve) => (answer = resolve)) } });
    feed(frame(1, { 1: { text } }));
    router.hover(at(6, 1));
    router.down(at(6, 1, held));
    router.move(at(8, 1, held));

    answer({ text, cells: [...text].map((_, col) => [1, col] as [number, number]) });
    await Promise.resolve();
    await Promise.resolve();
    expect(told).toEqual([]);
    expect(shown).toEqual([]);
    router.up(at(8, 1));
    router.hover(at(9, 1));

    expect(told).toEqual(["http://b.io"]);
  });
});

describe("a hovered link only a click with Shift would open (#1130)", () => {
  const held = { buttons: 1 };
  const SHIFT_URI = `Shift: ${URI}`;

  it("a Shift click at the resting pointer opens it, and no motion of the click ends the hover", () => {
    const { router, click, port, opened, told, shown } = rig({ mask: TRACKING, needsShift: true });
    router.hover(at(1, 0));

    click(shift(1, 0));

    expect(opened).toEqual([URI]);
    expect(port.calls).toEqual([]);
    expect(told).toEqual([SHIFT_URI]);
    expect(shown).toEqual([]);
  });

  it("a plain click there is the application's: it opens nothing and leaves the hover", () => {
    const { router, click, opened, told } = rig({ mask: TRACKING, needsShift: true });
    router.hover(at(1, 0));

    click(at(1, 0));

    expect(opened).toEqual([]);
    expect(told).toEqual([SHIFT_URI]);
  });

  it("a drag the application is told of ends it off the pressed cell; no frame brings it back, the next motion does", () => {
    const { router, told, feed } = rig({ mask: TRACKING | MouseEvents.Drag, needsShift: true });
    router.hover(at(1, 0));

    router.down(at(1, 0, held));
    router.move(at(1, 0, { ...held, clientX: 17 }));
    expect(told).toEqual([SHIFT_URI]);
    router.move(at(2, 0, held));
    expect(told).toEqual([SHIFT_URI, "leave"]);
    feed(frame(1, { 2: { text: "tick" } }));
    router.move(at(1, 0, held));
    feed(frame(1, { 2: { text: "tock" } }));
    router.up(at(1, 0));
    feed(frame(1, { 2: { text: "tick" } }));
    expect(told).toEqual([SHIFT_URI, "leave"]);
    router.hover(at(3, 0));

    expect(told).toEqual([SHIFT_URI, "leave", SHIFT_URI]);
  });

  it("a port answer that lands during that drag begins no hover", async () => {
    const text = "see http://b.io";
    let answer!: (line: LogicalLine) => void;
    const { router, told, feed } = rig({
      mask: TRACKING,
      needsShift: true,
      port: { lineAt: () => new Promise((resolve) => (answer = resolve)) },
    });
    feed(frame(1, { 1: { text } }));
    router.hover(at(6, 1));
    router.down(at(6, 1, held));
    router.move(at(8, 1, held));

    answer({ text, cells: [...text].map((_, col) => [1, col] as [number, number]) });
    await Promise.resolve();
    await Promise.resolve();
    expect(told).toEqual([]);
    router.up(at(8, 1));
    router.hover(at(9, 1));

    expect(told).toEqual(["Shift: http://b.io"]);
  });

  it("ends when the application stops tracking under a held press, and is a plain hover after the release", () => {
    const { router, told, shown, state, feed } = rig({ mask: TRACKING, needsShift: true });
    router.hover(at(1, 0));
    router.down(at(1, 0, held));

    state.mask = 0;
    feed(frame(1, { 2: { text: "tick" } }));
    expect(told).toEqual([SHIFT_URI, "leave"]);
    router.up(at(1, 0));
    feed(frame(1, { 2: { text: "tock" } }));

    expect(told).toEqual([SHIFT_URI, "leave", URI]);
    expect(shown).toEqual([URI]);
  });

  it("ends when the application stops tracking under a held Shift press, which still opens the link", () => {
    const { router, told, state, feed, opened } = rig({ mask: TRACKING, needsShift: true });
    router.hover(at(1, 0));
    router.down(shift(1, 0));

    feed(frame(1, { 2: { text: "tick" } }));
    expect(told).toEqual([SHIFT_URI]);
    state.mask = 0;
    feed(frame(1, { 2: { text: "tock" } }));
    expect(told).toEqual([SHIFT_URI, "leave"]);
    router.up(shift(1, 0, { buttons: 0 }));

    expect(opened).toEqual([URI]);
  });

  it("a consumer without the hook hears nothing, whatever the pointer does there without Shift", () => {
    const { router, told, shown, feed } = rig({ mask: TRACKING });
    router.hover(at(1, 0));
    router.down(at(1, 0, held));
    router.move(at(2, 0, held));
    feed(frame(1, { 2: { text: "tick" } }));
    router.up(at(2, 0));
    router.hover(at(1, 0));

    expect(told).toEqual([]);
    expect(shown).toEqual([]);
  });
});

describe("a hover a frame asks about again (#1130)", () => {
  /** A port that answers what row 1 shows by then, and the rows it was asked for. */
  function livePort() {
    const asked: number[] = [];
    const screen = { text: "" };
    const port: LinkPort = {
      lineAt: (row) => {
        asked.push(row);
        return Promise.resolve({ text: screen.text, cells: [...screen.text].map((_, col) => [row, col] as [number, number]) });
      },
    };
    return { port, asked, screen };
  }
  const settled = () => new Promise((resolve) => setTimeout(resolve));

  it.each([
    ["a plain hover", 0, "http://b.io"],
    ["a hover that needs Shift", TRACKING, "Shift: http://b.io"],
  ])("is no motion: %s asks the port once, however often its row changes", async (_name, mask, uri) => {
    const { port, asked, screen } = livePort();
    const { router, feed, told } = rig({ mask, needsShift: true, port });
    const show = async (text: string): Promise<void> => {
      screen.text = text;
      feed(frame(1, { 1: { text } }));
      await settled();
    };
    await show("$");
    router.hover(at(6, 1));
    await settled();
    router.hover(at(5, 1)); // the row's answer is held, so this asks nothing

    for (let i = 0; i < 10; i++) await show(`line ${i}`);
    await show("see http://b.io");
    expect(asked).toEqual([1]);
    expect(told).toEqual([]);
    router.hover(at(7, 1));
    await settled();

    expect(asked).toEqual([1, 1]);
    expect(told).toEqual([uri]);
  });

  it("is no motion where the application stops tracking and no question was asked before", async () => {
    const { port, asked, screen } = livePort();
    const { router, feed, state } = rig({ mask: TRACKING, port });
    screen.text = "see http://b.io";
    feed(frame(1, { 1: { text: screen.text } }));
    router.hover(at(6, 1));

    state.mask = 0;
    feed(frame(1, { 2: { text: "tick" } }));
    await settled();

    expect(asked).toEqual([]);
  });

  it.each([
    ["without the hook", false],
    ["with it", true],
  ])("does not begin at the cell a reported drag left, once the application stops tracking, %s", (_name, needsShift) => {
    const { router, feed, state, told } = rig({ mask: TRACKING, needsShift });
    router.hover(at(1, 0));
    router.down(at(1, 0, { buttons: 1 }));
    router.move(at(9, 2, { buttons: 1 }));
    router.up(at(9, 2));
    told.length = 0;

    state.mask = 0;
    feed(frame(1, { 1: { text: "tick" } }));

    expect(told).toEqual([]);
  });
});

describe("a press of another button dragged off a hovered link (#1130)", () => {
  const RIGHT = { button: 2, buttons: 2 };

  it.each([
    ["Shift with it, with the hook", TRACKING, true, true, `Shift: ${URI}`],
    ["Shift with it, without the hook", TRACKING, false, true, undefined],
    ["it alone where nothing tracks", 0, false, false, URI],
  ])("ends the hover, and no later frame begins one where it was: %s", (_name, mask, needsShift, shiftKey, uri) => {
    const { router, told, shown, state, feed } = rig({ mask, needsShift });
    const press = { ...RIGHT, shiftKey };
    router.hover(at(1, 0));
    expect(told).toEqual(uri ? [uri] : []);

    router.down(at(1, 0, press));
    router.hover(at(1, 0, { ...press, clientX: 17 }));
    feed(frame(1, { 2: { text: "tick" } }));
    expect(told).toEqual(uri ? [uri] : []);
    router.hover(at(2, 0, press));
    expect(told).toEqual(uri ? [uri, "leave"] : []);
    router.hover(at(1, 0, press));
    state.mask = 0;
    feed(frame(1, { 2: { text: "tock" } }));

    expect(told).toEqual(uri ? [uri, "leave"] : []);
    expect(shown).toEqual(uri === URI ? [URI, "leave"] : []);
  });

  it("whose release never arrived leaves the hover to the next motion without a button", () => {
    const { router, told } = rig({ mask: TRACKING, needsShift: true });
    router.hover(at(1, 0));
    router.down(at(1, 0, { ...RIGHT, shiftKey: true }));
    router.hover(at(4, 1, { ...RIGHT, shiftKey: true }));

    router.hover(at(3, 0));

    expect(told).toEqual([`Shift: ${URI}`, "leave", `Shift: ${URI}`]);
  });

  it("does nothing more than it did to the selection and the links", () => {
    const { router, port, opened, selectText } = rig({ mask: TRACKING, needsShift: true });
    selectText();
    router.hover(at(1, 0));

    router.down(at(1, 0, { ...RIGHT, shiftKey: true }));
    router.hover(at(4, 1, { ...RIGHT, shiftKey: true }));

    expect(router.active).toBe(false);
    expect(port.calls).toEqual([]);
    expect(opened).toEqual([]);
  });
});
