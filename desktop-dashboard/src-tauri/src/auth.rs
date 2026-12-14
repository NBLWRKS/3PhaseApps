//! Office 365 (Microsoft Entra ID) sign-in for a desktop app.
//!
//! Flow: OAuth 2.0 authorization code with PKCE, using the system browser
//! and a one-time loopback listener on 127.0.0.1 (Microsoft's recommended
//! pattern for desktop apps). No client secret is involved.
//!
//! The refresh token is kept in the OS credential store so people stay
//! signed in between launches. Access tokens live only in memory.

use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;

use crate::config;

/// How long to wait for the person to finish signing in in the browser.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Debug, thiserror::Error)]
pub enum AuthError {
    #[error("Sign-in isn't set up yet: add the client and tenant IDs in src-tauri/src/config.rs")]
    NotConfigured,
    #[error("Sign-in timed out. Please try again.")]
    TimedOut,
    #[error("Microsoft returned an error: {0}")]
    Microsoft(String),
    #[error("Network error: {0}")]
    Network(#[from] reqwest::Error),
    #[error("{0}")]
    Other(String),
}

impl Serialize for AuthError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

/// What the dashboard needs to know about the signed-in person.
#[derive(Debug, Clone, Serialize)]
pub struct User {
    pub name: String,
    pub username: String,
    pub oid: String,
}

struct Session {
    user: User,
    access_token: String,
    expires_at: Instant,
}

#[derive(Default)]
pub struct AuthState {
    session: Mutex<Option<Session>>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    id_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: u64,
}

#[derive(Deserialize)]
struct TokenError {
    error: String,
    error_description: Option<String>,
}

#[derive(Deserialize, Default)]
struct IdClaims {
    name: Option<String>,
    preferred_username: Option<String>,
    email: Option<String>,
    oid: Option<String>,
    tid: Option<String>,
    aud: Option<String>,
}

impl AuthState {
    /// The signed-in user, restoring a saved session if there is one.
    pub async fn current_user(&self, http: &reqwest::Client) -> Option<User> {
        let mut guard = self.session.lock().await;
        if let Some(s) = guard.as_ref() {
            if s.expires_at > Instant::now() {
                return Some(s.user.clone());
            }
        }
        // Expired or not loaded yet: try the saved refresh token.
        let rt = load_refresh_token()?;
        match refresh(http, &rt).await {
            Ok(s) => {
                let u = s.user.clone();
                *guard = Some(s);
                Some(u)
            }
            Err(_) => {
                delete_refresh_token();
                *guard = None;
                None
            }
        }
    }

    /// A valid access token for the 3PhaseApps dashboard API.
    pub async fn access_token(&self, http: &reqwest::Client) -> Option<String> {
        self.current_user(http).await?;
        let guard = self.session.lock().await;
        guard.as_ref().map(|s| s.access_token.clone())
    }

    pub async fn sign_in(
        &self,
        http: &reqwest::Client,
        open_browser: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<User, AuthError> {
        if !config::is_configured() {
            return Err(AuthError::NotConfigured);
        }
        let s = interactive_sign_in(http, open_browser).await?;
        let u = s.user.clone();
        *self.session.lock().await = Some(s);
        Ok(u)
    }

    pub async fn sign_out(&self) {
        *self.session.lock().await = None;
        delete_refresh_token();
    }
}

fn random_b64(n: usize) -> String {
    let bytes: Vec<u8> = (0..n).map(|_| rand::random::<u8>()).collect();
    URL_SAFE_NO_PAD.encode(bytes)
}

async fn interactive_sign_in(
    http: &reqwest::Client,
    open_browser: impl FnOnce(&str) -> Result<(), String>,
) -> Result<Session, AuthError> {
    // PKCE and state.
    let verifier = random_b64(48);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let state = random_b64(24);

    // One-time loopback listener. Entra accepts any port for
    // http://localhost on a "Mobile and desktop applications" redirect.
    let v4 = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| AuthError::Other(format!("Couldn't open a local port: {e}")))?;
    let port = v4.local_addr().map_err(|e| AuthError::Other(e.to_string()))?.port();
    // Some systems resolve "localhost" to IPv6 first; listen there too if we can.
    let v6 = TcpListener::bind(("::1", port)).await.ok();
    let redirect_uri = format!("http://localhost:{port}");

    let mut url = url::Url::parse(&format!("{}/authorize", config::authority()))
        .map_err(|e| AuthError::Other(e.to_string()))?;
    url.query_pairs_mut()
        .append_pair("client_id", config::CLIENT_ID)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("response_mode", "query")
        .append_pair("scope", &config::scopes())
        .append_pair("state", &state)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("prompt", "select_account");

    open_browser(url.as_str()).map_err(AuthError::Other)?;

    let accept = async {
        loop {
            let res = match &v6 {
                Some(v6) => tokio::select! { r = v4.accept() => r, r = v6.accept() => r },
                None => v4.accept().await,
            };
            let (mut stream, _) = res.map_err(|e| AuthError::Other(e.to_string()))?;
            // Browsers sometimes open extra connections (favicon etc.); only
            // a request carrying our state or an error ends the wait.
            if let Some(result) = handle_redirect(&mut stream, &state).await {
                return result;
            }
        }
    };
    let code = tokio::time::timeout(SIGN_IN_TIMEOUT, accept)
        .await
        .map_err(|_| AuthError::TimedOut)??;

    let scopes = config::scopes();
    let resp = http
        .post(format!("{}/token", config::authority()))
        .form(&[
            ("client_id", config::CLIENT_ID),
            ("grant_type", "authorization_code"),
            ("code", code.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("code_verifier", verifier.as_str()),
            ("scope", scopes.as_str()),
        ])
        .send()
        .await?;
    session_from_response(resp, None).await
}

/// Reads one HTTP request from the browser. Returns None if it isn't the
/// sign-in redirect, otherwise the code or the error Microsoft sent.
async fn handle_redirect(stream: &mut TcpStream, state: &str) -> Option<Result<String, AuthError>> {
    let mut buf = vec![0u8; 8192];
    let n = stream.read(&mut buf).await.ok()?;
    let req = String::from_utf8_lossy(&buf[..n]);
    let path = req.lines().next()?.split_whitespace().nth(1)?.to_string();
    let url = url::Url::parse(&format!("http://localhost{path}")).ok()?;
    let q: std::collections::HashMap<String, String> = url.query_pairs().into_owned().collect();

    let result = if let Some(err) = q.get("error") {
        let desc = q.get("error_description").cloned().unwrap_or_default();
        Some(Err(AuthError::Microsoft(format!("{err}: {desc}"))))
    } else if q.get("state").map(String::as_str) == Some(state) {
        q.get("code").cloned().map(Ok)
    } else {
        None
    };

    let (title, body) = match &result {
        Some(Ok(_)) => ("Signed in", "You're signed in. You can close this tab and go back to the dashboard."),
        Some(Err(_)) => ("Sign-in failed", "Sign-in didn't complete. Go back to the dashboard to see why and try again."),
        None => ("", ""),
    };
    let page = if result.is_some() {
        format!(
            "<!doctype html><meta charset=utf-8><title>{title}</title>\
             <body style=\"margin:0;min-height:100vh;display:grid;place-items:center;background:#0a0a0b;color:#fff;font:18px system-ui\">\
             <div style=\"border:1px solid #3a3a40;border-top:6px solid #d4a62a;padding:32px 40px;max-width:460px\">\
             <h1 style=\"margin:0 0 8px;color:#f2c85b;font-size:26px\">{title}</h1><p style=\"margin:0\">{body}</p></div></body>"
        )
    } else {
        String::new()
    };
    let status = if result.is_some() { "200 OK" } else { "404 Not Found" };
    let reply = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}",
        page.len()
    );
    let _ = stream.write_all(reply.as_bytes()).await;
    let _ = stream.shutdown().await;
    result
}

async fn refresh(http: &reqwest::Client, refresh_token: &str) -> Result<Session, AuthError> {
    let scopes = config::scopes();
    let resp = http
        .post(format!("{}/token", config::authority()))
        .form(&[
            ("client_id", config::CLIENT_ID),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
            ("scope", scopes.as_str()),
        ])
        .send()
        .await?;
    session_from_response(resp, Some(refresh_token)).await
}

async fn session_from_response(resp: reqwest::Response, old_rt: Option<&str>) -> Result<Session, AuthError> {
    if !resp.status().is_success() {
        let e: TokenError = resp
            .json()
            .await
            .unwrap_or(TokenError { error: "unknown_error".into(), error_description: None });
        return Err(AuthError::Microsoft(format!(
            "{}: {}",
            e.error,
            e.error_description.unwrap_or_default()
        )));
    }
    let t: TokenResponse = resp.json().await?;
    let claims = t
        .id_token
        .as_deref()
        .and_then(decode_claims)
        .ok_or_else(|| AuthError::Other("Microsoft didn't return an ID token".into()))?;

    // The token came straight from Microsoft's token endpoint over TLS, so
    // OpenID Connect allows trusting it without a signature check. We still
    // make sure it is for this app and this company.
    if claims.aud.as_deref() != Some(config::CLIENT_ID) || claims.tid.as_deref() != Some(config::TENANT_ID) {
        return Err(AuthError::Other("This account isn't from the 3 Phase Conveyor organization.".into()));
    }

    if let Some(rt) = t.refresh_token.as_deref().or(old_rt) {
        save_refresh_token(rt);
    }
    let username = claims.preferred_username.or(claims.email).unwrap_or_default();
    Ok(Session {
        user: User {
            name: claims.name.unwrap_or_else(|| username.clone()),
            username,
            oid: claims.oid.unwrap_or_default(),
        },
        access_token: t.access_token,
        // Renew a minute early.
        expires_at: Instant::now() + Duration::from_secs(t.expires_in.saturating_sub(60)),
    })
}

fn decode_claims(jwt: &str) -> Option<IdClaims> {
    let payload = jwt.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn entry() -> Option<keyring::Entry> {
    keyring::Entry::new(config::KEYRING_SERVICE, config::KEYRING_USER).ok()
}

fn save_refresh_token(rt: &str) {
    if let Some(e) = entry() {
        let _ = e.set_password(rt);
    }
}

fn load_refresh_token() -> Option<String> {
    entry()?.get_password().ok()
}

fn delete_refresh_token() {
    if let Some(e) = entry() {
        let _ = e.delete_credential();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_id_token_claims() {
        let payload = URL_SAFE_NO_PAD.encode(
            br#"{"name":"Pat Lee","preferred_username":"pat@example.com","oid":"1","tid":"t","aud":"a"}"#,
        );
        let c = decode_claims(&format!("x.{payload}.y")).unwrap();
        assert_eq!(c.name.as_deref(), Some("Pat Lee"));
    }

    #[tokio::test]
    async fn loopback_returns_code_only_with_matching_state() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let send = |path: &'static str| async move {
            let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            s.write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes()).await.unwrap();
            let mut out = String::new();
            let _ = s.read_to_string(&mut out).await;
            out
        };
        let c1 = tokio::spawn(send("/favicon.ico"));
        let (mut s1, _) = l.accept().await.unwrap();
        assert!(handle_redirect(&mut s1, "abc").await.is_none());
        assert!(c1.await.unwrap().starts_with("HTTP/1.1 404"));

        let c2 = tokio::spawn(send("/?code=XYZ&state=abc"));
        let (mut s2, _) = l.accept().await.unwrap();
        assert_eq!(handle_redirect(&mut s2, "abc").await.unwrap().unwrap(), "XYZ");
        assert!(c2.await.unwrap().contains("signed in"));
    }
}
