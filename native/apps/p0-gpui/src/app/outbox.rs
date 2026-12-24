//! The ids of messages whose fate is unknown: the request timed out or the connection dropped, so
//! the server may have taken it. Sending the same content again repeats the ids, and the server
//! answers a command it has seen instead of running it twice.

use std::collections::HashMap;

use p0_client::ClientError;
use serde_json::Value;
use uuid::Uuid;

use super::ComposerKey;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SendIds {
    pub command: String,
    pub message: String,
}

#[derive(PartialEq)]
struct Content {
    /// Where a new thread starts; `None` for a message to a thread.
    project: Option<String>,
    text: String,
    attachments: Vec<Value>,
}

#[derive(Default)]
pub(super) struct Outbox(HashMap<ComposerKey, (Content, SendIds)>);

impl Outbox {
    pub(super) fn ids(
        &mut self,
        key: &ComposerKey,
        project: Option<&str>,
        text: &str,
        attachments: &[Value],
    ) -> SendIds {
        let content = Content {
            project: project.map(ToOwned::to_owned),
            text: text.to_owned(),
            attachments: attachments.to_vec(),
        };
        if let Some((sent, ids)) = self.0.get(key)
            && *sent == content
        {
            return ids.clone();
        }
        let ids = SendIds {
            command: Uuid::new_v4().to_string(),
            message: Uuid::new_v4().to_string(),
        };
        self.0.insert(key.clone(), (content, ids.clone()));
        ids
    }

    /// Forgets the ids when the composer holds something else: typing the same words again later
    /// is a new message.
    pub(super) fn edited(&mut self, key: &ComposerKey, text: &str) {
        if self
            .0
            .get(key)
            .is_some_and(|(sent, _)| sent.text != text.trim())
        {
            self.0.remove(key);
        }
    }

    /// Forgets the ids once the server has answered, either way.
    pub(super) fn answered<T>(&mut self, key: &ComposerKey, result: &Result<T, ClientError>) {
        if result.as_ref().err().is_none_or(ClientError::is_rejection) {
            self.0.remove(key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_retry_repeats_its_ids_only_while_the_first_try_may_have_arrived() {
        let mut outbox = Outbox::default();
        let key = ComposerKey::Draft(Uuid::new_v4());
        let first = outbox.ids(&key, Some("p"), "hello", &[]);
        for unknown in [
            ClientError::Timeout,
            ClientError::Closed,
            ClientError::Transport("closed".into()),
            ClientError::Rpc {
                message: "interrupted".into(),
                error: None,
            },
        ] {
            outbox.answered(&key, &Err::<(), _>(unknown));
            assert_eq!(outbox.ids(&key, Some("p"), "hello", &[]), first);
        }

        let rejected = ClientError::Rpc {
            message: "no".into(),
            error: Some(serde_json::json!({ "message": "no" })),
        };
        outbox.answered(&key, &Err::<(), _>(rejected));
        let second = outbox.ids(&key, Some("p"), "hello", &[]);
        assert_ne!(second, first);
        outbox.answered(&key, &Ok(()));
        assert_ne!(outbox.ids(&key, Some("p"), "hello", &[]), second);
    }

    #[test]
    fn the_same_words_typed_again_are_a_new_message() {
        let mut outbox = Outbox::default();
        let key = ComposerKey::Draft(Uuid::new_v4());
        let first = outbox.ids(&key, None, "continue", &[]);
        outbox.answered(&key, &Err::<(), _>(ClientError::Timeout));
        outbox.edited(&key, "continue\n");
        assert_eq!(outbox.ids(&key, None, "continue", &[]), first);
        outbox.edited(&key, "");
        assert_ne!(outbox.ids(&key, None, "continue", &[]), first);
    }

    #[test]
    fn other_content_gets_other_ids() {
        let mut outbox = Outbox::default();
        let key = ComposerKey::Draft(Uuid::new_v4());
        let mut seen = vec![outbox.ids(&key, Some("p"), "hello", &[])];
        for (project, text, files) in [
            (Some("p"), "hello again", vec![]),
            (Some("q"), "hello again", vec![]),
            (
                Some("q"),
                "hello again",
                vec![serde_json::json!({ "id": "file" })],
            ),
        ] {
            let ids = outbox.ids(&key, project, text, &files);
            assert!(!seen.contains(&ids));
            seen.push(ids);
        }
        let other = ComposerKey::Draft(Uuid::new_v4());
        assert!(!seen.contains(&outbox.ids(&other, Some("p"), "hello", &[])));
    }
}
