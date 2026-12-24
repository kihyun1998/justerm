# justerm-pty

Runs a command in a pseudo-terminal and drives a [`justerm-core`](https://crates.io/crates/justerm-core)
`Session` from it: the read loop, the pump timer and exit detection. It is part of the
[`justerm`](https://github.com/kihyun1998/justerm) family, and the one crate in it that does I/O.

- **Linux, macOS and Windows** (ConPTY), through [`portable-pty`](https://crates.io/crates/portable-pty).
- **No async runtime.** It reads on a dedicated thread and pumps on another, so you bridge its callbacks
  into whatever runtime you use.
- **Policy stays yours.** You choose the command, environment and directory. You build the engine and
  subscribe the frame sink. You decide what to do with each event.
- **Input and resize.** `Pty::write` queues bytes for the child. `Pty::resize` tells the child the
  size the engine actually adopted. On Windows the engine can take that size when the console's repaint
  begins, so reading the grid straight after the call can still show the old one. For a live drag, `Pty::resize_screen` reflows the screen at every
  step and `Pty::resize_child` tells the child once, when you decide the drag has ended.
- **Encodings.** For a child that does not write UTF-8, inject a decoder and an encoder through
  `Options`. The engine itself reads UTF-8 only. On Windows leave both unset: the ConPTY carries
  UTF-8 both ways, whatever the child's encoding, and a child's legacy encoding is set through its
  console code page (`chcp`).
- **State beside the engine.** `Options::on_output` sees exactly the bytes the engine is fed,
  `Options::on_resized` hears each new size the engine takes, in order with those bytes, and
  `Options::on_tick` runs just before each pump. To record a session, write the size down in
  `on_resized`, not when `Pty::resize` returns, or a Windows recording replays with lines missing.
- **Raw mode.** `Pty::spawn_raw` runs the child with no engine and hands its output to your own
  terminal (a `RawSink`). Your terminal answers the child's queries, and your sink can pause reading
  until `Pty::resume`. `Pty::resize` tells the child, and your sink's `resized` says when your
  terminal should take the size: resize it only there, or a Windows resize during output loses lines
  or repeats them. After `on_exit` no `resized` comes, so resize an ended child's terminal yourself.
  On Windows the cursor-position query the ConPTY itself sends at start is
  answered for you, from `Options::start_cursor` (where your terminal's cursor is at spawn).
