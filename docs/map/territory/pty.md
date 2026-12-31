# Territory — the PTY loop

## What it is

The family's one I/O crate, `justerm-pty`. It spawns a consumer-chosen command in a pseudo-terminal
and either drives a core [Session](session.md) from it (**Frame mode**, `Pty::spawn`) or hands the
child's decoded output to a consumer `RawSink` with no engine at all (**Raw mode**, `Pty::spawn_raw`;
GLOSSARY "Raw mode"). Three threads run for it:
- **reader:** reads the child's output (64 KiB per read), runs the decoder and the observer, and
  feeds the Session (handing the replies that feed produced to the writer at once) or the sink;
- **pump:** every `pump_every` runs the tick and pumps the Session, hands its events to the
  consumer, writes back replies something else queued, hands over a size that has waited long enough
  (to the engine, or in Raw mode to the sink), and polls for the child's exit;
- **writer:** the only thread that writes to the child — the engine's replies and the consumer's
  `Pty::write`s, in hand-over order, through the encoder.

`Pty::resize` resizes the Session, then the pseudo-terminal to the size the engine adopted (in Raw mode
it tells the pseudo-terminal, and the sink hears the size through `RawSink::resized`);
`Pty::resize_screen` and `Pty::resize_child` are its two halves, called apart. The
consumer keeps the policy: the command, the encoding (`Options::decoder` / `Options::encoder`), the
pace (`Options::pump_every`, default 16 ms), and what to do on each chunk, new engine size and tick
(`Options::on_output`, `Options::on_resized`, `Options::on_tick`). `justerm-core` stays I/O-free (CLAUDE.md "No I/O"); every
OS call in the family lives here.

## Governing decisions

- [**ADR-0034 — the family owns the PTY loop in its own crate, and the Session lives in core**](../../adr/0034-the-family-owns-the-pty-loop-and-the-session-lives-in-core.md)
  — D1 (its own crate), D4 (a default timer; pacing policy stays the consumer's), D5 (no async
  runtime; the consumer supplies the command; encoding is a hook), D6 (workspace member on the `v*`
  lockstep, real-process tests on three OSes), its 2026-10-12 amendment (replies are not paced;
  `publish = false` until the loop was complete), its #1057 amendment R1–R6 (the observer, the tick,
  Raw mode, two constructors, pause/resume as the only backpressure, `Session::send_pending`, and the
  macOS held-slave refinement), its #1060 amendment P1–P3 (a Raw pty answers its ConPTY's
  start-up query from a consumer-supplied cursor, recognised behind DEC private mode settings), and
  its #1094 amendment S1–S3 (the screen and the child resize apart; a drag back to the child's size
  is still signalled), its #1104 amendment S4 (a Windows resize can wait for the repaint), its
  #1122 amendment S5–S7 (a Raw mode sink is told when to take a size), and its #1123 amendment S8–S9
  (a Frame mode consumer hears the sizes the engine takes), its #1124 amendment S10–S12 (with a
  newer ConPTY a size is taken at once), its #1131 amendment S13–S15 (on Windows a consumer can end
  the child with what it started), and its #1132 amendment S16 (a Windows resize above the last row
  waits too).
- [ADR-0030 — which directory owns what](../../adr/0030-which-directory-owns-what.md) — the
  `justerm-pty/` row and its 2026-10-12 re-open note.
- `docs/architecture.md` §Cadence — the timer paces frames only; replies and exit detection are off it.

## Design model

From ADR-0034 and the source (`justerm-pty/src/lib.rs`); measurements are attributed to the issue
that took them.

**Locks and order**
- **One lock for the Session, one channel for the child.** The reader and the pump share the Session
  behind one mutex, and the consumer reaches the same one through `Pty::session`. The pty itself holds
  it across no blocking call; the consumer's `on_output`, `on_resized` and `on_tick` run under it. Every byte bound
  for the child goes through one unbounded `mpsc` channel (`Input`) to the writer thread, which gives
  two guarantees:
  - order holds between the engine's replies and the consumer's input — both the reader and the pump
    hand replies over while still holding the Session lock, so drain order is hand-over order;
  - a blocking write never stalls the reader. Without that, a child flooding queries while never
    reading its stdin used to fill the pty input queue and freeze the read loop.
- **What a consumer may do through `Pty::session`** is in its doc-comment: subscribe, read, `edit`,
  `send_pending`. It must not `pump` (the drained replies would never reach the child), nor `feed` or
  `end` (the reader's and the pump's), and it resizes through `Pty::resize` or its two halves. Why
  `pump` drains replies at all is the [Session](session.md)'s.
- **The observer and the tick run under the lock.** `on_output` runs under the Session's lock (in Raw
  mode, the raw state's), so it sees exactly the engine's input, in order; locking the Session from
  inside it deadlocks. `on_tick` runs under the same lock just before the pump, so it sees
  `frame_pending()` before the pump resets it (ADR-0034 R2). In Raw mode it gets `None`.
- **A Frame mode consumer hears the engine's sizes in order with its bytes** (#1123, S8–S9).
  `Frame::resize` is the one place the crate resizes the Session's engine; it calls `on_resized` when
  the size changed and the Session has not ended. It takes the locked Session, so the call falls
  between the `on_output` before it and the one after on every path.
  - `Frame::deferred` and `Frame::on_resized` are locked inside the Session's lock, never around it.
    `Frame::resize` drops a size still waiting, so no caller has to.
  - `Pump::run` releases `on_resized` at the exit: after the last size is handed over, before
    `on_exit`, and with the Session's lock free, since dropping it runs the consumer's `Drop`, which
    may lock the Session. The `Pty` holds the `Frame`, so without this a recorder's channel stayed
    open for as long as the consumer kept the `Pty` (probed, #1123).
    `what_on_resized_holds_is_released_before_the_exit_while_the_pty_is_held` asserts all but the
    first; `a_frame_size_waiting_at_the_exit_is_handed_over_before_it_and_none_after` asserts that.
  - It can run on the thread that called `Pty::resize`. A consumer that takes its recorder's lock in
    `on_resized`, and holds it around anything that takes the Session's, deadlocks. Probed (#1123):
    `resize`, `resize_screen`, `resize_child` and locking what `session()` returns did not return
    from inside the callback or with such a lock held; `write` returned both ways, and `resume` and
    `terminate` returned from inside.
  - Measured 2026-12-24 on build 26300: 9000 numbered lines in one write, resized from 120x40 after
    100 KB, `on_output` and `on_resized` recorded and replayed into a fresh engine. Eight shapes, 20
    runs each: 120x32, 100x32, 140x32, 120x48, 100x40, 140x40, 140x48, and four growing or widening
    sizes in turn (120x44, 110x46, 130x48, 120x52). No replay of 160 lacked or doubled a line, and each
    ended in the live engine's state. Twenty runs were too few for the four sizes: that code lost lines
    there in 8 of 300 runs (#1132, **Size**, below). With the size recorded where `Pty::resize` returns, the replay
    lacked 8 lines in 5 of 5 runs of 120x48 and of 140x48 (one more run of 120x48 lacked 1), and 12 in
    5 of 5 of the four sizes; 100x40 and 140x40 lacked none. `a_recording_of_a_resize_during_output_lacks_no_line` runs the last five
    shapes three times each.

**Replies**
- **Replies are handed over by whoever drained them, at once.** The reader drains the replies its own
  feed produced (`feed_session`). The pump hands over replies something else produced, such as a
  consumer's `report_*` or bytes fed through `Session::edit`. Pacing them with frames would hold a
  Windows child for a whole period, because a ConPTY asks `ESC[6n` before the child may run. Measured
  (#1045): answered, the child exited in 352 ms; unanswered, nothing happened in 8 s.
- **On Windows, the built-in conhost is the console's terminal.** Measured (#1046):
  - conhost answered the child's DA1 itself, with `?61;6;7;21;22;23;24;28;32;42c`, never forwarding
    it;
  - it consumed a VT reply that arrived as input (`ESC[0n`), so the child read an empty line.

  With it the engine's replies therefore matter only for conhost's own queries, such as the
  start-up `ESC[6n`. The newer ConPTY passes a child's `ESC[6n` and `ESC[c` on (one run each, #1124
  review), and asks `ESC[6n` itself when the child reads its cursor after a resize: unanswered in Raw
  mode, that read took 501 to 512 ms and gave the old row in 3 of 3 runs.
  `a_query_from_the_child_is_answered` and `a_reply_the_pump_drains_reaches_the_child` run on Unix only, where the tty passes the bytes through.

**Which console**
- **On Windows the pty learns from the first bytes whether its console repaints** (#1124, S11).
  `TakeSize::here` starts every Windows pty at `AtRepaint`, and `StartupWatch` reads the start of the
  raw output. `ESC[c` directly after `ESC[6n` is the newer ConPTY, which sends nothing again after a
  resize; the reader then calls `Target::take_sizes_at_once` before it hands that read on, which sets
  `AtOnce`. A size still waiting is taken before that read is fed: in Frame mode there and then, in Raw
  mode by `feed_raw`, for which every waiting size is now due. Anything else leaves the pty as it was.
  Which versions send what: Reference behaviour, below.
  - In Frame mode it is set under the Session's lock, which `Pty::resize` holds too, so a size is either
    waiting when it is set, and is taken, or sees `AtOnce`.
  - In Frame mode the watch only reads: every chunk is fed as it came. In Raw mode it also withholds
    the query (**Raw mode**, below).
  - `ESC[c` is matched only directly after the query, over as many reads as it takes
    (`Awaited::Attributes` counts the bytes read). A later one can be the child's.
  - The files beside the program decide nothing here. `conpty.dll` without `OpenConsole.exe` opened
    with the built-in console's bytes in 6 of 6 runs.
- **What it gains**, measured 2026-12-28 with ConPTY 1.25.260303002 beside the program, against conhost
  10.0.26100.10248 with the same probe. *During output*: 9,000 lines of 43 cells (fit) or 3,000 of 162
  (wrap) from 120x40, eight resize sequences. *After it*: one resize of seven from 80x24 after forty
  lines of 100 cells. `set_grow_from_history(false)`. Runs with a line, or part of one, lost or doubled:

  | | fit | wrap | after output | whole lines lost or doubled | last size taken, median / max |
  |---|---|---|---|---|---|
  | newer, Frame mode | 0 of 80 | 0 of 80 | 0 of 70 | none | 3 / 119 ms |
  | newer, Raw mode | 0 of 80 | 4 of 80 | 0 of 70 | none | 8 / 74 ms |
  | built in, Frame mode | 2 of 24 | 21 of 24 | 3 of 21 | in 23 runs | 13 / 104 ms |
  | built in, Raw mode | 4 of 24 | 7 of 24 | 15 of 21 | in 14 runs | 16 / 90 ms |

  The time counts from the first request of a sequence, whose own gaps are up to 60 ms. Before this
  change Raw mode on the newer one took 521 / 604 ms (3 runs a cell). The 4 are cells of the line being
  printed, which the engine cuts when it narrows
  ([ADR-0035](../../adr/0035-the-cursors-logical-line-is-not-reflowed.md)).
- **`grow_from_history` has to be off behind the newer ConPTY too** (#1124 review). It sends no
  repaint, but it still addresses rows of its own screen. Measured in Frame mode from 80x24, five runs
  each, the resize after the output and then one line of input: 80x34 after 60 lines of 40 cells lost 2
  lines in 5 of 5 with the setting on, 120x24 after 40 lines of 100 cells 2 in 5 of 5, and 80x34 after
  those 1 in 5 of 5; none with it off. After the input the console wrote `ESC[24;1H` while the engine,
  which had pulled ten lines down, had its cursor on row 34. **Right after the resize every line is still
  there**, so a count has to come after the next input. The same at 0.38.0. Not measured in Raw mode,
  where the consumer's terminal has its own rule.
- **Full-screen programs on the newer ConPTY came out right** (#1124, before the change was written, with
  the order it now has): an alternate-screen program over five resize sequences in 40 of 40 runs, its
  last frame and the main screen after it, and vim against a vim opened at the final size in 12 of 12.

**Size**
- **Resize is engine first, then the pty at the adopted size**, except the Windows case below. The engine widens a too-narrow width to
  its minimum; telling the child the requested width would make the two disagree, so the child is
  told the adopted one. The Session stays locked until the pty has its size, so two racing resizes
  cannot split. In Raw mode there is no engine: the child is told the size as asked, and the sink's
  terminal takes it later (**Raw mode**, below). `pty_size`
  saturates both axes at `u16::MAX`. On Windows that is still too wide past 32767: `portable-pty`
  0.9.0 casts each axis `as i16` for the ConPTY (`win/conpty.rs`, read at #1094), the resize fails,
  and the error is dropped, so the child keeps its old size. No UI produces such a width.
- **With the built-in console a resize that removes no rows waits for its repaint** (#1104 and #1132;
  [ADR-0034](../../adr/0034-the-family-owns-the-pty-loop-and-the-session-lives-in-core.md) amendments
  S4 and S16), unless the child has hidden the cursor and it is above the last row. There `Pty::resize` tells the pseudo-terminal first and stores the adopted size in
  `DeferredResize`; `feed_session` finds the point the size is taken at, even split across reads, feeds
  what is before it, resizes the engine, then feeds the rest. On the last row that point is the next
  `REPAINT_START` (`ESC[H`). Conhost sends the scroll it had
  not painted **after** the resize and just before that repaint, as a bare `LF`
  (`ESC[?25l ESC[8;24;120t LF ESC[H`), so an engine already at the new size took it mid-screen, did
  not scroll, and let the repaint overwrite that row. Measured on conhost 10.0.26100.9949 over 120
  sessions (six cases of twenty: widen, narrow, rows-grow, each straight after a burst and during
  continuous output): engine-first lost a row in 56 (15, 14; 14, 13; 0, 0), this order in 0. Through
  the real `Pty`, eight shapes of forty sessions each lost nothing but one shape below. The engine
  took the size within 40 ms in all of them.
  - **Removing rows is engine-first.** Conhost moves to the new last row (`ESC[20;1H`) before that
    `LF`, which is mid-screen on an engine still at 24 rows; waiting lost a row in 48 of 64 sessions
    (80x20 and 60x20) and engine-first in 0.
  - **Above the last row the point is the first `ESC[?25l` or `ESC[H`** (#1132, S16). After a grow
    conhost repaints with blank rows under the cursor, so for a moment the cursor is above the last row
    while output goes on. Until #1132 a size asked for then was engine-first, and conhost went on
    printing at its old height: in the losing runs read, 273 line feeds came between the point where the
    engine took the size and the next `ESC[H`. An engine already taller scrolled fewer times for
    them, and the repaint overwrote the rows it had kept.
    - Measured 2026-12-31 (build 26300, conhost 10.0.26100.10248, debug build), the four sizes of the
      recording test, each asked for once the last was taken, all of them during output, 300 runs each
      way. Before: 15 runs asked above the last row and 8 of them lost 2 to 10 lines; no other run did.
      After: 6 runs asked there and no run lost or doubled a line; nor did any of 300 more without the
      check on the last row below, 33 of which asked there. The size was taken in 11 ms before and 14 ms
      after (medians), 51 and 65 ms at most. With the reader held 8 ms after a frame that left the cursor
      above the last row, so that more requests met it, 5 of 5 such runs during output lost 2 to 16 lines
      before and none of 6 after.
    - **At an `ESC[?25l` with the cursor on the last row the wait goes on for `ESC[H`.** Output can reach
      the last row between the request and the repaint, and the `LF` conhost still owes then comes after
      the hide (`ESC[?25l LF ESC[H`). An engine that took the size at the hide drew the rest of a wrapped
      line over it: 20 cells too many, no whole line lost or doubled, so a count of lines misses it.
      Measured with the reader held the same way, 4000 lines of 162 cells, 120x44 then 140x44, 140x48 or
      110x44: 4 of 4 runs with such a hide had those cells when the size was taken there, none of 3 with
      the check.
    - Four losing recordings were replayed with each size moved to the next `ESC[?25l` or `ESC[H`. Two
      then lost nothing. The other two, where that put several sizes at one point, lost 1 and 5 lines
      instead of 9 (Known holes, below: sizes asked for with no gap).
    - **`ESC[H` alone is not enough there.** Conhost writes it only to move to the top left from
      elsewhere. A cursor already there gets none, and neither does a pty started on an engine that
      holds lines, whose repaint opens at the row it started from (`ESC[11;1H`). Waiting for `ESC[H`
      then put 8 blank rows in the history on a grow from 40 to 48 rows, the second case after the
      500 ms bound. The rows come after the `ESC[?25l` in both.
    - **Waiting only when `scrollback_len() > 0`** also stopped the loss, and was not taken: with a
      cleared screen and the cursor at its top left it put those 8 rows in the history.
    - With the point as it is, a grow added no blank row in 3 of 3 runs of each: before the first paint,
      a screen of five lines, one cleared with its scrollback and one cleared without, the alternate
      screen with the cursor at its top and in its middle (the main screen came back whole), and an
      engine that held ten lines.
    - **A hidden cursor above the last row is engine-first.** Conhost sends no `ESC[?25l` then, so on an
      engine that held lines there is nothing to wait for: 8 blank rows after 500 ms in 2 of 2 runs. It
      costs little: with the cursor hidden conhost leaves it where its painting ended, on the last row,
      and none of 50 runs of the four sizes during output asked above it.
    - `output_for_the_old_height_after_a_second_grow_loses_no_line` plays the bytes that lost lines, and
      `a_grow_with_the_cursor_above_the_last_row_puts_no_blank_row_in_the_history` runs the quiet cases
      on a real console.
  - **`ESC[8;rows;cols t` is not the point to act on**: it precedes that `LF`, and conhost suppresses
    it for a resize the terminal asked for (`PtySignalInputThread`, `VtEngine::UpdateViewport`,
    microsoft/terminal `0c98216`).
  - **`REPAINT_WAIT` is the bound for a repaint that does not come** (500 ms, far above the 40 ms
    measured), counted from the first size not yet applied: two resizes with no gap can produce no
    bytes for the first. `Pump::hand_over_due_resize` applies it, and the exit path applies what is
    still waiting. Another `Pty::resize` replaces the size; `Pty::resize_screen` drops it;
    `Pty::resize_child` tells it.
  - **On the last row the rule rests on conhost's repaint opening with `ESC[H`**, measured on the system conhost. A
    console with no repaint that is not recognised (**Which console**, above) waits the 500 ms bound.
  - An `ESC[H` of an ordinary frame while a size waits applies the size early, which is the old
    engine-first order and no worse than before; so does its `ESC[?25l` with the cursor above the last row. What it
    costs when the frame is a cleared screen: Known holes, below.
- **A drag can reflow the screen without telling the child** (#1094). `resize_screen` resizes the
  Session only; `resize_child` takes no size and, under the Session lock, tells the pseudo-terminal
  the size the engine holds, so the child still hears only an adopted size. Between the two the
  engine and the child disagree on purpose, and when to close that window (a debounce, the end of a
  drag) is the consumer's policy. The reason is the child's redraw, not the reflow: measured in
  #1094, bash 5.0.17, 5.1.8 and 5.1.16 each left 6 pieces of a wrapped prompt when told 12
  intermediate widths; bash 5.1.8 left one prompt when the screen walked the same widths but the
  child heard only the last (4 runs; 5.0 was not run that way). The issue cites kitty's
  `resize_debounce_time` as the same split (not read here). In Raw mode both halves do nothing and
  return `None`, since there is no screen apart from the child. After the exit `resize_child` still
  returns the engine's size; there is no pseudo-terminal left to tell.
- **A drag that comes back to the child's size is still signalled** (#1094 lens F1; signalling it
  here is the maintainer's call of 2026-11-03, over documenting it or leaving it to another slice,
  theirs to reverse). While the screen was narrower the engine cut the cursor's line and the alt
  screen's cells ([ADR-0035](../../adr/0035-the-cursors-logical-line-is-not-reflowed.md) relies on
  the child redrawing them). Linux sends no `SIGWINCH` for a `TIOCSWINSZ` of the size it already
  holds: measured under WSL Ubuntu-24.04 at #1094, a same-size set 0 signals, a changed size 1. So
  `tell_child`, which every resize path ends in, sends `SIGWINCH` to the foreground process group
  (`MasterPty::process_group_leader`, `tcgetpgrp`) when `screen_moved` is set and the size equals
  the one the pty holds (`MasterPty::get_size`). `screen_moved` is set by a `resize_screen` that
  changed the adopted size and cleared by every tell, so a repeated `resize_child`, or one after a
  same-size `resize_screen` (a width clamped to `MIN_COLUMNS` both times), signals nothing: each
  extra signal is one more redraw bash 5.0/5.1 may leave a row behind for. The built-in
  conhost needs none: it repaints on a same-size `ResizePseudoConsole` (#1094 lens, Windows 11). The
  newer ConPTY does not (Known holes, below). macOS is unmeasured; the
  signal is sent there too.
  - The built-in console repaints the lines it holds after a pseudo-terminal resize (`ESC[H`, then each line
    again), measured on Windows 11 26200 at #1094 through a Raw sink. So a test counting the
    child's lines counts only output from before the resize
    (`raw_mode_has_no_screen_to_resize_apart_from_the_child`). The repaint is also why
    `Engine::set_grow_from_history(false)` exists ([reflow](reflow.md), #1100): a line the engine
    moved from the scrollback onto the screen is overwritten by it, and it does not rejoin a line
    across its viewport top, so the row at the top is repainted as its own line.

**Exit**
- **Exit is polled, not awaited.** A ConPTY reader can stay blocked after the child has exited, so EOF
  cannot be the exit signal. The pump asks `try_wait` on its own tick, at most `EXIT_POLL` (50 ms),
  so a long pump period does not delay it.
- **Closing comes before draining.** On exit the pump first releases a paused Raw reader, then drops
  the writer's channel and the master. On a ConPTY that makes conhost flush and end its output pipe,
  so the reader reaches EOF. Then it waits up to `DRAIN_AFTER_EXIT` (500 ms) for that EOF, does a last
  pump and ends the Session (which sends what is pending), and reports the exit.
  `output_written_just_before_exit_still_arrives` guards the tail. The order changes latency, not
  correctness. Measured on Windows (#1045, 5 runs each, spawn to exit reported): close first, median
  49 ms; drain first, median 545 ms (the 500 ms bound ran out every time). No test asserts this
  timing, so swapping the order back stays green.
- **Ending suppresses late output, and the observer with it.** The reader checks `is_ended` (in Raw
  mode, `RawState::ended`) under the lock, before `on_output` runs. Late output needs a grandchild
  holding a Unix pty open and ignoring `SIGHUP`; otherwise the leader's exit hangs it up before it
  prints and the test's positive control finds nothing. On macOS even that is not enough: measured in
  CI (#1057), the grandchild's write after the leader's exit fails with `EIO`, so the window exists on
  Linux only. Measured under WSL (#1057): removing the check, or calling the observer before it,
  reddens `nothing_is_observed_after_on_exit` (Frame) and `nothing_reaches_the_raw_sink_after_on_exit`
  (Raw).
- **`on_exit` exactly once, even after a drop.** `Drop` is `terminate`, and the pump always runs to the
  exit, so the child is reaped (no Unix zombie) and the consumer is told. Nothing reaches the Session
  or the sink after it, so no frame or output follows `on_exit`.
- **Never signal a reaped child.** `ChildState::exited` is set under the lock `terminate` takes. After a
  Unix reap the pid can belong to an unrelated process, and `portable-pty`'s killer sends a bare
  `kill(pid, SIGHUP)` (read in `portable-pty`, #1045).
- **Terminate escalates on Unix.** It calls the child's own `kill`, which is `SIGHUP` then `SIGKILL`
  after about 250 ms, not the `clone_killer` handle, which sends `SIGHUP` only (read in
  `portable-pty`, #1045). On Windows it is `TerminateProcess`, exit code 1 (read in `portable-pty` 0.9.0
  and measured, #1131). Either way the exit is reported as a natural one. In Raw mode `terminate` first releases a pause.
- **On Windows `terminate` ends the child, and closing the console ends some of the rest** (#1131).
  The pump closes the pseudo-console after the child's exit, which sends `CTRL_CLOSE_EVENT` to each
  program still on it. Measured on build 26300: a grandchild on the pty's console ended with no job, after
  `terminate`, a drop and the child's own exit; one started with `DETACHED_PROCESS` went on after all
  three. The `git.exe` a starting Git Bash leaves has its one thread suspended (#1131). So a test of what
  goes on, or of what a job ends, needs a grandchild with no console: with one on the console the first
  is always red and the second green without a job.
- **`Pty::terminate_tree` ends the child's job** (#1131, S13–S15). With `Options::windows_job` on,
  `start_with` calls `Job::holding` as soon as `spawn_command` returns, and `ChildState` keeps the job.
  `terminate_tree` is `terminate` with `ChildState::kill_tree` in place of `ChildState::kill`: the same
  lock, `exited` check and pause release, and the same exit code. It ends the child alone where there is no
  job (the setting off, Windows refused it, or not Windows) or `TerminateJobObject` fails.
  - **`ChildState::exited` is late, and here that matters.** The pump sets it at its next poll, up to
    `EXIT_POLL` after the exit, or longer while a callback holds the pump. Killing a dead child does
    nothing, but its job outlives it, so `kill_tree` asks the child itself (`try_wait`) first. Without
    that, a call 5 ms after the child was told to exit ended the grandchild in 8 of 12 runs, and
    `terminate` in none (#1131 review). `terminate_tree_after_the_exit_ends_nothing` holds the pump in
    its tick to reach that moment. An exit between the question and the kill is still possible.
  - **The job must not allow breakaway.** Cygwin starts its children with `CREATE_BREAKAWAY_FROM_JOB` when
    the job allows it. Measured at #1131's triage with one Git Bash: with
    `JOB_OBJECT_LIMIT_BREAKAWAY_OK` no `git.exe` was ever in the job, and without it three were. Setting it
    reddens `terminate_tree_ends_what_a_git_bash_started` and no other test: a child that does not ask to
    break away stays in either way. The cost is that a program in the job that asks for it fails to start
    its process with `ERROR_ACCESS_DENIED` (measured, triage).
  - **The job must not be kill-on-close.** The handle closes with the last holder of `ChildState`, so a
    dropped `Pty` would end what `terminate` leaves.
    `dropping_the_pty_with_a_job_leaves_what_the_child_started` goes red with that limit.
  - **What it buys**: at triage (Windows 11 build 26300), three Git Bashes ended 0 to 900 ms after they
    started left a process in 4 of 150 runs with only the child ended, and in 0 of 150 with the job.
    Measured again on the same build with the code as shipped (commit `0a8456c`, 2026-12-30): a program
    started three shells through `Pty::spawn` in Frame mode (`--login -i`, `MSYSTEM=MINGW64`), ended them
    0 to 900 ms later and quit at once. Processes were counted 3 s after, when any was left at 0.8 s.

    | What was started | What ended it | Runs that left a process |
    |---|---|---|
    | the real `usr\bin\bash.exe` | `terminate` | 4 of 123 |
    | the real `usr\bin\bash.exe` | `terminate_tree`, `windows_job` on | 0 of 123 |
    | Git's launcher, `bin\bash.exe` | `terminate_tree`, `windows_job` on | 0 of 122 |

    The launcher was not run with `terminate`, so its row has no run that leaves a process beside it.
  - Without `MSYSTEM=MINGW64` in its environment the real `usr\bin\bash.exe` found no `git.exe` and the
    leak never showed (triage), so a run that leaves nothing needs one that does beside it.
- **A failed read is reported on `Exit::read_error`, with no timing test** (#1062). The dependencies
  already turn the ordinary end into `Ok(0)`: `filedescriptor` 0.8.3's Windows `read` maps
  `ReadFile`'s `BrokenPipe` to `Ok(0)`, and `portable-pty` 0.9.0's Unix `PtyFd::read` maps `EIO`
  (slave closed) to `Ok(0)`. So any other `Err` but `Interrupted` is a real failure, and the reader
  keeps its kind in `Reading::error` before setting `eof`; the pump copies it into the `Exit` after the
  drain wait. Riding on `on_exit` rather than a callback of its own means "exactly once, and last"
  needed no second ordering rule. `a_child_that_exits_reports_no_read_error` and the terminate test
  notice a dependency bump that stops mapping the end to `Ok(0)`. `Exit::success()` stays the child's
  status alone.

**Encoding**
- **On Windows the ConPTY speaks UTF-8 at both ends** (#1066), and conhost converts to and from the
  console code page itself: the decoder only ever receives UTF-8 and the encoder must hand back UTF-8.
  A legacy hook there garbles the text, so a legacy child's encoding is set by its console code page,
  not by a hook. The crate header, `Decode`, `Encode`, both `Options` fields and the README say so
  because PenTerm, reading them without it, passed its CP949 decoder on Windows too and rendered
  Korean as `�쓿�` (#1048).
- The decoder runs on the reader before each chunk is fed; `Decode::finish` flushes what it holds at
  EOF. The encoder runs on the writer over everything bound for the child.

**Raw mode**
- **Same three threads, no engine** (ADR-0034 R3). The sink's only backpressure is `Flow::Pause`,
  which parks the reader on a condvar until `Pty::resume`, the exit drain, or the end (R5).
- **A paused Raw reader is released at exit, before the pseudo-terminal closes.** The pump sets
  `draining` and wakes the reader, so a child that exits while the sink has paused is still drained
  before `on_exit`; then `ended` is set under the same lock the reader checks. The release comes first
  because `ClosePseudoConsole` may write a last frame to the output pipe, and Microsoft documents that
  it can then wait indefinitely if nobody drains the pipe — on the pump thread. The master is taken
  out of its lock before it is dropped (#1122): a sink may call `Pty::resize` from `output`, and one
  waiting there for the master lock would be the reader that has to drain the pipe. No deadlock was
  seen with the lock held either (build 26300, 5 terminations of a sink that resizes on every
  `output`, each reported within 34 ms), so `the_pseudo_terminal_closes_with_its_lock_free` asserts
  the lock, not the deadlock.
- **The sink is told when its terminal takes a size** (#1122, S5–S7). After a `ResizePseudoConsole`,
  conhost first sends output laid out for the old size, then the scroll it still owed, then the
  repaint. In one recorded run 23,336 bytes came before the repaint. A terminal already at the new
  size does not scroll for them, and the repaint overwrites rows that never reached the history.
  - **The point is the first `ESC[?25l` or `ESC[H` after the request** (`WaitingSizes::find_point`).
    Conhost opens the repaint with the cursor hide: taller
    `ESC[8;48;120t ESC[?25l ESC[48;1H LF ESC[H`, shorter `ESC[?25l ESC[8;32;120t ESC[32;1H LF ESC[H`
    (Windows 11 build 26300). In 1,634 recorded repaints the hide came between the request and
    `ESC[H` in 1,619; in the other 15 the request fell after the hide, and `ESC[H` is the point.
    `feed_raw` hands over the bytes before it, the sizes, then the rest. A sequence split across two
    reads is acted on at the start of the second; the first part draws nothing.
  - **`ESC[H` alone is not enough.** The owed scroll is `ESC[<rows>;1H LF`, on the console's new last
    row, which is mid-screen on a terminal that is still taller. And before the first paint the
    repaint has no `ESC[H` ahead of its rows: `ESC[?25l ESC[8;40;120t`, then forty `ESC[K CRLF`, then
    `ESC[H` (build 26300). With the hide taken out of the rule, a grow from 80x24 to 120x40 there put
    16 blank rows in the history.
  - **Every size waiting at the point is handed over, in order.** A size asked for while the sink has
    paused at the point waits for the next one: the rest of that chunk was read before it was asked
    for. `feed_raw` counts the sizes when it finds the point, for that reason.
  - **`REPAINT_WAIT` bounds each size on its own**, from its own request. `Raw::release` restarts it when
    a pause ends, and only then, so a consumer that calls `Pty::resume` with nothing paused does not
    push it back. The reader and the pump both hand over a size that is due.
  - **Where there is no repaint, a size is due at once** (`TakeSize::AtOnce`: macOS, Linux and a newer
    ConPTY). It goes
    before the next chunk or on the pump's next pass, also while reading is paused, since nothing in
    the unread output marks a point.
  - **Three locks, taken in the order `asking` → `waiting` and `state` → `waiting`.** `state` is the
    sink's and is held through its calls. `waiting` is held only to look or to take, never through a
    call of the sink, so `Pty::resize` from inside `output` or `resized` does not wait on itself.
    `asking` is held from recording a size until the child is told it, so two racing resizes leave the
    sink and the child at one size. The reader never waits for `asking`, except through a sink that
    resizes.
  - **The pump only tries the sink's lock** (`Raw::hand_over_due_sizes`). A sink busy in `output` would
    otherwise hold the tick and the exit poll while a size waits; the reader hands the size over when
    that sink returns and more output comes, or the pump does on a later pass. A sink that panicked
    leaves the lock poisoned, not busy, so the pump takes it: the reader is gone and nothing else
    would hand the size over before the exit.
  - Measured through `Pty::spawn_raw` into a `justerm-core` engine with `set_grow_from_history(false)`,
    2026-12-23, build 26300, 9000 numbered lines in one write, resized from 120x40 after 100 KB of
    407 KB. Seven shapes, 20 runs each: 48 rows, 32 rows, 100 columns, 140 columns, 140x32, 140x48, and
    four sizes in turn, each asked for once the last was taken. None lost or doubled a line in 140
    runs. With the size handed over at the request, 8 lines were lost in 3 of 3 runs of 48 rows, of
    140x48 and of the four sizes. With `ESC[H` alone, 1 line was lost in 1 of 3 runs of 32 rows and
    in 3 of 3 of the four sizes. `a_raw_resize_during_output_loses_and_doubles_no_line` runs each
    shape three times.
- **Where conhost sends its mode settings ahead of the start-up query, a sink that pauses on its first
  call pauses on conhost, not on the child** (#1116). That is the order on GitHub's `windows-latest`
  (Windows NT 10.0.26100): in all 138 runs of a probe there, the sink's first call began with
  conhost's own `ESC[?9001h ESC[?1004h`. In 126 of them that was the whole read, so the start-up
  `ESC[6n` stayed unread behind the pause. The reader answers that query only once it reads it, so by
  the code and #1060's measurement the child does not start until `Pty::resume`. Windows 11 26200
  sends the query first (the start-up bullet below); there the reader answers it before the first
  sink call, so the child starts before the pause.
- **When every core is busy, a ConPTY child's output slows by the write, not by the byte** (#1116).
  These are the times from `Pty::resume` to the last line, on `windows-latest` (4 cores), with N
  processes that only spin. The child printed 3001 lines and flushed after each:
  - 0.34 to 0.36 s with none (20 runs), and 0.18 to 0.26 s with 3 (10 runs);
  - with 4: 133 to 183 s, paused or never paused (6 runs), and 14 more runs still short of the end
    when stopped at 120 s; with 16 and with 64, 14 runs each, all short of the end at 120 s;
  - 149 to 152 s with 4 through `portable-pty` and one read loop, with none of this crate's code (3 runs);
  - with the same 21 KB in one write: 0.011 to 0.023 s with none, 0.11 to 0.20 s with 4, and 1.3 to
    2.6 s with 16 (20 runs each).

  Those are the 138 probe runs above: the 96 that reached the end had every line, and the 42 stopped
  at 120 s were still receiving, with gaps of at most 4.2 s. So the output was slow, not stalled. A
  real-process test that holds a child's output to a time limit therefore counts the child's writes,
  not its bytes. The counts come from the job logs of the repository's Actions runs 49470278908 and
  49474757132 (a throwaway branch, since deleted).
  `a_paused_raw_sink_gets_nothing_until_resumed` failed this way on a busy Windows workstation; the
  workstation itself was not measured. Its child now writes its 3000 lines at once, and writes its end
  mark only after a line the test sends once the sink has paused, so the pause holds the end back on
  every OS without relying on timing. In run 49476642727 on `windows-latest`, the old form failed 3 of
  3 with 4 spinning. The new form passed 20 of 20 with none (0.84 to 0.86 s for the whole test), 20 of
  20 with 4 (1.0 to 1.2 s) and 10 of 10 with 16 (3.6 to 3.7 s). It also passed on Ubuntu (30 runs) and
  macOS (10 runs). On that build the `\r` reaches conhost before the start-up answer does, and the
  child still started in all 50 of those Windows runs; on a build that sends the query first, the
  answer goes out before the first sink call, so before the `\r`.
- **On Windows the pty answers ConPTY's start-up `ESC[6n`** (#1060, P1). The asker is conhost, not the
  child, and the child does not run until it is answered. Left to the consumer, the answer has to
  cross the consumer's UI: PenTerm's xterm.js answers through the same input path as typing, which a
  login procedure keeps closed from spawn, so the shell never started. Measured on Windows 11 26200
  (#1060 triage): unanswered, the child did not start in 8 s; the built-in conhost answers a *child's*
  CPR itself and never forwards it, so with it the start-up query is the only `ESC[6n` a Raw sink ever
  saw, and it was the first bytes of output; conhost adopts the position it is told (answered `10;5`, a child that
  printed `START` then asked read back `10;10`).
- **What the reader answers is the consumer's fact, `Options::start_cursor`** (P2). conhost draws from
  the answer, so `1;1` is right only for a fresh terminal; PenTerm's default local reconnect keeps the
  same xterm with its content and cursor. It is a `CursorPosition`, 0-based like core's `Cursor`, with
  named fields, because the crate's sizes are `(cols, rows)` and a bare `(row, col)` tuple of the same
  type would swap silently; `cursor_report` adds the 1 and clamps to the size. Frame mode never reads
  it: the engine answers from its own cursor.
- **The start-up query is matched on the raw bytes, before the decoder** (P3). It is conhost's output,
  not the child's encoding, and withheld bytes must not enter a stateful decoder. Only a window shown or
  hidden (`ESC[1t`, `ESC[2t`; the newer ConPTY sends the first, #1124, S12) and DEC private
  mode settings (`ESC[?…h`/`l`) may come before it, because conhost's order differs by version
  (Reference behaviour, below);
  Windows 10's inbox conhost is of the older line, so a "first bytes only" match would hang there.
  Those settings are handed on as they come; any other byte ends watching, so a later `ESC[6n` always
  reaches the sink. A read that ends inside the query or a setting holds those bytes (a setting at most
  `MAX_MODE_SETTING`) until the next read decides, and EOF hands them on. The reply goes through the
  writer, so the encoder applies to it as to any engine reply. Unix sends no such query and is
  unchanged.
- **macOS discards output nobody has read when the last slave fd closes**, so a macOS Raw pty keeps the
  slave until the exit drain (the R5 macOS refinement). XNU's `ptsclose` → `ttyclose` runs
  `ttyflush(tp, FREAD | FWRITE)`, and the master then reads 0 bytes and EOF; Linux's `pty_close` only
  marks the other side closed and delivers what is buffered.
  - Measured in CI (#1057, macos-latest): a child writes 455 bytes and exits, the parent reads
    afterwards. Slave dropped: 0 bytes and EOF; slave held: 455/455, and EOF once it was closed. Linux
    read 455/455 both ways.
  - A reader that keeps reading is not hit: 5 runs of a 202 KB burst followed by an immediate exit all
    arrived whole on macOS. So every other pty still drops the slave right after spawn (otherwise this
    process keeps it open and a Unix reader never sees EOF).
  - At exit the pump releases the reader, waits for it to sit in one `read` for `READER_IDLE`
    (`Pump::wait_until_the_reader_is_idle`), then drops the slave so EOF arrives, all within
    `DRAIN_AFTER_EXIT`.
  - **With the slave held, the kernel holds the child's exit until its output is read**, a killed child
    included. Measured in CI (#1057), sink paused: a `terminate` went unreported for 10 s, then was
    reported at once after `resume`; a natural exit was sometimes reported at once and sometimes held
    past 20 s. On Windows both took about 25 ms. So on macOS a pause holds the exit too, and
    `terminate` releases the pause before it kills.
  - `a_child_that_exits_while_paused_loses_nothing_once_resumed` is the macOS proof that the tail
    survives (without the held slave it read 0 of 455 bytes); it cannot redden on Linux or Windows,
    where nothing is discarded. `terminate_ends_a_paused_raw_pty` is the macOS proof of the release; it
    is green on Windows with or without it.

**Inputs and their bounds**
- The child's output arrives in reads of at most 64 KiB; the Session's queues between pumps are
  bounded only by that rate times `pump_every`. A Raw sink bounds its own intake with `Flow::Pause`.
- The channel to the writer is unbounded (see Known holes). `Pty::write` takes any slice.

**Own public types only.** `Command`, `Options`, `Exit`, `CursorPosition` are this crate's, wrapping
`portable_pty`'s, so a `portable-pty` major bump is not a breaking change here. `Exit` is not
`#[non_exhaustive]` (#844): a consumer only receives one.

## Code

- `justerm-pty/src/lib.rs` — `Command`, `Decode`, `Encode`, `Options`, `CursorPosition`, `OnOutput`,
  `OnResized`, `Options::on_resized`, `OnTick`, `RawSink`, `Flow`, `Exit::read_error`, `Exit::success`, `Pty::spawn`, `Pty::spawn_raw`,
  `Pty::session`, `Pty::resume`, `Pty::write`, `Pty::resize`, `Pty::resize_screen`,
  `Pty::resize_child`, `Pty::tell_child`, `Pty::screen_moved`, `Pty::terminate`, `Pty::terminate_tree`,
  `Pty::end_child`, `Options::windows_job`, `ChildState::kill`, `ChildState::kill_tree`, `Target`, `Raw`,
  `Target::waits_for_a_repaint`, `Target::take_sizes_at_once`, `Frame`, `Frame::resize`, `Frame::take_deferred`, `grid_size`, `DeferredResize`,
  `Frame::find_the_point`, `on_the_last_row`, `PointSearch`, `PointSearch::repaint`, `PointSearch::hide_or_repaint`, `REPAINT_START`,
  `REPAINT_WAIT`, `CURSOR_HIDE`, `completes`, `Pump::hand_over_due_resize`, `RawSink::resized`,
  `TakeSize`, `WaitingSizes`, `WaitingSizes::find_point`, `Raw::release`, `Raw::hand_over_due_sizes`,
  `Raw::end`, `hand_over_output`, `RawState`, `ChildState`, `Input`, `Master`, `start`, `start_with`, `pty_size`, `write_back`,
  `spawn_writer`, `Reading`, `spawn_reader`, `decode_and_feed`, `feed`, `feed_raw`, `feed_session`, `observe_and_feed`,
  `Pump::run`, `Pump::pump`, `Pump::wait_until_the_reader_is_idle`, `StartupWatch`, `Awaited`, `StartupRead`, `Lead`, `lead`,
  `STARTUP_QUERY`, `ATTRIBUTES_QUERY`, `WINDOW_VISIBILITY`, `MODE_SETTING_LEAD`, `MAX_MODE_SETTING`, `cursor_report`, `EXIT_POLL`,
  `DRAIN_AFTER_EXIT`, `READER_IDLE`; its unit tests drive `StartupWatch` at every split point and
  inject a failing reader through `start_with` (`a_failed_read_is_reported_on_the_exit`), or a scripted
  one, which proves the order of `output` and `resized`, and of `on_output` and `on_resized`, under
  either `TakeSize` on every OS
- `justerm-pty/src/job.rs` — `Job`, `Job::holding`, `Job::terminate`, `TERMINATED`: Windows only
- `justerm-pty/tests/pty.rs` — `HELPER`, `helper`, `main`: a harness-free runner. With that variable
  set the binary is the child; without it, it runs the tests against itself, gating some by OS with
  `cfg` inside `main`
- `.github/workflows/test.yml` — the `pty` job (macOS, Windows); Linux runs in `test`

## Reference behaviour

- [What a ConPTY sends across a resize](../../agents/reference-facts.md#what-a-conpty-sends-across-a-resize-1104-verified-2026-11-09) (#1104)
- [What a ConPTY asks at start, and which one repaints](../../agents/reference-facts.md#what-a-conpty-asks-at-start-and-which-one-repaints-1124-verified-2026-12-28) (#1124)

The other comparisons this territory made are attributed to their own sources:
- dropping the slave after spawn — node-pty, portable-pty, alacritty and creack/pty drop it;
  pexpect#662 was closed unfixed; Go's `cmd/go` tests delay the child's exit instead (#1057,
  unpinned);
- what a job holds — Microsoft's
  [Job Objects](https://learn.microsoft.com/windows/win32/procthread/job-objects) and
  [Nested Jobs](https://learn.microsoft.com/windows/win32/procthread/nested-jobs): a job object's
  processes pass membership to those they create, not to those created through WMI
  (`Win32_Process.Create`; one run at #1131's review: a `ping` started that way outlived
  `terminate_tree`, one from `Start-Process` did not), and a job that allows no breakaway holds them
  even inside one that does. Closing the console:
  [ClosePseudoConsole](https://learn.microsoft.com/windows/console/closepseudoconsole). When Cygwin
  breaks away: `setup_user_rlimits` in
  [resource.cc](https://github.com/cygwin/cygwin/blob/main/winsup/cygwin/resource.cc), acted on in
  [spawn.cc](https://github.com/cygwin/cygwin/blob/main/winsup/cygwin/spawn.cc) (all read for #1131,
  2026-12-30, unpinned);
- the crate layout — wezterm's `pty/` crate and alacritty's `tty` module, in ADR-0030's re-open note.

PenTerm's former local PTY loop is the consumer this replaced, not a reference.

## Cross-cutting invariants

- [whoever drains a reply owns writing it back](../invariant/a-drained-reply-is-the-drainers-to-write.md)
  — `feed_session` and `Pump::pump` drain and `write_back` under one lock, and `Pty::session` forbids a consumer to pump underneath them

"The engine does no I/O" is CLAUDE.md's boundary statement, not an invariant note; this
crate is where it is discharged.

## Blast radius

- [session](session.md) — the reader and pump assume `pump` drains both queues and that a frame leaves
  only when `frame_pending` is raised; the rule that a consumer must not pump exists because `pump`
  takes the replies only this crate writes back.
- [events & replies](events-and-replies.md) — every reply the engine queues is written to the child
  unexamined, and every event goes to `on_event` unfiltered. A reply path whose bytes a child must not
  receive, or an event volume a consumer cannot absorb, meets no filter here.
- [CI & supply chain](ci-and-supply-chain.md) — the real-process tests are the only proof of
  OS-specific behaviour, and several run on one or two OSes only (`cfg` in `main`); a test added
  without a matching `cfg` claims an OS it never ran on. To see another OS before CI does, follow
  [`docs/agents/local-os-checks.md`](../../agents/local-os-checks.md).
- [release](release.md) — the crate is on the `v*` lockstep with `justerm-core` and sits directly on
  the Session API, so a Session change is a `justerm-pty` release too.

## Known holes / open

- **No test runs on a newer ConPTY** (#1124). Its two files are not in the repository, so CI never sees
  one: the unit tests give `StartupWatch` the bytes it was measured to send and prove the order that
  follows, and what it does after a resize was measured by hand on one Windows 11 machine. Not measured:
  Windows 10, arm64, a shell other than Windows PowerShell 5.1, and a version other than
  1.25.260303002. `conhost_adopts_the_start_cursor` fails with the two files beside the test binary,
  since its child's `ESC[6n` then reaches a sink that does not answer.
- **The holes below about lost or doubled lines are the built-in console's.** With the newer one neither
  mode lost or doubled a whole line (**Which console**, above).
- **A resize that widens and removes rows at once is still engine-first** (#1104): during output it
  lost a row in 2 of 20 sessions, and a 20-cell piece came out twice in 15 of 20 (17 of 20 straight
  after a burst, with none lost). Taking the rows first and waiting for the width lost none but
  repeated two whole lines in 40 of 40 sessions, and made a narrowing that removes rows worse, so it was
  not kept.
- **Frame mode loses or doubles lines when resizes that remove rows follow one another during output**
  (#1123, build 26300, 9000 numbered lines from 120x40, `justerm-pty` 0.37.0, 10 runs each). The
  engine's own screen does, so a recording of it does too:
  - 111x36 then 102x32 doubled 4 lines in 7 runs, and 120x36 then 120x32 did the same in 7;
  - 120x32 then 120x40 lost 8 lines in 1 run;
  - 111x36, 102x32, 93x40, 120x36 lost up to 17 lines or doubled 4 in all 10. Raw mode lost and doubled
    none over those four sizes (**Raw mode**, above).

  One resize that removes rows lost none in 60 runs. The cause was not traced; S4's engine-first case
  for removed rows is where the two modes differ.
- **Frame mode loses lines when sizes are asked for with no gap during output** (#1132, build 26300,
  2026-12-31, the four sizes of the recording test asked for at once): 2 to 8 lines in 23 of 24 runs
  before S16 and in 21 of 24 with it (without its check on the last row at the hide), taken in turn. With 5 ms between them 3 and 1 of 15 runs did, with 20 ms
  none of 15 either way. The engine takes the last size at the first repaint, which can be the one for
  an earlier size, so it is ahead of the console again.
- **A screen cleared while a size waits can lose lines** (#1132). The clear's own `ESC[H` applies the
  size before conhost has it. A child that printed 3000 lines, cleared, and printed 6000 more, grown by
  8 rows just before the clear, lost 8 more lines than the clear takes in 8 of 8 runs of one batch and 1
  of 12 of a later one, all asked for on the last row. With S16 none of 12 did, but they were taken in
  turn with the later batch, so that shows nothing; S16 does not change the last row.
- **On an engine that already holds a full screen, a grow before the new child has filled it puts blank
  rows in the history** (#1132): from 40 to 48 rows, 8 rows and the full 500 ms in 8 of 8 runs, S16 or not. The
  cursor is on the last row, where S4 waits for an `ESC[H` this repaint does not have. S16's point would
  end it; S16 does not cover the last row.
- **`a_recording_of_the_output_and_the_sizes_replays_to_the_engines_own_state` failed once, unexplained**
  (#1132, 2026-12-30, message not kept). It passed in 40 of 40 runs of the code before S16. It is not
  what S16 fixed: in the 3 runs traced, none of its four resizes met the changed condition.
- **A wrapped line can lose cells at a resize asked for on the last row** (#1132, build 26300,
  2026-12-31), before S16 and with it. While 4000 lines of 162 cells printed, 120x44 then 110x44 left one
  line 42 or 52 cells short in 25 of 70 runs; widening to 140 columns left one a cell short in 3 of 168.
  No line was missing or doubled, so the counts of lines above do not show it. The cause was not traced.
- **The cursor hide was not measured for a resize that removes rows** (#1122), the shape of the hole
  above: widening and removing rows at once. Raw mode takes its size there; Frame mode does so only above
  the last row (S16).
- **Raw mode takes a size at an `ESC[?25l` with the cursor on the last row too**, where Frame mode's
  engine repeated cells of a wrapped line (**Size**, above). Whether a Raw mode terminal does was not
  measured: the lines in Raw mode's measurements fitted their rows.
- **Raw mode still loses lines when sizes pile up** (#1122). With reading stopped 250 or 700 ms every
  400 KB, 921 resizes lost 157 lines and doubled 28, against 956 and 31 with the size taken at the
  request (headless xterm). Four requests with no gap between them, reading never stopped, lost 7
  lines in 4 runs against 16 (engine, 2026-12-23). Two causes were read from the bytes:
  - conhost passes through a size without repainting for it, or sends two repaints after both sizes
    were taken at the first, so a 36-row repaint lands on a 32-row terminal;
  - a shrink that comes while blank rows are still under the cursor after a grow pushes one more row
    into the console's history than into the terminal's.
- **Something else's `ESC[?25l` makes a Raw mode terminal take the size early** (#1122): a program or
  PSReadLine that hides the cursor between the request and the repaint. That resize then behaves as
  one taken at the request.
- **A Raw sink that blocks in `output` instead of answering `Flow::Pause` uses up the bound** (#1122,
  from the code, not measured). Reading has stopped but nothing says so, so after 500 ms the pump can
  hand the size over before the repaint is read.
- **Lines that wrap were measured little in Raw mode** (#1122 review, build 26300): 3,000 lines of 162
  cells, resized from 120x40 during output to eight sizes, two runs each. No run of 16 lost or doubled
  a line at the point; 14 of 16 did with the size taken at the request. The issue's own recordings had
  no wrapped line.
- **Raw mode's point was not measured** with a full-screen program or the alternate screen, with
  PowerShell 7, cmd, WSL or Git Bash as the child, on Windows 10 or a Windows 11 build other than
  26300 (#1122). With a newer ConPTY the point is not used.
- **On the newer ConPTY a drag that comes back to the child's size leaves the screen cut** (#1124).
  Measured with `resize_screen` 80 → 40 → 80 and then `resize_child`, under a line of 70 cells, on the
  main and the alternate screen: 39 of its 68 `x` were left in 3 of 3 runs, and none was lost with the
  built-in console, which repaints. The same at 0.38.0. A child reading its console's input got no size
  event for that `resize_child` on either console (3 of 3; a changed size gave one), so a full-screen
  program does not redraw either. ADR-0034's S2 left Windows without a signal because conhost repaints.
  What to do about it is the maintainer's. The same 80 → 40 → 80 through `Pty::resize` left the same 39
  on both screens (3 of 3; the built-in console restored the main screen's line and not the alternate
  screen's), but there the child is told each size and can redraw.
- **A drag on Windows is still engine-first** (#1104): `Pty::resize_screen` resizes the engine with
  the console unaware, so output around the later `Pty::resize_child` can lose a row as `Pty::resize`
  did. Not measured for this path. penterm does not call `resize_screen` (2026-11-09).
- **`Pty` does not turn `grow_from_history` off behind a ConPTY** (#1100, the maintainer left the
  wiring out on 2026-11-09). The consumer sets it on the `Engine` it hands over.
- **A legacy decoder is proven on Unix only.** On Windows a console child cannot put legacy bytes on
  the pseudo-terminal. Measured (#1047): Rust's std refuses to write non-UTF-8 to a console with
  `InvalidData`. And conhost converts both directions, measured (#1066, Windows 11, OEMCP=ACP=949):
  - output: a child writing `C7 D1 B1 DB` (`한글` in CP949) reached a Raw sink with no decoder as UTF-8
    `한글` under `chcp 949` and as `EF BF BD D1 B1 EF BF BD` under `chcp 65001`. So conhost decodes by
    the console code page and sends UTF-8 either way. PenTerm's `type` of a CP949 file came out as
    `한글` under both code pages; that `type` converts the file itself and writes UTF-16 is the likely
    reason, not measured;
  - input: `한글` written as UTF-8 reached a `chcp 949` child as `C7 D1 B1 DB`, and as `???` through a
    CP949 encoder. Under `chcp 65001` it arrived as UTF-8, and as `EF BF BD D1 B1 EF BF BD` through the
    encoder.

  Both children were Python with `PYTHONLEGACYWINDOWSSTDIO=1` (raw `WriteFile`/`ReadFile`), and the
  input child printed what it read as hex. Neither is a test: it is conhost's behaviour. Windows proves
  where the decoder and encoder sit, with an ASCII rewrite, but not that a split character is
  reassembled.
- **The channel to the writer is unbounded.** A child that floods queries while never reading its
  stdin no longer stalls the reader; its replies queue in memory instead, until the child exits.
- **The reply tests are proven on Unix only**, for the conhost reason above. On Windows only the
  start-up `ESC[6n` proves the reader's write-back (Frame mode; in Raw mode the reader's own start-up
  answer), and no test there proves the pump's. The Unix proof was mutation-run on Linux under WSL
  (#1046), each mutation reddening exactly its test: dropping the pump's hand-over →
  `a_reply_the_pump_drains_reaches_the_child`; dropping the reader's →
  `a_query_from_the_child_is_answered`; `terminate` sending `SIGHUP` only →
  `terminate_ends_a_child_that_ignores_sighup`.
- **A grandchild holding a Unix pty open keeps the reader thread blocked** after the exit is reported.
  The reader has its own fd, so dropping the master does not release it. It feeds nothing once the
  Session (or the Raw sink) has ended, so this is a parked thread rather than wrong output. A ConPTY
  reader is released by closing the pseudo-console.
- **A spawn error keeps its `ErrorKind` only where `portable-pty` passed an `io::Error` through.** On
  Windows it formats a failed `CreateProcessW` into a string, so a missing program is `Other`.
- **A start-up query split across reads is proven by unit test only.** conhost writes the query in
  one piece, so no real-process test reaches it. Mode settings ahead of the query are reached for
  real on `windows-latest` (10.0.26100), which sent them first in all 138 runs of #1116's probe, so
  every Windows Raw real-process test in CI takes that path; Windows 11 26200 sends the query first.
- **In Raw mode the newer ConPTY's `ESC[c` is the consumer's to answer** (maintainer, #1124; what an
  unanswered one costs is in ADR-0034 S12). The pty answers only the start-up cursor query.
- **The "nothing after `on_exit`" tests run on Linux only, and the Raw DA1 and CPR tests on Unix only.**
  The first need a grandchild writing after the child's exit (a ConPTY ends with its pseudo-console;
  macOS fails the write with `EIO`); the second is the conhost reason above.
- **No test reaches the paused-close order.** Terminating a Raw pty while its sink is paused reported
  the exit in 11 ms on Windows 11 build 26200 even with the release after the close (#1057 lens
  probe), so the documented `ClosePseudoConsole` wait did not occur on this build. Swapping the order
  back stays green here; older Windows builds are the unmeasured risk.
- **After a failed read, a child that keeps writing can block, and `on_exit` waits for `terminate`**
  (#1062). Nothing reads its output any more, so once the pipe fills the child stalls in its own write
  and never exits. Measured through `start_with` with a reader failing after a mark and a child
  printing 300 000 lines: Windows 11 26200 (`cmd` loop) intact 15.2 s, failed no exit after 60 s, then
  `terminate` reported `read_error: Some(ConnectionReset)`; Linux under WSL Ubuntu-24.04 (`sh` loop)
  intact 2.6 s, failed no exit after 60 s, then `signal: Hangup` with the same `read_error`. macOS is
  unmeasured. **Leaving it documented is the maintainer's judgement (2026-10-13, #1062)**, made on
  those measurements against two alternatives (terminate the child on a failed read, or close only the
  pseudo-terminal); theirs to reverse. It did not cover what a consumer shows meanwhile: it learns of
  the failure only from `on_exit`, so only after a `terminate`.
- **A failed write ends the writer silently** (#1064). The writer stops on the first failed
  `write_all`/`flush`, or when the consumer's `Encode` panics, and the cause is dropped. The chunk that
  failed (possibly part-written) and the bytes still queued are lost, and every later non-empty
  `Pty::write` fails with the same `BrokenPipe` ("the pty's input is closed") as after an exit. An empty
  write still returns `Ok`, because `write_back` short-circuits it while `Input` is `Some`. Left
  documented rather than reported because a failed write was not found while a child runs:
  - Linux, measured under WSL Ubuntu-24.04 at #1064's triage: with the slave left without an opener
    (the child redirected its tty fds to `/dev/null` and stayed alive), three master writes each
    succeeded, as did the control;
  - Windows, from source: `filedescriptor` 0.8.3's `WriteFile` passes `BrokenPipe` through, but
    conhost's input pipe closes only when the pump closes the pseudo-console at exit, after `Input` is
    already `None`. conhost dying on its own is the remaining, unarrangeable case;
  - macOS: unmeasured. #1057's `EIO` was a grandchild's *slave*-side write, a different case.

  `a_write_after_the_exit_fails_with_broken_pipe` pins the kind and the message after an exit.
- **A real failed read is proven through an injected reader only.** No real pty read failure can be
  arranged, so `a_failed_read_is_reported_on_the_exit` wraps the real reader (`start_with`).
- **No test sees a second `SIGWINCH` on a real size change.** Signals of one kind do not queue:
  the kernel's and one sent right after it reach the child as one. So `tell_child` signalling
  without its `unchanged` check, or comparing the columns only, stays green (both mutations
  survived under WSL at #1094); the check rests on the code. A missing signal is what
  `a_drag_back_to_the_childs_size_still_signals_the_child_once` reddens on.
- **No test reaches `resize_child`'s lock across the read and the resize.** A resize racing between
  reading the engine's size and telling the pty cannot be arranged deterministically, so taking the
  size under one lock and resizing under another stays green; it rests on the code.
- **No test reaches the pid-reuse guard** (`ChildState::exited`). A reused pid cannot be arranged
  deterministically, so removing the guard stays green on every OS. It rests on reading
  `portable-pty`'s Unix killer.
- **A process the child starts before it is in the job stays outside it** (#1131, S13). A console child on
  the built-in console did not get that far: with one second put between the spawn and `Job::holding`,
  every test in `justerm-pty/tests/pty.rs` that starts a grandchild stayed green, a Git Bash's included
  (build 26300, one run). The likely reason is that such a child waits for the answer to the start-up
  `ESC[6n`, and the reader that answers starts later. Not measured: a child that is not a console program,
  and a newer ConPTY.
- **No test has Windows refuse the job** (#1131). It cannot be arranged through the public API. With
  `Job::holding` made to answer `None`, and with `TerminateJobObject` given a null handle, the child still
  ended and its exit was reported, and only the grandchild went on.
- **What `terminate` leaves on macOS and Linux was not measured** (#1131).
