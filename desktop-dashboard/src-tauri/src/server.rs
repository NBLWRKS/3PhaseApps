//! Talks to the dashboard API on the 3PhaseApps server.
//!
//! The server checks the Microsoft access token and decides what each person
//! may see and change; this side just passes requests and answers through.

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;

use crate::config;

#[derive(Debug, thiserror::Error)]
pub enum ServerError {
    #[error("Couldn't reach the 3PhaseApps server: {0}")]
    Network(#[from] reqwest::Error),
    #[error("{0}")]
    Refused(String),
}

impl Serialize for ServerError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

#[derive(Deserialize)]
struct ErrBody {
    error: Option<String>,
}

pub struct Api {
    http: reqwest::Client,
    base: String,
}

impl Api {
    pub fn new(http: reqwest::Client) -> Self {
        Api { http, base: format!("{}/api/dashboard", config::SERVER_URL.trim_end_matches('/')) }
    }

    async fn send<T: DeserializeOwned>(&self, req: reqwest::RequestBuilder, token: &str) -> Result<T, ServerError> {
        let r = req.bearer_auth(token).send().await?;
        if !r.status().is_success() {
            let status = r.status();
            let msg = r.json::<ErrBody>().await.ok().and_then(|b| b.error).unwrap_or_else(|| format!("Server answered {status}"));
            return Err(ServerError::Refused(msg));
        }
        Ok(r.json().await?)
    }

    pub async fn get(&self, path: &str, token: &str) -> Result<Value, ServerError> {
        self.send(self.http.get(format!("{}{path}", self.base)), token).await
    }

    pub async fn put(&self, path: &str, token: &str, body: &Value) -> Result<Value, ServerError> {
        self.send(self.http.put(format!("{}{path}", self.base)).json(body), token).await
    }

    pub async fn delete(&self, path: &str, token: &str) -> Result<Value, ServerError> {
        self.send(self.http.delete(format!("{}{path}", self.base)), token).await
    }
}

/// Encodes an email address for use as one part of a URL path.
pub fn path_part(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.trim().to_lowercase().as_bytes()).collect::<String>().replace('+', "%20")
}

#[cfg(test)]
mod tests {
    #[test]
    fn encodes_emails_safely() {
        assert_eq!(super::path_part(" Bob+x@Ex.com "), "bob%2Bx%40ex.com");
        assert_eq!(super::path_part("a/../b@x.com"), "a%2F..%2Fb%40x.com");
    }
}
