# The Unified Auth Masterclass: Connecting Frontend & Backend
*The Complete End-to-End Story: From the "Sign in" Click to Keycloak, Tokens, Stateless API Guards, and Banking Policies*

---

## The Big Idea: Why This All Exists in One Picture

In this enterprise bank ticketing platform, there is one supreme rule:
> **The application never touches, sees, or stores a user's password.**

Instead, the **Frontend (React)**, the **Identity Provider (Keycloak)**, and the **Backend (NestJS API)** work together like a finely tuned orchestra:

```
[Staff Browser: React]
       │
       │ 1. Redirect to login (OIDC + PKCE)
       ▼
[Keycloak: Identity Server]
       │
       │ 2. Returns 3 Tokens: ID Token, Access Token, Refresh Token
       ▼
[Staff Browser: sessionStorage]
       │
       │ 3. API Request: "Authorization: Bearer <Access Token>"
       ▼
[Backend: NestJS AuthGuard]
       │
       │ 4. Verifies JWT signature using Keycloak's Public Keys (JWKS)
       ▼
[Backend: PolicyService]
       │
       │ 5. Enforces RBAC, Multi-Tenant Boundaries, Maker-Checker & Step-Up
       ▼
[PostgreSQL Database / Ticket Updated]
```

To understand how every puzzle piece fits together, let’s follow one bank employee—**Alice**—through a full day of work.

---

## Act 1: Alice Signs In (Frontend ➡️ Keycloak)

Alice is a Case Agent at the **Bangalore branch (`BLR-01`)** of **Bank of India (`BANK-IN`)**.

### 1. The Click (`apps/web/src/layout/login-page.tsx`)
At 9:00 AM, Alice opens `http://localhost:5173/tickets/42` (a link shared by her supervisor). 
Because she is not logged in, the app displays the Login Page. Alice clicks **"Sign in with SSO"**.

This triggers `signIn()` in [apps/web/src/auth.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/web/src/auth.ts):
```typescript
export const signIn = (returnTo = currentPath()) =>
  userManager.signinRedirect({ state: { returnTo } });
```

### 2. The PKCE Secret Handshake
Before sending Alice away, her browser tab does something clever:
* Because a React browser app is a **Public Client** (it cannot hide a secret password), it creates a **one-time secret** in browser memory: the `code_verifier`.
* It hashes that secret using SHA-256 to create the `code_challenge`.
* It packages Alice’s desired page (`/tickets/42`) inside `state.returnTo`.
* It sends Alice’s browser to Keycloak with the `code_challenge`, but **keeps the secret verifier hidden in the tab's private memory**.

### 3. Alice Types Her Credentials at Keycloak
Alice is now looking at Keycloak’s official screen at `http://localhost:8080`.
She enters her username `local-case-agent` and her password.
* **Our React app never saw her password.**
* Keycloak verifies her password and creates a master login cookie in her browser (`KEYCLOAK_IDENTITY`).
* Keycloak redirects her browser back to `http://localhost:5173/?code=XYZ`.

### 4. Swapping the Code for the Three Tokens (`completeSignIn`)
Back in the React app, [session-provider.tsx](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/web/src/session/session-provider.tsx) catches `code=XYZ` and calls `completeSignIn()`:
* The React app sends `code=XYZ` **plus the secret `code_verifier`** to Keycloak’s `/token` endpoint.
* Keycloak verifies that `SHA256(code_verifier) == code_challenge`.
* Because the handshake matches, Keycloak hands back a JSON package with **three distinct tokens**:
  1. **`id_token`**: Alice’s digital name badge (`name: "Local Case Agent"`, `email: "case-agent@bank.local"`). React reads this to put Alice’s initials (`LO`) in the top navigation bar.
  2. **`access_token`**: Alice’s API door pass (a signed JWT carrying her roles and branch).
  3. **`refresh_token`**: A token used silently in the background to renew her access token.

### 5. Safe Return Path
React calls `safeReturnPath(user)`. It confirms that `returnTo` starts with a single `/` (and not `//evil.com`), preventing phishing redirects, and navigates Alice straight to `/tickets/42`!

---

## Act 2: The Handshake (Frontend ➡️ Backend `/v1/me`)

Before rendering the ticket screen, React needs to know what permissions and branch scopes Alice has.

### 1. The Call
React calls `GET /v1/me` and attaches the Access Token:
```http
GET /v1/me HTTP/1.1
Host: localhost:3000
Authorization: Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9...
```

### 2. The Backend Guard (`apps/api/src/auth/auth.guard.ts`)
The NestJS API receives the request. It does **not** check a database table or look up a session in Redis. The API is **100% stateless**.

Here is what `AuthGuard` does in under 1 millisecond:
1. **Pulls the Bearer Token:** Verifies the header starts with `Bearer `.
2. **Cryptographic Signature Verification (JWKS):**
   * The API asks Keycloak for its public keys (`/certs`) once and caches them.
   * Keycloak stamped the JWT using its private key. The API checks the stamp using Keycloak's public key.
3. **Algorithm Allow-list:** It strictly enforces asymmetric algorithms (`RS256`, `ES256`, `PS256`), immediately rejecting fake tokens forged with `"alg": "none"`.
4. **Issuer & Audience:** Confirms `iss === "http://localhost:8080/realms/bank-case-dev"` and `aud === "bank-case-api"`.
5. **Real-Time Revocation Check (`assertTokenActive`):** Queries Keycloak’s RFC 7662 introspection endpoint. If Alice was fired 10 seconds ago, Keycloak returns `active: false`, and the API immediately responds with `401 Unauthorized`.

### 3. Building `UserContext`
The guard extracts the claims from the JWT and attaches them to `request.user`:
```json
{
  "subject": "user-uuid-123",
  "roles": ["case-agent"],
  "branch": "BLR-01",
  "queues": ["customer-support", "payments"],
  "legalEntity": "BANK-IN",
  "country": "IN",
  "authTime": 1731600000
}
```
The API returns this to React. The React app updates its sidebar to display:
> **Scope:** Branch BLR-01 · BANK-IN / IN  
> **Queues:** customer-support, payments

---

## Act 3: Enforcing Banking Policies (`policy.service.ts`)

Now Alice clicks **"Resolve Ticket"** on Ticket #42.
The frontend sends: `POST /v1/tickets/42/resolve`.

`AuthGuard` authenticates Alice again. But is she **authorized** to resolve this specific ticket?
The request passes to [PolicyService.assertTicketAccess()](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/auth/policy.service.ts):

1. **RBAC Check:** Does role `case-agent` have permission `ticket:update`? **Yes.**
2. **Multi-Tenant Boundary:** Does Alice’s legal entity and country (`BANK-IN` / `IN`) match Ticket #42? **Yes.** (If Ticket #42 belonged to `BANK-UK`, she is immediately blocked).
3. **Scope Check:** Does Ticket #42 belong to one of Alice's queues (`payments`) and her branch (`BLR-01`)? **Yes.**
4. **Sensitivity Check:** Is Ticket #42 flagged as `restricted`? If yes, only supervisors and auditors can view it. (Ticket #42 is standard, so access is allowed).
5. **Maker-Checker Dual Control (`assertMakerChecker`):**
   Did Alice create this ticket?
   * If Alice created the ticket, **she is forbidden from approving it!**
   * In banking, the maker cannot be the checker. Another employee must approve.

All checks pass! Ticket #42 is resolved.

---

## Act 4: The "Coffee Break" Threat & Step-Up Authentication

At 11:30 AM, Alice gets up from her desk to grab coffee and forgets to lock her computer.

### The Attack
A rogue coworker walks past Alice’s desk. He sees an action button: **"Export All Customer Personal Data to CSV"**.
He clicks it!

### Why Normal Sessions Fail Here
Alice logged in at 9:00 AM, and her session is valid until 5:00 PM. If the API only asked *"Is Alice logged in?"*, the data would be stolen!

### The Defense (`assertStepUp`)
In [apps/api/src/compliance/compliance.service.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/compliance/compliance.service.ts), sensitive actions invoke `assertStepUp()`:
1. The backend looks at the JWT's `auth_time` claim (the exact second Alice typed her password).
2. It sees `auth_time` was 2.5 hours ago!
3. The bank policy says: *Sensitive exports require a login less than 5 minutes old.*
4. The API throws:
   ```json
   403 Forbidden { "code": "step_up_required" }
   ```

### The Yellow Banner & `reauthenticate(max_age: 0)`
1. The frontend catches `step_up_required` and displays a yellow warning banner at the top of the screen:
   > *"Please confirm it is you. This action needs a recent sign-in."*
2. Alice walks back with her coffee, sees the banner, and clicks **"Sign in again"**.
3. This calls `reauthenticate()` in [apps/web/src/auth.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/web/src/auth.ts):
   ```typescript
   export const reauthenticate = (returnTo = currentPath()) =>
     userManager.signinRedirect({
       max_age: 0, // <--- THE CRITICAL INSTRUCTION
       state: { returnTo }
     });
   ```
4. **Why `max_age: 0` is the hero:**
   Normally, Keycloak sees its browser cookie and skips the password prompt. 
   `max_age: 0` commands Keycloak: **"IGNORE the cookie! Force the human at the keyboard to re-type their password or touch the fingerprint sensor right now!"**
5. Alice types her password. Keycloak mints a brand-new access token with `auth_time = RIGHT NOW`.
6. Alice returns to the exact same page, clicks Export, and the backend allows it!

---

## Act 5: Where Tokens Live & Why You Don't Re-type Passwords

Let's address the most common confusion in web security:
> *"If tokens are stored in `sessionStorage` and `sessionStorage` dies when I close the tab, do I have to re-type my password every time I open a new tab?"*

**NO! Because of the Two-Layer Session Model:**

| Layer | Where It Lives | What It Does | Lifetime |
|---|---|---|---|
| **Layer 1: Master IdP Session** | `HttpOnly` Cookie at `localhost:8080` (Keycloak) | Remembers that Alice logged into the bank today. Handled automatically by the browser. | 8 hours (work shift) |
| **Layer 2: Tab Session** | `window.sessionStorage` at `localhost:5173` (React) | Holds the short-lived Access Token, ID Token, and Refresh Token. | Dies when the tab closes |

### Scenario A: Closing the Tab (Shift Change Safety)
Alice finishes her shift on a shared bank terminal and closes the tab.
* `sessionStorage` is **instantly wiped**.
* If a stranger sits down at that computer and opens the browser, there are **no tokens on the disk** or in storage to steal.

### Scenario B: Opening a New Tab (Instant SSO)
Alice opens a new tab 10 minutes later and clicks "Sign in with SSO":
1. The new tab has empty `sessionStorage`. It redirects to Keycloak.
2. The browser automatically sends Keycloak's `HttpOnly` master cookie.
3. Keycloak sees: *"Alice's shift cookie is still valid!"*
4. **Keycloak skips the password prompt completely!**
5. Keycloak immediately issues a fresh code, redirects back, and the new tab gets fresh tokens in ~200ms with a single click.

### Scenario C: Working for Hours (Silent Token Renewal)
Alice is typing a long 30-minute case note in her open tab.
* Her `access_token` expires every **5 minutes**.
* At minute 4, the library (`automaticSilentRenew: true`) quietly uses the `refresh_token` in `sessionStorage` to fetch a new access token in the background.
* Alice’s typing is never interrupted, and she is never logged out mid-sentence.

---

## The Complete Architecture Summary Table

| Responsibility | Handled By | How It Works |
|---|---|---|
| **User Sign-In & Passwords** | Keycloak (IdP) | App never touches passwords; user logs in on Keycloak's official screen. |
| **Code Theft Protection** | PKCE (`code_verifier` + `code_challenge`) | Dynamic one-time secret prevents rogue apps/extensions from intercepting codes. |
| **Frontend Identity** | `id_token` in React | Unpacks name and email to display user avatar and initials. |
| **API Request Security** | `access_token` in HTTP Header | Attached via `Authorization: Bearer <token>` on every request. |
| **Stateless API Verification** | `AuthGuard` via JWKS | Downloads Keycloak public keys; verifies RSA signatures in <1ms without DB calls. |
| **Algorithm Defense** | Asymmetric Allow-list | Accepts only `RS256`, `ES256`, `PS256`; rejects forged `alg: none` tokens. |
| **Real-Time Revocation** | RFC 7662 Introspection | Queries Keycloak to instantly block terminated or suspended employees. |
| **Banking Permissions & Scope** | `PolicyService` | Evaluates RBAC permissions, branch, queues, multi-tenant entity, and Maker-Checker. |
| **Unattended Desk Defense** | Step-Up Auth (`max_age: 0`) | Checks `auth_time`; forces fresh password entry before high-risk actions. |
