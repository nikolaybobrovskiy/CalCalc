//! Named transports. Only the trusted host chooses an authority and credentials.
use crate::rate::{Limiter, Limits};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, Request, Uri};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

const MAX_TIMEOUT_MS: u32 = 300_000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RateLimit {
    calls: usize,
    window_seconds: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Upstream {
    pub enabled: bool,
    pub base_url: String,
    pub timeout_ms: u32,
    pub max_timeout_ms: Option<u32>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    pub bearer_env: Option<String>,
    pub max_response_bytes: Option<u32>,
    pub rate_limit: Option<RateLimit>,
    pub concurrency_gate: Option<usize>,
    #[serde(default)]
    pub gated_methods: Vec<String>,
}

// Header values, URLs and environment variables must not enter diagnostics.
impl std::fmt::Debug for Upstream {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("Upstream(..)")
    }
}

pub(crate) struct Client {
    origin: Uri,
    headers: HeaderMap,
    timeout_ms: u32,
    max_timeout_ms: u32,
    max_bytes: u32,
    rate: Option<Arc<Limiter>>,
    gate: Option<Arc<Semaphore>>,
    methods: Vec<Method>,
}

impl std::fmt::Debug for Client {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("Client(..)")
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpReply {
    pub status: i64,
    pub body: String,
}

fn transport_error(e: ureq::Error) -> &'static str {
    match e {
        ureq::Error::Timeout(_) => "timeout",
        ureq::Error::BodyExceedsLimit(_) => "response_too_large",
        _ => "unreachable",
    }
}

fn fields(input: BTreeMap<String, String>) -> Option<HeaderMap> {
    let mut headers = HeaderMap::new();
    for (k, v) in input {
        let name = HeaderName::try_from(k).ok()?;
        if matches!(
            name,
            header::HOST
                | header::CONTENT_LENGTH
                | header::TRANSFER_ENCODING
                | header::CONNECTION
                | header::UPGRADE
                | header::PROXY_AUTHORIZATION
                | header::TE
                | header::TRAILER
                | header::EXPECT
        ) || headers.contains_key(&name)
        {
            return None;
        }
        headers
            .try_insert(name, HeaderValue::try_from(v).ok()?)
            .ok()?;
    }
    Some(headers)
}

impl Client {
    // Invalid or incomplete optional integrations are disabled, never redirected
    // to an implicit origin or retried without their configured credential.
    pub(crate) fn new(cfg: Upstream) -> Option<Self> {
        let origin = cfg.base_url.trim().parse::<Uri>().ok()?;
        let max_timeout_ms = cfg.max_timeout_ms.unwrap_or(cfg.timeout_ms);
        if !cfg.enabled
            || cfg.timeout_ms == 0
            || cfg.timeout_ms > max_timeout_ms
            || max_timeout_ms > MAX_TIMEOUT_MS
            || !matches!(origin.scheme_str(), Some("http" | "https"))
            || origin.authority()?.as_str().contains('@')
            || origin.query().is_some()
            || cfg.base_url.contains(['#', '\\'])
            || origin.host()?.is_empty()
        {
            return None;
        }
        let mut headers = fields(cfg.headers)?;
        if let Some(key) = cfg.bearer_env {
            let secret = std::env::var(key).ok()?;
            if secret.trim().is_empty() {
                return None;
            }
            let mut value = HeaderValue::from_str(&format!("Bearer {}", secret.trim())).ok()?;
            value.set_sensitive(true);
            headers.insert(header::AUTHORIZATION, value);
        }
        let rate = cfg.rate_limit.map(|r| {
            Limiter::new(Limits {
                global: r.calls,
                subject: r.calls,
                address: r.calls,
                sliding: true,
                max_buckets: 3,
                window_seconds: r.window_seconds,
            })
        });
        let gate = match cfg.concurrency_gate {
            Some(n) if n == 0 || n > Semaphore::MAX_PERMITS => return None,
            Some(n) => Some(Arc::new(Semaphore::new(n))),
            None => None,
        };
        let methods = cfg
            .gated_methods
            .iter()
            .map(|s| s.parse().ok())
            .collect::<Option<_>>()?;
        Some(Self {
            origin,
            headers,
            timeout_ms: cfg.timeout_ms,
            max_timeout_ms,
            max_bytes: cfg.max_response_bytes.unwrap_or(4_194_304),
            rate,
            gate,
            methods,
        })
    }

    fn prepare(
        &self,
        method: &str,
        path: &str,
        supplied: BTreeMap<String, String>,
        body: String,
    ) -> Option<Request<String>> {
        let method: Method = method.parse().ok()?;
        if !matches!(
            method,
            Method::GET
                | Method::POST
                | Method::PUT
                | Method::PATCH
                | Method::DELETE
                | Method::HEAD
        ) || !path.starts_with('/')
            || path.starts_with("//")
            || path.contains(['#', '\\'])
        {
            return None;
        }
        let resource = percent_encoding::percent_decode_str(path.split('?').next()?)
            .decode_utf8()
            .ok()?;
        if resource.starts_with("//")
            || resource.contains(['\\', '\0'])
            || resource.split('/').any(|p| matches!(p, "." | ".."))
        {
            return None;
        }
        // Construct by parts: path data can never be reinterpreted as a URL.
        let mut uri = self.origin.clone().into_parts();
        uri.path_and_query = Some(
            format!("{}{path}", self.origin.path().trim_end_matches('/'))
                .parse()
                .ok()?,
        );
        let mut req = Request::builder()
            .method(method)
            .uri(Uri::from_parts(uri).ok()?)
            .body(body)
            .ok()?;
        *req.headers_mut() = self.headers.clone();
        for (k, v) in &fields(supplied)? {
            if k == header::AUTHORIZATION || self.headers.contains_key(k) {
                return None;
            }
            req.headers_mut().try_insert(k, v.clone()).ok()?;
        }
        Some(req)
    }

    async fn execute(
        &self,
        req: Request<String>,
        timeout_ms: i64,
        probe: bool,
    ) -> Result<HttpReply, String> {
        let ms = match u32::try_from(timeout_ms) {
            Ok(0) => self.timeout_ms,
            Ok(ms) if ms <= self.max_timeout_ms => ms,
            _ => return Err("invalid_request".into()),
        };
        let permit = match &self.gate {
            Some(g) if self.methods.is_empty() || self.methods.contains(req.method()) => {
                Some(g.clone().try_acquire_owned().map_err(|_| "busy")?)
            }
            _ => None,
        };
        if let Some(rate) = &self.rate {
            rate.reserve("", "").ok_or("rate_limited")?;
        }
        let deadline = Duration::from_millis(ms.into());
        let limit = self.max_bytes;
        // The socket work never blocks an executor or runs on a SQLite worker.
        // Both socket and caller have a total budget, including DNS and body.
        let task = tokio::task::spawn_blocking(move || -> Result<HttpReply, &'static str> {
            // Dropping or timing out the waiter does not stop blocking socket work.
            let _permit = permit;
            let agent = ureq::Agent::config_builder()
                .proxy(None)
                .max_redirects(0)
                .http_status_as_error(false)
                .tls_config(
                    TlsConfig::builder()
                        .provider(TlsProvider::NativeTls)
                        .root_certs(RootCerts::PlatformVerifier)
                        .build(),
                )
                .timeout_global(Some(deadline))
                .build()
                .new_agent();
            let mut res = if req.body().is_empty() {
                agent.run(req.map(|_| ()))
            } else {
                agent.run(req)
            }
            .map_err(transport_error)?;
            let status = res.status();
            let body = if probe || !status.is_success() {
                String::new()
            } else {
                let bytes = res
                    .body_mut()
                    .with_config()
                    .limit(u64::from(limit))
                    .read_to_vec()
                    .map_err(transport_error)?;
                String::from_utf8(bytes).map_err(|_| "invalid_utf8")?
            };
            Ok(HttpReply {
                status: status.as_u16().into(),
                body,
            })
        });
        tokio::time::timeout(deadline, task)
            .await
            .map_err(|_| "timeout")?
            .map_err(|_| "unreachable")?
            .map_err(str::to_owned)
    }
}

impl crate::ServiceConfig {
    pub async fn http_request(
        &self,
        name: &str,
        method: &str,
        path: &str,
        headers: BTreeMap<String, String>,
        body: String,
        timeout_ms: i64,
    ) -> Result<HttpReply, String> {
        let client = self.upstream(name).ok_or("disabled")?;
        let req = client
            .prepare(method, path, headers, body)
            .ok_or("invalid_request")?;
        client.execute(req, timeout_ms, false).await
    }

    pub async fn http_probe(
        &self,
        name: &str,
        path: &str,
        timeout_ms: i64,
    ) -> Result<HttpReply, String> {
        let client = self.upstream(name).ok_or("disabled")?;
        let req = client
            .prepare("GET", path, BTreeMap::new(), String::new())
            .ok_or("invalid_request")?;
        client.execute(req, timeout_ms, true).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Router};
    use tokio::time::timeout;

    fn client() -> Client {
        Client::new(serde_json::from_str(r#"{"enabled":true,"base_url":"https://example.invalid/root/","timeout_ms":5,
            "concurrency_gate":1,"rate_limit":{"calls":1,"window_seconds":60},"headers":{"X-Default":"private"}}"#).unwrap()).unwrap()
    }
    #[test]
    fn authority_and_framing_are_host_owned() {
        let c = client();
        let make = |p, h| c.prepare("POST", p, h, String::new());
        let req = make("/ok?q=x", BTreeMap::new()).unwrap();
        assert_eq!(req.uri(), "https://example.invalid/root/ok?q=x");
        assert_eq!(req.headers()["x-default"], "private");
        assert!(!format!("{c:?}").contains("private"));
        for path in [
            "https://other",
            "//other",
            "/%2fother",
            "/%2e./",
            "/a\\b",
            "/no#part",
            "/\r\n",
        ] {
            assert!(make(path, BTreeMap::new()).is_none());
        }
        for name in [
            "Host",
            "connection",
            "X-DEFAULT",
            "authorization",
            "transfer-encoding",
            "content-length",
        ] {
            assert!(make("/", BTreeMap::from([(name.into(), "x".into())])).is_none());
        }
    }
    #[tokio::test]
    async fn busy_precedes_rolling_budget() {
        let c = client();
        let req = || {
            c.prepare("GET", "/", BTreeMap::new(), String::new())
                .unwrap()
        };
        let permit = c.gate.as_ref().unwrap().try_acquire().unwrap();
        assert_eq!(c.execute(req(), 0, false).await.unwrap_err(), "busy");
        drop(permit);
        c.rate.as_ref().unwrap().reserve("", "").unwrap();
        assert_eq!(
            c.execute(req(), 0, false).await.unwrap_err(),
            "rate_limited"
        );
        assert_eq!(c.gate.unwrap().available_permits(), 1);
    }

    async fn loopback(app: Router) -> Client {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cfg = serde_json::json!({
            "enabled": true, "base_url": format!("http://{}", listener.local_addr().unwrap()),
            "timeout_ms": 10000, "max_timeout_ms": 15000, "concurrency_gate": 1
        });
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Client::new(serde_json::from_value(cfg).unwrap()).unwrap()
    }

    fn request(c: &Client, path: &str) -> Request<String> {
        c.prepare("GET", path, BTreeMap::new(), String::new())
            .unwrap()
    }

    #[tokio::test]
    async fn caller_timeout_keeps_gate_until_blocking_exchange_finishes() {
        use tokio::sync::Barrier;
        let rendezvous = Arc::new(Barrier::new(2));
        let server = rendezvous.clone();
        let slow = get(move || async move {
            server.wait().await; // The blocking worker has sent its request.
            server.wait().await; // Withhold the response until after the busy check.
            "done"
        });
        let c = loopback(
            Router::new()
                .route("/slow", slow)
                .route("/", get(|| async { "ok" })),
        )
        .await;
        let mut first = Box::pin(c.execute(request(&c, "/slow"), 0, false));
        tokio::select! {
            _ = rendezvous.wait() => (),
            result = &mut first => panic!("premature completion: {result:?}"),
        }
        // Move (not borrow) the future so the timeout actually drops the waiter.
        assert!(timeout(Duration::from_millis(10), first).await.is_err());
        assert_eq!(
            c.execute(request(&c, "/"), 0, false).await.unwrap_err(),
            "busy"
        );
        rendezvous.wait().await;
        // Synchronize with the worker's exit rather than sleeping after the reply.
        let gate = c.gate.as_ref().unwrap();
        drop(
            timeout(Duration::from_secs(5), gate.acquire())
                .await
                .unwrap()
                .unwrap(),
        );
        assert_eq!(
            c.execute(request(&c, "/"), 0, false).await.unwrap().body,
            "ok"
        );
    }

    #[tokio::test]
    async fn timeout_bounds_are_host_owned() {
        let make = |default: u32, max: Option<u32>| {
            let cfg = serde_json::json!({"enabled": true, "base_url": "http://127.0.0.1",
                "timeout_ms": default, "max_timeout_ms": max});
            Client::new(serde_json::from_value(cfg).unwrap())
        };
        assert!(make(0, Some(1)).is_none());
        assert!(make(1, Some(0)).is_none());
        assert!(make(2, Some(1)).is_none());
        assert!(make(300_001, None).is_none());
        assert!(make(1, Some(300_001)).is_none());
        assert!(make(300_000, None).is_some());
        let defaults = client(); // No explicit maximum, so 5 ms is also the cap.
        assert_eq!(
            defaults
                .execute(request(&defaults, "/"), 6, false)
                .await
                .unwrap_err(),
            "invalid_request"
        );
        assert!(defaults.rate.unwrap().reserve("", "").is_some());

        let c = loopback(Router::new().route("/", get(|| async { "ok" }))).await;
        for ms in [-1, 15_001, i64::MAX] {
            assert_eq!(
                c.execute(request(&c, "/"), ms, true).await.unwrap_err(),
                "invalid_request"
            );
        }
        assert_eq!(
            c.execute(request(&c, "/"), 15_000, false)
                .await
                .unwrap()
                .body,
            "ok"
        );
    }

    #[tokio::test]
    async fn successful_body_requires_utf8_but_probe_ignores_body() {
        let c = loopback(Router::new().route("/", get(|| async { vec![0xff_u8] }))).await;
        assert_eq!(
            c.execute(request(&c, "/"), 0, false).await.unwrap_err(),
            "invalid_utf8"
        );
        let probe = c.execute(request(&c, "/"), 0, true).await.unwrap();
        assert_eq!(probe.status, 200);
        assert!(probe.body.is_empty());
    }
}
