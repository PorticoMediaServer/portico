//! Portico Services from the desktop window. Services answers pages only from the addresses in its
//! own settings, which the desktop app's page is not, so the page's calls to it go through here:
//! only to Services' own address and only its `/v1/` routes. Used for signing in with a Portico
//! Account by a code approved in the browser (the TV apps' code flow).
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use std::time::Duration;

/// Portico Services, as the apps reach it (`hostedUrl` in the native apps).
pub const ORIGIN: &str = "https://web.getportico.tv";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

#[derive(Serialize)]
pub struct Answer {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

/// Shared pooled agent: reuses TLS sessions and keep-alive connections across TV-code polls,
/// enforces timeouts, and refuses all redirects so tokens never cross origins.
fn agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_connect(Some(Duration::from_secs(15)))
            .timeout_global(Some(Duration::from_secs(30)))
            .build()
            .into()
    })
}

const MAX_PATH_BYTES: usize = 4096;
const MAX_REQUEST_HEADERS: usize = 32;
const MAX_BODY_BYTES: usize = 1 << 20;

/// Rejects percent-encoded path traversal or control bytes in the path segment before `?`.
fn has_encoded_traversal(path: &str) -> bool {
    let route = path.split('?').next().unwrap_or(path);
    let lower = route.to_ascii_lowercase();
    lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") || lower.contains("%00")
}

/// A Services route this window may call: `/v1/` and nothing that could leave it.
pub fn allowed(request: &Request) -> bool {
    matches!(request.method.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE")
        && request.path.starts_with("/v1/")
        && request.path.len() <= MAX_PATH_BYTES
        && request.headers.len() <= MAX_REQUEST_HEADERS
        && request.body.as_deref().map_or(0, str::len) <= MAX_BODY_BYTES
        && !request.path.contains("..")
        && !request.path.contains("//")
        && !request.path.contains('#')
        && !has_encoded_traversal(&request.path)
        && request.path.bytes().all(|b| b > 0x20 && b < 0x7f && b != b'\\' && b != b'@')
}

/// Headers the page may set: the ones Services reads. Cookies and hop-by-hop headers never go.
fn passed(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "authorization" | "content-type" | "idempotency-key" | "accept" | "if-match" | "if-none-match"
    )
}

pub fn send(request: Request) -> Result<Answer, String> {
    send_to(ORIGIN, request)
}

fn send_to(origin: &str, request: Request) -> Result<Answer, String> {
    if !allowed(&request) {
        return Err("forbidden".into());
    }
    let expected_origin = tauri::Url::parse(origin).map_err(|_| "forbidden")?;
    let url = format!("{origin}{}", request.path);
    let parsed = tauri::Url::parse(&url).map_err(|_| "forbidden")?;
    if parsed.scheme() != expected_origin.scheme()
        || parsed.host_str() != expected_origin.host_str()
        || parsed.port_or_known_default() != expected_origin.port_or_known_default()
        || !parsed.path().starts_with("/v1/")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
    {
        return Err("forbidden".into());
    }
    let mut builder = ureq::http::Request::builder().method(request.method.as_str()).uri(parsed.as_str());
    for (name, value) in request.headers.iter().filter(|(name, _)| passed(name)) {
        builder = builder.header(name.as_str(), value.as_str());
    }
    let built = builder.body(request.body.unwrap_or_default()).map_err(|_| "forbidden")?;
    let mut response = agent().run(built).map_err(|_| "services_unreachable")?;
    let status = response.status().as_u16();
    // Never follow or expose cross-origin redirect targets as successful answers.
    if matches!(status, 301 | 302 | 303 | 307 | 308) {
        return Err("redirect_refused".into());
    }
    let headers = response
        .headers()
        .iter()
        .filter_map(|(name, value)| Some((name.to_string(), value.to_str().ok()?.to_string())))
        .collect();
    let body = response
        .body_mut()
        .with_config()
        .limit(MAX_BODY_BYTES as u64)
        .read_to_string()
        .map_err(|_| "services_unreachable")?;
    Ok(Answer { status, headers, body })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    fn request(method: &str, path: &str) -> Request {
        Request { method: method.into(), path: path.into(), headers: vec![], body: None }
    }

    #[test]
    fn only_services_own_v1_routes_are_reached() {
        assert!(allowed(&request("POST", "/v1/tv-codes")));
        assert!(allowed(&request("POST", "/v1/tv-codes/abc/redeem")));
        assert!(allowed(&request("DELETE", "/v1/sessions/current")));
        for (method, path) in [
            ("POST", "/v2/x"),
            ("POST", "//evil.example/v1/x"),
            ("GET", "/v1/../admin"),
            ("GET", "/v1/%2e%2e/admin"),
            ("GET", "/v1/tv-codes/..%2fadmin"),
            ("GET", "/v1/a%5cb"),
            ("GET", "/v1/a%00b"),
            ("GET", "/v1/has space"),
            ("GET", "/v1/x@evil.example"),
            ("TRACE", "/v1/x"),
            ("GET", "https://evil.example/v1/x"),
            ("GET", "/v1/a\\b"),
        ] {
            assert!(!allowed(&request(method, path)), "{method} {path}");
        }
        let oversized_path = format!("/v1/{}", "a".repeat(MAX_PATH_BYTES + 1));
        assert!(!allowed(&request("GET", &oversized_path)));
        let oversized_body = Request {
            method: "POST".into(),
            path: "/v1/tv-codes".into(),
            headers: vec![],
            body: Some("x".repeat(MAX_BODY_BYTES + 1)),
        };
        assert!(!allowed(&oversized_body));
        let too_many_headers = Request {
            method: "GET".into(),
            path: "/v1/account".into(),
            headers: (0..=MAX_REQUEST_HEADERS).map(|i| (format!("x-{i}"), "1".into())).collect(),
            body: None,
        };
        assert!(!allowed(&too_many_headers));
    }

    #[test]
    fn only_the_headers_services_reads_are_sent() {
        assert!(
            passed("Authorization")
                && passed("content-type")
                && passed("Idempotency-Key")
                && passed("If-Match")
                && passed("If-None-Match")
                && passed("if-none-match")
        );
        assert!(!passed("Cookie") && !passed("Host") && !passed("Origin"));
    }

    #[test]
    fn if_none_match_is_forwarded_and_gzip_responses_are_decoded() {
        // Precomputed gzip stream for `{"ok":true}` (verifies ureq's gzip feature end-to-end).
        const GZIP_OK: &[u8] = &[
            0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0xff, 0xab, 0x56, 0xca, 0xcf,
            0x56, 0xb2, 0x2a, 0x29, 0x2a, 0x4d, 0xad, 0x05, 0x00, 0x90, 0x5f, 0xd4, 0xa7, 0x0b,
            0x00, 0x00, 0x00,
        ];
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            // Request 1: conditional GET carrying If-None-Match -> 304 Not Modified.
            let (mut s1, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n1 = s1.read(&mut buf).unwrap();
            let req1 = String::from_utf8_lossy(&buf[..n1]).to_ascii_lowercase();
            assert!(req1.contains("if-none-match: \"etag-v1\""), "missing If-None-Match: {req1}");
            assert!(!req1.contains("cookie:"), "Cookie must never be forwarded: {req1}");
            let _ = s1.write_all(b"HTTP/1.1 304 Not Modified\r\nETag: \"etag-v1\"\r\nConnection: close\r\n\r\n");

            // Request 2: gzipped JSON response -> ureq advertises gzip and decodes body.
            let (mut s2, _) = listener.accept().unwrap();
            let n2 = s2.read(&mut buf).unwrap();
            let req2 = String::from_utf8_lossy(&buf[..n2]).to_ascii_lowercase();
            assert!(req2.contains("accept-encoding:") && req2.contains("gzip"), "missing gzip Accept-Encoding: {req2}");
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                GZIP_OK.len()
            );
            let _ = s2.write_all(head.as_bytes());
            let _ = s2.write_all(GZIP_OK);
        });
        let cond = Request {
            method: "GET".into(),
            path: "/v1/account".into(),
            headers: vec![
                ("If-None-Match".into(), "\"etag-v1\"".into()),
                ("Cookie".into(), "secret=1".into()),
            ],
            body: None,
        };
        let r1 = send_to(&origin, cond).unwrap();
        assert_eq!(r1.status, 304);
        assert_eq!(r1.body, "");
        let r2 = send_to(&origin, request("GET", "/v1/account")).unwrap();
        assert_eq!(r2.status, 200);
        assert_eq!(r2.body, r#"{"ok":true}"#);
        handle.join().unwrap();
    }

    #[test]
    fn redirects_are_refused_and_never_followed() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0u8; 2048]);
            let _ = stream.write_all(b"HTTP/1.1 302 Found\r\nLocation: https://evil.example/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        });
        let err = send_to(&origin, request("GET", "/v1/account")).err();
        assert_eq!(err.as_deref(), Some("redirect_refused"));
        handle.join().unwrap();
    }

    #[test]
    fn pooled_agent_is_reused_and_preserves_retry_after_header() {
        assert!(std::ptr::eq(agent(), agent()));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0u8; 2048]);
            let body = r#"{"error":{"code":"rate_limited"}}"#;
            let reply = format!(
                "HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nRetry-After: 7\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(reply.as_bytes());
        });
        let answer = send_to(&origin, request("POST", "/v1/tv-codes/tvc_1/redeem")).unwrap();
        assert_eq!(answer.status, 429);
        assert!(answer.headers.iter().any(|(k, v)| k.eq_ignore_ascii_case("retry-after") && v == "7"));
        handle.join().unwrap();
    }
}
