# 06. Security Pitfalls, Attacks & Best Practices

Distilled directly from **Chapter 8 (Annex A: Best Current Practices)** of *The JWT Handbook* and official IETF OAuth Security BCP.

---

## 1. The 6 Critical JWT Attacks Explained Step-by-Step

---

### Attack 1: The `alg: none` Signature Stripping Exploit

#### The Mechanism:
RFC 7519 explicitly defines an "unsecured JWT" where `"alg": "none"` and the third (signature) segment is empty (`header.payload.`). Early libraries inspected the token's header to decide *how* to verify it:
```javascript
// ❌ VULNERABLE CODE: Library asks the token which algorithm to use!
function verify(token, secretOrPublicKey) {
  const header = parseHeader(token);
  if (header.alg === 'none') {
    return parsePayload(token); // Skips crypto verification entirely!
  }
  return cryptoVerify(token, header.alg, secretOrPublicKey);
}
```

#### The Exploit Payload:
1. Attacker takes a normal token:
   ```json
   // Payload
   {"sub": "user_123", "role": "viewer"}
   ```
2. Attacker modifies it:
   ```json
   // Header
   {"alg": "none", "typ": "JWT"}
   // Payload
   {"sub": "user_123", "role": "superadmin"}
   ```
3. Attacker encodes both, adds a trailing dot, and sends:
   ```
   eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJzdWIiOiJ1c2VyXzEyMyIsInJvbGUiOiJzdXBlcmFkbWluIn0.
   ```
4. The vulnerable server accepts it as a valid superadmin token!

#### The Patch:
```javascript
// ✅ SECURE: Whitelist allowed algorithms explicitly
await jose.jwtVerify(token, key, {
  algorithms: ['RS256'] // Will immediately reject any token with alg: none
})
```

---

### Attack 2: Key Confusion (RS256 Public Key as HS256 Secret)

#### The Mechanism:
* In RS256, verification uses a **Public Key** (which is publicly accessible).
* In HS256, verification uses a **Shared Secret**.
* Many libraries had generic function signatures: `jwt.verify(token, keyOrSecret)`.

#### The Exploit Step-by-Step:
1. Attacker downloads your API's public key (e.g. `-----BEGIN PUBLIC KEY-----\nMIIBIjAN...`).
2. Attacker crafts a forged payload: `{"sub": "attacker", "role": "admin"}`.
3. Attacker changes the header algorithm to `"alg": "HS256"`.
4. Attacker signs the token using HMAC-SHA256, **using the public key text string as the HMAC secret!**
5. Attacker sends the forged token to your API:
   ```javascript
   // ❌ VULNERABLE SERVER:
   // Server passes its RSA public key string to verify():
   jwt.verify(token, publicKeyString)
   ```
6. The library reads `"alg": "HS256"` from the header. It treats `publicKeyString` as the HMAC secret. The signature matches, and privilege escalation succeeds!

#### The Patch:
* Never use polymorphic functions that accept both symmetric and asymmetric keys interchangeably.
* Use strict types (`CryptoKey` or `KeyObject`) instead of raw strings.
* Always whitelist the expected algorithm: `algorithms: ['RS256']`.

---

### Attack 3: Weak HMAC Shared Secrets & Offline GPU Brute-Force

#### The Mechanism:
HMAC-SHA256 is designed to run in microseconds. An attacker who intercepts a single valid token can run offline dictionary attacks using tools like Hashcat or John the Ripper.
* If your secret is `"my-jwt-secret"` or `"password123"`, an RTX 4090 GPU testing **1.5 billion hashes per second** will crack it in less than 2 seconds!
* Once the attacker knows the secret, they can generate valid tokens for any user or role indefinitely.

#### The Patch:
* Per RFC 7518 §3.2, HMAC keys **must have a bit length $\ge$ the hash output size**.
* For HS256, the key **must be $\ge 256$ bits (32 random bytes)** with high entropy.
* **Generate production secrets like this:**
  ```bash
  openssl rand -hex 32
  ```

---

### Attack 4: Audience Substitution & Cross-JWT Replay

#### The Mechanism:
A company runs two services authenticated by the same Auth0 / Okta tenant:
* Service A: `https://api.company.com/internal-wiki` (Low privilege)
* Service B: `https://api.company.com/payroll-admin` (High privilege)

If Service B only validates the cryptographic signature:
1. Attacker logs into the internal wiki and receives a valid token signed by Auth0.
2. Attacker sends that same token in the `Authorization` header to the payroll service.
3. Because the signature comes from the trusted Auth0 tenant, Service B accepts it!

#### The Patch:
Always validate that the token's `aud` (Audience) claim matches the exact URI of your service:
```javascript
// On the Payroll API:
await jose.jwtVerify(token, JWKS, {
  issuer: 'https://auth.company.com/',
  audience: 'https://api.company.com/payroll-admin' // Rejects wiki tokens immediately!
})
```

---

### Attack 5: Invalid Elliptic Curve Attacks

#### The Mechanism:
In ECDSA, operations rely on modular arithmetic on an elliptic curve ($y^2 = x^3 + ax + b$). 
If a verification library accepts public key parameters without checking if the coordinates $(x, y)$ actually lie on the designated curve, an attacker can supply points on an insecure, weak curve. By observing error responses across multiple queries, the attacker can mathematically extract the server's private key.

#### The Patch:
Use reputable, modern cryptographic libraries (`jose`, Node `crypto`, Go `crypto/ecdsa`) that perform strict curve point validation prior to scalar multiplication.

---

## 2. Bearer Token Theft vs. Signature Forgery

It is vital to distinguish between **modifying a token** and **stealing a token**:

```
┌──────────────────────────────────────┬──────────────────────────────────────┐
│ Signature Forgery (Tampering)        │ Bearer Token Theft (Replay)          │
├──────────────────────────────────────┼──────────────────────────────────────┤
│ Attacker attempts to change data     │ Attacker intercepts a real,          │
│ inside the token (e.g. role="admin").│ unaltered token from a user.         │
│                                      │                                      │
│ Stopped by:                          │ Stopped by:                          │
│ • Cryptographic Signatures           │ • Short expiration (`exp` = 5-15 min)│
│ • Strong Private Keys                │ • Secure storage (HttpOnly cookies)  │
│ • Algorithm Whitelisting             │ • HTTPS / TLS in transit             │
│ • Public JWKS validation             │ • Refresh Token Rotation & Revocation│
└──────────────────────────────────────┴──────────────────────────────────────┘
```

---

## 3. Storage Security in the Browser: XSS vs. CSRF

| Storage Method | Vulnerable to XSS? | Vulnerable to CSRF? | Evaluation & Recommendation |
| :--- | :---: | :---: | :--- |
| **`localStorage`** | **CRITICAL** | None | **Do NOT store high-privilege tokens here.** Any third-party npm package, CDN script, or XSS flaw can execute `localStorage.getItem('token')` and send it to an attacker's server. |
| **In-Memory Variable** | Low | None | Safe from basic XSS scraping, but erased on browser refresh or tab close. |
| **Cookie (`HttpOnly; Secure; SameSite=Strict`)** | **IMMUNE** | **MITIGATED** | **Recommended Standard.** JavaScript cannot read `HttpOnly` cookies. `SameSite=Strict` prevents the browser from sending the cookie on cross-site requests. |

---

## 4. The 8-Point Production Security Checklist

- [ ] **1. Algorithm Whitelisting:** Explicitly specify `algorithms: ['RS256']` on every verification call. Never trust the header.
- [ ] **2. Audience Enforced:** Always check that `aud` matches your specific service.
- [ ] **3. Issuer Enforced:** Always check that `iss` matches your identity provider.
- [ ] **4. Short Lifetime:** Access token expiration (`exp`) is set to **5–15 minutes**.
- [ ] **5. Secure Key Entropy:** If using HS256, secret is $\ge 32$ random characters from a CSPRNG.
- [ ] **6. No Sensitive Data in Payload:** Never store passwords, PII, or internal secrets in unencrypted (JWS) tokens.
- [ ] **7. Transport Security:** Enforce HTTPS with HSTS; never allow tokens over plaintext HTTP.
- [ ] **8. Safe Client Storage:** Browser stores tokens in `HttpOnly; Secure; SameSite=Strict` cookies or isolated memory.
