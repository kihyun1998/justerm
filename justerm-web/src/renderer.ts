import type { DecodedFrame, FlagBits } from "./types";

/**
 * The renderer port — the small interface the widget drives.
 *
 * The renderer (WASM + WebGL2) sits behind this so the widget's wiring is testable
 * with a fake (no GL context). The real adapter ({@link import("./justerm-renderer").JustermRenderer})
 * wraps the first-party `justerm-renderer` and pushes each frame's cells + overlay + cursor +
 * decorations, letting the renderer composite them in wasm ([ADR-0018](https://github.com/kihyun1998/justerm/blob/master/docs/adr/0018-justerm-renderer.md), #273).
 */
export interface Renderer {
  /** Apply a decoded frame's content to the renderer's back buffer. */
  applyFrame(frame: DecodedFrame): void;
  /** Present the back buffer to the screen. */
  render(): void;
  /**
   * Show the cursor now and reset its blink phase. The widget calls it on
   * a key intent so the caret stays solid while typing instead of blinking off
   * right after a keystroke — the frame-driven cursor MOVE already restarts the
   * blink inside the renderer, but a keystroke arrives before its echo frame.
   * Optional: a renderer with no cursor (the test fake) may omit it.
   */
  restartCursorBlink?(): void;
  /**
   * Set the terminal's focus state. A blurred terminal stops blinking and
   * shows the inactive selection tint (xterm's two selection colours). The widget
   * drives it from focus/blur intents so the caret + selection reflect focus —
   * without this the blink and active tint persist after the page loses focus.
   * Optional: a renderer with no cursor/selection may omit it.
   *
   * **`mount()` calls this once with `false` before any focus event**, so an implementation
   * need not choose an initial value — and one that starts focused is corrected rather than left
   * blinking in a pane the user never clicked. It arrives **before the first frame and before the
   * first fit**: an implementation that presents from here must tolerate having no cursor and an
   * unsized surface. Only the widget's DOM group establishes it; a `Terminal` built without
   * `element` never attaches, so a renderer used that way still owns its own default — which is
   * why the first-party one starts unfocused too.
   */
  setFocused?(focused: boolean): void;
  /**
   * An IME composition started (`true`) or ended (`false`). The caret stays put for the
   * duration — two of the three references do this, and for the same reason: the caret is the
   * anchor a composing user is reading against.
   *
   * Driven from the hidden textarea's composition and `input` events, not from a frame: composition is a
   * browser-side fact the engine never sees. Optional: a renderer with no cursor may omit it.
   */
  setComposing?(composing: boolean): void;
  /**
   * Draw the in-progress composition at `(col, row)`, or clear it with an empty run (#249,
   * [ADR-0028](https://github.com/kihyun1998/justerm/blob/master/docs/adr/0028-composition-surfaces-have-one-writer-each.md)). `codepoints` is the preedit **as the OS reports it** — `compositionupdate.data`,
   * not the textarea's value, which lags it by one event (measured). Where the input method fires no
   * composition events, as WebKit's macOS Korean one does not, it is the text being edited in the textarea.
   *
   * Returns the column the caret and the IME anchor belong at: one past the run's last cell. The
   * widget cannot compute that itself — it has no `wcwidth`, and the run shifts left at the right
   * edge rather than clipping — so this return is the only source for it.
   *
   * Optional, and a renderer that omits it is not broken, only preedit-blind: the composition still
   * commits, the user just cannot see it until it does, which is the state every consumer was in
   * before this existed.
   */
  setPreedit?(col: number, row: number, codepoints: Uint32Array): number;
  /**
   * Draw the consumer's suggestion after the cursor at viewport cell `(col, row)`, or clear it with
   * an empty run ([justerm#972](https://github.com/kihyun1998/justerm/issues/972)). `color` is a
   * tagged colour reference like a frame's `fg`; `dim` draws it with the SGR 2 treatment. Renderer
   * state only: no cell of the engine changes. Does not present; the caller renders.
   *
   * Optional: a renderer that omits it draws no suggestion.
   */
  setSuggestion?(col: number, row: number, codepoints: Uint32Array, color: number, dim: boolean): void;
  /**
   * Underline the hovered link's cells, or clear it with empty spans. `spans` is stride-3
   * `(row, left, right)` viewport triples, `left..=right` inclusive. Kept until the next call.
   *
   * Optional: a renderer without it shows a hovered link by the pointer cursor alone.
   */
  setLinkHover?(spans: Uint32Array): void;
  /**
   * The decoder's cell flag bits. Read by the widget's link state to skip the trailing half
   * of a wide pair; a renderer without it leaves that state unable to tell a spacer from a blank.
   */
  readonly cellFlags?: FlagBits;
  /**
   * Release what the renderer runs on its own behalf — its animation loop and any listener it
   * registered. Called by {@link import("./terminal").Terminal.dispose}, **once**.
   *
   * **Why the widget calls this on an object it did not construct.** The consumer builds the
   * renderer and hands it over; the widget then drives it, and the renderer starts clocks *because*
   * it was driven — a rAF blink loop, a `prefers-reduced-motion` listener that redraws. Unsubscribing
   * from the frame source stops frames, not those. So without this the widget can be disposed and
   * its canvas still repaint. Both references for "who ends a handed-over component" answer the same
   * way: xterm.js disposes each consumer-constructed addon from `Terminal.dispose()`
   * (`common/public/AddonManager.ts` `dispose()` → `instance.dispose()`), and this port's sibling,
   * `FrameSource`, already gets the same treatment through the `Unsubscribe` it returns — it simply
   * handed the widget a means, and this one did not.
   *
   * **`Terminal.dispose()` is end of life, not unmount.** After it, the widget refuses to mount
   * again, so this is called once per widget and a renderer is not expected to come back. Reusing
   * one renderer across two Terminals is therefore not supported: the second `dispose()` would end a
   * renderer the first widget still holds.
   *
   * **Implementations must be idempotent** — a consumer that also calls `dispose()` on the renderer
   * it built must not be punished for it. (xterm.js buys this by wrapping the addon's own method
   * behind an `isDisposed` guard; this port asks for it instead of imposing a wrapper.)
   *
   * **What this does NOT promise.** It stops *work*, not *memory*: the concrete
   * {@link import("./justerm-renderer").JustermRenderer} keeps its wasm instance, GL context and the
   * canvas context-loss listeners its Rust side owns — those are released by the wasm binding's
   * `free()`, which cannot be called while the consumer still holds the object. What it does release
   * is its grid: the grid's GPU buffers go, and its font configuration's glyph atlas goes with the
   * last grid using it. A renderer that needs to release GPU resources should say so in its own docs.
   *
   * Optional: a renderer with nothing of its own to end (the test fake) may omit it.
   */
  dispose?(): void;
}
