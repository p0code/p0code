//! Accessibility names. GPUI reports a plain `div` to the platform only once it has a role, and
//! an icon-only control has no text to take a name from, so macOS VoiceOver and the AX tree show
//! nothing for these. Buttons built from `div`s carry their role and label through this.

use gpui_kit::{Role, SharedString, StatefulInteractiveElement};

pub trait Named: StatefulInteractiveElement + Sized {
    /// Exposes the element as a button called `label`.
    fn button_named(self, label: impl Into<SharedString>) -> Self {
        self.role(Role::Button).aria_label(label)
    }
}

impl<E: StatefulInteractiveElement> Named for E {}
