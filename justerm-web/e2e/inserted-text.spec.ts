import { expect, test, type Page } from "@playwright/test";

const codePoints = (text: string): string =>
  Array.from(text, (c) => c.codePointAt(0)!.toString(16)).join(" ");

async function sentForTextInsertedByTheBrowser(page: Page, text: string): Promise<string[]> {
  const sent: string[] = [];
  page.on("console", (m) => {
    const captured = m.text().match(/\[input\] text (".*")/)?.[1];
    if (captured !== undefined) sent.push(codePoints(JSON.parse(captured) as string));
  });
  const inserted = await page.evaluate((text) => {
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-justerm-input]")!;
    textarea.focus();
    textarea.dispatchEvent(new CompositionEvent("compositionstart"));
    const accepted = Array.from(text, (c) => document.execCommand("insertText", false, c));
    textarea.dispatchEvent(new CompositionEvent("compositionend"));
    return accepted.every(Boolean);
  }, text);
  expect(inserted).toBe(true);
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  return sent;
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
