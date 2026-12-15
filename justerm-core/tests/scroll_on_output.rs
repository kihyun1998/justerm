use justerm_core::{Engine, FrameKind};

fn row_text(e: &Engine, row: usize) -> String {
    e.viewport_line(row)
        .iter()
        .map(|c| c.c())
        .collect::<String>()
        .trim_end()
        .to_string()
}

fn rows(e: &Engine) -> Vec<String> {
    (0..e.grid().rows()).map(|r| row_text(e, r)).collect()
}

fn scrolled_up(on: bool) -> Engine {
    let mut e = Engine::new(10, 3);
    e.set_scroll_on_output(on);
    e.feed(b"l1\r\nl2\r\nl3\r\nl4\r\nl5");
    e.scroll_up(2);
    assert_eq!(e.frame().display_offset, 2, "precondition");
    assert_eq!(rows(&e), ["l1", "l2", "l3"], "precondition");
    e.reset_damage();
    e
}

#[test]
fn it_is_off_by_default_and_reads_back() {
    let mut e = Engine::new(10, 3);
    assert!(!e.scroll_on_output());
    e.set_scroll_on_output(true);
    assert!(e.scroll_on_output());
    e.set_scroll_on_output(false);
    assert!(!e.scroll_on_output());
}

#[test]
fn off_new_output_leaves_a_scrolled_up_view_where_it_was() {
    let mut e = scrolled_up(false);

    e.feed(b"\r\nl6");

    let frame = e.frame();
    assert_eq!(
        frame.display_offset, 3,
        "the offset is bumped to hold the view"
    );
    assert_eq!(rows(&e), ["l1", "l2", "l3"]);
}

#[test]
fn on_new_output_returns_a_scrolled_up_view_to_the_bottom() {
    let mut e = scrolled_up(true);

    e.feed(b"\r\nl6");

    let frame = e.frame();
    assert_eq!(frame.display_offset, 0);
    assert_eq!(
        frame.kind,
        FrameKind::Full,
        "as scroll_to_bottom: the whole view is repainted"
    );
    assert_eq!(rows(&e), ["l4", "l5", "l6"]);
}

#[test]
fn on_a_feed_that_changes_nothing_on_screen_still_returns_the_view() {
    for bytes in [&b"\x1b[5n"[..], b"\x07", b"\x1b]2;title\x07"] {
        let mut e = scrolled_up(true);

        e.feed(bytes);

        assert_eq!(e.frame().display_offset, 0, "{bytes:?}");
        assert_eq!(rows(&e), ["l3", "l4", "l5"], "{bytes:?}");
    }
}

#[test]
fn on_an_empty_feed_leaves_the_view_where_it_was() {
    let mut e = scrolled_up(true);

    e.feed(b"");

    assert_eq!(e.frame().display_offset, 2);
    assert_eq!(rows(&e), ["l1", "l2", "l3"]);
}

#[test]
fn on_the_alt_screen_output_is_damaged_as_with_the_setting_off() {
    for on in [false, true] {
        let mut e = Engine::new(10, 3);
        e.set_scroll_on_output(on);
        e.feed(b"l1\r\nl2\r\nl3\r\nl4\r\nl5\x1b[?1049h\x1b[H");
        e.scroll_up(2);
        e.reset_damage();

        e.feed(b"x");

        let frame = e.frame();
        assert_eq!(frame.display_offset, 0, "on: {on}");
        assert_eq!(frame.kind, FrameKind::Partial, "on: {on}");
        assert_eq!(rows(&e), ["x", "", ""], "on: {on}");
    }
}

#[test]
fn turning_it_on_off_and_on_again_in_one_engine_follows_the_setting() {
    let mut e = scrolled_up(true);
    e.feed(b"\r\nl6");
    assert_eq!(e.frame().display_offset, 0, "on");

    e.set_scroll_on_output(false);
    e.scroll_up(2);
    e.feed(b"\r\nl7");
    assert_eq!(e.frame().display_offset, 3, "off");

    e.set_scroll_on_output(true);
    e.feed(b"\r\nl8");
    assert_eq!(e.frame().display_offset, 0, "on again");
    assert_eq!(rows(&e), ["l6", "l7", "l8"]);
}

#[test]
fn changing_the_setting_owes_no_frame_and_moves_no_view() {
    let mut e = scrolled_up(false);

    e.set_scroll_on_output(true);

    assert!(!e.frame_pending());
    assert_eq!(e.frame().display_offset, 2);
}

#[test]
fn the_setting_survives_a_full_reset_and_still_returns_the_view() {
    let mut e = Engine::new(10, 3);
    e.set_scroll_on_output(true);
    e.feed(b"\x1bc");
    e.feed(b"l1\r\nl2\r\nl3\r\nl4\r\nl5");
    e.scroll_up(2);
    assert_eq!(e.frame().display_offset, 2, "precondition");

    e.feed(b"\r\nl6");

    assert_eq!(e.frame().display_offset, 0);
    assert_eq!(rows(&e), ["l4", "l5", "l6"]);
    assert!(e.scroll_on_output());
}
