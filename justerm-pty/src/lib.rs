//! Runs a command in a pseudo-terminal and drives a [`justerm_core::Session`] from it: the read
//! loop, the pump timer and exit detection
//! ([ADR-0034](https://github.com/kihyun1998/justerm/blob/master/docs/adr/0034-the-family-owns-the-pty-loop-and-the-session-lives-in-core.md)).
//!
//! `justerm-core` does no I/O; this crate is where the family meets the operating system. It uses
//! no async runtime: the PTY is read on a dedicated thread and the session is pumped on another,
//! so a consumer on any runtime bridges the callbacks into its own.
//!
//! The engine's reply bytes (DA, DSR, …) are written back to the child as soon as the output that
//! asked for them has been fed — not on the pump period, which paces frames only. A Windows
//! ConPTY depends on it: it asks for the cursor position before the child may run at all.
//!
//! In [Raw mode](Pty::spawn_raw) there is no session: the output goes to a consumer's [`RawSink`],
//! and the consumer's own terminal answers the child. On Windows the pty answers the cursor query the
//! ConPTY itself asks at start, from [`Options::start_cursor`].
//!
//! On Windows the pseudo-terminal is the console built into Windows, or a newer ConPTY where the
//! application ships one: Microsoft's `conpty.dll` and `OpenConsole.exe`, both beside its executable.
//! The built-in console sends the whole screen again after a resize, and a resize while the child is
//! printing can lose lines or repeat them. The newer one sends nothing again, so a new size is taken at
//! once, as on macOS and Linux, and no line is lost or repeated. The pty tells which of the two it has
//! from the first bytes the console sends. This crate neither ships nor needs the files.
//!
//! With either console, an engine handed to [`Pty::spawn`] on Windows needs
//! [`set_grow_from_history`](justerm_core::Engine::set_grow_from_history) turned off. It is on by
//! default, and then a resize loses lines whichever console is used.
//!
//! The engine reads its input as UTF-8. A child that writes another encoding is the consumer's to
//! convert, through [`Options::decoder`] and [`Options::encoder`]; which encoding is in use stays
//! the consumer's policy.
//!
//! On Windows a ConPTY speaks UTF-8 at both ends, whatever encoding the child uses: conhost decodes
//! the child's output by the console code page before the ConPTY sends it, and encodes what is
//! written to the child into that code page. So a decoder there only ever receives UTF-8, and an
//! encoder must hand back UTF-8; a legacy one garbles the text either way. On Windows a
//! legacy-encoding child is set up through its console code page (for example `chcp` in the
//! command), not through a hook.

#[cfg(windows)]
mod job;

use std::borrow::Cow;
use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, TryLockError, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use justerm_core::{MAX_COLUMNS, MAX_ROWS, MIN_COLUMNS, Session, TermEvent};
use portable_pty::{Child, MasterPty, PtySize, SlavePty, native_pty_system};

#[cfg(windows)]
use crate::job::Job;

/// The program to run in the pseudo-terminal, and how. Which shell, which environment and which
/// directory are the consumer's choice; this only carries them.
#[derive(Debug, Clone)]
pub struct Command {
    program: OsString,
    args: Vec<OsString>,
    env: Vec<(OsString, OsString)>,
    cwd: Option<PathBuf>,
}

impl Command {
    /// Run `program`, inheriting this process's environment.
    pub fn new(program: impl Into<OsString>) -> Self {
        Command {
            program: program.into(),
            args: Vec::new(),
            env: Vec::new(),
            cwd: None,
        }
    }

    /// Append an argument.
    pub fn arg(mut self, arg: impl Into<OsString>) -> Self {
        self.args.push(arg.into());
        self
    }

    /// Set an environment variable for the child.
    pub fn env(mut self, key: impl Into<OsString>, value: impl Into<OsString>) -> Self {
        self.env.push((key.into(), value.into()));
        self
    }

    /// Start the child in `dir`.
    pub fn cwd(mut self, dir: impl Into<PathBuf>) -> Self {
        self.cwd = Some(dir.into());
        self
    }

    fn build(&self) -> portable_pty::CommandBuilder {
        let mut cmd = portable_pty::CommandBuilder::new(&self.program);
        cmd.args(&self.args);
        for (k, v) in &self.env {
            cmd.env(k, v);
        }
        if let Some(dir) = &self.cwd {
            cmd.cwd(dir);
        }
        cmd
    }
}

/// Converts the child's output to the UTF-8 the engine reads. It runs on the reader thread, on
/// each chunk as it is read, before the chunk is fed.
///
/// A chunk can end partway through a multi-byte character. Keep the partial bytes and finish the
/// character from the next chunk. [`finish`](Decode::finish) is called once when the output ends,
/// for anything still held.
///
/// On Windows every chunk is UTF-8 already: conhost has decoded the child's output by the console
/// code page before the ConPTY sends it. A legacy decoder there misreads it; a legacy-encoding
/// child is set up through its console code page instead (see the [crate docs](crate)).
pub trait Decode: Send {
    /// The UTF-8 for `bytes`, as far as they complete characters.
    fn decode(&mut self, bytes: &[u8]) -> Vec<u8>;

    /// What is still held when the output ends. Nothing, by default.
    fn finish(&mut self) -> Vec<u8> {
        Vec::new()
    }
}

/// Converts bytes bound for the child from UTF-8 to the child's encoding. It runs on the writer
/// thread over everything written to the child, both the consumer's [`Pty::write`]s and the
/// engine's replies, in order.
///
/// On Windows what is written must stay UTF-8: the ConPTY takes UTF-8, and conhost encodes it into
/// the console code page for the child. A legacy encoder there garbles it; a legacy-encoding
/// child is set up through its console code page instead (see the [crate docs](crate)).
pub trait Encode: Send {
    /// `bytes` in the child's encoding.
    fn encode(&mut self, bytes: &[u8]) -> Vec<u8>;
}

/// How a [`Pty`] runs.
pub struct Options {
    /// How often the session is pumped while the child runs. The pacing is the consumer's policy;
    /// this is only the default it may override.
    pub pump_every: Duration,
    /// Converts the child's output to UTF-8 before the engine reads it. `None` feeds the output as
    /// read, which is right for a UTF-8 child, and for every child on Windows, where a
    /// legacy-encoding child is set up through its console code page (see [`Decode`]).
    pub decoder: Option<Box<dyn Decode>>,
    /// Converts what is written to the child out of UTF-8. `None` writes the bytes as they are,
    /// which is right for a UTF-8 child, and for every child on Windows, where a legacy-encoding
    /// child is set up through its console code page (see [`Encode`]).
    pub encoder: Option<Box<dyn Encode>>,
    /// Sees the child's output, decoded, on the reader thread: exactly the bytes the engine is fed
    /// (or, in [Raw mode](Pty::spawn_raw), that the sink is handed), in order. It is called under
    /// the reader's lock — the session's, or in Raw mode the sink's — so it must not lock the
    /// session or call [`Pty::resume`] itself. It is never called after `on_exit`. In Raw mode it is
    /// called once for each [`RawSink::output`], with the same bytes. A read split around a new size
    /// ([`on_resized`](Options::on_resized), or in Raw mode [`RawSink::resized`]) reaches it in
    /// parts, in Raw mode the sink's own two. In Raw mode on Windows it does not see
    /// the ConPTY's start-up cursor query, which the pty answers (see
    /// [`start_cursor`](Options::start_cursor)).
    pub on_output: Option<OnOutput>,
    /// Hears each new size the engine takes, as `(cols, rows)`, in order with
    /// [`on_output`](Options::on_output): the engine was fed what `on_output` saw before this call
    /// at the old size, and is fed what it sees after at this one. A consumer that records the
    /// output beside the engine writes the size down here, not where [`Pty::resize`] returns. On
    /// Windows, output laid out for the old size can still follow that return, and a recording
    /// with the size there replays with lines missing
    /// ([#1123](https://github.com/kihyun1998/justerm/issues/1123)).
    ///
    /// - It is called for a [`Pty::resize`], whether the engine takes the size at once or later, and
    ///   for a [`Pty::resize_screen`]. A size still waiting when the child exits arrives before
    ///   `on_exit`.
    /// - It is called only when the engine's size changed. The size at spawn is not handed over,
    ///   nor is one that a later resize replaced before the engine took it.
    /// - It is never called after `on_exit`, though a resize still resizes the session then. It is
    ///   dropped before `on_exit`, with the session's lock free, so what it holds is released at the
    ///   exit even while the [`Pty`] is kept.
    /// - It is not called in [Raw mode](Pty::spawn_raw), where [`RawSink::resized`] is.
    ///
    /// It runs under the session's lock, on the reader thread, the pump thread, or the thread that
    /// called `Pty::resize` or `Pty::resize_screen`. So nothing that takes the session's lock may
    /// be done from here, nor while holding a lock this callback takes: either one deadlocks. That
    /// is `Pty::resize`, `Pty::resize_screen`, [`Pty::resize_child`], and locking what
    /// [`Pty::session`] returns.
    pub on_resized: Option<OnResized>,
    /// Runs on the pump thread every [`pump_every`](Options::pump_every), just before the pump and
    /// under the session's lock. It gets the session, or `None` in [Raw mode](Pty::spawn_raw). It
    /// is not called after `on_exit`.
    pub on_tick: Option<OnTick>,
    /// Where the consumer's terminal cursor is at spawn. Read only in
    /// [Raw mode](Pty::spawn_raw) on Windows: a ConPTY is created with
    /// `PSEUDOCONSOLE_INHERIT_CURSOR`, so it asks for the cursor position (`ESC[6n`) before it runs
    /// the child, and the pty answers with this. conhost then draws from there. The default, the
    /// top left, is right for a fresh terminal; a consumer that starts a pty in a terminal still
    /// holding output passes its real cursor. Clamped to the pty's size.
    pub start_cursor: CursorPosition,
    /// On Windows, put the child in a job object right after it is started, so that
    /// [`Pty::terminate_tree`] can end it together with what it started. Off by default. On macOS and
    /// Linux it does nothing.
    ///
    /// - **What is in the job:** the child, what it starts, and what those start. A process the child
    ///   started before it was in the job stays outside, and so does one that another process starts
    ///   on request, as WMI's `Win32_Process.Create` does.
    /// - **What it costs:** a program in the job that asks Windows to start a process outside it
    ///   (`CREATE_BREAKAWAY_FROM_JOB`) fails to start that process, with `ERROR_ACCESS_DENIED`.
    /// - **What it does not change:** what [`Pty::terminate`] and dropping the [`Pty`] end.
    /// - Where Windows refuses the job, the child runs without one, and nothing reports it.
    pub windows_job: bool,
}

/// A cell position, 0-based from the top left, as [`Options::start_cursor`] takes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CursorPosition {
    /// The row, 0 at the top.
    pub row: u16,
    /// The column, 0 at the left.
    pub col: u16,
}

/// The type of [`Options::on_output`].
pub type OnOutput = Box<dyn FnMut(&[u8]) + Send>;

/// The type of [`Options::on_resized`]: called with `(cols, rows)`.
pub type OnResized = Box<dyn FnMut(usize, usize) + Send>;

/// The type of [`Options::on_tick`].
pub type OnTick = Box<dyn FnMut(Option<&Session>) + Send>;

impl Default for Options {
    fn default() -> Self {
        Options {
            pump_every: Duration::from_millis(16),
            decoder: None,
            encoder: None,
            on_output: None,
            on_resized: None,
            on_tick: None,
            start_cursor: CursorPosition::default(),
            windows_job: false,
        }
    }
}

impl std::fmt::Debug for Options {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Options")
            .field("pump_every", &self.pump_every)
            .field("decoder", &self.decoder.is_some())
            .field("encoder", &self.encoder.is_some())
            .field("on_output", &self.on_output.is_some())
            .field("on_resized", &self.on_resized.is_some())
            .field("on_tick", &self.on_tick.is_some())
            .field("start_cursor", &self.start_cursor)
            .field("windows_job", &self.windows_job)
            .finish()
    }
}

/// Where a [Raw mode](Pty::spawn_raw) pty hands the child's output, decoded, on the reader thread.
/// The consumer's own terminal reads it and answers the child's queries through [`Pty::write`].
pub trait RawSink: Send {
    /// Take one chunk of output, and say whether reading may go on. It runs under the reader's
    /// lock, which [`Pty::resume`] takes too: resume from another thread, never from here.
    fn output(&mut self, bytes: &[u8]) -> Flow;

    /// Give the consumer's terminal this size now. It is called once for each [`Pty::resize`], with
    /// the size as it was asked for and in the order asked, and never during an
    /// [`output`](RawSink::output). By default it does nothing: a sink without it gets the same
    /// bytes in the same order.
    ///
    /// - **On Windows, with the built-in console**, output laid out for the old size goes on arriving
    ///   after a resize, and then the console repaints the screen at the new one. This is called where
    ///   that repaint begins, between the output before it and the rest: just before the first `ESC[?25l` or `ESC[H`
    ///   after the `Pty::resize`, or about half a second after it when neither comes. That time does
    ///   not run while reading is [paused](Flow::Pause). A terminal resized at the `Pty::resize`
    ///   instead loses lines, or gets some twice, when the child is printing
    ///   ([#1122](https://github.com/kihyun1998/justerm/issues/1122)).
    /// - **On macOS and Linux, and with a newer ConPTY on Windows** (see the [crate docs](crate)),
    ///   there is no such repaint. This is called before the next output, or
    ///   within 50 ms when none comes, also while reading is paused.
    ///
    /// It runs on the reader thread or the pump thread, under the lock `output` runs under, so it
    /// must not call [`Pty::resume`], [`Pty::terminate`] or [`Pty::terminate_tree`], which take that lock. It may call
    /// `Pty::resize`, and so may `output`.
    ///
    /// A size still waiting when the child exits arrives before `on_exit`. None arrives after it,
    /// so a consumer resizes the terminal of an ended child itself.
    fn resized(&mut self, cols: usize, rows: usize) {
        let _ = (cols, rows);
    }
}

/// What a [`RawSink`] answers after each chunk: the only backpressure a Raw mode pty has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Flow {
    /// Keep reading.
    Continue,
    /// Stop reading until [`Pty::resume`]. The child blocks once the pseudo-terminal's buffer
    /// fills. Nothing the child wrote is lost:
    /// - On Linux and Windows, when the child exits, reading resumes regardless, so the rest of
    ///   the output arrives before `on_exit`.
    /// - On macOS the child cannot finish exiting while its output is unread, so a pause holds
    ///   its exit too, and the exit is reported after `resume`.
    ///
    /// [`Pty::terminate`], [`Pty::terminate_tree`], and dropping the `Pty`, end a pause.
    Pause,
}

/// How the child ended, and whether reading its output failed first.
///
/// **No `#[non_exhaustive]` ([#844](https://github.com/kihyun1998/justerm/issues/844)): nothing
/// outside this crate has a reason to build one.** A consumer only receives it, through `on_exit`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Exit {
    /// The exit code. A child ended by a signal reports `1` here and names the signal below.
    pub code: u32,
    /// The signal that ended the child, on Unix, as the platform names it.
    pub signal: Option<String>,
    /// Why reading the child's output stopped early, when a read failed before the exit was
    /// reported. `None` when no read failed: the output ran to its end, which is how a child that
    /// exits (or is terminated) ends it on every platform, or reading was still going on when the
    /// exit was reported (a Unix grandchild holding the pty open). After a failed read the rest of
    /// the output is not read, so nothing of it reaches the session or the sink.
    pub read_error: Option<std::io::ErrorKind>,
}

impl Exit {
    /// Whether the child exited with code `0` and was not killed by a signal. This is the child's
    /// status alone: it does not look at [`read_error`](Exit::read_error).
    pub fn success(&self) -> bool {
        self.code == 0 && self.signal.is_none()
    }
}

impl From<portable_pty::ExitStatus> for Exit {
    fn from(status: portable_pty::ExitStatus) -> Self {
        Exit {
            code: status.exit_code(),
            signal: status.signal().map(str::to_owned),
            read_error: None,
        }
    }
}

/// A command running in a pseudo-terminal, feeding a [`Session`] (or, in
/// [Raw mode](Pty::spawn_raw), a [`RawSink`]).
///
/// Three threads run for it:
/// - one reads the child's output into the session, or the [`RawSink`];
/// - one pumps the session every [`Options::pump_every`], hands its events to the consumer, and
///   watches for the child's exit (in Raw mode it ticks, watches, and can hand the sink a
///   [size](RawSink::resized));
/// - one writes to the child: the engine's replies and the consumer's [`write`](Pty::write)s, in the
///   order they were handed over. A write therefore never blocks the reader or the pump.
///
/// When the child exits, the pseudo-terminal is closed and the rest of the output is read. The
/// session is then [ended](Session::end), which sends what is pending (in Raw mode, the sink is
/// closed to further output), and the exit is reported.
///
/// `on_exit` is called **exactly once**, including when the `Pty` is dropped first: dropping it
/// terminates the child, and that exit is reported the same way as any other. Nothing reaches the
/// session or the sink after that, so no frame or output follows `on_exit`.
///
/// If reading the child's output fails, reading stops, and the failure is reported on the exit as
/// [`Exit::read_error`]. Nothing reads the child's output after that, so a child that keeps writing
/// can block in its own write and not exit until [`terminate`](Pty::terminate) is called, or the
/// `Pty` is dropped.
pub struct Pty {
    target: Target,
    child: Arc<Mutex<ChildState>>,
    input: Input,
    master: Master,
    /// Whether [`Pty::resize_screen`] changed the screen's size since the child was last told one.
    screen_moved: AtomicBool,
}

/// Where the child's output goes: into a [`Session`]'s engine, or to a [`RawSink`].
#[derive(Clone)]
enum Target {
    Frame(Arc<Frame>),
    Raw(Arc<Raw>),
}

impl Target {
    fn waits_for_a_repaint(&self) -> bool {
        let take = match self {
            Target::Frame(frame) => lock(&frame.deferred).take,
            Target::Raw(raw) => lock(&raw.waiting).take,
        };
        take == TakeSize::AtRepaint
    }

    fn take_sizes_at_once(&self) {
        match self {
            Target::Frame(frame) => {
                let mut session = lock(&frame.session);
                lock(&frame.deferred).take = TakeSize::AtOnce;
                frame.take_deferred(&mut session);
            }
            Target::Raw(raw) => lock(&raw.waiting).take = TakeSize::AtOnce,
        }
    }
}

struct Frame {
    session: Arc<Mutex<Session>>,
    deferred: Mutex<DeferredResize>,
    on_resized: Mutex<Option<OnResized>>,
}

impl Frame {
    fn new(session: Session, take: TakeSize, on_resized: Option<OnResized>) -> Self {
        Frame {
            session: Arc::new(Mutex::new(session)),
            deferred: Mutex::new(DeferredResize::new(take)),
            on_resized: Mutex::new(on_resized),
        }
    }

    fn resize(&self, session: &mut Session, cols: usize, rows: usize) -> ((usize, usize), bool) {
        lock(&self.deferred).pending = None;
        let before = grid_size(session);
        let adopted = session.resize(cols, rows);
        let changed = adopted != before;
        if changed
            && !session.is_ended()
            && let Some(on_resized) = lock(&self.on_resized).as_mut()
        {
            on_resized(adopted.0, adopted.1);
        }
        (adopted, changed)
    }

    fn find_the_point(&self, bytes: &[u8]) -> Option<(usize, &'static [u8])> {
        let mut deferred = lock(&self.deferred);
        deferred.pending?;
        deferred.point.find(bytes)
    }

    fn take_deferred(&self, session: &mut Session) {
        let pending = lock(&self.deferred).pending.take();
        if let Some(((cols, rows), _)) = pending {
            self.resize(session, cols, rows);
        }
    }
}

fn grid_size(session: &Session) -> (usize, usize) {
    let grid = session.engine().grid();
    (grid.cols(), grid.rows())
}

fn on_the_last_row(session: &Session) -> bool {
    session.engine().cursor().row + 1 == session.engine().grid().rows()
}

/// An engine resize waiting for the console's repaint to begin: `docs/map/territory/pty.md`.
struct DeferredResize {
    take: TakeSize,
    /// The size the engine is to take, and when it was asked for.
    pending: Option<((usize, usize), Instant)>,
    point: PointSearch,
}

impl DeferredResize {
    fn new(take: TakeSize) -> Self {
        DeferredResize {
            take,
            pending: None,
            point: PointSearch::repaint(),
        }
    }

    /// Wait for the next repaint to give the engine `size`, replacing any size still waiting. The
    /// wait counts from the first size that has not been applied.
    fn defer(&mut self, size: (usize, usize), point: PointSearch) {
        let since = self.pending.map_or_else(Instant::now, |(_, since)| since);
        self.pending = Some((size, since));
        self.point = point;
    }

    /// Whether a size has waited [`REPAINT_WAIT`] for a repaint that has not come.
    fn overdue(&self) -> bool {
        self.pending
            .is_some_and(|(_, since)| since.elapsed() >= REPAINT_WAIT)
    }
}

struct PointSearch {
    at_the_hide: bool,
    hide_matched: usize,
    home_matched: usize,
}

impl PointSearch {
    fn repaint() -> Self {
        PointSearch {
            at_the_hide: false,
            hide_matched: 0,
            home_matched: 0,
        }
    }

    fn hide_or_repaint() -> Self {
        PointSearch {
            at_the_hide: true,
            ..PointSearch::repaint()
        }
    }

    /// The first [`REPAINT_START`] or, for `hide_or_repaint`, [`CURSOR_HIDE`] to end in `bytes`, and
    /// where in `bytes` it begins, `0` when it began in an earlier read.
    fn find(&mut self, bytes: &[u8]) -> Option<(usize, &'static [u8])> {
        for (i, &byte) in bytes.iter().enumerate() {
            let hide = completes(CURSOR_HIDE, &mut self.hide_matched, byte) && self.at_the_hide;
            let home = completes(REPAINT_START, &mut self.home_matched, byte);
            if hide || home {
                let point = if hide { CURSOR_HIDE } else { REPAINT_START };
                return Some(((i + 1).saturating_sub(point.len()), point));
            }
        }
        None
    }
}

fn completes(sequence: &[u8], matched: &mut usize, byte: u8) -> bool {
    if byte == sequence[*matched] {
        *matched += 1;
    } else {
        *matched = usize::from(byte == sequence[0]);
    }
    let complete = *matched == sequence.len();
    if complete {
        *matched = 0;
    }
    complete
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TakeSize {
    AtRepaint,
    AtOnce,
}

impl TakeSize {
    fn here() -> Self {
        if cfg!(windows) {
            TakeSize::AtRepaint
        } else {
            TakeSize::AtOnce
        }
    }
}

struct WaitingSizes {
    take: TakeSize,
    sizes: VecDeque<((usize, usize), Instant)>,
    point: PointSearch,
    closed: bool,
}

impl WaitingSizes {
    fn new(take: TakeSize) -> Self {
        WaitingSizes {
            take,
            sizes: VecDeque::new(),
            point: PointSearch::hide_or_repaint(),
            closed: false,
        }
    }

    fn push(&mut self, size: (usize, usize)) {
        if self.closed {
            return;
        }
        if self.sizes.is_empty() {
            self.point = PointSearch::hide_or_repaint();
        }
        self.sizes.push_back((size, Instant::now()));
    }

    fn find_point(&mut self, bytes: &[u8]) -> Option<usize> {
        if self.take == TakeSize::AtOnce || self.sizes.is_empty() {
            return None;
        }
        self.point.find(bytes).map(|(at, _)| at)
    }

    fn take(&mut self, count: usize) -> Vec<(usize, usize)> {
        let count = count.min(self.sizes.len());
        self.sizes.drain(..count).map(|(size, _)| size).collect()
    }

    fn take_due(&mut self, reading_paused: bool) -> Vec<(usize, usize)> {
        let due = match self.take {
            TakeSize::AtOnce => self.sizes.len(),
            TakeSize::AtRepaint if reading_paused => 0,
            TakeSize::AtRepaint => self
                .sizes
                .iter()
                .take_while(|(_, since)| since.elapsed() >= REPAINT_WAIT)
                .count(),
        };
        self.take(due)
    }

    fn restart_the_bound(&mut self) {
        let now = Instant::now();
        for (_, since) in &mut self.sizes {
            *since = now;
        }
    }

    fn close(&mut self) -> Vec<(usize, usize)> {
        self.closed = true;
        self.take(self.sizes.len())
    }
}

/// A Raw mode pty's sink, and the reader's pause.
struct Raw {
    state: Mutex<RawState>,
    /// Wakes a paused reader: on [`Pty::resume`], at exit, and when the sink is ended.
    wake: Condvar,
    waiting: Mutex<WaitingSizes>,
    asking: Mutex<()>,
}

impl Raw {
    fn new(sink: Box<dyn RawSink>, take: TakeSize) -> Self {
        Raw {
            state: Mutex::new(RawState {
                sink,
                paused: false,
                draining: false,
                ended: false,
            }),
            wake: Condvar::new(),
            waiting: Mutex::new(WaitingSizes::new(take)),
            asking: Mutex::new(()),
        }
    }

    fn release(&self, change: impl FnOnce(&mut RawState)) {
        let mut state = lock(&self.state);
        if state.reading_paused() {
            lock(&self.waiting).restart_the_bound();
        }
        change(&mut state);
        drop(state);
        self.wake.notify_all();
    }

    fn hand_over_due_sizes(&self) {
        let mut state = match self.state.try_lock() {
            Ok(state) => state,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => return,
        };
        let due = lock(&self.waiting).take_due(state.reading_paused());
        state.hand_over_sizes(due);
    }

    fn end(&self) {
        let mut state = lock(&self.state);
        let last = lock(&self.waiting).close();
        state.hand_over_sizes(last);
        state.ended = true;
        drop(state);
        self.wake.notify_all();
    }
}

struct RawState {
    sink: Box<dyn RawSink>,
    /// The sink asked for a pause, and no resume has come.
    paused: bool,
    /// The child has exited and the rest of the output is being read: the reader does not wait.
    draining: bool,
    /// `on_exit` is about to run: nothing more reaches the sink.
    ended: bool,
}

impl RawState {
    fn reading_paused(&self) -> bool {
        self.paused && !self.draining
    }

    fn hand_over_sizes(&mut self, sizes: Vec<(usize, usize)>) {
        for (cols, rows) in sizes {
            self.sink.resized(cols, rows);
        }
    }
}

/// The child, and whether it has been reaped. After a Unix reap its pid can be reused by an
/// unrelated process, so nothing may signal it any more. The flag is set under the same lock that
/// the kill takes.
struct ChildState {
    child: Box<dyn Child + Send + Sync>,
    #[cfg(windows)]
    job: Option<Job>,
    exited: bool,
}

impl ChildState {
    fn kill(&mut self) {
        let _ = self.child.kill();
    }

    fn kill_tree(&mut self) {
        #[cfg(windows)]
        if let Some(job) = &self.job {
            let child_exited = matches!(self.child.try_wait(), Ok(Some(_)));
            if child_exited || job.terminate() {
                return;
            }
        }
        self.kill();
    }
}

/// Where everything bound for the child is handed over: the writer thread's channel. `None` once
/// the child has exited, which ends the writer thread and closes the pseudo-terminal's input. A
/// writer thread that stops (a failed write, or a panicking [`Encode`]) drops the receiver, so a
/// send fails from then on.
type Input = Arc<Mutex<Option<mpsc::Sender<Vec<u8>>>>>;

/// The pseudo-terminal's control side. It is held so the terminal stays open and so a resize can
/// reach it. `None` once the child has exited.
type Master = Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>;

/// How long the pump waits, once the child has exited and the pseudo-terminal is closed, for the
/// reader to drain the rest of the output.
const DRAIN_AFTER_EXIT: Duration = Duration::from_millis(500);

/// What a console's repaint opens with: the cursor going home.
const REPAINT_START: &[u8] = b"\x1b[H";

const CURSOR_HIDE: &[u8] = b"\x1b[?25l";

/// How long a waiting size, the engine's or a Raw mode sink's, waits for a repaint before it is
/// handed over anyway.
const REPAINT_WAIT: Duration = Duration::from_millis(500);

/// How long the reader must sit in one `read` before a held slave is closed at exit.
const READER_IDLE: Duration = Duration::from_millis(20);

/// The longest the pump thread goes without asking whether the child has exited, whatever the pump
/// period. Exit detection is not paced with the frames.
const EXIT_POLL: Duration = Duration::from_millis(50);

impl Pty {
    /// Start `command` in a pseudo-terminal sized to `session`'s grid, and drive `session` from it.
    ///
    /// `on_event` receives the engine's events, unfiltered, on the pump thread. `on_exit` is
    /// called once, on the pump thread, after the session has been ended. Its
    /// [`read_error`](Exit::read_error) says whether reading the output failed first.
    ///
    /// An error keeps its [`ErrorKind`](std::io::ErrorKind) only where `portable-pty` passed an
    /// `std::io::Error` through. On Windows it formats a failed `CreateProcessW` into the message,
    /// so a missing program there is `Other`. If the child was started and a later step then
    /// failed, the child is killed before the error is returned.
    pub fn spawn(
        command: Command,
        session: Session,
        mut options: Options,
        on_event: impl FnMut(TermEvent) + Send + 'static,
        on_exit: impl FnOnce(Exit) + Send + 'static,
    ) -> std::io::Result<Pty> {
        let (cols, rows) = grid_size(&session);
        let size = pty_size(cols, rows);
        let frame = Frame::new(session, TakeSize::here(), options.on_resized.take());
        let target = Target::Frame(Arc::new(frame));
        start(command, size, target, options, on_event, on_exit)
    }

    /// Start `command` in a pseudo-terminal of `cols` × `rows` in **Raw mode**: no engine, and the
    /// child's output, decoded, goes to `sink`. Nothing answers the child's queries but the
    /// consumer, through [`write`](Pty::write). The cursor-position query a Windows ConPTY sends
    /// before the child may run is not the child's: the pty answers it with
    /// [`Options::start_cursor`], and it never reaches `sink`.
    ///
    /// On Windows the built-in console answers the child's queries itself. A newer ConPTY (see the
    /// [crate docs](crate)) passes them on to `sink` and asks two of its own there, all for the
    /// consumer's terminal to answer:
    /// - its device attributes (`ESC[c`), before the child may run. Until it is answered the child
    ///   waits, for up to about 3 seconds;
    /// - the cursor position (`ESC[6n`) again, when the child reads its cursor after a resize. Until it
    ///   is answered that read waits, for about half a second, and then gives the old row.
    ///
    /// `on_exit` is called once, on the pump thread, after the rest of the output has reached
    /// `sink`, with [`read_error`](Exit::read_error) as for [`spawn`](Pty::spawn). Errors are as
    /// for `spawn`.
    pub fn spawn_raw(
        command: Command,
        cols: u16,
        rows: u16,
        options: Options,
        sink: impl RawSink + 'static,
        on_exit: impl FnOnce(Exit) + Send + 'static,
    ) -> std::io::Result<Pty> {
        let size = pty_size(usize::from(cols), usize::from(rows));
        let target = Target::Raw(Arc::new(Raw::new(Box::new(sink), TakeSize::here())));
        start(command, size, target, options, |_| {}, on_exit)
    }

    /// The session this pty drives, or `None` in [Raw mode](Pty::spawn_raw). Lock it briefly,
    /// because the reader and the pump take the same lock.
    ///
    /// Through it, a consumer may [`subscribe`](Session::subscribe), read the
    /// [`engine`](Session::engine), [`edit`](Session::edit) the view (scroll, select, search) and
    /// [`send_pending`](Session::send_pending) to show an edit at once. It must not
    /// [`pump`](Session::pump), which would take replies only this pty writes back to the child,
    /// nor [`feed`](Session::feed) or [`end`](Session::end), which are the reader's and the pump's;
    /// and it resizes through [`Pty::resize`], so the child learns the size too, or through
    /// [`Pty::resize_screen`] and later [`Pty::resize_child`].
    pub fn session(&self) -> Option<Arc<Mutex<Session>>> {
        match &self.target {
            Target::Frame(frame) => Some(Arc::clone(&frame.session)),
            Target::Raw(_) => None,
        }
    }

    /// Let a [Raw mode](Pty::spawn_raw) reader go on after its sink answered [`Flow::Pause`].
    /// Does nothing when reading is not paused, or in frame mode.
    pub fn resume(&self) {
        if let Target::Raw(raw) = &self.target {
            raw.release(|state| state.paused = false);
        }
    }
}

/// Open a pseudo-terminal of `size`, start `command` in it, and run the reader, writer and pump
/// threads that carry its output to `target`.
fn start(
    command: Command,
    size: PtySize,
    target: Target,
    options: Options,
    on_event: impl FnMut(TermEvent) + Send + 'static,
    on_exit: impl FnOnce(Exit) + Send + 'static,
) -> std::io::Result<Pty> {
    start_with(command, size, target, options, |r| r, on_event, on_exit)
}

/// [`start`], with the reader of the pseudo-terminal's output passed through `wrap` first.
fn start_with(
    command: Command,
    size: PtySize,
    target: Target,
    options: Options,
    wrap: impl FnOnce(Box<dyn Read + Send>) -> Box<dyn Read + Send>,
    mut on_event: impl FnMut(TermEvent) + Send + 'static,
    on_exit: impl FnOnce(Exit) + Send + 'static,
) -> std::io::Result<Pty> {
    let pair = native_pty_system().openpty(size).map_err(io_error)?;
    let mut child = pair
        .slave
        .spawn_command(command.build())
        .map_err(io_error)?;
    #[cfg(windows)]
    let job = options.windows_job.then(|| Job::holding(&*child)).flatten();
    // The slave stays open in this process otherwise, and a Unix reader would never see EOF. A
    // macOS Raw mode pty keeps it until the exit drain is done.
    let held_slave = if cfg!(target_os = "macos") && matches!(target, Target::Raw(_)) {
        Some(pair.slave)
    } else {
        drop(pair.slave);
        None
    };
    let ends = pair
        .master
        .try_clone_reader()
        .and_then(|r| Ok((r, pair.master.take_writer()?)));
    let (reader, writer) = match ends {
        Ok(ends) => ends,
        Err(e) => {
            let _ = child.kill();
            return Err(io_error(e));
        }
    };
    let child = Arc::new(Mutex::new(ChildState {
        child,
        #[cfg(windows)]
        job,
        exited: false,
    }));
    let master: Master = Arc::new(Mutex::new(Some(pair.master)));
    let (tx, rx) = mpsc::channel();
    let input: Input = Arc::new(Mutex::new(Some(tx)));
    let reading = Arc::new(Reading::default());
    let startup = if target.waits_for_a_repaint() {
        let raw = matches!(target, Target::Raw(_));
        StartupWatch::new(raw.then(|| cursor_report(options.start_cursor, size)))
    } else {
        StartupWatch::over()
    };
    let started = (|| {
        spawn_writer(writer, rx, options.encoder)?;
        spawn_reader(
            startup,
            options.decoder,
            options.on_output,
            wrap(reader),
            target.clone(),
            Arc::clone(&input),
            Arc::clone(&reading),
        )?;
        let pump = Pump {
            target: target.clone(),
            on_tick: options.on_tick,
            master: Arc::clone(&master),
            held_slave,
            input: Arc::clone(&input),
            child: Arc::clone(&child),
            reading,
            period: options.pump_every,
        };
        thread::Builder::new()
            .name("justerm-pty pump".into())
            .spawn(move || pump.run(&mut on_event, on_exit))
            .map(drop)
    })();
    if let Err(e) = started {
        let _ = lock(&child).child.kill();
        return Err(e);
    }
    Ok(Pty {
        target,
        child,
        input,
        master,
        screen_moved: AtomicBool::new(false),
    })
}

impl Pty {
    /// Send `bytes` to the child: what the user typed, or the consumer's own answer to a query the
    /// engine leaves to policy (a colour or clipboard query). This queues the bytes and returns
    /// without waiting, and they reach the child in the order written, interleaved with the
    /// engine's replies.
    ///
    /// Fails with [`BrokenPipe`](std::io::ErrorKind::BrokenPipe) once the pty's input is closed.
    /// That happens when the child has exited. It also happens once the writer thread has stopped,
    /// because a write to the pseudo-terminal failed or the [`Encode`] hook panicked: the bytes it
    /// had not yet written are then not delivered, and the cause is not reported. On Linux and
    /// Windows a write is not known to fail while the child runs; on macOS that is open
    /// ([#1064](https://github.com/kihyun1998/justerm/issues/1064)).
    pub fn write(&self, bytes: &[u8]) -> std::io::Result<()> {
        if write_back(&self.input, bytes) {
            Ok(())
        } else {
            Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "the pty's input is closed",
            ))
        }
    }

    /// Give the session and the pseudo-terminal a size, and return the size the engine **adopts** as
    /// `(cols, rows)`.
    ///
    /// The engine widens a too-narrow width to its minimum (see
    /// [`Engine::resize`](justerm_core::Engine::resize)), and the child is told that width, never the
    /// one asked for. After the child has exited only the session is
    /// resized. A drag that ends here back at the child's size is signalled as in
    /// [`Pty::resize_child`]. In [Raw mode](Pty::spawn_raw) there is no engine: the child is told
    /// `cols` × `rows` as asked, and that is returned. The consumer's own terminal takes the size
    /// later, when the sink's [`resized`](RawSink::resized) is called with it.
    ///
    /// **With the console built into Windows the engine can take the size later than this call
    /// returns.** Unless the size removes rows, or the child has hidden the cursor and it is above the last
    /// row, the pseudo-terminal is resized first and the engine follows when the console's repaint
    /// begins, or within half a second if none comes, so a read of the grid straight after this call can
    /// still show the old size ([#1104](https://github.com/kihyun1998/justerm/issues/1104),
    /// [#1132](https://github.com/kihyun1998/justerm/issues/1132)). [`Options::on_resized`] is called when
    /// the engine takes it. A consumer that resizes while the child prints asks for the next size only
    /// once the engine has taken the last one: with sizes asked for faster than that the engine can lose
    /// lines. On macOS and Linux the
    /// engine has taken the size when this call returns, and so it has with a newer ConPTY on Windows
    /// (see the [crate docs](crate)) once the console's first bytes have been read.
    pub fn resize(&self, cols: usize, rows: usize) -> (usize, usize) {
        let frame = match &self.target {
            Target::Frame(frame) => frame,
            Target::Raw(raw) => {
                let _asking = lock(&raw.asking);
                lock(&raw.waiting).push((cols, rows));
                self.tell_child((cols, rows));
                return (cols, rows);
            }
        };
        // The session stays locked until the pty has its size, so two resizes racing cannot leave
        // the engine at one size and the child told the other.
        let mut session = lock(&frame.session);
        let adopted = (
            cols.clamp(MIN_COLUMNS, MAX_COLUMNS),
            rows.clamp(1, MAX_ROWS),
        );
        let (_, held_rows) = grid_size(&session);
        // Which resizes wait for the repaint: `docs/map/territory/pty.md`.
        let on_the_last_row = on_the_last_row(&session);
        let waits = lock(&frame.deferred).take == TakeSize::AtRepaint
            && adopted.1 >= held_rows
            && (on_the_last_row || session.engine().cursor().visible);
        if waits && lock(&self.master).is_some() {
            let point = if on_the_last_row {
                PointSearch::repaint()
            } else {
                PointSearch::hide_or_repaint()
            };
            lock(&frame.deferred).defer(adopted, point);
            self.tell_child(adopted);
            return adopted;
        }
        let (adopted, _) = frame.resize(&mut session, cols, rows);
        self.tell_child(adopted);
        adopted
    }

    /// Resize the session only, and return the size the engine **adopted** as `(cols, rows)`. The
    /// pseudo-terminal keeps its size, so the child is not told; [`Pty::resize_child`] tells it
    /// later.
    ///
    /// This is the half of [`Pty::resize`] for a live drag: the screen reflows at every step, and
    /// the child hears the size once, when the consumer decides the drag has ended. Until then the
    /// engine and the child disagree on purpose: what the child writes meanwhile is laid out for
    /// its old size, and the engine answers the child's queries (a cursor position report, a mouse
    /// report) in its own.
    ///
    /// This half does not wait for a console's repaint as a Windows [`Pty::resize`] can, since
    /// the console is not being resized, so output arriving around a later [`Pty::resize_child`]
    /// can cost a row there ([#1104](https://github.com/kihyun1998/justerm/issues/1104)).
    ///
    /// The engine widens a too-narrow width as in [`Pty::resize`]. It takes the session's lock, so
    /// like `Pty::resize` it must not be called from an [`Options`] callback that runs under it. In
    /// [Raw mode](Pty::spawn_raw) there is no screen to resize apart from the child, so this does
    /// nothing and returns `None`.
    pub fn resize_screen(&self, cols: usize, rows: usize) -> Option<(usize, usize)> {
        match &self.target {
            Target::Frame(frame) => {
                let mut session = lock(&frame.session);
                let (adopted, changed) = frame.resize(&mut session, cols, rows);
                if changed {
                    self.screen_moved.store(true, Ordering::Relaxed);
                }
                Some(adopted)
            }
            Target::Raw(_) => None,
        }
    }

    /// Resize the pseudo-terminal to the size the engine holds now, or the one a Windows
    /// [`Pty::resize`] may have it about to take, and return that size as `(cols, rows)`. It takes no
    /// size, so the child is only ever told a size the engine adopted, after any number of
    /// [`Pty::resize_screen`]s.
    ///
    /// When [`Pty::resize_screen`] changed the screen's size and it came back to the size the child
    /// already has, the child is still signalled once on Unix, with a `SIGWINCH` to its foreground
    /// process group, so it redraws what the engine cut on the way. With no size changed since the
    /// last tell, it signals nothing. On Windows the child hears nothing either way: the built-in
    /// console sends its screen again, which restores what was cut, and a newer ConPTY (see the
    /// [crate docs](crate)) does not, so there it stays cut until the child writes it again.
    ///
    /// It takes the session's lock, so it must not be called from an [`Options`] callback that runs
    /// under it. After the child has exited there is no pseudo-terminal to resize, and the engine's size is still
    /// returned. In [Raw mode](Pty::spawn_raw) there is no engine size to tell, so this does
    /// nothing and returns `None`; [`Pty::resize`] resizes a Raw mode child.
    pub fn resize_child(&self) -> Option<(usize, usize)> {
        let frame = match &self.target {
            Target::Frame(frame) => frame,
            Target::Raw(_) => return None,
        };
        let session = lock(&frame.session);
        let waiting = lock(&frame.deferred).pending.map(|(size, _)| size);
        let size = waiting.unwrap_or_else(|| grid_size(&session));
        self.tell_child(size);
        Some(size)
    }

    /// Give the pseudo-terminal `size`, if it is still open, and on Unix send its foreground process
    /// group `SIGWINCH` when the screen moved since the child was last told and `size` is the one
    /// the pseudo-terminal already holds.
    fn tell_child(&self, (cols, rows): (usize, usize)) {
        let screen_moved = self.screen_moved.swap(false, Ordering::Relaxed);
        let master = lock(&self.master);
        let Some(master) = master.as_ref() else {
            return;
        };
        let size = pty_size(cols, rows);
        let unchanged = master
            .get_size()
            .is_ok_and(|held| (held.cols, held.rows) == (size.cols, size.rows));
        let _ = master.resize(size);
        #[cfg(unix)]
        if screen_moved
            && unchanged
            && let Some(group) = master.process_group_leader()
        {
            // SAFETY: `killpg` takes plain integers and touches no memory of ours.
            unsafe {
                libc::killpg(group, libc::SIGWINCH);
            }
        }
        #[cfg(not(unix))]
        let _ = (screen_moved, unchanged);
    }

    /// End the child.
    ///
    /// - On Unix it is sent `SIGHUP`, then `SIGKILL` if it is still alive a moment later.
    /// - On Windows it is terminated.
    ///
    /// Its exit is reported through `on_exit` like any other. Once the child has exited, this does
    /// nothing. In [Raw mode](Pty::spawn_raw) it also ends a [pause](Flow::Pause): reading goes on
    /// until the exit, since on macOS the child cannot finish exiting while its output is unread.
    ///
    /// On Windows only the child is terminated. A program it started that still uses the
    /// pseudo-terminal's console is told to close when that console closes after the exit, and any
    /// other goes on. [`Pty::terminate_tree`] can end those too.
    pub fn terminate(&self) {
        self.end_child(ChildState::kill);
    }

    /// End the child, and on Windows with [`Options::windows_job`] on, what it started too.
    ///
    /// - On Windows with the setting on, every process in the child's job is terminated; the setting
    ///   says which those are. That includes a program the user started from the shell and means to
    ///   keep.
    /// - With no job, and on macOS and Linux, this does what [`Pty::terminate`] does.
    ///
    /// When to use which is the consumer's choice. In everything else it is as `terminate`: the exit
    /// is reported through `on_exit`, a [pause](Flow::Pause) ends, and once the child has exited it
    /// does nothing, so what an exited child left running goes on.
    pub fn terminate_tree(&self) {
        self.end_child(ChildState::kill_tree);
    }

    fn end_child(&self, kill: impl FnOnce(&mut ChildState)) {
        if let Target::Raw(raw) = &self.target {
            raw.release(|state| state.draining = true);
        }
        let mut state = lock(&self.child);
        if !state.exited {
            kill(&mut state);
        }
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        self.terminate();
    }
}

fn pty_size(cols: usize, rows: usize) -> PtySize {
    PtySize {
        rows: u16::try_from(rows).unwrap_or(u16::MAX),
        cols: u16::try_from(cols).unwrap_or(u16::MAX),
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// Hand `bytes` to the writer thread. Returns `false` once the child has exited, or once the writer
/// thread has stopped (a failed write, or a panicking [`Encode`]).
fn write_back(input: &Input, bytes: &[u8]) -> bool {
    match lock(input).as_ref() {
        Some(tx) => bytes.is_empty() || tx.send(bytes.to_vec()).is_ok(),
        None => false,
    }
}

fn spawn_writer(
    mut writer: Box<dyn Write + Send>,
    rx: mpsc::Receiver<Vec<u8>>,
    mut encoder: Option<Box<dyn Encode>>,
) -> std::io::Result<()> {
    thread::Builder::new()
        .name("justerm-pty writer".into())
        .spawn(move || {
            // Ends when every sender is gone, which happens at exit; dropping the writer then closes
            // the child's input.
            for bytes in rx {
                let bytes = match encoder.as_mut() {
                    Some(encoder) => encoder.encode(&bytes),
                    None => bytes,
                };
                if writer
                    .write_all(&bytes)
                    .and_then(|()| writer.flush())
                    .is_err()
                {
                    break;
                }
            }
        })
        .map(drop)
}

/// What the pump can see of the reader thread.
#[derive(Default)]
struct Reading {
    /// The reader has reached the end of the output.
    eof: AtomicBool,
    /// The reader is inside a `read` call.
    in_read: AtomicBool,
    /// How many `read` calls have returned.
    reads: AtomicUsize,
    /// The error the reader stopped on. Set before `eof`.
    error: Mutex<Option<std::io::ErrorKind>>,
}

fn spawn_reader(
    mut startup: StartupWatch,
    mut decoder: Option<Box<dyn Decode>>,
    mut on_output: Option<OnOutput>,
    mut reader: Box<dyn Read + Send>,
    target: Target,
    input: Input,
    reading: Arc<Reading>,
) -> std::io::Result<()> {
    thread::Builder::new()
        .name("justerm-pty reader".into())
        .spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                reading.in_read.store(true, Ordering::Release);
                let read = reader.read(&mut buf);
                reading.in_read.store(false, Ordering::Release);
                reading.reads.fetch_add(1, Ordering::AcqRel);
                let n = match read {
                    Ok(0) => break,
                    Ok(n) => n,
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(e) => {
                        *lock(&reading.error) = Some(e.kind());
                        break;
                    }
                };
                let read = startup.take(&buf[..n]);
                if read.no_repaint {
                    target.take_sizes_at_once();
                }
                if let Some(reply) = read.reply {
                    write_back(&input, &reply);
                }
                if !decode_and_feed(&mut decoder, &target, &input, &mut on_output, &read.output) {
                    break;
                }
            }
            let held = startup.finish();
            decode_and_feed(&mut decoder, &target, &input, &mut on_output, &held);
            if let Some(tail) = decoder.as_mut().map(|d| d.finish()) {
                feed(&target, &input, &mut on_output, &tail);
            }
            reading.eof.store(true, Ordering::Release);
        })
        .map(drop)
}

/// Decode `bytes` (as read) and [`feed`] them. Returns what `feed` does.
fn decode_and_feed(
    decoder: &mut Option<Box<dyn Decode>>,
    target: &Target,
    input: &Input,
    on_output: &mut Option<OnOutput>,
    bytes: &[u8],
) -> bool {
    match decoder.as_mut() {
        Some(decoder) => feed(target, input, on_output, &decoder.decode(bytes)),
        None => feed(target, input, on_output, bytes),
    }
}

/// Hand `bytes` to the target, showing them to `on_output` first. Returns `false` once the target
/// has ended: output arriving after that goes nowhere, because nothing may follow `on_exit`. That
/// happens when a grandchild still holds a Unix pty open.
fn feed(target: &Target, input: &Input, on_output: &mut Option<OnOutput>, bytes: &[u8]) -> bool {
    match target {
        Target::Frame(frame) => feed_session(frame, input, on_output, bytes),
        Target::Raw(raw) => feed_raw(raw, on_output, bytes),
    }
}

fn feed_raw(raw: &Raw, on_output: &mut Option<OnOutput>, bytes: &[u8]) -> bool {
    let mut state = lock(&raw.state);
    if state.ended {
        return false;
    }
    if bytes.is_empty() {
        return true;
    }
    let (point, sizes_at_the_point) = {
        let mut waiting = lock(&raw.waiting);
        (waiting.find_point(bytes), waiting.sizes.len())
    };
    let Some(point) = point else {
        let due = lock(&raw.waiting).take_due(false);
        state.hand_over_sizes(due);
        drop(hand_over_output(raw, state, on_output, bytes));
        return true;
    };
    let (before, rest) = bytes.split_at(point);
    let mut state = hand_over_output(raw, state, on_output, before);
    if state.ended {
        return false;
    }
    let sizes = lock(&raw.waiting).take(sizes_at_the_point);
    state.hand_over_sizes(sizes);
    drop(hand_over_output(raw, state, on_output, rest));
    true
}

/// Hand `bytes` to the sink, then wait while it has paused reading — until a resume, or until
/// the child's exit releases the pause so the rest of the output can be drained.
fn hand_over_output<'a>(
    raw: &'a Raw,
    mut state: MutexGuard<'a, RawState>,
    on_output: &mut Option<OnOutput>,
    bytes: &[u8],
) -> MutexGuard<'a, RawState> {
    if bytes.is_empty() {
        return state;
    }
    if let Some(on_output) = on_output.as_mut() {
        on_output(bytes);
    }
    if state.sink.output(bytes) == Flow::Pause {
        state.paused = true;
    }
    while state.paused && !state.draining && !state.ended {
        state = raw
            .wake
            .wait(state)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
    }
    state
}

fn observe_and_feed(session: &mut Session, on_output: &mut Option<OnOutput>, bytes: &[u8]) {
    if bytes.is_empty() {
        return;
    }
    if let Some(on_output) = on_output.as_mut() {
        on_output(bytes);
    }
    session.feed(bytes);
}

/// Feed `bytes` and hand the replies they produced to the writer.
fn feed_session(
    frame: &Frame,
    input: &Input,
    on_output: &mut Option<OnOutput>,
    bytes: &[u8],
) -> bool {
    let mut session = lock(&frame.session);
    if session.is_ended() {
        return false;
    }
    if bytes.is_empty() {
        return true;
    }
    let mut rest = bytes;
    while let Some((at, point)) = frame.find_the_point(rest) {
        let (before, from_the_point) = rest.split_at(at);
        observe_and_feed(&mut session, on_output, before);
        rest = from_the_point;
        if point == CURSOR_HIDE && on_the_last_row(&session) {
            lock(&frame.deferred).point = PointSearch::repaint();
        } else {
            frame.take_deferred(&mut session);
        }
    }
    observe_and_feed(&mut session, on_output, rest);
    let replies = session.edit(|engine| engine.drain_replies());
    // Handed over while the session is still locked, so replies reach the writer in the order they
    // were drained. The send never blocks: the channel is unbounded.
    write_back(input, &replies);
    true
}

/// The pump thread's state.
struct Pump {
    target: Target,
    on_tick: Option<OnTick>,
    master: Master,
    /// The slave this process keeps open until the exit drain is done (macOS Raw mode only).
    held_slave: Option<Box<dyn SlavePty + Send>>,
    input: Input,
    child: Arc<Mutex<ChildState>>,
    reading: Arc<Reading>,
    period: Duration,
}

impl Pump {
    fn run(mut self, on_event: &mut impl FnMut(TermEvent), on_exit: impl FnOnce(Exit)) {
        let tick = self.period.min(EXIT_POLL);
        let mut next_pump = Instant::now() + self.period;
        let mut exit = loop {
            thread::sleep(tick);
            self.hand_over_due_resize();
            if Instant::now() >= next_pump {
                self.pump(on_event);
                next_pump = Instant::now() + self.period;
            }
            let mut state = lock(&self.child);
            if let Ok(Some(status)) = state.child.try_wait() {
                state.exited = true;
                break Exit::from(status);
            }
        };
        // Closing the pseudo-terminal lets a ConPTY flush and end its output pipe. The reader then
        // reaches EOF, instead of the drain waiting out its full bound.
        // A paused Raw reader is released before the pseudo-terminal closes.
        if let Target::Raw(raw) = &self.target {
            raw.release(|state| state.draining = true);
        }
        lock(&self.input).take();
        let master = lock(&self.master).take();
        drop(master);
        let deadline = Instant::now() + DRAIN_AFTER_EXIT;
        if let Some(slave) = self.held_slave.take() {
            self.wait_until_the_reader_is_idle(deadline);
            drop(slave);
        }
        while !self.reading.eof.load(Ordering::Acquire) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        exit.read_error = *lock(&self.reading.error);
        match &self.target {
            Target::Frame(frame) => {
                let pumped = {
                    let mut session = lock(&frame.session);
                    frame.take_deferred(&mut session);
                    let pumped = session.pump();
                    session.end();
                    pumped
                };
                let on_resized = lock(&frame.on_resized).take();
                drop(on_resized);
                pumped.events.into_iter().for_each(&mut *on_event);
            }
            Target::Raw(raw) => raw.end(),
        }
        on_exit(exit);
    }

    /// Wait, until `deadline` at most, for the reader to sit in a `read` that has not returned for
    /// [`READER_IDLE`]: everything already written has been read.
    fn wait_until_the_reader_is_idle(&self, deadline: Instant) {
        let mut seen = self.reading.reads.load(Ordering::Acquire);
        let mut since = Instant::now();
        while Instant::now() < deadline && !self.reading.eof.load(Ordering::Acquire) {
            thread::sleep(Duration::from_millis(2));
            let reads = self.reading.reads.load(Ordering::Acquire);
            if reads != seen || !self.reading.in_read.load(Ordering::Acquire) {
                seen = reads;
                since = Instant::now();
            } else if since.elapsed() >= READER_IDLE {
                return;
            }
        }
    }

    fn hand_over_due_resize(&self) {
        match &self.target {
            Target::Frame(frame) => {
                if lock(&frame.deferred).overdue() {
                    let mut session = lock(&frame.session);
                    if lock(&frame.deferred).overdue() {
                        frame.take_deferred(&mut session);
                    }
                }
            }
            Target::Raw(raw) => raw.hand_over_due_sizes(),
        }
    }

    fn pump(&mut self, on_event: &mut impl FnMut(TermEvent)) {
        let session = match &self.target {
            Target::Frame(frame) => &frame.session,
            Target::Raw(_) => {
                if let Some(on_tick) = self.on_tick.as_mut() {
                    on_tick(None);
                }
                return;
            }
        };
        let pumped = {
            let mut session = lock(session);
            if let Some(on_tick) = self.on_tick.as_mut() {
                on_tick(Some(&session));
            }
            let pumped = session.pump();
            // Under the same lock as the reader's hand-over, so drain order is hand-over order.
            write_back(&self.input, &pumped.replies);
            pumped
        };
        pumped.events.into_iter().for_each(on_event);
    }
}

/// The cursor-position query a ConPTY sends before it runs the child.
const STARTUP_QUERY: &[u8] = b"\x1b[6n";

/// The longest DEC private mode setting [`StartupWatch`] keeps while it is incomplete.
const MAX_MODE_SETTING: usize = 32;

/// How a DEC private mode setting (`ESC [ ? Pm h` / `l`) starts.
const MODE_SETTING_LEAD: &[u8] = b"\x1b[?";

/// The device-attributes query a console that sends no repaint after a resize asks right after
/// [`STARTUP_QUERY`]: `docs/map/territory/pty.md`.
const ATTRIBUTES_QUERY: &[u8] = b"\x1b[c";

/// A console's window shown and hidden.
const WINDOW_VISIBILITY: [&[u8]; 2] = [b"\x1b[1t", b"\x1b[2t"];

/// Reads the start of a pseudo-terminal's output for what its console asks before the child runs.
/// DEC private mode settings (`ESC[?…h`, `ESC[?…l`) and [`WINDOW_VISIBILITY`] may come first;
/// anything else ends the watch.
struct StartupWatch {
    awaited: Awaited,
    /// The answer to [`STARTUP_QUERY`], which is then withheld from the output. `None` hands the
    /// output on as read.
    reply: Option<Vec<u8>>,
    unfinished: Vec<u8>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Awaited {
    Query,
    Attributes(usize),
    Nothing,
}

struct StartupRead<'a> {
    reply: Option<Vec<u8>>,
    no_repaint: bool,
    output: Cow<'a, [u8]>,
}

/// What the start of some output is, to [`StartupWatch`].
#[derive(Debug, PartialEq)]
enum Lead {
    /// The query.
    Query,
    /// This many bytes of a whole sequence that may come ahead of the query.
    Ahead(usize),
    /// Possibly the query or a sequence ahead of it, not yet complete.
    Incomplete,
    /// None of these.
    Other,
}

fn lead(bytes: &[u8]) -> Lead {
    if bytes.starts_with(STARTUP_QUERY) {
        return Lead::Query;
    }
    if let Some(window) = WINDOW_VISIBILITY.iter().find(|w| bytes.starts_with(w)) {
        return Lead::Ahead(window.len());
    }
    if STARTUP_QUERY.starts_with(bytes) || WINDOW_VISIBILITY.iter().any(|w| w.starts_with(bytes)) {
        return Lead::Incomplete;
    }
    let Some(params) = bytes.strip_prefix(MODE_SETTING_LEAD) else {
        return if MODE_SETTING_LEAD.starts_with(bytes) {
            Lead::Incomplete
        } else {
            Lead::Other
        };
    };
    match params
        .iter()
        .position(|b| !(b.is_ascii_digit() || *b == b';'))
    {
        Some(i) if i > 0 && matches!(params[i], b'h' | b'l') => {
            Lead::Ahead(MODE_SETTING_LEAD.len() + i + 1)
        }
        Some(_) => Lead::Other,
        None if bytes.len() < MAX_MODE_SETTING => Lead::Incomplete,
        None => Lead::Other,
    }
}

impl StartupWatch {
    fn new(reply: Option<Vec<u8>>) -> Self {
        StartupWatch {
            awaited: Awaited::Query,
            reply,
            unfinished: Vec::new(),
        }
    }

    fn over() -> Self {
        StartupWatch {
            awaited: Awaited::Nothing,
            ..StartupWatch::new(None)
        }
    }

    fn take<'a>(&mut self, bytes: &'a [u8]) -> StartupRead<'a> {
        let mut read = StartupRead {
            reply: None,
            no_repaint: false,
            output: Cow::Borrowed(bytes),
        };
        match self.awaited {
            Awaited::Query => {}
            Awaited::Attributes(matched) => {
                read.no_repaint = self.completes_attributes(matched, bytes);
                return read;
            }
            Awaited::Nothing => return read,
        }
        let withholds = self.reply.is_some();
        let mut seen = std::mem::take(&mut self.unfinished);
        seen.extend_from_slice(bytes);
        let mut at = 0;
        let found = loop {
            match lead(&seen[at..]) {
                Lead::Ahead(len) => at += len,
                found => break found,
            }
        };
        match found {
            Lead::Query => {
                let after = at + STARTUP_QUERY.len();
                read.no_repaint = self.completes_attributes(0, &seen[after..]);
                read.reply = self.reply.take();
                seen.drain(at..after);
            }
            Lead::Incomplete => self.unfinished = seen.split_off(at),
            _ => self.awaited = Awaited::Nothing,
        }
        if withholds {
            read.output = Cow::Owned(seen);
        }
        read
    }

    fn completes_attributes(&mut self, matched: usize, bytes: &[u8]) -> bool {
        let wanted = &ATTRIBUTES_QUERY[matched..];
        let complete = bytes.starts_with(wanted);
        self.awaited = if !complete && wanted.starts_with(bytes) {
            Awaited::Attributes(matched + bytes.len())
        } else {
            Awaited::Nothing
        };
        complete
    }

    fn finish(&mut self) -> Vec<u8> {
        self.awaited = Awaited::Nothing;
        let unfinished = std::mem::take(&mut self.unfinished);
        match self.reply.take() {
            Some(_) => unfinished,
            None => Vec::new(),
        }
    }
}

/// The 1-based cursor-position report for `cursor`, clamped to `size`.
fn cursor_report(cursor: CursorPosition, size: PtySize) -> Vec<u8> {
    let row = cursor.row.min(size.rows.saturating_sub(1)) + 1;
    let col = cursor.col.min(size.cols.saturating_sub(1)) + 1;
    format!("\x1b[{row};{col}R").into_bytes()
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `portable-pty` reports errors through `anyhow`. Where the error wraps a `std::io::Error`, return
/// that one, so its kind survives.
fn io_error(e: anyhow::Error) -> std::io::Error {
    match e.downcast::<std::io::Error>() {
        Ok(io) => io,
        Err(other) => std::io::Error::other(other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Weak;

    use justerm_core::Engine;

    use super::*;

    fn watching() -> StartupWatch {
        StartupWatch::new(Some(b"\x1b[1;1R".to_vec()))
    }

    fn taken(watch: &mut StartupWatch, bytes: &[u8]) -> (Option<Vec<u8>>, Vec<u8>) {
        let read = watch.take(bytes);
        (read.reply, read.output.into_owned())
    }

    #[test]
    fn a_repaint_start_is_found_where_it_begins() {
        let mut search = PointSearch::repaint();
        assert_eq!(search.find(b"\n\x1b[Hrest").map(|(at, _)| at), Some(1));
        let mut search = PointSearch::repaint();
        assert_eq!(
            search.find(b"\x1b[30;1H\n\x1b[H").map(|(at, _)| at),
            Some(8)
        );
        let mut search = PointSearch::repaint();
        assert_eq!(
            search.find(b"plain \x1b[K\x1b[2J text").map(|(at, _)| at),
            None
        );
    }

    #[test]
    fn a_repaint_start_split_across_reads_is_still_found() {
        for split in 1..3 {
            let bytes = b"\x1b[H";
            let mut search = PointSearch::repaint();
            assert_eq!(
                search.find(&bytes[..split]).map(|(at, _)| at),
                None,
                "split {split}"
            );
            assert_eq!(
                search.find(&bytes[split..]).map(|(at, _)| at),
                Some(0),
                "split {split}"
            );
        }
    }

    #[test]
    fn a_broken_repaint_start_is_not_found_across_reads() {
        let mut search = PointSearch::repaint();
        assert_eq!(search.find(b"\x1b[").map(|(at, _)| at), None);
        assert_eq!(search.find(b"K\x1b[H").map(|(at, _)| at), Some(1));
        let mut search = PointSearch::repaint();
        assert_eq!(search.find(b"\x1b").map(|(at, _)| at), None);
        assert_eq!(search.find(b"[2H").map(|(at, _)| at), None);
        let mut search = PointSearch::repaint();
        assert_eq!(search.find(b"\x1b\x1b[H").map(|(at, _)| at), Some(1));
    }

    fn waiting(take: TakeSize) -> WaitingSizes {
        let mut waiting = WaitingSizes::new(take);
        waiting.push((100, 30));
        waiting
    }

    #[test]
    fn a_raw_size_is_taken_at_the_cursor_hide_or_the_cursor_home() {
        let find = |bytes: &[u8]| waiting(TakeSize::AtRepaint).find_point(bytes);
        assert_eq!(
            find(b"old\r\x1b[8;30;100t\x1b[?25l\x1b[30;1H\n\x1b[Hrow"),
            Some(15),
            "the hide comes before the owed scroll and the repaint"
        );
        assert_eq!(find(b"old\r\x1b[30;1H\n\x1b[Hrow"), Some(12));
        assert_eq!(find(b"old\x1b[Hrow\x1b[?25l"), Some(3));
        assert_eq!(find(b"plain \x1b[K\x1b[2J\x1b[?25h\x1b[?2l text"), None);
    }

    #[test]
    fn a_raw_size_point_split_across_reads_is_still_found() {
        for point in [&b"\x1b[?25l"[..], b"\x1b[H"] {
            for split in 1..point.len() {
                let mut waiting = waiting(TakeSize::AtRepaint);
                let first = [b"old", &point[..split]].concat();
                assert_eq!(waiting.find_point(&first), None, "{point:?} at {split}");
                assert_eq!(
                    waiting.find_point(&point[split..]),
                    Some(0),
                    "{point:?} at {split}"
                );
            }
        }
    }

    #[test]
    fn a_broken_raw_size_point_is_not_found_across_reads() {
        let mut waiting = waiting(TakeSize::AtRepaint);
        assert_eq!(waiting.find_point(b"\x1b[?2"), None);
        assert_eq!(waiting.find_point(b"5h"), None);
        assert_eq!(waiting.find_point(b"\x1b[?25"), None);
        assert_eq!(waiting.find_point(b"\x1b[?25l"), Some(0));
    }

    #[test]
    fn only_output_after_the_request_is_searched_for_the_raw_size_point() {
        let mut waiting = WaitingSizes::new(TakeSize::AtRepaint);
        assert_eq!(waiting.find_point(b"\x1b[Hrow\x1b[?2"), None);
        waiting.push((100, 30));
        assert_eq!(waiting.find_point(b"5l"), None);
        assert_eq!(waiting.find_point(b"row\x1b[?2"), None);
        assert_eq!(waiting.take(1), [(100, 30)]);
        waiting.push((90, 20));
        assert_eq!(waiting.find_point(b"5l"), None);
        assert_eq!(waiting.find_point(b"row\x1b[H"), Some(3));
    }

    #[test]
    fn a_size_asked_for_after_the_end_is_not_kept() {
        let mut waiting = waiting(TakeSize::AtOnce);
        assert_eq!(waiting.close(), [(100, 30)]);
        waiting.push((90, 20));
        assert_eq!(waiting.take_due(false), []);
    }

    #[test]
    fn a_leading_query_is_answered_and_withheld() {
        let mut q = watching();
        let (reply, pass) = taken(&mut q, b"\x1b[6n\x1b[?25hhello");
        assert_eq!(reply.as_deref(), Some(&b"\x1b[1;1R"[..]));
        assert_eq!(&*pass, b"\x1b[?25hhello");
        let (reply, pass) = taken(&mut q, b"\x1b[6n");
        assert_eq!(reply, None, "only the first query is the pty's");
        assert_eq!(&*pass, b"\x1b[6n");
    }

    #[test]
    fn a_query_split_across_reads_is_still_recognised() {
        for split in 1..4 {
            let mut q = watching();
            let (reply, pass) = taken(&mut q, &b"\x1b[6n"[..split]);
            assert_eq!(reply, None);
            assert!(pass.is_empty(), "split {split}: a partial query is held");
            let mut rest = b"\x1b[6n"[split..].to_vec();
            rest.extend_from_slice(b"after");
            let (reply, pass) = taken(&mut q, &rest);
            assert!(reply.is_some(), "split {split}");
            assert_eq!(&*pass, b"after", "split {split}");
        }
    }

    #[test]
    fn output_that_does_not_start_with_the_query_passes_untouched() {
        let mut q = watching();
        let (reply, pass) = taken(&mut q, b"hi\x1b[6n");
        assert_eq!(reply, None);
        assert_eq!(&*pass, b"hi\x1b[6n");
        let (reply, pass) = taken(&mut q, b"\x1b[6n");
        assert_eq!(reply, None, "watching ends with the first byte handed on");
        assert_eq!(&*pass, b"\x1b[6n");
    }

    #[test]
    fn private_mode_settings_ahead_of_the_query_pass_and_watching_goes_on() {
        let mut q = watching();
        let (reply, pass) = taken(&mut q, b"\x1b[?9001h\x1b[?1004h\x1b[6nhello");
        assert!(reply.is_some());
        assert_eq!(&*pass, b"\x1b[?9001h\x1b[?1004hhello");
    }

    #[test]
    fn a_window_shown_or_hidden_ahead_of_the_query_passes_and_watching_goes_on() {
        for window in [&b"\x1b[1t"[..], b"\x1b[2t"] {
            let mut q = watching();
            let (reply, pass) = taken(&mut q, window);
            assert_eq!(reply, None);
            assert_eq!(pass, window);
            let (reply, pass) = taken(&mut q, b"\x1b[6n\x1b[c\x1b[?1004h\x1b[?9001h");
            assert_eq!(reply.as_deref(), Some(&b"\x1b[1;1R"[..]));
            assert_eq!(pass, b"\x1b[c\x1b[?1004h\x1b[?9001h");
        }
    }

    #[test]
    fn a_window_sequence_split_ahead_of_the_query_is_held_until_it_completes() {
        for split in 1..4 {
            let mut q = watching();
            let (reply, pass) = taken(&mut q, &b"\x1b[1t"[..split]);
            assert_eq!((reply, &*pass), (None, &b""[..]), "split {split}");
            let rest = [&b"\x1b[1t"[split..], b"\x1b[6nafter"].concat();
            let (reply, pass) = taken(&mut q, &rest);
            assert!(reply.is_some(), "split {split}");
            assert_eq!(pass, b"\x1b[1tafter", "split {split}");
        }
    }

    #[test]
    fn any_other_window_sequence_ends_watching() {
        let mut q = watching();
        let (reply, pass) = taken(&mut q, b"\x1b[8;24;80t\x1b[6n");
        assert_eq!(reply, None);
        assert_eq!(pass, b"\x1b[8;24;80t\x1b[6n");
    }

    #[test]
    fn a_mode_setting_split_across_reads_is_held_until_it_completes() {
        let mut q = watching();
        let (reply, pass) = taken(&mut q, b"\x1b[?9001h\x1b[?10");
        assert_eq!(reply, None);
        assert_eq!(&*pass, b"\x1b[?9001h");
        let (reply, pass) = taken(&mut q, b"04h\x1b[6");
        assert_eq!(reply, None);
        assert_eq!(&*pass, b"\x1b[?1004h");
        let (reply, pass) = taken(&mut q, b"n");
        assert!(reply.is_some());
        assert!(pass.is_empty());
    }

    #[test]
    fn any_other_sequence_ahead_of_the_query_ends_watching() {
        let mut q = watching();
        let (reply, pass) = taken(&mut q, b"\x1b[?25h\x1b[31m\x1b[6n");
        assert_eq!(reply, None);
        assert_eq!(&*pass, b"\x1b[?25h\x1b[31m\x1b[6n");
        let mut q = watching();
        let (reply, pass) = taken(&mut q, b"\x1b[?6n\x1b[6n");
        assert_eq!(reply, None, "a private query is not a mode setting");
        assert_eq!(&*pass, b"\x1b[?6n\x1b[6n");
    }

    #[test]
    fn an_unterminated_mode_setting_is_not_held_forever() {
        let mut q = watching();
        let mut long = b"\x1b[?".to_vec();
        long.extend(std::iter::repeat_n(b'1', 64));
        let (reply, pass) = taken(&mut q, &long);
        assert_eq!(reply, None);
        assert_eq!(&*pass, &long[..]);
    }

    #[test]
    fn a_held_prefix_that_turns_out_not_to_be_the_query_is_handed_on_whole() {
        let mut q = watching();
        assert!(taken(&mut q, b"\x1b[").1.is_empty());
        let (reply, pass) = taken(&mut q, b"31mred");
        assert_eq!(reply, None);
        assert_eq!(&*pass, b"\x1b[31mred");
    }

    #[test]
    fn a_held_prefix_is_handed_on_at_the_end() {
        let mut q = watching();
        assert!(taken(&mut q, b"\x1b[6").1.is_empty());
        assert_eq!(q.finish(), b"\x1b[6");
        assert!(q.finish().is_empty());
    }

    #[test]
    fn a_start_handed_on_as_read_is_not_handed_on_again_at_the_end() {
        let mut watch = StartupWatch::new(None);
        assert_eq!(*watch.take(b"\x1b[6").output, *b"\x1b[6");
        assert!(watch.finish().is_empty());
    }

    #[test]
    fn an_ended_watch_answers_nothing() {
        let mut q = StartupWatch::over();
        let (reply, pass) = taken(&mut q, b"\x1b[6n");
        assert_eq!(reply, None);
        assert_eq!(&*pass, b"\x1b[6n");
    }

    fn sends_no_repaint(reads: &[&[u8]]) -> bool {
        let [withheld, passed] = [Some(b"\x1b[1;1R".to_vec()), None].map(|reply| {
            let passes = reply.is_none();
            let mut watch = StartupWatch::new(reply);
            let shown = reads.iter().map(|read| {
                let taken = watch.take(read);
                assert!(!passes || *taken.output == **read, "{read:?}");
                taken.no_repaint
            });
            let shown = shown.filter(|no_repaint| *no_repaint).count();
            assert!(!passes || watch.finish().is_empty());
            assert!(shown <= 1, "{reads:?}");
            shown == 1
        });
        assert_eq!(withheld, passed, "{reads:?}");
        withheld
    }

    const NEWER_CONSOLE: &str = "\x1b[1t\x1b[6n\x1b[c\x1b[?1004h\x1b[?9001h";

    #[test]
    fn a_console_that_asks_for_attributes_right_after_the_query_sends_no_repaint() {
        let newer = NEWER_CONSOLE.as_bytes();
        assert!(sends_no_repaint(&[newer]));
        for split in 1..newer.len() {
            let (first, rest) = newer.split_at(split);
            assert!(sends_no_repaint(&[first, rest]), "split {split}");
        }
        let bytes: Vec<&[u8]> = newer.chunks(1).collect();
        assert!(sends_no_repaint(&bytes));
        assert!(sends_no_repaint(&[b"\x1b[6n\x1b[c"]));
    }

    #[test]
    fn a_console_that_does_not_ask_for_attributes_there_is_taken_to_repaint() {
        let built_in: [&[&[u8]]; 3] = [
            &[
                b"\x1b[6n",
                b"\x1b[?9001h\x1b[?1004h",
                b"\x1b[m\x1b]0;a.exe\x07\x1b[?25h",
            ],
            &[b"\x1b[?9001h\x1b[?1004h", b"\x1b[6n", b"\x1b[m"],
            &[b"\x1b[6n\x1b[?9001h\x1b[?1004h\x1b[c"],
        ];
        for reads in built_in {
            assert!(!sends_no_repaint(reads), "{reads:?}");
        }
        for reads in [
            &[&b"\x1b[c"[..], b"\x1b[6n\x1b[c"][..],
            &[b"\x1b[6n", b"hello\x1b[c"],
            &[b"\x1b[6n", b"hello", b"\x1b[c"],
            &[b"hello\x1b[6n\x1b[c"],
            &[b"\x1b[6n\x1b[", b"\x1b[c"],
            &[b"\x1b[6n\x1b[>c"],
            &[b"\x1b[6n"],
        ] {
            assert!(!sends_no_repaint(reads), "{reads:?}");
        }
    }

    /// Passes the pty's reads through until the output has carried [`MARK`], then answers the next
    /// read with `then` instead of reading, and sets `injected`.
    struct FailAfterMark {
        inner: Box<dyn Read + Send>,
        seen: Vec<u8>,
        then: Option<std::io::ErrorKind>,
        injected: Arc<AtomicBool>,
    }

    const MARK: &[u8] = b"READ-ERROR-MARK";

    impl Read for FailAfterMark {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.seen.windows(MARK.len()).any(|w| w == MARK)
                && let Some(kind) = self.then.take()
            {
                self.injected.store(true, Ordering::Release);
                return Err(kind.into());
            }
            let n = self.inner.read(buf)?;
            self.seen.extend_from_slice(&buf[..n]);
            Ok(n)
        }
    }

    fn print_mark() -> Command {
        let mark = String::from_utf8(MARK.to_vec()).unwrap();
        if cfg!(windows) {
            Command::new("cmd.exe")
                .arg("/c")
                .arg(format!("echo {mark}"))
        } else {
            Command::new("sh").arg("-c").arg(format!("echo {mark}"))
        }
    }

    /// Run [`print_mark`] with its reader failing with `then` after the mark, in Frame mode or
    /// Raw mode, and return its exit.
    fn exit_after(then: std::io::ErrorKind, raw: bool) -> Exit {
        struct Discard;
        impl RawSink for Discard {
            fn output(&mut self, _: &[u8]) -> Flow {
                Flow::Continue
            }
        }
        let target = if raw {
            Target::Raw(Arc::new(Raw::new(Box::new(Discard), TakeSize::here())))
        } else {
            Target::Frame(Arc::new(Frame::new(
                Session::new(Engine::new(80, 24)),
                TakeSize::here(),
                None,
            )))
        };
        let (tx, rx) = mpsc::channel();
        let injected = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&injected);
        let _pty = start_with(
            print_mark(),
            pty_size(80, 24),
            target,
            Options::default(),
            move |inner| {
                Box::new(FailAfterMark {
                    inner,
                    seen: Vec::new(),
                    then: Some(then),
                    injected: flag,
                })
            },
            |_| {},
            move |exit| {
                let _ = tx.send(exit);
            },
        )
        .expect("spawn");
        let exit = rx
            .recv_timeout(Duration::from_secs(20))
            .expect("the child exits");
        assert!(
            rx.recv_timeout(Duration::from_millis(200)).is_err(),
            "the exit is reported once"
        );
        assert!(
            injected.load(Ordering::Acquire),
            "the read after the mark answered {then:?}"
        );
        exit
    }

    #[test]
    fn a_failed_read_is_reported_on_the_exit() {
        for raw in [false, true] {
            let exit = exit_after(std::io::ErrorKind::ConnectionReset, raw);
            assert_eq!(
                exit.read_error,
                Some(std::io::ErrorKind::ConnectionReset),
                "raw: {raw}"
            );
        }
    }

    #[test]
    fn an_interrupted_read_is_retried_not_reported() {
        for raw in [false, true] {
            let exit = exit_after(std::io::ErrorKind::Interrupted, raw);
            assert_eq!(exit.read_error, None, "raw: {raw}");
        }
    }

    #[derive(Debug, Clone, PartialEq)]
    enum Heard {
        Output(String),
        Size(usize, usize),
        Exit,
    }

    #[derive(Clone, Default)]
    struct Listener {
        heard: Arc<Mutex<Vec<Heard>>>,
        pause_on: Option<&'static str>,
        panic_on: Option<&'static str>,
        busy: Arc<Mutex<()>>,
    }

    impl Listener {
        fn pausing_on(chunk: &'static str) -> Self {
            Listener {
                pause_on: Some(chunk),
                ..Listener::default()
            }
        }

        fn heard(&self) -> Vec<Heard> {
            lock(&self.heard).clone()
        }

        fn wait_until(&self, done: impl Fn(&[Heard]) -> bool) -> bool {
            let start = Instant::now();
            while !done(&self.heard()) && start.elapsed() < Duration::from_secs(5) {
                thread::sleep(Duration::from_millis(2));
            }
            done(&self.heard())
        }

        fn hears(&self, wanted: &[Heard]) {
            self.wait_until(|heard| heard == wanted);
            assert_eq!(self.heard(), wanted);
        }
    }

    impl RawSink for Listener {
        fn output(&mut self, bytes: &[u8]) -> Flow {
            let text = String::from_utf8_lossy(bytes).into_owned();
            let pause = self.pause_on == Some(text.as_str());
            let panics = self.panic_on == Some(text.as_str());
            lock(&self.heard).push(Heard::Output(text));
            drop(lock(&self.busy));
            assert!(!panics, "the sink was told to panic");
            if pause { Flow::Pause } else { Flow::Continue }
        }

        fn resized(&mut self, cols: usize, rows: usize) {
            lock(&self.heard).push(Heard::Size(cols, rows));
        }
    }

    struct Script {
        chunks: mpsc::Receiver<&'static str>,
        inner: Box<dyn Read + Send>,
    }

    impl Read for Script {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            match self.chunks.recv() {
                Ok(chunk) => {
                    buf[..chunk.len()].copy_from_slice(chunk.as_bytes());
                    Ok(chunk.len())
                }
                Err(_) => self.inner.read(buf),
            }
        }
    }

    const TO_THE_LAST_ROW: &str = "\x1b[24;1H";

    fn output(text: &str) -> Heard {
        Heard::Output(text.to_owned())
    }

    fn scripted(
        sink: &Listener,
        take: TakeSize,
        options: Options,
    ) -> (Pty, mpsc::Sender<&'static str>) {
        let raw = Raw::new(Box::new(sink.clone()), take);
        scripted_into(Target::Raw(Arc::new(raw)), sink, options)
    }

    fn frame_into(listener: &Listener, take: TakeSize, engine: Engine) -> (Target, Options) {
        let on_resized: OnResized = Box::new({
            let mut listener = listener.clone();
            move |cols, rows| listener.resized(cols, rows)
        });
        let options = Options {
            on_output: Some(Box::new({
                let mut listener = listener.clone();
                move |bytes| {
                    listener.output(bytes);
                }
            })),
            ..Options::default()
        };
        let frame = Frame::new(Session::new(engine), take, Some(on_resized));
        (Target::Frame(Arc::new(frame)), options)
    }

    fn scripted_frame(listener: &Listener, take: TakeSize) -> (Pty, mpsc::Sender<&'static str>) {
        let (target, options) = frame_into(listener, take, Engine::new(80, 24));
        let (pty, chunks) = scripted_into(target, listener, options);
        chunks.send(TO_THE_LAST_ROW).unwrap();
        listener.hears(&[output(TO_THE_LAST_ROW)]);
        lock(&listener.heard).clear();
        (pty, chunks)
    }

    fn scripted_into(
        target: Target,
        sink: &Listener,
        options: Options,
    ) -> (Pty, mpsc::Sender<&'static str>) {
        let (pty, chunks) = scripted_from_the_first_read(target, sink, options);
        chunks.send("start").unwrap();
        sink.hears(&[output("start")]);
        lock(&sink.heard).clear();
        (pty, chunks)
    }

    fn scripted_from_the_first_read(
        target: Target,
        sink: &Listener,
        options: Options,
    ) -> (Pty, mpsc::Sender<&'static str>) {
        let (chunks, script) = mpsc::channel();
        let heard = Arc::clone(&sink.heard);
        let pty = start_with(
            Command::new(if cfg!(windows) { "cmd.exe" } else { "cat" }),
            pty_size(80, 24),
            target,
            options,
            move |inner| {
                Box::new(Script {
                    chunks: script,
                    inner,
                })
            },
            |_| {},
            move |_| lock(&heard).push(Heard::Exit),
        )
        .expect("spawn");
        (pty, chunks)
    }

    #[test]
    fn a_raw_size_is_handed_over_between_the_output_before_the_point_and_the_rest() {
        let sink = Listener::default();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let options = Options {
            on_output: Some(Box::new({
                let seen = Arc::clone(&seen);
                move |bytes| lock(&seen).push(String::from_utf8_lossy(bytes).into_owned())
            })),
            ..Options::default()
        };
        let (pty, chunks) = scripted(&sink, TakeSize::AtRepaint, options);
        assert_eq!(pty.resize(100, 30), (100, 30));
        assert_eq!(pty.resize(90, 20), (90, 20));
        chunks.send("before").unwrap();
        chunks.send("old\x1b[?25l\n\x1b[Hnew").unwrap();
        chunks.send("\x1b[Hafter").unwrap();
        sink.hears(&[
            output("before"),
            output("old"),
            Heard::Size(100, 30),
            Heard::Size(90, 20),
            output("\x1b[?25l\n\x1b[Hnew"),
            output("\x1b[Hafter"),
        ]);
        assert_eq!(
            *lock(&seen),
            [
                "start",
                "before",
                "old",
                "\x1b[?25l\n\x1b[Hnew",
                "\x1b[Hafter"
            ]
        );
    }

    #[test]
    fn a_point_at_the_start_of_a_read_hands_no_empty_output_over() {
        let sink = Listener::default();
        let (pty, chunks) = scripted(&sink, TakeSize::AtRepaint, Options::default());
        pty.resize(100, 30);
        chunks.send("\x1b[Hnew").unwrap();
        sink.hears(&[Heard::Size(100, 30), output("\x1b[Hnew")]);
    }

    #[test]
    fn a_pause_answered_just_before_the_point_holds_the_size_and_the_rest() {
        let sink = Listener::pausing_on("old");
        let (pty, chunks) = scripted(&sink, TakeSize::AtRepaint, Options::default());
        pty.resize(100, 30);
        chunks.send("old\x1b[Hnew").unwrap();
        sink.hears(&[output("old")]);
        thread::sleep(REPAINT_WAIT + Duration::from_millis(200));
        assert_eq!(sink.heard(), [output("old")]);
        pty.resize(90, 20);
        pty.resume();
        chunks.send("\x1b[Hnewer").unwrap();
        sink.hears(&[
            output("old"),
            Heard::Size(100, 30),
            output("\x1b[Hnew"),
            Heard::Size(90, 20),
            output("\x1b[Hnewer"),
        ]);
    }

    #[test]
    fn a_raw_size_no_repaint_answers_arrives_within_the_bound() {
        let sink = Listener::default();
        let (pty, chunks) = scripted(&sink, TakeSize::AtRepaint, Options::default());
        let asked = Instant::now();
        pty.resize(100, 30);
        chunks.send("plain").unwrap();
        sink.hears(&[output("plain"), Heard::Size(100, 30)]);
        let waited = asked.elapsed();
        assert!(waited >= REPAINT_WAIT, "{waited:?}");
        assert!(waited < REPAINT_WAIT * 2, "{waited:?}");
    }

    #[test]
    fn a_pause_does_not_use_up_the_bound() {
        let sink = Listener::pausing_on("old");
        let (pty, chunks) = scripted(&sink, TakeSize::AtRepaint, Options::default());
        chunks.send("old").unwrap();
        sink.hears(&[output("old")]);
        pty.resize(100, 30);
        thread::sleep(REPAINT_WAIT + Duration::from_millis(200));
        assert_eq!(sink.heard(), [output("old")]);
        pty.resume();
        thread::sleep(REPAINT_WAIT / 2);
        assert_eq!(sink.heard(), [output("old")]);
        chunks.send("\x1b[Hnew").unwrap();
        sink.hears(&[output("old"), Heard::Size(100, 30), output("\x1b[Hnew")]);
    }

    #[test]
    fn a_resume_with_no_pause_does_not_extend_the_bound() {
        let sink = Listener::default();
        let (pty, _chunks) = scripted(&sink, TakeSize::AtRepaint, Options::default());
        pty.resize(100, 30);
        let asked = Instant::now();
        while asked.elapsed() < REPAINT_WAIT * 2 {
            pty.resume();
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(sink.heard(), [Heard::Size(100, 30)]);
    }

    #[test]
    fn a_raw_size_waiting_at_the_exit_arrives_before_it_and_none_after() {
        let sink = Listener::default();
        let (pty, chunks) = scripted(&sink, TakeSize::AtRepaint, Options::default());
        pty.resize(100, 30);
        pty.terminate();
        chunks.send("last").unwrap();
        sink.hears(&[output("last"), Heard::Size(100, 30), Heard::Exit]);
        assert_eq!(pty.resize(90, 20), (90, 20));
        thread::sleep(REPAINT_WAIT + Duration::from_millis(200));
        assert_eq!(
            sink.heard(),
            [output("last"), Heard::Size(100, 30), Heard::Exit]
        );
    }

    #[test]
    fn without_a_repaint_to_wait_for_a_raw_size_arrives_at_once() {
        let sink = Listener::pausing_on("old");
        let options = Options {
            pump_every: Duration::from_secs(3600),
            ..Options::default()
        };
        let (pty, chunks) = scripted(&sink, TakeSize::AtOnce, options);
        let asked = Instant::now();
        pty.resize(100, 30);
        pty.resize(90, 20);
        sink.hears(&[Heard::Size(100, 30), Heard::Size(90, 20)]);
        assert!(asked.elapsed() < REPAINT_WAIT, "{:?}", asked.elapsed());
        lock(&sink.heard).clear();
        chunks.send("old").unwrap();
        sink.hears(&[output("old")]);
        pty.resize(70, 10);
        sink.hears(&[output("old"), Heard::Size(70, 10)]);
    }

    #[test]
    fn without_a_repaint_to_wait_for_a_raw_size_arrives_before_the_next_output() {
        let options = Options {
            pump_every: Duration::from_secs(3600),
            ..Options::default()
        };
        let sink = Listener::default();
        let (pty, chunks) = scripted(&sink, TakeSize::AtOnce, options);
        for _ in 0..10 {
            pty.resize(100, 30);
            chunks.send("old\x1b[Hnew").unwrap();
            sink.hears(&[Heard::Size(100, 30), output("old\x1b[Hnew")]);
            lock(&sink.heard).clear();
        }
    }

    #[test]
    fn a_sink_busy_in_its_output_does_not_hold_the_tick_while_a_size_waits() {
        let sink = Listener::default();
        let ticks = Arc::new(AtomicUsize::new(0));
        let options = Options {
            on_tick: Some(Box::new({
                let ticks = Arc::clone(&ticks);
                move |_| {
                    ticks.fetch_add(1, Ordering::SeqCst);
                }
            })),
            ..Options::default()
        };
        let (pty, chunks) = scripted(&sink, TakeSize::AtOnce, options);
        let busy = lock(&sink.busy);
        chunks.send("slow").unwrap();
        sink.hears(&[output("slow")]);
        pty.resize(100, 30);
        thread::sleep(Duration::from_millis(100));
        let before = ticks.load(Ordering::SeqCst);
        thread::sleep(Duration::from_millis(300));
        assert!(ticks.load(Ordering::SeqCst) > before);
        drop(busy);
        sink.hears(&[output("slow"), Heard::Size(100, 30)]);
    }

    #[test]
    fn a_raw_size_still_arrives_within_the_bound_after_the_sink_panicked() {
        let sink = Listener {
            panic_on: Some("boom"),
            ..Listener::default()
        };
        let (pty, chunks) = scripted(&sink, TakeSize::AtRepaint, Options::default());
        chunks.send("boom").unwrap();
        sink.hears(&[output("boom")]);
        pty.resize(100, 30);
        sink.hears(&[output("boom"), Heard::Size(100, 30)]);
    }

    #[test]
    fn a_frame_size_is_handed_over_between_the_output_before_the_repaint_and_the_rest() {
        let listener = Listener::default();
        let (pty, chunks) = scripted_frame(&listener, TakeSize::AtRepaint);
        pty.resize(100, 30);
        assert_eq!(pty.resize(90, 28), (90, 28));
        chunks.send("before").unwrap();
        chunks.send("old\n\x1b[Hnew").unwrap();
        chunks.send("\x1b[Hafter").unwrap();
        listener.hears(&[
            output("before"),
            output("old\n"),
            Heard::Size(90, 28),
            output("\x1b[Hnew"),
            output("\x1b[Hafter"),
        ]);
    }

    #[test]
    fn a_repaint_at_the_start_of_a_read_hands_no_empty_output_to_the_observer() {
        let listener = Listener::default();
        let (pty, chunks) = scripted_frame(&listener, TakeSize::AtRepaint);
        pty.resize(100, 30);
        chunks.send("\x1b[Hnew").unwrap();
        listener.hears(&[Heard::Size(100, 30), output("\x1b[Hnew")]);
    }

    #[test]
    fn a_frame_size_at_a_repaint_split_across_reads_is_handed_over_before_the_second() {
        let listener = Listener::default();
        let (pty, chunks) = scripted_frame(&listener, TakeSize::AtRepaint);
        pty.resize(100, 30);
        chunks.send("old\x1b[").unwrap();
        chunks.send("Hnew").unwrap();
        listener.hears(&[output("old\x1b["), Heard::Size(100, 30), output("Hnew")]);
    }

    #[test]
    fn a_frame_size_asked_for_above_the_last_row_waits_for_the_cursor_hide_or_the_repaint() {
        for (cursor, point) in [
            ("\x1b[5;1H", "\x1b[?25l\n\x1b[Hnew"),
            ("\x1b[5;1H", "\x1b[Hnew"),
            ("\x1b[H", "\x1b[?25l\r\nnew"),
        ] {
            let listener = Listener::default();
            let (pty, chunks) = scripted_frame(&listener, TakeSize::AtRepaint);
            chunks.send(cursor).unwrap();
            listener.hears(&[output(cursor)]);
            assert_eq!(pty.resize(100, 30), (100, 30));
            chunks.send("old\n").unwrap();
            chunks.send(point).unwrap();
            listener.hears(&[
                output(cursor),
                output("old\n"),
                Heard::Size(100, 30),
                output(point),
            ]);
        }
    }

    #[test]
    fn a_frame_size_whose_cursor_reaches_the_last_row_before_the_hide_waits_for_the_repaint() {
        const ABOVE: &str = "\x1b[5;1H";
        for (chunks_sent, before) in [
            (
                &["\x1b[24;1H", "\x1b[?25l\n\x1b[Hnew"][..],
                &["\x1b[24;1H", "\x1b[?25l\n"][..],
            ),
            (
                &["\x1b[24;1H\x1b[?25l\n\x1b[Hnew"],
                &["\x1b[24;1H", "\x1b[?25l\n"],
            ),
            (
                &["\x1b[24;1H\x1b[?2", "5l\n\x1b[Hnew"],
                &["\x1b[24;1H\x1b[?2", "5l\n"],
            ),
            (&["\x1b[24;1H", "\x1b[Hnew"], &["\x1b[24;1H"]),
        ] {
            let listener = Listener::default();
            let (pty, chunks) = scripted_frame(&listener, TakeSize::AtRepaint);
            chunks.send(ABOVE).unwrap();
            listener.hears(&[output(ABOVE)]);
            pty.resize(100, 30);
            for chunk in chunks_sent {
                chunks.send(chunk).unwrap();
            }
            let mut wanted = vec![output(ABOVE)];
            wanted.extend(before.iter().map(|text| output(text)));
            wanted.extend([Heard::Size(100, 30), output("\x1b[Hnew")]);
            listener.hears(&wanted);
        }
    }

    #[test]
    fn a_frame_size_asked_for_above_the_last_row_under_a_hidden_cursor_is_taken_at_once() {
        const HIDDEN: &str = "\x1b[?25l\x1b[5;1H";
        let listener = Listener::default();
        let (pty, chunks) = scripted_frame(&listener, TakeSize::AtRepaint);
        chunks.send(HIDDEN).unwrap();
        listener.hears(&[output(HIDDEN)]);
        pty.resize(100, 30);
        assert_eq!(listener.heard(), [output(HIDDEN), Heard::Size(100, 30)]);
    }

    #[test]
    fn a_frame_size_asked_for_on_the_last_row_does_not_stop_at_the_cursor_hide() {
        let listener = Listener::default();
        let (pty, chunks) = scripted_frame(&listener, TakeSize::AtRepaint);
        pty.resize(100, 30);
        chunks.send("old\x1b[?25l\n\x1b[Hnew").unwrap();
        listener.hears(&[
            output("old\x1b[?25l\n"),
            Heard::Size(100, 30),
            output("\x1b[Hnew"),
        ]);
    }

    fn numbered(lines: std::ops::RangeInclusive<usize>, end: &str) -> String {
        lines.map(|i| format!("L{i:02}{end}")).collect()
    }

    #[test]
    fn output_for_the_old_height_after_a_second_grow_loses_no_line() {
        let repaint = |lines, blank_rows: usize, cursor_row: usize| {
            let rows = numbered(lines, "\x1b[K\r\n");
            let blank = "\x1b[K\r\n".repeat(blank_rows - 1);
            format!("\x1b[?25l\x1b[H{rows}{blank}\x1b[K\x1b[{cursor_row};1H\x1b[?25h")
        };
        let listener = Listener::default();
        let mut engine = Engine::new(80, 24);
        engine.set_grow_from_history(false);
        let (target, options) = frame_into(&listener, TakeSize::AtRepaint, engine);
        let (pty, chunks) = scripted_from_the_first_read(target, &listener, options);
        let send = |text: String| {
            chunks.send(text.clone().leak()).unwrap();
            let arrived = listener.wait_until(
                |heard| matches!(heard.last(), Some(Heard::Output(last)) if text.ends_with(last)),
            );
            assert!(arrived, "{text:?} is not in {:?}", listener.heard());
        };
        send(numbered(1..=40, "\r\n"));
        pty.resize(80, 28);
        send(repaint(18..=40, 5, 24));
        let session = pty.session().unwrap();
        let cursor_row = lock(&session).engine().cursor().row;
        assert_eq!(cursor_row, 23, "the repaint left blank rows below");
        pty.resize(80, 30);
        send(numbered(41..=60, "\r\n"));
        send(repaint(34..=60, 3, 28));
        let session = lock(&session);
        assert_eq!(grid_size(&session), (80, 30));
        let text = session.engine().accessible_text();
        let lines: Vec<&str> = text.lines().filter(|line| !line.is_empty()).collect();
        assert_eq!(lines.join("\n") + "\n", numbered(1..=60, "\n"));
    }

    #[test]
    fn a_frame_size_no_repaint_answers_is_handed_over_within_the_bound() {
        let listener = Listener::default();
        let (pty, chunks) = scripted_frame(&listener, TakeSize::AtRepaint);
        let asked = Instant::now();
        pty.resize(100, 30);
        chunks.send("plain").unwrap();
        listener.hears(&[output("plain"), Heard::Size(100, 30)]);
        let waited = asked.elapsed();
        assert!(waited >= REPAINT_WAIT, "{waited:?}");
        assert!(waited < REPAINT_WAIT * 2, "{waited:?}");
        chunks.send("old\x1b[Hnew").unwrap();
        listener.hears(&[
            output("plain"),
            Heard::Size(100, 30),
            output("old\x1b[Hnew"),
        ]);
    }

    #[test]
    fn a_frame_size_waiting_at_the_exit_is_handed_over_before_it_and_none_after() {
        let listener = Listener::default();
        let (pty, chunks) = scripted_frame(&listener, TakeSize::AtRepaint);
        pty.resize(100, 30);
        pty.terminate();
        chunks.send("last").unwrap();
        let until_the_exit = [output("last"), Heard::Size(100, 30), Heard::Exit];
        listener.hears(&until_the_exit);
        assert_eq!(pty.resize(90, 20), (90, 20));
        assert_eq!(pty.resize_screen(70, 10), Some((70, 10)));
        assert_eq!(listener.heard(), until_the_exit);
    }

    #[test]
    fn a_frame_size_taken_at_once_is_handed_over_only_when_it_changed_the_engine() {
        for take in [TakeSize::AtOnce, TakeSize::AtRepaint] {
            let listener = Listener::default();
            let (pty, chunks) = scripted_frame(&listener, take);
            pty.resize(80, 20);
            pty.resize_screen(90, 20);
            pty.resize_screen(90, 20);
            pty.resize_screen(1, 20);
            pty.resize_screen(0, 20);
            chunks.send("\x1b[H").unwrap();
            let heard = [
                Heard::Size(80, 20),
                Heard::Size(90, 20),
                Heard::Size(MIN_COLUMNS, 20),
                output("\x1b[H"),
            ];
            listener.hears(&heard);
            pty.resize(1, 20);
            assert_eq!(listener.heard(), heard);
        }
    }

    #[test]
    fn without_a_repaint_to_wait_for_a_frame_size_is_handed_over_at_once() {
        let listener = Listener::default();
        let (pty, _chunks) = scripted_frame(&listener, TakeSize::AtOnce);
        pty.resize(100, 30);
        assert_eq!(listener.heard(), [Heard::Size(100, 30)]);
    }

    #[test]
    fn a_waiting_frame_size_replaced_by_one_taken_at_once_is_never_handed_over() {
        let listener = Listener::default();
        let (pty, chunks) = scripted_frame(&listener, TakeSize::AtRepaint);
        pty.resize(100, 30);
        pty.resize(100, 20);
        pty.resize_screen(90, 20);
        chunks.send("old\x1b[Hnew").unwrap();
        listener.hears(&[
            Heard::Size(100, 20),
            Heard::Size(90, 20),
            output("old\x1b[Hnew"),
        ]);
    }

    #[test]
    fn a_frame_size_is_taken_at_once_from_where_the_console_shows_it_sends_no_repaint() {
        let listener = Listener::default();
        let mut engine = Engine::new(80, 24);
        engine.feed(TO_THE_LAST_ROW.as_bytes());
        let (target, options) = frame_into(&listener, TakeSize::AtRepaint, engine);
        let (pty, chunks) = scripted_from_the_first_read(target, &listener, options);
        let asked = Instant::now();
        pty.resize(100, 30);
        chunks.send("\x1b[1t").unwrap();
        listener.hears(&[output("\x1b[1t")]);
        chunks.send("\x1b[6n\x1b[c\x1b[?1004h").unwrap();
        listener.hears(&[
            output("\x1b[1t"),
            Heard::Size(100, 30),
            output("\x1b[6n\x1b[c\x1b[?1004h"),
        ]);
        assert!(asked.elapsed() < REPAINT_WAIT, "{:?}", asked.elapsed());
        chunks.send("\x1b[30;1H").unwrap();
        listener.hears(&[
            output("\x1b[1t"),
            Heard::Size(100, 30),
            output("\x1b[6n\x1b[c\x1b[?1004h"),
            output("\x1b[30;1H"),
        ]);
        pty.resize(90, 40);
        assert_eq!(listener.heard().last(), Some(&Heard::Size(90, 40)));
        lock(&listener.heard).clear();
        chunks.send("old\x1b[Hnew").unwrap();
        listener.hears(&[output("old\x1b[Hnew")]);
    }

    #[test]
    fn a_raw_size_is_taken_at_once_from_where_the_console_shows_it_sends_no_repaint() {
        let sink = Listener::default();
        let raw = Raw::new(Box::new(sink.clone()), TakeSize::AtRepaint);
        let options = Options {
            pump_every: Duration::from_secs(3600),
            ..Options::default()
        };
        let (pty, chunks) =
            scripted_from_the_first_read(Target::Raw(Arc::new(raw)), &sink, options);
        let asked = Instant::now();
        pty.resize(100, 30);
        pty.resize(90, 20);
        chunks.send(NEWER_CONSOLE).unwrap();
        let startup = [
            Heard::Size(100, 30),
            Heard::Size(90, 20),
            output("\x1b[1t\x1b[c\x1b[?1004h\x1b[?9001h"),
        ];
        sink.hears(&startup);
        pty.resize(70, 10);
        let heard = [&startup[..], &[Heard::Size(70, 10)]].concat();
        sink.hears(&heard);
        assert!(asked.elapsed() < REPAINT_WAIT, "{:?}", asked.elapsed());
        chunks.send("old\x1b[Hnew").unwrap();
        sink.hears(&[&heard[..], &[output("old\x1b[Hnew")]].concat());
    }

    #[test]
    fn a_size_still_waits_for_the_repaint_of_a_console_that_asks_for_no_attributes() {
        for raw in [false, true] {
            let listener = Listener::default();
            let (target, options) = if raw {
                let raw = Raw::new(Box::new(listener.clone()), TakeSize::AtRepaint);
                (Target::Raw(Arc::new(raw)), Options::default())
            } else {
                frame_into(&listener, TakeSize::AtRepaint, Engine::new(80, 24))
            };
            let (pty, chunks) = scripted_from_the_first_read(target, &listener, options);
            chunks.send("\x1b[6n\x1b[?9001h\x1b[?1004h").unwrap();
            chunks.send(TO_THE_LAST_ROW).unwrap();
            let query = if raw { "" } else { "\x1b[6n" };
            let startup = [
                output(&format!("{query}\x1b[?9001h\x1b[?1004h")),
                output(TO_THE_LAST_ROW),
            ];
            listener.hears(&startup);
            pty.resize(100, 30);
            chunks.send("old\x1b[Hnew").unwrap();
            let resized = [output("old"), Heard::Size(100, 30), output("\x1b[Hnew")];
            listener.hears(&[&startup[..], &resized].concat());
        }
    }

    struct WatchedMaster {
        inner: Box<dyn MasterPty + Send>,
        master: Weak<Mutex<Option<Box<dyn MasterPty + Send>>>>,
        closed_with_the_lock_free: mpsc::Sender<bool>,
    }

    impl Drop for WatchedMaster {
        fn drop(&mut self) {
            let free = self.master.upgrade().is_some_and(|m| m.try_lock().is_ok());
            let _ = self.closed_with_the_lock_free.send(free);
        }
    }

    impl MasterPty for WatchedMaster {
        fn resize(&self, size: PtySize) -> anyhow::Result<()> {
            self.inner.resize(size)
        }

        fn get_size(&self) -> anyhow::Result<PtySize> {
            self.inner.get_size()
        }

        fn try_clone_reader(&self) -> anyhow::Result<Box<dyn Read + Send>> {
            self.inner.try_clone_reader()
        }

        fn take_writer(&self) -> anyhow::Result<Box<dyn Write + Send>> {
            self.inner.take_writer()
        }

        #[cfg(unix)]
        fn process_group_leader(&self) -> Option<libc::pid_t> {
            self.inner.process_group_leader()
        }

        #[cfg(unix)]
        fn as_raw_fd(&self) -> Option<std::os::fd::RawFd> {
            self.inner.as_raw_fd()
        }

        #[cfg(unix)]
        fn tty_name(&self) -> Option<PathBuf> {
            self.inner.tty_name()
        }
    }

    #[test]
    fn the_pseudo_terminal_closes_with_its_lock_free() {
        let sink = Listener::default();
        let (pty, chunks) = scripted(&sink, TakeSize::AtRepaint, Options::default());
        let (closed, was_free) = mpsc::channel();
        {
            let mut master = lock(&pty.master);
            let inner = master.take().unwrap();
            *master = Some(Box::new(WatchedMaster {
                inner,
                master: Arc::downgrade(&pty.master),
                closed_with_the_lock_free: closed,
            }));
        }
        drop(chunks);
        pty.terminate();
        assert_eq!(was_free.recv_timeout(Duration::from_secs(20)), Ok(true));
    }

    #[test]
    fn a_raw_size_is_not_handed_over_until_the_child_was_told_the_one_before_it() {
        let sink = Listener::default();
        let (pty, _chunks) = scripted(&sink, TakeSize::AtOnce, Options::default());
        thread::scope(|s| {
            let the_child_cannot_be_told = lock(&pty.master);
            s.spawn(|| pty.resize(100, 30));
            sink.hears(&[Heard::Size(100, 30)]);
            s.spawn(|| pty.resize(90, 20));
            thread::sleep(Duration::from_millis(200));
            assert_eq!(sink.heard(), [Heard::Size(100, 30)]);
            drop(the_child_cannot_be_told);
        });
        sink.hears(&[Heard::Size(100, 30), Heard::Size(90, 20)]);
        let child = lock(&pty.master).as_ref().unwrap().get_size().unwrap();
        assert_eq!((child.cols, child.rows), (90, 20));
    }

    #[test]
    fn the_report_is_one_based_and_clamped_to_the_size() {
        let size = pty_size(80, 24);
        let at = |row, col| CursorPosition { row, col };
        assert_eq!(cursor_report(at(0, 0), size), b"\x1b[1;1R");
        assert_eq!(cursor_report(at(9, 4), size), b"\x1b[10;5R");
        assert_eq!(cursor_report(at(500, 500), size), b"\x1b[24;80R");
    }
}
