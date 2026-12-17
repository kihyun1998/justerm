import { expect, test } from "@playwright/test";

/**
 * #1119 — the first load of each wasm module, requested several times at once. Only the `webkit`
 * project can turn this red (`docs/map/territory/browser-proof-harness.md`).
 */
test("surfaces opened and terminals attached at once all build", async ({ page }) => {
  await page.goto("/concurrent-attach.html");
  await expect(page.getByTestId("outcomes")).toHaveText(
    "open a: ok open b: ok attach 1: ok attach 2: ok attach 3: ok own use: ok",
    { timeout: 20_000 },
  );
});
