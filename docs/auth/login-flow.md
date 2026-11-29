# Login flow and authentication system design

This page explains the complete authentication path in this project: the browser, React, `oidc-client-ts`, the identity provider, tokens, cookies, the NestJS API, JWKS verification, introspection, entitlements, roles, policy, step-up authentication and audit access.

It is written as a learning guide, not only as a happy-path login description. Read it from top to bottom the first time. Later, use the scenario table and the `UserManager` call matrix as a reference when you forget which function runs next.

The main example is the **staff console** in `apps/web`. The customer portal in `apps/portal` follows the same OIDC code + PKCE pattern but has a separate identity provider, audience and backend guard.

> **Accuracy note.** The code paths and storage statements on this page are based on the current repository and installed `oidc-client-ts` **3.5.0**. A diagram shows the logical interaction; it is not claiming that React, `oidc-client-ts` and the browser are separate network machines. Internal library method names are implementation details and should be rechecked if the dependency is upgraded. Where behavior depends on the identity provider or deployment settings, it is labelled as runtime-dependent.

[Back to Auth index](README.md) · Related glossary: [concepts](concepts.md)

---

## 1. The most important idea

There are two different questions:

```text
Authentication:
  Who is calling?

Authorization:
  Now that we know who is calling, what may that person do here?
```

The identity provider answers the first question. The API answers both questions again from its own trust boundary before returning protected data.

The browser can hide a button, but it cannot grant permission. A user can change browser JavaScript, type a URL manually or send an HTTP request with a script. Therefore, the API is the final authority.

---

## 2. Complete system design in one picture

This is the architecture, not one individual request:

```mermaid
flowchart LR
  subgraph B[Browser: staff console]
    Person[Staff member]
    App[React app<br/>SessionProvider + routes]
    Login[LoginPage]
    AuditUI[AuditPage]
    UM[UserManager<br/>oidc-client-ts]
    Nav[Browser navigation<br/>redirects and callback URL]
    UserStore[(User store<br/>sessionStorage)]
    TxStore[(Login transaction state<br/>library default: localStorage)]
    IdPCookie[(IdP SSO cookie<br/>used by IdP redirects)]
    Client[api.ts<br/>Authorization: Bearer]
    Person -->|opens /audit or clicks a button| App
    App --> Login
    App --> AuditUI
    Login --> UM
    UM -->|stores User| UserStore
    UM -->|stores state + PKCE verifier| TxStore
    UM -->|prepares authorize/logout URL| Nav
    Nav -->|callback URL returns to app| UM
    AuditUI --> Client
  end

  subgraph IDP[Identity provider: Keycloak in development]
    AUTH[Authorize endpoint<br/>password / MFA / SSO cookie]
    TOK[Token endpoint<br/>code + PKCE verifier]
    LOGOUT[End-session endpoint]
    KEYS[JWKS endpoint<br/>public signing keys]
    INTROSPECT[Introspection endpoint<br/>optional active/revoked check]
  end

  subgraph API[NestJS API]
    G[AuthGuard<br/>authentication]
    CTX[request.user<br/>UserContext]
    POL[PolicyService<br/>permission + scope + step-up]
    AUD[AuditController<br/>/v1/audit/*]
    CTRL[Other controllers]
    G --> CTX --> POL
    POL --> AUD
    POL --> CTRL
  end

  subgraph DATA[Authoritative data]
    DB[(PostgreSQL)]
    DB --> AUD
    DB --> CTRL
  end

  Nav -->|GET /authorize| AUTH
  IdPCookie -.->|sent to IdP request when applicable| AUTH
  AUTH -.->|sets/updates its SSO cookie| IdPCookie
  AUTH -->|302 code + state| Nav
  UM -->|POST /token: code + code_verifier| TOK
  TOK -->|access token + ID token<br/>+ optional refresh token| UM
  UM -->|prepares logout URL| Nav
  Nav -->|GET end-session endpoint| LOGOUT
  Client -->|GET /v1/audit/...<br/>Bearer access_token| G
  G -.->|fetch/cache public key| KEYS
  G -.->|optional active check| INTROSPECT
```

For the audit example, the important path is:

In this repository, **Audit is a protected feature/module inside the NestJS API**, not a separately deployed microservice. The browser still reaches it through an HTTP endpoint, so it has the same authentication and authorization boundary as every other protected API feature.

```text
Open /audit
  → LoginPage saves returnTo = "/audit"
  → IdP login and callback
  → /me loads roles and organisational scope
  → Require(viewAudit) allows only an auditor in the React UI
  → AuditPage calls /v1/audit/chain-status or /v1/audit/events
  → AuthGuard verifies the Bearer token again
  → PolicyService requires audit:read
  → AuditController applies entity/country/queue scope
  → PostgreSQL returns only permitted audit data
```

### Trust boundaries

| Boundary | What is trusted there | What is not trusted there |
|---|---|---|
| Browser | The user interface and temporary browser state | Any role or permission claim merely because React displays it |
| Identity provider | Password, MFA, SSO session, account status and token issuance | Ticket queues, ticket sensitivity and business policy |
| API `AuthGuard` | A token after signature, issuer, audience, expiry and hardening checks | The browser's earlier decision that the user is allowed |
| `PolicyService` | The typed `UserContext` created by the guard | An unverified JWT, display name or directory lookup |
| PostgreSQL and audit trail | Authoritative ticket and audit records | Client-supplied permission decisions |

---

## 3. The normal staff login, from click to protected screen

This is the main sequence: a staff member tries to open `/audit` while signed out. Smaller scenario sections later explain what changes when the user already has an IdP cookie, when a token expires, when renewal uses a refresh token, and when a sensitive action needs step-up.

```mermaid
sequenceDiagram
  autonumber
  actor Person as Staff member
  participant Browser as React browser app
  participant UM as UserManager
  participant IdP as Identity provider
  participant API as NestJS API
  participant Guard as AuthGuard
  participant Policy as PolicyService

  Person->>Browser: Opens /audit directly
  Browser->>Browser: SessionProvider starts with user=null, ready=false
  Browser->>UM: getUser() if there is no callback code
  UM-->>Browser: No stored user
  Browser-->>Person: LoginPage shows "Sign in with SSO"
  Person->>Browser: Clicks the button
  Browser->>UM: signinRedirect({ state: { returnTo: "/audit" } })
  UM->>UM: Creates random state ID
  UM->>UM: Creates PKCE code_verifier and S256 code_challenge
  UM->>UM: Stores transaction state/verifier in default localStorage stateStore
  Browser->>IdP: Redirects to /authorize
  IdP-->>Person: Shows the IdP login page
  Person->>IdP: Enters email/username
  Person->>IdP: Enters password
  Person->>IdP: Completes MFA if the IdP requires it
  IdP->>IdP: Validates credentials and authentication policy
  IdP-->>Browser: Redirects to / with code and state
  Browser->>UM: signinCallback()
  UM->>IdP: POST /token with code + code_verifier
  IdP-->>UM: access_token + id_token + expiry (+ refresh_token if issued)
  UM->>UM: Stores User in sessionStorage
  UM-->>Browser: Returns User
  Browser->>API: GET /v1/me with Bearer access token
  API->>Guard: Runs AuthGuard
  Guard->>IdP: Loads public key from JWKS when needed
  Guard->>Guard: Verifies token and builds UserContext
  Guard-->>API: Authentication accepted
  API-->>Browser: Profile: roles + organisational scope
  Browser->>Browser: navigate("/audit") and Require(viewAudit)
  alt User has auditor capability
    Browser->>API: GET /v1/audit/chain-status
    API->>Guard: Runs AuthGuard again
    Guard-->>API: UserContext accepted
    API->>Policy: assertPermission(user, "audit:read")
    Policy-->>API: Allow
    API-->>Browser: Chain status
    Browser-->>Person: Shows the Audit screen
  else User does not have auditor capability
    Browser-->>Person: Shows NoAccessPage; no audit request is made
  end
```

The API call to `/me` is important. A successful browser redirect means that the identity provider completed authentication. It does not mean the API has accepted the token, loaded the account's entitlements or decided which screens the person can use.

The email/username, password and any MFA interaction happen on the identity provider's page. The React application only starts the redirect and later receives the authorization code; it does not receive the password.

---

## 4. Vocabulary: the terms you will keep seeing

| Term | Beginner meaning | This project's use |
|---|---|---|
| **Identity provider / IdP** | A trusted service that authenticates a person and issues tokens | Keycloak locally; a bank may use Entra ID, Okta or another OIDC provider |
| **OIDC** | OpenID Connect: an identity layer on top of OAuth 2.0 | The frontend uses `oidc-client-ts` |
| **OAuth authorization code** | A short-lived, one-time voucher returned after login | Appears as `?code=...` in the callback URL |
| **PKCE** | A proof that the browser finishing login is the browser that started it | `code_verifier` stays in the browser; `code_challenge` goes to the IdP |
| **State** | An opaque value that connects an authorization request with its callback | `oidc-client-ts` creates the protocol value; the app also stores `returnTo` as custom state |
| **ID token** | A token intended for the client application; it describes the authentication event | Returned by the token endpoint and held in the OIDC `User` |
| **Access token** | A token intended for the API | Sent as `Authorization: Bearer ...` |
| **Refresh token** | A token that can obtain a new access token without repeating the full login | Used by `oidc-client-ts` renewal if the IdP returned one |
| **JWT** | A signed token containing claims and a signature | Verified by `jose` in `AuthGuard` |
| **JWKS** | The identity provider's published public signing keys | Used to verify JWT signatures without a secret key |
| **Issuer (`iss`)** | Which identity provider issued the token | Checked by `jwtVerify` |
| **Audience (`aud`)** | Which API the token is meant for | Staff API expects `bank-case-api`; portal API expects `bank-case-portal-api` |
| **Subject (`sub`)** | Stable identity ID for a person or service | Becomes `request.user.subject` or `request.customer.subject` |
| **Role** | A broad responsibility label | `auditor`, `supervisor`, `case-agent` and others |
| **Permission** | A specific action allowed by a role | `audit:read`, `ticket:read`, `ticket:update` |
| **Scope** | Organisational boundaries | Branch, queue, department, legal entity and country |
| **Step-up** | A fresh or stronger login required for a sensitive action | `max_age: 0`, `auth_time`, `acr` and `step_up_required` |
| **Bearer token** | “Whoever presents this token can use it,” so it must be protected | The API reads it from the `Authorization` header |

---

## 5. Configuration: which application talks to which identity boundary

The repository has two browser applications and two identity boundaries.

| Application | Frontend | Identity provider / realm | Client ID | API audience | Backend guard |
|---|---|---|---|---|---|
| Staff console | `apps/web` on `5173` | `bank-case-dev` | `bank-case-web` | `bank-case-api` | `AuthGuard` |
| Customer portal | `apps/portal` on `5174` | `bank-case-customers-dev` | `bank-case-portal` | `bank-case-portal-api` | `PortalAuthGuard` |

The local values are visible in [docker-compose.yml](../../docker-compose.yml) and the imported Keycloak realms:

- Staff issuer: `http://localhost:8080/realms/bank-case-dev`
- Customer issuer: `http://localhost:8080/realms/bank-case-customers-dev`
- Staff and portal clients are public browser clients.
- Both clients use standard Authorization Code flow with `pkce.code.challenge.method: S256`.
- The browser apps do not have a client secret.

The API fetches JWKS over the Docker network, but validates the public issuer URL that appears in browser-issued tokens. That is why `docker-compose.yml` contains both `OIDC_ISSUER=http://localhost:8080/...` and an internal `OIDC_JWKS_URI=http://keycloak:8080/...`.

### Test-only authentication shortcut

The browser application uses redirects and the Authorization Code flow. The end-to-end test setup temporarily enables Keycloak direct access grants so the test setup can obtain admin tokens quickly:

- [e2e/global-setup.ts](../../e2e/global-setup.ts) uses a password grant for test preparation.
- [e2e/tests/helpers.ts](../../e2e/tests/helpers.ts) drives the real Keycloak login page for browser tests.

Do not confuse the test setup's password grant with the production browser login design. The application login page never collects a password.

---

## 6. `UserManager`: every important function and when it runs

`userManager` is created when the auth module is imported:

```ts
export const userManager = new UserManager({
  authority,
  client_id: clientId,
  redirect_uri: `${window.location.origin}/`,
  post_logout_redirect_uri: `${window.location.origin}/`,
  response_type: 'code',
  scope: 'openid profile',
  userStore: new WebStorageStateStore({ store: window.sessionStorage }),
  automaticSilentRenew: true,
  monitorSession: true
});
```

### Function call matrix

| Situation | Application function | `UserManager` function/event | Result |
|---|---|---|---|
| User clicks **Sign in with SSO** | `signIn()` | `signinRedirect()` | Browser goes to the IdP |
| User needs fresh login for a sensitive action | `reauthenticate()` | `signinRedirect({ max_age: 0 })` | IdP is asked not to rely on an old login |
| IdP redirects back with `code` | `completeSignIn()` | `signinCallback()` | Code is exchanged for tokens and a `User` is stored |
| Page reloads without `code` | `SessionProvider` | `getUser()` | Existing tab session is restored |
| Access token is close to expiry | Library internal `SilentRenewService` | `signinSilent()` internally | Refresh token or iframe renewal is attempted |
| Renewal succeeds | Session event effect | `events.addUserLoaded()` | React receives a new `User` with a fresh token |
| Token expires after failed renewal | Session event effect | `events.addAccessTokenExpired()` | Project calls `signOut()` |
| User clicks **Sign out** | `signOut()` | `signoutRedirect()` | Browser goes to IdP logout |
| React session provider unmounts | Effect cleanup | `events.removeUserLoaded()` and `removeAccessTokenExpired()` | Event subscriptions are removed |

### Functions you may see in a library trace but the application does not call directly

| Library function/service | Why it appears | Is there a direct call in this project? |
|---|---|---|
| `startSilentRenew()` | `UserManager` starts its `SilentRenewService` in the constructor because `automaticSilentRenew` is true | No; constructor behavior |
| `signinSilent()` | `SilentRenewService` calls it when `AccessTokenExpiring` fires | No; library internal |
| `signinSilentCallback()` | Hidden iframe callback completes the silent authorization response | No; library iframe navigator |
| `removeUser()` | `signoutRedirect()` clears the stored `User` before building logout navigation | No; library internal |
| `metadataService` | Reads the authority's OIDC discovery document to find authorize, token, logout and JWKS endpoints | No direct application call |
| `signoutCallback()` | Parses a logout callback when an application chooses to handle one | No; this app returns to the root and discovers no stored user |

The package also exposes popup and resource-owner-password APIs, but this repository does not use them for the browser login. The browser path is redirect-based Authorization Code + PKCE.

### `signinRedirect()` — start a login

The project wraps it:

```ts
export const signIn = (returnTo = currentPath()): Promise<void> =>
  userManager.signinRedirect({
    state: { returnTo } satisfies SignInState
  });
```

Before redirecting, `oidc-client-ts`:

1. Creates a random protocol state ID.
2. Stores the application's custom data, such as `{ returnTo: '/audit' }`.
3. Creates a random PKCE `code_verifier`.
4. Derives an S256 `code_challenge`.
5. Stores the temporary sign-in state in the `stateStore`. This project does **not** pass a `stateStore`, so `oidc-client-ts` uses its default browser `localStorage` store for this short-lived transaction. The separate `userStore` is explicitly configured as `sessionStorage`.
6. Builds the IdP authorization URL.
7. Navigates the browser to the IdP.

The important distinction is:

```text
Application state data:
  { returnTo: '/audit' }

OIDC protocol state in the URL:
  random opaque state ID
```

After the callback, `safeReturnPath()` accepts only a same-site path beginning with one `/` and rejects values such as `//evil.example`. This is why `{ returnTo }` is useful for deep links without becoming an open-redirect vulnerability.

The library's documentation explicitly warns that custom state stored in the `User` object is different from the opaque URL state used to match the callback. [`oidc-client-ts` custom state documentation](https://github.com/authts/oidc-client-ts/blob/main/docs/index.md#custom-state-in-user-object)

`signinRedirect()` returns `Promise<void>` because its successful result is navigation. It does not return the signed-in user.

At the installed library level, the important internal chain is:

```text
UserManager.signinRedirect()
  → OidcClient.createSigninRequest()
  → SigninState.create()
  → stateStore.set(state.id, serialized state)
  → redirect navigator sends the browser to the IdP
```

The protocol `state` sent in the URL is the random `state.id`. The application's `{ returnTo: '/audit' }` is stored inside that transaction record and later becomes `User.state`; it is not the URL's security value.

### `signinCallback()` — finish a login

After login, the IdP returns:

```text
https://console.example/?code=one-time-code&state=random-state-id
```

The project calls:

```ts
const user = await userManager.signinCallback();
```

The library then:

1. Reads `code` and `state` from the URL.
2. Uses the returned state ID to find the temporary state record.
3. Retrieves the stored PKCE verifier.
4. Validates that this callback matches a stored login transaction created for this client.
5. Sends `code` and `code_verifier` to the token endpoint.
6. Receives tokens and expiry data.
7. Builds and stores an OIDC `User`.
8. Returns that `User` to the React session layer.

The installed library's redirect-callback chain is:

```text
UserManager.signinCallback()
  → readSigninResponseState()
  → signinRedirectCallback()
  → _signinEnd()
  → OidcClient.processSigninResponse()
  → _buildUser()
  → storeUser(User)
  → events.load(User)
```

`processSigninResponse()` performs the state lookup/validation and the authorization-code exchange. `_buildUser()` creates the library's `User`, writes it to the configured `userStore`, and raises `UserLoaded`.

This project caches the callback promise:

```ts
let pendingSignIn: Promise<User | null> | null = null;

export const completeSignIn = (): Promise<User | null> =>
  (pendingSignIn ??= userManager
    .signinCallback()
    .then((user) => user ?? null));
```

Why? The authorization code is one-time-use. React StrictMode can run an effect twice in development. Both calls must share the same promise instead of attempting two code redemptions.

### `getUser()` — restore the current tab's session

When the URL does not contain a callback code, `SessionProvider` calls:

```ts
const current = await userManager.getUser();
```

`getUser()` reads the stored `User` from `sessionStorage`. It does not call the API and does not independently prove that the API still accepts the token.

The project checks the local expiry flag:

```ts
setUser(current && !current.expired ? current : null);
```

Then the API call to `/me` performs server-side verification and returns roles and scope.

### `signoutRedirect()` — leave the IdP session

The project wraps it:

```ts
export const signOut = (): Promise<void> =>
  userManager.signoutRedirect();
```

This redirects to the IdP logout endpoint. The IdP owns the central SSO session, so clearing only React state would not be enough. After logout, the IdP returns to `post_logout_redirect_uri`, which is the application root here.

Inside the installed library, `signoutRedirect()` first loads the current user, optionally revokes tokens only when `revokeTokensOnSignout` is configured, removes the local `User` from the configured user store, creates the end-session request, and then redirects. This project does not set `revokeTokensOnSignout`; it relies on local removal plus the IdP end-session request. The IdP logout is still important because it ends the central SSO session and removes or invalidates the IdP-side session.

The internal chain is:

```text
UserManager.signoutRedirect()
  → _signoutStart()
  → load current User
  → removeUser() / storeUser(null)
  → createSignoutRequest()
  → redirect browser to the IdP end-session endpoint
```

### `events.addUserLoaded()` — receive a new user or renewed token

The session provider registers:

```ts
const renewed = (next: User) => setUser(next);
userManager.events.addUserLoaded(renewed);
```

When the library loads a new user after login or silently renews the session, React replaces the old `User`. Future API requests then use the new access token.

### `events.addAccessTokenExpired()` — react to failed renewal

The project registers:

```ts
const expired = () => {
  void signOut();
};

userManager.events.addAccessTokenExpired(expired);
```

If the access token expires and renewal did not succeed, the project signs out instead of repeatedly sending a dead token.

### `events.remove...()` — cleanup

React removes the subscriptions when the session provider unmounts:

```ts
return () => {
  userManager.events.removeUserLoaded(renewed);
  userManager.events.removeAccessTokenExpired(expired);
};
```

Without cleanup, an old component could continue reacting to events or the same event could be handled multiple times.

### `automaticSilentRenew` and `monitorSession`

These are configuration switches, not functions that the application calls directly.

| Setting | What happens |
|---|---|
| `automaticSilentRenew: true` | `oidc-client-ts` starts an internal timer and attempts renewal before expiry |
| `monitorSession: true` | Staff `UserManager` enables IdP session monitoring; the portal currently leaves this off |
| `userStore: sessionStorage` | The OIDC `User` is scoped to one browser tab |
| no explicit `stateStore` | The temporary authorization transaction uses `oidc-client-ts`'s default `localStorage` state store |
| `response_type: 'code'` | The authorization response contains a code, not tokens in the URL |
| `scope: 'openid profile'` | Requests OIDC identity and profile information |

The installed `oidc-client-ts` source uses this renewal decision tree:

```text
User has refresh_token?
  yes → call token endpoint with grant_type=refresh_token
  no  → use silent iframe authorization with prompt=none
```

The actual branch is runtime-dependent on what the identity provider returned. The source code confirms the decision tree; the browser Network panel confirms which branch ran for a particular login.

The internal renewal chain is:

```text
automaticSilentRenew
  → SilentRenewService listens for AccessTokenExpiring
  → UserManager.signinSilent()
     → refresh token grant when User.refresh_token exists
     → otherwise hidden iframe with prompt=none
  → new User is stored
  → UserLoaded event is raised
```

Important implementation detail: the staff app registers `addUserLoaded()` and `addAccessTokenExpired()`. It does **not** register `addUserSignedOut()` or `addUserSessionChanged()`. Therefore, `monitorSession: true` starts the library's session-monitoring machinery, but the current React code does not attach a direct UI reaction to those two monitor events. Token expiry and API 401 handling are the explicit session-ending paths wired by this application.

### What `UserManager` does **not** decide

`UserManager` manages the browser's OIDC protocol transaction. It does not replace the API security boundary:

| Question | Component that answers it |
|---|---|
| Did the browser complete the OIDC redirect and code exchange? | `UserManager.signinCallback()` |
| Is there a locally stored, non-expired OIDC `User`? | `UserManager.getUser()` plus the React expiry check |
| What roles and organisational scope does the API trust? | `AuthGuard` and optional entitlement lookup |
| May this person search audit events or reveal a reference? | `PolicyService` on the API request |
| Should React show `/audit` or a button? | `Require`, `useSession().can()` and feature components |
| What does an IdP SSO cookie mean? | The identity provider's own browser session; it is not read by `AuthGuard` |

---

## 7. React lifecycle: when the functions are called

The application is assembled in [apps/web/src/main.tsx](../../apps/web/src/main.tsx):

```text
StrictMode
  └─ MantineProvider
      └─ QueryClientProvider
          └─ BrowserRouter
              └─ SessionProvider
                  └─ App
```

### `SessionProvider` state machine

```mermaid
stateDiagram-v2
  [*] --> Discovering: component renders
  Discovering --> Callback: URL contains code
  Discovering --> StoredUser: no code; call getUser()
  Callback --> SignedOut: code callback fails or no usable user
  Callback --> LoadingProfile: signinCallback() returns User
  StoredUser --> SignedOut: no user or expired
  StoredUser --> LoadingProfile: valid User found
  LoadingProfile --> ProfileError: GET /me fails
  LoadingProfile --> Ready: GET /me succeeds
  Ready --> Ready: addUserLoaded() after renewal
  Ready --> StepUpPrompt: API emits step_up_required
  StepUpPrompt --> Callback: reauthenticate(max_age=0), then IdP returns code
  Ready --> SignedOut: expiry, 401 or sign out
```

### First `useEffect`: discover the session

The first effect in [session-provider.tsx](../../apps/web/src/session/session-provider.tsx) runs after the initial render:

```ts
const returningFromSignIn = window.location.search.includes('code=');
const current = returningFromSignIn
  ? await completeSignIn()
  : await userManager.getUser();

setUser(current && !current.expired ? current : null);
if (returningFromSignIn) navigate(safeReturnPath(current), { replace: true });
setReady(true);
```

It performs asynchronous work after React renders. It should not run during the component render body because rendering may happen multiple times.

The detection is intentionally simple but important to understand: the current code checks only whether the URL contains `code=`. A successful authorization-code callback enters `completeSignIn()`. An IdP error response containing only `?error=...&state=...` does **not** enter `signinCallback()` in this implementation; it falls through to `getUser()`, so the app normally remains signed out without parsing the provider's detailed error. That is a current behavior/gap, not a hidden cookie login.

### Second `useEffect`: register external event listeners

The second effect registers `UserManager` events and the browser's `step-up-required` event. Its cleanup removes them.

With an empty dependency array, it runs once per mounted component instance in production. React StrictMode may intentionally mount, clean up and mount again in development; correct cleanup makes this safe.

### `useMemo`: package the session context

`useMemo()` creates the context value containing `user`, `ready`, `profile`, roles, `can()`, error state, `stepUpRequired` and `dismissStepUp`. It recalculates when those dependencies change.

It does not log the user in. It prevents a new context object from being created on every unrelated render, which avoids unnecessary re-renders of components using `useSession()`.

### `useState`: hold session state

`useState()` stores values such as:

```text
user
ready
error
stepUpRequired
```

When `setUser()` runs after callback completion or silent renewal, React renders again with the new user.

---

## 8. Login scenarios: every important path

### Scenario A: first login with no existing IdP session

```text
1. App loads.
2. getUser() finds no tab session.
3. LoginPage appears.
4. User clicks Sign in with SSO.
5. signinRedirect() creates state and PKCE data.
6. Browser goes to the IdP.
7. IdP has no SSO session, so it shows its login page.
8. User enters their email/username.
9. User enters their password.
10. User completes MFA if the IdP requires it.
11. IdP validates the credentials and authentication policy.
12. IdP may create its own SSO/session cookies after success.
13. IdP returns code + state.
14. signinCallback() validates state and completes the PKCE exchange.
15. User is stored in sessionStorage.
16. React calls /me.
17. API verifies the access token and returns profile/scope.
18. App renders the requested route or home route.
```

### Scenario B: reload in the same tab

```text
1. App loads.
2. URL does not contain code.
3. getUser() reads the existing User from sessionStorage.
4. If User.expired is true, app treats the session as signed out.
5. If valid, React calls /me again.
6. API verifies the access token again.
7. Protected UI renders.
```

`getUser()` restores browser state. It does not bypass API verification.

### Scenario C: new tab while the IdP SSO cookie is still valid

```text
1. New tab starts with empty sessionStorage.
2. getUser() returns null.
3. Login page appears.
4. User clicks Sign in.
5. signinRedirect() sends the new tab to the IdP.
6. Browser sends the IdP's cookie to the IdP when applicable.
7. IdP recognises the existing SSO session and may skip the password form.
8. IdP still returns a new authorization code for the new tab.
9. New tab performs its own PKCE exchange.
10. New tab receives and stores its own User object.
```

The cookie can make the IdP login feel automatic. It does not share the first tab's `sessionStorage` or access token.

### Scenario D: callback fails, an IdP error is returned, or the code is reused

Possible causes:

- user refreshes a callback URL after the code was already redeemed;
- state record is missing or stale;
- PKCE verifier does not match;
- identity provider returns an error;
- redirect URI is not registered correctly;
- browser blocks a required storage or cookie operation.

For a callback that contains `code=` but fails during state validation or token exchange, the session effect catches the error and displays:

```text
Sign-in could not be completed. Please try again.
```

The cached `completeSignIn()` promise prevents a second React effect from causing a second redemption attempt during the same callback.

For an IdP response that contains only `error=` and no `code=`, the current `SessionProvider` does not call `signinCallback()`. It calls `getUser()` instead and usually returns to the signed-out screen. If the application needs a provider-specific message such as `login_required` or `access_denied`, the callback detector should explicitly handle `error` parameters too.

### Scenario E: silent renewal using a refresh token

When the stored `User` contains a refresh token:

```text
1. oidc-client-ts notices the access token is close to expiry.
2. Internal signinSilent() chooses the refresh-token path.
3. Browser calls the IdP token endpoint.
4. IdP validates the refresh token.
5. IdP returns a new access token and expiry.
6. oidc-client-ts stores a new User.
7. addUserLoaded() updates React state.
8. Future API calls use the new access token.
```

The browser does not need to show the login screen again in this path.

### Scenario F: silent renewal using an iframe

If no refresh token is available, the installed library can use an iframe with `prompt=none`:

```text
1. oidc-client-ts opens a hidden IdP authorization request.
2. The request asks for prompt=none.
3. The IdP checks its existing browser session.
4. If the IdP session cookie is valid, it returns a new code silently.
5. The library exchanges the code and stores a new User.
6. If the IdP session is unavailable or third-party cookies are blocked, renewal can fail.
```

This is why browser cookie policy can affect silent iframe renewal even though the API itself uses Bearer headers.

### Scenario G: renewal fails and the token expires

```text
1. AccessTokenExpiring event occurs internally.
2. signinSilent() fails.
3. Token reaches expiry.
4. addAccessTokenExpired() runs.
5. Project calls signoutRedirect().
6. User returns to the login page.
```

### Scenario H: API returns 401

The API client handles 401 centrally:

```text
API returns 401
  → api.ts calls signOut()
  → current browser session leaves the protected area
  → user signs in again
```

The API may return 401 for missing, malformed, expired, wrongly issued, revoked or otherwise unacceptable authentication.

### Scenario I: user signs out deliberately

```text
User clicks Sign out
  → signOut()
  → userManager.signoutRedirect()
  → IdP logout endpoint
  → post_logout_redirect_uri
  → app discovers no usable User
  → LoginPage
```

### Scenario J: a sensitive action needs step-up

Example: a supervisor tries to reveal customer references or export sensitive data.

```mermaid
sequenceDiagram
  actor User as Supervisor
  participant UI as Case screen
  participant API as NestJS API
  participant Policy as PolicyService
  participant IdP as Identity provider
  participant UM as UserManager

  User->>UI: Clicks sensitive action
  UI->>API: POST /sensitive-action with Bearer token
  API->>Policy: assertStepUp(user, action)
  Policy-->>API: Rejects with 403 step_up_required
  API-->>UI: { code: "step_up_required" }
  UI->>UI: api.ts dispatches browser event
  UI-->>User: Shows "Please confirm it is you"
  User->>UI: Clicks Sign in again
  UI->>UM: signinRedirect({ max_age: 0 })
  UM->>IdP: Browser redirect with max_age=0
  IdP-->>User: Fresh authentication according to IdP policy
  IdP-->>UM: Browser returns with new authorization code
  UM-->>UI: New User with fresh auth_time/acr
  User->>UI: Repeats the action
  UI->>API: POST /sensitive-action with new token
  API->>Policy: Checks fresh auth_time/acr
  Policy-->>API: Allows if the step-up is sufficient
  API-->>UI: Success, recorded in audit trail
```

The original sensitive request is not automatically replayed. The user repeats it with the new token, avoiding accidental duplicate side effects.

### Scenario K: someone calls the API without the frontend

```text
Request has no Authorization header
  → AuthGuard throws 401

Request has Authorization: Bearer not-a-jwt
  → jwtVerify fails
  → AuthGuard throws 401

Request has a valid token but lacks permission
  → AuthGuard succeeds
  → PolicyService throws 403
```

This proves why frontend buttons are not the security boundary.

---

## 9. What is stored where: cookies, storage and tokens

Cookies matter, but they are one part of the design:

| Item | Stored/handled by | Used for | Is it the API credential here? |
|---|---|---|---|
| IdP SSO/authentication cookie | Browser + Keycloak/bank IdP | Remembering the IdP login across redirects/tabs | No |
| OIDC state record | `oidc-client-ts` default `localStorage` state store | Matching login/logout callbacks; holding the login PKCE verifier and `{ returnTo }` | No |
| OIDC `User` | Browser `sessionStorage` | Keeping the current tab's tokens and profile | No, it is the browser session container |
| Access token | Inside the OIDC `User` | Sent to the API as a Bearer header | Yes |
| ID token | Inside the OIDC `User` | Describes the client login/identity | No; do not use it as the API access token |
| Refresh token, if issued | Inside the OIDC `User` | Silent access-token renewal | No; it is sent to the IdP token endpoint |
| `Authorization` header | Each frontend API request | Presents the access token to NestJS | Yes |
| Server `UserContext` | Per API request | Trusted identity representation for backend code | It is derived from the verified token |

The transaction record is temporary and keyed by the random protocol state. Because the default state store is `localStorage`, it is same-origin storage shared by tabs; the authenticated `User` is a separate `sessionStorage` record and remains tab-scoped. Do not confuse “where the login transaction is kept” with “where the current signed-in user is kept.”

With the current library defaults, the keys look conceptually like this (the authority contains the local IdP URL):

```text
sessionStorage: oidc.user:<authority>:<client_id>
localStorage:   oidc.<random-state-id>      # while a login/logout transaction is active
```

The current frontend code contains no `document.cookie` authentication logic. The current backend guards require Bearer headers. `main.ts` sets CORS `credentials: true`, but that only permits credentialed cross-origin requests when a client explicitly uses them; it does not make the API guard read cookies. The frontend fetch helpers do not set `credentials: 'include'`, and the guards still require `Authorization: Bearer ...`.

A future backend-for-frontend design could use HTTP-only application cookies, but that is optional and not implemented here ([production-readiness.md](../operations/production-readiness.md)).

### How to prove the layers in DevTools

Use a local development stack only. Never copy real production tokens or cookies into chat or tickets.

1. Open DevTools → **Application/Storage**.
2. Check **Cookies** for the Keycloak origin, such as `http://localhost:8080`.
3. Check **Session Storage** for the staff origin, such as `http://localhost:5173`; this contains the OIDC `User` record.
4. Check **Local Storage** for the `oidc.`-prefixed temporary transaction; it contains the protocol state record and PKCE verifier while a redirect is in progress.
5. In **Network**, inspect the authorization request: it contains `state` and `code_challenge`.
6. Inspect the callback: it contains `code` and `state`, not the access token.
7. Inspect the token request/response: this is where tokens are exchanged.
8. Inspect `GET http://localhost:3000/v1/me`: it should contain `Authorization: Bearer ...`.
9. Remove the Bearer header in a local test request while leaving the IdP cookie untouched. The API should return 401 because the API guard requires the Bearer token.

The exact IdP cookie names and attributes are runtime-dependent. Keycloak documents its sensitive cookie names and warns that applications should not rely on internal cookie formats. [Keycloak logging and cookie documentation](https://www.keycloak.org/server/logging)

---

## 10. Backend authentication: `AuthGuard` line by line

Every staff controller protected by `@UseGuards(AuthGuard)` enters [auth.guard.ts](../../apps/api/src/auth/auth.guard.ts) before its controller method.

### Step 1: read the Bearer header

```ts
const authorization = request.headers.authorization;
if (!authorization?.startsWith('Bearer ')) {
  throw new UnauthorizedException('Missing bearer access token');
}
```

This is why a cookie by itself cannot authenticate a staff API request in the current design.

### Step 2: verify the signed JWT with JWKS

```ts
const { payload } = await jwtVerify(
  authorization.slice(7),
  this.jwks,
  {
    issuer: this.issuer,
    audience: this.audience,
    algorithms: ['RS256', 'ES256', 'PS256']
  }
);
```

The API uses the identity provider's public key, not a private signing secret:

```text
IdP signs JWT with private key
  → publishes matching public key through JWKS
  → API downloads and caches public key by kid
  → API verifies signature locally
```

The guard checks:

- signature;
- allowed asymmetric algorithm;
- issuer;
- audience;
- expiry;
- token structure.

If any of these fail, the guard returns a generic 401.

### Step 3: optional allowed-client check

When `AUTH_ALLOWED_CLIENTS` is configured, [token-checks.ts](../../apps/api/src/auth/token-checks.ts) checks `azp` or `client_id`. In local development it allows `bank-case-web` and `intake-gateway`.

This prevents a valid token issued to an unexpected application from being accepted by the API.

### Step 4: optional live revocation/introspection

When `AUTH_INTROSPECTION_URL` is configured, the API asks the IdP whether the token is still active. The result is cached locally and in Redis when `REDIS_URL` is configured. In local Docker configuration:

```text
AUTH_INTROSPECTION_CACHE_SECONDS=5
AUTH_INTROSPECTION_FAIL_OPEN is not true
```

So the local setup checks revocation within the configured cache window and fails closed if introspection is unavailable.

JWT signature verification answers “was this token issued and unmodified?” Introspection answers “does the IdP still consider this token active?” They are different checks.

### Step 5: optional central entitlements

When `ENTITLEMENT_URL` is configured, the guard can load current roles, queues, branch, department, legal entity and country from a central entitlement service. The result is cached locally and in Redis when configured, so entitlement changes apply across replicas before the next login while remaining bounded by the TTL.

If the entitlement service is unavailable, the default behavior is fail closed unless explicitly configured otherwise.

### Step 6: build `UserContext`

The guard filters raw claims into the backend type in [user-context.ts](../../apps/api/src/auth/user-context.ts):

```ts
{
  subject,
  roles,
  branch,
  queues,
  department,
  legalEntity,
  country,
  serviceIdentity,
  tokenId,
  tokenExpiresAt,
  authTime,
  acr
}
```

Normal staff users must have roles and required organisational claims. Dedicated service identities are allowed to omit human organisational claims and are marked with `serviceIdentity`.

### Step 7: continue to the controller

Only after all guard checks pass does NestJS call the controller. The controller receives `request.user` as the trusted identity object.

---

## 11. `/me`: what it does and what it does not do

The browser calls:

```text
GET /v1/me
Authorization: Bearer <access_token>
```

The controller is protected by `AuthGuard`. It records the identity in the staff directory for display names and returns the normalised profile.

The response can contain:

```ts
{
  subject,
  roles,
  branch,
  queues,
  department,
  legalEntity,
  country,
  displayName,
  username,
  email
}
```

`/me` is useful profile information. It is not a permission shortcut. Editing the response in the browser cannot change what the API accepts because every later API request runs through the guard and policy layer again.

The directory is also not an authentication system. It converts subject IDs into friendly names; it does not decide whether a person may access a ticket.

---

## 12. Authorization: role, permission and scope

Authentication succeeds first. Then `PolicyService` makes the business decision.

### Role to permission example

The backend permission table includes:

```text
auditor:
  ticket:read
  audit:read
  dashboard:read

supervisor:
  ticket:create, ticket:read, ticket:update,
  ticket:assign, ticket:approve, ticket:reveal,
  ticket:hold, dashboard:read, ...

administrator:
  configuration:write
```

An administrator is not automatically a case worker. The policy intentionally separates configuration authority from ticket-content authority.

### Scope checks

For ticket access, policy can check:

- legal entity;
- country;
- queue;
- branch;
- ownership or assignment;
- sensitivity;
- requested permission;
- maker-checker rules;
- step-up freshness.

The result is normally:

```text
401 → authentication proof was missing or unacceptable
403 → identity is valid but policy rejected the action
404 → resource is absent or deliberately not revealed
409 → valid request conflicts with current state
```

---

## 13. Detailed Audit access scenario

This is the concrete protected-service example: an auditor opens the Audit screen and searches events.

```mermaid
sequenceDiagram
  actor Person as Staff member
  participant UI as React console
  participant API as NestJS API
  participant Guard as AuthGuard
  participant Policy as PolicyService
  participant Audit as AuditController
  participant DB as PostgreSQL

  Person->>UI: Clicks Audit
  UI->>UI: Require(viewAudit) checks loaded roles
  alt Has auditor role
    UI->>UI: Renders /audit and lazy-loads AuditPage
    UI->>API: GET /v1/audit/chain-status
    API->>Guard: Verify Bearer token
    Guard-->>API: request.user = UserContext
    API->>Policy: assertPermission(user, audit:read)
    Policy-->>API: Allow
    API->>Audit: chainStatus()
    Audit->>DB: Read verification and external anchor status
    DB-->>Audit: Integrity status
    Audit-->>API: Chain status
    API-->>UI: Render integrity card
    Person->>UI: Adds filters and clicks Search
    UI->>API: GET /v1/audit/events?...filters
    API->>Guard: Verify Bearer token again
    Guard-->>API: request.user = UserContext
    API->>Policy: assertPermission(user, audit:read)
    Policy-->>API: Allow
    API->>Audit: search(filters)
    Audit->>DB: Filter by entity, country and queues
    DB-->>Audit: In-scope events
    Audit->>DB: Write audit.searched event
    Audit-->>API: Events with hashes and minimized metadata
    API-->>UI: Results
  else Does not have auditor role
    UI->>UI: Require rejects viewAudit
    UI-->>Person: NoAccessPage
    Note over UI,API: Normal UI path makes no audit request
  end
```

### Audit endpoint decision table

The Audit screen is not one API call. Each operation starts a new HTTP request, so each one runs through `AuthGuard` again:

| User action | Frontend request | Backend checks after authentication | Audit side effect |
|---|---|---|---|
| Open the Audit screen | `GET /v1/audit/chain-status` | `audit:read` | Reads integrity status; no new search event |
| Verify recent or full chain | `POST /v1/audit/verify` | `audit:read` | Writes `audit.verification_run` |
| Search events | `GET /v1/audit/events?...` | `audit:read`, then legal entity + country + queue SQL scope; restricted ticket events are allowed for auditors | Writes `audit.searched` |
| Open a ticket's Audit tab | `GET /v1/audit/tickets/:ticketId` | `audit:read`, then `assertTicketAccess(..., 'ticket:read')` | On a successful existing-ticket request, writes `audit.report_viewed` |
| Export a ticket's audit trail | `GET /v1/audit/tickets/:ticketId/export` | `audit:read`, step-up freshness/strength, then ticket access | On a successful existing-ticket request, writes `audit.exported` |

The controller also returns an empty ticket report when the ticket ID is not found. That avoids turning an audit-report request into a resource-existence oracle. A valid identity is still not enough: the caller needs the permission and the correct organisational scope.

There are two independent gates:

1. `viewAudit` in the frontend decides whether to show the menu and screen.
2. `audit:read` in the backend decides whether the request is allowed.

Auditors can read restricted-ticket audit history but cannot change ticket content. The search itself is recorded as `audit.searched`. If a caller bypasses the UI and sends a valid token without `audit:read`, the backend returns 403.

---

## 14. Customer portal flow

The customer portal uses the same broad OIDC pattern:

```mermaid
sequenceDiagram
  actor Customer
  participant Portal as apps/portal
  participant Browser as Browser navigation
  participant IdP as Customer IdP realm
  participant API as NestJS API
  participant Guard as PortalAuthGuard

  Customer->>Portal: Opens portal
  Portal->>Portal: usePortalSession() checks URL and sessionStorage
  Customer->>Portal: Clicks Sign in
  Portal->>Portal: userManager.signinRedirect()
  Portal->>Browser: Navigate to the IdP authorize URL
  Browser->>IdP: GET /authorize
  IdP-->>Browser: Redirect back with code + state
  Browser->>Portal: Callback URL
  Portal->>IdP: Token request with code + PKCE verifier
  IdP-->>Portal: User with access token
  Portal->>API: GET /portal/requests with Bearer token
  API->>Guard: Verify customer issuer, audience and signature
  Guard-->>API: request.customer.subject
  API-->>Portal: Only this customer's requests
```

Differences from the staff console:

| Staff console | Customer portal |
|---|---|
| `SessionProvider` | `usePortalSession()` |
| Staff issuer and audience | Customer issuer and audience |
| Calls `/me` for roles and scope | No `/me`; one customer identity boundary |
| `AuthGuard` builds `UserContext` | `PortalAuthGuard` builds `{ subject }` |
| Role, queue, entity and sensitivity policy | Queries are keyed to the customer's subject |
| Step-up and staff audit controls | Customer request ownership and portal controls |

The portal's `UserManager` call pattern is smaller:

| Portal situation | Code path | `UserManager` call/event |
|---|---|---|
| Customer clicks Sign in | `apps/portal/src/auth.ts:signIn()` | `signinRedirect()` with no custom `returnTo` state |
| IdP redirects to the portal root with `code` | `completeSignIn()` from `usePortalSession()` | `signinCallback()`; the cached promise prevents duplicate code redemption |
| Portal reloads without `code` | `usePortalSession()` | `getUser()` from tab-scoped `sessionStorage` |
| Access token is renewed | second portal `useEffect` | `events.addUserLoaded()` replaces React state |
| Renewal fails and token expires | second portal `useEffect` | `events.addAccessTokenExpired()` calls `signOut()` |
| Customer clicks Sign out | `apps/portal/src/auth.ts:signOut()` | `signoutRedirect()` |

The portal does not configure `monitorSession: true`, does not expose the staff step-up event, and has the same current `code=`-only callback detection described in Scenario D.

The secure upload-link page is a separate credential path. It uses an expiring `X-Upload-Token` header and does not create a portal login session.

### Authentication paths that do not call `UserManager`

Not every caller is a human using a React login screen. These paths are intentionally separate:

| Caller | Credential path | What the API does |
|---|---|---|
| Intake adapter or simulator | Keycloak client-credentials grant for `intake-gateway`, then `Authorization: Bearer <service token>` | `AuthGuard` verifies the token, marks `serviceIdentity: true`, and policy permits only `intake:create` |
| External integration, scanner or notification provider | Service-account access token with its dedicated service role | `AuthGuard` accepts the role only when the client is allowed; policy permits only that integration capability |
| Built-in NestJS workers | No HTTP token; worker constructs a narrow internal `UserContext`, such as `system:attachment-scanner` | The service method receives an explicit machine identity and records that actor in audit events |
| Secure upload-link holder | HMAC-backed, expiring token from the URL fragment; frontend sends it as `X-Upload-Token` | Upload routes do not use `AuthGuard`; the link is resolved, checked for expiry/revocation/request status and limited to document upload |

In the local Docker configuration, `AUTH_ALLOWED_CLIENTS` explicitly contains `bank-case-web,intake-gateway`. The other service roles exist in the backend and tests, but a deployed machine client must also be placed on the allowed-client list before its token is accepted.

The important consequence is that `userManager` is a **browser human-session helper**, not a universal authentication mechanism. Machine callers and upload links must not be forced through the React login flow, and a human OIDC token must not automatically gain a machine role.

For the local service-token example, see [simulate-intake.mjs](../../apps/api/scripts/simulate-intake.mjs). For the separate upload-link implementation, see [uploads.controller.ts](../../apps/api/src/uploads/uploads.controller.ts) and [upload-link-token.ts](../../apps/api/src/tickets/upload-link-token.ts).

---

## 15. Failure map and debugging order

| Failure | Layer | Result |
|---|---|---|
| Missing authority/client ID | Frontend configuration | App fails during auth setup |
| IdP unavailable | Redirect | Login cannot start or finish |
| Invalid/reused callback code | `signinCallback()` | Login error |
| State does not match | OIDC library | Callback rejected |
| PKCE verifier does not match | IdP token endpoint | Code exchange rejected |
| No stored User or User expired | `getUser()` / session layer | Login page |
| Bad signature/issuer/audience/expiry | `AuthGuard` | 401 |
| Revoked token | Introspection | 401 |
| Entitlements unavailable | Entitlement check | Usually 401, fail closed |
| Missing permission | `PolicyService` | 403 |
| Sensitive action too old | Step-up policy | 403 with `step_up_required` |
| Ticket outside scope | Ticket policy | 403 or deliberately hidden 404 |

Use this debugging order:

1. Identify the application: staff console or portal.
2. Check the authority, client ID and redirect URI.
3. Check whether the callback contains `code` and `state`.
4. Check the token endpoint exchange.
5. Check the browser's `sessionStorage` for the OIDC user.
6. Check the API request for `Authorization: Bearer ...`.
7. Check whether the API response is 401 or 403.
8. For 401, inspect token validation and configuration.
9. For 403, inspect permission, scope, sensitivity or step-up.
10. Never paste live tokens, refresh tokens or cookies into a bug report.

---

## 16. What the tests prove

The repository contains focused authentication tests:

| Test | What it proves |
|---|---|
| `auth.guard.spec.ts` | Invalid and expired tokens are rejected; valid claims become `UserContext`; service identities work |
| `auth-hardening.spec.ts` | Symmetric algorithms are rejected; allowed clients, revocation and entitlements are enforced; step-up behavior is correct |
| `security.policy.spec.ts` | Queue, branch, sensitivity, role and maker-checker policy works |
| `unauthenticated.e2e-spec.ts` | `/me` rejects missing and malformed Bearer tokens |
| `e2e/tests/staff.spec.ts` | Real browser login through Keycloak, deep-link return, roles and Audit screen work |
| `e2e/tests/portal.spec.ts` | Real customer portal login and customer-owned request behavior work |

The focused API authentication suites currently pass: **3 suites, 17 tests**.

---

## 17. Code-reading path for learning the implementation

Follow these arrows in order:

```text
LoginPage
  → signIn()
  → userManager.signinRedirect()
  → temporary state + PKCE verifier in default localStorage stateStore
  → identity provider login
  → completeSignIn()
  → userManager.signinCallback()
  → User stored in configured sessionStorage userStore
  → SessionProvider setUser()
  → getCurrentUser(user)
  → api.ts Authorization header
  → AuthGuard.canActivate()
  → jwtVerify() + JWKS
  → UserContext
  → /me
  → roles/capabilities in React
  → PolicyService for each real action
  → controller/service/database/audit trail
```

At every arrow ask:

1. What data is being passed?
2. Who created that data?
3. Who is allowed to trust it?
4. What new validation happens before it is used?
5. What happens if it is missing or invalid?

That is the most useful way to learn authentication code: do not memorise names alone; trace the data and the trust decision.

---

## 18. Interview-ready answers

### 30-second answer

> The browser uses OIDC Authorization Code flow with PKCE. It redirects to the identity provider, so the application never handles the password. `oidc-client-ts` creates state and a PKCE verifier, receives a one-time authorization code, exchanges it for tokens and stores the OIDC user in tab-scoped `sessionStorage`. API calls send the access token as a Bearer header. The NestJS `AuthGuard` independently verifies the JWT with the IdP's JWKS and checks issuer, audience, expiry and optional revocation/client/entitlement rules. It creates a typed `UserContext`, and `PolicyService` then applies role, permission, organisational scope, sensitivity, maker-checker and step-up rules.

### Why is the password not in the React application?

> The browser redirects to the identity provider. The IdP owns the credential, MFA and SSO session. The React application receives a code, not the password, and exchanges the code using PKCE.

### Why do cookies exist if the API uses Bearer tokens?

> The IdP may use cookies for its own SSO session. They let Keycloak recognise a previously authenticated browser during a later redirect. This application still stores its OIDC user in sessionStorage and sends the API access token in an Authorization header. The API guard does not use the IdP cookie as its credential.

### Why do we need both state and PKCE?

> State connects the callback to the authorization request and protects the login transaction from being mixed with another request. PKCE proves that the browser completing the code exchange possesses the verifier created when the request started. They solve related but different problems.

### Why does the API verify the token if the browser already logged in?

> The browser is controlled by the caller. The caller can change React state or construct requests manually. The API must verify the token and enforce authorization independently.

### What is the difference between 401 and 403?

> 401 means the API could not accept the authentication proof. 403 means the API accepted the identity but policy does not allow the requested action.

### Why is `/me` not the security boundary?

> `/me` is a profile response used to render the UI. The API guard independently verifies every protected request, and policy checks the requested operation again.

### Why is `completeSignIn()` cached?

> The authorization code can be redeemed only once. React StrictMode can run an effect twice in development, so the wrapper caches one promise and shares it with both callers.

### What happens if a token expires during work?

> `oidc-client-ts` tries silent renewal. If it succeeds, `addUserLoaded()` replaces the stored user with a fresh token. If renewal fails and the token expires, `addAccessTokenExpired()` signs the user out. A 401 from the API also signs the user out.

---

## 19. Further reading: clean links for building this yourself

Read these in order when you want to go beyond this project.

### Start with the protocol

1. [OAuth 2.0 Authorization Framework — RFC 6749](https://www.rfc-editor.org/rfc/rfc6749) — the base vocabulary: client, authorization server, resource server, authorization code, access token and refresh token.
2. [OpenID Connect Core 1.0](https://openid.net/specs/openid-connect-core-1_0.html) — authentication and ID tokens built on top of OAuth 2.0.
3. [OpenID Connect Discovery 1.0](https://openid.net/specs/openid-connect-discovery-1_0.html) — how the client discovers authorization, token, logout and key endpoints from the issuer.
4. [Proof Key for Code Exchange — RFC 7636](https://www.rfc-editor.org/rfc/rfc7636) — why `code_verifier` and `code_challenge` protect the authorization-code exchange.
5. [OAuth 2.0 Security Best Current Practice — RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html) — modern security guidance for OAuth applications.

### Then learn tokens and API verification

1. [JSON Web Token — RFC 7519](https://www.rfc-editor.org/rfc/rfc7519) — JWT structure, claims and compact serialization.
2. [JSON Web Key — RFC 7517](https://www.rfc-editor.org/rfc/rfc7517) — the public-key format used by JWKS endpoints.
3. [JSON Web Signature — RFC 7515](https://www.rfc-editor.org/rfc/rfc7515) — how signatures protect JWT contents from modification.
4. [OAuth 2.0 Bearer Token Usage — RFC 6750](https://www.rfc-editor.org/rfc/rfc6750) — why the API receives `Authorization: Bearer <access_token>`.
5. [OAuth 2.0 Token Introspection — RFC 7662](https://www.rfc-editor.org/rfc/rfc7662) — how an API can ask the authorization server whether a token is active.

### Study the library and identity provider used here

1. [`oidc-client-ts` documentation](https://github.com/authts/oidc-client-ts/blob/main/docs/index.md) — `UserManager`, redirect login, silent renewal, events and custom state.
2. [`oidc-client-ts` `UserManagerSettings`](https://github.com/authts/oidc-client-ts/blob/main/src/UserManagerSettings.ts) — `userStore`, `automaticSilentRenew`, `monitorSession`, silent callbacks and sign-out settings.
3. [`oidc-client-ts` source](https://github.com/authts/oidc-client-ts/tree/main/src) — use this when you want to trace what a public method does internally.
4. [Keycloak: securing applications and services with OpenID Connect](https://www.keycloak.org/securing-apps/oidc-layers) — authorization code, access token, refresh token and ID token in Keycloak.
5. [Keycloak supported specifications](https://www.keycloak.org/securing-apps/specifications) — useful when checking which OIDC/OAuth capability Keycloak supports.

### Refresh the React and NestJS fundamentals

1. [React `useEffect`](https://react.dev/reference/react/useEffect) — effects, dependencies, cleanup and Strict Mode behavior.
2. [React `useMemo`](https://react.dev/reference/react/useMemo) — memoising a calculated value such as the session context object.
3. [NestJS guards](https://docs.nestjs.com/guards) — `CanActivate`, `ExecutionContext` and `@UseGuards()`.
4. [NestJS authorization](https://docs.nestjs.com/security/authorization) — roles and permission checks after authentication.
5. [MDN `sessionStorage`](https://developer.mozilla.org/en-US/docs/Web/API/Window/sessionStorage) — why the OIDC `User` is scoped to a browser tab.
6. [MDN `localStorage`](https://developer.mozilla.org/en-US/docs/Web/API/Window/localStorage) — why the default OIDC transaction state can survive a page reload and be shared by same-origin tabs.
7. [MDN HTTP cookies](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Cookies) — what cookies are and how they differ from Bearer headers.

Next: [Frontend session](frontend-session.md) · [Backend guard](backend-guard.md) · [Token hardening](token-hardening.md) · [Authorization policy](authorization-policy.md)
