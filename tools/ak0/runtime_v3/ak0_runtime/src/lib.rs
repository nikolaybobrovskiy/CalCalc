//! Application-agnostic server runtime for compiled AK0/0.3 services.
//!
//! Provides HTTP transport (Axum), generic `HttpResponse` (`Empty` / `Json`),
//! dedicated blocking SQLite writer worker (`BEGIN IMMEDIATE`) + read pool (`BEGIN DEFERRED`),
//! startup schema fingerprint guard, non-empty `AuthenticatedUser` principal, `Clock`,
//! and pure AK0/0.3 built-in functions. Contains ZERO application-specific logic.

pub mod auth;
pub mod backup;
pub mod bearer;
pub mod builtins;
pub mod clock;
pub mod host;
pub mod http;
pub mod http_client;
pub mod logging;
pub mod multipart;
pub mod password;
pub mod rate;
pub mod service_host;
pub mod session;
pub mod sqlite;

pub use auth::{AuthProvider, AuthenticatedUser};
pub use clock::{Clock, FakeClock, SystemUtcClock};
pub use http::{parse_route_i64, parse_route_int32, parse_route_uuid, HttpResponse, ServiceConfig};
pub use sqlite::{
    compute_schema_fingerprint, DbError, SqliteRuntime, SqliteRuntimeConfig, TxContext, TxOutcome,
};

#[cfg(feature = "test-auth")]
pub use auth::TestHeaderAuth;

#[cfg(feature = "fault-injection")]
pub use sqlite::{FaultHook, FaultPoint};
