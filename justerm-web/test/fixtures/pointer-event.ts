import type { CellGeometry } from "../../src/input";
import type { PointerEventLike } from "../../src/pointer";

// 10×20 px cells at the origin — pixel (col*10+2, row*20+5) is inside cell (col, row).
export const GEOM: CellGeometry = { originX: 0, originY: 0, cellWidth: 10, cellHeight: 20, cols: 80, rows: 24 };

export function at(col: number, row: number, over: Partial<PointerEventLike> = {}): PointerEventLike {
  return {
    clientX: col * 10 + 2,
    clientY: row * 20 + 5,
    button: 0,
    buttons: 0,
    detail: 1,
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    ...over,
  };
}

/** {@link at} with the primary button and Shift held. */
export const shift = (col: number, row: number, over: Partial<PointerEventLike> = {}): PointerEventLike =>
  at(col, row, { shiftKey: true, buttons: 1, ...over });
