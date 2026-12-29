import { expect, test, type Page } from "@playwright/test";

const codePoints = (text: string): string =>
  Array.from(text, (c) => c.codePointAt(0)!.toString(16)).join(" ");

const recordSent = (page: Page): string[] => {
  const sent: string[] = [];
  page.on("console", (m) => {
    const [, kind, value] = m.text().match(/\[(?:input|sel)\] (text|key|paste|focus|mouse|begin|clear)\b ?(.*?)(?: mods=\d+)?$/) ?? [];
    if (kind === undefined || value === undefined || value === "true") return;
    if (kind === "begin" || kind === "clear") return void sent.push(`selection ${kind}`);
    if (kind === "mouse") return void sent.push(`mouse ${value.split(" ")[0]}`);
    if (kind !== "key") return void sent.push(`${kind} ${value}`);
    const key = JSON.parse(value) as { type: string; char?: string };
    sent.push(`key ${JSON.stringify(key.char ?? key.type)}`);
  });
  return sent;
};

async function sentForTextInsertedByTheBrowser(page: Page, text: string): Promise<string[]> {
  const sent = recordSent(page);
  const inserted = await page.evaluate((text) => {
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-justerm-input]")!;
    textarea.focus();
    textarea.dispatchEvent(new CompositionEvent("compositionstart"));
    const accepted = Array.from(text, (c) => document.execCommand("insertText", false, c));
    textarea.dispatchEvent(new CompositionEvent("compositionend"));
    return accepted.every(Boolean);
  }, text);
  expect(inserted).toBe(true);
  const texts = () => sent.filter((entry) => entry.startsWith("text "));
  await expect.poll(() => texts().length).toBeGreaterThan(0);
  return texts().map((entry) => codePoints(JSON.parse(entry.slice("text ".length)) as string));
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: /Finish command/ })).toBeVisible({
    timeout: 20_000,
  });
});

for (const { text, sent } of [
  { text: "한 ", sent: "d55c 20" },
  { text: "cd ", sent: "63 64 20" },
]) {
  test(`a space committed after ${text.trim()} is sent as U+0020 (#1127)`, async ({ page }) => {
    expect(await sentForTextInsertedByTheBrowser(page, text)).toEqual([sent]);
  });
}

test("a no-break space inserted between two letters is sent as U+00A0 (#1127)", async ({ page }) => {
  expect(await sentForTextInsertedByTheBrowser(page, "a\u00a0b")).toEqual(["61 a0 62"]);
});

test.describe("text an input method edits in place, with no composition events (#1128)", () => {
  /**
   * One key an input method takes: `text` is inserted, or replaces the `replaced` characters before the
   * caret, and the keydown 229 comes after the edit. `document.execCommand` makes the browser's own
   * `insertText` event; no script can make it fire `insertReplacementText`, so that one is dispatched.
   */
  const imeKey = (page: Page, text: string, replaced = 0) =>
    page.evaluate(
      ({ text, replaced }) => {
        const ta = document.querySelector<HTMLTextAreaElement>("[data-justerm-input]")!;
        if (replaced === 0) {
          document.execCommand("insertText", false, text);
        } else {
          const caret = ta.selectionEnd;
          ta.setRangeText(text, Math.max(caret - replaced, 0), caret, "end");
          const [inputType, data] = text ? ["insertReplacementText", text] : ["deleteContentBackward", null];
          ta.dispatchEvent(new InputEvent("input", { inputType, data, bubbles: true }));
        }
        ta.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Process", keyCode: 229, bubbles: true, cancelable: true }),
        );
      },
      { text, replaced },
    );

  test.beforeEach(async ({ page }) => {
    await page.evaluate(() => {
      window.__output!(false);
      document.querySelector<HTMLTextAreaElement>("[data-justerm-input]")!.focus();
    });
  });

  test("한, a space and / each reach the application once", async ({ page }) => {
    const sent = recordSent(page);
    await imeKey(page, "ㅎ");
    await imeKey(page, "하", 1);
    await imeKey(page, "한", 1);
    await page.keyboard.press("Space");
    await page.keyboard.press("/");
    await expect.poll(() => sent).toEqual(['text "한"', 'key " "', 'key "/"']);
  });

  test("each syllable of a run is sent when the next one starts, and one the input method deletes is not", async ({
    page,
  }) => {
    const sent = recordSent(page);
    await imeKey(page, "ㅇ");
    await imeKey(page, "안", 1);
    await imeKey(page, "ㄴ");
    await imeKey(page, "녕", 1);
    await imeKey(page, ".");
    await imeKey(page, "ㅎ");
    await imeKey(page, "", 1);
    await page.keyboard.press("Enter");
    await expect.poll(() => sent).toEqual(['text "안"', 'text "녕"', 'text "."', 'key "enter"']);
  });

  test("the open syllable goes out before a blur's focus report and before a paste", async ({ page }) => {
    const sent = recordSent(page);
    await imeKey(page, "세");
    await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>("[data-justerm-input]")!;
      const clipboardData = new DataTransfer();
      clipboardData.setData("text", "ls");
      ta.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    await imeKey(page, "요");
    await page.evaluate(() => document.querySelector<HTMLTextAreaElement>("[data-justerm-input]")!.blur());
    await expect.poll(() => sent).toEqual(['text "세"', 'paste "ls"', 'text "요"', "focus false"]);
  });

  test("a mouse press sends the open syllable before the press an application tracks", async ({ page }) => {
    await page.getByRole("button", { name: "App mouse: OFF" }).click();
    await page.evaluate(() => document.querySelector<HTMLTextAreaElement>("[data-justerm-input]")!.focus());
    const sent = recordSent(page);
    await imeKey(page, "세");
    await page.locator("#term").click({ position: { x: 50, y: 50 } });
    await page.keyboard.press("Enter");
    await expect.poll(() => sent.at(-1)).toBe('key "enter"');
    expect(sent).toEqual(['text "세"', "mouse press", "mouse release", 'key "enter"']);
  });

  test("a selection made while a syllable is open survives the Cmd that follows", async ({ page }) => {
    const sent = recordSent(page);
    await imeKey(page, "녕");
    const box = (await page.locator("#term").boundingBox())!;
    await page.mouse.move(box.x + 30, box.y + 30);
    await page.mouse.down();
    await page.mouse.move(box.x + 200, box.y + 30, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.press("Meta");
    await page.keyboard.press("Enter");
    await expect.poll(() => sent.at(-1)).toBe('key "enter"');
    expect(sent).toEqual(['text "녕"', "selection begin", 'key "Meta"', "selection clear", 'key "enter"']);
  });

  test("a key the consumer claims is not sent, though its character lands in the textarea", async ({ page }) => {
    const sent = recordSent(page);
    const landed = await page.evaluateHandle(() => {
      const seen: (string | null)[] = [];
      window.__keyClaim = (e) => e.key !== "q";
      document
        .querySelector("[data-justerm-input]")!
        .addEventListener("input", (e) => seen.push((e as InputEvent).data));
      return seen;
    });
    for (const key of ["a", "q", "b"]) await page.keyboard.press(key);
    await expect.poll(() => sent).toEqual(['key "a"', 'key "b"']);
    expect(await landed.jsonValue()).toEqual(["q"]);
  });

  test("a claimed key that inserts nothing does not take the syllable typed next", async ({ page }) => {
    const sent = recordSent(page);
    await page.evaluate(() => {
      window.__keyClaim = (e) => !e.ctrlKey;
      document
        .querySelector("[data-justerm-input]")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "ㅎ", keyCode: 71, ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await imeKey(page, "ㅎ");
    await imeKey(page, "한", 1);
    await page.keyboard.press("Enter");
    await expect.poll(() => sent).toEqual(['text "한"', 'key "enter"']);
  });

  test("text inserted with no key and no composition is sent at once", async ({ page }) => {
    const sent = recordSent(page);
    await page.evaluate(() => document.execCommand("insertText", false, "😀"));
    await expect.poll(() => sent).toEqual(['text "😀"']);
    await expect.poll(() => page.locator("[data-justerm-input]").inputValue()).toBe("");
  });

  type Step =
    | { event: "compositionstart" | "compositionupdate" | "compositionend"; data?: string }
    | { edit: "insertText" | "insertReplacementText" | "deleteContentBackward"; data: string; from: number }
    | "enter"
    | "look";

  /** Plays the steps in one task, then lets the widget's deferred reads run. One result per `"look"`. */
  const play = async (page: Page, steps: Step[]) => {
    const looks = await page.evaluate((steps) => {
      const ta = document.querySelector<HTMLTextAreaElement>("[data-justerm-input]")!;
      const canvas = document.querySelector<HTMLCanvasElement>("#term")!;
      const looks: { pixels: string; left: string; top: string }[] = [];
      for (const step of steps) {
        if (step === "look") {
          window.__seedRows!(0);
          looks.push({ pixels: canvas.toDataURL(), left: ta.style.left, top: ta.style.top });
        } else if (step === "enter") {
          ta.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true }),
          );
        } else if ("event" in step) {
          ta.dispatchEvent(new CompositionEvent(step.event, { data: step.data ?? "" }));
        } else {
          ta.setRangeText(step.data, step.from, ta.selectionEnd, "end");
          ta.dispatchEvent(new InputEvent("input", { inputType: step.edit, data: step.data, bubbles: true }));
        }
      }
      return looks;
    }, steps);
    await page.waitForTimeout(20);
    return looks;
  };

  test("the open syllable is drawn as a composition's is, and leaves nothing behind", async ({ page }) => {
    const [idle, composed, composedNext] = await play(page, [
      "look",
      { event: "compositionstart" },
      { event: "compositionupdate", data: "안" },
      "look",
      { event: "compositionend", data: "안" },
      { event: "compositionstart" },
      { event: "compositionupdate", data: "녕" },
      "look",
      { event: "compositionend", data: "녕" },
    ]);
    expect(composed!.pixels).not.toBe(idle!.pixels);
    expect(composedNext!.pixels).not.toBe(composed!.pixels);

    const [edited, editedNext, ended] = await play(page, [
      { edit: "insertText", data: "ㅇ", from: 0 },
      { edit: "insertReplacementText", data: "안", from: 0 },
      "look",
      { edit: "insertText", data: "ㄴ", from: 1 },
      { edit: "insertReplacementText", data: "녕", from: 1 },
      "look",
      "enter",
      "look",
    ]);
    expect(edited).toEqual(composed);
    expect(editedNext).toEqual(composedNext);
    expect(ended).toEqual(idle);

    const [deleted] = await play(page, [
      { edit: "insertText", data: "ㅎ", from: 0 },
      { edit: "deleteContentBackward", data: "", from: 0 },
      "look",
    ]);
    expect(deleted).toEqual(idle);

    const [composedAfterEdited] = await play(page, [
      { edit: "insertText", data: "안", from: 0 },
      { event: "compositionstart" },
      { event: "compositionupdate", data: "녕" },
      "look",
      { event: "compositionend", data: "녕" },
    ]);
    expect(composedAfterEdited).toEqual(composedNext);
  });
});
