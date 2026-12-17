import { expect, test, vi } from "vitest";
import { loadDecoder, loadOnce } from "../src/wasm-modules";

test("requests started together load the module once and all get it", async () => {
  const module = { name: "decoder" };
  let finish!: (m: typeof module) => void;
  const load = vi.fn(() => new Promise<typeof module>((resolve) => (finish = resolve)));
  const request = loadOnce(load);

  const together = [request(), request(), request()];
  expect(load).toHaveBeenCalledTimes(1);

  finish(module);
  for (const loaded of await Promise.all(together)) expect(loaded).toBe(module);
  expect(await request()).toBe(module);
  expect(load).toHaveBeenCalledTimes(1);
});

test("a load that failed is requested again by the next request, not remembered", async () => {
  const module = { name: "decoder" };
  const load = vi
    .fn<() => Promise<typeof module>>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(module);
  const request = loadOnce(load);

  const together = await Promise.allSettled([request(), request()]);
  expect(together.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  expect(load).toHaveBeenCalledTimes(1);

  expect(await request()).toBe(module);
  expect(await request()).toBe(module);
  expect(load).toHaveBeenCalledTimes(2);
});

test("loadDecoder hands every caller the one decoder", async () => {
  const [a, b] = [loadDecoder(), loadDecoder()];
  expect(b).toBe(a);
  expect((await a).buildPalette).toBeTypeOf("function");
});
