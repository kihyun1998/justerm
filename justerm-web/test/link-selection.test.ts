import { describe, expect, it } from "vitest";
import { MouseEvents, type CellGeometry } from "../src/input";
import { LinkTracker } from "../src/link-tracker";
import { PointerRouter, type PointerEventLike } from "../src/pointer";
import { SelectionController, StubSelectionPort } from "../src/selection";
import { COLS, F, frame, ROWS } from "./fixtures/link-frame";
import { at, GEOM, shift } from "./fixtures/pointer-event";

const BOX: CellGeometry = { ...GEOM, cols: COLS, rows: ROWS };
const TRACKING = MouseEvents.Down | MouseEvents.Up;
const URI = "http://a.io";

/** The widget's own router, selection and links over one screen: a link on row 0, columns 0..3
 * (`docs`), plain text on rows 1 and 2. */
function rig(opts: { mask?: number; activates?: (ev: { ctrlKey: boolean }) => boolean } = {}) {
  const port = new StubSelectionPort();
  const primary: string[] = [];
  const opened: string[] = [];
  const selection = new SelectionController(port, () => BOX, {
    getRows: () => ROWS,
    onPrimarySelection: (text) => primary.push(text),
  });
  const links = new LinkTracker({
    flagBits: F,
    options: { onActivate: (uri) => opened.push(uri), ...(opts.activates ? { activates: opts.activates } : {}) },
    onHover: () => {},
    onLeave: () => {},
    inFrame: () => false,
  });
  links.applyFrame(frame(0, { 0: { text: "docs", link: 1 }, 1: { text: "plain" }, 2: { text: "more" } }, [URI]));
  const router = new PointerRouter({
    mask: () => opts.mask ?? 0,
    getGeometry: () => BOX,
    send: () => {},
    local: selection,
    links,
    setTicking: () => {},
  });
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
  return { router, links, selection, port, primary, opened, click, selectText };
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
