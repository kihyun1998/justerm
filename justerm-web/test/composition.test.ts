import { describe, it, expect } from "vitest";
import { CompositionController } from "../src/composition";
import { StubInputSink, type TextareaLike } from "../src/input";

/** A mutable fake textarea — the browser mutates `value`/selection during a
 * real composition, so tests drive those directly (no DOM). */
function fakeTextarea(value = ""): TextareaLike & { value: string; selectionStart: number; selectionEnd: number } {
  return { value, selectionStart: value.length, selectionEnd: value.length };
}

/** A manual-flush stand-in for `setTimeout(0)`, so a test controls exactly when
 * the deferred textarea reads happen (the whole mechanism hinges on reading the
 * textarea AFTER the native composition event completes). FIFO, like the macro
 * task queue. */
function manualDefer(): { defer: (fn: () => void) => void; flush: () => void } {
  const q: Array<() => void> = [];
  return {
    defer: (fn) => q.push(fn),
    flush: () => {
      while (q.length) q.shift()!();
    },
  };
}

describe("CompositionController", () => {
  it("emits the committed text read from the textarea, not the event data", () => {
    const ta = fakeTextarea("");
    const sink = new StubInputSink();
    const { defer, flush } = manualDefer();
    const c = new CompositionController(ta, sink, defer);

    c.compositionStart(); // start = 0 (empty textarea)
    c.compositionUpdate("ㅎ"); // in-progress view text (not what gets committed)
    ta.value = "한"; // the browser commits the syllable into the textarea
    c.compositionEnd();
    flush(); // the deferred read + send fires

    expect(sink.sent).toEqual([{ kind: "text", text: "한" }]);
  });

  it("uses the final textarea value when the jongseong migrated (event data lies)", () => {
    // Korean: an ending consonant can move to the next syllable when the next input
    // is a vowel, so the last compositionupdate `data` ("니") misdescribes the commit
    // ("아니"). Reading the textarea value is the only correct source.
    const ta = fakeTextarea("");
    const sink = new StubInputSink();
    const { defer, flush } = manualDefer();
    const c = new CompositionController(ta, sink, defer);

    c.compositionStart();
    c.compositionUpdate("안");
    c.compositionUpdate("니"); // misleading final view (the jongseong migrated)
    ta.value = "아니"; // the browser committed the whole thing
    c.compositionEnd();
    flush();

    expect(sink.sent).toEqual([{ kind: "text", text: "아니" }]);
  });

  it("excludes text that already followed the cursor (no resend of the suffix)", () => {
    // The caret sits before existing text ("world"); composing inserts before it, so
    // the committed value is "안world" — only "안" is new and must be sent.
    const ta = fakeTextarea("world");
    ta.selectionStart = 0;
    ta.selectionEnd = 0;
    const sink = new StubInputSink();
    const { defer, flush } = manualDefer();
    const c = new CompositionController(ta, sink, defer);

    c.compositionStart(); // start = 0, suffix = "world"
    c.compositionUpdate("안");
    ta.value = "안world";
    c.compositionEnd();
    flush();

    expect(sink.sent).toEqual([{ kind: "text", text: "안" }]);
  });

  it("Enter finalizes the composition synchronously, before the key is processed", () => {
    const ta = fakeTextarea("");
    const sink = new StubInputSink();
    const { defer, flush } = manualDefer();
    const c = new CompositionController(ta, sink, defer);

    c.compositionStart();
    c.compositionUpdate("한");
    ta.value = "한";
    ta.selectionEnd = 1;
    flush(); // the compositionupdate end-tracking settles (end = 1)

    const proceed = c.keydown(13); // Enter — no compositionend event has fired yet

    expect(sink.sent).toEqual([{ kind: "text", text: "한" }]); // sent NOW, no flush
    expect(proceed).toBe(true); // the caller still handles Enter as a key afterwards
  });

  it("swallows composition and modifier keys while composing (no premature finalize)", () => {
    const ta = fakeTextarea("");
    const sink = new StubInputSink();
    const { defer } = manualDefer();
    const c = new CompositionController(ta, sink, defer);

    c.compositionStart();
    ta.value = "한";

    expect(c.keydown(229)).toBe(false); // composition character
    expect(c.keydown(20)).toBe(false); // CapsLock
    expect(c.keydown(16)).toBe(false); // Shift
    expect(c.keydown(17)).toBe(false); // Ctrl
    expect(c.keydown(18)).toBe(false); // Alt
    expect(sink.sent).toEqual([]); // still composing — nothing finalized
  });

  it("sends a non-composition character typed while the IME is active (229, not composing)", () => {
    const ta = fakeTextarea("");
    const sink = new StubInputSink();
    const { defer, flush } = manualDefer();
    const c = new CompositionController(ta, sink, defer);

    const proceed = c.keydown(229); // IME active, but no composition in progress
    ta.value = "1"; // the char lands in the textarea after the event settles
    flush();

    expect(proceed).toBe(false); // 229 is swallowed — handled via the diff, not as a key
    expect(sink.sent).toEqual([{ kind: "text", text: "1" }]);
  });

  it("reports a backspace while the IME is active as a single DEL", () => {
    const ta = fakeTextarea("ab");
    const sink = new StubInputSink();
    const { defer, flush } = manualDefer();
    const c = new CompositionController(ta, sink, defer);

    c.keydown(229); // IME active, non-composing
    ta.value = "a"; // a character was removed
    flush();

    expect(sink.sent).toEqual([{ kind: "text", text: "\x7f" }]); // one DEL
  });

  it("a fresh composition is not truncated by a prior keydown send (dataAlreadySent reset)", () => {
    const ta = fakeTextarea("");
    const sink = new StubInputSink();
    const { defer, flush } = manualDefer();
    const c = new CompositionController(ta, sink, defer);

    // A 229 keydown sends "1" and records it as already-sent.
    c.keydown(229);
    ta.value = "1";
    flush();

    // A brand-new composition then commits "한"; compositionstart must reset the
    // already-sent length, else the commit would be shortened to "" (start over-skipped).
    ta.selectionStart = 1;
    ta.selectionEnd = 1; // caret after "1"
    c.compositionStart();
    c.compositionUpdate("한");
    ta.value = "1한";
    ta.selectionEnd = 2;
    c.compositionEnd();
    flush();

    expect(sink.sent).toEqual([
      { kind: "text", text: "1" },
      { kind: "text", text: "한" },
    ]);
  });

  it("a new composition starting before the deferred read stops the commit at its start", () => {
    // Continuous CJK: the IME commits "가" and immediately starts "나" in the same task,
    // BEFORE the previous commit's deferred read runs. The read must stop at the new
    // composition's start, not run to the value end — else "가"'s commit leaks "나"'s
    // in-progress jamo and "나" is then sent again (double-send / corruption).
    const ta = fakeTextarea("");
    const sink = new StubInputSink();
    const { defer, flush } = manualDefer();
    const c = new CompositionController(ta, sink, defer);

    c.compositionStart(); // A: start = 0
    c.compositionUpdate("가");
    ta.value = "가";
    ta.selectionEnd = 1;
    c.compositionEnd(); // schedules A's deferred read (start snapshot = 0)

    // B starts before A's read flushes; the caret is after "가", B composes a jamo.
    ta.selectionStart = 1;
    ta.selectionEnd = 1;
    c.compositionStart(); // B: start = 1, isComposing = true
    c.compositionUpdate("ㄴ");
    ta.value = "가ㄴ"; // B in progress

    flush(); // A's read runs while B composes — must emit only "가"

    expect(sink.sent).toEqual([{ kind: "text", text: "가" }]);

    // B commits "나".
    ta.value = "가나";
    ta.selectionEnd = 2;
    c.compositionEnd();
    flush();

    expect(sink.sent).toEqual([
      { kind: "text", text: "가" },
      { kind: "text", text: "나" },
    ]);
  });
});

/**
 * `composing` and `active` answer different questions, and #649 turns on the difference.
 *
 * `active` is "composition work is still in flight" — it stays true through the deferred
 * commit read, because that is what the textarea-clearing glue needs. `composing` is "the OS
 * owns the candidate window right now", which is the only state in which the anchor must not
 * move. Feeding the anchor guard `active` looks equivalent and is not: it holds the guard shut
 * across the window a continuous-CJK `compositionstart` lands in, which is exactly where #631's
 * re-sync runs.
 */
describe("composing vs active — the window the anchor guard must key on (#649)", () => {
  it("drops at compositionend while active stays up until the commit read runs", () => {
    const ta = fakeTextarea("");
    const sink = new StubInputSink();
    const { defer, flush } = manualDefer();
    const c = new CompositionController(ta, sink, defer);

    c.compositionStart();
    ta.value = "가";
    ta.selectionEnd = 1;
    expect(c.composing).toBe(true);
    expect(c.active).toBe(true);

    c.compositionEnd(); // the candidate window is gone; the commit read is still queued
    expect(c.composing).toBe(false);
    expect(c.active).toBe(true);

    flush();
    expect(c.composing).toBe(false);
    expect(c.active).toBe(false);
  });

  it("is false at the instant a continuous-CJK compositionstart is handled", () => {
    // The forcing case. `Terminal.attach`'s onStart re-anchors BEFORE calling compositionStart(),
    // so what that re-sync reads is this state — and in continuous CJK the previous commit's read
    // has not run, so `active` is still true. A guard keyed on `active` would swallow the re-sync
    // in the normal Korean/Japanese typing pattern; one keyed on `composing` lets it through.
    const ta = fakeTextarea("");
    const sink = new StubInputSink();
    const { defer } = manualDefer(); // deliberately never flushed — the read stays queued
    const c = new CompositionController(ta, sink, defer);

    c.compositionStart(); // A
    ta.value = "가";
    ta.selectionEnd = 1;
    c.compositionEnd(); // A's read is queued; B is about to start

    expect(c.active).toBe(true); // work in flight...
    expect(c.composing).toBe(false); // ...but no candidate window: the re-sync must pass here

    c.compositionStart(); // B
    expect(c.composing).toBe(true);
  });
});

/**
 * WebKit runs the macOS Korean input method without composition events: it edits the textarea in
 * place, and each edit arrives before its keydown 229. The sequences are the ones recorded in
 * https://github.com/xtermjs/xterm.js/issues/6284 and in #1128.
 */
describe("text an input method edits in place, with no composition events (#1128)", () => {
  function inPlace() {
    const ta = fakeTextarea("");
    const sink = new StubInputSink();
    const { defer, flush } = manualDefer();
    const c = new CompositionController(ta, sink, defer);
    const edit = (inputType: string, data: string | null, value: string) => {
      ta.value = value;
      ta.selectionStart = ta.selectionEnd = value.length;
      return c.input({ inputType, data, isComposing: false });
    };
    return {
      ta,
      c,
      flush,
      edit,
      insert: (data: string, value: string) => edit("insertText", data, value),
      replace: (data: string, value: string) => edit("insertReplacementText", data, value),
      key: (keyCode: number) => {
        const proceed = c.keydown(keyCode);
        flush();
        return proceed;
      },
      sent: () => sink.sent.map((i) => (i.kind === "text" ? i.text : i.kind)),
    };
  }

  it("sends each syllable once, when the next one starts or a key ends it", () => {
    const t = inPlace();
    t.insert("ㅇ", "ㅇ");
    t.key(229);
    t.replace("아", "아");
    t.key(229);
    t.replace("안", "안");
    t.key(229);
    t.replace("안", "안");
    expect(t.sent()).toEqual([]);

    t.insert("ㄴ", "안ㄴ");
    t.key(229);
    expect(t.sent()).toEqual(["안"]);
    t.replace("녀", "안녀");
    t.key(229);
    t.replace("녕", "안녕");
    t.key(229);

    expect(t.key(13)).toBe(true);
    expect(t.sent()).toEqual(["안", "녕"]);
  });

  it("sends text that is not Hangul at once, after the syllable before it", () => {
    const t = inPlace();
    t.insert("하", "하");
    t.key(229);
    t.replace("한", "한");
    t.key(229);

    expect(t.insert(".", "한.")).toBe("end");
    expect(t.sent()).toEqual(["한", "."]);
    expect(t.c.composing).toBe(false);
    t.key(229);
    expect(t.sent()).toEqual(["한", "."]);

    expect(t.insert("😀", "한.😀")).toBe("none");
    expect(t.sent()).toEqual(["한", ".", "😀"]);
  });

  it("sends inserted Hangul of more than one syllable at once: only a single one can be unfinished", () => {
    const t = inPlace();
    expect(t.insert("안녕하세요", "안녕하세요")).toBe("none");
    expect(t.sent()).toEqual(["안녕하세요"]);
    expect(t.c.composing).toBe(false);
  });

  it("does not send a syllable the input method deletes, and sends what is left of one it shortens", () => {
    const deleted = inPlace();
    deleted.insert("ㅇ", "ㅇ");
    deleted.key(229);
    expect(deleted.edit("deleteContentBackward", null, "")).toBe("end");
    deleted.key(229);
    expect(deleted.c.composing).toBe(false);
    expect(deleted.key(13)).toBe(true);
    expect(deleted.sent()).toEqual([]);

    const shortened = inPlace();
    shortened.insert("하", "하");
    shortened.key(229);
    shortened.replace("한", "한");
    shortened.key(229);
    shortened.replace("하", "하");
    shortened.key(229);
    shortened.key(32);
    expect(shortened.sent()).toEqual(["하"]);
  });

  it("does not send the character of a key left to the browser", () => {
    const t = inPlace();
    t.insert("한", "한");
    t.key(229);

    expect(t.key(81)).toBe(true);
    t.c.keyLeftToBrowser("q");
    expect(t.insert("q", "한q")).toBe("none");
    expect(t.sent()).toEqual(["한"]);

    expect(t.insert("q", "한qq")).toBe("none");
    expect(t.sent()).toEqual(["한", "q"]);
  });

  it("sends text inserted after a key left to the browser that inserted nothing", () => {
    const t = inPlace();
    t.key(70);
    t.c.keyLeftToBrowser("f");
    t.insert("😀", "😀");
    t.key(229);
    t.insert("f", "😀f");
    expect(t.sent()).toEqual(["😀", "f"]);

    t.key(70);
    t.c.keyLeftToBrowser("f");
    t.c.keydown(229);
    t.insert("f", "😀ff");
    t.flush();
    expect(t.sent()).toEqual(["😀", "f", "f"]);
  });

  it("composes a character equal to that of an earlier key left to the browser that inserted nothing", () => {
    const t = inPlace();
    t.key(71);
    t.c.keyLeftToBrowser("ㅎ");
    t.flush();
    expect(t.insert("ㅎ", "ㅎ")).toBe("start");
    t.key(229);
    t.c.finishInPlace();
    expect(t.sent()).toEqual(["ㅎ"]);
  });

  it("sends nothing when a delete reaches past the start of the open syllable", () => {
    const t = inPlace();
    t.ta.value = "ab한c";
    t.ta.selectionStart = t.ta.selectionEnd = 3;
    expect(t.c.input({ inputType: "insertText", data: "한", isComposing: false })).toBe("start");
    t.ta.value = "ac";
    t.ta.selectionStart = t.ta.selectionEnd = 1;
    expect(t.c.input({ inputType: "deleteContentBackward", data: null, isComposing: false })).toBe("end");
    expect(t.c.composing).toBe(false);
    expect(t.sent()).toEqual([]);
  });

  it("sends text once when its keydown 229 comes first, as in Chromium", () => {
    const t = inPlace();
    t.c.keydown(229);
    t.insert("1", "1");
    t.flush();
    expect(t.sent()).toEqual(["1"]);
  });

  it("loses nothing and repeats nothing when edits arrive before a keydown 229's deferred read", () => {
    const t = inPlace();
    t.c.keydown(229);
    t.insert(".", ".");
    t.insert("ㅎ", ".ㅎ");
    t.replace("하", ".하");
    t.c.keydown(13);
    t.flush();
    expect(t.sent()).toEqual([".", "하"]);
  });

  it("does not send the character of a key left to the browser from a keydown 229's deferred read", () => {
    const t = inPlace();
    t.c.keydown(229);
    t.c.keydown(81);
    t.c.keyLeftToBrowser("q");
    t.insert("q", "q");
    t.flush();
    expect(t.sent()).toEqual([]);
  });

  it("still reports a delete after a keydown 229 as one DEL", () => {
    const t = inPlace();
    t.ta.value = "ab";
    t.c.keydown(229);
    expect(t.edit("deleteContentBackward", null, "a")).toBe("none");
    t.flush();
    expect(t.sent()).toEqual(["\x7f"]);
  });

  it("leaves the input events of a composition to the composition events", () => {
    const t = inPlace();
    t.c.keydown(229);
    t.c.compositionStart();
    t.ta.value = "한";
    t.ta.selectionStart = t.ta.selectionEnd = 1;
    expect(t.c.input({ inputType: "insertCompositionText", data: "한", isComposing: true })).toBe("none");
    expect(t.c.input({ inputType: "insertText", data: "한", isComposing: true })).toBe("none");
    expect(t.insert("한", "한")).toBe("none");
    expect(t.c.composingInPlace).toBe(false);
    t.flush();
    expect(t.sent()).toEqual([]);

    t.c.compositionEnd();
    expect(t.insert("。", "한。")).toBe("none");
    t.flush();
    expect(t.sent()).toEqual(["한。"]);
  });

  it("sends the open syllable before a composition that starts with events", () => {
    const t = inPlace();
    t.insert("한", "한");
    t.key(229);
    t.c.compositionStart();
    expect(t.sent()).toEqual(["한"]);
    expect(t.c.composingInPlace).toBe(false);
    t.ta.value = "한日";
    t.ta.selectionStart = t.ta.selectionEnd = 2;
    t.c.compositionEnd();
    t.flush();
    expect(t.sent()).toEqual(["한", "日"]);
  });

  it("is not clearable until a keydown 229's deferred read has run and no composition is open", () => {
    const t = inPlace();
    t.insert(".", ".");
    expect(t.c.clearable).toBe(true);
    t.c.keydown(229);
    expect(t.c.clearable).toBe(false);
    t.flush();
    expect(t.c.clearable).toBe(true);
    t.insert("ㅎ", ".ㅎ");
    expect(t.c.clearable).toBe(false);
    t.c.finishInPlace();
    expect(t.c.clearable).toBe(true);
  });

  it("keeps the syllable open across Shift, and finishes it once when told to", () => {
    const t = inPlace();
    t.insert("하", "하");
    t.key(229);
    expect(t.key(16)).toBe(false);
    expect(t.replace("했", "했")).toBe("update");
    expect(t.c.inPlaceText).toBe("했");
    t.key(229);
    expect(t.sent()).toEqual([]);

    t.c.finishInPlace();
    t.c.finishInPlace();
    expect(t.sent()).toEqual(["했"]);
    expect(t.c.inPlaceText).toBe("");
  });

  it("does not take up a composition's edit that arrives after a key finished it", () => {
    const t = inPlace();
    t.c.compositionStart();
    t.ta.value = "한";
    t.ta.selectionStart = t.ta.selectionEnd = 1;
    t.c.compositionUpdate("한");
    t.flush();
    t.key(13);
    expect(t.c.input({ inputType: "insertText", data: "한", isComposing: true })).toBe("none");
    expect(t.c.composing).toBe(false);
    expect(t.sent()).toEqual(["한"]);
  });

  it("leaves an edit that is not the input method's out of the open syllable", () => {
    const t = inPlace();
    t.insert("한", "한");
    t.key(229);
    expect(t.edit("insertFromDrop", "x", "한x")).toBe("none");
    t.key(13);
    expect(t.sent()).toEqual(["한"]);
  });
});
