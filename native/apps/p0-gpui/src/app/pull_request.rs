//! What the branch picker and the Checkout pull request dialog accept: the web's
//! `parsePullRequestReference` (`pullRequestLinkInput.ts`) with the forge definitions' checkout
//! commands and change request URLs (`source-control-{github,gitlab,forgejo,azure-devops,
//! bitbucket}/src/shared/definition.ts`). GitCafe and TanStack Source URLs are not recognised;
//! type their number instead.

/// Drops `word` and the blanks after it from the front of `text`, ignoring case.
fn strip_word<'a>(text: &'a str, word: &str) -> Option<&'a str> {
    let head = text.get(..word.len())?;
    if !head.eq_ignore_ascii_case(word) {
        return None;
    }
    let rest = &text[word.len()..];
    let trimmed = rest.trim_start();
    (trimmed.len() < rest.len()).then_some(trimmed)
}

/// The argument of a forge CLI's checkout command (`gh pr checkout 42`), if `input` is one.
fn checkout_argument(input: &str) -> Option<&str> {
    // Each command is its words, where a word may have alternatives.
    const COMMANDS: &[&[&[&str]]] = &[
        &[&["gh"], &["pr"], &["checkout"]],
        &[&["glab"], &["mr"], &["checkout"]],
        &[&["src"], &["pr"], &["checkout"]],
        &[&["gt"], &["pr"], &["checkout", "co"]],
        &[&["tea"], &["pr", "pulls", "pull"], &["checkout", "co"]],
    ];
    COMMANDS.iter().find_map(|command| {
        let mut rest = input;
        for alternatives in *command {
            rest = alternatives.iter().find_map(|w| strip_word(rest, w))?;
        }
        let argument = rest.trim();
        (!argument.is_empty()).then_some(argument)
    })
}

fn is_number(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

/// Whether `url` is a change request page of a forge the web knows.
fn is_change_request_url(url: &str) -> bool {
    let (https, rest) = if let Some(rest) = url.strip_prefix("https://") {
        (true, rest)
    } else if let Some(rest) = strip_prefix_ignore_case(url, "http://") {
        (false, rest)
    } else if let Some(rest) = strip_prefix_ignore_case(url, "https://") {
        (true, rest)
    } else {
        return false;
    };
    let location = rest.split(['?', '#']).next().unwrap_or("");
    if location.chars().any(char::is_whitespace) {
        return false;
    }
    let mut parts = location.split('/');
    let host = parts.next().unwrap_or("").to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    let segments: Vec<&str> = parts.collect();
    if segments
        .iter()
        .take(segments.len().saturating_sub(1))
        .any(|s| s.is_empty())
    {
        return false;
    }
    let segments: Vec<&str> = segments.into_iter().filter(|s| !s.is_empty()).collect();
    let tail = |marker: &str| -> Option<usize> {
        // `<path>/<marker>/<number>`, with anything after the number.
        segments
            .iter()
            .enumerate()
            .skip(1)
            .find(|(i, s)| **s == marker && segments.get(i + 1).is_some_and(|n| is_number(n)))
            .map(|(i, _)| i)
    };
    // GitHub: owner/repo/pull/N, exactly two segments before the marker.
    if tail("pull") == Some(2) {
        return true;
    }
    // GitLab: group(/subgroup)*/project/-/merge_requests/N.
    if segments.iter().position(|s| *s == "-").is_some_and(|dash| {
        dash >= 2
            && segments.get(dash + 1) == Some(&"merge_requests")
            && segments.get(dash + 2).is_some_and(|n| is_number(n))
    }) {
        return true;
    }
    // Forgejo and Gitea: at least owner/repo before pulls/N.
    if tail("pulls").is_some_and(|i| i >= 2) {
        return true;
    }
    // Azure DevOps: https only, `_git/<repo>/pullrequest/N` on its own hosts.
    let azure = host == "dev.azure.com" || host.ends_with(".visualstudio.com");
    if https
        && azure
        && segments
            .iter()
            .position(|s| *s == "_git")
            .is_some_and(|git| {
                segments.get(git + 2) == Some(&"pullrequest")
                    && segments.get(git + 3).is_some_and(|n| is_number(n))
            })
    {
        return true;
    }
    // Bitbucket: workspace/repo/pull-requests/N.
    let bitbucket = host == "bitbucket.org"
        || host.ends_with(".bitbucket.org")
        || host.split('.').any(|label| label == "bitbucket");
    bitbucket && tail("pull-requests") == Some(2)
}

fn strip_prefix_ignore_case<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let head = text.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix)
        .then(|| &text[prefix.len()..])
}

/// `parsePullRequestReference`: the reference to hand the server, or `None` when the text is not
/// a pull request URL, a forge's checkout command, `123` or `#123`.
pub(super) fn parse_reference(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = checkout_argument(trimmed).unwrap_or(trimmed);
    if is_change_request_url(normalized) {
        return Some(normalized.to_owned());
    }
    let number = normalized.strip_prefix('#').unwrap_or(normalized);
    is_number(number).then(|| number.to_owned())
}

/// Picks one branch of an ICU `{name, select, a {..} other {..}}` block in a translated
/// template, as the web's message formatter would for `name = value`. Other text is kept.
pub(super) fn icu_select(template: &str, name: &str, value: &str) -> String {
    let opening = format!("{{{name}, select,");
    let Some(start) = template.find(&opening) else {
        return template.to_owned();
    };
    let bytes = template.as_bytes();
    let mut depth = 0usize;
    let mut end = None;
    for (i, b) in bytes.iter().enumerate().skip(start) {
        match b {
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    end = Some(i);
                    break;
                }
            }
            _ => {}
        }
    }
    let Some(end) = end else {
        return template.to_owned();
    };
    // `key {text}` pairs, where the text may hold braces of its own.
    let mut body = &template[start + opening.len()..end];
    let mut options: Vec<(&str, &str)> = Vec::new();
    while let Some(open) = body.find('{') {
        let key = body[..open].trim();
        let mut depth = 0usize;
        let mut close = None;
        for (i, b) in body.bytes().enumerate().skip(open) {
            match b {
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        close = Some(i);
                        break;
                    }
                }
                _ => {}
            }
        }
        let Some(close) = close else { break };
        options.push((key, &body[open + 1..close]));
        body = &body[close + 1..];
    }
    let chosen = options
        .iter()
        .find(|(key, _)| *key == value)
        .or_else(|| options.iter().find(|(key, _)| *key == "other"))
        .map_or("", |(_, text)| *text);
    format!("{}{}{}", &template[..start], chosen, &template[end + 1..])
}

/// The sentence in an RPC failure (`rpc failure: {"_tag":..,"detail":"..."}`), as the web's
/// `thrownErrorMessage` finds it; the text itself when it holds no JSON detail.
pub(crate) fn readable_rpc_error(message: &str) -> String {
    let body = message.strip_prefix("rpc failure: ").unwrap_or(message);
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return body.to_owned();
    };
    ["detail", "message", "reason"]
        .iter()
        .find_map(|key| value.get(*key)?.as_str())
        .map_or_else(|| message.to_owned(), str::to_owned)
}

/// What CSS `capitalize` does to a label: the first letter of each word, upper case.
pub(super) fn capitalize(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at_word_start = true;
    for c in text.chars() {
        if at_word_start {
            out.extend(c.to_uppercase());
        } else {
            out.push(c);
        }
        at_word_start = c.is_whitespace();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn select_blocks_pick_their_branch() {
        let t =
            "Checkout {term, select, mr {merge request} cr {change request} other {pull request}}";
        assert_eq!(icu_select(t, "term", "mr"), "Checkout merge request");
        assert_eq!(icu_select(t, "term", "other"), "Checkout pull request");
        assert_eq!(icu_select(t, "term", "nothing"), "Checkout pull request");
        let nested = "{state, select, open {open} other {{state}}} now";
        assert_eq!(icu_select(nested, "state", "open"), "open now");
        assert_eq!(icu_select(nested, "state", "merged"), "{state} now");
        assert_eq!(icu_select("plain", "term", "mr"), "plain");
        assert_eq!(capitalize("pull request"), "Pull Request");
    }

    #[test]
    fn rpc_failures_read_as_their_detail() {
        let raw = r#"rpc failure: {"_tag":"SourceControlProviderError","detail":"No credential for github.com.","cause":{}}"#;
        assert_eq!(readable_rpc_error(raw), "No credential for github.com.");
        assert_eq!(
            readable_rpc_error(r#"{"_tag":"X","message":"Nope"}"#),
            "Nope"
        );
        assert_eq!(readable_rpc_error("connection closed"), "connection closed");
        assert_eq!(readable_rpc_error("rpc failure: Refused."), "Refused.");
        assert_eq!(
            readable_rpc_error(r#"rpc failure: {"_tag":"X"}"#),
            r#"rpc failure: {"_tag":"X"}"#
        );
    }

    #[test]
    fn numbers_with_or_without_a_hash() {
        assert_eq!(parse_reference("123").as_deref(), Some("123"));
        assert_eq!(parse_reference("  #42 ").as_deref(), Some("42"));
        assert_eq!(parse_reference("#"), None);
        assert_eq!(parse_reference("12a"), None);
        assert_eq!(parse_reference("feature/x"), None);
        assert_eq!(parse_reference(""), None);
    }

    #[test]
    fn forge_urls_pass_through_whole() {
        for url in [
            "https://github.com/acme/app/pull/7",
            "http://ghe.example.com/acme/app/pull/7/files?x=1#top",
            "https://gitlab.com/group/sub/app/-/merge_requests/9",
            "https://git.example.com/acme/app/pulls/3",
            "https://forge.example.com/some/path/acme/app/pulls/3",
            "https://dev.azure.com/org/proj/_git/app/pullrequest/12",
            "https://org.visualstudio.com/proj/_git/app/pullrequest/12?x",
            "https://bitbucket.org/acme/app/pull-requests/5/overview",
        ] {
            assert_eq!(parse_reference(url).as_deref(), Some(url), "{url}");
        }
    }

    #[test]
    fn other_pages_are_not_pull_requests() {
        for url in [
            "https://github.com/acme/app/issues/7",
            "https://github.com/acme/pull/7",
            "https://github.com/acme/app/pull/x",
            "https://gitlab.com/app/-/merge_requests/9",
            "http://dev.azure.com/org/proj/_git/app/pullrequest/12",
            "https://example.com/acme/app/pull-requests/5",
            "ftp://github.com/acme/app/pull/7",
            "https://github.com/acme/app/pull/7 trailing words",
        ] {
            assert_eq!(parse_reference(url), None, "{url}");
        }
    }

    #[test]
    fn checkout_commands_name_their_argument() {
        assert_eq!(parse_reference("gh pr checkout 42").as_deref(), Some("42"));
        assert_eq!(
            parse_reference("GH  PR   checkout #42").as_deref(),
            Some("42")
        );
        assert_eq!(
            parse_reference("gh pr checkout https://github.com/acme/app/pull/7").as_deref(),
            Some("https://github.com/acme/app/pull/7")
        );
        assert_eq!(parse_reference("glab mr checkout 9").as_deref(), Some("9"));
        assert_eq!(parse_reference("tea pulls co 3").as_deref(), Some("3"));
        assert_eq!(parse_reference("gt pr checkout 3").as_deref(), Some("3"));
        assert_eq!(parse_reference("src pr checkout 3").as_deref(), Some("3"));
        assert_eq!(parse_reference("gh pr checkout"), None);
        assert_eq!(parse_reference("gh pr view 42"), None);
        assert_eq!(parse_reference("gh pr checkout feature"), None);
    }
}
