//! How the sidebar's rows move: the web's `Sidebar.motion.ts`. A row that changes place slides
//! from where it was, a row that is new fades in (travelling from the row above's wake, or down
//! from its own height on top of the list) and a row that left fades out where it stood. All of it
//! is 150ms `ease-out`.
//!
//! GPUI has no layout query to measure rows with, so the list reports where it put each row
//! (`Slot`) and this module works out what the web reads from `offsetTop`. It is pure: the caller
//! samples it each frame and asks for another frame only while something is moving.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use gpui_kit::base::animation::cubic_bezier;

pub(crate) const DURATION: Duration = Duration::from_millis(150);
/// `MAX_FADED_ROWS_PER_UPDATE`: a bigger change (a search, a regrouping) just jumps.
const MAX_FADED_ROWS: usize = 40;

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Slot {
    pub id: String,
    pub top: f32,
    pub height: f32,
}

/// What `update` wants shown or dropped.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Config {
    /// Rows that stay slide to their new place.
    pub moves: bool,
    /// Rows that leave fade out where they stood.
    pub exits: bool,
}

#[derive(Clone)]
struct Flight {
    /// The translation the row started from; it eases to nothing.
    offset: f32,
    started: Instant,
    /// A new row also fades in.
    fade_from: Option<Instant>,
}

pub(crate) struct Exit {
    pub id: String,
    pub top: f32,
    travel: f32,
    from_opacity: f32,
    started: Instant,
}

pub(crate) struct ListMotion {
    config: Config,
    slots: Option<Vec<Slot>>,
    flights: HashMap<String, Flight>,
    exits: Vec<Exit>,
}

fn eased(started: Instant, now: Instant) -> f32 {
    let progress = (now.saturating_duration_since(started).as_secs_f32() / DURATION.as_secs_f32())
        .clamp(0.0, 1.0);
    cubic_bezier(0.0, 0.0, 0.58, 1.0)(progress)
}

fn finished(started: Instant, now: Instant) -> bool {
    now.saturating_duration_since(started) >= DURATION
}

fn flying(flight: &Flight, now: Instant) -> bool {
    !finished(flight.started, now) || flight.fade_from.is_some_and(|at| !finished(at, now))
}

/// `rowTravel`: how far a row with nothing above it drops in or out.
fn row_travel(height: f32) -> f32 {
    height.min(40.0)
}

impl Default for ListMotion {
    fn default() -> Self {
        Self::new(Config {
            moves: true,
            exits: true,
        })
    }
}

impl ListMotion {
    pub fn new(config: Config) -> Self {
        Self {
            config,
            slots: None,
            flights: HashMap::new(),
            exits: Vec::new(),
        }
    }

    /// Whether `next` is not where the rows already are.
    pub fn differs(&self, next: &[Slot]) -> bool {
        self.slots.as_deref() != Some(next)
    }

    /// Forgets what was on screen, so the next layout is taken as it is.
    pub fn reset(&mut self) {
        self.slots = None;
        self.flights.clear();
        self.exits.clear();
    }

    fn remaining(&self, id: &str, now: Instant) -> f32 {
        self.flights
            .get(id)
            .map_or(0.0, |f| f.offset * (1.0 - eased(f.started, now)))
    }

    /// Takes the rows' new places and starts what moved. Returns the ids that left, whose rows
    /// the caller must still be able to draw while they fade.
    pub fn update(&mut self, next: Vec<Slot>, now: Instant, animate: bool) -> Vec<String> {
        let Some(previous) = self.slots.take() else {
            self.slots = Some(next);
            return Vec::new();
        };
        let old: HashMap<&str, &Slot> = previous.iter().map(|s| (s.id.as_str(), s)).collect();
        let new: HashMap<&str, &Slot> = next.iter().map(|s| (s.id.as_str(), s)).collect();
        let entered = next
            .iter()
            .filter(|s| !old.contains_key(s.id.as_str()))
            .count();
        let left = previous
            .iter()
            .filter(|s| !new.contains_key(s.id.as_str()))
            .count();
        if !animate || entered + left > MAX_FADED_ROWS {
            self.flights.clear();
            self.exits.clear();
            self.slots = Some(next);
            return Vec::new();
        }

        let old_flights = std::mem::take(&mut self.flights);
        let remaining = |id: &str| {
            old_flights
                .get(id)
                .map_or(0.0, |f| f.offset * (1.0 - eased(f.started, now)))
        };
        // Where each row that stayed has to travel from: where it was, plus what it still owed.
        let mut moved: HashMap<&str, f32> = HashMap::new();
        if self.config.moves {
            for slot in &next {
                if let Some(was) = old.get(slot.id.as_str())
                    && was.top != slot.top
                {
                    moved.insert(&slot.id, was.top + remaining(&slot.id) - slot.top);
                }
            }
        }
        // `ridingDelta`: a row that comes or goes follows the nearest retained row above it.
        let riding = |order: &[Slot], index: usize, kept: &dyn Fn(&str) -> bool| {
            order[..index].iter().rev().find_map(|slot| {
                moved
                    .get(slot.id.as_str())
                    .copied()
                    .or_else(|| kept(&slot.id).then(|| remaining(&slot.id)))
            })
        };

        let mut exits = Vec::new();
        let mut gone = Vec::new();
        if self.config.exits {
            for (index, slot) in previous.iter().enumerate() {
                if new.contains_key(slot.id.as_str()) {
                    continue;
                }
                let delta = riding(&previous, index, &|id| new.contains_key(id));
                let from_opacity = old_flights
                    .get(&slot.id)
                    .and_then(|f| f.fade_from)
                    .map_or(1.0, |at| eased(at, now));
                exits.push(Exit {
                    id: slot.id.clone(),
                    top: slot.top + remaining(&slot.id),
                    travel: delta.map_or(row_travel(slot.height), |d| -d),
                    from_opacity,
                    started: now,
                });
                gone.push(slot.id.clone());
            }
        }
        let mut flights: HashMap<String, Flight> = HashMap::new();
        for (index, slot) in next.iter().enumerate() {
            if let Some(&offset) = moved.get(slot.id.as_str()) {
                let fade_from = old_flights.get(&slot.id).and_then(|f| f.fade_from);
                flights.insert(
                    slot.id.clone(),
                    Flight {
                        offset,
                        started: now,
                        fade_from: fade_from.filter(|at| !finished(*at, now)),
                    },
                );
            } else if old.contains_key(slot.id.as_str()) {
                // Not moving: whatever it was doing carries on.
                if let Some(flight) = old_flights.get(&slot.id).filter(|f| flying(f, now)) {
                    flights.insert(slot.id.clone(), flight.clone());
                }
            } else if slot.height > 0.0 {
                let delta = riding(&next, index, &|id| old.contains_key(id));
                flights.insert(
                    slot.id.clone(),
                    Flight {
                        offset: delta.unwrap_or(-row_travel(slot.height)),
                        started: now,
                        fade_from: Some(now),
                    },
                );
            }
        }
        self.exits.extend(exits);
        self.flights = flights;
        self.slots = Some(next);
        gone
    }

    /// How far below its place a row is drawn.
    pub fn offset(&self, id: &str, now: Instant) -> f32 {
        self.remaining(id, now)
    }

    pub fn opacity(&self, id: &str, now: Instant) -> f32 {
        self.flights
            .get(id)
            .and_then(|f| f.fade_from)
            .map_or(1.0, |at| eased(at, now))
    }

    /// Rows that have left, each with its top and opacity as drawn now.
    pub fn leaving(&self, now: Instant) -> impl Iterator<Item = (&Exit, f32, f32)> {
        self.exits.iter().filter_map(move |exit| {
            if finished(exit.started, now) {
                return None;
            }
            let t = eased(exit.started, now);
            Some((
                exit,
                exit.top + exit.travel * t,
                exit.from_opacity * (1.0 - t),
            ))
        })
    }

    /// Whether anything is still moving, which is when the window needs another frame.
    pub fn active(&self, now: Instant) -> bool {
        self.exits.iter().any(|e| !finished(e.started, now))
            || self.flights.values().any(|f| flying(f, now))
    }

    /// Drops what has finished.
    pub fn settle(&mut self, now: Instant) {
        self.exits.retain(|e| !finished(e.started, now));
        self.flights.retain(|_, f| flying(f, now));
    }

    pub fn exiting(&self) -> bool {
        !self.exits.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: Config = Config {
        moves: true,
        exits: true,
    };

    fn slots(ids: &[&str]) -> Vec<Slot> {
        ids.iter()
            .enumerate()
            .map(|(i, id)| Slot {
                id: (*id).to_owned(),
                top: i as f32 * 80.0,
                height: 80.0,
            })
            .collect()
    }

    fn motion(ids: &[&str]) -> (ListMotion, Instant) {
        let now = Instant::now();
        let mut motion = ListMotion::new(ALL);
        motion.update(slots(ids), now, true);
        (motion, now)
    }

    #[test]
    fn the_first_layout_and_an_unchanged_one_do_not_move() {
        let (mut motion, now) = motion(&["a", "b"]);
        assert!(!motion.active(now));
        motion.update(slots(&["a", "b"]), now, true);
        assert!(!motion.active(now));
    }

    #[test]
    fn a_removed_row_fades_where_it_stood_while_the_rows_below_slide_up() {
        let (mut motion, now) = motion(&["a", "b", "c"]);
        let gone = motion.update(slots(&["a", "c"]), now, true);
        assert_eq!(gone, ["b"]);
        // `c` starts 80px below its new place and arrives there.
        assert_eq!(motion.offset("c", now), 80.0);
        let later = now + DURATION;
        assert_eq!(motion.offset("c", later), 0.0);
        // The row above did not move, so the leaver neither travels nor starts faded.
        let (exit, top, opacity) = motion.leaving(now).next().unwrap();
        assert_eq!((exit.id.as_str(), top, opacity), ("b", 80.0, 1.0));
        let (_, top, opacity) = motion.leaving(now + DURATION / 2).next().unwrap();
        assert_eq!(top, 80.0);
        assert!(opacity > 0.0 && opacity < 1.0);
        assert!(motion.leaving(later).next().is_none());
    }

    #[test]
    fn a_new_first_row_drops_in_and_pushes_the_rest_down() {
        let (mut motion, now) = motion(&["a"]);
        motion.update(slots(&["n", "a"]), now, true);
        assert_eq!(motion.offset("n", now), -40.0);
        assert_eq!(motion.opacity("n", now), 0.0);
        assert_eq!(motion.offset("a", now), -80.0);
        assert_eq!(motion.opacity("n", now + DURATION), 1.0);
    }

    #[test]
    fn a_row_that_changes_place_mid_flight_carries_what_it_still_owes() {
        let (mut motion, now) = motion(&["a", "b", "c"]);
        motion.update(slots(&["a", "c"]), now, true);
        let halfway = now + DURATION / 2;
        let owed = motion.offset("c", halfway);
        assert!(owed > 0.0 && owed < 80.0);
        // `c` moves again, to the top: it starts from where it was drawn.
        motion.update(slots(&["c", "a"]), halfway, true);
        assert!((motion.offset("c", halfway) - (80.0 + owed - 0.0)).abs() < 0.01);
    }

    #[test]
    fn a_large_change_or_a_switch_off_just_jumps() {
        let (mut motion, now) = motion(&["a", "b"]);
        motion.update(slots(&["b", "a"]), now, false);
        assert!(!motion.active(now));
        let many: Vec<String> = (0..50).map(|i| format!("r{i}")).collect();
        let ids: Vec<&str> = many.iter().map(String::as_str).collect();
        motion.update(slots(&ids), now, true);
        assert!(!motion.active(now));
    }

    #[test]
    fn a_list_without_moves_only_fades_new_rows_in() {
        let now = Instant::now();
        let mut motion = ListMotion::new(Config {
            moves: false,
            exits: false,
        });
        motion.update(slots(&["a", "b"]), now, true);
        let gone = motion.update(slots(&["x", "b"]), now, true);
        assert!(gone.is_empty());
        assert_eq!(motion.offset("b", now), 0.0);
        assert_eq!(motion.opacity("x", now), 0.0);
    }

    #[test]
    fn it_asks_for_frames_only_while_something_moves() {
        let (mut motion, now) = motion(&["a", "b"]);
        motion.update(slots(&["b"]), now, true);
        assert!(motion.active(now));
        let later = now + DURATION;
        assert!(!motion.active(later));
        motion.settle(later);
        assert!(!motion.exiting());
    }
}
