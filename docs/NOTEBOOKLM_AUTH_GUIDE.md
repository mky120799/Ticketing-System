# The Definitive Guide to Authentication in the Bank Case Management System
*A Step-by-Step, Code-Grounded Masterclass for NotebookLM Audio & Video Generation*

---

## Executive Summary: The Non-Negotiable Rule

In enterprise banking software, authentication is not just about logging in; it is about establishing a legal, tamper-evident audit trail for every action.

This project enforces one non-negotiable architectural rule:
> **The application never touches, sees, or stores a user's password.**

All identity is outsourced to an external **Identity Provider (IdP)** using **Keycloak**. 
- The **Frontend (React in `apps/web`)** uses **OpenID Connect (OIDC)** and **OAuth 2.0 with PKCE** to acquire tokens without ever holding a client secret.
- The **Backend (NestJS in `apps/api`)** is **100% stateless**. It has no session database and never calls Keycloak on standard requests. It mathematically verifies incoming tokens in under **1 millisecond** using Keycloak's public keys.
- **Authorization (`PolicyService`)** evaluates multi-tenant legal entities, physical bank branches, queue assignments, ticket sensitivities, and dual-control Maker-Checker rules.
- **Step-Up Authentication (`max_age: 0`)** stops the "Coffee Break" attack by forcing fresh credential prompts for sensitive operations.

---

## Chapter 1: The Core Mental Model — AuthN vs. AuthZ

Every security failure begins by confusing **Authentication** with **Authorization**.

```
┌───────────────────────────────────────┐      ┌──────────────────────────────────────┐
│        AUTHENTICATION (AuthN)         │      │         AUTHORIZATION (AuthZ)        │
├───────────────────────────────────────┤      ├──────────────────────────────────────┤
│ "Who are you?"                        │      │ "What are you allowed to do?"        │
│ Proving identity.                     │      │ Checking permissions.                │
│ Real world: Government Passport.      │      │ Real world: Hotel Room Key-Card.     │
│ In this app: Handled by KEYCLOAK.     │      │ In this app: Handled by POLICYSERVICE│
│ Result: An ID Token and Access Token. │      │ Result: 200 OK or 403 Forbidden.     │
└───────────────────────────────────────┘      └──────────────────────────────────────┘
```

### The Passport Analogy:
When you walk up to an airport customs desk:
* The officer looks at your **Passport**. They check the holographic seal, your photo, your legal name, and your date of birth. That is **Authentication**. It proves you are Alice.
* However, having a valid passport does **not** mean you can walk into the airport luggage warehouse or fly the airplane! Whether you can enter the cockpit depends on whether you have a Pilot's License and Security Clearance. That is **Authorization**.

In our platform:
* **Keycloak** is the customs officer (verifies Alice's password and issues the passport).
* **`PolicyService`** is the security guard at the door (checks if Alice's role and bank branch allow her to edit Ticket #42).

---

## Chapter 2: The Evolution — Why We Don't Ask for Passwords

### The "Dark Ages" (2005–2010)
In the early days of the web, when services like Yelp wanted to find your friends, they presented a login box:
> *"Enter your Gmail username and your Gmail password so we can search your contacts."*

Users literally typed their master Google password into third-party websites!

#### The Four Disaster Scenarios of This Approach:
1. **Total Compromise:** Yelp didn't just get access to your contacts; they had your master password. They could read your personal emails, your bank receipts, and your private documents.
2. **No Scopes:** You could not say *"Yelp can read my contacts list, but cannot read my emails."* It was all-or-nothing.
3. **Impossible Revocation:** If you wanted to kick Yelp out, you had to change your master Gmail password, which broke every other app, phone, and tablet you owned.
4. **Data Breach Cascade:** If Yelp’s database was hacked, attackers walked away with your real Google password.

---

### The Solution: OAuth 2.0 (The Valet Key)
OAuth 2.0 was created to replace password-sharing with **delegation**.

**The Valet Key Analogy:**
When you pull up to a restaurant, you do not hand the valet parking attendant your house keys and your safe combination. You hand them a **valet key**:
* It can start the car and drive it into a parking space.
* It **cannot** unlock the glove compartment.
* It **cannot** open the trunk.
* If the valet attendant tries to open your trunk, the physical key fails.

In OAuth 2.0, that valet key is called an **Access Token**.

---

### Why OAuth 2.0 Alone Failed at "Login" (And How OIDC Was Born)
OAuth 2.0 was designed for **APIs**, not for websites.
When developers tried to use OAuth 2.0 to make "Log in with Google" buttons, they ran into a wall:
* An OAuth Access Token is an **opaque key card meant for a machine**.
* When the client website received the Access Token, it realized:
  - *"Wait... who is this human?"*
  - *"What is their name so I can say 'Welcome, Alice'?"*
  - *"What is their email address?"*
  - *"Did this person actually type their credentials just now, or did someone pass me a stolen access token from another app?"*

Pure OAuth 2.0 had **no identity token**.

### Enter OpenID Connect (OIDC) in 2014
To solve this, the security industry added a standardized identity protocol directly on top of OAuth 2.0 called **OpenID Connect (OIDC)**:

$$\text{OpenID Connect (OIDC)} = \text{OAuth 2.0} + \text{Identity (The ID Token)}$$

Under OIDC:
* You still get an **Access Token** (from OAuth) to call the backend API.
* But you ALSO get an **ID Token** (from OIDC) — a digital passport that literally contains:
  ```json
  {
    "sub": "user-uuid-12345",
    "name": "Local Case Agent",
    "preferred_username": "local-case-agent",
    "email": "agent@bank.local"
  }
  ```
The frontend website reads the ID Token, displays the user's name, and logs them in!

---

## Chapter 3: The Exact Chronological Timeline — From Click to Tokens

Here is the exact step-by-step chronological timeline of how PKCE, user credentials, Keycloak cookies, and tokens work together without any gaps.

```
[Time 00:00] React App (Tab Memory)
  │  Step 1: Generates "code_verifier" (secret) in tab memory.
  │  Step 2: Hashes it to make "code_challenge" (puzzle).
  ▼
[Time 00:01] Redirect to Keycloak
  │  Step 3: Browser leaves React app and goes to http://localhost:8080.
  │          It sends "code_challenge". 
  │          The secret "code_verifier" STAYS BEHIND in React's tab memory.
  ▼
[Time 00:05] Keycloak Login Screen (http://localhost:8080)
  │  Step 4: USER ENTERS EMAIL AND PASSWORD HERE!
  │          (The React app cannot see this; it is on Keycloak's domain).
  │  Step 5: Keycloak verifies credentials.
  │  Step 6: KEYCLOAK SETS THE COOKIE HERE!
  │          Response header: Set-Cookie: KEYCLOAK_IDENTITY=...
  ▼
[Time 00:06] Redirect Back to React App (http://localhost:5173/?code=XYZ)
  │  Step 7: Keycloak hands the browser an authorization code (XYZ).
  │          Alice lands back on the React app.
  ▼
[Time 00:07] React App Swaps Code (completeSignIn)
  │  Step 8: React app pulls "code_verifier" out of its memory.
  │  Step 9: React app sends code (XYZ) + raw "code_verifier" to Keycloak /token.
  │  Step 10: Keycloak checks: SHA256(code_verifier) == code_challenge? 
  │           YES! Releases Access Token, ID Token, Refresh Token.
  │  Step 11: React puts tokens into sessionStorage.
```

### Let's Walk Through the Exact Network Packets:

#### Step 1 & 2: Before leaving the site, the browser creates the PKCE secret
Inside [apps/web/src/auth.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/web/src/auth.ts), `oidc-client-ts` generates a cryptographically random 64-character string and holds it in the tab's private memory:
```text
code_verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-9812A"
```
It computes the SHA-256 hash and base64url-encodes it:
$$\text{code\_challenge} = \text{BASE64URL}(\text{SHA256}(\text{code\_verifier}))$$
```text
code_challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
```

#### Step 3: Redirection with the Challenge
The browser redirects to Keycloak, sending the **challenge** (the puzzle), but **retaining the secret verifier**:
```http
GET /realms/bank-case-dev/protocol/openid-connect/auth
  ?client_id=bank-case-web
  &response_type=code
  &scope=openid profile
  &code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM
  &code_challenge_method=S256
  &state={"returnTo":"/tickets/42"}
```
Keycloak records: *"Whoever redeems the code for this login must provide the raw secret that hashes to `E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM`."*

#### Step 4: Alice types her credentials at Keycloak
Alice is now on `http://localhost:8080`. 
She enters:
* **Username:** `local-case-agent`
* **Password:** `local-case-agent-password`

**Crucial Point:** Our React app cannot see her typing. It is completely blind to her password.

#### Step 5 & 6: Keycloak sets the SSO Cookie
Keycloak validates her password against its internal database.
Keycloak sends an **HTTP 302 Found** redirect back to the browser with headers:
```http
HTTP/1.1 302 Found
Location: http://localhost:5173/?code=AUTH_CODE_888999&state=...
Set-Cookie: KEYCLOAK_IDENTITY=eyJhbGciOi...; Path=/realms/bank-case-dev; HttpOnly; SameSite=Lax
Set-Cookie: KEYCLOAK_SESSION=bank-case-dev/4a9c8b0e...; Path=/realms/bank-case-dev; SameSite=Lax
```
* The browser engine saves `KEYCLOAK_IDENTITY` in its internal cookie jar under the domain `localhost:8080`.
* The cookie is marked **`HttpOnly`** (JavaScript cannot read it) and belongs to port `8080` (React on port `5173` cannot touch it).

#### Step 7, 8 & 9: The Token Swap (`completeSignIn`)
The browser arrives back at `http://localhost:5173/?code=AUTH_CODE_888999`.
React executes `completeSignIn()`. It retrieves `code_verifier` from memory and sends a direct background POST request to Keycloak:
```http
POST /realms/bank-case-dev/protocol/openid-connect/token HTTP/1.1
Host: localhost:8080
Content-Type: application/x-www-form-urlencoded

grant_type=authorization_code
&client_id=bank-case-web
&code=AUTH_CODE_888999
&code_verifier=dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-9812A
```

#### Step 10 & 11: Keycloak verifies the secret & issues the Three Tokens
Keycloak computes `SHA256(code_verifier)`.
It matches `E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM`!
Keycloak releases the tokens. React stores them in `sessionStorage`.

---

## Chapter 4: Keycloak Setup in This Project

In this repository, Keycloak is fully automated using Docker and declarative realm files:

### The Docker Container (`docker-compose.yml`)
```yaml
keycloak:
  image: quay.io/keycloak/keycloak:26.0
  command: start-dev --import-realm
  environment:
    KC_BOOTSTRAP_ADMIN_USERNAME: local-admin
    KC_BOOTSTRAP_ADMIN_PASSWORD: local-admin-change-me
    KC_HOSTNAME: http://localhost:8080
    KC_HOSTNAME_BACKCHANNEL_DYNAMIC: "true"
  ports: ["8080:8080"]
  volumes:
    - ./infra/keycloak:/opt/keycloak/data/import:ro
```
* **`--import-realm`**: When Keycloak boots, it reads all JSON files in `/opt/keycloak/data/import/` and provisions the database automatically.
* **`KC_HOSTNAME: http://localhost:8080`**: Guarantees that the token issuer claim (`iss`) is always `http://localhost:8080/realms/bank-case-dev`.

---

### The Two Separate Realms
To prevent cryptographic cross-contamination, the platform defines two completely separate realms:

1. **Staff Realm (`bank-case-dev`)** ([infra/keycloak/bank-case-dev-realm.json](file:///Users/mky1207/Desktop/Ticketing%20System%20/infra/keycloak/bank-case-dev-realm.json)):
   * **`bank-case-web`**: Public client for staff console (Authorization Code + PKCE).
   * **`bank-case-api`**: Resource server client holding secret `local-dev-only-api-introspection-secret` (used by backend for token introspection).
   * **Pre-seeded Users**:
     * `local-case-agent`: Role `case-agent`, Branch `BLR-01`, Queues `customer-support, payments`, Entity `BANK-IN`, Country `IN`.
     * `local-supervisor`: Role `supervisor`.
     * `local-auditor`: Role `auditor`.
     * `local-admin`: Role `administrator`.
   * **Protocol Mappers**: Custom mappers that inject bank attributes directly into the JWT:
     * `audience-bank-case-api`: Forces `aud: "bank-case-api"`.
     * `branch`, `queues`, `department`, `legal_entity`, `country`: Mapped into token claims.

2. **Customer Realm (`bank-case-customers-dev`)** ([infra/keycloak/bank-case-customers-dev-realm.json](file:///Users/mky1207/Desktop/Ticketing%20System%20/infra/keycloak/bank-case-customers-dev-realm.json)):
   * Exclusively for retail customers in `apps/portal`.
   * Separate cryptographic keys, separate issuer, separate audience.
   * A customer token will instantly fail the staff API guard, and a staff token will fail the customer portal guard.

---

## Chapter 5: The Three Tokens Decoded

When Keycloak executes the token exchange, it responds with a raw JSON payload containing **exactly three tokens**:

```json
{
  "access_token": "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6InNpZ24tMSJ9...",
  "id_token": "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6InNpZ24tMSJ9...",
  "refresh_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "token_type": "Bearer",
  "expires_in": 300
}
```

Let's look inside each token:

---

### 1. The ID Token (`id_token`)
Decoded JSON payload:
```json
{
  "iss": "http://localhost:8080/realms/bank-case-dev",
  "aud": "bank-case-web",
  "sub": "4a9c8b0e-1234-5678-90ab-cdef12345678",
  "name": "Local Case Agent",
  "preferred_username": "local-case-agent",
  "email": "case-agent@bank.local",
  "exp": 1731603900
}
```
* **Who reads this:** The **React frontend only**.
* **What it does:** In [apps/web/src/layout/app-layout.tsx#L40](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/web/src/layout/app-layout.tsx#L40), React reads `preferred_username` to show the initials `"LO"` and the username `"local-case-agent"` in the top navigation bar.
* **Rule:** The ID token is **never sent to the backend API**.

---

### 2. The Access Token (`access_token`)
Decoded JSON payload:
```json
{
  "iss": "http://localhost:8080/realms/bank-case-dev",
  "aud": "bank-case-api",
  "sub": "4a9c8b0e-1234-5678-90ab-cdef12345678",
  "azp": "bank-case-web",
  "roles": ["case-agent"],
  "branch": "BLR-01",
  "queues": ["customer-support", "payments"],
  "department": "operations",
  "legal_entity": "BANK-IN",
  "country": "IN",
  "auth_time": 1731600000,
  "exp": 1731600300,
  "jti": "8f3b2c1a-5555-4444-9999-123456789abc"
}
```

Here is what every single claim means to our backend API:

| Claim | Full Name | Purpose in this Project |
|---|---|---|
| `iss` | Issuer | Must match `process.env.OIDC_ISSUER`. Proves Keycloak issued the token. |
| `aud` | Audience | Must match `bank-case-api`. Proves the token was minted for our API, not another service. |
| `sub` | Subject | The permanent, unique UUID of the employee. Stored in ticket audit logs. |
| `azp` | Authorized Party | Must match `bank-case-web`. Verified by `assertAllowedClient()`. |
| `roles` | Roles | Application roles. Determines if user is an agent, supervisor, or auditor. |
| `branch` | Branch Code | Multi-tenant branch scope (`BLR-01`). Agents can only view tickets from their branch. |
| `queues` | Queues | Queues the agent is permitted to work (`customer-support`, `payments`). |
| `legal_entity` | Legal Entity | Multi-tenant boundary (`BANK-IN`). Agents cannot view tickets from `BANK-UK`. |
| `country` | Country | Country boundary (`IN`). |
| `auth_time` | Authentication Time | Timestamp when the user typed their password. Used by Step-Up auth. |
| `exp` | Expiration | Token expires in 300 seconds (5 minutes). |
| `jti` | JWT ID | Unique token ID. Copied into the tamper-evident audit database as `ctx_jti`. |

---

### 3. The Refresh Token (`refresh_token`)
* **Who reads this:** The `oidc-client-ts` library running in the browser.
* **What it does:** Quietly asks Keycloak for a fresh 5-minute access token about 60 seconds before expiration (`automaticSilentRenew: true`).

---

## Chapter 6: Closing the Tab vs. Opening a New Tab (The Two-Layer Session Model)

All three tokens are stored in the browser's **`window.sessionStorage`** under the key:
`oidc.user:http://localhost:8080/realms/bank-case-dev:bank-case-web`

### What Happens When You Close the Tab?
1. Alice closes the tab.
2. `sessionStorage` is tied strictly to that single tab's process memory.
3. The browser engine **immediately wipes `access_token`, `id_token`, and `refresh_token` from RAM**.
4. **Nothing was written to disk.** If someone steals the computer or sits at the desk, there are zero tokens to steal.

---

### What Happens When You Open a New Tab? (How Does It Login Without Passwords?)

```mermaid
sequenceDiagram
    autonumber
    actor Alice as Alice
    participant Tab as New Browser Tab (Port :5173)
    participant Keycloak as Keycloak Server (Port :8080)

    Alice->>Tab: Opens http://localhost:5173
    Note over Tab: 1. Tab checks sessionStorage -> EMPTY!<br/>No user found -> Displays Login Page.
    
    Alice->>Tab: Clicks "Sign in with SSO"
    Note over Tab: 2. Tab creates a BRAND NEW code_verifier<br/>and hashes it to a NEW code_challenge!
    
    Tab->>Keycloak: 3. Redirects to http://localhost:8080/realms/.../auth<br/>(sends new code_challenge)
    
    Note over Keycloak: 4. The browser AUTOMATICALLY attaches the cookie:<br/>Cookie: KEYCLOAK_IDENTITY=...
    
    Note over Keycloak: 5. Keycloak inspects the cookie:<br/>"Alice logged in 10 minutes ago, cookie is VALID!"<br/>SKIPS USERNAME & PASSWORD FORM!
    
    Keycloak-->>Tab: 6. HTTP 302 Redirect to :5173/?code=BRAND_NEW_CODE
    
    Note over Tab: 7. completeSignIn() takes BRAND_NEW_CODE<br/>+ the NEW code_verifier from step 2
    
    Tab->>Keycloak: 8. POST /token (code + new code_verifier)
    Keycloak-->>Tab: 9. Returns fresh Access Token + Refresh Token!
    
    Note over Tab: 10. Saved into new tab's sessionStorage.<br/>Alice is logged in with 1 click in ~200ms!
```

1. Alice opens a fresh tab at `http://localhost:5173`.
2. `sessionStorage` in this new tab is empty. The app shows the Login Page.
3. Alice clicks "Sign in with SSO".
4. The tab creates a **BRAND NEW `code_verifier` and `code_challenge`**.
5. The browser navigates to `http://localhost:8080/realms/bank-case-dev/protocol/openid-connect/auth`.
6. **The Magic Step:** Because the browser is navigating to `localhost:8080`, the browser **automatically attaches the `Cookie: KEYCLOAK_IDENTITY=...` header** that was saved earlier in Step 6 of Chapter 3!
7. Keycloak receives the request, sees the cookie, and says:  
   *"Alice is already authenticated! Her session is valid!"*
8. **Keycloak skips the email and password prompt completely.**
9. Keycloak immediately issues a fresh authorization code and redirects back to `http://localhost:5173/?code=BRAND_NEW_CODE`.
10. The new tab sends `BRAND_NEW_CODE` + its new `code_verifier` to Keycloak's `/token` endpoint.
11. Fresh tokens are placed into the new tab's `sessionStorage`.
12. **Result:** Alice is logged in with one click in ~200 milliseconds without typing a password!

---

## Chapter 7: The Stateless Backend Guard (`apps/api/src/auth/auth.guard.ts`)

Every protected API request arrives with an HTTP header:
```http
GET /v1/tickets/42 HTTP/1.1
Host: localhost:3000
Authorization: Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9...
```

The NestJS API executes [apps/api/src/auth/auth.guard.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/auth/auth.guard.ts) on every single request.

```typescript
// apps/api/src/auth/auth.guard.ts
const { payload } = await jwtVerify(authorization.slice(7), this.jwks, {
  issuer: this.issuer,
  audience: this.audience,
  algorithms: ["RS256", "ES256", "PS256"],
});
```

Here is the exact mathematical and security sequence:

### 1. Stateless Signature Verification (JWKS)
* Keycloak holds a **private key** in its database. Keycloak signs the token using that private key.
* Keycloak publishes its **public keys** at:  
  `http://localhost:8080/realms/bank-case-dev/protocol/openid-connect/certs`
* The backend API uses `jose.createRemoteJWKSet` to fetch and cache these public keys.
* When a request arrives, the backend mathematically verifies that only Keycloak's private key could have produced that signature.
* **Speed:** Signature verification takes **less than 1 millisecond** in local CPU memory without making any database queries or network calls!

### 2. Algorithm Allow-list Defense
The guard enforces `algorithms: ["RS256", "ES256", "PS256"]`.
* *The Attack it Stops:* In a classic "Algorithm Confusion" attack, an attacker submits a fake JWT with `"alg": "none"` (unsigned) or symmetric `"alg": "HS256"` (signed with the public key).
* Our guard strictly rejects any token that does not use one of the three explicitly allow-listed asymmetric algorithms.

### 3. Real-Time Revocation Check (`assertTokenActive`)
What if an employee was fired 10 seconds ago? A JWT is self-contained and would normally remain valid until `exp` (5 minutes).
In [apps/api/src/auth/token-checks.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/auth/token-checks.ts#L31):
* If configured with `AUTH_INTROSPECTION_URL`, the guard queries Keycloak's RFC 7662 introspection endpoint.
* Keycloak replies: `{"active": false}`.
* The guard immediately aborts with `401 Unauthorized`.
* Responses are cached for 30 seconds (`AUTH_INTROSPECTION_CACHE_SECONDS`) to balance real-time revocation with high throughput.

---

## Chapter 8: The Hidden Gears — Directory, Logs, Audit & Safety

Here are the critical system features that complete the platform's security architecture:

### 1. Name Resolution via `staff_directory`
JWT tokens identify users by cold UUIDs (`sub: "4a9c8b0e-1234-5678-90ab-cdef12345678"`). 
When colleagues view tickets, they need human names.
* When Alice logs in, React calls `GET /v1/me`.
* In [apps/api/src/auth/profile.controller.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/auth/profile.controller.ts), the API calls:
  ```typescript
  await this.directory.record(request.user);
  ```
* This writes Alice's `name` and `email` to a local `staff_directory` table in PostgreSQL. When tickets load, the backend joins `assigned_to` with `staff_directory` to display "Alice Smith" instead of a UUID.

### 2. Fastify Log Redaction
In [apps/api/src/main.ts#L15](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/main.ts#L15), the server logger automatically redacts sensitive headers:
```typescript
logger: { redact: ['req.headers.authorization', 'req.headers.cookie'] }
```
Tokens and cookies are **never printed in server logs or observability metrics**.

### 3. Audit Context Tracking (`requestContext`)
In [apps/api/src/auth/auth.guard.ts#L66-L71](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/auth/auth.guard.ts#L66-L71), `AuthGuard` injects the token's unique ID (`jti`) and authentication time into Node's `AsyncLocalStorage`:
```typescript
context.tokenId = request.user.tokenId;
context.acr = request.user.acr;
context.authenticatedAt = request.user.authTime;
```
Every database write automatically logs which exact token authorized it.

### 4. Production Safety Shield (`production-safety.ts`)
In [apps/api/src/production-safety.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/production-safety.ts), when running in production:
* The API verifies that `AUTH_INTROSPECTION_CLIENT_SECRET` does not use the default dev secret.
* It ensures `AUTH_ALLOWED_CLIENTS` is explicitly configured.
* If any development setting is detected in production, **the NestJS server crashes on startup**, preventing insecure deployments.

---

## Chapter 9: The Authorization Policy Engine (`apps/api/src/auth/policy.service.ts`)

Once authentication proves *who* the caller is, [apps/api/src/auth/policy.service.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/auth/policy.service.ts) decides *what they may do*.

Let’s trace an actual evaluation against a real ticket in the database.

### The Database Record in PostgreSQL:
```json
{
  "id": "c1f7b880-9b5e-4e47-8a1a-42c2f7b88001",
  "queue": "payments",
  "branch_code": "BLR-01",
  "department": "operations",
  "legal_entity": "BANK-IN",
  "country": "IN",
  "sensitivity": "standard",
  "created_by": "alice-uuid-111",
  "assigned_to": "alice-uuid-111"
}
```

Now look at the code in `policy.service.ts`:

```typescript
assertTicketAccess(user: UserContext, ticket: TicketPolicySubject, permission: Permission): void {
  // 1. RBAC Permission Check
  this.assertPermission(user, permission);

  // 2. Multi-Tenant Legal Entity Boundary
  const sameEntity = user.legalEntity === ticket.legal_entity && user.country === ticket.country;

  // 3. Queue and Branch Scope
  const queueAllowed = user.queues.includes(ticket.queue);
  const branchAllowed = user.branch === ticket.branch_code;
  const ownsCase = ticket.created_by === user.subject || ticket.assigned_to === user.subject;
  const scopeAllowed = user.roles.includes('auditor') || user.roles.includes('supervisor') 
    ? queueAllowed 
    : queueAllowed && (branchAllowed || ownsCase);

  // 4. Sensitivity Classification
  const sensitivityAllowed = ticket.sensitivity !== 'restricted' 
    || user.roles.includes('supervisor') 
    || user.roles.includes('auditor');

  if (!sameEntity || !scopeAllowed || !sensitivityAllowed) {
    throw new ForbiddenException('Ticket access denied by policy');
  }
}
```

### Let's test three real-world scenarios:

#### Scenario A: Alice updates Ticket #42
* `permission`: `ticket:update` $\rightarrow$ Allowed for `case-agent`.
* `sameEntity`: User is `BANK-IN/IN`, ticket is `BANK-IN/IN` $\rightarrow$ **MATCH.**
* `scopeAllowed`: Ticket is in queue `payments` (allowed) and branch `BLR-01` (allowed) $\rightarrow$ **MATCH.**
* `sensitivityAllowed`: Ticket is `standard` $\rightarrow$ **MATCH.**
* **Result:** **200 OK.** Alice successfully updates the ticket.

#### Scenario B: Agent from London tries to open Ticket #42
* Agent from UK branch (`BANK-UK` / `GB`) attempts access.
* `sameEntity`: `BANK-UK !== BANK-IN`.
* **Result:** **403 Forbidden ("Ticket access denied by policy")**. Multi-tenant isolation enforced!

#### Scenario C: Maker-Checker Dual Control Violation
Alice creates a refund request on Ticket #42. Then Alice tries to approve the refund:
```typescript
assertMakerChecker(requestedBy: string, approver: string): void {
  if (requestedBy === approver) {
    throw new ForbiddenException('Maker-checker policy prohibits self-approval');
  }
}
```
* `requestedBy` is Alice (`alice-uuid-111`).
* `approver` is Alice (`alice-uuid-111`).
* **Result:** **403 Forbidden ("Maker-checker policy prohibits self-approval")**. Alice cannot approve her own transaction!

---

## Chapter 10: Step-Up Authentication (`max_age: 0`)

### The "Coffee Break" Attack
Alice is a supervisor. She logs in at 9:00 AM.
At 11:30 AM, Alice leaves her desk to grab a coffee. She forgets to lock her screen.
A rogue coworker walks past Alice's desk, sees an unmasked confidential customer profile, and clicks **"Reveal Customer Tax ID"** or **"Export Database"**.

Because Alice's 9:00 AM session is still active, a naive system would allow the action!

---

### The Defense: `assertStepUp`
For high-risk operations:
* Revealing customer tax/credit card numbers ([tickets.service.ts#L146](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/tickets/tickets.service.ts#L146))
* Approving a case action ([tickets.service.ts#L332](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/tickets/tickets.service.ts#L332))
* Exporting customer data ([compliance.service.ts#L118](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/compliance/compliance.service.ts#L118))
* Exporting audit logs ([audit.controller.ts#L64](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/audit/audit.controller.ts#L64))

The backend runs [apps/api/src/auth/token-checks.ts#L81](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/auth/token-checks.ts#L81):
```typescript
export function assertStepUp(user: UserContext, action: string): void {
  const recentEnough = maxAge > 0 && 
    user.authTime !== undefined && 
    (Date.now() / 1000 - user.authTime) <= maxAge; // e.g. 300 seconds (5 mins)

  if (!recentEnough) {
    throw new ForbiddenException({
      statusCode: 403,
      error: 'Forbidden',
      code: 'step_up_required',
      message: `Please sign in again to ${action}.`
    });
  }
}
```

The backend looks at the JWT's `auth_time` claim:
* `auth_time` = 9:00 AM (2.5 hours ago).
* `STEP_UP_MAX_AGE_SECONDS` = 300 seconds (5 minutes).
* **2.5 hours > 5 minutes!**
* The API returns:
  ```json
  HTTP/1.1 403 Forbidden
  {
    "statusCode": 403,
    "error": "Forbidden",
    "code": "step_up_required",
    "message": "Please sign in again to reveal customer references."
  }
  ```

---

### The Recovery: `reauthenticate()` with `max_age: 0`

1. In [apps/web/src/api.ts#L74](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/web/src/api.ts#L74), the client catches `code === 'step_up_required'` and fires an event:
   ```typescript
   window.dispatchEvent(new CustomEvent('step-up-required'));
   ```
2. In [apps/web/src/layout/step-up-banner.tsx](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/web/src/layout/step-up-banner.tsx), a yellow warning banner appears on screen:
   > *"Please confirm it is you. This action needs a recent sign-in."*
3. Alice walks back with her coffee and clicks **"Sign in again"**.
4. This calls `reauthenticate()` in [apps/web/src/auth.ts#L50](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/web/src/auth.ts#L50):
   ```typescript
   export const reauthenticate = (returnTo = currentPath()): Promise<void> =>
     userManager.signinRedirect({
       max_age: 0,   // <--- THE MAGIC BULLET
       state: { returnTo }
     });
   ```

#### Why `max_age: 0` is the Critical Instruction:
If the app just called regular `signIn()`, Keycloak would detect its existing browser cookie, say *"Hey Alice, you're already logged in!"*, and redirect back **without asking for a password**. Alice's `auth_time` would still be 9:00 AM, and the action would fail again!

**`max_age: 0` tells Keycloak:**
> *"Keycloak, IGNORE your saved browser cookie! Force the human at the keyboard to re-enter their password or scan their fingerprint right now!"*

Alice types her password. Keycloak mints a brand-new access token with:
```json
"auth_time": 1731609000 // (RIGHT NOW!)
```
Alice returns to the exact same ticket, clicks Reveal, and the action succeeds!

---

## Chapter 11: Code Tour & Cheat Sheet

| File | What It Does | Key Line of Code |
|---|---|---|
| [apps/web/src/auth.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/web/src/auth.ts) | Manages OIDC client, PKCE, token storage, and step-up redirects. | Line 18: `userStore: new WebStorageStateStore({ store: window.sessionStorage })` |
| [apps/web/src/session/session-provider.tsx](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/web/src/session/session-provider.tsx) | React Context maintaining user state, silent renew events, and calling `/me`. | Line 53: `await completeSignIn()` |
| [apps/web/src/session/roles.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/web/src/session/roles.ts) | Maps roles to UI capabilities (showing/hiding buttons and menu items). | Line 12: `const CAPABILITIES = { ... }` |
| [apps/api/src/auth/auth.guard.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/auth/auth.guard.ts) | Validates Bearer JWTs statelessly against JWKS and checks revocation. | Line 53: `await jwtVerify(authorization.slice(7), this.jwks, ...)` |
| [apps/api/src/auth/token-checks.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/auth/token-checks.ts) | Enforces allowed clients (`azp`), RFC 7662 introspection, and step-up age. | Line 81: `export function assertStepUp(user, action)` |
| [apps/api/src/auth/policy.service.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/auth/policy.service.ts) | Enforces RBAC permissions, branch/queue scope, and Maker-Checker. | Line 22: `assertTicketAccess(user, ticket, permission)` |
| [apps/api/src/portal/portal-auth.guard.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/portal/portal-auth.guard.ts) | Segregated customer guard checking customer issuer and audience. | Line 24: `jwtVerify(..., { issuer: PORTAL_OIDC_ISSUER })` |
