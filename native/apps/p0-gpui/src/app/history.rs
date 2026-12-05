//! Back and forward through what the main pane showed (`navigation.back` / `navigation.forward`).

const LIMIT: usize = 100;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Place {
    Thread(String),
    /// A thread of a paired environment.
    RemoteThread(p0_client::EnvironmentId, String),
    /// A new thread in the project.
    Draft(String),
    /// A new thread in a project of a paired environment.
    RemoteDraft(p0_client::EnvironmentId, String),
    /// A linked environment's thread, read only.
    Linked(super::linked::LinkedTarget),
    Settings(&'static str),
    Usage,
    /// Pull requests, issues or workflows in the main pane.
    Page(super::PageKind),
}

impl Place {
    /// Settings and Usage open as modals over a thread or draft.
    fn is_modal(&self) -> bool {
        matches!(self, Self::Settings(_) | Self::Usage)
    }
}

#[derive(Debug, Default)]
pub struct History {
    entries: Vec<Place>,
    index: usize,
}

impl History {
    /// Records the place now shown; moving somewhere new drops what was ahead.
    pub fn visit(&mut self, place: Place) {
        if self.entries.get(self.index) == Some(&place) {
            return;
        }
        self.entries.truncate(self.index + 1);
        self.entries.push(place);
        let excess = self.entries.len().saturating_sub(LIMIT);
        self.entries.drain(..excess);
        self.index = self.entries.len() - 1;
    }

    /// Swaps the current place, as when a draft becomes the thread it started.
    pub fn replace(&mut self, place: Place) {
        match self.entries.get_mut(self.index) {
            Some(current) => *current = place,
            None => self.visit(place),
        }
    }

    /// Closing a modal drops its entries, like the web's: Back then leaves the page that opened
    /// it rather than reopening the modal.
    pub fn leave_modal(&mut self) {
        while self.index > 0 && self.entries.get(self.index).is_some_and(Place::is_modal) {
            self.index -= 1;
        }
        self.entries.truncate(self.index + 1);
    }

    fn target(&self, forward: bool, exists: impl Fn(&Place) -> bool) -> Option<usize> {
        let current = self.entries.get(self.index)?;
        let usable = |i: &usize| self.entries[*i] != *current && exists(&self.entries[*i]);
        if forward {
            (self.index + 1..self.entries.len()).find(usable)
        } else {
            (0..self.index).rev().find(usable)
        }
    }

    pub fn can_go(&self, forward: bool, exists: impl Fn(&Place) -> bool) -> bool {
        self.target(forward, exists).is_some()
    }

    /// Steps to the next place that still exists.
    pub fn go(&mut self, forward: bool, exists: impl Fn(&Place) -> bool) -> Option<Place> {
        self.index = self.target(forward, exists)?;
        Some(self.entries[self.index].clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn thread(id: &str) -> Place {
        Place::Thread(id.into())
    }

    #[test]
    fn steps_back_and_forward_and_skips_what_is_gone() {
        let mut history = History::default();
        let all = |_: &Place| true;
        assert!(!history.can_go(false, all));
        for place in [thread("a"), thread("a"), thread("b"), thread("c")] {
            history.visit(place);
        }
        // "b" was deleted since.
        let without_b = |p: &Place| *p != thread("b");
        assert_eq!(history.go(false, without_b), Some(thread("a")));
        assert!(!history.can_go(false, without_b));
        assert_eq!(history.go(true, all), Some(thread("b")));
        // Going somewhere new drops what was ahead.
        history.visit(Place::Settings("/settings/general"));
        assert!(!history.can_go(true, all));
        assert_eq!(history.go(false, all), Some(thread("b")));
    }

    #[test]
    fn closing_a_modal_drops_its_entries() {
        let mut history = History::default();
        for place in [
            thread("a"),
            thread("b"),
            Place::Settings("/settings/general"),
            Place::Usage,
        ] {
            history.visit(place);
        }
        history.leave_modal();
        history.visit(thread("b"));
        assert!(!history.can_go(true, |_| true));
        assert_eq!(history.go(false, |_| true), Some(thread("a")));
    }

    #[test]
    fn a_launched_draft_is_replaced_by_its_thread() {
        let mut history = History::default();
        history.visit(thread("a"));
        history.visit(Place::Draft("p".into()));
        history.replace(thread("new"));
        assert_eq!(history.go(false, |_| true), Some(thread("a")));
        assert_eq!(history.go(true, |_| true), Some(thread("new")));
    }
}
