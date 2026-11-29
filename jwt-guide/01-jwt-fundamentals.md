# 01. JWT Fundamentals & The JOSE Ecosystem

---

## 1. What is a JSON Web Token (JWT)?

Defined in **RFC 7519**, a **JSON Web Token (JWT)** (pronounced *"jot"*) is an open, compact, URL-safe container format for safely transferring verifiable claims (data assertions) between two parties.

### Why was it created?
Before JWTs, web systems relied heavily on:
1. **Opaque Server-Side Sessions:** A random 32-byte session ID stored in a cookie. Every incoming request forced the backend to query a central database (Redis, SQL) to find who the user was and what permissions they had.
2. **Heavy XML Formats (SAML):** Security Assertion Markup Language (SAML) was standardized in the enterprise world, but its large XML structures, complex namespaces, and verbose signatures were poorly suited for mobile apps, SPAs, and microservices.

JWT solved this by using **JSON** as the data format, **Base64URL** for transport, and **cryptographic signatures** for tamper protection.

---

## 2. Bearer Token Mechanics: How JWTs Actually Work

A standard JWT is a **Bearer Token**. 
The word *"bearer"* literally means: **"Whoever bears (holds) this token is granted the permissions inside it."**

### The Hotel Keycard Analogy
Think of a JWT like a modern digital hotel keycard:
* **The Check-in Desk (Auth Server):** Verifies your passport, programs a keycard with Room 302 access expiring at 11:00 AM, and cryptographically signs the card's chip.
* **The Hotel Room Door (Resource Server / API):** Does not call the front desk every time you swipe. The door's scanner simply reads the chip, verifies the cryptographic signature with its internal reader, checks that `11:00 AM > currentTime`, and unlocks the door.
* **The Pickpocket (Attacker):** If an attacker steals your keycard, the door cannot tell who is holding it—it will unlock for whoever swipes it! 

> [!IMPORTANT]
> Because a JWT is a Bearer token, **protecting the token from theft** is just as critical as protecting the keys that sign it. Anyone who intercepts a valid, unexpired token can impersonate the user until it expires.

---

## 3. The Four Core Operations: Encoding, Hashing, Signing, Encryption

A dangerous source of bugs is treating these four cryptographic concepts interchangeably:

```
┌────────────────────────────────────────────────────────────────────────┐
│                        CRYPTOGRAPHIC OPERATIONS                        │
├───────────────────┬──────────────┬───────────────┬─────────────────────┤
│ Operation         │ Reversible?  │ Needs a Key?  │ Primary Purpose     │
├───────────────────┼──────────────┼───────────────┼─────────────────────┤
│ Base64URL Encode  │ YES (2-way)  │ NO            │ Transport formatting│
│ SHA-256 Hash      │ NO (1-way)   │ NO            │ Data integrity      │
│ Digital Signature │ NO (1-way)   │ YES (Secret)  │ Authenticity        │
│ JWE Encryption    │ YES (2-way)  │ YES (Key)     │ Confidentiality     │
└───────────────────┴──────────────┴───────────────┴─────────────────────┘
```

### Detailed Breakdown:

1. **Encoding (Base64URL):**
   * **Mechanism:** Takes binary bytes or UTF-8 strings and converts them into a 64-character alphabet safe for URLs and HTTP headers (`A-Z`, `a-z`, `0-9`, `-`, `_`).
   * **Security Level:** **ZERO.** It is not encryption. Anyone can decode it in 1 line of code.
   
2. **Hashing (SHA-256, SHA-512):**
   * **Mechanism:** A mathematical one-way function. Takes an input of any length and produces a fixed-size digest (e.g. 256 bits).
   * **Properties:** Collision-resistant and irreversible (it is computationally impossible to reconstruct the original input from the hash).

3. **Digital Signing (JWS: HS256, RS256, ES256):**
   * **Mechanism:** Computes a cryptographic checksum over the encoded Header and Payload using a secret or private key.
   * **Security Level:** Guarantees **Integrity** (data has not changed) and **Authenticity** (proves who issued it).
   * **Limitation:** **Does NOT hide the data.** Payload claims remain in plain sight.

4. **Encryption (JWE: AES-GCM, RSA-OAEP):**
   * **Mechanism:** A two-way mathematical transformation using an encryption key to produce ciphertext.
   * **Security Level:** Guarantees **Confidentiality** (data is completely opaque to anyone without the decryption key).

---

## 4. How Base64URL Encoding Works Under the Hood

Standard Base64 takes 3 bytes (24 bits) and splits them into 4 groups of 6 bits. Each 6-bit group maps to a character from an index table.

```
Original Bytes (3 x 8 = 24 bits):
[ 01001010 ]  [ 01010111 ]  [ 01010100 ]

Split into 6-bit chunks (4 x 6 = 24 bits):
[ 010010 ]    [ 100101 ]    [ 011101 ]    [ 010100 ]
    │             │             │             │
    ▼             ▼             ▼             ▼
  Index 18      Index 37      Index 29      Index 20
    'S'           'l'           'd'           'U'
```

### Why Base64URL instead of Standard Base64?
Standard Base64 uses two characters that break web systems:
* `+` (Plus): Often interpreted as a space in URL query strings.
* `/` (Slash): Acts as a path delimiter in URLs.
* `=` (Padding): Causes encoding/escaping issues in cookies and query params.

**Base64URL (RFC 4648 §5) solves this:**
* `+` is replaced with `-` (minus)
* `/` is replaced with `_` (underscore)
* Trailing `=` padding characters are removed.

---

## 5. The JOSE Family Architecture

The JSON Object Signing and Encryption (JOSE) suite is modular. JWT is just the payload format:

```
                            ┌─────────────────────┐
                            │    RFC 7519: JWT    │
                            │ (JSON Claims Set)   │
                            └──────────┬──────────┘
                                       │
            ┌──────────────────────────┴──────────────────────────┐
            ▼                                                     ▼
┌───────────────────────┐                             ┌───────────────────────┐
│     RFC 7515: JWS     │                             │     RFC 7516: JWE     │
│  JSON Web Signature   │                             │  JSON Web Encryption  │
│ (Tamper-proof / Open) │                             │  (Confidential/Opaque)│
└───────────┬───────────┘                             └───────────┬───────────┘
            │                                                     │
            └──────────────────────────┬──────────────────────────┘
                                       │
            ┌──────────────────────────┴──────────────────────────┐
            ▼                                                     ▼
┌───────────────────────┐                             ┌───────────────────────┐
│     RFC 7518: JWA     │                             │     RFC 7517: JWK     │
│  JSON Web Algorithms  │                             │     JSON Web Key      │
│(HMAC, RSA, ECDSA, AES)│                             │(Public / Private Keys)│
└───────────────────────┘                             └───────────────────────┘
```

* **JWS:** 3-part format (`header.payload.signature`).
* **JWE:** 5-part format (`header.encryptedKey.iv.ciphertext.tag`).
* **JWK / JWKS:** Standardized JSON format for public and private cryptographic keys.
* **JWA:** Cryptographic algorithms registry used by JWS, JWE, and JWK.

---

## 6. Architecture Trade-offs: Stateless JWT vs. Stateful Sessions

| Architecture Metric | Stateful Server Sessions (Redis / DB) | Stateless JWT Tokens |
| :--- | :--- | :--- |
| **Storage Location** | Memory / Redis / Database on server | In the token stored on client |
| **Server Memory Cost** | Scales linearly with active user count ($O(N)$) | Zero server memory ($O(1)$) |
| **Database Latency** | Every request hits Redis/DB to load session data | Instant cryptographic verification (Zero DB lookups) |
| **Revocation / Logout** | **Trivial:** Delete row in Redis $\to$ user logged out | **Hard:** Token is valid until `exp` unless a blacklist is kept |
| **Bandwidth Overhead** | Tiny session ID cookie (~32 bytes) | Large HTTP header (500 – 2000+ bytes per request) |
| **Microservice Scaling** | Requires shared Redis cluster or sticky sessions | Services verify tokens locally using public keys |

### The Production Sweet Spot (Hybrid Architecture)
Modern production systems combine both:
1. **Access Token (JWT):** Short lifetime (**5 to 15 minutes**), verified statelessly by microservices with public keys.
2. **Refresh Token (Stateful / Opaque):** Long lifetime (**7 to 30 days**), stored securely in a database. When the 15-minute access token expires, the client hits the Auth Server with the refresh token to get a new access token. If a user is banned or logs out, the refresh token is revoked in the database.
