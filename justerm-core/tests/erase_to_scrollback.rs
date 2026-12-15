use justerm_core::{Engine, SelectionType, Side, TermEvent};

fn row_text(e: &Engine, row: usize) -> String {
    e.viewport_line(row)
        .iter()
        .map(|c| c.c())
        .collect::<String>()
        .trim_end()
        .to_string()
}

fn screen(e: &Engine, rows: usize) -> Vec<String> {
    (0..rows).map(|r| row_text(e, r)).collect()
}

fn history(e: &mut Engine) -> Vec<String> {
    let n = e.scrollback_len();
    let lines = (0..n)
        .map(|i| {
            e.scroll_to_bottom();
            e.scroll_up(n - i);
            row_text(e, 0)
        })
        .collect();
    e.scroll_to_bottom();
    lines
}

fn pushing(cols: usize, rows: usize) -> Engine {
    let mut e = Engine::new(cols, rows);
    e.set_erase_to_scrollback(true);
    e
}

fn with_a_gap_and_a_blank_tail() -> Engine {
    let mut e = pushing(10, 5);
    e.feed(b"a\r\nb\r\n\r\nc");
    assert_eq!(e.scrollback_len(), 0, "precondition");
    e
}

#[test]
fn ed2_pushes_the_rows_down_to_the_last_non_empty_one() {
    let mut e = with_a_gap_and_a_blank_tail();

    e.feed(b"\x1b[2J");

    assert_eq!(e.scrollback_len(), 4, "the blank tail row stays out");
    assert_eq!(history(&mut e), ["a", "b", "", "c"]);
    assert_eq!(screen(&e, 5), ["", "", "", "", ""]);
    assert_eq!((e.cursor().row, e.cursor().col), (3, 1));
}

#[test]
fn ed0_at_home_pushes_the_same_rows() {
    let mut e = with_a_gap_and_a_blank_tail();

    e.feed(b"\x1b[H\x1b[J");

    assert_eq!(history(&mut e), ["a", "b", "", "c"]);
    assert_eq!(screen(&e, 5), ["", "", "", "", ""]);
    assert_eq!((e.cursor().row, e.cursor().col), (0, 0));
}

#[test]
fn ed0_away_from_home_erases_in_place() {
    let mut e = with_a_gap_and_a_blank_tail();

    e.feed(b"\x1b[1;2H\x1b[J");

    assert_eq!(e.scrollback_len(), 0);
    assert_eq!(screen(&e, 5), ["a", "", "", "", ""]);
}

#[test]
fn ed0_at_the_start_of_a_lower_row_erases_in_place() {
    let mut e = with_a_gap_and_a_blank_tail();

    e.feed(b"\x1b[2;1H\x1b[J");

    assert_eq!(e.scrollback_len(), 0);
    assert_eq!(screen(&e, 5), ["a", "", "", "", ""]);
}

#[test]
fn ed1_erases_in_place() {
    let mut e = with_a_gap_and_a_blank_tail();

    e.feed(b"\x1b[5;10H\x1b[1J");

    assert_eq!(e.scrollback_len(), 0);
    assert_eq!(screen(&e, 5), ["", "", "", "", ""]);
}

#[test]
fn a_blank_screen_pushes_nothing() {
    let mut e = pushing(10, 3);

    e.feed(b"\x1b[2J");

    assert_eq!(e.scrollback_len(), 0);
}

#[test]
fn a_row_holding_only_an_erased_background_counts_as_empty() {
    let mut e = pushing(10, 3);
    e.feed(b"a\r\n\x1b[44m\x1b[K\x1b[0m");

    e.feed(b"\x1b[2J");

    assert_eq!(history(&mut e), ["a"]);
}

#[test]
fn ed2_pushes_the_whole_screen_inside_scroll_margins() {
    let mut e = pushing(10, 4);
    e.feed(b"a\r\nb\r\nc\r\nd\x1b[2;3r\x1b[2J");

    assert_eq!(history(&mut e), ["a", "b", "c", "d"]);
    assert_eq!(screen(&e, 4), ["", "", "", ""]);
}

#[test]
fn on_the_alt_screen_it_erases_in_place() {
    let mut e = pushing(10, 3);
    e.feed(b"l1\r\nl2\r\nl3\r\nl4");
    e.feed(b"\x1b[?1049h\x1b[2;1Htui");

    e.feed(b"\x1b[2J");

    assert_eq!(e.scrollback_len(), 1);
    assert_eq!(screen(&e, 3), ["", "", ""]);
    e.feed(b"\x1b[?1049l");
    assert_eq!(history(&mut e), ["l1"]);
}

#[test]
fn at_the_cap_the_oldest_lines_are_evicted() {
    let mut e = Engine::with_scrollback(10, 3, 3);
    e.set_erase_to_scrollback(true);
    e.feed(b"a\r\nb\r\nc");
    let oldest = e.add_marker(0);
    e.feed(b"\r\nd\r\ne");
    e.drain_events();
    let before = e.marker_index().evicted_total;

    e.feed(b"\x1b[2J");

    assert_eq!(history(&mut e), ["c", "d", "e"]);
    assert_eq!(e.marker_index().evicted_total - before, 2);
    assert!(
        e.drain_events()
            .contains(&TermEvent::MarkerDisposed(oldest))
    );
}

#[test]
fn a_scrolled_up_view_stays_on_its_lines() {
    let mut e = pushing(10, 3);
    e.feed(b"l1\r\nl2\r\nl3\r\nl4\r\nl5");
    e.scroll_up(1);
    assert_eq!(screen(&e, 3), ["l2", "l3", "l4"], "precondition");

    e.feed(b"\x1b[2J");

    assert_eq!(e.frame().display_offset, 4);
    assert_eq!(screen(&e, 3), ["l2", "l3", "l4"]);
}

#[test]
fn markers_tracked_points_and_the_selection_go_into_history_with_their_rows() {
    let mut e = pushing(10, 3);
    e.feed(b"a1\r\nb2\r\nc3");
    let mark = e.add_marker(1);
    let point = e.track_point(2, 1);
    e.selection_begin(0, 0, Side::Left, SelectionType::Char);
    e.selection_extend(1, 1, Side::Right);
    e.drain_events();

    e.feed(b"\x1b[2J");

    assert_eq!(e.selection_text().as_deref(), Some("a1\nb2"));
    assert_eq!(e.tracked_point(point), Some((2, 1)));
    let index = e.marker_index();
    assert_eq!(index.markers.len(), 1);
    assert_eq!((index.markers[0].id, index.markers[0].line), (mark, 1));
    assert!(
        !e.drain_events()
            .iter()
            .any(|ev| matches!(ev, TermEvent::MarkerDisposed(_)))
    );
}

#[test]
fn the_pushed_block_keeps_its_wraps_and_ends_at_the_screen() {
    let mut e = pushing(10, 4);
    e.feed(b"0123456789AB\r\nwxyz56789X ");

    e.feed(b"\x1b[2J\x1b[Hnext");

    assert_eq!(e.scrollback_len(), 3);
    assert_eq!(
        e.accessible_text().trim_end(),
        "0123456789AB\nwxyz56789X\nnext"
    );
}

#[test]
fn it_is_off_by_default_and_follows_the_setting_while_the_session_lives() {
    let mut e = Engine::new(10, 3);
    assert!(!e.erase_to_scrollback());
    e.feed(b"a\x1b[2J");
    assert_eq!(e.scrollback_len(), 0, "off");

    e.set_erase_to_scrollback(true);
    assert!(e.erase_to_scrollback());
    e.feed(b"\x1b[Hb\x1b[2J");
    assert_eq!(history(&mut e), ["b"], "on");

    e.set_erase_to_scrollback(false);
    e.feed(b"\x1b[Hc\x1b[2J");
    assert_eq!(history(&mut e), ["b"], "off again");
}

#[test]
fn changing_the_setting_owes_no_frame() {
    let mut e = Engine::new(10, 3);
    e.feed(b"l1");
    e.reset_damage();

    e.set_erase_to_scrollback(true);

    assert!(!e.frame_pending());
}

#[test]
fn it_stays_on_after_a_full_reset() {
    let mut e = pushing(10, 3);

    e.feed(b"\x1bc");
    e.feed(b"a\r\nb\x1b[2J");

    assert_eq!(history(&mut e), ["a", "b"]);
    assert!(e.erase_to_scrollback());
}

#[test]
fn a_grow_brings_back_nothing_the_erase_pushed() {
    let mut e = pushing(10, 4);
    e.feed(b"h1\r\nh2\r\nh3\r\nh4\r\ns1\r\ns2\r\ns3\r\ns4\x1b[2J");
    assert_eq!(e.scrollback_len(), 8);

    e.resize(10, 8);

    assert_eq!(e.scrollback_len(), 8);
    assert_eq!(screen(&e, 8), vec![""; 8]);
    assert_eq!(e.cursor().row, 3);
}
