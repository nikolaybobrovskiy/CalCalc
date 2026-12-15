//! Optional, stateless bearer namespace. Never combine with cookie credentials.
use crate::{session::SessionReader, AuthenticatedUser, SqliteRuntime, TxOutcome};
use axum::http::{header, HeaderMap};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::Arc;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BearerOptions {
    pub prefix: String,
    pub token_env: String,
    pub principal: String,
}

pub(crate) struct Bearer {
    digest: [u8; 32],
    user: AuthenticatedUser,
    db: Arc<SqliteRuntime>,
    reader: SessionReader,
}

impl std::fmt::Debug for Bearer {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("Bearer(..)")
    }
}

fn matches(headers: &HeaderMap, digest: &[u8; 32]) -> bool {
    let mut all = headers.get_all(header::AUTHORIZATION).iter();
    let Some(value) = all.next().and_then(|v| v.to_str().ok()) else {
        return false;
    };
    if all.next().is_some()
        || !value
            .get(..7)
            .is_some_and(|s| s.eq_ignore_ascii_case("Bearer "))
    {
        return false;
    }
    crate::password::equal(digest, &Sha256::digest(value[7..].trim().as_bytes()))
}

pub async fn active(
    db: &Arc<SqliteRuntime>,
    user: Option<AuthenticatedUser>,
    reader: Option<SessionReader>,
) -> bool {
    let (Some(user), Some(read)) = (user, reader) else {
        return false;
    };
    db.run_read_tx(Some(user), Default::default(), move |tx| {
        read(tx).map(TxOutcome::Commit)
    })
    .await
    .is_ok_and(|record| record.is_some_and(|s| s.enabled))
}

impl Bearer {
    pub(crate) fn new(
        options: &BearerOptions,
        db: Arc<SqliteRuntime>,
        reader: Option<SessionReader>,
    ) -> Result<Option<Self>, &'static str> {
        if !options.prefix.starts_with('/') || options.prefix.ends_with('/') {
            return Err("invalid bearer prefix");
        }
        let token = std::env::var(&options.token_env).unwrap_or_default();
        if token.trim().is_empty() {
            return Ok(None);
        }
        let user = ak0_compat::Uuid::parse_d(&options.principal)
            .and_then(AuthenticatedUser::new)
            .ok_or("invalid bearer principal")?;
        Ok(Some(Self {
            digest: Sha256::digest(token.trim().as_bytes()).into(),
            user,
            db,
            reader: reader.ok_or("missing session query")?,
        }))
    }
    pub(crate) async fn authenticate(&self, headers: &HeaderMap) -> Option<AuthenticatedUser> {
        if matches(headers, &self.digest)
            && active(&self.db, Some(self.user), Some(self.reader)).await
        {
            Some(self.user)
        } else {
            None
        }
    }
}

#[test]
fn scheme_only_is_case_insensitive_and_duplicates_fail() {
    let digest = Sha256::digest(b"VALUE").into();
    let mut headers = HeaderMap::new();
    assert!(!matches(&headers, &digest));
    for s in ["Basic VALUE", "Bearer Value", "Bearer  ", "BearerVALUE"] {
        headers.insert(header::AUTHORIZATION, s.parse().unwrap());
        assert!(!matches(&headers, &digest));
    }
    headers.insert(header::AUTHORIZATION, "bEaReR  VALUE ".parse().unwrap());
    assert!(matches(&headers, &digest));
    headers.append(header::AUTHORIZATION, "Bearer VALUE".parse().unwrap());
    assert!(!matches(&headers, &digest));
}
