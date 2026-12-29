import type { InputSink, TextareaLike } from "./input";

/** ASCII DEL (C0 `\x7f`) — a backspace while an IME is active shortens the
 * textarea, which we report as one delete (xterm's `C0.DEL`). */
const DEL = "\x7f";

/** The parts of a DOM `InputEvent` {@link CompositionController.input} reads. */
export interface InputEventLike {
  inputType: string;
  data: string | null;
  isComposing: boolean;
}

/** What {@link CompositionController.input} did: opened an in-place composition, changed the text of
 * the open one, closed it, or none of these. `"start"` also closes one that was open. */
export type InPlaceStep = "none" | "start" | "update" | "end";

/**
 * IME composition → committed text, ported from xterm's `CompositionHelper`.
 *
 * the renderer's canvas can't receive composition events, so a hidden `<textarea>`
 * over the cursor is the real input target; this controller is driven by that
 * textarea's composition events and reads its VALUE (never the event `data`) to
 * recover the committed text. `data` is unreliable on Chromium, and for Korean an
 * ending consonant (종성) can migrate to the next syllable when the following
 * input is a vowel — so the last `compositionupdate` data misdescribes the
 * character. Reading `textarea.value` after the native event settles is the fix.
 *
 * The read is deferred (`setTimeout(0)` in the browser) because composition events
 * fire BEFORE the textarea mutates on most browsers; the `defer` seam is injected
 * so tests flush it deterministically. Committed text goes out as a `text` intent
 * (raw, unbracketed) on the shared {@link InputSink}.
 *
 * An input method can also edit the textarea with no composition events, as WebKit's macOS Korean one
 * does. {@link CompositionController.input} takes the textarea's `input` events and handles those.
 */
export class CompositionController {
  private isComposing = false;
  private isSendingComposition = false;
  private start = 0;
  private end = 0;
  private suffix = "";
  private dataAlreadySent = "";
  private pendingTextareaChange = false;
  private valueRead = "";
  private inPlace = false;
  private leftToBrowser: string | undefined;

  constructor(
    private readonly textarea: TextareaLike,
    private readonly sink: InputSink,
    private readonly defer: (fn: () => void) => void = (fn) => {
      setTimeout(fn, 0);
    },
  ) {}

  /** Whether a composition is in progress or its committed text is still pending.
   * {@link CompositionController.clearable} is what says the textarea may be emptied.
   *
   * Not the same question as {@link CompositionController.composing}, and the difference is
   * load-bearing: this stays true across the deferred commit read, which is the window a
   * continuous-CJK `compositionstart` lands in. */
  get active(): boolean {
    return this.isComposing || this.isSendingComposition;
  }

  /** Whether the OS currently owns a candidate window over the textarea — true from
   * `compositionstart` until `compositionend`, and no longer — or an in-place composition is open
   * ({@link CompositionController.composingInPlace}).
   *
   * This is the predicate the IME anchor is frozen on (#637/#649): the OS re-reads the anchor
   * while a composition is open, so moving it walks the candidate window away from the text
   * being composed. {@link CompositionController.active} is deliberately NOT that predicate —
   * it outlives the candidate window by one deferred read, and gating the anchor on it would
   * swallow #631's `compositionstart` re-sync in ordinary Korean/Japanese typing. */
  get composing(): boolean {
    return this.isComposing;
  }

  /** Whether nothing still has to be read from the textarea, so its value may be emptied: no
   * composition is {@link CompositionController.active} and no keydown 229 awaits its deferred read. */
  get clearable(): boolean {
    return !this.active && !this.pendingTextareaChange;
  }

  /** Whether the open composition is one an input method makes by editing the textarea in place,
   * without composition events — see {@link CompositionController.input}. */
  get composingInPlace(): boolean {
    return this.inPlace;
  }

  /** The text of the open in-place composition, `""` when none is open. */
  get inPlaceText(): string {
    return this.inPlace ? this.textarea.value.substring(this.start, this.end) : "";
  }

  /**
   * Route the textarea's `input` event. WebKit fires no composition events for the macOS Korean input
   * method ([WebKit 274700](https://bugs.webkit.org/show_bug.cgi?id=274700)): the syllable is inserted
   * and then replaced in place. That is an in-place composition: its text is sent once, when more text
   * is inserted, when {@link CompositionController.keydown} gets a key that ends a composition, or at
   * {@link CompositionController.finishInPlace}.
   */
  input(ev: InputEventLike): InPlaceStep {
    const inComposition = this.active && !this.inPlace;
    if (ev.isComposing || inComposition) return "none";
    const caret = this.textarea.selectionEnd ?? this.textarea.value.length;
    if (ev.inputType === "insertText" && ev.data) {
      this.valueRead = this.textarea.value;
      const ofKey = ev.data === this.leftToBrowser;
      this.leftToBrowser = undefined;
      if (ofKey) return "none";
      const wasOpen = this.inPlace;
      this.finishInPlace();
      if (!/^\p{Script=Hangul}$/u.test(ev.data)) {
        this.emit(ev.data);
        return wasOpen ? "end" : "none";
      }
      this.isComposing = this.inPlace = true;
      this.start = Math.max(caret - ev.data.length, 0);
      this.end = caret;
      return "start";
    }
    if (!this.inPlace) return "none";
    if (ev.inputType !== "insertReplacementText" && ev.inputType !== "deleteContentBackward") return "none";
    this.valueRead = this.textarea.value;
    this.end = Math.max(this.start, caret);
    if (this.end > this.start) return "update";
    this.finishInPlace();
    return "end";
  }

  /** Tell the controller that the key it was last given, whose `KeyboardEvent.key` is `key`, keeps its
   * browser default, so the character it puts in the textarea is not text to send. Holds until text
   * is inserted, the next {@link CompositionController.keydown}, or the deferred read after the key. */
  keyLeftToBrowser(key: string): void {
    this.leftToBrowser = key;
    this.defer(() => {
      this.leftToBrowser = undefined;
    });
  }

  /** Send the open in-place composition's text and close it. Does nothing when none is open. */
  finishInPlace(): void {
    if (this.inPlace) this.finalize(false);
  }

  /** A composition began — anchor the start at the caret (selection, not length,
   * so screen-reader mode's textarea prefill doesn't skew it). */
  compositionStart(): void {
    this.finishInPlace();
    this.isComposing = true;
    const value = this.textarea.value;
    const s = this.textarea.selectionStart ?? value.length;
    const e = this.textarea.selectionEnd ?? s;
    this.start = Math.min(s, e);
    this.end = Math.max(s, e);
    this.suffix = value.substring(this.end);
    this.dataAlreadySent = "";
  }

  /** In-progress composition text (drives the on-screen view; NOT the source of
   * the committed text). Tracks the composition END through the caret once the
   * textarea settles, so a synchronous finalize (Enter) has the right range. */
  compositionUpdate(_data: string): void {
    this.defer(() => {
      this.end = Math.max(this.start, this.textarea.selectionEnd ?? this.textarea.value.length);
    });
  }

  /** The composition ended — read the committed text once the textarea settles. */
  compositionEnd(): void {
    this.finalize(true);
  }

  /** Route a keydown during/after composition. Returns whether the caller should
   * still process it as a key (`false` = the IME swallowed it). While composing, a
   * composition/modifier key continues the composition; any other key (Enter)
   * finalizes it FIRST — synchronously — so the committed text is sent before the
   * command runs, then the key itself is still handled (`true`). */
  keydown(keyCode: number): boolean {
    this.leftToBrowser = undefined;
    if (this.isComposing || this.isSendingComposition) {
      // 229 = composition character, 20 = CapsLock, 16/17/18 = Shift/Ctrl/Alt.
      if (keyCode === 20 || keyCode === 229) return false;
      if (keyCode === 16 || keyCode === 17 || keyCode === 18) return false;
      this.finalize(false);
    }
    if (keyCode === 229) {
      this.handleAnyTextareaChanges();
      return false;
    }
    return true;
  }

  /** A non-composition character was typed while an IME was active (keyCode 229
   * with no composition). The character lands in the textarea after this event, so
   * diff the value once it settles: a longer value = inserted text, shorter = a
   * delete (send DEL), same length but changed = a replacement. Coalesced by the
   * pending flag so one keystroke diffs once. */
  private handleAnyTextareaChanges(): void {
    if (this.pendingTextareaChange) return;
    this.pendingTextareaChange = true;
    this.valueRead = this.textarea.value;
    this.defer(() => {
      this.pendingTextareaChange = false;
      if (this.isComposing) return; // a composition started since — let it own the input
      const oldValue = this.valueRead;
      const newValue = this.textarea.value;
      const diff = newValue.replace(oldValue, "");
      this.dataAlreadySent = diff;
      if (newValue.length > oldValue.length) this.sink.send({ kind: "text", text: diff });
      else if (newValue.length < oldValue.length) this.sink.send({ kind: "text", text: DEL });
      else if (newValue !== oldValue) this.sink.send({ kind: "text", text: newValue });
    });
  }

  /** Extract and send the committed text. `waitForPropagation` false sends it
   * synchronously (a non-composition keystroke like Enter arrived first, so the
   * composition must go out before the command runs); true defers the read until
   * the native compositionend settles the textarea. */
  private finalize(waitForPropagation: boolean): void {
    this.isComposing = false;
    this.inPlace = false;
    if (waitForPropagation) {
      this.finalizeDeferred();
      return;
    }
    this.isSendingComposition = false;
    this.emit(this.textarea.value.substring(this.start, this.end));
  }

  /** Read + send the committed text after the textarea settles. Snapshots the
   * range because a new composition may start before the deferred read runs. */
  private finalizeDeferred(): void {
    const startSnapshot = this.start;
    const suffixSnapshot = this.suffix;
    this.isSendingComposition = true;
    this.defer(() => {
      if (!this.isSendingComposition) return; // superseded / cancelled
      this.isSendingComposition = false;
      const value = this.textarea.value;
      // Skip a prefix already sent by a keydown (Issue #3191).
      const from = startSnapshot + this.dataAlreadySent.length;
      if (this.isComposing) {
        // A NEW composition started before this read ran (continuous CJK). Stop at its
        // start, else this commit leaks the new composition's in-progress text — which
        // its own compositionend would then send again (xterm CompositionHelper L186-188).
        this.emit(value.substring(from, Math.max(from, this.start)));
        return;
      }
      // Keep any pre-existing suffix out of the commit so it isn't resent.
      const valueEnd =
        suffixSnapshot.length > 0 && value.endsWith(suffixSnapshot)
          ? value.length - suffixSnapshot.length
          : value.length;
      this.emit(value.substring(from, Math.max(from, valueEnd)));
    });
  }

  /** Send committed text as a raw `text` intent — nothing for an empty commit. */
  private emit(text: string): void {
    if (text.length > 0) this.sink.send({ kind: "text", text });
  }
}

/** A cell, by column and row. Carries GRID cells (the cursor a frame reported, a composition's
 * origin and run end) and VIEWPORT cells (where the hidden textarea is anchored); {@link viewportCell}
 * maps the first onto the second. */
export interface TextareaAnchor {
  col: number;
  row: number;
}

/**
 * `cell`, a GRID cell, as the viewport cell it is shown at under display offset `displayOffset`, or
 * `undefined` when its row is off the bottom of a `rows`-row viewport (or there is no cell). At
 * offset `d` grid row `r` is shown at `r + d` while that is `< rows`. Why:
 * `docs/map/invariant/composition-is-browser-owned-state.md`.
 */
export function viewportCell(
  cell: TextareaAnchor | undefined,
  displayOffset: number,
  rows: number,
): TextareaAnchor | undefined {
  if (!cell) return undefined;
  const row = cell.row + displayOffset;
  return row < rows ? { col: cell.col, row } : undefined;
}

/**
 * Whether the hidden textarea must move, and the cache key to remember (#631). `cursor` is the
 * VIEWPORT cell the anchor is written at (see {@link viewportCell}), and the key is that cell's
 * coordinate; `force` overrides it, for the callers that sit where something reads
 * the anchor. `composing` suppresses every path, forced or not, so the anchor stays put while a
 * composition is open (#637, #649). A suppressed or unchanged move is `undefined`, which leaves the
 * cache alone.
 *
 * `composing` is `CompositionController.composing` (`isComposing`), never `active`.
 *
 * Why the cache and `force`: `docs/map/invariant/cell-size-is-derived-state.md`. Why the freeze,
 * and why the preedit writer bypasses it: `docs/map/invariant/composition-is-browser-owned-state.md`.
 */
export function textareaMove(
  cursor: TextareaAnchor | undefined,
  lastKey: string,
  force: boolean,
  composing: boolean,
): { col: number; row: number; key: string } | undefined {
  if (!cursor) return undefined;
  const key = `${cursor.col},${cursor.row}`;
  if (composing || (!force && key === lastKey)) return undefined;
  return { col: cursor.col, row: cursor.row, key };
}

/**
 * What a `compositionupdate` should do to the drawn run (#249): nothing, when the text is unchanged
 * or there is no origin yet, or push these codepoints at `origin` — split by code point, not by
 * UTF-16 unit. Why: `docs/map/territory/input-encoding.md`.
 */
export function preeditIntent(
  text: string,
  lastText: string,
  origin: TextareaAnchor | undefined,
): { codepoints: Uint32Array; origin: TextareaAnchor } | undefined {
  if (text === lastText || !origin) return undefined;
  return { codepoints: Uint32Array.from(text, (c) => c.codePointAt(0) ?? 0), origin };
}

/**
 * Where a composition that is starting should draw (#911): `lastRunEnd` while a commit is still in
 * flight and a previous run has an end, otherwise `cursorAnchor`. `cursorAnchor` is the cursor the last frame reported;
 * `lastRunEnd` is where the previous composition's run finished — the renderer's caret column, one
 * past its last cell. Why a commit in flight makes the frame's cursor stale:
 * `docs/map/invariant/composition-is-browser-owned-state.md`.
 */
export function preeditLatch(
  cursorAnchor: TextareaAnchor | undefined,
  lastRunEnd: TextareaAnchor | undefined,
  commitPending: boolean,
): TextareaAnchor | undefined {
  if (commitPending && lastRunEnd) return lastRunEnd;
  return cursorAnchor;
}
