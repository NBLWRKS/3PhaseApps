//! Microsoft Entra ID (Office 365) settings.
//!
//! Fill these in from the app registration's Overview page in the
//! Microsoft Entra admin center (see README.md, "Microsoft setup").
//! They are not secrets: a desktop app is a "public client" and has no
//! client secret. They can also be set at build time with the
//! THREEPHASE_CLIENT_ID and THREEPHASE_TENANT_ID environment variables.

/// Application (client) ID of the "3Phase Team Dashboard" app registration.
pub const CLIENT_ID: &str = match option_env!("THREEPHASE_CLIENT_ID") {
    Some(v) => v,
    None => "00000000-0000-0000-0000-000000000000",
};

/// Directory (tenant) ID of the 3 Phase Conveyor Microsoft 365 tenant.
/// Using the tenant ID (not "common" or "organizations") means only
/// accounts from your own company can sign in.
pub const TENANT_ID: &str = match option_env!("THREEPHASE_TENANT_ID") {
    Some(v) => v,
    None => "00000000-0000-0000-0000-000000000000",
};

/// Address of the 3PhaseApps server that holds the access list and the
/// dashboard data, without a trailing slash, e.g. "https://3phaseapps.example.com".
pub const SERVER_URL: &str = match option_env!("THREEPHASE_SERVER_URL") {
    Some(v) => v,
    None => "https://your-3phaseapps-server.example.com",
};

/// Permissions asked for at sign-in. offline_access gives a refresh token
/// so people stay signed in between launches. access_as_user is the
/// dashboard's own permission ("Expose an API" in the app registration);
/// the access token it gives is what the 3PhaseApps server checks.
pub fn scopes() -> String {
    format!("openid profile email offline_access api://{CLIENT_ID}/access_as_user")
}

/// Where the refresh token is kept in the operating system's credential
/// store (Windows Credential Manager / macOS Keychain).
pub const KEYRING_SERVICE: &str = "com.3phaseconveyor.dashboard";
pub const KEYRING_USER: &str = "entra-refresh-token";

pub fn authority() -> String {
    format!("https://login.microsoftonline.com/{TENANT_ID}/oauth2/v2.0")
}

pub fn is_configured() -> bool {
    !CLIENT_ID.starts_with("00000000") && !TENANT_ID.starts_with("00000000")
}
