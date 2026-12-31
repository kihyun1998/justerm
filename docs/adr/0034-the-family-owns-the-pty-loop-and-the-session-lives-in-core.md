# ADR-0034: The family owns the PTY loop in its own crate, and the Session it drives lives in core

Status: **accepted** (2026-10-12), #1042. Every decision below is a **judgement** made by the maintainer
during #1042's grilling. Each was picked from enumerated options whose consequences were shown. The
facts each one was decided on are listed under it. A fact those facts could not have shown reopens the
decision. A better argument alone does not.

## Context

Every frame-mode **Consumer** writes the same wiring between the **Engine** and its byte source, and
the traps sit in that wiring. Until now only PenTerm knew them (penterm `src-tauri/src`, read
2026-10-12):

- **Replies have to be written back.** `drain_replies` hands back DA/DSR answers. If the consumer never
  writes them to the byte source, a querying app such as vim waits forever. PenTerm writes them twice,
  once per transport: `pty/manager.rs:1267` for PTY and `ssh/manager/read_loop.rs:345` for SSH.
- **The PTY gets the adopted size, not the requested one.** The engine raises a too-small width
  without saying so (`docs/architecture.md:42-48`).
- **A late subscriber starts from a full frame.** `mark_fully_damaged` exists for exactly this case
  (`justerm-core` `lib.rs:378-382`).
- **PenTerm keeps its own `dirty` flag.** Selection and search-highlight changes leave no **Damage**
  (`term/selection.rs:51-106`, `term/search.rs:269-301`), because ADR-0014 made the overlay per-frame
  state rather than cell content. So nothing in the engine answers *is there a frame worth sending*.
- **SSH drives the same engine with no PTY at all.** Whatever is shared must therefore not carry a
  process dependency.
- **PenTerm transcodes before it feeds.** Legacy encodings (EUC-KR, CP949, Shift_JIS) are turned into
  UTF-8 first (`pty/manager.rs:1349`, `encoding.rs`), and core reads the stream as UTF-8 only.

`docs/architecture.md:113` gave pacing to the consumer ("the engine provides the diff, the consumer
paces it") under an ack-gated model with no timer. PenTerm instead runs a 16 ms timer.

A second consumer (a local bridge serving a visitor's shell to `justerm-web`) would have had to write
all of the above a second time.

## Decision

**D1 — The family owns the PTY loop, in its own crate `justerm-pty`. `justerm-core` stays I/O-free.**
This is the renderer precedent (ADR-0018) applied to I/O: the *family* widens and the core crate does
not. Prior art agrees, from memory and not re-read at a pinned revision:
- alacritty keeps a `tty` module beside its terminal model;
- wezterm ships `portable-pty` as a sibling crate;
- xterm.js's organisation maintains `node-pty` separately.

**D2 — The Session is a module in `justerm-core`: a pure state machine with no clock and no I/O.** It
covers `feed`, **Pump** (send the pending frame to the sink; return replies and events), subscribe
(full frame) and resize (returns the adopted size).

*Decided on:*
- **SSH needs it without a PTY.** Core is the home that adds no dependency for that path.
- **Consumers keep a single dependency.** ADR-0030 D3 has PenTerm consume `justerm-core` alone, and that
  stays true.
- **It fits the existing layout.** A module needs no new top-level area.

The Session returns events unfiltered, because choosing among them is consumer policy.

**D3 — An overlay change raises a frame-pending signal that is separate from Damage.** ADR-0014
stands: overlay is still not damage. What changes is that the engine, which is the only party that
knows which state changed, now says so, and the consumer stops guessing with its own flag. The exact
shape (flag or generation) is a mechanism, left to the implementing slice.

**D4 — The Session has no clock; `justerm-pty` paces with a timer.** The period defaults to 16 ms, the
value PenTerm settled on through dogfooding, and is configurable. Pacing *policy* stays the consumer's.
`justerm-pty` only supplies a default, and `docs/architecture.md:113` is amended to say so. Ack-gated
pacing was offered and not chosen: the one real consumer already runs on a timer.

**D5 — `justerm-pty` depends on no async runtime.** It reads blocking on a dedicated thread.
- *Decided on:* the PTY reader is blocking `std::io::Read`; Windows ConPTY pipes have no useful async
  path; and PenTerm already moves its reader onto `spawn_blocking`.
- A tokio adapter waits for real demand.

The rest of D5:
- **Encoding is a hook.** The consumer injects a stateful decoder and encoder; the default passes UTF-8
  through. Which encoding to use stays the consumer's choice.
- **The consumer supplies the command to spawn.** Shell choice, shell integration and launchers stay
  the consumer's.
- **The loop itself is `justerm-pty`'s:** reply write-back, resize sync and exit detection.

**D6 — `justerm-pty` is a workspace member on the `v*` lockstep track, and its real-process tests run on
Linux, macOS and Windows in CI.**
- *Lockstep, decided on:* the crate sits directly on the Session API.
- *Three OSes, decided on:* PTY behaviour differs per OS (ConPTY exit, EOF vs EIO), and the only shipping
  consumer is Windows.

## Out of scope

Each item below is a judgement as well:
- exposing the Session to wasm (the reserved `justerm-wasm-engine`);
- the web example app (a separate issue);
- PenTerm's migration, which is PenTerm's work. #1042 is done when the crates are published and
  PenTerm's PTY and SSH loops run on them locally with PenTerm's suite green.

## Consequences

- **ADR-0030 D1** gains `justerm-pty/`. Its `:139` requires a new top-level area to reopen the record.
- **CLAUDE.md's "No I/O — reads no PTY"** becomes a statement about `justerm-core`. This follows the
  same split its "No rendering" line already draws for `justerm-renderer`.
- **GLOSSARY's family entry** gains `justerm-pty` when the crate ships. **Session** and **Pump** are
  defined there already.
- **`docs/architecture.md:113`** is amended per D4.

## Amended 2026-10-12, while building #1045

Each item below records whose call it was.

- **Reply write-back is not paced with frames** (a derivation). D4's timer paces frames. Replies are
  written back as soon as the output that asked for them is fed. Measured on Windows: a ConPTY sends
  `ESC[6n` at start and lets the child run only once it is answered. Unanswered, there was no output
  and no exit in 8 s. Answered, the child printed and exited in 352 ms. This fact is new since the
  grilling. It does not reopen D4, because pacing frames is still the consumer's policy. It adds the
  rule that the pace never applies to replies.
- **Write-back ships with the first slice** (the maintainer's call). It moved from #1046 into #1045,
  because without it nothing runs on Windows at all, and D6 puts Windows in CI from the first slice.
  #1046 keeps the consumer's writer and resize sync.
- **`justerm-pty` stays `publish = false` until the loop is complete** (the maintainer's call, made at
  #1045's confirm). Publishing it before reply write-back and resize sync existed would ship a PTY
  loop that hangs a querying application. D6's lockstep holds from the release that first publishes
  it: the publish step and the release table landed with #1047. crates.io takes a new crate's first
  version only with an API token, never through trusted publishing. So that one publish is manual
  (`docs/agents/release.md` § A new crate's first publish). For `v0.27.0` the workflow skipped the
  crate until it existed. The maintainer chose that at #1047, over keeping `publish = false` until
  release time. Once `justerm-pty` 0.27.0 was published by hand, the skip was removed, because it
  would otherwise let a failed lookup silently break the lockstep.

## Amended 2026-10-12, #1057: an output observer, a tick, and Raw mode

Each decision below is **a judgement made by the maintainer** during #1057's grilling. Every one was
chosen from options presented with their consequences. They were decided on these facts, read from
PenTerm (`src-tauri/src/pty/manager.rs` and the 2026-09-30 SPEC of
`the-terminal-runs-on-our-own-engine`):

- PenTerm's local read loop hands every decoded chunk to more than the engine: connect steps (a
  login procedure that waits for text and expires a 10 s deadline on the 16 ms tick), an OSC 7
  scanner, and a debug-only kitty-keyboard scan.
- Its xterm.js path has no `Engine`. It sends bytes to the webview and stops issuing reads above
  2 MB unacknowledged, resuming at 512 KB on the frontend's "drawn" ack. xterm.js answers the child's
  queries, and its replies come back through the PTY writer.
- PenTerm keeps xterm as its default "until [Native] has earned the flip", with no date set. So an
  xterm path will exist for an open-ended time.

**R1 — An output observer, `Options::on_output`.** It is called on the reader thread with the
decoded bytes, the same bytes the engine or the raw sink receives, in order. It is called after the
has-the-session-ended check, so never after `on_exit`. A pass-through `Decode` could already see the
bytes, but it runs before that check, so it could observe one chunk after `on_exit`. A slow observer
slows reading, and the doc says so.

**R2 — A periodic tick, `Options::on_tick`.** It is called on the pump thread every `pump_every`,
in both modes. What to do on it, such as expiring a deadline, stays the consumer's policy. This is
D4's timer offered to the consumer; the pacing policy is unchanged.

The tick runs **under the session lock, immediately before the pump**, and receives
`Option<&Session>` (`None` in Raw mode). That gives a consumer two things:
- It can ask `Engine::frame_pending()` whether anything changed since the last pump.
- It can act on the answer before the pump resets it, atomically.

This is how PenTerm gates its prompt-input scan. Running the tick before the pump but outside the
lock would leave a window: output fed between the check and the pump is sent and reset, and its
change would never be seen. Running it after the pump would make the consumer re-lock the session.

The constraint is the same as `on_output`'s: the tick must not lock the session itself. This
refinement was settled at the maintainer's call on #1057, after PenTerm's migration planning raised
it.

**R6 — `Session::send_pending()`: send the pending frame now, and drain nothing.** It is today's
private flush, made public.

Under a `Pty`, only `justerm-pty` writes replies back. A consumer that called `pump()` itself would
drain replies no one then writes, and a querying application would wait forever. PenTerm's Output
Rules need the opposite case: a paint sent at once, not on the next tick.

So `Pty::session()` documents which `Session` calls are safe while the pty runs. `pump` and the
`drain_*` calls are not.

#1043 had left this call out, on the derivation that the next pump sends a paint within
`pump_every`. A real consumer need, plus the pump trap, is the better derivation that reopened it,
and the maintainer chose it on #1057.

**R3 — Raw mode: `Pty::spawn_raw`.** A pty with no `Engine` hands the decoded output to a byte sink
the consumer supplies. Raw mode widens D1's crate from "drives a `Session`" to "runs a PTY loop,
with or without the engine". It was chosen over declaring raw mode out of scope. In that alternative
PenTerm would keep a second local PTY loop for xterm, for an open-ended time, and that loop holds
exactly the logic #1045's completeness pass found six defects in: a reaped-pid kill, no SIGKILL
escalation, a zombie on drop, ConPTY EOF, and others. In Raw mode:
- There is no pump and no engine replies; the consumer's own terminal answers through `Pty::write`.
- `decoder`, `encoder`, `on_output` and `on_tick` all apply.
- `session()` returns `None`.

**R4 — Two constructors, not a generic `Pty<S>` or an enum argument.** `Pty::spawn` keeps its
signature, `Pty::spawn_raw` is added, and both share one loop. The consumer's code barely moves. The
alternatives were a generic, which is type-safe but has a heavier surface, and an enum argument,
which breaks `spawn`.

**R5 — Backpressure is pause and resume only.**
- The raw sink answers each chunk with continue or pause. On pause the reader issues no further
  read until `Pty::resume()`.
- Thresholds and credit accounting stay the consumer's (ADR-0017, D4). PenTerm itself runs two
  policies: 2 MB/512 KB local, 4 MB/1 MB SSH. Credit can be built on pause/resume in a few lines,
  but the reverse is not possible.
- At exit, a paused reader is released to drain within `DRAIN_AFTER_EXIT`, and no sink call
  follows `on_exit`. Exit polling continues while paused.
- **macOS refinement (#1057, maintainer's call after CI measurement).** XNU discards output nobody
  has read when the last slave fd closes. A paused child that exited would lose its tail.
  - A macOS Raw pty therefore keeps the slave open until the exit drain.
  - The kernel then holds the child's exit (a killed one too) until its output is read. On macOS a
    pause holds the child's exit as well, and the exit is reported after `resume`, with nothing
    lost.
  - `terminate` (and so `Drop`) releases a pause, so ending the child always completes.
  - The alternative shown, dropping the slave and recording the tail loss as a known hole (as
    node-pty and portable-pty do), was declined.

**Vocabulary.** **Raw mode**, the counterpart of *Frame mode*, is defined in GLOSSARY.

## Amended 2026-10-13, #1060: a Raw pty answers its ConPTY's start-up query

**P1 — On Windows, a Raw mode pty answers the ConPTY's start-up `ESC[6n` itself and withholds it
from the sink.** This narrows R3's "the consumer's own terminal answers" to the *child's* queries.
**A judgement made by the maintainer** at #1060's triage, over two alternatives shown with their
consequences: an `Options` switch to turn it off (no known consumer wants it), and leaving it to the
consumer with a stronger doc. It was decided on these facts:
- `portable-pty` 0.9 creates every ConPTY with `PSEUDOCONSOLE_INHERIT_CURSOR` (0.8.1 did not), so
  conhost asks for the cursor position before it runs the child, and runs nothing unanswered
  (measured in Raw mode: no start in 8 s). The asker is the pseudo-terminal, not the child.
- PenTerm's xterm.js answers through the same input path as typing, which a login procedure keeps
  closed from spawn: the answer was dropped and the shell never started.
- Measured on Windows 11 26200: conhost answers a *child's* CPR itself and never forwards it, as
  #1046 measured for DA1. So on Windows the consumer was only ever answering this one query, and
  #1060's own criterion that "a child's `ESC[6n` still reaches the sink" holds on Unix only.

**P2 — What it answers is the consumer's: `Options::start_cursor`, the terminal's cursor at spawn,
defaulting to the top left.** Its type, a 0-based `CursorPosition { row, col }`, is a derivation made
at implementation (the triage brief had said 1-based): 0-based like core's `Cursor`, and named
because the crate's sizes run `(cols, rows)`. **A judgement made by the maintainer**, over a fixed `1;1`. Decided on:
- conhost adopts the answer as fact (answered `10;5`, the child's later CPR read `10;10`), so a wrong
  answer puts conhost's cursor out of step with the consumer's terminal;
- PenTerm's default local reconnect reuses the same xterm with its content and cursor.
This is mechanism in the pty and the fact with the party that holds it. Frame mode never reads the
field: the engine answers from its own cursor.

**P3 — How the query is recognised** (a derivation): at the start of the raw output, before the
decoder, behind nothing but DEC private mode settings (`ESC[?…h`/`l`), which are handed on; a read
ending inside the query or a setting holds it for the next read; any other byte ends watching. The
settings are allowed because conhost's order differs by version (microsoft/terminal
`src/host/VtIo.cpp`: v1.12 and v1.17 send `ESC[?9001h ESC[?1004h` before `ESC[6n`; v1.21 and
Windows 11 26200 send the query first). The #1060 lens found this; a first-bytes-only match would
have hung on Windows 10's inbox conhost. Linux and macOS send no such query and are unchanged, which a Unix
test proves with a child whose first output is its own `ESC[6n`.

## Amended 2026-11-03, #1094: the screen and the child resize apart

**S1 — A consumer can resize the screen without telling the child, and tell it later:
`Pty::resize_screen(cols, rows)` and `Pty::resize_child()`.** `Pty::resize` keeps doing both under one
lock. **A judgement made by the maintainer**: the split is #1094's own solution, and the two names
were picked at its confirm stop over `tell_child_size` and `sync_child_size`. It was decided on #1094's
measurement: under a real pty, bash 5.0.17, 5.1.8 and 5.1.16 each left 6 pieces of a wrapped prompt
when told 12 intermediate widths, and bash 5.1.8 left one prompt when the screen walked the same widths
but the child heard only the last (4 runs). So the lever is how many sizes the child hears, not how
often the screen reflows, and when to tell it (a debounce, the end of a drag) is the consumer's policy,
as D4 leaves pacing. The shapes are derivations: `resize_child` takes no size, so the child can only
hear a size the engine adopted (the Context's "the PTY gets the adopted size" survives the split); both
return `Option` and do nothing in Raw mode, where there is no screen apart from the child.

**S2 — A drag that comes back to the child's size still signals the child, once.** On Unix the pty
sends `SIGWINCH` to the foreground process group itself when a `resize_screen` changed the size since
the child was last told and the size it is now told is the one the pseudo-terminal already holds.
**A judgement made by the maintainer** after #1094's lens, over two alternatives shown with their
consequences: documenting the case (a consumer would keep the cut screen, with nothing to do about it)
and deferring it to another slice. Decided on:
- while the screen is narrower the engine cuts the cursor's line and the alt screen's cells, and
  [ADR-0035](0035-the-cursors-logical-line-is-not-reflowed.md) accepted that cut because the shell
  redraws;
- Linux sends no `SIGWINCH` for a `TIOCSWINSZ` of the size it holds (measured under WSL Ubuntu-24.04:
  same size 0 signals, changed size 1), so without S2 the child never redraws;
- conhost repaints on a same-size `ResizePseudoConsole` (#1094 lens, Windows 11), so Windows needs no
  signal. macOS was not measured; the signal is sent there too.

**S3 — Only a size change marks the screen as moved** (a derivation, from #1094's second review). A
`resize_screen` that adopts the size the screen already has, such as a width clamped to the minimum
both times, marks nothing, so it costs no signal: each extra `SIGWINCH` is one more redraw bash 5.0
and 5.1 can leave a row behind for.

## Amended 2026-11-09, #1104: on Windows a resize can wait for the console's repaint

*Narrowed by S16 (#1132): a cursor above the last row no longer means engine-first.*

**S4 — On Windows, with the cursor on the last row and no rows removed, `Pty::resize` tells the
pseudo-terminal first, and the engine takes the size when the console's repaint begins.** Elsewhere
the resize contract, *engine first, then the PTY at the adopted size*, stands. **A judgement made by the maintainer**, shown the
measurement below and two alternatives with their consequences: recording the loss and leaving the
contract alone (a resize during output keeps losing a row), and the same order on every OS (Unix has no
repaint to wait for, so it would hang on the bound and gain nothing). Decided on: conhost emits its
unpainted scroll after the resize and before the repaint, and one recording replayed both ways lost
a row in 56 of 120 sessions engine-first and in 0 of 120 with the engine after that scroll. The child
still only hears an adopted size: the size is clamped as the engine would, without asking it.

The shapes are derivations: the point is the repaint's `ESC[H` because `ESC[8;rows;cols t` comes before
the scroll and was absent from the later resizes of the one session measured for it, a 500 ms bound
covers a repaint that never comes, and the two engine-first conditions were each measured (a resize
that removes rows, and a cursor above the last row, which includes a resize before the first paint).
`Pty::resize_screen` is unchanged, since the console is not being resized: S1's split is not covered by
this. What it does not decide: whether a drag on Windows needs the same treatment.

## Amended 2026-12-23, #1122: a Raw mode sink is told when to take a size

**S5 — `RawSink` gains `resized(cols, rows)`, with an empty default body, and it is called on every
OS.** A Raw mode consumer calls `Pty::resize` and resizes its own terminal only in `resized`. **A
judgement made by the maintainer** at #1122's triage, over calling it on Windows only. That the point
is found here and not in PenTerm, where a throwaway version was tried, is the maintainer's too: which
bytes mark it is the pseudo-terminal's fact, and every Raw mode consumer on Windows needs it. Decided
on #1122's measurements: with the terminal resized at the request, output laid out for the old size
lost lines in 28 of 28 headless runs that made it 8 rows taller, and in none at the point S6 names.

**S6 — On Windows the point is the first `ESC[?25l` or `ESC[H` in the decoded output after the
request, or `REPAINT_WAIT` after it when neither comes** (a derivation, measured in #1122). The cursor
hide comes before both the scroll conhost still owes and the repaint, so growing and shrinking follow
one rule that needs neither the cursor nor the old size, which a Raw mode pty does not have. `ESC[H`
alone lost lines when rows were removed. The bound does not run while the sink has paused reading,
since the repaint may be there unread. On macOS and Linux there is nothing to wait for: the size goes
before the next output, or on the pump thread's next pass.

**S7 — Every waiting size is handed over, in order, and a size still waiting at the exit goes before
`on_exit`** (a derivation). Handing over only the last lost 118 lines against 22 where sizes shared a
point (#1122 triage, 8 runs, 161 resizes). The waiting sizes are behind a lock of their own, so a sink
may still call `Pty::resize` from inside its own calls.

What this does not decide: Frame mode keeps S4's rule by the maintainer's word. The cursor hide was not
measured on the engine for it, nor on wrapped lines. *Narrowed by S16 (#1132): above the last row Frame
mode uses the cursor hide.*

## Amended 2026-12-24, #1123: a Frame mode consumer hears the sizes the engine takes

**S8 — `Options::on_resized`, an optional `FnMut(cols, rows)`, is called with each new size the engine
takes, in order with `on_output`.** At a repaint `on_output` gets the chunk in the two parts the engine
is fed, and the call comes between them. **A judgement made by the maintainer** at #1123's confirm stop,
over giving `on_output` an enum of output and size, which would break every consumer of `on_output`. It
is Frame mode only, also the maintainer's: calling it in Raw mode beside `RawSink::resized` was offered
and not chosen. Decided on #1123's measurement: a recording of `on_output` with the size written down
where `Pty::resize` returned replayed with 21 lines missing over 12 runs resized throughout, and lines
were missing in all 12.

**S9 — It is called on every path where the engine takes a size, under the session's lock, only when
the size changed, and never after `on_exit`** (the maintainer's, at the same stop). The paths are the
repaint, `REPAINT_WAIT` running out, a size waiting at the exit, a size taken at once (on macOS and
Linux every one), and `Pty::resize_screen`. The sizes are the ones the engine took, so one replaced
while it waited is never heard, unlike S7: a recording needs what the engine did. The call can run on
the thread that called `Pty::resize`, and always runs under the session's lock, so a lock the callback
takes must not be held around anything that takes the session's. Running it on the reader or the pump
only would let output fed at the new size reach `on_output` first.

What this does not decide: when the engine takes a size. S4 stands.

## Amended 2026-12-28, #1124: with a newer ConPTY a size is taken at once

**S10 — Where the console sends no repaint after a resize, a size is taken at once in both modes, as on
macOS and Linux; and an application chooses that console by shipping it.** In Frame mode the engine
takes the size and the console hears it after, with S8's order kept. In Raw mode `RawSink::resized`
comes without waiting for S6's point. A size already waiting when the console is recognised is taken
then. `justerm-pty` neither ships nor needs the two files (`conpty.dll`, `OpenConsole.exe`); without
them S4 and S6 stand unchanged, and so does the loss that remains with the built-in console. **A
judgement made by the maintainer** on #1124 (2026-12-28), Raw mode included at its confirm stop.
Decided on these measurements (one Windows 11 machine, conhost 10.0.26100.10248 against ConPTY
1.25.260303002, the engine first at every size, 5 runs a cell; a run counts when a line or part of one
was lost or doubled):

| | during output, lines that fit | during output, lines that wrap | one resize after output |
|---|---|---|---|
| built-in console | 22 of 40 | 40 of 40 | 17 of 35 |
| newer ConPTY | 0 of 40 | 11 of 40 | 0 of 35 |

The 11 are 7 to 27 cells missing from the line being printed, which the engine cuts with no console at
all ([ADR-0035](0035-the-cursors-logical-line-is-not-reflowed.md)); no whole line was lost or doubled.

Rejected, each measured on the same shapes or counted:
- *a better point in the built-in console's bytes*, built and not committed: 3 of 160 runs wrong during
  output, but 13 of 105 after it, and it rests on a byte order nobody documents;
- *starting the built-in `conhost.exe` with its hidden `--resizeQuirk`*: no repaint, and 32 of 40, 38 of
  40 and 9 of 35 wrong;
- *a console server of the family's own*: Microsoft's is about 53,000 lines of C++ for the parts counted,
  over an undocumented driver.

**S11 — The console is recognised by its first bytes: `ESC[c` directly after its start-up `ESC[6n`** (a
derivation). Microsoft's console sends the two in one write before the child is connected, from 1.22 on,
which is where its repainting engine was removed; no version read has both or neither
([the versions read](../agents/reference-facts.md#what-a-conpty-asks-at-start-and-which-one-repaints-1124-verified-2026-12-28)).
File names cannot tell: `conpty.dll` starts the built-in `conhost.exe` when `OpenConsole.exe` is missing,
older files still repaint, and Windows may take the newer console in. The built-in console never opens
that way and answers a child's `ESC[c` itself, so a console that is not recognised costs a wait or
0.38.0's behaviour, never lines.

**S12 — The start-up query is also looked for behind `ESC[1t` and `ESC[2t`** (**a judgement made by the
maintainer** during #1124, over documenting the exception). This widens P3. The newer ConPTY sends
`ESC[1t` first, which ended the watch: the query reached the sink and `Options::start_cursor` was not
used. Measured with a start cursor of row 5, column 3, two runs each: a child on the newer ConPTY read
row 0, column 0 unless the sink's terminal answered, and row 5, column 3 on the built-in console. With
S12 both read row 5, column 3 and the query does not reach the sink.

The newer ConPTY's `ESC[c` does reach a Raw mode sink, and answering it stays the consumer's
(maintainer, #1124). Unanswered, the first output came after 3.03 s, against 0.06 s answered. So do two
more, which the built-in console P1 was measured on never sends: the child's own queries, and an
`ESC[6n` the console asks when the child reads its cursor after a resize. P1 stays what it was, the
start-up query only.

S10's numbers hold with `Engine::set_grow_from_history` off. Left on, its default, the newer console
loses lines too, at the next output after the resize: 2 lines in 5 of 5 runs of one shape, none in 5
with it off ([the PTY note](../map/territory/pty.md)).

S2 gave Windows no signal because conhost repaints on a same-size resize. The newer console does not, so
a drag that comes back to the child's size leaves what the engine cut.

What this does not decide: that drag; the loss that remains with the built-in console; and whether `Pty`
should turn `set_grow_from_history` off itself, which #1100 left to the consumer.

## Amended 2026-12-30, #1131: on Windows a consumer can end the child with what it started

**S13 — `Options::windows_job`, off by default, puts the child in a job object on Windows right after the
spawn, and `Pty::terminate_tree` ends every process in it.** `Pty::terminate` and dropping the `Pty` end
what they ended before, with the setting on or off. **A judgement made by the maintainer** at #1131's
triage, over a job for every child: a job has a cost (S15), and which shells bear it is the consumer's
policy. When to call which method is the consumer's too, since a program a person started from the shell is
to outlive it. The two names are the maintainer's, at #1131's confirm stop. Decided on #1131's triage
measurement, each run three Git Bashes ended 0 to 900 ms after they started: ending the child left a process
in 4 of 150 runs, and ending a job in 0 of 150. The difference is small, so it does not show that nothing is
ever left.

**S14 — On macOS and Linux `terminate_tree` does what `terminate` does.** **A judgement made by the
maintainer** at the same triage, over signalling the foreground process group too and over a method that
exists on Windows only. What a child leaves behind there was not measured.

**S15 — The job carries no limit** (a derivation). Allowing breakaway would let out what the job is for:
Cygwin, which Git Bash's runtime is built from, starts its children outside a job that allows it. The cost is
that a program in the job which asks for `CREATE_BREAKAWAY_FROM_JOB` fails to start its process, with
`ERROR_ACCESS_DENIED`. Kill-on-close would make dropping the `Pty` end what S13 leaves running. The
measurements are in [the PTY note](../map/territory/pty.md).

Where Windows refuses the job the child runs without one and `terminate_tree` ends the child only (a
derivation): a terminal that opens is worth more than one that fails over how it may later be ended.

What this does not decide: a process the child starts before it is in the job. Closing that gap needs
`portable-pty` to create the child suspended or in the job.

## Amended 2026-12-31, #1132: a Windows resize above the last row waits too

**S16 — With the built-in console, `Pty::resize` also waits when the cursor is above the last row, unless
the size removes rows or the child has hidden the cursor. The engine then takes the size at the first
`ESC[?25l` or `ESC[H`, but passes an `ESC[?25l` that finds the cursor on the last row and waits for
`ESC[H`, as S4 does.** This narrows S4's second engine-first condition. **That it is narrowed is a
judgement made by the maintainer** at #1132's confirm stop, who accepted its cost: a resize of a screen
that is not full may reach the engine late, by up to `REPAINT_WAIT` where no repaint comes. Decided on
#1132's measurement: every run that lost lines had asked for a size while the cursor was above the last
row (8 of 8), and none of the 285 runs without such a request lost one. S4 had taken that place to have no
output to wait for, but after a grow the console leaves blank rows under the cursor while output goes on.

The exact condition and the point are derivations. The point is S6's, because the console sends no
`ESC[H` when its cursor is already at the top left, nor when it started from an engine that held lines;
waiting for `ESC[H` there put blank rows in the history, which S4's condition was for. A hidden cursor
stays engine-first because the console then sends no `ESC[?25l` either. A hide on the last row is passed
because the scroll the console still owes comes after it; taking the size there repeated 20 cells of a
wrapped line in 4 of 4 runs. Over 300 runs each way of the shape #1132 was opened on, 8 lost lines before
and none after. An `on_output` chunk split at a passed hide arrives in three parts, not S8's two. What was
measured, and the condition on the scrollback that was not taken, are in
[the PTY note](../map/territory/pty.md).

What this does not decide: the last row, where S4's point stands; resizes that remove rows; and sizes
asked for faster than the engine takes them, which still lose lines.
