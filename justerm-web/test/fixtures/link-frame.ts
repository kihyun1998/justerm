import type { DecodedFrame, FlagBits } from "../../src/types";

export const F: FlagBits = {
  bold: 0x01,
  italic: 0x02,
  underline: 0x04,
  strikethrough: 0x08,
  wide_char_spacer: 0x100,
  inverse: 0x200,
  dim: 0x400,
  hidden: 0x800,
  blink: 0x10,
  wide_char: 0x1000,
  wrapline: 0x2000,
};

export const COLS = 20;
export const ROWS = 3;

/** One row of a {@link frame}: `text` from column 0, padded to the width. A wide char takes two
 * columns (its spacer is written as codepoint 0); `wraps` sets the row's soft-wrap flag. */
interface Row {
  text: string;
  link?: number;
  wraps?: boolean;
}

export const WIDE = new Set(["한"]);

/** A frame writing each listed row whole, with an optional scroll op applied before it. */
export function frame(
  kind: number,
  rows: Record<number, Row>,
  linkTable: string[] = [],
  scroll?: { top: number; bottom: number; count: number },
): DecodedFrame {
  const codepoints: number[] = [];
  const flags: number[] = [];
  const link: number[] = [];
  const spans: number[] = [];
  for (const [line, r] of Object.entries(rows)) {
    spans.push(Number(line), 0, COLS - 1, codepoints.length, COLS);
    const start = codepoints.length;
    for (const c of r.text) {
      const l = c === " " ? 0 : (r.link ?? 0);
      codepoints.push(c.codePointAt(0)!);
      flags.push(WIDE.has(c) ? F.wide_char : 0);
      link.push(l);
      if (WIDE.has(c)) {
        codepoints.push(0);
        flags.push(F.wide_char_spacer);
        link.push(l);
      }
    }
    while (codepoints.length - start < COLS) {
      codepoints.push(0x20);
      flags.push(0);
      link.push(0);
    }
    if (r.wraps) flags[start + COLS - 1]! |= F.wrapline;
  }
  const n = codepoints.length;
  return {
    cols: COLS,
    rows: ROWS,
    kind,
    codepoints,
    fg: new Array(n).fill(0),
    bg: new Array(n).fill(0),
    flags,
    extra: new Array(n).fill(0),
    spans,
    sideTable: [],
    link,
    linkTable,
    ...(scroll ? { hasScroll: true, scrollTop: scroll.top, scrollBottom: scroll.bottom, scrollCount: scroll.count } : {}),
  } as DecodedFrame;
}
