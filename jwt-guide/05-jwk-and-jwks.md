# 05. JSON Web Keys (JWK) and JWK Sets (JWKS)

---

## 1. What is a JWK (RFC 7517)?

A **JSON Web Key (JWK)** is a standard JSON data structure representing a cryptographic key.

### Why do we need JWK?
Historically, keys were stored in complex, binary, or ASN.1/DER/PEM formats (e.g., `-----BEGIN PUBLIC KEY-----`). These were notoriously difficult to manipulate in web applications, REST APIs, and browsers. 
JWK makes cryptographic keys native to JSON and accessible to web standards.

---

## 2. Anatomy of a JWK

### A. RSA Public Key (Standard)
```json
{
  "kty": "RSA",
  "use": "sig",
  "alg": "RS256",
  "kid": "auth-key-2026-v1",
  "n": "0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx...",
  "e": "AQAB"
}
```

* **`n` (Modulus):** The Base64URL-encoded semiprime product of two secret primes ($n = p \times q$).
* **`e` (Exponent):** The Base64URL-encoded public exponent (almost universally `AQAB`, which equals $65537$).
* *(Notice: The private exponent `"d"` is strictly omitted from public keys).*

### B. Elliptic Curve (EC) Public Key
```json
{
  "kty": "EC",
  "crv": "P-256",
  "use": "sig",
  "kid": "ec-key-mobile-1",
  "x": "MKBCTNIcKUSDii11ySs3526iDZ8AiTo7Tu6KPAqv7D4",
  "y": "4Etl6SRW2YiLUrN5vfvVHuhp7x8PxltmWWlbbM4IFyM"
}
```

* **`crv` (Curve):** The standardized curve name (`P-256`, `P-384`, or `P-521`).
* **`x`, `y`:** The Base64URL-encoded affine coordinates defining the public point on the elliptic curve.
* *(Notice: The private scalar multiplier `"d"` is strictly omitted).*

---

## 3. Comprehensive JWK Field Reference

| Property | Type | Required? | Meaning / Allowed Values |
| :---: | :---: | :---: | :--- |
| **`kty`** | String | **Yes** | Key family: `"RSA"`, `"EC"`, or `"oct"` (Symmetric). |
| **`use`** | String | No | Intended use: `"sig"` (signature) or `"enc"` (encryption). |
| **`key_ops`** | Array | No | Granular operations: `["sign", "verify", "encrypt", "decrypt"]`. (Do not mix with `use`). |
| **`alg`** | String | No | Intended algorithm (e.g. `"RS256"`, `"ES256"`, `"A256GCM"`). |
| **`kid`** | String | Recommended | **Key ID:** Unique tag used by clients to match the token header `kid` with the right key. |
| **`x5u`** | URI | No | HTTPS URL pointing to an X.509 certificate for this key. |
| **`x5c`** | Array | No | Chain of X.509 certificates (DER Base64 encoded). |
| **`x5t`** | String | No | SHA-1 thumbprint of the X.509 certificate. |
| **`x5t#S256`** | String | No | SHA-256 thumbprint of the X.509 certificate. |

---

## 4. The Critical Confusion: `.env` Secret vs. Public JWKS

Developers often ask: *"Does the JWKS contain the secret key from my `.env`?"*

### **NO! Absolutely NOT.**

```
┌──────────────────────────────────────┬──────────────────────────────────────┐
│ The Secret / Private Key in `.env`   │ The Public Keys in `jwks.json`       │
├──────────────────────────────────────┼──────────────────────────────────────┤
│ • Stored securely on the Auth Server │ • Hosted on a PUBLIC URL             │
│ • Never exposed to clients or APIs   │ • Accessible by the entire world     │
│ • Contains the power to SIGN tokens  │ • Contains ONLY the power to VERIFY  │
│ • Examples:                          │ • Examples:                          │
│   - HS256: `JWT_SECRET=super_secret` │   - Google: oauth2/v3/certs          │
│   - RS256: Private RSA PEM file      │   - Auth0: .well-known/jwks.json     │
└──────────────────────────────────────┴──────────────────────────────────────┘
```

### Can an attacker who downloads the JWKS break into my system?
* **No.** An asymmetric public key mathematically cannot sign or tamper with tokens. It is merely a "verification lens" (the magnifying glass for the wax seal).
* An attacker with the public key can verify that valid tokens are real, but they **cannot create a token** or change their role to `"admin"`.

---

## 5. What is a JWKS (JSON Web Key Set)?

A **JWKS** is simply a JSON object containing an array of public JWKs:

```json
{
  "keys": [
    {
      "kty": "RSA",
      "use": "sig",
      "kid": "key-2025",
      "n": "...",
      "e": "AQAB"
    },
    {
      "kty": "RSA",
      "use": "sig",
      "kid": "key-2026",
      "n": "...",
      "e": "AQAB"
    }
  ]
}
```

In OpenID Connect and OAuth 2.0, identity providers publish this at a standard discovery endpoint:
$$\text{https://<identity-provider-domain>/.well-known/jwks.json}$$

---

## 6. Zero-Downtime Key Rotation Architecture

How do major cloud providers rotate cryptographic keys every few months without logging out millions of users or breaking API calls?

```
Authorization Server                           Resource Server (API)
        │                                                │
        │                                                │ (Has cached JWKS with "key-1")
        │                                                │
        │ 1. Generates "key-2" & adds it to JWKS         │
        │ 2. Issues new token with header kid: "key-2"   │
        │───────────────────────────────────────────────►│
        │                                                │ 3. API checks cache: "key-2" missing!
        │                                                │ 4. Cache bust: Fetches fresh jwks.json
        │ 5. Returns updated JWKS [key-1, key-2]         │
        │◄───────────────────────────────────────────────│
        │                                                │ 6. Finds "key-2", verifies token!
```

### The 4-Step Key Rotation Lifecycle:
1. **Staging:** The Auth Server generates a new keypair (`kid: "key-2"`) and adds its **public key** to the `jwks.json` endpoint alongside `key-1`.
2. **Switchover:** The Auth Server begins signing new tokens using `key-2`'s private key.
3. **Grace Period:** Any older tokens currently in circulation signed by `key-1` still validate successfully because `key-1` is still in the JWKS!
4. **Retirement:** After the maximum token lifetime has passed (e.g. 24 hours), `key-1` is safely deleted from the JWKS.
