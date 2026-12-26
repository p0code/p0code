//! Order keys of the sidebar's Active section: the web's `activeThreadSortKey` and
//! `sortActiveThreadsByOrderKey` (`packages/client-runtime/src/state/threadSort.ts`). Keys are
//! lowercase digit strings compared as plain strings, and a smaller key sorts higher.

use p0_protocol::ThreadShell;

const DIGITS: &[u8] = b"abcdefghijklmnopqrstuvwxyz";
/// Prefix of a tier that sorts before every plain key.
const LEADING_TIER: &str = "0";
const IMPLIED_KEY_WIDTH: usize = 10;

fn millis(iso: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|t| t.timestamp_millis())
}

/// The time a thread nobody arranged is placed by: its creation, or when it was last unsettled.
fn anchor_millis(thread: &ThreadShell) -> i64 {
    let at = |iso: Option<&str>| iso.and_then(millis).unwrap_or(0);
    at(Some(&thread.created_at)).max(at(thread.unsettled_at.as_deref()))
}

/// `activeThreadSortKey`: a thread nobody arranged takes an implied key from its anchor time,
/// newest first, in a tier ahead of every arranged key. A move then writes only the moved thread.
pub(super) fn active_sort_key(thread: &ThreadShell) -> String {
    if let Some(key) = &thread.active_order_key {
        return key.clone();
    }
    let max = (DIGITS.len() as u128).pow(IMPLIED_KEY_WIDTH as u32) - 1;
    let anchor = (anchor_millis(thread).max(0) as u128).min(max);
    let mut value = max - anchor;
    let mut digits = String::new();
    for _ in 0..IMPLIED_KEY_WIDTH {
        digits.insert(0, DIGITS[(value % DIGITS.len() as u128) as usize] as char);
        value /= DIGITS.len() as u128;
    }
    // A trailing "a" leaves no room to place a thread directly above this one.
    format!("{LEADING_TIER}{digits}n")
}

/// `sortActiveThreadsByOrderKey`.
pub(super) fn sort_active_by_key(threads: &mut [&ThreadShell]) {
    threads.sort_by_cached_key(|t| (active_sort_key(t), t.id.clone()));
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn thread(id: &str, created: &str, extra: serde_json::Value) -> ThreadShell {
        let mut value = json!({
            "id": id, "projectId": "p", "title": id,
            "providerInstanceId": "x",
            "modelSelection": {"instanceId": "x", "model": "m"},
            "runtimeMode": "full-access", "interactionMode": "default",
            "status": "idle", "createdAt": created, "updatedAt": created,
        });
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn unarranged_threads_sort_newest_first_and_ahead_of_arranged_ones() {
        let old = thread("old", "2026-01-01T00:00:00Z", json!({}));
        let new = thread("new", "2026-02-01T00:00:00Z", json!({}));
        let arranged = thread(
            "arranged",
            "2026-03-01T00:00:00Z",
            json!({"activeOrderKey": "m"}),
        );
        let mut list = vec![&old, &arranged, &new];
        sort_active_by_key(&mut list);
        let ids: Vec<_> = list.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["new", "old", "arranged"]);
    }
}
