# Episode 3: The Backend Fortress, Authorization Policies, and Step-Up
*A Focused Deep Dive: How the API Verifies Tokens Without Databases, Enforces Banking Rules, and Stops the Coffee-Break Attack*

---

## The Hook: How Does the API Trust a Token?
When an HTTP request arrives at the NestJS backend carrying `Authorization: Bearer <token>`, how does the server know the token is genuine without calling Keycloak every millisecond? 
And once verified, how does it decide which tickets an employee can touch?
This episode breaks down the stateless backend guard, the authorization policy engine, and Step-Up authentication.

---

## 1. The Stateless Backend Guard (`apps/api/src/auth/auth.guard.ts`)

The backend API is **100% stateless**. It has no user sessions stored in PostgreSQL or Redis.

On every incoming request:
1. **Bearer Extraction:** Validates that `request.headers.authorization` starts with `Bearer `.
2. **JWKS Verification (Remote Public Keys):**
   * Uses `jose.createRemoteJWKSet` pointed at Keycloak’s `/certs` endpoint.
   * Keycloak signs tokens using its **private key**. The API validates the signature using Keycloak's **public key**.
   * The API caches these public keys in memory, meaning signature verification takes **less than 1 millisecond** with zero network round-trips!
3. **Algorithm Allow-list Defense:**
   * The guard explicitly allows only asymmetric algorithms:
     `algorithms: ["RS256", "ES256", "PS256"]`
   * *The Attack it Stops:* In a classic "Algorithm Confusion" attack, a hacker crafts a counterfeit JWT with `"alg": "none"` or symmetric `"alg": "HS256"`. Our guard strictly rejects any algorithm outside the allow-list.
4. **Issuer and Audience Verification:**
   * `iss === process.env.OIDC_ISSUER`: Ensures the token came from our trusted Keycloak realm.
   * `aud === process.env.OIDC_AUDIENCE`: Ensures the token was minted specifically for `bank-case-api`. A token meant for a different app is rejected.
5. **Real-time Revocation Check (`assertTokenActive`):**
   * A pure JWT is valid until its expiration timestamp (`exp`). But what if an employee is fired right now?
   * If configured with `AUTH_INTROSPECTION_URL`, the guard queries Keycloak's RFC 7662 introspection endpoint (cached in an in-memory TTL cache for 30 seconds). Terminated users are locked out within 30 seconds.

---

## 2. Constructing the Trusted `UserContext`

Once verified, the guard converts JWT claims into a strongly-typed `UserContext` object and attaches it to `request.user`:

```typescript
export interface UserContext {
  subject: string;         // Unique user ID (sub claim)
  roles: CaseRole[];       // ['case-agent', 'supervisor', etc.]
  branch: string;          // e.g. 'BLR-01'
  queues: string[];        // e.g. ['customer-support', 'payments']
  department: string;      // e.g. 'operations'
  legalEntity: string;     // e.g. 'BANK-IN'
  country: string;         // e.g. 'IN'
  authTime?: number;       // Exact second password was typed
  tokenId?: string;        // Unique JWT ID (jti) for audit logs
}
```

Display attributes like `name` and `email` are stored in the staff directory for colleagues to see, but **never used for authorization decisions**.

---

## 3. The Authorization Engine (`apps/api/src/auth/policy.service.ts`)

Authentication proves *who* the caller is. **Authorization** decides whether that caller may perform a specific action on a specific ticket.

`PolicyService.assertTicketAccess()` enforces a 5-step gate:

```
Step 1: Role Permissions (RBAC)
   ↓
Step 2: Multi-Tenant Boundary (Legal Entity & Country)
   ↓
Step 3: Organizational Scope (Branch, Queues, Case Ownership)
   ↓
Step 4: Data Sensitivity (Restricted tickets)
   ↓
Step 5: Maker-Checker (Dual Authorization)
```

### 1. Role-Based Permissions (RBAC)
* **`case-agent`**: `ticket:create`, `ticket:read`, `ticket:update`
* **`supervisor`**: All agent permissions + `ticket:assign`, `ticket:approve`, `ticket:reveal`, `ticket:hold`, `sla:reconcile`, `dashboard:read`
* **`auditor`**: Read-only access to tickets, audit logs, and compliance dashboards
* **`administrator`**: System configuration only (forbidden from viewing individual case tickets by design!)

### 2. Multi-Tenant Legal Entity & Country Boundary
A bank agent in India (`BANK-IN` / `IN`) is strictly blocked from seeing tickets belonging to the UK branch (`BANK-UK` / `GB`), even if they have the same role.

### 3. Queue and Branch Scope
* Agents can only see tickets that belong to their assigned queues (`queues.includes(ticket.queue)`).
* In addition, agents can only see tickets from their own physical branch (`branch === ticket.branch_code`), UNLESS they created the ticket or are assigned to it.
* Supervisors and auditors have broader queue-wide access to monitor all branches.

### 4. Data Sensitivity Check
Cases marked as `sensitivity: "restricted"` (e.g. VIP fraud cases or internal investigations) can only be accessed by `supervisor` or `auditor`.

### 5. Maker-Checker Dual Control Policy
In banking, fraud prevention requires two sets of eyes:
```typescript
assertMakerChecker(requestedBy: string, approver: string): void {
  if (requestedBy === approver) {
    throw new ForbiddenException('Maker-checker policy prohibits self-approval');
  }
}
```
An agent or supervisor who requests an action or creates a payout cannot be the one who approves it!

---

## 4. Step-Up Authentication: Defeating the "Coffee Break" Attack

### The Attack Scenario
Alice is a bank supervisor authorized to approve $500,000 refunds.
Alice logs in at 9:00 AM. At 11:30 AM, Alice walks away to get a coffee and forgets to lock her computer.
A rogue coworker walks past Alice's desk, sees an unapproved transaction on her screen, and clicks **"Approve"**.

### Why Normal Sessions Fail
Alice's session is still active! If the system only checked "Is Alice logged in?", the fraud would succeed.

### The Defense: `assertStepUp`
For high-risk operations:
* Approving or rejecting a case resolution
* Revealing unmasked customer confidential data (tax ID / credit cards)
* Exporting customer records or audit logs to CSV
* Changing a legal hold date

The backend runs [apps/api/src/auth/token-checks.ts](file:///Users/mky1207/Desktop/Ticketing%20System%20/apps/api/src/auth/token-checks.ts):
```typescript
export function assertStepUp(user: UserContext, action: string): void {
  // Checks how recent the login was:
  const recentEnough = maxAge > 0 && 
    user.authTime !== undefined && 
    (Date.now() / 1000 - user.authTime) <= maxAge; // e.g. 300 seconds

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

### Why Regular `signIn()` Does Not Work
If the app just called `signIn()`, Keycloak would detect its existing browser cookie, say *"Hey Alice, you're already logged in!"*, and redirect back **without prompting for a password**. The `auth_time` would still be 9:00 AM, and the action would fail again.

### The Solution: `reauthenticate()` with `max_age: 0`
In `apps/web/src/auth.ts`:
```typescript
export const reauthenticate = (returnTo = currentPath()) =>
  userManager.signinRedirect({
    max_age: 0, // <--- FORCES KEYCLOAK TO IGNORE COOKIES
    state: { returnTo }
  });
```

1. The API responds with `403 step_up_required`.
2. A yellow banner pops up: *"Please confirm it is you"*.
3. Clicking **"Sign in again"** calls `reauthenticate()` with **`max_age: 0`**.
4. Keycloak ignores its cookies and forces the user to re-enter their password or scan their fingerprint right now!
5. The new token has `auth_time = NOW`. The supervisor returns to the page and successfully approves the case.

---

## Episode 3 Recap Questions for Discussion
1. How does the API verify JWT signatures in less than 1 millisecond without calling Keycloak on every request?
2. What is an algorithm confusion attack, and how does the backend guard prevent it?
3. What is Maker-Checker, and why is it mandatory for banking operations?
4. How does the `auth_time` claim combined with `max_age: 0` completely stop the "coffee break" workstation attack?
