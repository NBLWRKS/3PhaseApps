mod auth;
mod config;
mod server;

use auth::{AuthError, AuthState, User};
use serde::Serialize;
use serde_json::Value;
use server::{path_part, Api, ServerError};
use tauri::State;
use tauri_plugin_opener::OpenerExt;

struct Http(reqwest::Client);

#[derive(Debug, thiserror::Error)]
enum CmdError {
    #[error(transparent)]
    Auth(#[from] AuthError),
    #[error(transparent)]
    Server(#[from] ServerError),
    #[error("You're signed out. Please sign in again.")]
    SignedOut,
}

impl Serialize for CmdError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

async fn token(auth: &AuthState, http: &Http) -> Result<String, CmdError> {
    auth.access_token(&http.0).await.ok_or(CmdError::SignedOut)
}

#[tauri::command]
async fn get_user(auth: State<'_, AuthState>, http: State<'_, Http>) -> Result<Option<User>, CmdError> {
    Ok(auth.current_user(&http.0).await)
}

#[tauri::command]
async fn sign_in(app: tauri::AppHandle, auth: State<'_, AuthState>, http: State<'_, Http>) -> Result<User, CmdError> {
    Ok(auth
        .sign_in(&http.0, |url| {
            app.opener().open_url(url, None::<&str>).map_err(|e| format!("Couldn't open the browser: {e}"))
        })
        .await?)
}

#[tauri::command]
async fn sign_out(auth: State<'_, AuthState>) -> Result<(), CmdError> {
    auth.sign_out().await;
    Ok(())
}

/// What the signed-in person may see, as decided by the server.
#[tauri::command]
async fn get_access(auth: State<'_, AuthState>, http: State<'_, Http>, api: State<'_, Api>) -> Result<Value, CmdError> {
    let t = token(&auth, &http).await?;
    let me = api.get("/me", &t).await?;
    Ok(me.get("access").cloned().unwrap_or(Value::Null))
}

#[tauri::command]
async fn list_members(auth: State<'_, AuthState>, http: State<'_, Http>, api: State<'_, Api>) -> Result<Value, CmdError> {
    let t = token(&auth, &http).await?;
    Ok(api.get("/members", &t).await?)
}

#[tauri::command]
async fn list_jobs(auth: State<'_, AuthState>, http: State<'_, Http>, api: State<'_, Api>) -> Result<Value, CmdError> {
    let t = token(&auth, &http).await?;
    Ok(api.get("/jobs", &t).await?)
}

#[tauri::command]
async fn save_member(member: Value, auth: State<'_, AuthState>, http: State<'_, Http>, api: State<'_, Api>) -> Result<Value, CmdError> {
    let email = member.get("email").and_then(Value::as_str).unwrap_or_default().to_string();
    let t = token(&auth, &http).await?;
    Ok(api.put(&format!("/members/{}", path_part(&email)), &t, &member).await?)
}

#[tauri::command]
async fn remove_member(email: String, auth: State<'_, AuthState>, http: State<'_, Http>, api: State<'_, Api>) -> Result<Value, CmdError> {
    let t = token(&auth, &http).await?;
    Ok(api.delete(&format!("/members/{}", path_part(&email)), &t).await?)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let http = reqwest::Client::builder()
        .user_agent(concat!("3phase-dashboard/", env!("CARGO_PKG_VERSION")))
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .expect("HTTP client");

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(AuthState::default())
        .manage(Api::new(http.clone()))
        .manage(Http(http))
        .invoke_handler(tauri::generate_handler![
            get_user, sign_in, sign_out, get_access, list_members, list_jobs, save_member, remove_member
        ])
        .run(tauri::generate_context!())
        .expect("error while running the 3Phase dashboard");
}
