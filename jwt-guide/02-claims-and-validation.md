# 02. Claims and Claims Set Validation

---

## 1. What is a "Claim" and a "Claims Set"?

In RFC 7519:
* A **Claim** is an individual piece of asserted information packaged as a key-value pair:
  ```json
  "sub": "usr_998124"
  ```
* The **JWT Claims Set** is the JSON payload containing all claims:
  ```json
  {
    "iss": "https://auth.mycompany.com/",
    "sub": "usr_998124",
    "aud": "https://api.mycompany.com/v1",
    "exp": 1700003600,
    "role": "billing_admin"
  }
  ```

### The Three Classes of Claims
1. **Registered Claims:** Standardized names defined by RFC 7519 with specific semantic meanings (e.g. `iss`, `sub`, `aud`, `exp`). None are mandatory by default, but production systems treat `iss`, `aud`, `sub`, and `exp` as essential.
2. **Public Claims:** Claims defined in the IANA JSON Web Token Claims Registry, or custom claims named with collision-resistant namespaces (e.g., using a URI like `https://mycompany.com/jwt/claims/roles`).
3. **Private Claims:** Custom agreed-upon claims between producer and consumer (e.g., `userId`, `tenantId`, `permissions`).

---

## 2. Exhaustive Guide to the 7 Registered Claims

All registered claim names are intentionally 3 characters long to keep the token as small as possible.

```
┌──────┬──────────────────────┬────────────────────────┬──────────────────────────────────────────┐
│Claim │ Name                 │ Type                   │ Purpose / Validation Rule                │
├──────┼──────────────────────┼────────────────────────┼──────────────────────────────────────────┤
│ iss  │ Issuer               │ String or URI          │ Who created and signed this token        │
│ sub  │ Subject              │ String                 │ Unique identifier for the user/principal │
│ aud  │ Audience             │ String or Array of Str │ Who this token was intended for          │
│ exp  │ Expiration Time      │ Numeric (POSIX seconds)│ Moment after which the token expires     │
│ nbf  │ Not Before           │ Numeric (POSIX seconds)│ Moment before which token cannot be used │
│ iat  │ Issued At            │ Numeric (POSIX seconds)│ When the token was originally generated  │
│ jti  │ JWT ID               │ String (often UUID)    │ Unique identifier for this token         │
└──────┴──────────────────────┴────────────────────────┴──────────────────────────────────────────┘
```

---

### Detailed Claim Behaviors & Edge Cases

#### 1. `iss` (Issuer)
* **What it is:** Identifies the principal that issued the JWT.
* **Format:** Case-sensitive string or URI (e.g., `"https://auth.company.com/"`).
* **Validation Check:** The resource server compares `token.payload.iss === expectedIssuer`.
* **Trap:** Watch out for trailing slashes! `"https://auth.company.com"` and `"https://auth.company.com/"` are treated as different strings in exact matching.

#### 2. `sub` (Subject)
* **What it is:** The entity the claims are about (usually the User ID or Client ID).
* **Format:** Case-sensitive string.
* **Specification Requirement:** Must be locally unique within the context of the Issuer, or globally unique.
* **Best Practice:** Use immutable IDs (e.g., UUID or internal database user ID `usr_123`), never mutable properties like emails or usernames that can change over time.

#### 3. `aud` (Audience)
* **What it is:** Identifies the intended recipients of the JWT.
* **Format:** Can be a single string OR an array of strings:
  ```json
  "aud": "https://api.mycompany.com/billing"
  // OR
  "aud": ["https://api.mycompany.com/billing", "https://api.mycompany.com/orders"]
  ```
* **Validation Check:** The validating service MUST check if its own identifier is present in `aud`. If not, it **must reject** the token.
* **Why it matters:** This is the single primary defense against **Audience Substitution Attacks** (using a token minted for a low-security service to access a high-security service).

#### 4. `exp` (Expiration Time)
* **What it is:** The epoch timestamp (seconds since January 1, 1970 00:00:00 UTC) after which the token must not be accepted.
* **Format:** Integer (POSIX seconds).
* **Validation Check:**
  $$\text{Reject if: } \text{currentTime} \ge \text{exp}$$
* **Best Practice:** Keep access token expirations short: **5 to 15 minutes**.

#### 5. `nbf` (Not Before)
* **What it is:** The epoch timestamp before which the token must not be accepted.
* **Validation Check:**
  $$\text{Reject if: } \text{currentTime} < \text{nbf}$$
* **Use Case:** Future-dated activations, deferred access, scheduled batch jobs.

#### 6. `iat` (Issued At)
* **What it is:** The epoch timestamp when the JWT was generated.
* **Validation Check:** Can be used to reject tokens with impossible future timestamps, or to enforce max token lifetime rules (e.g., rejecting any token whose `iat` was before a user's password reset).

#### 7. `jti` (JWT ID)
* **What it is:** A unique string identifier for this specific token (e.g., a UUID v4).
* **Use Case:** Preventing **Replay Attacks**.
* **Validation Check:** The API stores received `jti` values in an in-memory cache (like Redis) with a TTL equal to the token's remaining lifetime. If a token with the same `jti` arrives again before expiration, it is rejected.

---

## 3. Cryptographic Verification vs. Claims Set Validation

A critical insight from Chapter 8 of the handbook:

> **A token with a 100% valid cryptographic signature can still be invalid, expired, or malicious!**

### The Two-Layer Validation Gate

```
                      Incoming Request with Token
                                 │
     ┌───────────────────────────┴───────────────────────────┐
     ▼                                                       ▼
LAYER 1: Cryptographic Verification          LAYER 2: Claims Set Validation
• Recomputes hash / signature over           • exp: Is the token still unexpired?
  Header + Payload                           • nbf: Is the token currently active?
• Verifies signature matches key             • iss: Did our trusted IdP create it?
• Confirms zero bits have been changed       • aud: Was it meant for THIS specific API?
• Whitelists allowed algorithms              • Check roles, scopes, and permissions
     └───────────────────────────┬───────────────────────────┘
                                 │
                    ┌────────────┴────────────┐
                    ▼                         ▼
            Any check fails?          All checks pass?
          401/403 Unauthorized       Grant Access to API
```

---

## 4. Clock Skew and Clock Tolerance

In distributed systems, server clocks drift by milliseconds or seconds.
If the Auth Server's clock is 3 seconds ahead of the API Server's clock, a freshly issued token might arrive at the API server before its `nbf` or `iat` timestamp!

To avoid spurious rejections, verification engines support a **Clock Tolerance (Leeway)**:

```javascript
// Validation logic with clock tolerance (e.g., 30 seconds)
const now = Math.floor(Date.now() / 1000)
const tolerance = 30 // seconds

// Expiration Check with tolerance:
if (now - tolerance >= payload.exp) {
  throw new Error("Token expired")
}

// Not Before Check with tolerance:
if (now + tolerance < payload.nbf) {
  throw new Error("Token not yet active")
}
```

* **Best Practice:** Keep `clockTolerance` between **10 to 60 seconds**. Never set it higher than your total token lifetime!

---

## 5. Comprehensive Claims Validation Pseudocode

Here is the exact step-by-step logic a robust resource server executes to validate an incoming JWT:

```python
def validate_claims_set(payload, expected_issuer, expected_audience, max_clock_skew=30):
    now = current_unix_timestamp()

    # 1. Check Expiration (exp)
    if "exp" not in payload:
        raise SecurityException("Missing mandatory 'exp' claim")
    if (now - max_clock_skew) >= payload["exp"]:
        raise TokenExpiredException(f"Token expired at {payload['exp']}")

    # 2. Check Not Before (nbf)
    if "nbf" in payload:
        if (now + max_clock_skew) < payload["nbf"]:
            raise TokenNotYetValidException(f"Token active only after {payload['nbf']}")

    # 3. Check Issuer (iss)
    if "iss" not in payload:
        raise SecurityException("Missing mandatory 'iss' claim")
    if payload["iss"] != expected_issuer:
        raise InvalidIssuerException(f"Issuer {payload['iss']} does not match {expected_issuer}")

    # 4. Check Audience (aud)
    if "aud" not in payload:
        raise SecurityException("Missing mandatory 'aud' claim")
    
    # Handle aud as string or array
    audiences = payload["aud"] if isinstance(payload["aud"], list) else [payload["aud"]]
    if expected_audience not in audiences:
        raise InvalidAudienceException(f"Audience {payload['aud']} does not include {expected_audience}")

    # 5. Check Subject (sub)
    if "sub" not in payload or not payload["sub"].strip():
        raise SecurityException("Token must contain a valid non-empty subject")

    return True # All checks successfully passed!
```
