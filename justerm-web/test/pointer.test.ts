import { describe, expect, it } from "vitest";
import { PointerRouter, type LinkPointer, type LocalPointer, type PointerEventLike } from "../src/pointer";
import { MouseEvents, type CellGeometry, type MouseEvent } from "../src/input";
import { at, GEOM, shift } from "./fixtures/pointer-event";

const NORMAL = MouseEvents.Down | MouseEvents.Up | MouseEvents.Wheel; // ?1000
const BUTTON = NORMAL | MouseEvents.Drag; // ?1002
const ANY = BUTTON | MouseEvents.Move; // ?1003

/** A recording local handler with the shape `SelectionController` already has. */
class RecordingLocal implements LocalPointer {
  readonly calls: string[] = [];
  mouseDown(ev: PointerEventLike, detail: number, forced?: boolean): void {
    this.calls.push(`down(${ev.button},${detail},${forced ? "forced" : "plain"})`);
  }
  mouseMove(): void {
    this.calls.push("move");
  }
  mouseUp(): void {
    this.calls.push("up");
  }
  tick(): void {
    this.calls.push("tick");
  }
}

/** A recording link handler with the shape `LinkTracker` has. */
class RecordingLinks implements LinkPointer {
  readonly calls: string[] = [];
  /** The cell of a live link, as `row,col`; a press on any other cell presses none. */
  link: string | undefined;
  private pressed: string | undefined;
  private cell = (c: readonly [number, number] | undefined) => (c ? `${c[0]},${c[1]}` : "none");
  pointer(cell: readonly [number, number] | undefined, _ev?: unknown, needsShift?: boolean, resting?: boolean): void {
    this.calls.push(`pointer(${this.cell(cell)}${needsShift ? ",needs Shift" : ""}${resting ? ",resting" : ""})`);
  }
  sameCell(a: readonly [number, number] | undefined, b: readonly [number, number] | undefined): boolean {
    return a !== undefined && this.cell(a) === this.cell(b);
  }
  press(cell: readonly [number, number] | undefined): boolean {
    this.calls.push(`press(${this.cell(cell)})`);
    this.pressed = this.cell(cell);
    return this.link !== undefined && this.pressed === this.link;
  }
  drag(cell: readonly [number, number] | undefined): boolean {
    this.calls.push(`drag(${this.cell(cell)})`);
    if (this.cell(cell) !== this.pressed) this.pressed = undefined;
    return this.pressed !== undefined;
  }
  release(cell: readonly [number, number] | undefined): void {
    this.calls.push(`release(${this.cell(cell)})`);
  }
}

function rig(
  mask: number,
  opts: { local?: boolean; links?: boolean; geom?: () => CellGeometry | undefined } = {},
) {
  const sent: MouseEvent[] = [];
  const ticking: boolean[] = [];
  const local = opts.local === false ? undefined : new RecordingLocal();
  const links = opts.links ? new RecordingLinks() : undefined;
  const state = { mask };
  const router = new PointerRouter({
    mask: () => state.mask,
    getGeometry: opts.geom ?? (() => GEOM),
    send: (e) => sent.push(e),
    local,
    links,
    setTicking: (on) => ticking.push(on),
  });
  return { router, sent, ticking, local, links, state };
}

describe("PointerRouter — a press the application tracks", () => {
  it("reports the press to the app and never reaches the local handler", () => {
    const { router, sent, local } = rig(NORMAL);

    const handled = router.down(at(5, 3));

    expect(handled).toBe(true);
    expect(sent).toEqual([{ button: "left", action: "press", col: 5, row: 3, px: 52, py: 65, mods: 0 }]);
    expect(local!.calls).toEqual([]);
  });
});

describe("PointerRouter — a press that stays local", () => {
  it("goes to the local handler, unforced, and starts the tick when the app tracks nothing", () => {
    const { router, sent, local, ticking } = rig(0);

    const handled = router.down(at(5, 3, { detail: 2 }));

    expect(handled).toBe(true);
    expect(sent).toEqual([]);
    expect(local!.calls).toEqual(["down(0,2,plain)"]);
    expect(ticking).toEqual([true]);
  });

  it("Shift forces a tracked press local, and says so, instead of reporting it", () => {
    const { router, sent, local } = rig(ANY);

    router.down(at(5, 3, { shiftKey: true }));

    expect(sent).toEqual([]);
    expect(local!.calls).toEqual(["down(0,1,forced)"]);
  });
});

describe("PointerRouter — the gesture a reported press starts", () => {
  it("reports drag and release under button-event tracking, and nothing after the last button lifts", () => {
    const { router, sent, local } = rig(BUTTON);

    router.down(at(5, 3));
    router.move(at(6, 3, { buttons: 1 }));
    router.up(at(7, 4, { buttons: 0 }));
    router.move(at(8, 4, { buttons: 1 }));

    expect(sent.map((e) => `${e.action}:${e.button}@${e.col},${e.row}`)).toEqual([
      "press:left@5,3",
      "motion:left@6,3",
      "release:left@7,4",
    ]);
    expect(local!.calls).toEqual([]);
  });

  it("reports the release but not the drag when the application tracks presses only (?1000)", () => {
    const { router, sent } = rig(NORMAL);

    router.down(at(5, 3));
    router.move(at(6, 3, { buttons: 1 }));
    router.up(at(6, 3));

    expect(sent.map((e) => e.action)).toEqual(["press", "release"]);
  });

  it("keeps the gesture while another button is still held", () => {
    const { router, sent } = rig(BUTTON);

    router.down(at(5, 3));
    router.down(at(5, 3, { button: 2, buttons: 3 }));
    router.up(at(5, 3, { button: 2, buttons: 1 }));
    router.move(at(6, 3, { buttons: 1 }));

    expect(sent.map((e) => `${e.action}:${e.button}`)).toEqual([
      "press:left",
      "press:right",
      "release:right",
      "motion:left",
    ]);
  });
});

describe("PointerRouter — the gesture a local press starts", () => {
  it("hands motion and the release to the local handler and stops the tick", () => {
    const { router, sent, local, ticking } = rig(0);

    router.down(at(5, 3));
    router.move(at(6, 3, { buttons: 1 }));
    router.up(at(6, 3));
    router.move(at(7, 3));

    expect(local!.calls).toEqual(["down(0,1,plain)", "move", "up"]);
    expect(ticking).toEqual([true, false]);
    expect(sent).toEqual([]);
  });

  it("stays local to its release even when the application starts tracking mid-drag", () => {
    const { router, sent, local, state } = rig(0);

    router.down(at(5, 3));
    state.mask = BUTTON;
    router.move(at(6, 3, { buttons: 1 }));
    router.up(at(6, 3));

    expect(sent).toEqual([]);
    expect(local!.calls).toEqual(["down(0,1,plain)", "move", "up"]);
  });

  it("goes on past another button's release while the primary one is held", () => {
    const { router, local, ticking } = rig(0);

    router.down(at(5, 3, { buttons: 1 }));
    router.down(at(5, 3, { button: 2, buttons: 3 }));
    router.up(at(5, 3, { button: 2, buttons: 1 }));
    expect(router.active).toBe(true);
    router.move(at(6, 3, { buttons: 1 }));
    router.up(at(6, 3));

    expect(router.active).toBe(false);
    expect(local!.calls).toEqual(["down(0,1,plain)", "down(2,1,plain)", "move", "up"]);
    expect(ticking).toEqual([true, false]);
  });

  it("ends at its own release, even one whose `buttons` still lists it", () => {
    const { router, local } = rig(0);

    router.down(at(5, 3, { buttons: 1 }));
    router.up(at(5, 3, { buttons: 1 }));

    expect(router.active).toBe(false);
    expect(local!.calls).toEqual(["down(0,1,plain)", "up"]);
  });

  it("ends at another button's release when its own never arrived", () => {
    const { router, local, ticking } = rig(0);

    router.down(at(5, 3, { buttons: 1 }));
    router.up(at(6, 3, { button: 2, buttons: 0 }));

    expect(router.active).toBe(false);
    expect(local!.calls).toEqual(["down(0,1,plain)", "up"]);
    expect(ticking).toEqual([true, false]);
  });

  it("gives a non-primary press to the local handler without arming a drag", () => {
    const { router, local, ticking } = rig(0);

    router.down(at(5, 3, { button: 2 }));
    router.up(at(5, 3, { button: 2 }));

    expect(local!.calls).toEqual(["down(2,1,plain)"]);
    expect(ticking).toEqual([]);
  });
});

describe("PointerRouter — bare motion", () => {
  it("reports motion with no button held only under any-event tracking (?1003)", () => {
    const any = rig(ANY);
    const button = rig(BUTTON);

    any.router.hover(at(5, 3));
    button.router.hover(at(5, 3));

    expect(any.sent).toEqual([{ button: null, action: "motion", col: 5, row: 3, px: 52, py: 65, mods: 0 }]);
    expect(button.sent).toEqual([]);
  });

  it("does not report a held-button hover — a drag that began elsewhere has no press to follow", () => {
    const { router, sent } = rig(ANY);

    router.hover(at(5, 3, { buttons: 1 }));

    expect(sent).toEqual([]);
  });

  it("leaves hover to the gesture while one is live, so a drag is not reported twice", () => {
    const { router, sent } = rig(ANY);

    router.down(at(5, 3));
    router.hover(at(6, 3));
    router.move(at(6, 3, { buttons: 1 }));

    expect(sent.map((e) => e.action)).toEqual(["press", "motion"]);
  });
});

describe("PointerRouter — presses with nothing to report", () => {
  it("does not report a button the intent cannot name (back/forward), nor arm a gesture", () => {
    const { router, sent, local } = rig(BUTTON);

    const handled = router.down(at(5, 3, { button: 3 }));
    router.up(at(5, 3, { button: 3 }));

    expect(handled).toBe(false);
    expect(sent).toEqual([]);
    expect(local!.calls).toEqual([]);
  });

  it("requests nothing and arms nothing when the box cannot be measured (#819)", () => {
    const { router, sent, local } = rig(BUTTON, { geom: () => undefined });

    const handled = router.down(at(5, 3));
    router.up(at(5, 3));

    expect(handled).toBe(false);
    expect(sent).toEqual([]);
    expect(local!.calls).toEqual([]);
  });

  it("reports only the press under press-only tracking (X10): no drag, no release", () => {
    const { router, sent } = rig(MouseEvents.Down);

    router.down(at(5, 3));
    router.move(at(6, 3, { buttons: 1 }));
    router.up(at(6, 3));

    expect(sent.map((e) => e.action)).toEqual(["press"]);
  });

  it("drops the release when the application stops tracking mid-gesture, and routes the next press afresh", () => {
    const { router, sent, local, state } = rig(BUTTON);

    router.down(at(5, 3));
    state.mask = 0;
    router.up(at(5, 3));
    router.down(at(6, 3));

    expect(sent.map((e) => e.action)).toEqual(["press"]);
    expect(local!.calls).toEqual(["down(0,1,plain)"]);
  });

  it("is inert without a local handler when the application tracks nothing", () => {
    const { router, sent, ticking } = rig(0, { local: false });

    expect(router.down(at(5, 3))).toBe(false);
    expect(sent).toEqual([]);
    expect(ticking).toEqual([]);
  });
});

describe("PointerRouter — links (#934)", () => {
  it("hovers the cell under a buttonless pointer when a press there would stay local", () => {
    const { router, links } = rig(0, { links: true });

    router.hover(at(5, 3));

    expect(links!.calls).toEqual(["pointer(3,5)"]);
  });

  it("says of a cell whose press the application would take that a link there needs Shift", () => {
    const { router, links } = rig(NORMAL, { links: true });

    router.hover(at(5, 3));
    router.hover(at(5, 3, { shiftKey: true }));

    expect(links!.calls).toEqual(["pointer(3,5,needs Shift)", "pointer(3,5)"]);
  });

  it("hovers nothing past the grid's last column or row", () => {
    const { router, links } = rig(0, { links: true });

    router.hover(at(80, 3));
    router.hover(at(5, 24));
    router.hover({ ...at(0, 0), clientX: -3 });

    expect(links!.calls).toEqual(["pointer(none)", "pointer(none)", "pointer(none)"]);
  });

  it("hands a local primary click to the links as press and release, beside the selection", () => {
    const { router, links, local } = rig(0, { links: true });

    router.down(at(5, 3));
    router.up(at(6, 3));

    expect(links!.calls).toEqual(["press(3,5)", "release(3,6)"]);
    expect(local!.calls).toEqual(["down(0,1,plain)", "up"]);
  });

  it("follows a link click to its release with no selection wired", () => {
    const { router, links, ticking } = rig(0, { local: false, links: true });

    expect(router.down(at(5, 3))).toBe(true);
    expect(router.active).toBe(true);
    router.up(at(5, 3));

    expect(links!.calls).toEqual(["press(3,5)", "release(3,5)"]);
    expect(ticking).toEqual([]);
  });

  it("gives the links nothing of a press the application takes", () => {
    const { router, links } = rig(NORMAL, { links: true });

    router.down(at(5, 3));
    router.up(at(5, 3));

    expect(links!.calls).toEqual([]);
  });

  it("ends the hover once a press the application takes is dragged off the hover's cell, after reporting the motion (#1130)", () => {
    const { router, links, sent } = rig(BUTTON, { links: true });
    router.hover(at(5, 3));
    let reported: number | undefined;
    const pointer = links!.pointer.bind(links!);
    links!.pointer = (...a) => {
      reported = sent.length;
      pointer(...a);
    };
    links!.calls.length = 0;

    router.down(at(5, 3, { buttons: 1 }));
    router.move(at(5, 3, { buttons: 1, clientX: 57 }));
    expect(links!.calls).toEqual([]);
    router.move(at(6, 3, { buttons: 1 }));
    router.refresh();
    router.move(at(5, 3, { buttons: 1 }));
    router.up(at(5, 3));
    router.refresh();

    expect(links!.calls).toEqual(["pointer(none)"]);
    expect(reported).toBe(3);
  });

  it.each([
    ["without Shift", {}],
    ["with Shift", { shiftKey: true }],
  ])("reports a buttonless motion before it hovers: the hook that calls may throw, %s (#1130)", (_name, over) => {
    const { router, links, sent } = rig(ANY, { links: true });
    links!.pointer = () => {
      throw new Error("the consumer's hook");
    };

    expect(() => router.hover(at(5, 3, over))).toThrow("the consumer's hook");

    expect(sent.map((e) => e.action)).toEqual(["motion"]);
  });

  it("ends the hover where a reported press's release never arrived and the pointer is elsewhere (#1130)", () => {
    const { router, links } = rig(NORMAL, { links: true });
    router.hover(at(5, 3));
    router.down(at(5, 3, { buttons: 1 }));
    links!.calls.length = 0;

    router.move(at(6, 3));

    expect(links!.calls).toEqual(["pointer(none)"]);
    expect(router.active).toBe(false);
  });

  it("asks nothing for a frame during a local press: the hover stands on the pressed cell", () => {
    const { router, links } = rig(0, { links: true });
    router.hover(at(5, 3));
    router.down(at(5, 3, { buttons: 1 }));

    router.refresh();

    expect(links!.calls).toEqual(["pointer(3,5)", "press(3,5)"]);
  });

  it("keeps a hover reached with Shift held when the application stops tracking under a press it took (#1130)", () => {
    const { router, links, state } = rig(NORMAL, { links: true });
    router.hover(at(5, 3, { shiftKey: true }));
    router.down(at(5, 3, { buttons: 1 }));

    state.mask = 0;
    router.refresh();

    expect(links!.calls).toEqual(["pointer(3,5)"]);
  });

  it("takes back a hover that needs Shift when the application stops tracking under a held press (#1130)", () => {
    const { router, links, state } = rig(NORMAL, { links: true });
    router.hover(at(5, 3));
    router.down(at(5, 3, { buttons: 1 }));
    links!.calls.length = 0;

    router.refresh();
    expect(links!.calls).toEqual([]);
    state.mask = 0;
    router.refresh();
    router.up(at(5, 3));
    router.refresh();

    expect(links!.calls).toEqual(["pointer(none)", "pointer(3,5,resting)"]);
  });

  it("a double click's second release names no cell, so it cannot open the link again", () => {
    const { router, links } = rig(0, { links: true });

    router.down(at(5, 3, { detail: 2 }));
    router.up(at(5, 3));

    expect(links!.calls).toEqual(["press(3,5)", "release(none)"]);
  });

  it("a non-primary press presses no link", () => {
    const { router, links } = rig(0, { links: true });

    router.down(at(5, 3, { button: 2, buttons: 2 }));

    expect(links!.calls).toEqual([]);
  });

  it("hands the hover's own event to the links, for the consumer's gate", () => {
    const seen: Array<boolean | undefined> = [];
    const router = new PointerRouter({
      mask: () => 0,
      getGeometry: () => GEOM,
      send: () => {},
      links: { pointer: (_c, e) => seen.push(e?.ctrlKey), sameCell: () => true, press: () => false, drag: () => false, release: () => {} },
      setTicking: () => {},
    });

    router.hover(at(5, 3, { ctrlKey: true }));

    expect(seen).toEqual([true]);
  });

  it("hands a local press's motion to the links, so a drag can end the click and the hover", () => {
    const { router, links } = rig(0, { links: true });

    router.down(at(5, 3));
    router.move(at(6, 3, { buttons: 1 }));

    expect(links!.calls).toEqual(["press(3,5)", "drag(3,6)", "pointer(none)"]);
  });

  it("ends the hover after the local handler has the motion: the hook it calls may dispose the widget", () => {
    const { router, local, links, ticking } = rig(0, { links: true });
    links!.link = "3,5";
    let before: unknown;
    links!.pointer = () => (before = { calls: [...local!.calls], ticking: [...ticking] });

    router.down(shift(5, 3));
    router.move(shift(6, 3));

    expect(before).toEqual({ calls: ["down(0,1,plain)", "move"], ticking: [true] });
  });

  it("asks the last hover's question again when a frame changes the mask", () => {
    const { router, links, state } = rig(0, { links: true });
    router.hover(at(5, 3));

    state.mask = NORMAL; // the application starts tracking presses under a resting pointer
    router.refresh();

    expect(links!.calls).toEqual(["pointer(3,5)", "pointer(3,5,needs Shift,resting)"]);
  });

  it("has no question to repeat before a hover, or after the pointer left", () => {
    const { router, links } = rig(0, { links: true });

    router.refresh();
    router.hover(at(5, 3));
    router.leave();
    router.refresh();

    expect(links!.calls).toEqual(["pointer(3,5)", "pointer(none)"]);
  });

  it("leaving the element drops the hover", () => {
    const { router, links } = rig(0, { links: true });

    router.leave();

    expect(links!.calls).toEqual(["pointer(none)"]);
  });
});

describe("PointerRouter — a Shift press on a live link (#1129)", () => {
  /** A rig with a live link at column 5 of row 3. */
  function linked(mask = 0, opts: Parameters<typeof rig>[1] = {}) {
    const r = rig(mask, { ...opts, links: true });
    r.links!.link = "3,5";
    return r;
  }

  it("is acted on and followed, and the local handler hears nothing of its click", () => {
    const { router, local, links, ticking } = linked();

    expect(router.down(shift(5, 3))).toBe(true);
    expect(router.active).toBe(true);
    router.move(shift(5, 3));
    router.up(shift(5, 3, { buttons: 0 }));

    expect(router.active).toBe(false);
    expect(local!.calls).toEqual([]);
    expect(ticking.includes(true)).toBe(false);
    expect(links!.calls.at(-1)).toBe("release(3,5)");
  });

  it("reaches the local handler, then ticks, when the pointer leaves the pressed cell", () => {
    const { router, local, ticking } = linked();

    router.down(shift(5, 3));
    router.move(shift(5, 3));
    expect(ticking).toEqual([]);
    router.move(shift(6, 3));
    router.move(shift(7, 3));
    router.up(shift(7, 3, { buttons: 0 }));

    expect(local!.calls).toEqual(["down(0,1,plain)", "move", "move", "up"]);
    expect(ticking).toEqual([true, false]);
  });

  it("is handed over as the event and the force it was pressed with", () => {
    const { router, local, state } = linked(NORMAL);
    const seen: PointerEventLike[] = [];
    const down = local!.mouseDown.bind(local!);
    local!.mouseDown = (ev, detail, forced) => {
      seen.push(ev);
      down(ev, detail, forced);
    };
    const press = shift(5, 3);

    router.down(press);
    state.mask = 0; // the application stops tracking under a held button
    router.move(shift(6, 3));

    expect(seen).toEqual([press]);
    expect(local!.calls).toEqual(["down(0,1,forced)", "move"]);
  });

  it("released on another cell with no motion between is a press and a release to the local handler", () => {
    const { router, local, ticking } = linked();

    router.down(shift(5, 3));
    router.up(shift(6, 3, { buttons: 0 }));

    expect(local!.calls).toEqual(["down(0,1,plain)", "up"]);
    expect(ticking.at(-1)).toBe(false);
  });

  it("waits while the box cannot be measured, and is handed over at the first move with one (#819)", () => {
    let box: CellGeometry | undefined = GEOM;
    const { router, local } = linked(0, { geom: () => box });

    router.down(shift(5, 3));
    box = undefined;
    router.move(shift(6, 3));
    expect(local!.calls).toEqual([]);
    box = GEOM;
    router.move(shift(6, 3));

    expect(local!.calls).toEqual(["down(0,1,plain)", "move"]);
  });

  it("released while the box cannot be measured is nobody's (#819)", () => {
    let box: CellGeometry | undefined = GEOM;
    const { router, local, links } = linked(0, { geom: () => box });

    router.down(shift(5, 3));
    box = undefined;
    router.up(shift(5, 3, { buttons: 0 }));

    expect(local!.calls).toEqual([]);
    expect(links!.calls.at(-1)).toBe("release(none)");
  });

  it("is forgotten when a later press shows its release never arrived", () => {
    const { router, local } = linked();

    router.down(shift(5, 3));
    router.down(at(8, 3));
    router.move(at(9, 3, { buttons: 1 }));

    expect(local!.calls).toEqual(["down(0,1,plain)", "move"]);
  });

  it("ends an earlier local drag whose release never arrived, so no tick runs while it is held", () => {
    const { router, local, ticking } = linked();

    router.down(at(8, 3));
    router.move(at(9, 3, { buttons: 1 }));
    router.down(shift(5, 3));
    expect(ticking).toEqual([true, false]);
    expect(local!.calls).toEqual(["down(0,1,plain)", "move", "up"]);
    router.up(shift(5, 3, { buttons: 0 }));

    expect(ticking.at(-1)).toBe(false);
    expect(local!.calls).toEqual(["down(0,1,plain)", "move", "up"]);
  });

  it("ends only a drag the local handler was given, and only for a press that is held", () => {
    const heldTwice = linked();
    const plainNext = linked();

    heldTwice.router.down(shift(5, 3));
    heldTwice.router.down(shift(5, 3));
    plainNext.router.down(at(8, 3));
    plainNext.router.down(at(9, 3));

    expect(heldTwice.local!.calls).toEqual([]);
    expect(plainNext.local!.calls).toEqual(["down(0,1,plain)", "down(0,1,plain)"]);
  });

  it("without Shift, or off the link, is the local handler's at once", () => {
    const plain = linked();
    const off = linked();

    plain.router.down(at(5, 3));
    off.router.down(shift(6, 3));

    expect(plain.local!.calls).toEqual(["down(0,1,plain)"]);
    expect(off.local!.calls).toEqual(["down(0,1,plain)"]);
  });

  it("is a link click like any other with no local handler", () => {
    const { router, links, ticking } = linked(0, { local: false });

    router.down(shift(5, 3));
    router.move(shift(6, 3));
    router.up(shift(6, 3, { buttons: 0 }));

    expect(links!.calls).toEqual(["press(3,5)", "drag(3,6)", "pointer(none)", "release(3,6)"]);
    expect(ticking).toEqual([]);
  });
});

describe("PointerRouter — the windows where a nearby predicate would disagree", () => {
  it("leaves a Shift press unforced when the application tracks nothing, so it can still extend", () => {
    const { router, local } = rig(0);

    router.down(at(5, 3, { shiftKey: true }));

    expect(local!.calls).toEqual(["down(0,1,plain)"]);
  });

  it("does not report a buttonless move during a gesture as a drag (its release was lost)", () => {
    const { router, sent } = rig(BUTTON);

    router.down(at(5, 3));
    router.move(at(6, 3, { buttons: 0 }));

    expect(sent.map((e) => e.action)).toEqual(["press"]);
  });

  it("ends a reported gesture whose release was lost, so the next press is routed afresh", () => {
    const { router, sent, local } = rig(ANY);

    router.down(at(5, 3));
    router.move(at(6, 3, { buttons: 0 }));
    router.hover(at(7, 3));
    router.down(at(8, 3, { shiftKey: true, buttons: 1 }));

    expect(sent.map((e) => `${e.action}:${e.button}`)).toEqual(["press:left", "motion:null"]);
    expect(local!.calls).toEqual(["down(0,1,forced)"]);
  });

  it("routes a press afresh when no other button is held, even if the last release never arrived", () => {
    const { router, sent, local } = rig(BUTTON);

    router.down(at(5, 3));
    router.down(at(6, 3, { shiftKey: true, buttons: 1 }));

    expect(sent.map((e) => `${e.action}:${e.button}`)).toEqual(["press:left"]);
    expect(local!.calls).toEqual(["down(0,1,forced)"]);

    // The same for a right press, whose `buttons` bit (2) is not `1 << button` (4).
    const right = rig(BUTTON);
    right.router.down(at(5, 3, { button: 2, buttons: 2 }));
    right.router.down(at(6, 3, { button: 2, buttons: 2, shiftKey: true }));

    expect(right.sent.map((e) => `${e.action}:${e.button}`)).toEqual(["press:right"]);
    expect(right.local!.calls).toEqual(["down(2,1,forced)"]);
  });

  it("does not report the release of a button the intent cannot name, inside a live gesture", () => {
    const { router, sent } = rig(BUTTON);

    router.down(at(5, 3));
    router.up(at(5, 3, { button: 3, buttons: 1 }));

    expect(sent.map((e) => e.action)).toEqual(["press"]);
  });

  it("does not report a release whose press found no box, even if the box is back by then", () => {
    let box: CellGeometry | undefined;
    const { router, sent } = rig(BUTTON, { geom: () => box });

    router.down(at(5, 3));
    box = GEOM;
    router.up(at(5, 3));

    expect(sent).toEqual([]);
  });
});
