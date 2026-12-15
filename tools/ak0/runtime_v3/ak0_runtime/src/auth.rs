//! Principal invariant and pluggable authentication provider.

use ak0_compat::Uuid;
use axum::http::HeaderMap;
use std::{future::Future, pin::Pin};

/// Non-spoofable authenticated user principal guaranteed to hold a non-empty UUID.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AuthenticatedUser(Uuid, bool);

impl AuthenticatedUser {
    pub fn new(user_id: Uuid) -> Option<Self> {
        if user_id.is_empty() {
            None
        } else {
            Some(Self(user_id, false))
        }
    }

    pub fn user_id(&self) -> Uuid {
        self.0
    }

    pub fn with_admin(self, admin: bool) -> Self {
        Self(self.0, admin)
    }

    pub fn is_admin(&self) -> bool {
        self.1
    }
}

pub type Authentication<'a> =
    Pin<Box<dyn Future<Output = Option<(AuthenticatedUser, Option<String>)>> + Send + 'a>>;

pub trait AuthProvider: Send + Sync + 'static {
    fn authenticate(&self, _: &HeaderMap) -> Option<AuthenticatedUser> {
        None
    }

    /// Validated principal and optional sliding renewal. Sync providers keep their ABI.
    fn authenticate_request<'a>(&'a self, headers: &'a HeaderMap, _: bool) -> Authentication<'a> {
        Box::pin(std::future::ready(
            self.authenticate(headers).map(|p| (p, None)),
        ))
    }

    fn cookies(&self) -> Option<&crate::session::CookieSigner> {
        None
    }
}

/// Fail-closed default provider when no auth backend is configured.
pub struct DenyAllAuth;

impl AuthProvider for DenyAllAuth {
    fn authenticate(&self, _headers: &HeaderMap) -> Option<AuthenticatedUser> {
        None
    }
}

/// Test-only header authentication provider, physically compiled out of release builds
/// unless `--features test-auth` is explicitly enabled.
#[cfg(feature = "test-auth")]
pub struct TestHeaderAuth {
    pub header_name: String,
}

#[cfg(feature = "test-auth")]
impl Default for TestHeaderAuth {
    fn default() -> Self {
        Self {
            header_name: "x-test-user-id".to_string(),
        }
    }
}

#[cfg(feature = "test-auth")]
impl AuthProvider for TestHeaderAuth {
    fn authenticate(&self, headers: &HeaderMap) -> Option<AuthenticatedUser> {
        let raw = headers.get(&self.header_name)?.to_str().ok()?;
        let uuid = Uuid::parse_d(raw)?;
        AuthenticatedUser::new(uuid)
    }
}
