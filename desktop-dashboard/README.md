# 3Phase Team Dashboard (desktop app)

This is a desktop dashboard for the 3 Phase Conveyor team.

- **The desktop app** is built with **Tauri 2**. The app itself is **Rust**: sign-in, token storage, and all calls to the server. The screens are drawn by the computer's built-in web view (WebView2 on Windows, WebKit on macOS).
- **The server** is the existing **3PhaseApps** server. The dashboard's endpoints live under `/api/dashboard` in `server/src/routes.dashboard.js`. The server checks each person's Microsoft sign-in, keeps the access list in the 3PhaseApps database, and will serve the dashboard's data.
- **Sign-in** uses people's **Microsoft 365 work accounts**. Only accounts from your company's tenant are accepted.

```
desktop-dashboard/
  ui/index.html                 the dashboard screens (numbers are still sample data)
  src-tauri/src/config.rs       client ID, tenant ID and server address go here
  src-tauri/src/auth.rs         Microsoft 365 sign-in (Rust)
  src-tauri/src/server.rs       calls to the 3PhaseApps server (Rust)
  src-tauri/src/lib.rs          app start-up and the commands the screens call
  src-tauri/tauri.conf.json     window, security policy and installer settings
server/src/routes.dashboard.js  the server side (in the 3PhaseApps server)
```

## Who sees what

Access is managed inside the app. To manage it, click your name in the top right and choose **Settings**.

- **Owner**: one fixed account, set on the server with `DASHBOARD_OWNER_EMAIL`. The Owner sees everything. Only the Owner can make people Admins or remove them.
- **Admins** see everything. They can add and remove Users and choose what each one sees: which tabs, whether dollar figures show, and either all jobs or chosen jobs. The jobs to choose from are your active Expense Tracking projects.
- **Users** see only what they were given.
- **Anyone not on the list** can sign in, but they only see a message asking them to contact the Owner or an Admin.

The server checks every change. For example, an Admin can't create another Admin, and nobody can change the Owner. The desktop app can't get around these checks.

## How sign-in works

1. The person clicks **Sign in with Microsoft 365**. The app opens their normal browser on Microsoft's sign-in page, so passwords, MFA and company sign-in rules behave as usual.
2. Microsoft sends the browser back to a one-time local address (`http://localhost:<port>`). The Rust code picks up the result there and swaps it for tokens. It uses PKCE, so no secret is stored in the app.
3. A refresh token goes into the computer's secure store (Windows Credential Manager or the macOS Keychain), so people stay signed in. **Sign out** deletes it.
4. Every request to the server carries a short-lived Microsoft access token made just for the dashboard. The server checks it against Microsoft's published keys, and also checks that it came from your tenant, for this app, with the dashboard permission.

---

## Step-by-step: Microsoft app registration

This takes about 20 minutes. You need to be a Microsoft 365 admin, or someone allowed to register apps.

### Step 1: Create the app registration

1. Go to **https://entra.microsoft.com** and sign in with your work account.
2. In the left menu, open **Identity › Applications › App registrations**.
3. Click **+ New registration**.
4. Fill in the form:
   - **Name:** `3Phase Team Dashboard`
   - **Supported account types:** *Accounts in this organizational directory only (single tenant)*
   - **Redirect URI:** choose **Public client/native (mobile & desktop)** from the drop-down, then type `http://localhost`
5. Click **Register**.
6. You're now on the app's **Overview** page. Copy these two values somewhere safe:
   - **Application (client) ID**
   - **Directory (tenant) ID**

### Step 2: Give the dashboard its own permission ("Expose an API")

This is what lets the 3PhaseApps server trust tokens from the desktop app.

1. In the app's left menu, click **Expose an API**.
2. Next to **Application ID URI**, click **Add**. Keep the suggested value (`api://<your client ID>`) and click **Save**.
3. Click **+ Add a scope** and fill in:
   - **Scope name:** `access_as_user`
   - **Who can consent:** *Admins and users*
   - **Admin consent display name:** `Use the 3Phase Team Dashboard`
   - **Admin consent description:** `Lets the desktop dashboard call the 3PhaseApps server as the signed-in person.`
   - **State:** *Enabled*
4. Click **Add scope**.
5. Still on **Expose an API**, under **Authorized client applications**, click **+ Add a client application**. Paste the same **Application (client) ID**, tick the `access_as_user` box, and click **Add application**. Now people won't get an extra "allow this app?" prompt.

### Step 3: Permissions

1. In the left menu, click **API permissions**.
2. **Microsoft Graph › User.Read** is already listed. Leave it.
3. Click **+ Add a permission › APIs my organization uses**, search for `3Phase Team Dashboard`, pick **Delegated permissions**, tick `access_as_user`, and click **Add permissions**.
4. Click **Grant admin consent for 3 Phase Conveyor** and confirm. Both rows should now show a green tick.

### Step 4 (recommended): Control who can sign in at all

1. Go to **Identity › Applications › Enterprise applications** and open **3Phase Team Dashboard**.
2. Under **Properties**, set **Assignment required?** to **Yes** and click **Save**.
3. Under **Users and groups**, click **+ Add user/group** and add everyone who should be able to sign in.

Anyone not added here is stopped at the Microsoft login. Who sees *what* inside the dashboard is still set in the app's Settings.

### Step 5: Tell the 3PhaseApps server about it (Render)

1. In **Render**, open the service that runs the 3PhaseApps server.
2. Go to **Environment** and add these three variables:
   - `DASHBOARD_TENANT_ID`: the Directory (tenant) ID from step 1
   - `DASHBOARD_CLIENT_ID`: the Application (client) ID from step 1
   - `DASHBOARD_OWNER_EMAIL`: the Owner's Microsoft 365 sign-in address
3. Save. Render redeploys the service.

Until these three are set, every `/api/dashboard` endpoint answers "not set up yet". The rest of 3PhaseApps isn't affected.

### Step 6: Tell the desktop app about it

In `desktop-dashboard/src-tauri/src/config.rs`, set:

- `CLIENT_ID` and `TENANT_ID` from step 1
- `SERVER_URL` to the 3PhaseApps server's public address, for example `https://your-api.onrender.com`, with no trailing slash

You can set them as environment variables at build time instead: `THREEPHASE_CLIENT_ID`, `THREEPHASE_TENANT_ID` and `THREEPHASE_SERVER_URL`.

You don't need any client secret or certificate. Desktop apps sign in as a "public client".

---

## Build the desktop app

On a Windows or Mac computer:

1. Install Rust from https://rustup.rs.
2. Install Tauri's prerequisites by following https://v2.tauri.app/start/prerequisites/. On Windows that means "Desktop development with C++" and WebView2. WebView2 is already part of Windows 10 and 11.
3. Install the Tauri command-line tool: `cargo install tauri-cli --version "^2"`.
4. From the `desktop-dashboard` folder:
   - `cargo tauri dev` runs the app while you work on it.
   - `cargo tauri build` makes the installers. You'll find them in `src-tauri/target/release/bundle/`: an `.msi` and a setup `.exe` on Windows, and a `.dmg` on macOS.

Release builds are tuned for speed: link-time optimisation, a single codegen unit and opt-level 3.

**Before rolling it out to the team, sign the installers.** Without a code-signing certificate, Windows SmartScreen and macOS Gatekeeper will warn people when they install. Tauri's guide covers signing.

The desktop app isn't part of the Render deploy. The Dockerfile and `render.yaml` only build `client/` and `server/`.

## Preview without the app

Open `ui/index.html` in a browser. The sign-in screen offers a **preview mode** where you can act as the Owner, an Admin, a User or someone not on the list, and try Settings. No server is needed for this.

## Next steps

- Serve the dashboard's numbers from the server, filtered by each person's access: budgets, spend, weekly hours, change orders, POs and rentals from Expense Tracking, and progress from Project Tracking. After that, QuickBooks and SharePoint.
- Bundle the fonts in the app so it works fully offline.
- Swap in a high-resolution logo.
