//! Signed, persistent sessions. Role and enabled state never come from the client.
use crate::auth::{AuthProvider, AuthenticatedUser, Authentication};
use crate::password::{equal, sign};
use crate::{DbError, HttpResponse, SqliteRuntime, TxContext, TxOutcome};
use ak0_compat::Uuid;
use axum::http::{header, HeaderMap};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CookieOptions {
    pub name: String,
    pub lifetime_seconds: u32,
    pub sliding: bool,
    pub secure_only: bool,
}

pub struct CookieSigner {
    opts: CookieOptions,
    key: [u8; 32],
}

pub struct SessionState {
    pub stamp: String,
    pub enabled: bool,
    pub admin: bool,
}

pub type SessionReader = fn(&TxContext<'_>) -> Result<Option<SessionState>, DbError>;

pub struct SignedCookieAuth {
    pub signer: CookieSigner,
    pub db: Arc<SqliteRuntime>,
    pub lookup: SessionReader,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

struct Ticket {
    principal: AuthenticatedUser,
    expires: u64,
    binding: [u8; 32],
}

impl CookieSigner {
    pub fn new(opts: CookieOptions, secret: &[u8]) -> Result<Self, &'static str> {
        if secret.len() < 32
            || opts.lifetime_seconds == 0
            || opts.name.is_empty()
            || !opts
                .name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return Err("invalid cookie configuration or insufficient key length");
        }
        let key = sign(secret, format!("ak0.session.v1:{}", opts.name).as_bytes());
        Ok(Self { opts, key })
    }

    fn header(&self, token: &str, expires: u64, secure: bool) -> String {
        let expiry = httpdate::fmt_http_date(UNIX_EPOCH + Duration::from_secs(expires));
        let flag = if secure || self.opts.secure_only {
            "; secure"
        } else {
            ""
        };
        format!(
            "{}={token}; expires={expiry}; path=/{flag}; samesite=strict; httponly",
            self.opts.name
        )
    }

    fn mint(&self, id: Uuid, stamp: &str, secure: bool, at: u64) -> String {
        let expires = at + u64::from(self.opts.lifetime_seconds);
        let mut bytes = [0; 104];
        bytes[..16].copy_from_slice(id.as_bytes());
        bytes[16..24].copy_from_slice(&expires.to_be_bytes());
        getrandom::fill(&mut bytes[24..40]).expect("OS randomness unavailable");
        // Bind rather than disclosing the database stamp. Separate MAC domains.
        bytes[40..72].copy_from_slice(&sign(
            &self.key,
            &[b"stamp:".as_slice(), stamp.as_bytes()].concat(),
        ));
        let tag = sign(&self.key, &[b"ticket:".as_slice(), &bytes[..72]].concat());
        bytes[72..].copy_from_slice(&tag);
        self.header(&URL_SAFE_NO_PAD.encode(bytes), expires, secure)
    }

    fn parse(&self, headers: &HeaderMap, at: u64) -> Option<Ticket> {
        let mut token = None;
        for header in headers.get_all(header::COOKIE) {
            for field in header.to_str().ok()?.split(';') {
                if let Some((name, value)) = field.trim().split_once('=') {
                    if name == self.opts.name && token.replace(value).is_some() {
                        return None;
                    }
                }
            }
        }
        let token = token.filter(|v| v.len() <= 150)?;
        let bytes: [u8; 104] = URL_SAFE_NO_PAD.decode(token).ok()?.try_into().ok()?;
        let tag = sign(&self.key, &[b"ticket:".as_slice(), &bytes[..72]].concat());
        if !equal(&bytes[72..], &tag) {
            return None;
        }
        let expires = u64::from_be_bytes(bytes[16..24].try_into().ok()?);
        if expires <= at || expires - at > u64::from(self.opts.lifetime_seconds) {
            return None;
        }
        Some(Ticket {
            principal: AuthenticatedUser::new(Uuid::from_bytes(bytes[..16].try_into().ok()?))?,
            expires,
            binding: bytes[40..72].try_into().ok()?,
        })
    }

    fn validate(
        &self,
        ticket: Ticket,
        state: SessionState,
        secure: bool,
        at: u64,
    ) -> Option<(AuthenticatedUser, Option<String>)> {
        let binding = sign(
            &self.key,
            &[b"stamp:".as_slice(), state.stamp.as_bytes()].concat(),
        );
        if !state.enabled
            || state.stamp.is_empty()
            || !equal(&ticket.binding, &binding)
            || at >= ticket.expires
        {
            return None;
        }
        let renew =
            self.opts.sliding && (ticket.expires - at) * 2 < u64::from(self.opts.lifetime_seconds);
        let cookie = renew.then(|| self.mint(ticket.principal.user_id(), &state.stamp, secure, at));
        Some((ticket.principal.with_admin(state.admin), cookie))
    }
}

impl AuthProvider for SignedCookieAuth {
    fn cookies(&self) -> Option<&CookieSigner> {
        Some(&self.signer)
    }

    fn authenticate_request<'a>(
        &'a self,
        headers: &'a HeaderMap,
        secure: bool,
    ) -> Authentication<'a> {
        Box::pin(async move {
            if self.signer.opts.secure_only && !secure {
                return None;
            }
            let ticket = self.signer.parse(headers, now())?;
            let read = self.lookup;
            let state = self
                .db
                .run_read_tx(Some(ticket.principal), Default::default(), move |tx| {
                    read(tx).map(TxOutcome::Commit)
                })
                .await
                .ok()??;
            self.signer.validate(ticket, state, secure, now())
        })
    }
}

pub fn set_cookie(
    auth: &dyn AuthProvider,
    secure: bool,
    response: HttpResponse,
    claims: Option<(Uuid, String)>,
) -> HttpResponse {
    let Some(signer) = auth.cookies() else {
        return HttpResponse::Empty(503);
    };
    let value = match claims {
        Some((id, stamp))
            if !id.is_empty() && !stamp.is_empty() && (secure || !signer.opts.secure_only) =>
        {
            signer.mint(id, &stamp, secure, now())
        }
        Some(_) => return HttpResponse::Empty(403),
        None => signer.header("", 0, secure),
    };
    response.with_header("Set-Cookie".into(), value)
}

#[test]
fn signed_expiry_and_live_authorization() {
    let opts = || CookieOptions {
        name: "sid".into(),
        lifetime_seconds: 100,
        sliding: true,
        secure_only: false,
    };
    assert!(CookieSigner::new(opts(), &[0; 31]).is_err());
    let signer = CookieSigner::new(opts(), &[1; 32]).unwrap();
    let id = Uuid::from_bytes([7; 16]);
    let cookie = signer.mint(id, "revision", true, 10);
    assert!(cookie.contains("; secure; samesite=strict; httponly"));
    let mut headers = HeaderMap::new();
    let pair = cookie.split(';').next().unwrap();
    headers.insert(header::COOKIE, pair.parse().unwrap());
    assert!(signer.parse(&headers, 110).is_none());
    let check = |stamp: &str, enabled, t| {
        signer.validate(
            signer.parse(&headers, t).unwrap(),
            SessionState {
                stamp: stamp.into(),
                enabled,
                admin: true,
            },
            true,
            t,
        )
    };
    assert!(check("revision", false, 10).is_none());
    assert!(check("other", true, 10).is_none());
    assert!(check("revision", true, 60).unwrap().1.is_none());
    let (p, renewal) = check("revision", true, 61).unwrap();
    assert!(p.is_admin() && p.user_id() == id && renewal.is_some());
    headers.append(header::COOKIE, pair.parse().unwrap());
    assert!(signer.parse(&headers, 10).is_none());
    let mut bytes = pair.as_bytes().to_vec();
    bytes[10] = if bytes[10] == b'A' { b'B' } else { b'A' };
    headers.insert(header::COOKIE, bytes.try_into().unwrap());
    assert!(signer.parse(&headers, 10).is_none());
}
