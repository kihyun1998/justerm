import { mouseFromDom, MouseEvents, type CellGeometry, type MouseEvent, type MouseEventLike } from "./input";

/**
 * Whether a press reports to the application rather than acting locally: the application tracks
 * presses (the DOWN bit of the frame's `mouseWantedEvents` mask, #129) and Shift is not held.
 * Shift is the force-selection modifier on every platform (#902).
 */
export function pressGoesToApp(mouseWantedEvents: number | undefined, ev: Pick<MouseEventLike, "shiftKey">): boolean {
  return ((mouseWantedEvents ?? 0) & MouseEvents.Down) !== 0 && !ev.shiftKey;
}

/** The DOM `buttons` bit of the DOM `button` number (left 1, right 2, middle 4, back 8, forward 16). */
function buttonBit(button: number): number {
  return button === 1 ? 4 : button === 2 ? 2 : 1 << button;
}

/** A DOM pointer event as the router reads it: {@link MouseEventLike} plus the click count. */
export interface PointerEventLike extends MouseEventLike {
  /** DOM click count (1 = single, 2 = double, …). */
  detail: number;
}

/**
 * The local half of a press — the shape {@link import("./selection").SelectionController} has.
 *
 * With `TerminalOptions.links` wired, a Shift press on a link a click would open is held back, each
 * press of a double click included: it arrives here once the pointer leaves the pressed cell, just
 * before that motion, and never when it is released on the cell it pressed. No
 * {@link LocalPointer.tick} comes while it is held.
 */
export interface LocalPointer {
  /** `forced`: the press is local only because Shift overrode an application that tracks presses. */
  mouseDown(ev: MouseEventLike, detail: number, forced?: boolean): void;
  mouseMove(ev: MouseEventLike): void;
  /** The press ended: at the release of its button, and never at another button's while that one is
   * held. Where its own release never arrived, `ev` is the later event that showed it. */
  mouseUp(ev: MouseEventLike): void;
  tick(): void;
  /** Drop the selection because the user typed (#913). Optional: a consumer on the older shape
   * keeps working and simply does not drop its selection. */
  clear?(): void;
}

/** The link half of the pointer — the shape {@link import("./link-tracker").LinkTracker} has (#934).
 * A cell is a viewport `[row, col]`, or `undefined` for a pointer outside the grid. */
export interface LinkPointer {
  /** A buttonless pointer is over `cell`. `ev` is the motion, for its modifiers. `needsShift`: the
   * application would take a press there, and Shift would keep it local. `resting`: the pointer has not
   * moved since `ev` was last handed over, and the question is asked again for a frame. */
  pointer(
    cell: readonly [number, number] | undefined,
    ev?: MouseEventLike,
    needsShift?: boolean,
    resting?: boolean,
  ): void;
  /** Whether `a` and `b` are one cell to the pointer, as the two halves of a wide char are. */
  sameCell(a: readonly [number, number] | undefined, b: readonly [number, number] | undefined): boolean;
  /** A primary press that stays local. Returns whether it pressed a link a click would open. */
  press(cell: readonly [number, number] | undefined, ev: MouseEventLike): boolean;
  /** That press's pointer moved to `cell`. Returns whether it has stayed on the pressed cell. */
  drag(cell: readonly [number, number] | undefined): boolean;
  /** The release of a local primary press; `undefined` also for one that opens no link. */
  release(cell: readonly [number, number] | undefined, ev: MouseEventLike): void;
}

/** The viewport cell under the pointer, or `undefined` when the pointer is outside the grid or the
 * box cannot be measured. */
function cellAt(ev: MouseEventLike, geom: CellGeometry | undefined): readonly [number, number] | undefined {
  if (!geom) return undefined;
  const col = Math.floor((ev.clientX - geom.originX) / geom.cellWidth);
  const row = Math.floor((ev.clientY - geom.originY) / geom.cellHeight);
  if (!(col >= 0 && col < geom.cols && row >= 0 && row < geom.rows)) return undefined;
  return [row, col];
}

interface LocalPress {
  ev: PointerEventLike;
  forced: boolean;
  held: boolean;
}

/** What a {@link PointerRouter} reads and drives. */
export interface PointerRouterDeps {
  /** The latest frame's `mouseWantedEvents` mask. */
  mask(): number;
  /** The cell geometry, or `undefined` when the box cannot be measured (#819). */
  getGeometry(): CellGeometry | undefined;
  /** Where a pointer report for the application goes. */
  send(event: MouseEvent): void;
  /** Where a press that stays local goes; absent, such a press does nothing. */
  local?: LocalPointer;
  /** Where hover and a local primary click go for links (#934); absent, links are inert. */
  links?: LinkPointer;
  /** Start or stop calling the local handler's `tick()` on a timer. */
  setTicking(on: boolean): void;
}

/**
 * Routes pointer events, one press at a time, to the application or to a {@link LocalPointer}.
 *
 * The route is decided at the press and holds until the gesture ends. A gesture reported to the
 * application reports its drag (DRAG bit) and release (UP bit) and ends when no button is held — at
 * its release, or at a buttonless move or a lone press when that release never arrived; an X10
 * application (DOWN only) gets the press alone. A primary-button press that stays local hands its
 * motion and release to the local handler and ticks it meanwhile, save a press {@link LocalPointer}
 * says is held back. Bare motion with no gesture and no button held is reported under the MOVE bit.
 * Nothing is reported without a measured box, nor for a press or release of a button the intent cannot
 * name.
 *
 * Pure: the widget binds the DOM listeners — {@link down} and {@link hover} on its element,
 * {@link move} and {@link up} on `window` while {@link active} — and owns the timer.
 */
export class PointerRouter {
  private gesture: "none" | "app" | "local" = "none";
  private press: LocalPress | undefined;
  /** The last buttonless motion over the element, until {@link leave}. */
  private lastHover: MouseEventLike | undefined;
  /** Whether the application would have taken a press at the last hover handed to the links. */
  private hoverNeedsShift = false;

  constructor(private readonly deps: PointerRouterDeps) {}

  /** Whether a press is still being followed to its release. */
  get active(): boolean {
    return this.gesture !== "none";
  }

  /** A press. Returns whether it was acted on, so the caller can cancel its default. */
  down(ev: PointerEventLike): boolean {
    // A reported gesture with no other button held is one whose release never arrived.
    if (this.gesture === "app" && (ev.buttons & ~buttonBit(ev.button)) === 0) this.gesture = "none";
    if (this.gesture === "app" || (this.gesture === "none" && pressGoesToApp(this.deps.mask(), ev))) {
      if (!this.report(ev, "press")) return false;
      this.gesture = "app";
      return true;
    }
    const { local, links } = this.deps;
    if (!local && !links) return false;
    const forced = (this.deps.mask() & MouseEvents.Down) !== 0;
    if (ev.button !== 0) {
      local?.mouseDown(ev, ev.detail, forced);
      return true;
    }
    const onLink = links?.press(cellAt(ev, this.deps.getGeometry()), ev) ?? false;
    const held = onLink && ev.shiftKey;
    if (held && this.press && !this.press.held) this.endLocal(ev);
    this.gesture = "local";
    this.press = { ev, forced, held };
    if (!held) this.beginLocal(this.press);
    return true;
  }

  private beginLocal({ ev, forced }: LocalPress): void {
    const { local } = this.deps;
    if (!local) return;
    local.mouseDown(ev, ev.detail, forced);
    this.deps.setTicking(true);
  }

  private endLocal(ev: MouseEventLike): void {
    const { local } = this.deps;
    if (!local) return;
    this.deps.setTicking(false);
    local.mouseUp(ev);
  }

  private followPress(press: LocalPress, ev: MouseEventLike): boolean {
    const geom = this.deps.getGeometry();
    const onCell = this.deps.links?.drag(cellAt(ev, geom)) ?? false;
    if (press.held && geom && !onCell) {
      press.held = false;
      this.beginLocal(press);
    }
    return onCell;
  }

  /** Motion during a gesture. */
  move(ev: MouseEventLike): void {
    const press = this.press;
    if (press) {
      const onCell = this.followPress(press, ev);
      if (!press.held) this.deps.local?.mouseMove(ev);
      if (!onCell) this.leave();
      return;
    }
    if (this.gesture !== "app") return;
    if (ev.buttons === 0) this.gesture = "none"; // its release never arrived
    else if ((this.deps.mask() & MouseEvents.Drag) !== 0) this.report(ev, "motion");
    this.endHoverOffCell(ev);
  }

  private endHoverOffCell(ev: MouseEventLike): void {
    const { links } = this.deps;
    if (!links || !this.lastHover) return;
    const geom = this.deps.getGeometry();
    if (!links.sameCell(cellAt(this.lastHover, geom), cellAt(ev, geom))) this.leave();
  }

  /** Motion over the element. */
  hover(ev: MouseEventLike): void {
    if (this.gesture !== "none") return;
    if (ev.buttons !== 0) {
      this.endHoverOffCell(ev);
      return;
    }
    this.lastHover = ev;
    if ((this.deps.mask() & MouseEvents.Move) !== 0) this.report(ev, "motion");
    this.hoverLinks(ev);
  }

  /** Ask the last hover's question again — a frame may have changed the mask under a resting pointer.
   * During a press it only ends a hover that no longer needs Shift. */
  refresh(): void {
    const ev = this.lastHover;
    if (!ev) return;
    if (this.gesture === "none") this.hoverLinks(ev, true);
    else if (this.hoverNeedsShift && (this.deps.mask() & MouseEvents.Down) === 0) this.deps.links?.pointer(undefined);
  }

  /** The pointer left the element, or moved onto something over it that is not the grid. */
  leave(): void {
    this.lastHover = undefined;
    this.deps.links?.pointer(undefined);
  }

  /** Hover says what a press here would do, so it asks the press's own question. */
  private hoverLinks(ev: MouseEventLike, resting = false): void {
    this.hoverNeedsShift = pressGoesToApp(this.deps.mask(), ev);
    this.deps.links?.pointer(cellAt(ev, this.deps.getGeometry()), ev, this.hoverNeedsShift, resting);
  }

  /** A release during a gesture. */
  up(ev: MouseEventLike): void {
    const press = this.press;
    if (press) {
      const own = ev.button === press.ev.button;
      if (!own && (ev.buttons & buttonBit(press.ev.button)) !== 0) return;
      this.gesture = "none";
      this.press = undefined;
      if (press.held) this.followPress(press, ev);
      if (!press.held) this.endLocal(ev);
      const opens = own && press.ev.detail === 1;
      this.deps.links?.release(opens ? cellAt(ev, this.deps.getGeometry()) : undefined, ev);
      return;
    }
    if (this.gesture !== "app") return;
    if ((this.deps.mask() & MouseEvents.Up) !== 0) this.report(ev, "release");
    if (ev.buttons === 0) this.gesture = "none";
  }

  private report(ev: MouseEventLike, action: "press" | "release" | "motion"): boolean {
    const geom = this.deps.getGeometry();
    if (!geom) return false;
    const event = mouseFromDom(ev, action, geom);
    if (event.button === null && action !== "motion") return false;
    this.deps.send(event);
    return true;
  }
}
