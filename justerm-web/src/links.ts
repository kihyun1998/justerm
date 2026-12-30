// Plain-text URL detection (#113 / ADR-0017 (ii)): the engine assembles the
// viewport's logical-line text + a per-char cell map (it has the whole buffer);
// the consumer — here — runs the URL regex and `new URL()` validation over that
// text and maps matches back through the cells. The policy (what a URL is) stays
// web-side.

/** A viewport logical line from the engine: assembled text + per-char cell. */
export interface LogicalLine {
  text: string;
  /** Per `text` char, its viewport `[row, col]`. `row` outside `0..rows` is
   * off-screen wrapped context (the consumer highlights only in-range cells). */
  cells: ReadonlyArray<readonly [number, number]>;
}

/** A detected link: its URI and the viewport cells it covers. */
export interface Link {
  uri: string;
  cells: ReadonlyArray<readonly [number, number]>;
}

import type { MouseEventLike } from "./input";
import type { DecodedFrame } from "./types";

/** `[line, left, right, cell_offset, count]` — the cell span directory stride. */
const SPAN_STRIDE = 5;

/** Explicit OSC 8 hyperlinks from the frame (source (a)): cells sharing a link
 * index are one link, its URI `linkTable[index - 1]`. Walks the span directory
 * the same way the renderer does, reading the per-cell `link` column.
 *
 * One frame's links only: a Partial frame ships only damaged spans, so a link's
 * undamaged cells are absent from it. `TerminalOptions.links` keeps links whole
 * across frames from the widget's cell mirror, which groups by contiguous
 * runs rather than by this frame-local index. */
export function osc8Links(frame: DecodedFrame): Link[] {
  const { spans, link, linkTable } = frame;
  if (!link || !linkTable) return [];
  // Group cells by their link index, preserving first-seen order.
  const byIndex = new Map<number, Array<readonly [number, number]>>();
  for (let s = 0; s < spans.length; s += SPAN_STRIDE) {
    const line = spans[s]!;
    const left = spans[s + 1]!;
    const cellOffset = spans[s + 3]!;
    const count = spans[s + 4]!;
    for (let k = 0; k < count; k++) {
      const index = link[cellOffset + k]!;
      if (index === 0) continue;
      let cells = byIndex.get(index);
      if (!cells) byIndex.set(index, (cells = []));
      cells.push([line, left + k]);
    }
  }
  const links: Link[] = [];
  for (const [index, cells] of byIndex) {
    links.push({ uri: linkTable[index - 1]!, cells });
  }
  return links;
}

/** xterm's strict http(s) URL regex: from `://` up to the first whitespace/quote
 * /unsafe char, with a trailing-punctuation guard (no final `,.!?` or brackets).
 * Source: `addon-web-links/src/WebLinksAddon.ts`. */
export const URL_REGEX = /(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\^<>`]*[^\s"':,.!?{}|\\^~[\]`()<>]/;

/** Whether `s` is a safe-to-linkify URL. Beyond `new URL()` parsing, the
 * displayed text must literally begin with the *normalized* origin (xterm's
 * guard) — this rejects homograph / punycode-IDN / octal-or-hex-IP hosts whose
 * normalized form differs from the glyphs shown, which would navigate somewhere
 * other than what the user reads. Source: xterm `WebLinkProvider.ts isUrl`. */
function isUrl(s: string): boolean {
  try {
    const url = new URL(s);
    const base =
      url.username && url.password
        ? `${url.protocol}//${url.username}:${url.password}@${url.host}`
        : url.username
          ? `${url.protocol}//${url.username}@${url.host}`
          : `${url.protocol}//${url.host}`;
    return s.toLowerCase().startsWith(base.toLowerCase());
  } catch {
    return false;
  }
}

/** Detect URLs in a logical line, mapping each back to its covering cells. The
 * regex is the consumer's policy; pass a custom one to override the default. */
export function computeLinks(line: LogicalLine, regex: RegExp = URL_REGEX): Link[] {
  // exec-loop needs the global flag to advance past each match.
  const rex = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : regex.flags + "g");
  const links: Link[] = [];
  let m: RegExpExecArray | null;
  while ((m = rex.exec(line.text)) !== null) {
    const uri = m[0];
    if (!isUrl(uri)) continue;
    // `cells` is one entry per code point (the engine pushes one per char), but
    // `m.index`/`uri.length` are UTF-16 code units — convert via code-point
    // counts so an astral char (emoji) before/in the URL doesn't shift the slice.
    const start = [...line.text.slice(0, m.index)].length;
    links.push({ uri, cells: line.cells.slice(start, start + [...uri].length) });
  }
  return links;
}

/**
 * The consumer-wired seam plain-text URL detection reads through. In frame mode the backend
 * answers from core's `viewport_logical_lines`: the logical line whose `cells` include viewport row
 * `row`, or `undefined` when no line does. Asked on demand, for the row under the pointer — never
 * once per frame. Sibling to {@link import("./selection").SelectionPort} and
 * {@link import("./search").SearchPort}.
 */
export interface LinkPort {
  lineAt(row: number): Promise<LogicalLine | undefined>;
}

/** The widget's link wiring (#934), handed over as `TerminalOptions.links`. */
export interface LinkOptions {
  /** A link was activated. Opening it is the consumer's policy; the widget never opens anything. */
  onActivate(uri: string, ev: MouseEventLike): void;
  /**
   * The pointer is over the link `uri`, one a click there would activate: for a note that says where
   * it opens, or shows the address an OSC 8 link's text can hide. Called once as the hover begins.
   *
   * `ev` is the pointer's last motion. A hover can also begin under a resting pointer, when a frame
   * draws a link there or {@link port} answers, and `ev` is then the motion that brought it there.
   *
   * `spans` is where the link is on screen, to place a note by: `[row, left, right]` three numbers at
   * a time, one run of columns each, in reading order; a row can hold more than one. Rows and columns
   * count from 0 at the viewport's top left, and `right` is the run's last column. The array is made
   * for this call and yours to keep; a link that moves is a new hover with new spans.
   */
  onHover?(uri: string, ev: MouseEventLike, spans: Uint32Array): void;
  /**
   * The pointer is over the link `uri`, and only a click with Shift would activate it: the application
   * tracks presses and takes a plain click. For a note that says so. The arguments are
   * {@link onHover}'s. The widget draws no underline and no pointer cursor here, since they say a plain
   * click opens the link.
   *
   * One hover is announced through one of the two hooks. It goes from one to the other, with
   * {@link onLeave} between, when the pointer moves with Shift newly held or let go, and when the
   * application starts or stops tracking presses. Shift going down or up under a resting pointer
   * announces nothing until the pointer moves.
   *
   * Leave it out and such a link is no hover at all: no hook is called, and neither {@link port} nor
   * {@link activates} is asked about it.
   */
  onHoverNeedsShift?(uri: string, ev: MouseEventLike, spans: Uint32Array): void;
  /**
   * The hover {@link onHover} or {@link onHoverNeedsShift} announced ended: the pointer left the link,
   * a drag that started on it left the pressed cell, a frame removed or moved it, the click that would
   * activate it changed between a plain one and one with Shift, {@link activates} answered no, or the
   * widget was disposed. Called once per announced hover, and before the next one when the pointer goes
   * from one link to another.
   */
  onLeave?(): void;
  /** Where plain-text URL detection reads its text. Omit it and only OSC 8 links are live. */
  port?: LinkPort;
  /** The URL pattern, run over each logical line. Defaults to {@link URL_REGEX}. */
  regex?: RegExp;
  /** Whether a press with these modifiers may activate a link. Defaults to every press. Asked about a
   * hover too: with the motion's own event or, before {@link onHoverNeedsShift}, with a plain object
   * holding that event's {@link MouseEventLike} fields and `shiftKey` true. */
  activates?(ev: MouseEventLike): boolean;
}

/** Two links are one link when they cover the same cells with the same URI. */
function sameLink(a: Link | undefined, b: Link | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.uri !== b.uri || a.cells.length !== b.cells.length) return false;
  return a.cells.every(([r, c], i) => r === b.cells[i]![0] && c === b.cells[i]![1]);
}

/**
 * Drives link hover/click against the current frame's links. Pure logic — no
 * DOM: the widget feeds it the pointer cell (mapped from pixels) and the link
 * sets; it fires hover/leave (underline + pointer cursor) and activate (open).
 * OSC 8 links take precedence over regex-detected ones on the same cell.
 */
export class LinkController {
  private links: Link[] = [];
  private hovered: Link | undefined;
  /** Last pointer cell, so a frame's `setLinks` can re-resolve the hover there. */
  private last: readonly [number, number] | undefined;
  /** The link under the last {@link press}, until its {@link release}. */
  private pressed: Link | undefined;
  private readonly onHover: (link: Link) => void;
  private readonly onLeave: () => void;
  private readonly onActivate: (uri: string) => void;

  constructor(opts: {
    onHover?: (link: Link) => void;
    onLeave?: () => void;
    onActivate?: (uri: string) => void;
  } = {}) {
    this.onHover = opts.onHover ?? (() => {});
    this.onLeave = opts.onLeave ?? (() => {});
    this.onActivate = opts.onActivate ?? (() => {});
  }

  /** Set the current links (e.g. each frame). OSC 8 first → precedence over regex
   * on a shared cell. Re-resolves the hover at the last pointer so a link that
   * appears/disappears under a stationary pointer fires hover/leave. */
  setLinks(osc8: Link[], regex: Link[]): void {
    this.links = [...osc8, ...regex];
    if (this.last) this.resolve(this.last[0], this.last[1]);
  }

  /** Pointer moved to viewport cell `(row, col)`. Fires hover/leave on change. */
  pointerMove(row: number, col: number): void {
    this.last = [row, col];
    this.resolve(row, col);
  }

  /** The pointer is over no cell a click could open a link at. Fires leave if hovering. */
  pointerLeave(): void {
    this.last = undefined;
    if (this.hovered) this.onLeave();
    this.hovered = undefined;
  }

  /** Transition the hover to the link (if any) at `(row, col)`. Compares by
   * {@link sameLink}, so re-setting equal links across frames doesn't churn leave/hover. */
  private resolve(row: number, col: number): void {
    const link = this.linkAt(row, col);
    if (sameLink(link, this.hovered)) {
      this.hovered = link; // keep state fresh, no event
      return;
    }
    if (this.hovered) this.onLeave();
    this.hovered = link;
    if (link) this.onHover(link);
  }

  /** A click at viewport cell `(row, col)` — activates the link there, if any. */
  click(row: number, col: number): void {
    const link = this.linkAt(row, col);
    if (link) this.onActivate(link.uri);
  }

  /** A press at `(row, col)`: remembers the link there for {@link release}. Returns whether there is
   * one. */
  press(row: number, col: number): boolean {
    this.pressed = this.linkAt(row, col);
    return this.pressed !== undefined;
  }

  /** A release at `(row, col)`: activates the link there when it is the pressed one. */
  release(row: number, col: number): void {
    const pressed = this.pressed;
    this.pressed = undefined;
    const link = this.linkAt(row, col);
    if (link && sameLink(link, pressed)) this.onActivate(link.uri);
  }

  private linkAt(row: number, col: number): Link | undefined {
    return this.links.find((l) => l.cells.some(([r, c]) => r === row && c === col));
  }
}
