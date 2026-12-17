// Each wasm module's first load, requested several times at once (#1119). Run `pnpm demo` and open
// `/concurrent-attach.html`. `docs/map/territory/browser-proof-harness.md`.
import { JustermRenderer, loadDecoder, TerminalSurface } from "../src/index";
import type { AttachedRendererOptions } from "../src/index";

const OPTIONS: AttachedRendererOptions = {
  fontFamily: "monospace",
  fontSize: 16,
  theme: {
    ansi: Array.from({ length: 16 }, (_, i) => i * 0x111111),
    defaultFg: 0xffffff,
    defaultBg: 0x1b2a4a,
  },
};

const outcomes: string[] = [];

async function allAtOnce<T>(started: Record<string, Promise<T>>): Promise<T[]> {
  const settled = await Promise.allSettled(Object.values(started));
  const names = Object.keys(started);
  const built: T[] = [];
  settled.forEach((s, i) => {
    if (s.status === "fulfilled") built.push(s.value);
    outcomes.push(`${names[i]}: ${s.status === "fulfilled" ? "ok" : String(s.reason)}`);
  });
  return built;
}

const [surface] = await allAtOnce({
  "open a": TerminalSurface.open("#a"),
  "open b": TerminalSurface.open("#b"),
});
if (surface) {
  await allAtOnce<unknown>({
    "attach 1": JustermRenderer.attach(surface, OPTIONS),
    "attach 2": JustermRenderer.attach(surface, OPTIONS),
    "attach 3": JustermRenderer.attach(surface, OPTIONS),
    "own use": loadDecoder().then((decoder) => decoder.wireVersion()),
  });
}

document.querySelector("[data-testid='outcomes']")!.textContent = outcomes.join("\n");
