// Both imports stay dynamic: two top-level wasm-bindgen "bundler" imports race their init and the
// second fails (`__wbindgen_externrefs` undefined).

/** One `import()` per module: https://bugs.webkit.org/show_bug.cgi?id=242740 */
export function loadOnce<T>(load: () => Promise<T>): () => Promise<T> {
  let held: Promise<T> | undefined;
  return () =>
    (held ??= load().catch((e: unknown) => {
      held = undefined;
      throw e;
    }));
}

/**
 * Load `justerm-wasm-decode` through the one request this package makes for it.
 *
 * Call this instead of importing `justerm-wasm-decode` yourself when you use the decoder directly.
 * WebKit before Safari 27 resolves an import of a module that is still evaluating before that module
 * is ready ([WebKit 242740](https://bugs.webkit.org/show_bug.cgi?id=242740)). So an `import()` of your
 * own, or a static import in a file you load lazily, that runs beside `JustermRenderer.create` or
 * `JustermRenderer.attach` leaves one of the two calling a decoder that is not initialised yet.
 *
 * A load that fails rejects every caller waiting on it and is not held: the next call makes a new
 * `import()`. Reload the page to recover where the browser keeps the failed module. There the new call
 * rejects too or, in WebKit after a failed `.wasm` download, resolves to a decoder whose functions
 * throw.
 */
export const loadDecoder: () => Promise<typeof import("justerm-wasm-decode")> = loadOnce(
  () => import("justerm-wasm-decode"),
);

export const loadRenderer: () => Promise<typeof import("justerm-renderer")> = loadOnce(
  () => import("justerm-renderer"),
);
