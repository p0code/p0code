//! Links to threads, as `packages/shared/src/threadLinks.ts` writes them, and how one opens from
//! this client, which is connected to a single environment (`resolveLinkedThreadOpen`).

const V1_PREFIX: &str = "t3-thread://v1/";
const V2_PREFIX: &str = "t3-thread://v2/";
/// `DEFAULT_HOSTED_APP_URL` and its thread path.
pub const HOSTED_PREFIX: &str = "https://app.t3.codes/threads/";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadLink {
    /// A v1 link names no environment; the one the text is from stands in.
    pub environment_id: Option<String>,
    pub thread_id: String,
}

fn id(text: &str) -> Option<String> {
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let hex = bytes.get(at + 1..at + 3)?;
            let hex = std::str::from_utf8(hex).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hosted_segment(text: &str) -> bool {
    !text.is_empty()
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'%' | b'-'))
}

/// The ids as written. Thread ids can hold percent escapes of their own, so they are not decoded,
/// except in a hosted link, which escapes them itself.
pub fn parse_thread_link(href: &str) -> Option<ThreadLink> {
    if let Some(path) = href.strip_prefix(HOSTED_PREFIX) {
        let (environment, thread) = path.split_once('/')?;
        if !hosted_segment(environment) || !hosted_segment(thread) {
            return None;
        }
        return Some(ThreadLink {
            environment_id: Some(id(&percent_decode(environment)?)?),
            thread_id: id(&percent_decode(thread)?)?,
        });
    }
    if let Some(thread) = href.strip_prefix(V1_PREFIX) {
        return Some(ThreadLink {
            environment_id: None,
            thread_id: id(thread)?,
        });
    }
    let (environment, thread) = href.strip_prefix(V2_PREFIX)?.split_once('/')?;
    Some(ThreadLink {
        environment_id: Some(id(environment)?),
        thread_id: id(thread)?,
    })
}

/// The hosted thread links written bare in plain text, which Markdown does not make links of.
pub fn bare_hosted_links(text: &str) -> Vec<std::ops::Range<usize>> {
    let mut found = Vec::new();
    let mut from = 0;
    while let Some(at) = text[from..].find(HOSTED_PREFIX).map(|at| at + from) {
        let rest = &text[at + HOSTED_PREFIX.len()..];
        let segment = |text: &str| {
            text.bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'%' | b'-'))
                .count()
        };
        let environment = segment(rest);
        let thread = rest[environment..].strip_prefix('/').map_or(0, segment);
        let end = at + HOSTED_PREFIX.len() + environment + 1 + thread;
        // Inside a longer address, such as a redirect target, it is not a link of its own.
        let inside = text[..at]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphanumeric() || "%/?#=&@+-".contains(c));
        let runs_on = |end: usize| {
            text[end..]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphanumeric() || "_%/?#-".contains(c))
        };
        if environment > 0 && thread > 0 && !inside && !runs_on(end) {
            found.push(at..end);
        }
        from = at + HOSTED_PREFIX.len();
    }
    found
}

/// The thread ids a link can name: as written, then decoded.
fn candidates(thread_id: &str) -> impl Iterator<Item = String> {
    let decoded = percent_decode(thread_id).filter(|decoded| decoded != thread_id);
    std::iter::once(thread_id.to_owned()).chain(decoded)
}

/// How a thread on `environment_id` opens from here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolved {
    /// One of this environment's live threads.
    Local { thread_id: String },
    /// Read-only, through this environment's link to the one that has it.
    Linked {
        environment_id: String,
        thread_id: String,
        label: String,
    },
    /// This environment lists no such thread.
    Missing,
    /// An environment this one holds no link to.
    Elsewhere,
}

/// `local` is this environment's id, `is_live` whether it lists a thread, and `linked` the name of
/// an environment it links to.
pub fn resolve(
    link: &ThreadLink,
    local: Option<&str>,
    is_live: impl Fn(&str) -> bool,
    linked: impl Fn(&str) -> Option<String>,
) -> Resolved {
    let environment = link.environment_id.as_deref();
    if environment.is_none() || environment == local {
        return candidates(&link.thread_id)
            .find(|id| is_live(id))
            .map_or(Resolved::Missing, |thread_id| Resolved::Local { thread_id });
    }
    let environment = environment.unwrap_or_default();
    match linked(environment) {
        Some(label) => Resolved::Linked {
            environment_id: environment.to_owned(),
            thread_id: link.thread_id.clone(),
            label,
        },
        None => Resolved::Elsewhere,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(environment: Option<&str>, thread: &str) -> ThreadLink {
        ThreadLink {
            environment_id: environment.map(str::to_owned),
            thread_id: thread.to_owned(),
        }
    }

    #[test]
    fn reads_every_form_of_link() {
        assert_eq!(
            parse_thread_link("t3-thread://v2/env-1/thread%3Aa"),
            Some(link(Some("env-1"), "thread%3Aa"))
        );
        assert_eq!(
            parse_thread_link("t3-thread://v1/thread-1"),
            Some(link(None, "thread-1"))
        );
        // A hosted link escapes its ids itself.
        assert_eq!(
            parse_thread_link("https://app.t3.codes/threads/env%2E1/thread%3Aa"),
            Some(link(Some("env.1"), "thread:a"))
        );
        for other in [
            "t3-thread://v2/env-only",
            "t3-thread://v1/",
            "t3-thread://v3/a/b",
            "https://app.t3.codes/threads/env",
            "https://app.t3.codes/threads/env/thread?x=1",
            "https://example.com/threads/env/thread",
        ] {
            assert_eq!(parse_thread_link(other), None, "{other}");
        }
    }

    #[test]
    fn finds_hosted_links_written_bare() {
        let text = "See https://app.t3.codes/threads/env-1/t-1. Not \
                    https://x.dev/?to=https://app.t3.codes/threads/a/b or \
                    https://app.t3.codes/threads/a/b/c";
        let found: Vec<&str> = bare_hosted_links(text)
            .into_iter()
            .map(|range| &text[range])
            .collect();
        assert_eq!(found, ["https://app.t3.codes/threads/env-1/t-1"]);
        assert!(bare_hosted_links("https://app.t3.codes/threads/").is_empty());
    }

    #[test]
    fn opens_here_through_a_link_or_not_at_all() {
        let live = |id: &str| id == "t:1";
        let linked = |id: &str| (id == "peer").then(|| "Studio".to_owned());
        let open = |l: ThreadLink| resolve(&l, Some("me"), live, linked);
        // This environment's own thread opens as one, named, unnamed or percent-escaped.
        for l in [
            link(Some("me"), "t:1"),
            link(None, "t:1"),
            link(Some("me"), "t%3A1"),
        ] {
            assert_eq!(
                open(l),
                Resolved::Local {
                    thread_id: "t:1".to_owned()
                }
            );
        }
        assert_eq!(open(link(Some("me"), "gone")), Resolved::Missing);
        assert_eq!(
            open(link(Some("peer"), "t:1")),
            Resolved::Linked {
                environment_id: "peer".to_owned(),
                thread_id: "t:1".to_owned(),
                label: "Studio".to_owned(),
            }
        );
        assert_eq!(open(link(Some("stranger"), "t:1")), Resolved::Elsewhere);
    }
}
