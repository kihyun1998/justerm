//! `justerm-pty` against a real child process ([#1045](https://github.com/kihyun1998/justerm/issues/1045)).
//!
//! The child is this test binary itself, started again with `JUSTERM_PTY_HELPER` set, so every OS
//! runs the same child with the same output and no shell is involved. `harness = false` keeps
//! libtest's own output out of the child's terminal.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use justerm_core::{Engine, FrameSink, Session, decode};
use justerm_pty::{
    Command, Decode, Encode, Exit, Flow, OnOutput, OnResized, OnTick, Options, Pty, RawSink,
};

const HELPER: &str = "JUSTERM_PTY_HELPER";
const MARKER: &str = "hello-from-the-child";
#[cfg(windows)]
const NUMBERED_LINES: usize = 9000;
const UTF8_SAMPLE: &str = "\u{d55c}\u{ae00} e\u{301}";

/// What the child does, chosen by the value of `JUSTERM_PTY_HELPER`: a mode, and after a space the
/// argument a mode takes.
fn helper(mode: &str) {
    use std::io::Write;
    #[cfg(windows)]
    let (mode, argument) = mode.split_once(' ').unwrap_or((mode, ""));
    let say = |s: &str| {
        let mut out = std::io::stdout();
        out.write_all(s.as_bytes()).unwrap();
        out.flush().unwrap();
    };
    let say_forty_lines = || {
        for i in 1..=40 {
            say(&format!("L{i}\r\n"));
        }
    };
    match mode {
        // Print, give the terminal time to read it, exit with a chosen code.
        "print-exit-7" => {
            say(MARKER);
            std::thread::sleep(Duration::from_millis(300));
            std::process::exit(7);
        }
        // Print and exit at once, so the output is still in flight when the exit is seen.
        "print-exit-now" => {
            say(MARKER);
            std::process::exit(0);
        }
        // Print, then stay quiet until killed.
        "print-then-sleep" => {
            say(MARKER);
            std::thread::sleep(Duration::from_secs(60));
        }
        // Like `print-then-sleep`, but a Unix child ignores SIGHUP, so only SIGKILL ends it.
        "ignore-hup-then-sleep" => {
            #[cfg(unix)]
            unsafe {
                libc::signal(libc::SIGHUP, libc::SIG_IGN);
            }
            say(MARKER);
            std::thread::sleep(Duration::from_secs(60));
        }
        // Read one line and print it back, control bytes made visible (`ESC` as `^[`).
        // One two-byte legacy character (`B0 A1`, see `ToyLegacy`) written in two halves, so it
        // reaches the reader split across two reads.
        "split-legacy" => {
            let mut out = std::io::stdout();
            out.write_all(&[0xB0]).unwrap();
            out.flush().unwrap();
            std::thread::sleep(Duration::from_millis(300));
            out.write_all(&[0xA1]).unwrap();
            out.flush().unwrap();
            std::thread::sleep(Duration::from_millis(300));
        }
        // A legacy lead byte with no second half, then exit: the decoder still holds it at EOF.
        "lone-lead-then-exit" => {
            let mut out = std::io::stdout();
            out.write_all(&[0xB0]).unwrap();
            out.flush().unwrap();
            std::thread::sleep(Duration::from_millis(300));
        }
        // UTF-8 with a wide character and a combining sequence.
        "print-utf8" => {
            say(UTF8_SAMPLE);
            std::thread::sleep(Duration::from_millis(300));
        }
        // Many short lines, then stay alive: output keeps coming while a reader is paused.
        "flood-then-sleep" => {
            for i in 0..3000 {
                say(&format!("L{i:04}\n"));
            }
            say("END-OF-FLOOD\n");
            std::thread::sleep(Duration::from_secs(60));
        }
        "lines-then-end-on-line" => {
            let lines: String = (0..3000).map(|i| format!("L{i:04}\n")).collect();
            say(&lines);
            read_line();
            say("END-OF-FLOOD\n");
            std::thread::sleep(Duration::from_secs(60));
        }
        // Some lines and an end mark, then exit at once.
        "lines-then-exit" => {
            for i in 0..50 {
                say(&format!("line {i}\n"));
            }
            say("END-OF-OUTPUT\n");
            std::process::exit(0);
        }
        // Leave a grandchild holding the pty that prints after this child has gone.
        // The grandchild ignores SIGHUP (inherited across exec), or the session leader's exit
        // hangs it up before it prints.
        "orphan-prints-late" => {
            #[cfg(unix)]
            unsafe {
                libc::signal(libc::SIGHUP, libc::SIG_IGN);
            }
            std::process::Command::new(std::env::current_exe().unwrap())
                .env(HELPER, "late-print")
                .spawn()
                .unwrap();
            std::process::exit(0);
        }
        "late-print" => {
            std::thread::sleep(Duration::from_millis(1500));
            say("LATE-OUTPUT\n");
        }
        // Start a grandchild with no console, then wait for a line. The argument is the port of
        // `Grandchild`.
        #[cfg(windows)]
        "start-a-grandchild" => {
            use std::os::windows::process::CommandExt;
            const DETACHED_PROCESS: u32 = 0x8;
            std::process::Command::new(std::env::current_exe().unwrap())
                .env(HELPER, format!("echo-over-a-socket {argument}"))
                .creation_flags(DETACHED_PROCESS)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            read_line();
            std::process::exit(0);
        }
        // Send back every byte received, until the other end closes.
        #[cfg(windows)]
        "echo-over-a-socket" => {
            let port: u16 = argument.parse().unwrap();
            let mut socket = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            let mut echo = socket.try_clone().unwrap();
            let _ = std::io::copy(&mut socket, &mut echo);
        }
        // Print forty numbered lines, then print the line that comes back.
        #[cfg(windows)]
        "forty-lines-then-echo" => {
            say_forty_lines();
            say(&format!("GOT:{}", visible(&read_line())));
            std::thread::sleep(Duration::from_millis(300));
        }
        #[cfg(windows)]
        "forty-lines-then-clear" => {
            say_forty_lines();
            say("\x1b[2J\x1b[H");
            std::thread::sleep(Duration::from_secs(60));
        }
        // The same with lines of about 100 cells, each wrapping at 80 columns.
        #[cfg(windows)]
        "forty-long-lines-then-echo" => {
            for i in 1..=40 {
                say(&format!("L{i}-{}\r\n", "x".repeat(96)));
            }
            say(&format!("GOT:{}", visible(&read_line())));
            std::thread::sleep(Duration::from_millis(300));
        }
        // Fill the screen, then behave as `size-on-line`.
        "full-then-size-on-line" => {
            say_forty_lines();
            helper("size-on-line");
        }
        // Move the cursor far down the screen a moment after starting, then wait.
        #[cfg(windows)]
        "late-cursor-move" => {
            std::thread::sleep(Duration::from_millis(30));
            say("\x1b[35;100HZ");
            std::thread::sleep(Duration::from_secs(60));
        }
        "echo-line" => {
            say(&format!("GOT:{}", visible(&read_line())));
            std::thread::sleep(Duration::from_millis(300));
        }
        #[cfg(windows)]
        "numbered-lines-then-wait" => {
            let lines: String = (1..=NUMBERED_LINES)
                .map(|i| format!("L{i:05} {}\r\n", "x".repeat(36)))
                .collect();
            say(&lines);
            read_line();
        }
        // Ask the terminal for its attributes (DA1), then print the line that comes back.
        "query-then-echo" => {
            say("\x1b[c");
            say(&format!("GOT:{}", visible(&read_line())));
            std::thread::sleep(Duration::from_millis(300));
        }
        // Print a marker, ask the terminal for the cursor position (CPR), then print the line that
        // comes back.
        "cpr-then-echo" => {
            say("START");
            say("\x1b[6n");
            say(&format!("GOT:{}", visible(&read_line())));
            std::thread::sleep(Duration::from_millis(300));
        }
        // Ask for the cursor position before any other output, then print the line that comes back.
        "cpr-first-then-echo" => {
            say("\x1b[6n");
            say(&format!("GOT:{}", visible(&read_line())));
            std::thread::sleep(Duration::from_millis(300));
        }
        // Print this terminal's size now, and again after every line read.
        "size-on-line" => {
            let size = || {
                let (terminal_size::Width(w), terminal_size::Height(h)) =
                    terminal_size::terminal_size().expect("stdout is a terminal");
                format!("SIZE:{w}x{h};")
            };
            say(&size());
            loop {
                read_line();
                say(&size());
            }
        }
        // Count the SIGWINCHs received; print the count and size now, and after every line read.
        #[cfg(unix)]
        "winch-on-line" => {
            static WINCHES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
            extern "C" fn on_winch(_: libc::c_int) {
                WINCHES.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
            unsafe {
                libc::signal(libc::SIGWINCH, on_winch as *const () as libc::sighandler_t);
            }
            let report = || {
                let (terminal_size::Width(w), terminal_size::Height(h)) =
                    terminal_size::terminal_size().expect("stdout is a terminal");
                let n = WINCHES.load(std::sync::atomic::Ordering::SeqCst);
                format!("WINCH:{n}@{w}x{h};")
            };
            say(&report());
            loop {
                read_line();
                say(&report());
            }
        }
        other => panic!("unknown helper mode {other}"),
    }
}

/// One line from stdin, without its line ending.
fn read_line() -> String {
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).unwrap();
    line.trim_end_matches(['\r', '\n']).to_owned()
}

/// `s` with `ESC` shown as `^[`, so a reply prints as text instead of being interpreted.
fn visible(s: &str) -> String {
    s.replace('\x1b', "^[")
}

/// Records the frames a Session sends.
#[derive(Clone, Default)]
struct Recorder(Arc<Mutex<Vec<Vec<u8>>>>);

impl FrameSink for Recorder {
    fn send_frame(&mut self, frame: Vec<u8>) {
        self.0.lock().unwrap().push(frame);
    }
}

impl Recorder {
    fn count(&self) -> usize {
        self.0.lock().unwrap().len()
    }
    /// Every character any recorded frame carried, in order.
    fn text(&self) -> String {
        self.0
            .lock()
            .unwrap()
            .iter()
            .flat_map(|f| {
                decode(f)
                    .unwrap()
                    .spans
                    .iter()
                    .flat_map(|s| s.cells.iter().map(|c| c.c()).collect::<Vec<_>>())
                    .collect::<Vec<_>>()
            })
            .collect()
    }
}

/// A running child in helper `mode`, its recorder, and the channel its exit arrives on.
fn spawn(mode: &str, options: Options) -> (Pty, Recorder, mpsc::Receiver<Exit>) {
    spawn_with(Engine::new(80, 24), mode, options)
}

fn spawn_with(
    engine: Engine,
    mode: &str,
    options: Options,
) -> (Pty, Recorder, mpsc::Receiver<Exit>) {
    spawn_command(engine, helper_command(mode), options)
}

fn with_a_job() -> Options {
    Options {
        windows_job: true,
        ..Options::default()
    }
}

fn helper_command(mode: &str) -> Command {
    Command::new(std::env::current_exe().unwrap()).env(HELPER, mode)
}

fn spawn_command(
    engine: Engine,
    command: Command,
    options: Options,
) -> (Pty, Recorder, mpsc::Receiver<Exit>) {
    let mut session = Session::new(engine);
    let rec = Recorder::default();
    session.subscribe(Box::new(rec.clone()));
    rec.0.lock().unwrap().clear();
    let (tx, rx) = mpsc::channel();
    let pty = Pty::spawn(
        command,
        session,
        options,
        |_event| {},
        move |exit| {
            let _ = tx.send(exit);
        },
    )
    .expect("spawn the helper in a pty");
    (pty, rec, rx)
}

/// Poll `cond` until it holds or `limit` passes.
fn eventually(limit: Duration, mut cond: impl FnMut() -> bool) -> bool {
    let start = Instant::now();
    while start.elapsed() < limit {
        if cond() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    cond()
}

fn the_childs_output_reaches_the_sink_as_a_frame() {
    let (_pty, rec, rx) = spawn("print-exit-7", Options::default());
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    assert!(
        rec.text().contains(MARKER),
        "frames carried: {:?}",
        rec.text()
    );
}

fn the_exit_code_is_reported() {
    let (_pty, _rec, rx) = spawn("print-exit-7", Options::default());
    let exit = rx
        .recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    assert_eq!(exit.code, 7);
}

fn a_child_that_exits_reports_no_read_error() {
    let (_pty, _rec, rx) = spawn("print-exit-7", Options::default());
    let exit = rx
        .recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    assert_eq!(exit.read_error, None);
    let (_pty, rx, _exited) = spawn_raw("print-exit-7", Options::default(), RawRecorder::default());
    let exit = rx
        .recv_timeout(Duration::from_secs(20))
        .expect("the raw child exits");
    assert_eq!(exit.read_error, None, "raw mode");
}

fn a_write_after_the_exit_fails_with_broken_pipe() {
    let (pty, _rec, rx) = spawn("print-exit-7", Options::default());
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    let err = pty.write(b"late").expect_err("the input is closed");
    assert_eq!(err.kind(), std::io::ErrorKind::BrokenPipe);
    assert_eq!(err.to_string(), "the pty's input is closed");
}

fn frames_arrive_on_the_default_timer_while_the_child_runs() {
    assert_eq!(Options::default().pump_every, Duration::from_millis(16));
    let (pty, rec, rx) = spawn("print-then-sleep", Options::default());
    assert!(
        eventually(Duration::from_secs(10), || rec.text().contains(MARKER)),
        "the timer pumps the output while the child is still alive"
    );
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

fn a_quiet_child_sends_no_frames() {
    let (pty, rec, rx) = spawn("print-then-sleep", Options::default());
    assert!(eventually(Duration::from_secs(10), || rec
        .text()
        .contains(MARKER)));
    // Let the terminal settle (a ConPTY repaints once after start), then count.
    std::thread::sleep(Duration::from_millis(500));
    let settled = rec.count();
    std::thread::sleep(Duration::from_millis(400)); // 25 pump periods
    assert_eq!(rec.count(), settled, "nothing changed, so nothing was sent");
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

fn the_pump_period_is_honoured() {
    let options = Options {
        pump_every: Duration::from_secs(3600),
        ..Options::default()
    };
    let (pty, rec, rx) = spawn("print-then-sleep", options);
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(rec.count(), 0, "no pump has run within an hour-long period");
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
    assert!(
        rec.text().contains(MARKER),
        "ending the session sends what was pending"
    );
}

fn terminate_ends_the_child_and_reports_its_exit() {
    let (pty, _rec, rx) = spawn("print-then-sleep", Options::default());
    std::thread::sleep(Duration::from_millis(300));
    pty.terminate();
    let exit = rx
        .recv_timeout(Duration::from_secs(20))
        .expect("a terminated child is reported");
    assert!(!exit.success(), "{exit:?}");
    assert_eq!(exit.read_error, None, "a terminate is not a failed read");
}

fn the_session_stays_readable_after_exit() {
    let (pty, _rec, rx) = spawn("print-exit-7", Options::default());
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    let session = pty.session().expect("a frame-mode pty has a session");
    let session = session.lock().unwrap();
    assert!(session.is_ended());
    assert!(session.engine().accessible_text().contains(MARKER));
}

fn output_written_just_before_exit_still_arrives() {
    let (_pty, rec, rx) = spawn("print-exit-now", Options::default());
    let exit = rx
        .recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    assert!(exit.success(), "{exit:?}");
    assert!(
        rec.text().contains(MARKER),
        "frames carried: {:?}",
        rec.text()
    );
}

fn no_frame_follows_on_exit() {
    let (_pty, rec, rx) = spawn("print-exit-now", Options::default());
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    let at_exit = rec.count();
    std::thread::sleep(Duration::from_millis(700));
    assert_eq!(rec.count(), at_exit);
}

fn dropping_the_pty_terminates_the_child_and_still_reports_its_exit() {
    let (pty, _rec, rx) = spawn("print-then-sleep", Options::default());
    std::thread::sleep(Duration::from_millis(300));
    drop(pty);
    let exit = rx
        .recv_timeout(Duration::from_secs(20))
        .expect("on_exit fires after a drop too");
    assert!(!exit.success(), "{exit:?}");
}

fn terminate_ends_a_child_that_ignores_sighup() {
    ends_a_child_that_ignores_sighup(Pty::terminate);
}

fn terminate_tree_ends_a_child_that_ignores_sighup() {
    ends_a_child_that_ignores_sighup(Pty::terminate_tree);
}

fn ends_a_child_that_ignores_sighup(end: fn(&Pty)) {
    let (pty, rec, rx) = spawn("ignore-hup-then-sleep", with_a_job());
    assert!(eventually(Duration::from_secs(10), || rec
        .text()
        .contains(MARKER)));
    end(&pty);
    let exit = rx
        .recv_timeout(Duration::from_secs(20))
        .expect("SIGKILL follows the ignored SIGHUP");
    assert!(!exit.success(), "{exit:?}");
}

/// A process the child started, on the other end of a socket that closes when it ends.
#[cfg(windows)]
struct Grandchild(std::net::TcpStream);

#[cfg(windows)]
impl Grandchild {
    fn answers(&mut self) -> bool {
        use std::io::{Read, Write};
        self.0.write_all(b"?").is_ok() && self.0.read_exact(&mut [0]).is_ok()
    }

    fn goes_on(&mut self) -> bool {
        std::thread::sleep(Duration::from_millis(500));
        self.answers()
    }

    fn has_ended(&mut self) -> bool {
        use std::io::{ErrorKind, Read};
        match self.0.read(&mut [0]) {
            Ok(read) => read == 0,
            Err(e) => !matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut),
        }
    }
}

/// A child run by `command`, given the helper mode to run, and the grandchild it started.
#[cfg(windows)]
fn spawn_with_a_grandchild(
    command: impl FnOnce(&str) -> Command,
    options: Options,
) -> (Pty, mpsc::Receiver<Exit>, Grandchild) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let command = command(&format!("start-a-grandchild {port}"));
    let (pty, rec, rx) = spawn_command(Engine::new(80, 24), command, options);
    let mut socket = None;
    assert!(
        eventually(Duration::from_secs(20), || {
            socket = listener.accept().ok();
            socket.is_some()
        }),
        "the grandchild starts: {:?}",
        rec.text()
    );
    let (socket, _) = socket.unwrap();
    socket.set_nonblocking(false).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut grandchild = Grandchild(socket);
    assert!(grandchild.answers());
    (pty, rx, grandchild)
}

#[cfg(windows)]
fn assert_terminated_once(rx: &mpsc::Receiver<Exit>) {
    let exit = rx
        .recv_timeout(Duration::from_secs(20))
        .expect("the child ends");
    assert!(!exit.success(), "{exit:?}");
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(20)),
        Err(mpsc::RecvTimeoutError::Disconnected),
        "the exit is reported once"
    );
}

#[cfg(windows)]
fn terminate_tree_ends_the_child_and_what_it_started() {
    terminate_tree_ends_the_grandchild_of(helper_command);
}

#[cfg(windows)]
fn terminate_tree_ends_what_a_git_bash_started() {
    let bash = git_bash();
    terminate_tree_ends_the_grandchild_of(|mode| {
        Command::new(bash)
            .arg("-c")
            .arg("\"$HELPER_EXE\"; true")
            .env("HELPER_EXE", std::env::current_exe().unwrap())
            .env(HELPER, mode)
    });
}

#[cfg(windows)]
fn terminate_tree_ends_the_grandchild_of(command: impl FnOnce(&str) -> Command) {
    let (pty, rx, mut grandchild) = spawn_with_a_grandchild(command, with_a_job());
    pty.terminate_tree();
    assert_terminated_once(&rx);
    assert!(grandchild.has_ended(), "the grandchild ends too");
}

/// The bash of the Git for Windows that `git` runs from, which these tests need.
#[cfg(windows)]
fn git_bash() -> std::path::PathBuf {
    let output = std::process::Command::new("git")
        .arg("--exec-path")
        .output()
        .expect("git is on the path");
    let exec_path = String::from_utf8(output.stdout).unwrap();
    let bash = std::path::Path::new(exec_path.trim())
        .ancestors()
        .map(|folder| folder.join("usr").join("bin").join("bash.exe"))
        .find(|bash| bash.is_file());
    bash.unwrap_or_else(|| panic!("no Git Bash above {exec_path}"))
}

#[cfg(windows)]
fn terminate_with_a_job_leaves_what_the_child_started() {
    leaves_the_grandchild(with_a_job(), |pty| {
        pty.terminate();
        Some(pty)
    });
}

#[cfg(windows)]
fn dropping_the_pty_with_a_job_leaves_what_the_child_started() {
    leaves_the_grandchild(with_a_job(), |pty| {
        drop(pty);
        None
    });
}

#[cfg(windows)]
fn terminate_tree_with_no_job_ends_only_the_child() {
    leaves_the_grandchild(Options::default(), |pty| {
        pty.terminate_tree();
        Some(pty)
    });
}

/// `end` ends the child and not the grandchild. It hands back a pty it did not drop, so that the
/// drop is not what is tested.
#[cfg(windows)]
fn leaves_the_grandchild(options: Options, end: impl FnOnce(Pty) -> Option<Pty>) {
    let (pty, rx, mut grandchild) = spawn_with_a_grandchild(helper_command, options);
    let _held = end(pty);
    assert_terminated_once(&rx);
    assert!(grandchild.goes_on());
}

/// The pump is held in its tick while the child exits, so the first call comes before the pty has
/// seen the exit and the second after it.
#[cfg(windows)]
fn terminate_tree_after_the_exit_ends_nothing() {
    let pump = Arc::new(Mutex::new(()));
    let on_tick: OnTick = Box::new({
        let pump = Arc::clone(&pump);
        move |_| drop(pump.lock())
    });
    let options = Options {
        on_tick: Some(on_tick),
        ..with_a_job()
    };
    let (pty, rx, mut grandchild) = spawn_with_a_grandchild(helper_command, options);
    let held = pump.lock().unwrap();
    pty.write(b"\r").unwrap();
    std::thread::sleep(Duration::from_secs(1));
    pty.terminate_tree();
    assert_eq!(rx.try_recv(), Err(mpsc::TryRecvError::Empty));
    drop(held);
    let exit = rx
        .recv_timeout(Duration::from_secs(20))
        .expect("the child exits by itself");
    assert!(exit.success(), "{exit:?}");
    pty.terminate_tree();
    assert!(grandchild.goes_on());
}

struct LocksTheSessionAndDropsSlowly {
    session: Arc<OnceLock<Arc<Mutex<Session>>>>,
    _open: mpsc::Sender<()>,
}

impl Drop for LocksTheSessionAndDropsSlowly {
    fn drop(&mut self) {
        if let Some(session) = self.session.get() {
            drop(session.lock());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

fn what_on_resized_holds_is_released_before_the_exit_while_the_pty_is_held() {
    let session = Arc::new(OnceLock::new());
    let (open, held) = mpsc::channel();
    let holds = LocksTheSessionAndDropsSlowly {
        session: Arc::clone(&session),
        _open: open,
    };
    let options = Options {
        on_resized: Some(Box::new(move |_, _| {
            let _ = &holds;
        })),
        ..Options::default()
    };
    let (pty, _rec, rx) = spawn("print-then-sleep", options);
    assert!(session.set(pty.session().unwrap()).is_ok());
    assert_eq!(held.try_recv(), Err(mpsc::TryRecvError::Empty));
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
    assert_eq!(held.try_recv(), Err(mpsc::TryRecvError::Disconnected));
    drop(pty);
}

fn a_missing_program_is_an_error_not_a_running_pty() {
    let session = Session::new(Engine::new(80, 24));
    let command = Command::new("justerm-pty-no-such-program-anywhere");
    let result = Pty::spawn(command, session, Options::default(), |_| {}, |_| {});
    assert!(result.is_err(), "spawning a missing program fails");
}

/// The session's whole buffer as text, soft wraps joined — what the child has printed so far.
fn screen(pty: &Pty) -> String {
    pty.session()
        .expect("a frame-mode pty has a session")
        .lock()
        .unwrap()
        .engine()
        .accessible_text()
}

fn bytes_the_consumer_writes_reach_the_child() {
    let (pty, _rec, rx) = spawn("echo-line", Options::default());
    pty.write(b"typed\r").expect("the child is running");
    assert!(
        eventually(Duration::from_secs(10), || screen(&pty)
            .contains("GOT:typed")),
        "screen: {:?}",
        screen(&pty)
    );
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    assert!(
        pty.write(b"late").is_err(),
        "writing after exit is an error"
    );
}

/// Unix only. A Windows ConPTY is itself the console's terminal: measured (#1046), conhost answered
/// the child's DA1 with its own `?61;6;7;21;22;23;24;28;32;42c` and consumed a VT reply arriving
/// as input, so neither the query nor the reply crosses it. Windows proves write-back through the
/// `ESC[6n` conhost sends at start instead: without the reader's write-back no child runs.
#[cfg(unix)]
fn a_query_from_the_child_is_answered() {
    let (pty, _rec, rx) = spawn("query-then-echo", Options::default());
    // The reply has no line ending; end the line so a line-mode child hands it to read_line.
    std::thread::sleep(Duration::from_millis(500));
    pty.write(b"\r").unwrap();
    assert!(
        eventually(Duration::from_secs(10), || screen(&pty)
            .contains("GOT:^[[?62;22c")),
        "screen: {:?}",
        screen(&pty)
    );
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
}

/// Unix only. A Windows ConPTY is itself the console's terminal: measured (#1046), conhost answered
/// the child's DA1 with its own `?61;6;7;21;22;23;24;28;32;42c` and consumed a VT reply arriving
/// as input, so neither the query nor the reply crosses it. Windows proves write-back through the
/// `ESC[6n` conhost sends at start instead: without the reader's write-back no child runs.
#[cfg(unix)]
fn a_reply_the_pump_drains_reaches_the_child() {
    let (pty, _rec, rx) = spawn("echo-line", Options::default());
    std::thread::sleep(Duration::from_millis(300));
    // Fed through the session rather than read from the child, so the reader never sees it: only
    // the pump drains this reply (a DSR status report, `ESC[0n`).
    pty.session()
        .unwrap()
        .lock()
        .unwrap()
        .edit(|engine| engine.feed(b"\x1b[5n"));
    std::thread::sleep(Duration::from_millis(300));
    pty.write(b"\r").unwrap();
    assert!(
        eventually(Duration::from_secs(10), || screen(&pty)
            .contains("GOT:^[[0n")),
        "screen: {:?}",
        screen(&pty)
    );
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
}

fn a_resize_reaches_the_child_at_the_new_size() {
    let (pty, rec, rx) = spawn("size-on-line", Options::default());
    assert!(eventually(Duration::from_secs(10), || screen(&pty)
        .contains("SIZE:80x24;")));
    assert_eq!(pty.resize(100, 30), (100, 30));
    pty.write(b"\r").unwrap();
    assert!(
        eventually(Duration::from_secs(10), || screen(&pty)
            .contains("SIZE:100x30;")),
        "screen: {:?}",
        screen(&pty)
    );
    // The screen above is the engine's state, fed as the child writes; frames leave on the next
    // pump. A fast child answers inside one pump period, so wait for the frame rather than read the
    // last one sent so far.
    let last_size = || {
        rec.0
            .lock()
            .unwrap()
            .last()
            .map(|f| decode(f).unwrap())
            .map(|f| (f.cols, f.rows))
    };
    assert!(
        eventually(Duration::from_secs(10), || last_size() == Some((100, 30))),
        "last frame size: {:?}",
        last_size()
    );
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

fn a_too_narrow_resize_reaches_the_child_at_the_adopted_size() {
    let (pty, _rec, rx) = spawn("size-on-line", Options::default());
    assert!(eventually(Duration::from_secs(10), || screen(&pty)
        .contains("SIZE:80x24;")));
    let adopted = pty.resize(1, 12);
    assert_eq!(adopted, (justerm_core::MIN_COLUMNS, 12));
    pty.write(b"\r").unwrap();
    let want = format!("SIZE:{}x12;", justerm_core::MIN_COLUMNS);
    assert!(
        eventually(Duration::from_secs(10), || screen(&pty).contains(&want)),
        "screen: {:?}",
        screen(&pty)
    );
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

/// How many times `needle` occurs in `haystack`.
fn count(haystack: &str, needle: &str) -> usize {
    haystack.matches(needle).count()
}

/// The engine's grid size, `(cols, rows)`.
fn grid_size(pty: &Pty) -> (usize, usize) {
    let session = pty.session().expect("a frame-mode pty has a session");
    let session = session.lock().unwrap();
    let grid = session.engine().grid();
    (grid.cols(), grid.rows())
}

fn a_screen_resize_leaves_the_child_at_its_size_until_resize_child() {
    let (pty, _rec, rx) = spawn("size-on-line", Options::default());
    assert!(eventually(Duration::from_secs(10), || screen(&pty)
        .contains("SIZE:80x24;")));
    // A drag: the screen follows every step, the child hears none of them.
    assert_eq!(pty.resize_screen(90, 24), Some((90, 24)));
    assert_eq!(pty.resize_screen(100, 30), Some((100, 30)));
    assert_eq!(pty.resize_screen(70, 20), Some((70, 20)));
    assert_eq!(grid_size(&pty), (70, 20));
    pty.write(b"\r").unwrap();
    assert!(
        eventually(Duration::from_secs(10), || count(
            &screen(&pty),
            "SIZE:80x24;"
        ) == 2),
        "screen: {:?}",
        screen(&pty)
    );
    // The drag ends: the child hears the last size once.
    assert_eq!(pty.resize_child(), Some((70, 20)));
    pty.write(b"\r").unwrap();
    assert!(
        eventually(Duration::from_secs(10), || screen(&pty)
            .contains("SIZE:70x20;")),
        "screen: {:?}",
        screen(&pty)
    );
    let text = screen(&pty);
    assert_eq!(count(&text, "SIZE:80x24;"), 2, "screen: {text:?}");
    for heard in ["SIZE:90x24;", "SIZE:100x30;"] {
        assert!(!text.contains(heard), "the child heard a step: {text:?}");
    }
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

fn resize_child_tells_the_child_the_width_the_engine_raised() {
    let (pty, _rec, rx) = spawn("size-on-line", Options::default());
    assert!(eventually(Duration::from_secs(10), || screen(&pty)
        .contains("SIZE:80x24;")));
    let min = justerm_core::MIN_COLUMNS;
    assert_eq!(pty.resize_screen(1, 12), Some((min, 12)));
    assert_eq!(pty.resize_child(), Some((min, 12)));
    pty.write(b"\r").unwrap();
    let want = format!("SIZE:{min}x12;");
    assert!(
        eventually(Duration::from_secs(10), || screen(&pty).contains(&want)),
        "screen: {:?}",
        screen(&pty)
    );
    assert!(!screen(&pty).contains("SIZE:1x12;"));
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

/// Unix only: a drag that comes back to the child's size signals the child once.
#[cfg(unix)]
fn a_drag_back_to_the_childs_size_still_signals_the_child_once() {
    let (pty, _rec, rx) = spawn("winch-on-line", Options::default());
    let sees = |want: &str| {
        let want = want.to_owned();
        pty.write(b"\r").unwrap();
        let ok = eventually(Duration::from_secs(10), || screen(&pty).contains(&want));
        assert!(ok, "want {want}, screen: {:?}", screen(&pty));
    };
    sees("WINCH:0@80x24;");
    // The screen narrows and comes back; the child's size never changed.
    assert_eq!(pty.resize_screen(40, 24), Some((40, 24)));
    assert_eq!(pty.resize_screen(80, 24), Some((80, 24)));
    assert_eq!(pty.resize_child(), Some((80, 24)));
    sees("WINCH:1@80x24;");
    // Nothing moved since, or a resize to the size the screen has: no second signal.
    assert_eq!(pty.resize_child(), Some((80, 24)));
    assert_eq!(pty.resize_screen(80, 24), Some((80, 24)));
    assert_eq!(pty.resize_child(), Some((80, 24)));
    // A real change is still signalled once, by the kernel.
    assert_eq!(pty.resize_screen(50, 24), Some((50, 24)));
    assert_eq!(pty.resize_child(), Some((50, 24)));
    sees("WINCH:2@50x24;");
    // The same round trip ended by `Pty::resize`.
    assert_eq!(pty.resize_screen(30, 24), Some((30, 24)));
    assert_eq!(pty.resize(50, 24), (50, 24));
    sees("WINCH:3@50x24;");
    // A round trip in the rows only.
    assert_eq!(pty.resize_screen(50, 12), Some((50, 12)));
    assert_eq!(pty.resize_screen(50, 24), Some((50, 24)));
    assert_eq!(pty.resize_child(), Some((50, 24)));
    sees("WINCH:4@50x24;");
    assert!(
        !screen(&pty).contains("WINCH:5"),
        "screen: {:?}",
        screen(&pty)
    );
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

fn both_resize_halves_still_resize_the_session_after_exit() {
    let (pty, _rec, rx) = spawn("print-exit-7", Options::default());
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    assert_eq!(pty.resize_screen(100, 30), Some((100, 30)));
    assert_eq!(grid_size(&pty), (100, 30));
    assert_eq!(pty.resize_child(), Some((100, 30)));
    assert_eq!(grid_size(&pty), (100, 30));
}

/// A stand-in legacy encoding with one two-byte character, enough to test a decoder that carries
/// state between reads: `B0 A1` is U+AC00. A lone byte of `0x80` and above waits for its pair;
/// anything else passes through.
#[cfg(unix)]
#[derive(Default)]
struct ToyLegacy {
    lead: Option<u8>,
}

#[cfg(unix)]
impl Decode for ToyLegacy {
    fn decode(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        for &b in bytes {
            match self.lead.take() {
                Some(0xB0) if b == 0xA1 => out.extend_from_slice("\u{ac00}".as_bytes()),
                Some(_) => {
                    out.push(b'?');
                    self.push(b, &mut out);
                }
                None => self.push(b, &mut out),
            }
        }
        out
    }

    /// A lead byte still waiting for its pair when the output ends becomes `?`.
    fn finish(&mut self) -> Vec<u8> {
        self.lead.take().map(|_| b"?".to_vec()).unwrap_or_default()
    }
}

#[cfg(unix)]
impl ToyLegacy {
    fn push(&mut self, b: u8, out: &mut Vec<u8>) {
        if b >= 0x80 {
            self.lead = Some(b);
        } else {
            out.push(b);
        }
    }
}

/// Rewrites `-` as `_`: a visible mark that output went through the decoder.
struct DashToUnderscore;

impl Decode for DashToUnderscore {
    fn decode(&mut self, bytes: &[u8]) -> Vec<u8> {
        bytes
            .iter()
            .map(|&b| if b == b'-' { b'_' } else { b })
            .collect()
    }
}

/// Rewrites `a` as `b`: a visible mark that input went through the encoder.
struct AToB;

impl Encode for AToB {
    fn encode(&mut self, bytes: &[u8]) -> Vec<u8> {
        bytes
            .iter()
            .map(|&b| if b == b'a' { b'b' } else { b })
            .collect()
    }
}

fn the_decoder_sees_the_output_before_the_engine() {
    let options = Options {
        decoder: Some(Box::new(DashToUnderscore)),
        ..Options::default()
    };
    let (pty, _rec, rx) = spawn("print-exit-7", options);
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    let text = screen(&pty);
    assert!(text.contains("hello_from_the_child"), "screen: {text:?}");
    assert!(!text.contains(MARKER), "screen: {text:?}");
}

fn the_encoder_sees_what_the_consumer_writes() {
    let options = Options {
        encoder: Some(Box::new(AToB)),
        ..Options::default()
    };
    let (pty, _rec, rx) = spawn("echo-line", options);
    pty.write(b"aaa\r").unwrap();
    assert!(
        eventually(Duration::from_secs(10), || screen(&pty).contains("GOT:bbb")),
        "screen: {:?}",
        screen(&pty)
    );
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
}

fn utf8_passes_through_without_a_hook() {
    let (pty, _rec, rx) = spawn("print-utf8", Options::default());
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    let text = screen(&pty);
    assert!(text.contains(UTF8_SAMPLE), "screen: {text:?}");
}

/// Unix only. On Windows a console child cannot put these bytes on the pseudo-terminal:
/// - measured (#1047): Rust's std refuses to write non-UTF-8 to a console (`InvalidData`);
/// - measured (#1066): conhost decodes console output by the console code page and re-emits it as
///   UTF-8.
///
/// So on Windows there is nothing for a decoder to reassemble. The decoder's placement is proven on
/// every OS by `the_decoder_sees_the_output_before_the_engine`.
#[cfg(unix)]
fn a_legacy_character_split_across_reads_is_decoded_whole() {
    let options = Options {
        decoder: Some(Box::new(ToyLegacy::default())),
        ..Options::default()
    };
    let (pty, _rec, rx) = spawn("split-legacy", options);
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    let text = screen(&pty);
    assert!(text.contains('\u{ac00}'), "screen: {text:?}");
    assert!(!text.contains('?'), "screen: {text:?}");
}

/// Unix only, for the same reason as the test above.
#[cfg(unix)]
fn a_byte_the_decoder_still_holds_at_the_end_is_flushed() {
    let options = Options {
        decoder: Some(Box::new(ToyLegacy::default())),
        ..Options::default()
    };
    let (pty, _rec, rx) = spawn("lone-lead-then-exit", options);
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    let text = screen(&pty);
    assert!(text.contains('?'), "screen: {text:?}");
}

// --- #1057: the output observer, the tick, and Raw mode ---

/// A pass-through decoder that records what it hands on: the bytes the engine is fed.
#[derive(Clone, Default)]
struct RecordingDecode(Arc<Mutex<Vec<u8>>>);

impl Decode for RecordingDecode {
    fn decode(&mut self, bytes: &[u8]) -> Vec<u8> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        bytes.to_vec()
    }
}

/// An `on_output` that records what it sees, and whether anything arrived after `on_exit`.
#[derive(Clone, Default)]
struct Observed {
    bytes: Arc<Mutex<Vec<u8>>>,
    exited: Arc<AtomicBool>,
    after_exit: Arc<AtomicUsize>,
}

impl Observed {
    fn hook(&self) -> OnOutput {
        let me = self.clone();
        Box::new(move |b: &[u8]| {
            if me.exited.load(Ordering::SeqCst) {
                me.after_exit.fetch_add(1, Ordering::SeqCst);
            }
            me.bytes.lock().unwrap().extend_from_slice(b);
        })
    }
}

enum Recorded {
    Output(Vec<u8>),
    Size(usize, usize),
}

#[derive(Clone, Default)]
struct Recording(Arc<Mutex<Vec<Recorded>>>);

impl Recording {
    fn options(&self) -> Options {
        let output = self.clone();
        let sizes = self.clone();
        let on_resized: OnResized =
            Box::new(move |cols, rows| sizes.push(Recorded::Size(cols, rows)));
        Options {
            on_output: Some(Box::new(move |b| output.push(Recorded::Output(b.to_vec())))),
            on_resized: Some(on_resized),
            ..Options::default()
        }
    }

    fn push(&self, recorded: Recorded) {
        self.0.lock().unwrap().push(recorded);
    }

    fn sizes(&self) -> Vec<(usize, usize)> {
        let recorded = self.0.lock().unwrap();
        recorded
            .iter()
            .filter_map(|r| match r {
                Recorded::Size(cols, rows) => Some((*cols, *rows)),
                Recorded::Output(_) => None,
            })
            .collect()
    }

    #[cfg(windows)]
    fn output_len(&self) -> usize {
        let recorded = self.0.lock().unwrap();
        recorded
            .iter()
            .map(|r| match r {
                Recorded::Output(bytes) => bytes.len(),
                Recorded::Size(..) => 0,
            })
            .sum()
    }

    fn replay(&self, mut engine: Engine) -> Engine {
        for recorded in self.0.lock().unwrap().iter() {
            match recorded {
                Recorded::Output(bytes) => engine.feed(bytes),
                Recorded::Size(cols, rows) => engine.resize(*cols, *rows),
            }
        }
        engine
    }
}

#[derive(Debug, PartialEq)]
struct State {
    text: String,
    size: (usize, usize),
    history: usize,
    cursor: (usize, usize),
}

fn state(engine: &Engine) -> State {
    State {
        text: engine.accessible_text(),
        size: (engine.grid().cols(), engine.grid().rows()),
        history: engine.scrollback_len(),
        cursor: (engine.cursor().row, engine.cursor().col),
    }
}

fn live_state(pty: &Pty) -> State {
    state(pty.session().unwrap().lock().unwrap().engine())
}

fn a_recording_of_the_output_and_the_sizes_replays_to_the_engines_own_state() {
    let recording = Recording::default();
    let (pty, _rec, rx) = spawn("full-then-size-on-line", recording.options());
    assert!(eventually(Duration::from_secs(10), || screen(&pty)
        .contains("SIZE:80x24;")));
    let sizes = [(100, 30), (60, 24), (90, 12), (80, 24)];
    for (cols, rows) in sizes {
        pty.resize(cols, rows);
        pty.write(b"\r").unwrap();
        let reported = format!("SIZE:{cols}x{rows};");
        assert!(
            eventually(Duration::from_secs(10), || screen(&pty).contains(&reported)
                && grid_size(&pty) == (cols, rows)),
            "{reported} screen: {:?}",
            screen(&pty)
        );
    }
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
    assert_eq!(recording.sizes(), sizes);
    let replayed = recording.replay(Engine::new(80, 24));
    assert_eq!(state(&replayed), live_state(&pty));
}

/// A raw sink that records what it is handed and answers pause while `pause` is set.
#[derive(Clone, Default)]
struct RawRecorder {
    bytes: Arc<Mutex<Vec<u8>>>,
    calls: Arc<AtomicUsize>,
    pause: Arc<AtomicBool>,
}

impl RawSink for RawRecorder {
    fn output(&mut self, bytes: &[u8]) -> Flow {
        self.bytes.lock().unwrap().extend_from_slice(bytes);
        self.calls.fetch_add(1, Ordering::SeqCst);
        if self.pause.load(Ordering::SeqCst) {
            Flow::Pause
        } else {
            Flow::Continue
        }
    }
}

impl RawRecorder {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes.lock().unwrap()).into_owned()
    }
}

/// A child in Raw mode. Nothing is written to it: on Windows the pty answers ConPTY's start-up
/// `ESC[6n` itself.
fn spawn_raw(
    mode: &str,
    options: Options,
    sink: impl RawSink + 'static,
) -> (Pty, mpsc::Receiver<Exit>, Arc<AtomicBool>) {
    spawn_raw_at(mode, (80, 24), options, sink)
}

fn spawn_raw_at(
    mode: &str,
    (cols, rows): (u16, u16),
    options: Options,
    sink: impl RawSink + 'static,
) -> (Pty, mpsc::Receiver<Exit>, Arc<AtomicBool>) {
    let (tx, rx) = mpsc::channel();
    let exited = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&exited);
    let command = Command::new(std::env::current_exe().unwrap()).env(HELPER, mode);
    let pty = Pty::spawn_raw(command, cols, rows, options, sink, move |exit| {
        flag.store(true, Ordering::SeqCst);
        let _ = tx.send(exit);
    })
    .expect("spawn the helper in a raw pty");
    (pty, rx, exited)
}

fn the_observer_sees_exactly_what_the_engine_was_fed() {
    let fed = RecordingDecode::default();
    let seen = Observed::default();
    let options = Options {
        decoder: Some(Box::new(fed.clone())),
        on_output: Some(seen.hook()),
        ..Options::default()
    };
    let (_pty, _rec, rx) = spawn("lines-then-exit", options);
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    let seen = seen.bytes.lock().unwrap().clone();
    let fed = fed.0.lock().unwrap().clone();
    assert!(String::from_utf8_lossy(&seen).contains("END-OF-OUTPUT"));
    assert_eq!(
        seen, fed,
        "the observer saw exactly the engine's input, in order"
    );
}

fn the_observer_sees_exactly_what_the_raw_sink_got() {
    let seen = Observed::default();
    let sink = RawRecorder::default();
    let options = Options {
        on_output: Some(seen.hook()),
        ..Options::default()
    };
    let (_pty, rx, _exited) = spawn_raw("lines-then-exit", options, sink.clone());
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    assert!(sink.text().contains("END-OF-OUTPUT"), "{:?}", sink.text());
    assert_eq!(*seen.bytes.lock().unwrap(), *sink.bytes.lock().unwrap());
}

/// Linux only: the window needs a grandchild writing to the pty after the child's exit. A ConPTY
/// ends its output when the pseudo-console closes, and macOS fails that write with `EIO`.
#[cfg(target_os = "linux")]
fn nothing_is_observed_after_on_exit() {
    let fed = RecordingDecode::default();
    let seen = Observed::default();
    let options = Options {
        decoder: Some(Box::new(fed.clone())),
        on_output: Some(seen.hook()),
        ..Options::default()
    };
    let exited = Arc::clone(&seen.exited);
    let (tx, rx) = mpsc::channel();
    let mut session = Session::new(Engine::new(80, 24));
    session.subscribe(Box::new(Recorder::default()));
    let command = Command::new(std::env::current_exe().unwrap()).env(HELPER, "orphan-prints-late");
    let _pty = Pty::spawn(
        command,
        session,
        options,
        |_| {},
        move |exit| {
            exited.store(true, Ordering::SeqCst);
            let _ = tx.send(exit);
        },
    )
    .unwrap();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    std::thread::sleep(Duration::from_millis(2500));
    assert!(
        String::from_utf8_lossy(&fed.0.lock().unwrap()).contains("LATE-OUTPUT"),
        "positive control: the reader did read output that arrived after on_exit"
    );
    assert_eq!(seen.after_exit.load(Ordering::SeqCst), 0);
    assert!(!String::from_utf8_lossy(&seen.bytes.lock().unwrap()).contains("LATE-OUTPUT"));
}

/// Counts ticks, the ones after `on_exit`, and which mode each was called in.
#[derive(Clone, Default)]
struct Ticks {
    with_session: Arc<AtomicUsize>,
    without: Arc<AtomicUsize>,
    pending_seen: Arc<AtomicUsize>,
    exited: Arc<AtomicBool>,
    after_exit: Arc<AtomicUsize>,
}

impl Ticks {
    fn hook(&self) -> OnTick {
        let me = self.clone();
        Box::new(move |session: Option<&Session>| {
            if me.exited.load(Ordering::SeqCst) {
                me.after_exit.fetch_add(1, Ordering::SeqCst);
            }
            match session {
                Some(s) => {
                    me.with_session.fetch_add(1, Ordering::SeqCst);
                    if s.engine().frame_pending() {
                        me.pending_seen.fetch_add(1, Ordering::SeqCst);
                    }
                }
                None => {
                    me.without.fetch_add(1, Ordering::SeqCst);
                }
            }
        })
    }
}

fn the_tick_runs_with_the_session_before_the_pump_and_stops_at_exit() {
    let ticks = Ticks::default();
    let options = Options {
        on_tick: Some(ticks.hook()),
        ..Options::default()
    };
    let exited = Arc::clone(&ticks.exited);
    let mut session = Session::new(Engine::new(80, 24));
    let rec = Recorder::default();
    session.subscribe(Box::new(rec.clone()));
    let (tx, rx) = mpsc::channel();
    let command = Command::new(std::env::current_exe().unwrap()).env(HELPER, "print-then-sleep");
    let pty = Pty::spawn(
        command,
        session,
        options,
        |_| {},
        move |exit| {
            exited.store(true, Ordering::SeqCst);
            let _ = tx.send(exit);
        },
    )
    .unwrap();
    assert!(eventually(Duration::from_secs(10), || rec
        .text()
        .contains(MARKER)));
    assert!(
        ticks.pending_seen.load(Ordering::SeqCst) > 0,
        "a tick saw frame_pending() before the pump reset it"
    );
    assert!(eventually(Duration::from_secs(5), || ticks
        .with_session
        .load(Ordering::SeqCst)
        >= 3));
    assert_eq!(ticks.without.load(Ordering::SeqCst), 0);
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(ticks.after_exit.load(Ordering::SeqCst), 0);
}

fn the_tick_runs_without_a_session_in_raw_mode() {
    let ticks = Ticks::default();
    let options = Options {
        on_tick: Some(ticks.hook()),
        ..Options::default()
    };
    let sink = RawRecorder::default();
    let (pty, rx, exited) = spawn_raw("print-then-sleep", options, sink.clone());
    assert!(eventually(Duration::from_secs(10), || sink
        .text()
        .contains(MARKER)));
    assert!(eventually(Duration::from_secs(5), || ticks
        .without
        .load(Ordering::SeqCst)
        >= 3));
    assert_eq!(ticks.with_session.load(Ordering::SeqCst), 0);
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
    assert!(exited.load(Ordering::SeqCst));
}

fn raw_mode_hands_the_output_to_the_sink_with_no_session() {
    let sink = RawRecorder::default();
    let (pty, rx, _exited) = spawn_raw("print-exit-7", Options::default(), sink.clone());
    let exit = rx
        .recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    assert_eq!(exit.code, 7);
    assert!(sink.text().contains(MARKER), "{:?}", sink.text());
    assert!(pty.session().is_none());
    assert!(
        rx.recv_timeout(Duration::from_millis(300)).is_err(),
        "the exit is reported once"
    );
}

fn raw_mode_has_no_screen_to_resize_apart_from_the_child() {
    let sink = RawRecorder::default();
    let (pty, rx, _exited) = spawn_raw("size-on-line", Options::default(), sink.clone());
    assert!(eventually(Duration::from_secs(10), || sink
        .text()
        .contains("SIZE:80x24;")));
    assert_eq!(pty.resize_screen(100, 30), None);
    assert_eq!(pty.resize_child(), None);
    pty.write(b"\r").unwrap();
    assert!(
        eventually(Duration::from_secs(10), || count(
            &sink.text(),
            "SIZE:80x24;"
        ) == 2),
        "sink: {:?}",
        sink.text()
    );
    let before = sink.text();
    assert!(!before.contains("SIZE:100x30;"), "sink: {before:?}");
    // The control: the same child does hear a `Pty::resize`.
    assert_eq!(pty.resize(100, 30), (100, 30));
    pty.write(b"\r").unwrap();
    assert!(
        eventually(Duration::from_secs(10), || sink
            .text()
            .contains("SIZE:100x30;")),
        "sink: {:?}",
        sink.text()
    );
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

#[derive(Clone, Default)]
struct ResizingSink {
    pty: Arc<OnceLock<Pty>>,
    asked: Arc<AtomicBool>,
    text: Arc<Mutex<String>>,
    sizes: Arc<Mutex<Vec<(usize, usize)>>>,
}

impl RawSink for ResizingSink {
    fn output(&mut self, bytes: &[u8]) -> Flow {
        self.text
            .lock()
            .unwrap()
            .push_str(&String::from_utf8_lossy(bytes));
        if let Some(pty) = self.pty.get()
            && !self.asked.swap(true, Ordering::SeqCst)
        {
            pty.resize(100, 30);
        }
        Flow::Continue
    }

    fn resized(&mut self, cols: usize, rows: usize) {
        self.sizes.lock().unwrap().push((cols, rows));
        if (cols, rows) == (100, 30) {
            self.pty.get().unwrap().resize(90, 20);
        }
    }
}

fn a_raw_sink_may_resize_from_inside_its_own_calls() {
    let sink = ResizingSink::default();
    let (pty, rx, _exited) = spawn_raw("size-on-line", Options::default(), sink.clone());
    let text = || sink.text.lock().unwrap().clone();
    assert!(eventually(Duration::from_secs(10), || text().contains("SIZE:80x24;")));
    let _ = sink.pty.set(pty);
    let pty = sink.pty.get().unwrap();
    pty.write(b"\r").unwrap();
    assert!(
        eventually(Duration::from_secs(10), || *sink.sizes.lock().unwrap()
            == [(100, 30), (90, 20)]),
        "sizes: {:?}",
        sink.sizes.lock().unwrap()
    );
    pty.write(b"\r").unwrap();
    assert!(
        eventually(Duration::from_secs(10), || text().contains("SIZE:90x20;")),
        "sink: {:?}",
        text()
    );
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

#[cfg(windows)]
fn engine_beside_a_conpty() -> Engine {
    let mut engine = Engine::new(80, 24);
    engine.set_grow_from_history(false);
    engine
}

#[cfg(windows)]
fn engine_for_the_numbered_lines(cols: usize, rows: usize) -> Engine {
    let mut engine = Engine::with_scrollback(cols, rows, 2 * NUMBERED_LINES);
    engine.set_grow_from_history(false);
    engine
}

#[cfg(windows)]
#[derive(Clone)]
struct EngineSink {
    engine: Arc<Mutex<Engine>>,
    fed: Arc<AtomicUsize>,
}

#[cfg(windows)]
impl EngineSink {
    fn new(cols: usize, rows: usize) -> Self {
        EngineSink {
            engine: Arc::new(Mutex::new(engine_for_the_numbered_lines(cols, rows))),
            fed: Arc::default(),
        }
    }

    fn size(&self) -> (usize, usize) {
        let engine = self.engine.lock().unwrap();
        (engine.grid().cols(), engine.grid().rows())
    }

    fn text(&self) -> String {
        self.engine.lock().unwrap().accessible_text()
    }
}

#[cfg(windows)]
impl RawSink for EngineSink {
    fn output(&mut self, bytes: &[u8]) -> Flow {
        self.engine.lock().unwrap().feed(bytes);
        self.fed.fetch_add(bytes.len(), Ordering::SeqCst);
        Flow::Continue
    }

    fn resized(&mut self, cols: usize, rows: usize) {
        self.engine.lock().unwrap().resize(cols, rows);
    }
}

#[cfg(windows)]
struct Printed {
    lost: usize,
    doubled: usize,
    resized_during_output: bool,
}

#[cfg(windows)]
impl Printed {
    fn read(text: &str, resized_during_output: bool) -> Self {
        let mut seen = vec![0; NUMBERED_LINES + 1];
        for line in text.lines() {
            if let Some(i) = line.get(1..6).and_then(|i| i.parse::<usize>().ok()) {
                seen[i] += 1;
            }
        }
        Printed {
            lost: seen[1..].iter().filter(|n| **n == 0).count(),
            doubled: seen[1..].iter().filter(|n| **n > 1).count(),
            resized_during_output,
        }
    }
}

#[cfg(windows)]
fn numbered_lines_resized_to(sizes: &[(usize, usize)]) -> Printed {
    let sink = EngineSink::new(120, 40);
    let (pty, rx, _exited) = spawn_raw_at(
        "numbered-lines-then-wait",
        (120, 40),
        Options::default(),
        sink.clone(),
    );
    let resized_during_output = resize_while_the_lines_print(
        &pty,
        &rx,
        sizes,
        || sink.fed.load(Ordering::SeqCst),
        || sink.size(),
        || sink.text(),
    );
    Printed::read(&sink.text(), resized_during_output)
}

#[cfg(windows)]
fn resize_while_the_lines_print(
    pty: &Pty,
    rx: &mpsc::Receiver<Exit>,
    sizes: &[(usize, usize)],
    fed: impl Fn() -> usize,
    size: impl Fn() -> (usize, usize),
    text: impl Fn() -> String,
) -> bool {
    let start = Instant::now();
    while fed() < 100_000 && start.elapsed() < Duration::from_secs(20) {
        std::thread::yield_now();
    }
    let last = format!("L{NUMBERED_LINES:05} ");
    let mut resized_during_output = true;
    for &(cols, rows) in sizes {
        resized_during_output &= !text().contains(&last);
        pty.resize(cols, rows);
        assert!(
            eventually(Duration::from_secs(5), || size() == (cols, rows)),
            "{cols}x{rows} was never taken"
        );
    }
    assert!(eventually(Duration::from_secs(20), || {
        let before = fed();
        std::thread::sleep(Duration::from_millis(200));
        fed() == before && text().contains(&last)
    }));
    pty.write(b"\r").unwrap();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    resized_during_output
}

#[cfg(windows)]
fn assert_no_line_is_lost_or_doubled(
    shapes: &[&[(usize, usize)]],
    print_resized_to: impl Fn(&[(usize, usize)]) -> Printed,
) {
    const RUNS: usize = 3;
    let mut wrong = Vec::new();
    for sizes in shapes {
        let mut during_output = 0;
        for run in 1..=RUNS {
            let printed = print_resized_to(sizes);
            during_output += usize::from(printed.resized_during_output);
            if (printed.lost, printed.doubled) != (0, 0) {
                wrong.push((sizes, run, printed.lost, printed.doubled));
            }
        }
        assert!(
            during_output > 0,
            "{sizes:?} was never asked for during output"
        );
    }
    assert!(wrong.is_empty(), "(sizes, run, lost, doubled): {wrong:?}");
}

#[cfg(windows)]
fn a_recording_of_a_resize_during_output_lacks_no_line() {
    let shapes: [&[(usize, usize)]; 5] = [
        &[(120, 48)],
        &[(100, 40)],
        &[(140, 40)],
        &[(140, 48)],
        &[(120, 44), (110, 46), (130, 48), (120, 52)],
    ];
    assert_no_line_is_lost_or_doubled(&shapes, |sizes| {
        let recording = Recording::default();
        let (pty, _rec, rx) = spawn_with(
            engine_for_the_numbered_lines(120, 40),
            "numbered-lines-then-wait",
            recording.options(),
        );
        let resized_during_output = resize_while_the_lines_print(
            &pty,
            &rx,
            sizes,
            || recording.output_len(),
            || grid_size(&pty),
            || screen(&pty),
        );
        assert_eq!(recording.sizes(), sizes);
        let replayed = recording.replay(engine_for_the_numbered_lines(120, 40));
        let printed = Printed::read(&replayed.accessible_text(), resized_during_output);
        assert!(
            state(&replayed) == live_state(&pty),
            "{sizes:?}: the replay ended unlike the engine, {} lost and {} doubled",
            printed.lost,
            printed.doubled
        );
        printed
    });
}

#[cfg(windows)]
fn a_raw_resize_during_output_loses_and_doubles_no_line() {
    let shapes: [&[(usize, usize)]; 7] = [
        &[(120, 48)],
        &[(120, 32)],
        &[(100, 40)],
        &[(140, 40)],
        &[(140, 32)],
        &[(140, 48)],
        &[(111, 36), (102, 32), (93, 40), (120, 36)],
    ];
    assert_no_line_is_lost_or_doubled(&shapes, numbered_lines_resized_to);
}

#[cfg(windows)]
fn a_raw_grow_of_a_screen_that_is_not_full_puts_no_blank_row_in_the_history() {
    for (mode, printed_before, printed_after) in [
        ("late-cursor-move", "", "Z"),
        ("size-on-line", "SIZE:80x24;", "SIZE:120x40;"),
    ] {
        for _ in 0..3 {
            let sink = EngineSink::new(80, 24);
            let (pty, rx, _exited) = spawn_raw(mode, Options::default(), sink.clone());
            assert!(eventually(Duration::from_secs(10), || sink
                .text()
                .contains(printed_before)));
            pty.resize(120, 40);
            assert!(eventually(Duration::from_secs(5), || sink.size() == (120, 40)));
            pty.write(b"\r").unwrap();
            assert!(eventually(Duration::from_secs(10), || sink
                .text()
                .contains(printed_after)));
            let blank_rows = sink.engine.lock().unwrap().scrollback_len();
            assert_eq!(blank_rows, 0, "{mode}: {:?}", sink.text());
            pty.terminate();
            rx.recv_timeout(Duration::from_secs(20))
                .expect("terminated");
        }
    }
}

/// Windows only: a ConPTY asks for the cursor position before it runs the child, and the pty
/// answers it, so the child runs with nothing written and the query never reaches the sink.
#[cfg(windows)]
fn a_raw_child_starts_with_no_consumer_write() {
    let sink = RawRecorder::default();
    let (_pty, rx, _exited) = spawn_raw("print-exit-7", Options::default(), sink.clone());
    let exit = rx
        .recv_timeout(Duration::from_secs(20))
        .expect("the child runs and exits with nothing written to it");
    assert_eq!(exit.code, 7);
    assert!(sink.text().contains(MARKER), "{:?}", sink.text());
    assert!(
        !sink.text().contains("\x1b[6n"),
        "the start-up query reached the sink: {:?}",
        sink.text()
    );
}

/// The text of an 80x24 engine with `set_grow_from_history(false)`, after helper `mode` printed
/// forty lines ending in `last` and, `settle` later, the pty was resized to `cols` x `rows`.
#[cfg(windows)]
fn text_after_a_conpty_resize(
    mode: &str,
    last: &str,
    settle: Duration,
    (cols, rows): (usize, usize),
) -> String {
    let (pty, _rec, rx) = spawn_with(engine_beside_a_conpty(), mode, Options::default());
    let session = pty.session().unwrap();
    let text = || session.lock().unwrap().engine().accessible_text();
    let printed = || {
        let session = session.lock().unwrap();
        let engine = session.engine();
        engine.cursor().col == 0
            && engine
                .accessible_text()
                .lines()
                .any(|l| l.trim_end() == last)
    };
    assert!(eventually(Duration::from_secs(20), printed), "{:?}", text());
    std::thread::sleep(settle);
    pty.resize(cols, rows);
    assert!(
        eventually(Duration::from_secs(5), || {
            let session = session.lock().unwrap();
            let grid = session.engine().grid();
            (grid.cols(), grid.rows()) == (cols, rows)
        }),
        "the engine never took {cols}x{rows}"
    );
    pty.write(b"END\r\n").unwrap();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child echoes and exits");
    let text = text();
    assert!(text.contains("GOT:END"), "{text:?}");
    text
}

/// Windows only: a resize with the last output barely read loses no row of it.
#[cfg(windows)]
fn a_conpty_resize_right_after_output_loses_no_row() {
    let last = format!("L40-{}", "x".repeat(96));
    for size in [(120, 24), (60, 24), (80, 20), (60, 20)] {
        for _ in 0..4 {
            let text = text_after_a_conpty_resize(
                "forty-long-lines-then-echo",
                &last,
                Duration::ZERO,
                size,
            );
            assert_eq!(text.matches('x').count(), 40 * 96, "{size:?}: {text:?}");
        }
    }
}

/// Wait for the child to have filled the screen and left the cursor on its last row.
#[cfg(windows)]
fn wait_for_the_last_row(pty: &Pty) {
    let session = pty.session().unwrap();
    assert!(
        eventually(Duration::from_secs(10), || {
            let session = session.lock().unwrap();
            let engine = session.engine();
            engine.scrollback_len() > 0 && engine.cursor().row + 1 == engine.grid().rows()
        }),
        "the cursor never reached the last row"
    );
}

/// Hides the console's repaint from the engine, so a deferred resize never sees one begin.
#[cfg(windows)]
struct NoRepaint;

#[cfg(windows)]
impl Decode for NoRepaint {
    fn decode(&mut self, bytes: &[u8]) -> Vec<u8> {
        String::from_utf8_lossy(bytes)
            .replace("\x1b[H", "")
            .into_bytes()
    }
}

/// Windows only: with no repaint to wait for, the engine still takes the size.
#[cfg(windows)]
fn a_resize_no_repaint_answers_still_reaches_the_engine() {
    let options = Options {
        decoder: Some(Box::new(NoRepaint)),
        ..Options::default()
    };
    let (pty, _rec, rx) = spawn("forty-lines-then-echo", options);
    wait_for_the_last_row(&pty);
    pty.resize(100, 30);
    let session = pty.session().unwrap();
    assert!(eventually(Duration::from_secs(3), || {
        let session = session.lock().unwrap();
        let grid = session.engine().grid();
        (grid.cols(), grid.rows()) == (100, 30)
    }));
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

/// Windows only: a size given to the screen replaces one still waiting for a repaint.
#[cfg(windows)]
fn a_resize_screen_replaces_a_size_waiting_for_a_repaint() {
    let options = Options {
        decoder: Some(Box::new(NoRepaint)),
        ..Options::default()
    };
    let (pty, _rec, rx) = spawn("forty-lines-then-echo", options);
    wait_for_the_last_row(&pty);
    pty.resize(100, 30);
    assert_eq!(pty.resize_screen(70, 20), Some((70, 20)));
    std::thread::sleep(Duration::from_millis(900));
    let session = pty.session().unwrap();
    {
        let session = session.lock().unwrap();
        let grid = session.engine().grid();
        assert_eq!((grid.cols(), grid.rows()), (70, 20));
    }
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

/// Windows only: resize_child tells the child a size still waiting for a repaint, not the old one.
#[cfg(windows)]
fn resize_child_tells_the_size_waiting_for_a_repaint() {
    let options = Options {
        decoder: Some(Box::new(NoRepaint)),
        ..Options::default()
    };
    let (pty, _rec, rx) = spawn("full-then-size-on-line", options);
    wait_for_the_last_row(&pty);
    assert!(eventually(Duration::from_secs(10), || screen(&pty)
        .contains("SIZE:80x24;")));
    pty.resize(100, 30);
    assert_eq!(pty.resize_child(), Some((100, 30)));
    pty.write(b"\r").unwrap();
    assert!(
        eventually(Duration::from_secs(10), || screen(&pty)
            .contains("SIZE:100x30;")),
        "screen: {:?}",
        screen(&pty)
    );
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

/// Windows only: the child ending before the console repaints still leaves the engine at the size.
#[cfg(windows)]
fn a_resize_just_before_the_exit_still_reaches_the_engine() {
    let options = Options {
        decoder: Some(Box::new(NoRepaint)),
        ..Options::default()
    };
    let (pty, _rec, rx) = spawn("forty-lines-then-echo", options);
    wait_for_the_last_row(&pty);
    let session = pty.session().unwrap();
    pty.resize(100, 30);
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
    let session = session.lock().unwrap();
    let grid = session.engine().grid();
    assert_eq!((grid.cols(), grid.rows()), (100, 30));
}

/// Windows only: a resize before anything was painted puts no blank rows in the scrollback.
#[cfg(windows)]
fn a_resize_before_the_first_paint_leaves_the_scrollback_empty() {
    let (pty, _rec, rx) = spawn_with(
        engine_beside_a_conpty(),
        "late-cursor-move",
        Options::default(),
    );
    pty.resize(120, 40);
    let session = pty.session().unwrap();
    assert!(eventually(Duration::from_secs(5), || {
        let session = session.lock().unwrap();
        let grid = session.engine().grid();
        (grid.cols(), grid.rows()) == (120, 40)
    }));
    assert!(
        eventually(Duration::from_secs(10), || screen(&pty).contains('Z')),
        "screen: {:?}",
        screen(&pty)
    );
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(session.lock().unwrap().engine().scrollback_len(), 0);
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

#[cfg(windows)]
fn a_grow_with_the_cursor_above_the_last_row_puts_no_blank_row_in_the_history() {
    let cleared = |engine: &Engine| {
        engine.scrollback_len() > 0 && (engine.cursor().row, engine.cursor().col) == (0, 0)
    };
    let printed = |engine: &Engine| engine.accessible_text().contains(MARKER);
    for (mode, held) in [
        ("print-then-sleep", ""),
        ("forty-lines-then-clear", ""),
        ("print-then-sleep", "held\r\nheld\r\nheld\r\n"),
    ] {
        let mut engine = engine_beside_a_conpty();
        engine.feed(held.as_bytes());
        let (pty, _rec, rx) = spawn_with(engine, mode, Options::default());
        let session = pty.session().unwrap();
        assert!(
            eventually(Duration::from_secs(10), || {
                let session = session.lock().unwrap();
                if mode == "forty-lines-then-clear" {
                    cleared(session.engine())
                } else {
                    printed(session.engine())
                }
            }),
            "{mode} after {held:?}: {:?}",
            screen(&pty)
        );
        std::thread::sleep(Duration::from_millis(200));
        let history = session.lock().unwrap().engine().scrollback_len();
        pty.resize(120, 40);
        assert!(eventually(Duration::from_secs(5), || grid_size(&pty) == (120, 40)));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(
            session.lock().unwrap().engine().scrollback_len(),
            history,
            "{mode} after {held:?}"
        );
        pty.terminate();
        rx.recv_timeout(Duration::from_secs(20))
            .expect("terminated");
    }
}

/// Windows only: resizes that keep coming do not hold the engine past the repaint bound.
#[cfg(windows)]
fn repeated_resizes_do_not_extend_the_wait_for_a_repaint() {
    let options = Options {
        decoder: Some(Box::new(NoRepaint)),
        ..Options::default()
    };
    let (pty, _rec, rx) = spawn("forty-lines-then-echo", options);
    wait_for_the_last_row(&pty);
    let session = pty.session().unwrap();
    let start = Instant::now();
    let mut took = None;
    let mut cols = 81;
    while start.elapsed() < Duration::from_secs(2) && took.is_none() {
        pty.resize(cols, 24);
        cols += 1;
        std::thread::sleep(Duration::from_millis(100));
        if session.lock().unwrap().engine().grid().cols() != 80 {
            took = Some(start.elapsed());
        }
    }
    assert!(took.is_some(), "the engine stayed at 80 columns for 2 s");
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

/// Windows only: resizes faster than conhost repaints leave the engine at the last size asked for.
#[cfg(windows)]
fn resizes_in_a_row_leave_the_engine_at_the_last_size() {
    let (pty, _rec, rx) = spawn("full-then-size-on-line", Options::default());
    wait_for_the_last_row(&pty);
    pty.resize(90, 25);
    pty.resize(91, 26);
    pty.resize(92, 27);
    let session = pty.session().unwrap();
    assert!(eventually(Duration::from_secs(5), || {
        let session = session.lock().unwrap();
        let grid = session.engine().grid();
        (grid.cols(), grid.rows()) == (92, 27)
    }));
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

/// Windows only: conhost repaints the screen after a resize, so a widening that took lines from the
/// history would lose them under the repaint.
#[cfg(windows)]
fn a_conpty_widening_loses_no_line_with_grow_from_history_off() {
    let last = format!("L40-{}", "x".repeat(96));
    let text = text_after_a_conpty_resize(
        "forty-long-lines-then-echo",
        &last,
        Duration::from_millis(800),
        (120, 24),
    );
    for i in 1..=40 {
        let start = format!("L{i}-");
        assert!(
            text.lines().any(|l| l.starts_with(&start)),
            "L{i} is gone: {text:?}"
        );
    }
    // The console repaints the piece of the line across the screen top, so a line the engine also
    // joined across that boundary would hold those cells twice. The console may instead leave that
    // 20-cell piece out, which is the most this resize can cost.
    let cells = text.matches('x').count();
    assert!(
        (40 * 96 - 20..=40 * 96).contains(&cells),
        "{cells} cells: {text:?}"
    );
}

/// Windows only: the same repaint, on a row grow.
#[cfg(windows)]
fn a_conpty_row_grow_loses_no_line_with_grow_from_history_off() {
    let text = text_after_a_conpty_resize(
        "forty-lines-then-echo",
        "L40",
        Duration::from_millis(800),
        (80, 30),
    );
    for i in 1..=40 {
        let line = format!("L{i}");
        assert!(
            text.lines().any(|l| l.trim_end() == line),
            "{line} is gone: {text:?}"
        );
    }
}

/// Windows only: the position the pty reports at start is the one conhost then holds, so a child's
/// own CPR (which conhost answers) counts from it: `START` moves the column on by five.
#[cfg(windows)]
fn conhost_adopts_the_start_cursor() {
    let sink = RawRecorder::default();
    let options = Options {
        start_cursor: justerm_pty::CursorPosition { row: 9, col: 4 },
        ..Options::default()
    };
    let (pty, rx, _exited) = spawn_raw("cpr-then-echo", options, sink.clone());
    // conhost echoes the reply it put in the child's input; once it shows, the line can be ended.
    assert!(
        eventually(Duration::from_secs(10), || sink.text().contains("[10;10R")),
        "{:?}",
        sink.text()
    );
    pty.write(b"\r").unwrap();
    assert!(
        eventually(Duration::from_secs(10), || sink
            .text()
            .contains("GOT:^[[10;10R")),
        "{:?}",
        sink.text()
    );
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
}

/// Windows only: in Frame mode the engine answers the start-up query from its own cursor, and
/// `start_cursor` is not read.
#[cfg(windows)]
fn frame_mode_ignores_the_start_cursor() {
    let options = Options {
        start_cursor: justerm_pty::CursorPosition { row: 9, col: 4 },
        ..Options::default()
    };
    let (pty, _rec, rx) = spawn("cpr-then-echo", options);
    assert!(
        eventually(Duration::from_secs(10), || screen(&pty).contains(";6R")),
        "screen: {:?}",
        screen(&pty)
    );
    pty.write(b"\r").unwrap();
    assert!(
        eventually(Duration::from_secs(10), || screen(&pty)
            .contains("GOT:^[[1;6R")),
        "screen: {:?}",
        screen(&pty)
    );
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
}

/// Unix only: a child's cursor-position query reaches the sink, and only the consumer answers it,
/// even as the very first output, where a Windows pty answers its ConPTY's.
#[cfg(unix)]
fn raw_mode_leaves_a_cpr_to_the_consumer() {
    let sink = RawRecorder::default();
    let (pty, rx, _exited) = spawn_raw("cpr-first-then-echo", Options::default(), sink.clone());
    assert!(eventually(Duration::from_secs(10), || sink
        .text()
        .contains("\x1b[6n")));
    assert!(
        sink.text().starts_with("\x1b[6n"),
        "the query is not the first output: {:?}",
        sink.text()
    );
    std::thread::sleep(Duration::from_millis(300));
    pty.write(b"\x1b[3;7R\r").unwrap();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    let text = sink.text();
    let got = text.split("GOT:").nth(1).unwrap_or_default();
    assert_eq!(
        got.trim_end(),
        "^[[3;7R",
        "the child read something besides the consumer's answer: {text:?}"
    );
}

/// Unix only: on Windows conhost answers a child's DA1 itself, so nothing reaches the consumer.
#[cfg(unix)]
fn raw_mode_leaves_a_query_to_the_consumer() {
    let sink = RawRecorder::default();
    let (pty, rx, _exited) = spawn_raw("query-then-echo", Options::default(), sink.clone());
    assert!(eventually(Duration::from_secs(10), || sink
        .text()
        .contains("\x1b[c")));
    std::thread::sleep(Duration::from_millis(300));
    pty.write(b"\x1b[?1;2c\r").unwrap();
    assert!(
        eventually(Duration::from_secs(10), || sink
            .text()
            .contains("GOT:^[[?1;2c")),
        "{:?}",
        sink.text()
    );
    assert!(
        !sink.text().contains("62;22"),
        "justerm did not answer: {:?}",
        sink.text()
    );
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
}

fn a_paused_raw_sink_gets_nothing_until_resumed() {
    let sink = RawRecorder::default();
    sink.pause.store(true, Ordering::SeqCst);
    let (pty, rx, _exited) = spawn_raw("lines-then-end-on-line", Options::default(), sink.clone());
    assert!(eventually(Duration::from_secs(10), || sink
        .calls
        .load(Ordering::SeqCst)
        >= 1));
    let calls = sink.calls.load(Ordering::SeqCst);
    pty.write(b"\r").unwrap();
    std::thread::sleep(Duration::from_millis(800));
    assert_eq!(
        sink.calls.load(Ordering::SeqCst),
        calls,
        "no output was read while the sink had paused"
    );
    assert!(!sink.text().contains("END-OF-FLOOD"));
    sink.pause.store(false, Ordering::SeqCst);
    let resumed = Instant::now();
    pty.resume();
    let arrived = eventually(Duration::from_secs(10), || {
        sink.text().contains("END-OF-FLOOD")
    });
    let text = sink.text();
    let tail: String = text
        .chars()
        .skip(text.chars().count().saturating_sub(300))
        .collect();
    assert!(
        arrived,
        "resume brings the rest: after {:?}, {} calls and {} bytes, ending {:?}",
        resumed.elapsed(),
        sink.calls.load(Ordering::SeqCst),
        text.len(),
        tail
    );
    pty.terminate();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("terminated");
}

/// Linux only, for the reason [`nothing_is_observed_after_on_exit`] gives.
#[cfg(target_os = "linux")]
fn nothing_reaches_the_raw_sink_after_on_exit() {
    let fed = RecordingDecode::default();
    let seen = Observed::default();
    let options = Options {
        decoder: Some(Box::new(fed.clone())),
        on_output: Some(seen.hook()),
        ..Options::default()
    };
    let sink = RawRecorder::default();
    let (_pty, rx, _exited) = spawn_raw("orphan-prints-late", options, sink.clone());
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the child exits");
    let calls = sink.calls.load(Ordering::SeqCst);
    std::thread::sleep(Duration::from_millis(2500));
    assert!(
        String::from_utf8_lossy(&fed.0.lock().unwrap()).contains("LATE-OUTPUT"),
        "positive control: the reader did read output that arrived after on_exit"
    );
    assert_eq!(sink.calls.load(Ordering::SeqCst), calls);
    assert!(!sink.text().contains("LATE-OUTPUT"), "{:?}", sink.text());
    assert!(!String::from_utf8_lossy(&seen.bytes.lock().unwrap()).contains("LATE-OUTPUT"));
}

/// Not on macOS: there the child cannot finish exiting while its output is unread, so the exit
/// waits for `resume` ([`a_child_that_exits_while_paused_loses_nothing_once_resumed`]).
#[cfg(not(target_os = "macos"))]
fn a_child_that_exits_while_the_reader_is_paused_is_drained_and_reported() {
    let sink = RawRecorder::default();
    sink.pause.store(true, Ordering::SeqCst);
    let (_pty, rx, _exited) = spawn_raw("lines-then-exit", Options::default(), sink.clone());
    rx.recv_timeout(Duration::from_secs(20))
        .expect("an exit is reported while paused");
    assert!(
        sink.text().contains("END-OF-OUTPUT"),
        "drained before on_exit: {:?}",
        sink.text()
    );
}

fn a_child_that_exits_while_paused_loses_nothing_once_resumed() {
    let sink = RawRecorder::default();
    sink.pause.store(true, Ordering::SeqCst);
    let (pty, rx, exited) = spawn_raw("lines-then-exit", Options::default(), sink.clone());
    assert!(eventually(Duration::from_secs(10), || sink
        .calls
        .load(Ordering::SeqCst)
        >= 1));
    std::thread::sleep(Duration::from_millis(1000));
    sink.pause.store(false, Ordering::SeqCst);
    pty.resume();
    rx.recv_timeout(Duration::from_secs(20))
        .expect("the exit is reported once reading resumes");
    assert!(exited.load(Ordering::SeqCst));
    assert!(
        sink.text().contains("END-OF-OUTPUT"),
        "the tail survived the child's exit: {:?}",
        sink.text()
    );
}

fn terminate_ends_a_paused_raw_pty() {
    ends_a_paused_raw_pty(Pty::terminate);
}

fn terminate_tree_ends_a_paused_raw_pty() {
    ends_a_paused_raw_pty(Pty::terminate_tree);
}

fn ends_a_paused_raw_pty(end: fn(&Pty)) {
    let sink = RawRecorder::default();
    sink.pause.store(true, Ordering::SeqCst);
    let (pty, rx, _exited) = spawn_raw("flood-then-sleep", with_a_job(), sink.clone());
    assert!(eventually(Duration::from_secs(10), || sink
        .calls
        .load(Ordering::SeqCst)
        >= 1));
    std::thread::sleep(Duration::from_millis(300));
    end(&pty);
    rx.recv_timeout(Duration::from_secs(5))
        .expect("the child ends without a resume");
}

fn main() {
    if let Ok(mode) = std::env::var(HELPER) {
        helper(&mode);
        return;
    }
    // Extended below on Unix only.
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut tests: Vec<(&str, fn())> = vec![
        (
            "the_childs_output_reaches_the_sink_as_a_frame",
            the_childs_output_reaches_the_sink_as_a_frame,
        ),
        ("the_exit_code_is_reported", the_exit_code_is_reported),
        (
            "a_write_after_the_exit_fails_with_broken_pipe",
            a_write_after_the_exit_fails_with_broken_pipe,
        ),
        (
            "a_child_that_exits_reports_no_read_error",
            a_child_that_exits_reports_no_read_error,
        ),
        (
            "frames_arrive_on_the_default_timer_while_the_child_runs",
            frames_arrive_on_the_default_timer_while_the_child_runs,
        ),
        (
            "a_quiet_child_sends_no_frames",
            a_quiet_child_sends_no_frames,
        ),
        ("the_pump_period_is_honoured", the_pump_period_is_honoured),
        (
            "terminate_ends_the_child_and_reports_its_exit",
            terminate_ends_the_child_and_reports_its_exit,
        ),
        (
            "the_session_stays_readable_after_exit",
            the_session_stays_readable_after_exit,
        ),
        (
            "output_written_just_before_exit_still_arrives",
            output_written_just_before_exit_still_arrives,
        ),
        ("no_frame_follows_on_exit", no_frame_follows_on_exit),
        (
            "dropping_the_pty_terminates_the_child_and_still_reports_its_exit",
            dropping_the_pty_terminates_the_child_and_still_reports_its_exit,
        ),
        (
            "terminate_ends_a_child_that_ignores_sighup",
            terminate_ends_a_child_that_ignores_sighup,
        ),
        (
            "a_missing_program_is_an_error_not_a_running_pty",
            a_missing_program_is_an_error_not_a_running_pty,
        ),
        (
            "bytes_the_consumer_writes_reach_the_child",
            bytes_the_consumer_writes_reach_the_child,
        ),
        (
            "a_resize_reaches_the_child_at_the_new_size",
            a_resize_reaches_the_child_at_the_new_size,
        ),
        (
            "a_too_narrow_resize_reaches_the_child_at_the_adopted_size",
            a_too_narrow_resize_reaches_the_child_at_the_adopted_size,
        ),
        (
            "a_screen_resize_leaves_the_child_at_its_size_until_resize_child",
            a_screen_resize_leaves_the_child_at_its_size_until_resize_child,
        ),
        (
            "resize_child_tells_the_child_the_width_the_engine_raised",
            resize_child_tells_the_child_the_width_the_engine_raised,
        ),
        (
            "both_resize_halves_still_resize_the_session_after_exit",
            both_resize_halves_still_resize_the_session_after_exit,
        ),
        (
            "raw_mode_has_no_screen_to_resize_apart_from_the_child",
            raw_mode_has_no_screen_to_resize_apart_from_the_child,
        ),
        (
            "the_decoder_sees_the_output_before_the_engine",
            the_decoder_sees_the_output_before_the_engine,
        ),
        (
            "the_encoder_sees_what_the_consumer_writes",
            the_encoder_sees_what_the_consumer_writes,
        ),
        (
            "utf8_passes_through_without_a_hook",
            utf8_passes_through_without_a_hook,
        ),
    ];
    tests.extend([
        (
            "the_observer_sees_exactly_what_the_engine_was_fed",
            the_observer_sees_exactly_what_the_engine_was_fed as fn(),
        ),
        (
            "a_recording_of_the_output_and_the_sizes_replays_to_the_engines_own_state",
            a_recording_of_the_output_and_the_sizes_replays_to_the_engines_own_state as fn(),
        ),
        (
            "the_observer_sees_exactly_what_the_raw_sink_got",
            the_observer_sees_exactly_what_the_raw_sink_got as fn(),
        ),
        (
            "the_tick_runs_with_the_session_before_the_pump_and_stops_at_exit",
            the_tick_runs_with_the_session_before_the_pump_and_stops_at_exit as fn(),
        ),
        (
            "what_on_resized_holds_is_released_before_the_exit_while_the_pty_is_held",
            what_on_resized_holds_is_released_before_the_exit_while_the_pty_is_held as fn(),
        ),
        (
            "the_tick_runs_without_a_session_in_raw_mode",
            the_tick_runs_without_a_session_in_raw_mode as fn(),
        ),
        (
            "raw_mode_hands_the_output_to_the_sink_with_no_session",
            raw_mode_hands_the_output_to_the_sink_with_no_session as fn(),
        ),
        (
            "a_paused_raw_sink_gets_nothing_until_resumed",
            a_paused_raw_sink_gets_nothing_until_resumed as fn(),
        ),
        (
            "a_child_that_exits_while_paused_loses_nothing_once_resumed",
            a_child_that_exits_while_paused_loses_nothing_once_resumed as fn(),
        ),
        (
            "terminate_ends_a_paused_raw_pty",
            terminate_ends_a_paused_raw_pty as fn(),
        ),
        (
            "terminate_tree_ends_a_paused_raw_pty",
            terminate_tree_ends_a_paused_raw_pty as fn(),
        ),
        (
            "terminate_tree_ends_a_child_that_ignores_sighup",
            terminate_tree_ends_a_child_that_ignores_sighup as fn(),
        ),
        (
            "a_raw_sink_may_resize_from_inside_its_own_calls",
            a_raw_sink_may_resize_from_inside_its_own_calls as fn(),
        ),
    ]);
    #[cfg(not(target_os = "macos"))]
    tests.push((
        "a_child_that_exits_while_the_reader_is_paused_is_drained_and_reported",
        a_child_that_exits_while_the_reader_is_paused_is_drained_and_reported as fn(),
    ));
    #[cfg(target_os = "linux")]
    tests.extend([
        (
            "nothing_is_observed_after_on_exit",
            nothing_is_observed_after_on_exit as fn(),
        ),
        (
            "nothing_reaches_the_raw_sink_after_on_exit",
            nothing_reaches_the_raw_sink_after_on_exit as fn(),
        ),
    ]);
    #[cfg(windows)]
    tests.extend([
        (
            "a_raw_child_starts_with_no_consumer_write",
            a_raw_child_starts_with_no_consumer_write as fn(),
        ),
        (
            "a_raw_resize_during_output_loses_and_doubles_no_line",
            a_raw_resize_during_output_loses_and_doubles_no_line as fn(),
        ),
        (
            "a_recording_of_a_resize_during_output_lacks_no_line",
            a_recording_of_a_resize_during_output_lacks_no_line as fn(),
        ),
        (
            "a_raw_grow_of_a_screen_that_is_not_full_puts_no_blank_row_in_the_history",
            a_raw_grow_of_a_screen_that_is_not_full_puts_no_blank_row_in_the_history as fn(),
        ),
        (
            "a_conpty_resize_right_after_output_loses_no_row",
            a_conpty_resize_right_after_output_loses_no_row as fn(),
        ),
        (
            "a_resize_no_repaint_answers_still_reaches_the_engine",
            a_resize_no_repaint_answers_still_reaches_the_engine as fn(),
        ),
        (
            "a_resize_just_before_the_exit_still_reaches_the_engine",
            a_resize_just_before_the_exit_still_reaches_the_engine as fn(),
        ),
        (
            "a_resize_screen_replaces_a_size_waiting_for_a_repaint",
            a_resize_screen_replaces_a_size_waiting_for_a_repaint as fn(),
        ),
        (
            "resize_child_tells_the_size_waiting_for_a_repaint",
            resize_child_tells_the_size_waiting_for_a_repaint as fn(),
        ),
        (
            "a_resize_before_the_first_paint_leaves_the_scrollback_empty",
            a_resize_before_the_first_paint_leaves_the_scrollback_empty as fn(),
        ),
        (
            "a_grow_with_the_cursor_above_the_last_row_puts_no_blank_row_in_the_history",
            a_grow_with_the_cursor_above_the_last_row_puts_no_blank_row_in_the_history as fn(),
        ),
        (
            "repeated_resizes_do_not_extend_the_wait_for_a_repaint",
            repeated_resizes_do_not_extend_the_wait_for_a_repaint as fn(),
        ),
        (
            "resizes_in_a_row_leave_the_engine_at_the_last_size",
            resizes_in_a_row_leave_the_engine_at_the_last_size as fn(),
        ),
        (
            "a_conpty_widening_loses_no_line_with_grow_from_history_off",
            a_conpty_widening_loses_no_line_with_grow_from_history_off as fn(),
        ),
        (
            "a_conpty_row_grow_loses_no_line_with_grow_from_history_off",
            a_conpty_row_grow_loses_no_line_with_grow_from_history_off as fn(),
        ),
        (
            "conhost_adopts_the_start_cursor",
            conhost_adopts_the_start_cursor as fn(),
        ),
        (
            "frame_mode_ignores_the_start_cursor",
            frame_mode_ignores_the_start_cursor as fn(),
        ),
        (
            "terminate_tree_ends_the_child_and_what_it_started",
            terminate_tree_ends_the_child_and_what_it_started as fn(),
        ),
        (
            "terminate_tree_ends_what_a_git_bash_started",
            terminate_tree_ends_what_a_git_bash_started as fn(),
        ),
        (
            "terminate_with_a_job_leaves_what_the_child_started",
            terminate_with_a_job_leaves_what_the_child_started as fn(),
        ),
        (
            "dropping_the_pty_with_a_job_leaves_what_the_child_started",
            dropping_the_pty_with_a_job_leaves_what_the_child_started as fn(),
        ),
        (
            "terminate_tree_with_no_job_ends_only_the_child",
            terminate_tree_with_no_job_ends_only_the_child as fn(),
        ),
        (
            "terminate_tree_after_the_exit_ends_nothing",
            terminate_tree_after_the_exit_ends_nothing as fn(),
        ),
    ]);
    #[cfg(unix)]
    tests.extend([
        (
            "a_drag_back_to_the_childs_size_still_signals_the_child_once",
            a_drag_back_to_the_childs_size_still_signals_the_child_once as fn(),
        ),
        (
            "raw_mode_leaves_a_query_to_the_consumer",
            raw_mode_leaves_a_query_to_the_consumer as fn(),
        ),
        (
            "raw_mode_leaves_a_cpr_to_the_consumer",
            raw_mode_leaves_a_cpr_to_the_consumer as fn(),
        ),
        (
            "a_byte_the_decoder_still_holds_at_the_end_is_flushed",
            a_byte_the_decoder_still_holds_at_the_end_is_flushed as fn(),
        ),
        (
            "a_legacy_character_split_across_reads_is_decoded_whole",
            a_legacy_character_split_across_reads_is_decoded_whole as fn(),
        ),
        (
            "a_query_from_the_child_is_answered",
            a_query_from_the_child_is_answered as fn(),
        ),
        (
            "a_reply_the_pump_drains_reaches_the_child",
            a_reply_the_pump_drains_reaches_the_child as fn(),
        ),
    ]);
    let filter: Vec<String> = std::env::args()
        .skip(1)
        .filter(|a| !a.starts_with('-'))
        .collect();
    let mut failed = Vec::new();
    for (name, test) in tests {
        if !filter.is_empty() && !filter.iter().any(|f| name.contains(f.as_str())) {
            continue;
        }
        let ok = std::panic::catch_unwind(test).is_ok();
        println!("test {name} ... {}", if ok { "ok" } else { "FAILED" });
        if !ok {
            failed.push(name);
        }
    }
    if failed.is_empty() {
        println!("test result: ok.");
    } else {
        println!("test result: FAILED. failures: {failed:?}");
        std::process::exit(101);
    }
}
