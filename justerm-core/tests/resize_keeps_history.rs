//! A resize leaves the history alone when nothing below the cursor pushed it out, and
//! `Engine::set_grow_from_history(false)` stops every resize from taking rows out of it (#1100).

use justerm_core::Engine;

fn row(t: &Engine, r: usize) -> String {
    t.grid()
        .row(r)
        .iter()
        .map(|c| c.c())
        .collect::<String>()
        .trim_end()
        .to_string()
}

fn cursor_row(t: &Engine) -> usize {
    t.cursor().row
}

fn lines(t: &mut Engine, n: usize) {
    for i in 1..=n {
        t.feed(format!("L{i}\r\n").as_bytes());
    }
}

/// 80x24, 40 lines, then a clear and a prompt: 17 lines of history, the prompt on row 0.
fn cleared() -> Engine {
    let mut t = Engine::new(80, 24);
    lines(&mut t, 40);
    t.feed(b"\x1b[H\x1b[2J$ ");
    assert_eq!((t.scrollback_len(), cursor_row(&t)), (17, 0));
    t
}

#[test]
fn a_row_grow_over_a_cleared_screen_keeps_the_history() {
    let mut t = cleared();
    t.resize(80, 30);
    assert_eq!(t.scrollback_len(), 17);
    assert_eq!(cursor_row(&t), 0);
    assert_eq!(row(&t, 0), "$");
    assert_eq!(row(&t, 29), "");
}

#[test]
fn a_column_change_over_a_cleared_screen_keeps_the_history() {
    for cols in [100, 60] {
        let mut t = cleared();
        t.resize(cols, 24);
        assert_eq!(t.scrollback_len(), 17, "{cols} columns");
        assert_eq!(cursor_row(&t), 0, "{cols} columns");
        assert_eq!(row(&t, 0), "$", "{cols} columns");
    }
}

/// `count` lines of 70+ cells, each wrapping at 40 columns, cleared.
fn long_lines_cleared(cols: usize, count: usize) -> Engine {
    let mut t = Engine::new(cols, 24);
    for i in 1..=count {
        t.feed(format!("L{i}-{}\r\n", "x".repeat(70)).as_bytes());
    }
    t.feed(b"\x1b[H\x1b[2J$ ");
    t
}

#[test]
fn history_that_rewraps_stays_in_the_history() {
    let mut t = long_lines_cleared(80, 40);
    assert_eq!(t.scrollback_len(), 17);
    t.resize(40, 24);
    // 17 logical lines, each two rows at 40 columns.
    assert_eq!(t.scrollback_len(), 34);
    assert_eq!(cursor_row(&t), 0);
    assert_eq!(row(&t, 0), "$");

    let mut t = long_lines_cleared(40, 40);
    assert_eq!(t.scrollback_len(), 57);
    t.resize(80, 24);
    // 57 rows at 40 columns are 28 two-row lines and the head of a 29th: 29 rows at 80.
    assert_eq!(t.scrollback_len(), 29);
    assert_eq!(cursor_row(&t), 0);
    assert_eq!(row(&t, 0), "$");
}

#[test]
fn a_blank_screen_keeps_the_cursor_on_its_row() {
    let mut t = Engine::new(80, 24);
    lines(&mut t, 40);
    t.feed(b"\x1b[H\x1b[2J\x1b[6;6H");
    t.resize(100, 24);
    assert_eq!(t.scrollback_len(), 17);
    assert_eq!((t.cursor().row, t.cursor().col), (5, 5));
    t.resize(100, 30);
    assert_eq!(t.scrollback_len(), 17);
    assert_eq!((t.cursor().row, t.cursor().col), (5, 5));
}

#[test]
fn output_above_the_cursor_widened_keeps_the_history() {
    let mut t = cleared();
    t.feed(b"a\r\nb\r\n$ ");
    t.resize(100, 24);
    assert_eq!(t.scrollback_len(), 17);
    assert_eq!(cursor_row(&t), 2);
    assert_eq!(row(&t, 1), "b");
}

#[test]
fn a_screen_that_narrows_past_its_rows_still_sends_its_top_to_history() {
    let mut t = Engine::new(80, 6);
    lines(&mut t, 8);
    t.feed(b"\x1b[H\x1b[2J");
    for _ in 0..4 {
        t.feed(format!("{}\r\n", "y".repeat(79)).as_bytes());
    }
    assert_eq!(t.scrollback_len(), 3);
    assert_eq!(cursor_row(&t), 4);
    t.resize(40, 6);
    // 3 history rows, 8 rows of content, the cursor's blank row: 12 rows, 6 on the screen.
    assert_eq!(t.scrollback_len(), 6);
    assert_eq!(cursor_row(&t), 5);
}

#[test]
fn a_cursor_on_the_last_row_still_takes_a_grow_from_history() {
    let mut t = Engine::new(80, 24);
    lines(&mut t, 40);
    assert_eq!(cursor_row(&t), 23);
    t.resize(80, 30);
    assert_eq!(t.scrollback_len(), 11);
    assert_eq!(cursor_row(&t), 29);
    assert_eq!(row(&t, 0), "L12");
}

#[test]
fn content_below_the_cursor_still_takes_a_grow_from_history() {
    let mut t = Engine::new(80, 24);
    lines(&mut t, 40);
    t.feed(b"\x1b[5;1H");
    t.resize(80, 30);
    assert_eq!(t.scrollback_len(), 11);
    assert_eq!(cursor_row(&t), 10);
    assert_eq!(row(&t, 0), "L12");
}

#[test]
fn a_row_with_only_a_background_counts_as_blank_below_the_cursor() {
    let mut t = cleared();
    t.feed(b"\x1b[44m\x1b[10;1H\x1b[2K\x1b[0m\x1b[1;3H");
    t.resize(80, 30);
    assert_eq!(t.scrollback_len(), 17);
    assert_eq!(cursor_row(&t), 0);
}

#[test]
fn a_row_shrink_with_nothing_below_the_cursor_is_unchanged() {
    let mut t = cleared();
    t.resize(80, 20);
    assert_eq!(t.scrollback_len(), 17);
    assert_eq!(cursor_row(&t), 0);
    assert_eq!(row(&t, 0), "$");
}

#[test]
fn the_primary_keeps_its_history_while_the_alt_screen_is_up() {
    let mut t = cleared();
    t.feed(b"\x1b[?1049h\x1b[12;1Halt");
    t.resize(80, 30);
    assert_eq!(t.scrollback_len(), 17);
    t.feed(b"\x1b[?1049l");
    assert_eq!(cursor_row(&t), 0);
    assert_eq!(row(&t, 0), "$");
}

/// 80x24, 40 lines, no clear, setting off: 17 lines of history, the cursor on the last row.
fn full_no_grow() -> Engine {
    let mut t = Engine::new(80, 24);
    t.set_grow_from_history(false);
    lines(&mut t, 40);
    assert_eq!((t.scrollback_len(), cursor_row(&t)), (17, 23));
    t
}

#[test]
fn the_setting_is_on_by_default_and_reads_back() {
    let mut t = Engine::new(80, 24);
    assert!(t.grow_from_history());
    t.set_grow_from_history(false);
    assert!(!t.grow_from_history());
    t.set_grow_from_history(true);
    assert!(t.grow_from_history());
}

#[test]
fn off_a_row_grow_adds_blank_rows_at_the_bottom() {
    let mut t = full_no_grow();
    t.resize(80, 30);
    assert_eq!(t.scrollback_len(), 17);
    assert_eq!(cursor_row(&t), 23);
    assert_eq!(row(&t, 0), "L18");
    assert_eq!(row(&t, 22), "L40");
    for r in 23..30 {
        assert_eq!(row(&t, r), "", "row {r}");
    }
}

#[test]
fn off_a_row_grow_with_content_below_the_cursor_takes_nothing_from_history() {
    let mut t = full_no_grow();
    t.feed(b"\x1b[5;1H");
    t.resize(80, 30);
    assert_eq!(t.scrollback_len(), 17);
    assert_eq!(cursor_row(&t), 4);
    assert_eq!(row(&t, 0), "L18");
}

#[test]
fn off_a_grow_in_both_axes_takes_nothing_from_history() {
    let mut t = full_no_grow();
    t.resize(100, 30);
    assert_eq!(t.scrollback_len(), 17);
    assert_eq!(cursor_row(&t), 23);
    assert_eq!(row(&t, 0), "L18");
}

#[test]
fn off_a_row_shrink_still_sends_rows_to_history() {
    let mut t = full_no_grow();
    t.resize(80, 20);
    assert_eq!(t.scrollback_len(), 21);
    assert_eq!(cursor_row(&t), 19);
}

#[test]
fn off_the_primary_takes_nothing_from_history_while_the_alt_screen_is_up() {
    let mut t = full_no_grow();
    t.feed(b"\x1b[?1049h");
    t.resize(80, 30);
    assert_eq!(t.scrollback_len(), 17);
    t.feed(b"\x1b[?1049l");
    assert_eq!(cursor_row(&t), 23);
    assert_eq!(row(&t, 0), "L18");
}

#[test]
fn the_setting_survives_a_full_reset_and_still_governs_a_grow() {
    let mut t = Engine::new(80, 24);
    t.set_grow_from_history(false);
    t.feed(b"\x1bc");
    assert!(!t.grow_from_history());
    lines(&mut t, 40);
    t.resize(80, 30);
    assert_eq!(t.scrollback_len(), 17);
    assert_eq!(cursor_row(&t), 23);
}

#[test]
fn off_a_widening_with_no_rows_to_add_takes_nothing_from_history() {
    let mut t = Engine::new(4, 3);
    t.set_grow_from_history(false);
    // History `a`..`d`, a line wrapped over two rows, the cursor on the blank last row.
    t.feed(b"a\r\nb\r\nc\r\nd\r\nefghij\r\n");
    assert_eq!(t.scrollback_len(), 4);
    assert_eq!(cursor_row(&t), 2);
    t.resize(8, 3);
    assert_eq!(t.scrollback_len(), 4);
    assert_eq!(cursor_row(&t), 1);
    assert_eq!(row(&t, 0), "efghij");
}

#[test]
fn off_a_column_change_cuts_a_line_across_the_screen_top() {
    // 40 lines of two rows each and a blank cursor row: 57 rows of history, the last the head of
    // L29, whose tail is the top screen row.
    let mut t = lines_of_two_rows_off();
    let before = glyphs(&t);
    t.resize(80, 24);
    assert_eq!(t.scrollback_len(), 29);
    assert_eq!(cursor_row(&t), 12);
    assert_eq!(row(&t, 0), "x".repeat(34));
    let head = format!("L29-{}", "x".repeat(36));
    let text = t.accessible_text();
    assert!(text.lines().any(|l| l.trim_end() == head), "{text:?}");
    assert_eq!(glyphs(&t), before);
}

#[test]
fn off_a_rows_only_grow_leaves_a_line_across_the_screen_top_joined() {
    let mut t = lines_of_two_rows_off();
    t.resize(40, 30);
    assert_eq!(t.scrollback_len(), 57);
    let whole = format!("L29-{}", "x".repeat(70));
    let text = t.accessible_text();
    assert!(text.lines().any(|l| l.trim_end() == whole), "{text:?}");
}

/// 40x24, setting off, 40 lines of two rows each.
fn lines_of_two_rows_off() -> Engine {
    let mut t = Engine::new(40, 24);
    t.set_grow_from_history(false);
    for i in 1..=40 {
        t.feed(format!("L{i}-{}\r\n", "x".repeat(70)).as_bytes());
    }
    assert_eq!(t.scrollback_len(), 57);
    t
}

#[test]
fn both_clear_sequences_keep_the_history_across_a_resize() {
    for (cols, rows) in [(80, 30), (100, 24), (60, 24), (80, 20)] {
        let mut t = Engine::new(80, 24);
        lines(&mut t, 40);
        t.set_erase_saved_lines(false);
        t.feed(b"\x1b[H\x1b[2J\x1b[3J$ ");
        t.resize(cols, rows);
        assert_eq!(t.scrollback_len(), 17, "{cols}x{rows}");
        assert_eq!(cursor_row(&t), 0, "{cols}x{rows}");
        assert_eq!(row(&t, 0), "$", "{cols}x{rows}");
    }
}

#[test]
fn a_blank_screen_top_under_a_line_from_history_keeps_it_in_the_history() {
    let mut t = Engine::new(4, 3);
    // `cccc` is the last history row and continues into the top screen row, `dddd`.
    t.feed(b"a\r\nb\r\nccccdddd\r\ne\r\n\x1b[2;1H\x1b[J");
    assert_eq!(t.scrollback_len(), 3);
    t.resize(8, 3);
    assert_eq!(t.scrollback_len(), 3);
    assert_eq!(cursor_row(&t), 0);
    assert_eq!(row(&t, 0), "");
    assert!(t.accessible_text().contains("ccccdddd"));
}

#[test]
fn a_cursor_on_a_line_across_the_screen_top_stays_on_that_line() {
    let mut t = Engine::new(4, 3);
    // A `redraw=0` prompt lets the cursor's own line re-split, and it starts in the history.
    t.feed(b"aaaabbbbccccd\x1b[2;1H\x1b[J\x1b[1;4H\x1b]133;A;redraw=0\x07");
    assert_eq!(t.scrollback_len(), 1);
    assert_eq!((t.cursor().row, t.cursor().col), (0, 3));
    t.resize(16, 3);
    assert_eq!(t.scrollback_len(), 0);
    assert_eq!(row(&t, 0), "aaaabbbb");
    assert_eq!((t.cursor().row, t.cursor().col), (0, 7));
}

/// `count` lines of 100 cells at 80 columns, the last history row the head of a line.
fn hundred_cell_lines() -> Engine {
    let mut t = Engine::new(80, 24);
    for i in 1..=40 {
        t.feed(format!("L{i}-{}\r\n", "x".repeat(96)).as_bytes());
    }
    assert_eq!(t.scrollback_len(), 57);
    t
}

fn glyphs(t: &Engine) -> usize {
    t.accessible_text()
        .chars()
        .filter(|c| !c.is_whitespace())
        .count()
}

#[test]
fn a_clear_then_a_narrowing_loses_no_cell_of_the_history() {
    let mut t = hundred_cell_lines();
    t.feed(b"\x1b[H\x1b[2J$ ");
    let before = glyphs(&t);
    t.resize(40, 24);
    assert_eq!(glyphs(&t), before);
    assert_eq!(cursor_row(&t), 0);
}

#[test]
fn output_after_a_clear_does_not_join_the_last_history_line() {
    let mut t = hundred_cell_lines();
    t.feed(b"\x1b[H\x1b[2Ja\r\nb\r\n$ ");
    assert!(
        !t.accessible_text()
            .lines()
            .any(|l| l.ends_with('a') && l.len() > 1)
    );
    t.resize(100, 24);
    assert_eq!(row(&t, 0), "a");
    assert_eq!(t.scrollback_len(), 29);
}

fn full_ten_by_four() -> Engine {
    let mut t = Engine::new(10, 4);
    t.feed(b"h1\r\nh2\r\nh3\r\nh4\r\ns1\r\ns2\r\ns3\r\ns4");
    assert_eq!((t.scrollback_len(), cursor_row(&t)), (4, 3));
    t
}

fn screen(t: &Engine) -> Vec<String> {
    (0..t.grid().rows()).map(|r| row(t, r)).collect()
}

fn numbered(t: &mut Engine, n: usize) {
    let text = (1..=n)
        .map(|i| format!("n{i}"))
        .collect::<Vec<_>>()
        .join("\r\n");
    t.feed(text.as_bytes());
}

#[test]
fn a_grow_after_an_erase_from_the_last_row_takes_nothing_from_before_it() {
    let mut t = full_ten_by_four();
    t.feed(b"\x1b[2J");
    t.resize(10, 8);
    assert_eq!(t.scrollback_len(), 4);
    assert_eq!(cursor_row(&t), 3);
    assert_eq!(screen(&t), vec![""; 8]);
}

#[test]
fn an_erase_from_home_on_a_one_row_screen_holds_the_history_too() {
    let mut t = Engine::new(10, 1);
    t.feed(b"h1\r\nh2\r\nh3\x1b[H\x1b[J");
    assert_eq!(t.scrollback_len(), 2);
    t.resize(10, 4);
    assert_eq!(t.scrollback_len(), 2);
    assert_eq!(cursor_row(&t), 0);
    assert_eq!(screen(&t), vec![""; 4]);
}

#[test]
fn rows_scrolled_out_after_the_erase_still_come_back_on_a_grow() {
    let mut t = full_ten_by_four();
    t.feed(b"\x1b[2J\x1b[H");
    numbered(&mut t, 6);
    assert_eq!((t.scrollback_len(), cursor_row(&t)), (6, 3));
    t.resize(10, 8);
    assert_eq!(t.scrollback_len(), 4);
    assert_eq!(cursor_row(&t), 5);
    assert_eq!(screen(&t), ["n1", "n2", "n3", "n4", "n5", "n6", "", ""]);
}

#[test]
fn a_widening_after_the_erase_takes_nothing_from_before_it() {
    let mut t = full_ten_by_four();
    t.feed(b"\x1b[2J\x1b[H");
    t.feed(format!("{}\r\n{}", "a".repeat(20), "c".repeat(20)).as_bytes());
    assert_eq!((t.scrollback_len(), cursor_row(&t)), (4, 3));
    t.resize(20, 4);
    assert_eq!(t.scrollback_len(), 4);
    assert_eq!(row(&t, 0), "a".repeat(20));
}

#[test]
fn what_is_held_back_follows_a_column_change() {
    for (cols, history, alt) in [(5, 8, false), (20, 2, false), (5, 8, true), (20, 2, true)] {
        let mut t = Engine::new(10, 4);
        t.feed(
            format!(
                "{}\r\n{}\r\ns1\r\ns2\r\ns3\r\ns4",
                "A".repeat(20),
                "C".repeat(20)
            )
            .as_bytes(),
        );
        assert_eq!((t.scrollback_len(), cursor_row(&t)), (4, 3));
        t.feed(b"\x1b[2J");
        if alt {
            t.feed(b"\x1b[?1049h");
        }
        t.resize(cols, 4);
        assert_eq!(t.scrollback_len(), history, "{cols} columns, alt {alt}");
        t.resize(cols, 8);
        t.feed(b"\x1b[?1049l");
        assert_eq!(
            t.scrollback_len(),
            history,
            "{cols} columns, alt {alt}, grown"
        );
        assert_eq!(screen(&t), vec![""; 8], "{cols} columns, alt {alt}, grown");
    }
}

#[test]
fn what_is_held_back_leaves_with_the_rows_the_cap_evicts() {
    let mut t = Engine::with_scrollback(10, 4, 6);
    t.feed(b"h1\r\nh2\r\nh3\r\nh4\r\ns1\r\ns2\r\ns3\r\ns4\x1b[2J\x1b[H");
    numbered(&mut t, 10);
    assert_eq!((t.scrollback_len(), cursor_row(&t)), (6, 3));
    t.resize(10, 8);
    assert_eq!(t.scrollback_len(), 2);
    assert_eq!(
        screen(&t),
        ["n3", "n4", "n5", "n6", "n7", "n8", "n9", "n10"]
    );
}

#[test]
fn nothing_is_held_back_once_the_history_is_dropped() {
    for name in ["RIS", "ED 3", "Engine::clear"] {
        let mut t = full_ten_by_four();
        t.feed(b"\x1b[2J");
        match name {
            "RIS" => t.feed(b"\x1bc"),
            "ED 3" => t.feed(b"\x1b[3J"),
            _ => assert!(t.clear()),
        }
        assert_eq!(t.scrollback_len(), 0, "{name}");
        t.feed(b"\x1b[H");
        numbered(&mut t, 6);
        assert_eq!((t.scrollback_len(), cursor_row(&t)), (2, 3), "{name}");
        t.resize(10, 8);
        assert_eq!(t.scrollback_len(), 0, "{name}");
        assert_eq!(
            screen(&t),
            ["n1", "n2", "n3", "n4", "n5", "n6", "", ""],
            "{name}"
        );
    }
}

#[test]
fn an_erase_on_the_alt_screen_leaves_the_primary_history_to_a_grow() {
    let mut t = full_ten_by_four();
    t.feed(b"\x1b[?1049h\x1b[2J\x1b[?1049l");
    t.resize(10, 8);
    assert_eq!(t.scrollback_len(), 0);
    assert_eq!(row(&t, 0), "h1");
}

#[test]
fn a_grow_while_the_alt_screen_is_up_takes_nothing_from_before_the_erase() {
    let mut t = full_ten_by_four();
    t.feed(b"\x1b[2J\x1b[?1049h");
    t.resize(10, 8);
    t.feed(b"\x1b[?1049l");
    assert_eq!(t.scrollback_len(), 4);
    assert_eq!(cursor_row(&t), 3);
    assert_eq!(screen(&t), vec![""; 8]);
}

#[test]
fn what_is_held_back_leaves_with_the_rows_a_shrink_evicts() {
    let mut t = Engine::with_scrollback(10, 4, 6);
    t.feed(b"h1\r\nh2\r\nh3\r\nh4\r\ns1\r\ns2\r\ns3\r\ns4\x1b[2J\x1b[H");
    numbered(&mut t, 4);
    t.resize(10, 1);
    assert_eq!(t.scrollback_len(), 6);
    t.resize(10, 4);
    assert_eq!(t.scrollback_len(), 3);
    assert_eq!(screen(&t), ["n1", "n2", "n3", "n4"]);
}
