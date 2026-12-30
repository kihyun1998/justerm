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
  size the engine actually adopted. With the console built into Windows the engine can take that size
  when the console's repaint begins, so reading the grid straight after the call can still show the old
  one. For a live drag, `Pty::resize_screen` reflows the screen at every step and
  `Pty::resize_child` tells the child once, when you decide the drag has ended.
- **Ending the child.** `Pty::terminate`, and dropping the `Pty`, end the child alone. On Windows what
  the child started can go on after it: a Git Bash ended while it starts can leave a `git.exe` behind.
  Turn `Options::windows_job` on and call `Pty::terminate_tree` to end the child together with what it
  started. That also ends a program the user started from the shell and means to keep, so when to call
  which is yours to decide. On macOS and Linux `terminate_tree` does what `terminate` does.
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

## Windows: ship a newer ConPTY to keep lines whole

The console built into Windows sends the whole screen again after a resize. When the child is printing
or has just printed, a resize can then lose lines or repeat them, in both modes. Microsoft publishes a
newer ConPTY that sends nothing again, and with it the same resizes lose and repeat no line.

**With either console, turn `Engine::set_grow_from_history` off** on the engine you hand to `Pty::spawn`
on Windows. It is on by default, and then a resize loses lines whichever console is used.

- **What to ship:** `conpty.dll` and `OpenConsole.exe`, from the same release and for your application's
  architecture. Microsoft publishes them in the NuGet package
  [`Microsoft.Windows.Console.ConPTY`](https://www.nuget.org/packages/Microsoft.Windows.Console.ConPTY).
- **Where they go:** both in the folder of your application's executable. With `conpty.dll` alone the
  built-in console is used.
- **What you gain:** a new size is taken at once, as on macOS and Linux. In Frame mode the engine has it
  when `Pty::resize` returns, once the console's first bytes have been read, and in Raw mode `resized`
  comes without waiting for a repaint.
- **What a narrower screen still cuts:** the line the cursor is on, such as a prompt or a half-printed
  line, and a full-screen program's rows. The built-in console sends the cursor's line again when the
  screen widens; the newer one does not, so it stays cut until the child draws it again. A child told a
  new size can do that. After a `Pty::resize_screen` drag that ends at the size the child already has, it
  is told nothing.
- **In Raw mode your terminal has to answer more queries.** The built-in console answers the child's
  queries itself. The newer ConPTY passes them to your sink, and asks two of its own there: device
  attributes (`ESC[c`) before the child may run, and the cursor position (`ESC[6n`) again when the child
  reads its cursor after a resize. Unanswered, the first holds the first output back for up to about 3
  seconds, and the second holds the child for about half a second and gives it the old row. xterm.js
  answers all of these by itself, as long as what it sends reaches `Pty::write`. In Frame mode the
  engine answers them.

`justerm-pty` neither ships these files nor needs them. It tells which console it has from the first
bytes the console sends, not from the files, so there is nothing to configure. Versions of the two files
before 1.22 still repaint and are treated like the built-in console.
