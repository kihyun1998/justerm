# Invariant — a `mouseup` on `window` comes for every button

## The fact

A `mouseup` listener on `window` is called at the release of any mouse button, not only the one whose
press added the listener. A listener that follows one press therefore has to ask which button was
released, or a right click during a left drag ends the drag.

Two readings of the event answer it, and each covers what the other cannot:

- **`button`** says which button this event released. The release of the button that pressed ends the
  gesture, whatever `buttons` says.
- **`buttons`** says which are still down. Another button's release leaves the gesture going while the
  pressed one is in it. Where the pressed one is not, its own release never arrived (a context menu or a
  window switch took it), and this release ends the gesture.

## Why it is cross-cutting

`Scrollbar` and `PointerRouter` each follow a press on `window`, and neither calls the other: the
scrollbar is a separate object the consumer mounts, and `Terminal` routes no press on it. Each asks for
the primary button where the gesture starts, and that says nothing about which release ends it.

## Territories it holds in

- [input encoding](../territory/input-encoding.md) — `justerm-web/src/pointer.ts — PointerRouter.up`,
  for a local press. A gesture reported to an application is the exception: every release belongs to
  it, and it ends when no button is held.
- [viewport](../territory/viewport.md) — `justerm-web/src/scrollbar.ts — endsThumbDrag`, asked by
  `Scrollbar`'s `mouseup` listener for a thumb drag.
- [colour policy](../territory/colour-policy.md) — the thumb's `active` colour stands for as long as that
  drag is held, so a drag ended early also changes the colour.

## What a violation looks like

The gesture stops while its button is still down, with no error:

- **The pointer router.** A right button's release over a held left one opened the link under the
  pointer and ended a selection drag.
- **The scrollbar.** The thumb leaves its `active` colour and stops following the pointer until the
  primary button is released and pressed on it again.

A test that presses one button only cannot see it. In the browser suite, a test that moves the pointer
after the primary release cannot see a release that failed to end the drag either: the buttonless move
ends it.

## Discovery history

- **#1129** (2026-12-30) — found by reading `PointerRouter.up`, measured with a right button's release
  over a held left one, and fixed there. The scrollbar's listener was then read with the same question,
  reproduced in a real browser, and fixed in a commit of its own.

## Where it will recur

- **Any new gesture followed on `window`**: a resize handle, a drag on the ruler marks. The check
  that ends it reads `button` and `buttons` both, though the one that starts it reads `button` alone.
  `rg '"mouseup"' justerm-web/src` lists the listeners.
- **A listener that forwards every button is not a site**: `captureInput`'s reports each release as it
  comes.
