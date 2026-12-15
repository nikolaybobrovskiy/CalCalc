//! Opt-in HTTP pipeline. All prefixes, application headers, error extensions and
//! access exceptions belong to the service profile, never to the transport.
use crate::auth::{AuthProvider, AuthenticatedUser};
use crate::backup::Backups;
use crate::bearer::{Bearer, BearerOptions};
use crate::http::{request_trace, route_not_found_with_policy, HttpResponse, ServiceConfig};
use crate::http_client::{Client, Upstream};
use crate::password::PasswordPolicy;
use crate::rate::{Limiter, Limits, Reservation};
use crate::session::{CookieOptions, CookieSigner, SessionReader, SignedCookieAuth};
use crate::SqliteRuntime;
use axum::extract::{ConnectInfo, Request};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::middleware::{from_fn, Next};
use axum::response::{IntoResponse, Response};
use axum::Router;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::Read;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApiVersionGuard {
    pub prefix: String,
    pub except: Vec<String>,
    pub header: String,
    pub current: i64,
    pub mismatch_status: u16,
    pub mismatch_body: Value,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PrincipalGuard {
    pub except_exact: Vec<String>,
    pub except_prefix: Vec<String>,
    pub header: String,
    pub mismatch: Value,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OriginCsrfGuard {
    pub prefix: String,
    pub unsafe_header: String,
    pub unsafe_value: String,
    pub check_referer: bool,
    pub principal: Option<PrincipalGuard>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StaticSpaFallback {
    pub root: PathBuf,
    pub exclude: Vec<String>,
    pub max_file_bytes: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Profile {
    pub version: Option<ApiVersionGuard>,
    pub security: Option<OriginCsrfGuard>,
    pub trust_loopback_proto: bool,
    pub static_spa: Option<StaticSpaFallback>,
    pub json_body_prefixes: Vec<String>,
    pub problems: BTreeMap<u16, Value>,
    pub flags: BTreeMap<String, bool>,
    pub strings: BTreeMap<String, String>,
    pub integers: BTreeMap<String, i64>,
    pub max_body_bytes: Option<usize>,
    pub upstreams: BTreeMap<String, Upstream>,
    pub bearer_token: Option<BearerOptions>,
    pub cookie: Option<CookieOptions>,
    pub password_iterations: Option<u32>,
    pub limits: Option<Limits>,
    pub backup: Option<Backups>,
    pub logging: Option<crate::logging::LoggingConfig>,
}

#[derive(Debug)]
pub struct Host {
    profile: Profile,
    clients: BTreeMap<String, Client>,
    bearer: Option<Bearer>,
    passwords: Option<PasswordPolicy>,
    limiter: Option<Arc<Limiter>>,
}

impl ServiceConfig {
    pub(crate) fn upstream(&self, key: &str) -> Option<&Client> {
        self.host.as_ref()?.clients.get(key)
    }

    pub fn upstream_enabled(&self, key: &str) -> bool {
        self.upstream(key).is_some()
    }

    pub fn bearer_enabled(&self) -> bool {
        self.host.as_ref().is_some_and(|h| h.bearer.is_some())
    }

    pub fn string(&self, key: &str, fallback: String) -> String {
        self.host
            .as_ref()
            .and_then(|h| h.profile.strings.get(key))
            .cloned()
            .unwrap_or(fallback)
    }

    pub fn integer(&self, key: &str, fallback: i64) -> i64 {
        self.host
            .as_ref()
            .and_then(|h| h.profile.integers.get(key))
            .copied()
            .unwrap_or(fallback)
    }

    /// Only for routes with a typed body and an explicit media-type policy.
    /// An absent body must still reach the route's ordinary binding error.
    pub fn accepts_body(&self, req: &Request) -> bool {
        let Some(host) = &self.host else { return true };
        if !excluded(req.uri().path(), &host.profile.json_body_prefixes) {
            return true;
        }
        let headers = req.headers();
        if !headers.contains_key(header::CONTENT_TYPE) {
            return !headers.contains_key(header::TRANSFER_ENCODING)
                && single(headers, "content-length").unwrap_or("0") == "0";
        }
        single(headers, "content-type").is_some_and(|s| {
            let mime = s
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            mime == "application/json" || (mime.contains('/') && mime.ends_with("+json"))
        })
    }

    pub fn flag(&self, name: &str, fallback: bool) -> bool {
        self.host
            .as_ref()
            .and_then(|h| h.profile.flags.get(name))
            .copied()
            .unwrap_or(fallback)
    }

    pub fn api_version(&self, fallback: i64) -> i64 {
        self.host
            .as_ref()
            .and_then(|h| h.profile.version.as_ref())
            .map_or(fallback, |v| v.current)
    }

    pub fn passwords(&self) -> Option<&PasswordPolicy> {
        self.host.as_ref()?.passwords.as_ref()
    }

    pub fn internal_error(&self) -> Response {
        if self
            .host
            .as_ref()
            .is_some_and(|h| h.profile.problems.contains_key(&500))
        {
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        } else {
            crate::http::internal_server_error_with_policy(&self.error_policy)
        }
    }
}

pub async fn database_available(db: &Arc<SqliteRuntime>) -> bool {
    db.run_read_tx(None, Default::default(), |tx| {
        tx.check_before_query("database_available")?;
        let value = tx
            .conn()
            .query_row("SELECT 1", [], |r| r.get::<_, i64>(0))
            .map_err(crate::sqlite::map_rusqlite_err)?;
        tx.check_after_query("database_available")?;
        Ok(crate::TxOutcome::Commit(value))
    })
    .await
        == Ok(1)
}

pub fn from_environment(
    db: Arc<SqliteRuntime>,
    reader: Option<SessionReader>,
    default: Arc<dyn AuthProvider>,
) -> Result<(ServiceConfig, Arc<dyn AuthProvider>), Box<dyn std::error::Error + Send + Sync>> {
    let Some(path) = std::env::var_os("AK0_HOST_CONFIG") else {
        return Ok((ServiceConfig::default(), default));
    };
    let profile = serde_json::from_slice(&std::fs::read(path)?)?;
    let key = hex::decode(std::env::var("AK0_SESSION_KEY_HEX").unwrap_or_default())?;
    Ok(configure(profile, db, reader, &key)?)
}

/// The profile contains no signing material. A missing key or generated reader
/// is a startup error, never a fallback to header credentials.
pub fn configure(
    mut profile: Profile,
    db: Arc<SqliteRuntime>,
    reader: Option<SessionReader>,
    key: &[u8],
) -> Result<(ServiceConfig, Arc<dyn AuthProvider>), &'static str> {
    let validate = |prefix: &str, name: &str| {
        if !prefix.starts_with('/') || HeaderName::try_from(name).is_err() {
            return Err("invalid path prefix or header name");
        }
        Ok(())
    };
    if let Some(v) = &profile.version {
        validate(&v.prefix, &v.header)?;
        if !(400..600).contains(&v.mismatch_status) {
            return Err("invalid mismatch status");
        }
    }
    if let Some(g) = &profile.security {
        validate(&g.prefix, &g.unsafe_header)?;
        if g.unsafe_value.is_empty() {
            return Err("missing unsafe request marker");
        }
        if let Some(p) = &g.principal {
            validate(&g.prefix, &p.header)?;
        }
    }
    let provider: Arc<dyn AuthProvider> = match profile.cookie.take() {
        Some(opts) => Arc::new(SignedCookieAuth {
            signer: CookieSigner::new(opts, key)?,
            db: db.clone(),
            lookup: reader.ok_or("missing session query")?,
        }),
        None => Arc::new(crate::auth::DenyAllAuth),
    };
    let passwords = profile
        .password_iterations
        .map(PasswordPolicy::new)
        .transpose()?;
    let limiter = profile.limits.take().map(Limiter::new);
    let bearer = profile
        .bearer_token
        .as_ref()
        .map(|options| Bearer::new(options, db.clone(), reader))
        .transpose()?
        .flatten();
    let clients = std::mem::take(&mut profile.upstreams)
        .into_iter()
        .filter_map(|(name, cfg)| Client::new(cfg).map(|c| (name, c)))
        .collect();
    let max_body_bytes = profile
        .max_body_bytes
        .unwrap_or_else(|| ServiceConfig::default().max_body_bytes);
    if let Some(log_cfg) = profile.logging.take() {
        crate::logging::configure(log_cfg)?;
    }
    if let Some(backup) = profile.backup.take() {
        backup.start(db.db_path().to_path_buf())?;
    }
    let host = Host {
        profile,
        clients,
        bearer,
        passwords,
        limiter,
    };
    Ok((
        ServiceConfig {
            max_body_bytes,
            host: Some(Arc::new(host)),
            ..Default::default()
        },
        provider,
    ))
}

fn segment(path: &str, prefix: &str) -> bool {
    prefix == "/"
        || (path
            .get(..prefix.len())
            .is_some_and(|s| s.eq_ignore_ascii_case(prefix))
            && (path.len() == prefix.len() || path.as_bytes()[prefix.len()] == b'/'))
}

fn excluded(path: &str, prefixes: &[String]) -> bool {
    prefixes.iter().any(|prefix| segment(path, prefix))
}

fn single<'a>(headers: &'a HeaderMap, key: &str) -> Option<&'a str> {
    let mut values = headers.get_all(key).iter();
    let first = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(first)
}

fn peer(req: &Request) -> Option<SocketAddr> {
    req.extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0)
}

fn forwarded_https(req: &Request, trust: bool) -> bool {
    trust
        && peer(req).is_some_and(|p| p.ip().is_loopback())
        && req
            .headers()
            .get_all("x-forwarded-proto")
            .iter()
            .next_back()
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.rsplit(',').next())
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("https"))
}

#[derive(Clone, Copy)]
struct Identity(Option<AuthenticatedUser>, bool);

#[derive(Clone, Copy)]
struct TokenIdentity(AuthenticatedUser);

pub fn bearer_principal(req: &Request) -> Option<AuthenticatedUser> {
    req.extensions().get::<TokenIdentity>().map(|t| t.0)
}

pub fn principal(req: &Request, auth: &dyn AuthProvider) -> Option<AuthenticatedUser> {
    match req.extensions().get::<Identity>() {
        Some(identity) => identity.0,
        None => auth.authenticate(req.headers()),
    }
}

pub struct RequestMeta {
    headers: HeaderMap,
    body: Mutex<Option<axum::body::Body>>,
    pub secure: bool,
    pub client_ip: String,
    reservation: Mutex<Option<Reservation>>,
}

impl RequestMeta {
    pub fn new(req: &Request) -> Self {
        Self {
            secure: req.extensions().get::<Identity>().is_some_and(|i| i.1),
            headers: req.headers().clone(),
            body: Mutex::default(),
            client_ip: peer(req).map_or_else(|| "unknown".into(), |p| p.ip().to_string()),
            reservation: Mutex::default(),
        }
    }

    pub fn capture(&self, req: Request) {
        *self.body.lock().unwrap() = Some(req.into_body());
    }

    pub fn header(&self, key: &str) -> Option<String> {
        let name = HeaderName::try_from(key).ok()?;
        if matches!(
            name,
            header::AUTHORIZATION | header::COOKIE | header::PROXY_AUTHORIZATION
        ) {
            return None;
        }
        let fields = self
            .headers
            .get_all(name)
            .iter()
            .map(|v| v.to_str().ok())
            .collect::<Option<Vec<_>>>()?;
        (!fields.is_empty()).then(|| fields.join(", "))
    }

    pub fn accepts(&self, mime: &str) -> bool {
        let Some(value) = self.header("accept") else {
            return false;
        };
        value.split(',').any(|entry| {
            let media = entry.split(';').next().unwrap_or_default().trim();
            media == "*/*"
                || media.eq_ignore_ascii_case(mime)
                || media.strip_suffix("/*").is_some_and(|group| {
                    mime.split_once('/')
                        .is_some_and(|(m, _)| group.eq_ignore_ascii_case(m))
                })
        })
    }

    pub async fn read_body(&self, config: &ServiceConfig) -> Result<Vec<u8>, String> {
        let body = self.body.lock().unwrap().take().ok_or("consumed")?;
        axum::body::to_bytes(body, config.max_body_bytes)
            .await
            .map(|b| b.to_vec())
            .map_err(|_| "too_large".to_owned())
    }

    pub async fn file(
        &self,
        config: &ServiceConfig,
        name: &str,
        max: i64,
    ) -> Result<crate::multipart::Upload, String> {
        let boundary = crate::multipart::boundary(&self.headers).ok_or("media_type")?;
        let body = self.read_body(config).await?;
        crate::multipart::read(
            &body,
            &boundary,
            name,
            usize::try_from(max).map_err(|_| "too_large")?,
        )
        .map_err(str::to_owned)
    }

    pub fn reserve(&self, config: &ServiceConfig, key: &str, ip: &str) -> bool {
        let mut slot = self.reservation.lock().unwrap();
        if slot.is_some() {
            return false;
        }
        *slot = config
            .host
            .as_ref()
            .and_then(|h| h.limiter.as_ref())
            .and_then(|l| l.reserve(key, ip));
        slot.is_some()
    }

    pub fn finish(&self, success: bool) {
        let slot = self.reservation.lock().unwrap().take();
        if let Some(r) = slot.filter(|_| success) {
            r.refund();
        }
    }
}

impl OriginCsrfGuard {
    fn allowed(&self, req: &Request, secure: bool) -> bool {
        let headers = req.headers();
        let scheme = if secure { "https" } else { "http" };
        if headers.contains_key(header::ORIGIN)
            || (self.check_referer && headers.contains_key(header::REFERER))
        {
            let Some(host) = single(headers, "host") else {
                return false;
            };
            let expected = format!("{scheme}://{host}");
            if headers.contains_key(header::ORIGIN)
                && !single(headers, "origin").is_some_and(|v| v.eq_ignore_ascii_case(&expected))
            {
                return false;
            }
            if self.check_referer && headers.contains_key(header::REFERER) {
                let Some(uri) =
                    single(headers, "referer").and_then(|s| s.parse::<axum::http::Uri>().ok())
                else {
                    return false;
                };
                if uri.scheme_str() != Some(scheme)
                    || !uri
                        .authority()
                        .is_some_and(|a| a.as_str().eq_ignore_ascii_case(host))
                {
                    return false;
                }
            }
        }
        if headers
            .get_all("sec-fetch-site")
            .iter()
            .any(|v| v == "cross-site")
        {
            return false;
        }
        matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS)
            || single(headers, &self.unsafe_header) == Some(self.unsafe_value.as_str())
    }

    fn reject(
        &self,
        req: &Request,
        user: Option<AuthenticatedUser>,
        secure: bool,
        trace: &str,
    ) -> Option<Response> {
        if !self.allowed(req, secure) {
            return Some(StatusCode::FORBIDDEN.into_response());
        }
        let guard = self.principal.as_ref()?;
        let path = req.uri().path();
        if excluded(path, &guard.except_prefix)
            || guard
                .except_exact
                .iter()
                .any(|s| s.eq_ignore_ascii_case(path))
        {
            return None;
        }
        let Some(p) = user else {
            return Some(StatusCode::UNAUTHORIZED.into_response());
        };
        (single(req.headers(), &guard.header) != Some(p.user_id().format_lower_d().as_str()))
            .then(|| problem(409, &guard.mismatch, trace).into_response())
    }
}

fn problem(code: u16, template: &Value, trace: &str) -> HttpResponse {
    let mut object = template.as_object().cloned().unwrap_or_default();
    object.insert("traceId".into(), json!(trace));
    object.insert("status".into(), json!(code));
    HttpResponse::Json(
        code.into(),
        "application/problem+json".into(),
        Value::Object(object).to_string(),
    )
}

impl Host {
    async fn dispatch(
        &self,
        auth: Arc<dyn AuthProvider>,
        mut req: Request,
        next: Next,
    ) -> Response {
        let path = req.uri().path();
        let profile = &self.profile;
        let version = profile
            .version
            .as_ref()
            .filter(|v| segment(path, &v.prefix) && !excluded(path, &v.except));
        let version_header = version.map(|v| {
            (
                HeaderName::try_from(v.header.as_str()).unwrap(),
                HeaderValue::from(v.current),
            )
        });
        if let (Some(v), Some((name, current))) = (version, &version_header) {
            if req.headers().contains_key(name)
                && !single(req.headers(), &v.header).is_some_and(|s| s.trim() == current)
            {
                let mut response = HttpResponse::Json(
                    v.mismatch_status.into(),
                    "application/json; charset=utf-8".into(),
                    v.mismatch_body.to_string(),
                )
                .into_response();
                response.headers_mut().insert(name.clone(), current.clone());
                return response;
            }
        }
        let trace = request_trace(req.headers());
        let secure = forwarded_https(&req, profile.trust_loopback_proto);
        let token_path = profile
            .bearer_token
            .as_ref()
            .is_some_and(|opts| segment(path, &opts.prefix));
        let result = if token_path {
            match &self.bearer {
                Some(b) => b.authenticate(req.headers()).await.map(|u| (u, None)),
                None => None,
            }
        } else {
            auth.authenticate_request(req.headers(), secure).await
        };
        let user = result.as_ref().map(|x| x.0);
        let guard = profile
            .security
            .as_ref()
            .filter(|g| segment(path, &g.prefix));
        let reserved_get = matches!(*req.method(), Method::GET | Method::HEAD)
            && profile
                .static_spa
                .as_ref()
                .is_some_and(|s| excluded(path, &s.exclude));
        let mut res = if token_path && self.bearer.is_none() {
            StatusCode::NOT_FOUND.into_response()
        } else if token_path && user.is_none() {
            (
                StatusCode::UNAUTHORIZED,
                [(header::WWW_AUTHENTICATE, "Bearer")],
            )
                .into_response()
        } else if let Some(rejection) = guard.and_then(|g| g.reject(&req, user, secure, &trace)) {
            rejection
        } else {
            if let Some(token) = user.filter(|_| token_path) {
                req.extensions_mut().insert(TokenIdentity(token));
            }
            req.extensions_mut().insert(Identity(user, secure));
            next.run(req).await
        };
        // A non-file GET may match the SPA fallback even when only a POST
        // endpoint exists. Reserved namespaces still resolve to Not Found.
        if reserved_get
            && res.status() == StatusCode::METHOD_NOT_ALLOWED
            && !res.headers().contains_key(header::CONTENT_TYPE)
        {
            res = StatusCode::NOT_FOUND.into_response();
        }
        let code = res.status().as_u16();
        if !res.headers().contains_key(header::CONTENT_TYPE) {
            if let Some(template) = profile.problems.get(&code) {
                let mut page = problem(code, template, &trace).into_response();
                res.headers_mut().remove(header::CONTENT_LENGTH);
                page.headers_mut().extend(std::mem::take(res.headers_mut()));
                res = page;
            }
        }
        let headers = res.headers_mut();
        if let Some((name, value)) = version_header {
            headers.insert(name, value);
        }
        if !headers.contains_key(header::SET_COOKIE) {
            if let Some((_, Some(cookie))) = result {
                if let Ok(value) = HeaderValue::from_str(&cookie) {
                    headers.append(header::SET_COOKIE, value);
                }
            }
        }
        if headers.contains_key(header::SET_COOKIE) {
            headers.insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-cache,no-store"),
            );
            headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
            headers.insert(
                header::EXPIRES,
                HeaderValue::from_static("Thu, 01 Jan 1970 00:00:00 GMT"),
            );
        } else if guard.is_some() || (token_path && user.is_some()) {
            headers
                .entry(header::CACHE_CONTROL)
                .or_insert(HeaderValue::from_static("no-store"));
        }
        res
    }
}

pub fn install(app: Router, config: &ServiceConfig, auth: Arc<dyn AuthProvider>) -> Router {
    let Some(host) = config.host.clone() else {
        return app;
    };
    app.layer(from_fn(move |req: Request, next: Next| {
        let (host, auth) = (host.clone(), auth.clone());
        async move { host.dispatch(auth, req, next).await }
    }))
}

pub async fn fallback(config: ServiceConfig, req: Request) -> Response {
    if let Some(host) = &config.host {
        if matches!(*req.method(), Method::GET | Method::HEAD) {
            if let Some(spa) = &host.profile.static_spa {
                let path = req.uri().path().to_owned();
                let spa = spa.clone();
                if let Ok(Some(res)) = tokio::task::spawn_blocking(move || spa.read(&path)).await {
                    return res;
                }
            }
        }
        if host.profile.problems.contains_key(&404) {
            return StatusCode::NOT_FOUND.into_response();
        }
    }
    route_not_found_with_policy(&config.error_policy)
}

impl StaticSpaFallback {
    fn read(&self, path: &str) -> Option<Response> {
        let decoded = percent_encoding::percent_decode_str(path)
            .decode_utf8()
            .ok()?;
        let path = decoded.strip_prefix('/')?;
        if excluded(&decoded, &self.exclude)
            || path.contains(['\\', ':', '\0'])
            || path.starts_with('/')
            || path
                .split('/')
                .any(|s| s.starts_with('.') || s.ends_with(['.', ' ']))
        {
            return None;
        }
        let root = self.root.canonicalize().ok()?;
        let mut candidate = root.join(path);
        if !candidate.is_file() && !path.rsplit('/').next()?.contains('.') {
            candidate = root.join("index.html");
        }
        let file = candidate.canonicalize().ok()?;
        if !file.starts_with(&root) || !file.is_file() {
            return None;
        }
        let mime = match file.extension()?.to_str()?.to_ascii_lowercase().as_str() {
            "html" => "text/html",
            "css" => "text/css",
            "js" | "mjs" => "text/javascript",
            "json" => "application/json",
            "webmanifest" => "application/manifest+json",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "svg" => "image/svg+xml",
            "ico" => "image/x-icon",
            "woff2" => "font/woff2",
            "wasm" => "application/wasm",
            "txt" => "text/plain",
            _ => return None,
        };
        let limit = self.max_file_bytes.unwrap_or(16 * 1024 * 1024);
        let file = std::fs::File::open(file).ok()?;
        if file.metadata().ok()?.len() > limit {
            return None;
        }
        // A file can grow after stat. Reject, rather than serve a truncated asset.
        let mut bytes = Vec::new();
        file.take(limit.saturating_add(1))
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() as u64 > limit {
            return None;
        }
        Some(([(header::CONTENT_TYPE, mime)], bytes).into_response())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn boundaries_and_proxy() {
        assert!(segment("/V1/p", "/v1"));
        assert!(!segment("/v10", "/v1"));
        let mut r = Request::builder()
            .method("POST")
            .header("host", "example.net")
            .header("x-forwarded-host", "elsewhere.net")
            .header("x-forwarded-proto", "http, https")
            .header("x-forwarded-for", "10.0.0.2")
            .header("origin", "https://example.net")
            .header("x-marker", "yes")
            .body(axum::body::Body::empty())
            .unwrap();
        let g = OriginCsrfGuard {
            prefix: "/v1".into(),
            unsafe_header: "x-marker".into(),
            unsafe_value: "yes".into(),
            check_referer: true,
            principal: None,
        };
        r.extensions_mut()
            .insert(ConnectInfo("192.0.2.1:12".parse::<SocketAddr>().unwrap()));
        assert!(!forwarded_https(&r, true));
        assert_eq!(RequestMeta::new(&r).client_ip, "192.0.2.1");
        assert!(!g.allowed(&r, false));
        r.extensions_mut()
            .insert(ConnectInfo("127.0.0.1:12".parse::<SocketAddr>().unwrap()));
        assert!(forwarded_https(&r, true));
        assert!(!forwarded_https(&r, false));
        assert!(g.allowed(&r, true));
        r.headers_mut()
            .insert("referer", "https://elsewhere.net/".parse().unwrap());
        assert!(!g.allowed(&r, true));
        r.headers_mut().remove("referer");
        r.headers_mut()
            .append("origin", "https://example.net".parse().unwrap());
        assert!(!g.allowed(&r, true));
    }

    #[test]
    fn spa_is_confined() {
        let root = std::env::temp_dir().join(format!("spa-{}", crate::builtins::uuid_new_v4()));
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("index.html"), b"ok").unwrap();
        let spa = StaticSpaFallback {
            root,
            exclude: vec!["/reserved".into()],
            max_file_bytes: None,
        };
        assert!(spa.read("/").is_some() && spa.read("/a/b").is_some());
        for path in [
            "/reserved/path",
            "/%72eserved",
            "/missing.js",
            "/../index.html",
            "/%2e%2e",
            "//host",
            "/x%5cy",
            "/C:/path",
        ] {
            assert!(spa.read(path).is_none());
        }
        std::fs::remove_dir_all(&spa.root).unwrap();
    }

    #[test]
    fn spa_limits_direct_files_and_index_fallback() {
        let root = std::env::temp_dir().join(format!("spa-{}", crate::builtins::uuid_new_v4()));
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("index.html"), b"abc").unwrap();
        std::fs::write(root.join("app.js"), b"abcd").unwrap();
        let mut spa: StaticSpaFallback = serde_json::from_value(json!({
            "root": root, "exclude": [], "max_file_bytes": 3
        }))
        .unwrap();
        assert!(spa.read("/route").is_some());
        assert!(spa.read("/app.js").is_none());
        spa.max_file_bytes = Some(2);
        assert!(spa.read("/route").is_none());
        spa.max_file_bytes = None;
        assert!(spa.read("/app.js").is_some());
        std::fs::File::create(root.join("app.js"))
            .unwrap()
            .set_len(16 * 1024 * 1024 + 1)
            .unwrap();
        assert!(spa.read("/app.js").is_none());
        std::fs::remove_dir_all(root).unwrap();
    }
}
