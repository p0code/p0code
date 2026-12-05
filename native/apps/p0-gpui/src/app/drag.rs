//! Where a dragged sidebar card may land and what the drop does: the web's drop rules in
//! `Sidebar.logic.ts` (`resolveSidebarDropTarget`, `planSidebarThreadDrop`,
//! `resolveSidebarDropVerb`), `planPinnedReorder` (`threadSort.ts`) and the fractional order
//! keys of `pinOrderKey.ts`.
//!
//! Every thread of this client lives on one connected environment, so the web's "is this row
//! writable" checks (`reorderableKeys`) always pass and are left out.

use std::collections::{HashMap, HashSet};

use super::shelves::Section;

const DIGITS: &[u8] = b"abcdefghijklmnopqrstuvwxyz";
const LEADING_TIER: &str = "0";

fn is_valid_key(key: &str) -> bool {
    let key = key.strip_prefix(LEADING_TIER).unwrap_or(key);
    // A trailing minimum digit leaves no room to sort a key right before this one.
    !key.is_empty() && key.bytes().all(|b| DIGITS.contains(&b)) && !key.ends_with('a')
}

fn digit(c: u8) -> usize {
    DIGITS.iter().position(|d| *d == c).unwrap_or(0)
}

/// Midpoint of two digit strings read as fractions in (0, 1); "" is the open bound. Needs a < b.
fn midpoint(a: &str, b: &str) -> String {
    let (ab, bb) = (a.as_bytes(), b.as_bytes());
    if !b.is_empty() {
        let mut n = 0;
        while Some(&ab.get(n).copied().unwrap_or(DIGITS[0])) == bb.get(n) {
            n += 1;
        }
        if n > 0 {
            return format!("{}{}", &b[..n], midpoint(&a[n.min(a.len())..], &b[n..]));
        }
    }
    let digit_a = ab.first().map_or(0, |c| digit(*c));
    let digit_b = bb.first().map_or(DIGITS.len(), |c| digit(*c));
    if digit_b - digit_a > 1 {
        return (DIGITS[(digit_a + digit_b).div_ceil(2)] as char).to_string();
    }
    if b.len() > 1 {
        return b[..1].to_owned();
    }
    format!(
        "{}{}",
        DIGITS[digit_a] as char,
        midpoint(a.get(1..).unwrap_or(""), "")
    )
}

/// `pinOrderKeyBetween`: a key that sorts strictly between two neighbours, `None` when either is
/// corrupt or they are out of order (the caller then rewrites the whole section).
pub(super) fn key_between(before: Option<&str>, after: Option<&str>) -> Option<String> {
    let (a, b) = (before.unwrap_or(""), after.unwrap_or(""));
    if (!a.is_empty() && !is_valid_key(a)) || (!b.is_empty() && !is_valid_key(b)) {
        return None;
    }
    if !b.is_empty() && a >= b {
        return None;
    }
    let tier = |s: &str| s.strip_prefix(LEADING_TIER).map(str::to_owned);
    if let Some(b) = tier(b) {
        let a = tier(a).unwrap_or_else(|| a.to_owned());
        return Some(format!("{LEADING_TIER}{}", midpoint(&a, &b)));
    }
    if let Some(a) = tier(a) {
        return Some(format!("{LEADING_TIER}{}", midpoint(&a, "")));
    }
    Some(midpoint(a, b))
}

/// `generateSpreadPinOrderKeys`: `count` evenly spaced keys.
fn spread_keys(count: usize) -> Vec<String> {
    let base = DIGITS.len();
    let mut width = 2;
    let mut space = base.pow(2);
    while space <= (count + 1) * 2 {
        width += 1;
        space *= base;
    }
    let step = space as f64 / (count + 1) as f64;
    (0..count)
        .map(|i| {
            let mut value = (step * (i + 1) as f64).round() as usize;
            if value.is_multiple_of(base) {
                value += 1;
            }
            let mut key = vec![0u8; width];
            for slot in key.iter_mut().rev() {
                *slot = DIGITS[value % base];
                value /= base;
            }
            String::from_utf8(key).unwrap_or_default()
        })
        .collect()
}

/// The stored order key of each thread by id; `None` for a thread nobody ordered.
pub(super) type KeysById = HashMap<String, Option<String>>;

fn key_of<'a>(keys: &'a KeysById, id: &str) -> Option<&'a str> {
    keys.get(id).and_then(|key| key.as_deref())
}

/// `planPinnedReorder`: the order keys to write so `moved` sits where `ordered` puts it. One
/// write when its neighbours' keys leave room, else the whole run is respread.
pub(super) fn plan_reorder(
    ordered: &[String],
    keys: &KeysById,
    moved: &str,
) -> Vec<(String, String)> {
    let visible: HashSet<&str> = ordered.iter().map(String::as_str).collect();
    let reserved: HashSet<&str> = keys
        .iter()
        .filter(|(id, _)| !visible.contains(id.as_str()))
        .filter_map(|(_, key)| key.as_deref())
        .collect();
    let Some(at) = ordered.iter().position(|id| id == moved) else {
        return Vec::new();
    };
    let before = at.checked_sub(1).map(|i| ordered[i].as_str());
    let after = ordered.get(at + 1).map(String::as_str);
    let before_key = before.and_then(|id| key_of(keys, id));
    let after_key = after.and_then(|id| key_of(keys, id));
    if (before.is_none() || before_key.is_some()) && (after.is_none() || after_key.is_some()) {
        let mut key = key_between(before_key, after_key);
        while let Some(taken) = key.as_deref().filter(|k| reserved.contains(k)) {
            key = key_between(Some(taken), after_key);
        }
        if let Some(key) = key {
            return vec![(moved.to_owned(), key)];
        }
    }
    let fresh = spread_keys(ordered.len() + reserved.len())
        .into_iter()
        .filter(|key| !reserved.contains(key.as_str()))
        .take(ordered.len());
    ordered
        .iter()
        .zip(fresh)
        .filter(|(id, key)| key_of(keys, id) != Some(key.as_str()))
        .map(|(id, key)| (id.clone(), key))
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Marker {
    PinnedHeader,
    PinnedDivider,
    ActivePlaceholder,
    WorkingHeader,
    SnoozedHeader,
    HiddenHeader,
    SettledHeader,
    SettledPlaceholder,
}

/// One slot of the list the web's sortable context sees: thread rows and the markers between
/// the sections.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Item {
    Thread { id: String, section: Section },
    Marker(Marker),
}

/// What a drag is over: a row, or a marker (an empty section's drop zone, a shelf header).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Over {
    Thread(String),
    Marker(Marker),
}

impl Item {
    fn is(&self, over: &Over) -> bool {
        match (self, over) {
            (Item::Thread { id, .. }, Over::Thread(over)) => id == over,
            (Item::Marker(marker), Over::Marker(over)) => marker == over,
            _ => false,
        }
    }
}

/// Where a drop can land.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Dest {
    Pinned,
    Active,
    Settled,
}

impl Dest {
    pub(super) fn section(self) -> Section {
        match self {
            Dest::Pinned => Section::Pinned,
            Dest::Active => Section::Active,
            Dest::Settled => Section::Settled,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Target {
    pub dest: Dest,
    pub pinned_order: Vec<String>,
    pub active_order: Vec<String>,
}

fn section_at_slot(items: &[Item], index: usize) -> Section {
    let mut section = Section::Pinned;
    for item in items.iter().take(index) {
        section = match item {
            Item::Marker(Marker::PinnedDivider) => Section::Active,
            Item::Marker(Marker::WorkingHeader) => Section::Working,
            Item::Marker(Marker::SnoozedHeader) => Section::Snoozed,
            Item::Marker(Marker::HiddenHeader) => Section::Hidden,
            Item::Marker(Marker::SettledHeader) => Section::Settled,
            _ => section,
        };
    }
    section
}

/// `resolveSidebarDropTarget`: drops the dragged row into the slot of the row (or marker) it is
/// over, as dnd-kit's arrayMove does, and reads the section and the new orders off the result.
pub(super) fn resolve_target(items: &[Item], active: &str, over: &Over) -> Option<Target> {
    let from = items
        .iter()
        .position(|item| matches!(item, Item::Thread { id, .. } if id == active))?;
    let to = items.iter().position(|item| item.is(over))?;
    let mut moved: Vec<Item> = items
        .iter()
        .enumerate()
        .filter(|(i, _)| *i != from)
        .map(|(_, item)| item.clone())
        .collect();
    moved.insert(to.min(moved.len()), items[from].clone());
    let dest = match section_at_slot(&moved, to) {
        Section::Pinned => Dest::Pinned,
        Section::Active => Dest::Active,
        Section::Settled => Dest::Settled,
        Section::Working | Section::Snoozed | Section::Hidden => return None,
    };
    let mut pinned_order = Vec::new();
    let mut active_order = Vec::new();
    let mut current = Section::Pinned;
    for item in &moved {
        match item {
            Item::Marker(Marker::PinnedDivider) => current = Section::Active,
            Item::Marker(
                Marker::WorkingHeader
                | Marker::SnoozedHeader
                | Marker::HiddenHeader
                | Marker::SettledHeader,
            ) => break,
            Item::Marker(_) => {}
            Item::Thread { id, .. } if current == Section::Pinned => pinned_order.push(id.clone()),
            Item::Thread { id, .. } => active_order.push(id.clone()),
        }
    }
    Some(Target {
        dest,
        pinned_order,
        active_order,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Verb {
    Pin,
    Unpin,
    Settle,
    Unsettle,
    Wake,
}

/// `resolveSidebarDropVerb`: the badge a dragged row wears over a section.
pub(super) fn verb(from: Section, to: Option<Dest>) -> Option<Verb> {
    let to = to?.section();
    if to == from {
        return None;
    }
    Some(match (to, from) {
        (Section::Pinned, _) => Verb::Pin,
        (Section::Settled, _) => Verb::Settle,
        (_, Section::Pinned) => Verb::Unpin,
        (_, Section::Settled) => Verb::Unsettle,
        _ => Verb::Wake,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Plan {
    None,
    ReorderPinned {
        assignments: Vec<(String, String)>,
    },
    Pin {
        order_key: Option<String>,
        extra: Vec<(String, String)>,
    },
    MoveActive {
        assignments: Vec<(String, String)>,
        unpin: bool,
        unsettle: bool,
        unsnooze: bool,
    },
    Settle,
}

pub(super) struct Drop<'a> {
    pub active: &'a str,
    pub from: Section,
    /// Pinned or settled by flag, whichever section the row shows in (a snoozed row can be both).
    pub pinned: bool,
    pub settled: bool,
    pub target: &'a Target,
    pub pinned_order: &'a [String],
    pub pinned_keys: &'a KeysById,
    pub active_order: &'a [String],
    pub active_keys: &'a KeysById,
    /// The Working section orders the inbox by return time, so a drop into it arranges nothing.
    pub active_time_ordered: bool,
    /// An older server has no settlement, so nothing settles or leaves Settled.
    pub supports_settlement: bool,
}

/// `planSidebarThreadDrop`.
pub(super) fn plan_drop(drop: &Drop) -> Plan {
    if drop.from == Section::Working {
        return Plan::None;
    }
    if !drop.supports_settlement && (drop.target.dest == Dest::Settled || drop.settled) {
        return Plan::None;
    }
    let unsnooze = matches!(drop.from, Section::Snoozed | Section::Hidden);
    match drop.target.dest {
        Dest::Active => {
            if drop.active_time_ordered {
                return if drop.from == Section::Active {
                    Plan::None
                } else {
                    Plan::MoveActive {
                        assignments: Vec::new(),
                        unpin: drop.pinned,
                        unsettle: drop.settled,
                        unsnooze,
                    }
                };
            }
            let order = &drop.target.active_order;
            if drop.from == Section::Active && order == drop.active_order {
                return Plan::None;
            }
            Plan::MoveActive {
                assignments: plan_reorder(order, drop.active_keys, drop.active),
                unpin: drop.pinned,
                unsettle: drop.settled,
                unsnooze,
            }
        }
        Dest::Settled => {
            if drop.from == Section::Settled {
                Plan::None
            } else {
                Plan::Settle
            }
        }
        Dest::Pinned => {
            let order = &drop.target.pinned_order;
            if drop.from == Section::Pinned && order == drop.pinned_order {
                return Plan::None;
            }
            let assignments = plan_reorder(order, drop.pinned_keys, drop.active);
            if drop.from == Section::Pinned {
                return if assignments.is_empty() {
                    Plan::None
                } else {
                    Plan::ReorderPinned { assignments }
                };
            }
            let order_key = assignments
                .iter()
                .find(|(id, _)| id == drop.active)
                .map(|(_, key)| key.clone());
            let extra = if drop.pinned {
                assignments
            } else {
                assignments
                    .into_iter()
                    .filter(|(id, _)| id != drop.active)
                    .collect()
            };
            Plan::Pin { order_key, extra }
        }
    }
}

/// One server command of a drop, run in this order and stopped at the first failure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Step {
    Pin { order_key: Option<String> },
    Unpin,
    Settle,
    Unsettle,
    Unsnooze,
    ReorderPinned { order_key: String },
    ReorderActive { order_key: String },
}

/// The commands that carry out a plan, each with the thread it is for.
pub(super) fn steps(plan: &Plan, active: &str) -> Vec<(String, Step)> {
    let own = |step| (active.to_owned(), step);
    let writes = |list: &[(String, String)], make: fn(String) -> Step| -> Vec<(String, Step)> {
        list.iter()
            .map(|(id, key)| (id.clone(), make(key.clone())))
            .collect()
    };
    match plan {
        Plan::None => Vec::new(),
        Plan::Settle => vec![own(Step::Settle)],
        Plan::ReorderPinned { assignments } => {
            writes(assignments, |order_key| Step::ReorderPinned { order_key })
        }
        Plan::Pin { order_key, extra } => {
            let mut out = vec![own(Step::Pin {
                order_key: order_key.clone(),
            })];
            out.extend(writes(extra, |order_key| Step::ReorderPinned { order_key }));
            out
        }
        Plan::MoveActive {
            assignments,
            unpin,
            unsettle,
            unsnooze,
        } => {
            let mut out = Vec::new();
            for (on, step) in [
                (*unpin, Step::Unpin),
                (*unsettle, Step::Unsettle),
                (*unsnooze, Step::Unsnooze),
            ] {
                if on {
                    out.push(own(step));
                }
            }
            out.extend(writes(assignments, |order_key| Step::ReorderActive {
                order_key,
            }));
            out
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    fn row(id: &str, section: Section) -> Item {
        Item::Thread {
            id: id.to_owned(),
            section,
        }
    }

    /// pinned: p1 p2, active: a1 a2, working: w1, settled: s1 s2 (the web's marker layout).
    fn layout() -> Vec<Item> {
        vec![
            Item::Marker(Marker::PinnedHeader),
            row("p1", Section::Pinned),
            row("p2", Section::Pinned),
            Item::Marker(Marker::PinnedDivider),
            Item::Marker(Marker::ActivePlaceholder),
            row("a1", Section::Active),
            row("a2", Section::Active),
            Item::Marker(Marker::WorkingHeader),
            row("w1", Section::Working),
            Item::Marker(Marker::SettledHeader),
            Item::Marker(Marker::SettledPlaceholder),
            row("s1", Section::Settled),
            row("s2", Section::Settled),
        ]
    }

    fn target(active: &str, over: &Over) -> Option<Target> {
        resolve_target(&layout(), active, over)
    }

    fn thread(id: &str) -> Over {
        Over::Thread(id.to_owned())
    }

    #[test]
    fn keys_between_neighbours_sort_between_them() {
        assert_eq!(key_between(None, None).as_deref(), Some("n"));
        assert_eq!(key_between(Some("n"), None).as_deref(), Some("u"));
        assert_eq!(key_between(None, Some("n")).as_deref(), Some("h"));
        assert_eq!(key_between(Some("a"), Some("b")), None, "corrupt key");
        assert_eq!(key_between(Some("n"), Some("n")), None, "out of order");
        for (a, b) in [
            ("n", "o"),
            ("n", "nb"),
            ("nb", "o"),
            ("b", "c"),
            ("0b", "n"),
        ] {
            let key = key_between(Some(a), Some(b)).unwrap();
            assert!(a < key.as_str() && key.as_str() < b, "{a} < {key} < {b}");
        }
        // The leading tier stays ahead of plain keys.
        assert!(key_between(None, Some("0n")).unwrap().starts_with('0'));
    }

    #[test]
    fn spread_keys_are_ordered_and_never_end_in_the_minimum_digit() {
        for count in [1, 2, 5, 30, 700] {
            let keys = spread_keys(count);
            assert_eq!(keys.len(), count);
            assert!(keys.windows(2).all(|w| w[0] < w[1]), "{count}");
            assert!(keys.iter().all(|k| !k.ends_with('a')), "{count}");
        }
        assert_eq!(spread_keys(2), ["ir", "rj"]);
    }

    fn keys(list: &[(&str, Option<&str>)]) -> KeysById {
        list.iter()
            .map(|(id, key)| ((*id).to_owned(), key.map(str::to_owned)))
            .collect()
    }

    #[test]
    fn a_move_between_keyed_neighbours_writes_only_the_moved_thread() {
        let keys = keys(&[("a", Some("c")), ("b", Some("m")), ("c", Some("x"))]);
        let plan = plan_reorder(&ids(&["a", "c", "b"]), &keys, "c");
        assert_eq!(plan.len(), 1);
        assert_eq!(plan[0].0, "c");
        assert!("c" < plan[0].1.as_str() && plan[0].1.as_str() < "m");
    }

    #[test]
    fn a_keyless_neighbour_respreads_the_run() {
        let keys = keys(&[("a", Some("c")), ("b", None), ("c", None)]);
        let plan = plan_reorder(&ids(&["a", "b", "c"]), &keys, "b");
        assert_eq!(plan.len(), 3);
        assert!(plan.windows(2).all(|w| w[0].1 < w[1].1));
        assert_eq!(plan[1].0, "b");
        // A keyless neighbour on one side only leaves room on the other.
        let top = plan_reorder(&ids(&["b", "a", "c"]), &keys, "b");
        assert_eq!(top.len(), 1);
        assert!(top[0].1.as_str() < "c");
    }

    #[test]
    fn keys_of_threads_out_of_view_are_not_reused() {
        // "z" is held by a hidden pinned thread, so the midpoint must not land on it.
        let keys = keys(&[("a", Some("n")), ("b", Some("t")), ("hidden", Some("q"))]);
        let plan = plan_reorder(&ids(&["a", "b"]), &keys, "b");
        assert!(plan.iter().all(|(_, key)| key != "q"));
    }

    #[test]
    fn dropping_on_a_row_takes_its_slot_and_section() {
        let t = target("a2", &thread("p1")).unwrap();
        assert_eq!(t.dest, Dest::Pinned);
        assert_eq!(t.pinned_order, ["a2", "p1", "p2"]);
        assert_eq!(t.active_order, ["a1"]);

        // Down the list the row lands after the one it is over.
        let t = target("p1", &thread("p2")).unwrap();
        assert_eq!((t.dest, t.pinned_order), (Dest::Pinned, ids(&["p2", "p1"])));

        let t = target("p1", &thread("a2")).unwrap();
        assert_eq!(t.dest, Dest::Active);
        assert_eq!(t.active_order, ["a1", "a2", "p1"]);

        let t = target("a1", &thread("s1")).unwrap();
        assert_eq!(t.dest, Dest::Settled);
    }

    #[test]
    fn markers_decide_where_empty_sections_take_a_drop() {
        assert_eq!(
            target("a1", &Over::Marker(Marker::PinnedHeader))
                .unwrap()
                .pinned_order,
            ["a1", "p1", "p2"]
        );
        // The divider ends the pinned run; the placeholder opens the active one.
        let t = target("a1", &Over::Marker(Marker::PinnedDivider)).unwrap();
        assert_eq!(
            (t.dest, t.pinned_order),
            (Dest::Pinned, ids(&["p1", "p2", "a1"]))
        );
        let t = target("p1", &Over::Marker(Marker::ActivePlaceholder)).unwrap();
        assert_eq!(
            (t.dest, t.active_order),
            (Dest::Active, ids(&["p1", "a1", "a2"]))
        );
        let t = target("a1", &Over::Marker(Marker::SettledPlaceholder)).unwrap();
        assert_eq!(t.dest, Dest::Settled);
    }

    #[test]
    fn the_working_section_and_unknown_rows_take_no_drop() {
        assert_eq!(target("a1", &thread("w1")), None);
        assert_eq!(target("a1", &Over::Marker(Marker::WorkingHeader)), None);
        assert_eq!(target("a1", &thread("nobody")), None);
        assert_eq!(
            target("w1", &thread("a1")).map(|t| t.dest),
            Some(Dest::Active)
        );
    }

    #[test]
    fn badges_name_the_move() {
        use Section::*;
        let v = |from, to: Dest| verb(from, Some(to));
        assert_eq!(v(Active, Dest::Pinned), Some(Verb::Pin));
        assert_eq!(v(Pinned, Dest::Active), Some(Verb::Unpin));
        assert_eq!(v(Active, Dest::Settled), Some(Verb::Settle));
        assert_eq!(v(Settled, Dest::Active), Some(Verb::Unsettle));
        assert_eq!(v(Snoozed, Dest::Active), Some(Verb::Wake));
        assert_eq!(v(Pinned, Dest::Pinned), None, "a reorder has no badge");
        assert_eq!(verb(Active, None), None);
    }

    struct Fixture {
        pinned: Vec<String>,
        active: Vec<String>,
        pinned_keys: KeysById,
        active_keys: KeysById,
    }

    fn fixture() -> Fixture {
        Fixture {
            pinned: ids(&["p1", "p2"]),
            active: ids(&["a1", "a2"]),
            pinned_keys: keys(&[("p1", Some("g")), ("p2", Some("t"))]),
            active_keys: keys(&[("a1", Some("0aab")), ("a2", Some("0aac"))]),
        }
    }

    fn plan(active: &str, from: Section, over: &Over, time_ordered: bool) -> Plan {
        let f = fixture();
        let target = target(active, over).unwrap();
        plan_drop(&Drop {
            active,
            from,
            pinned: from == Section::Pinned,
            settled: from == Section::Settled,
            target: &target,
            pinned_order: &f.pinned,
            pinned_keys: &f.pinned_keys,
            active_order: &f.active,
            active_keys: &f.active_keys,
            active_time_ordered: time_ordered,
            supports_settlement: true,
        })
    }

    #[test]
    fn dropping_a_pinned_row_in_place_does_nothing() {
        assert_eq!(
            plan("p1", Section::Pinned, &thread("p1"), false),
            Plan::None
        );
        assert_eq!(
            plan("a1", Section::Active, &thread("a1"), false),
            Plan::None
        );
    }

    #[test]
    fn reordering_pinned_rows_writes_one_key() {
        let Plan::ReorderPinned { assignments } = plan("p2", Section::Pinned, &thread("p1"), false)
        else {
            panic!("expected a reorder");
        };
        assert_eq!(assignments.len(), 1);
        assert!(assignments[0].1.as_str() < "g");
    }

    #[test]
    fn pinning_a_row_places_it_at_the_drop() {
        let Plan::Pin { order_key, extra } = plan("a1", Section::Active, &thread("p2"), false)
        else {
            panic!("expected a pin");
        };
        let key = order_key.unwrap();
        assert!("g" < key.as_str() && key.as_str() < "t");
        assert!(extra.is_empty());
    }

    #[test]
    fn leaving_pinned_unpins_and_a_time_ordered_inbox_arranges_nothing() {
        let Plan::MoveActive {
            unpin, assignments, ..
        } = plan("p1", Section::Pinned, &thread("a2"), false)
        else {
            panic!("expected a move");
        };
        // Nobody ordered the active run, so the whole run is respread to place the thread.
        assert!(unpin && assignments.iter().any(|(id, _)| id == "p1"));

        let Plan::MoveActive {
            unpin, assignments, ..
        } = plan("p1", Section::Pinned, &thread("a2"), true)
        else {
            panic!("expected a move");
        };
        assert!(unpin && assignments.is_empty());
        assert_eq!(plan("a1", Section::Active, &thread("a2"), true), Plan::None);
    }

    #[test]
    fn an_older_server_settles_nothing() {
        let f = fixture();
        let target = target("a1", &thread("s1")).unwrap();
        let plan = plan_drop(&Drop {
            active: "a1",
            from: Section::Active,
            pinned: false,
            settled: false,
            target: &target,
            pinned_order: &f.pinned,
            pinned_keys: &f.pinned_keys,
            active_order: &f.active,
            active_keys: &f.active_keys,
            active_time_ordered: false,
            supports_settlement: false,
        });
        assert_eq!(plan, Plan::None);
    }

    #[test]
    fn settling_and_the_working_section() {
        assert_eq!(
            plan("a1", Section::Active, &thread("s1"), false),
            Plan::Settle
        );
        assert_eq!(
            plan("s1", Section::Settled, &thread("s2"), false),
            Plan::None
        );
        assert_eq!(
            plan("w1", Section::Working, &thread("p1"), false),
            Plan::None
        );
    }

    #[test]
    fn steps_run_the_state_change_before_the_key_writes() {
        let p = Plan::MoveActive {
            assignments: vec![("p1".into(), "k".into())],
            unpin: true,
            unsettle: false,
            unsnooze: true,
        };
        let s = steps(&p, "p1");
        assert_eq!(
            s.iter().map(|(_, step)| step.clone()).collect::<Vec<_>>(),
            [
                Step::Unpin,
                Step::Unsnooze,
                Step::ReorderActive {
                    order_key: "k".into()
                }
            ]
        );
        let pin = steps(
            &Plan::Pin {
                order_key: Some("m".into()),
                extra: vec![("p2".into(), "q".into())],
            },
            "a1",
        );
        assert_eq!(
            pin[0],
            (
                "a1".into(),
                Step::Pin {
                    order_key: Some("m".into())
                }
            )
        );
        assert_eq!(
            pin[1],
            (
                "p2".into(),
                Step::ReorderPinned {
                    order_key: "q".into()
                }
            )
        );
        assert!(steps(&Plan::None, "x").is_empty());
    }
}
