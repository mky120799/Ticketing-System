# Episode 2: The Frontend Journey, Keycloak, and The Three Tokens
*A Focused Deep Dive: How the Browser Signs In, Stores Tokens, and Survives Tab Closes*

---

## The Hook: Where Do Tokens Actually Live?
When you click "Sign in with SSO" in the Bank Case Management application, how does the browser actually talk to Keycloak? 
What tokens does Keycloak hand back? Where are they stored, and what happens when you close the tab?
This episode traces the complete browser journey in code.

---

## 1. Keycloak Setup in This Project

In this repository, Keycloak acts as the bank's central **Identity Provider (IdP)**. Rather than configuring realms by clicking buttons in a UI, it is fully automated:

* **Docker Definition (`docker-compose.yml`):**
  Uses `quay.io/keycloak/keycloak:26.0` with the command `start-dev --import-realm`.
  It mounts `./infra/keycloak` into the container so configuration is imported on boot.
* **Two Separate Cryptographic Realms:**
  1. `bank-case-dev` (Staff Realm): Dedicated exclusively to bank staff. Clients configured: `bank-case-web` (React UI) and `bank-case-api` (NestJS API).
  2. `bank-case-customers-dev` (Customer Realm): Dedicated exclusively to external retail customers in the self-service portal (`apps/portal`).
  * *Security Guarantee:* A customer token will instantly fail the staff guard, and a staff token will instantly fail the customer portal guard.

---

## 2. The Frontend Auth Engine (`apps/web/src/auth.ts`)

In `apps/web/src/auth.ts`, the frontend creates a `UserManager` instance from `oidc-client-ts`:

```typescript
export const userManager = new UserManager({
  authority: config.oidcAuthority, // http://localhost:8080/realms/bank-case-dev
  client_id: config.oidcClientId,   // bank-case-web
  redirect_uri: `${window.location.origin}/`,
  response_type: "code",           // Triggers Authorization Code + PKCE
  scope: "openid profile",
  userStore: new WebStorageStateStore({ store: window.sessionStorage }),
  automaticSilentRenew: true,       // Auto-renews tokens in the background
  monitorSession: true
});
```

### The 4 Key Functions in `auth.ts`:

1. **`signIn(returnTo)`**:
   * Saves the page you were trying to see (e.g. `/tickets/42`) in `state.returnTo`.
   * Generates the PKCE secret verifier and hash challenge.
   * Redirects your browser to Keycloak.

2. **`completeSignIn()`**:
   * Catches Keycloak's redirect back to `http://localhost:5173/?code=XYZ`.
   * Swaps the one-time code for tokens.
   * **The StrictMode Fix:** React 18 mounts components twice in development. Because an authorization code can only be used once, running redemption twice would crash. `completeSignIn()` caches its promise (`pendingSignIn ??= ...`) so that the redemption runs strictly once!

3. **`safeReturnPath(user)` (Open-Redirect Defense)**:
   * Prevents hackers from sending phishing links like `?returnTo=//fake-bank.com`.
   * Verifies the target starts with a single `/` and not `//`. If invalid, falls back to the homepage `/`.

4. **`signOut()`**:
   * Clears the tab's `sessionStorage` and redirects to Keycloak's logout endpoint to destroy the master session.

---

## 3. The Three Tokens Returned at Login

When Keycloak exchanges the authorization code, it returns a JSON response containing **exactly three tokens**:

```json
{
  "access_token": "eyJhbGciOiJSUzI1NiIs...",
  "id_token": "eyJhbGciOiJSUzI1NiIs...",
  "refresh_token": "eyJhbGciOiJIUzI1NiIs...",
  "token_type": "Bearer",
  "expires_in": 300
}
```

### 1. The ID Token (`id_token`)
* **Who it is for:** The React Frontend.
* **What it contains:** The user's name badge (`name`, `preferred_username`, `email`, `sub`).
* **What the app does with it:** React unpacks it to show the user's name and avatar initials (`LO` for `local-case-agent`) in the top navigation bar. It is **never sent to the API**.

### 2. The Access Token (`access_token`)
* **Who it is for:** The Backend API.
* **What it contains:** Bank claims (`roles: ["case-agent"]`, `branch: "BLR-01"`, `queues: ["payments"]`, `legal_entity: "BANK-IN"`, `country: "IN"`).
* **What the app does with it:** Attached as an HTTP header on every single API request:
  `Authorization: Bearer <access_token>`

### 3. The Refresh Token (`refresh_token`)
* **Who it is for:** The frontend background timer (`automaticSilentRenew`).
* **What it does:** Quietly asks Keycloak for a fresh access token before the 5-minute timer runs out.

---

## 4. The Two-Layer Session Model: sessionStorage vs. Cookies

All tokens are stored in the browser's **`window.sessionStorage`** under the key:
`oidc.user:http://localhost:8080/realms/bank-case-dev:bank-case-web`

### Why `sessionStorage` instead of `localStorage` or Cookies?
1. **Tab Isolation:** Tokens are trapped inside that single browser tab. If an agent opens a different tab or logs in as another user, tokens do not cross-contaminate.
2. **Shift-Change Safety:** In a bank branch where tellers share computer terminals, closing the browser tab instantly deletes all tokens from memory. No credentials remain on the hard drive.
3. **CSRF Immunity:** Because our API uses `Authorization: Bearer` headers instead of automatic browser cookies, Cross-Site Request Forgery is impossible.

### The Apparent Paradox:
> *"If closing the tab deletes the refresh token from `sessionStorage`, do I have to re-enter my password every time I open a new tab?"*

**The Answer is NO, because of the Two-Layer Session Model:**

* **Layer 1: The Master IdP Session (Keycloak's Cookie)**
  When you log in, Keycloak's server returns a `Set-Cookie: KEYCLOAK_IDENTITY` header. The browser saves this `HttpOnly` cookie under `localhost:8080`.
* **Layer 2: The Tab Session (React's `sessionStorage`)**
  The browser tab holds short-lived tokens in `sessionStorage`.

When you open a brand new tab, `sessionStorage` is empty. You click "Sign in with SSO". 
1. The browser redirects to Keycloak.
2. The browser automatically sends Keycloak's `HttpOnly` cookie to Keycloak.
3. Keycloak sees your master session is still active! **Keycloak does NOT ask for your password.**
4. Keycloak immediately issues a new authorization code and sends you back.
5. Your new tab gets fresh tokens in ~200 milliseconds with a single click!

### Then Why Do We Need the Refresh Token in `sessionStorage`?
The refresh token exists to protect you **WHILE the tab is OPEN**.
The access token expires every **5 minutes**. If you are typing a long fraud report for 25 minutes in that open tab, `automaticSilentRenew` uses the refresh token behind the scenes at minute 4 to fetch a new access token without interrupting you.

---

## Episode 2 Recap Questions for Discussion
1. What are the three tokens returned during the code exchange, and who reads each one?
2. Why does the project store tokens in `sessionStorage` instead of `localStorage`?
3. How does Keycloak's `HttpOnly` SSO cookie allow seamless 1-click logins across new tabs while keeping tabs isolated?
4. What problem occurs in React 18 StrictMode when redeeming an authorization code, and how does `completeSignIn` fix it?
