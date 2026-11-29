# JWT Revision & Reference Guide: Complete Index

This directory contains an exhaustive, production-grade reference and revision guide distilled from **The JWT Handbook** (Auth0) and official RFC specifications (RFC 7515, 7516, 7517, 7518, 7519).

Use these files whenever you need to implement, debug, or review authentication and authorization in your systems without having to read through hundreds of pages of documentation.

---

## Guide Modules

| # | Document | What you'll find inside |
| :---: | :--- | :--- |
| **01** | **[01-jwt-fundamentals.md](file:///Users/mky1207/Desktop/Ticketing%20System%20/jwt-guide/01-jwt-fundamentals.md)** | • What is a JWT (RFC 7519)<br>• The Hotel Keycard & Bearer Token analogy<br>• Encoding vs Hashing vs Digital Signatures vs Encryption<br>• Bit-level Base64URL mechanics<br>• The JOSE family tree<br>• Stateless JWT vs Stateful Redis sessions |
| **02** | **[02-claims-and-validation.md](file:///Users/mky1207/Desktop/Ticketing%20System%20/jwt-guide/02-claims-and-validation.md)** | • Claim definitions & 3 claim classes<br>• Exhaustive guide to all 7 Registered Claims (`iss`, `sub`, `aud`, `exp`, `nbf`, `iat`, `jti`)<br>• Cryptographic Verification vs Claims Set Validation<br>• Clock skew & leeway formulas<br>• Step-by-step claims validation algorithm (pseudocode) |
| **03** | **[03-signing-jws.md](file:///Users/mky1207/Desktop/Ticketing%20System%20/jwt-guide/03-signing-jws.md)** | • JSON Web Signatures (JWS RFC 7515)<br>• Compact Serialization construction algorithm<br>• JWS Header claims (`alg`, `typ`, `cty`, `kid`, `jku`)<br>• The Wax Seal vs Magnifying Glass analogy<br>• HMAC (HS256) vs RSA (RS256/PS256) vs ECDSA (ES256)<br>• Non-compact JWS JSON Serialization |
| **04** | **[04-encryption-jwe.md](file:///Users/mky1207/Desktop/Ticketing%20System%20/jwt-guide/04-encryption-jwe.md)** | • JSON Web Encryption (JWE RFC 7516)<br>• Envelope Encryption architecture (CEK)<br>• The 5-part compact structure (`Header.EncKey.IV.Ciphertext.Tag`)<br>• 5 Key Management Modes (`dir`, `RSA-OAEP`, `ECDH-ES`)<br>• AEAD and Additional Authenticated Data (AAD)<br>• Key inversion problem & Nested JWTs (Sign-then-Encrypt) |
| **05** | **[05-jwk-and-jwks.md](file:///Users/mky1207/Desktop/Ticketing%20System%20/jwt-guide/05-jwk-and-jwks.md)** | • JSON Web Keys (RFC 7517) structure & parameters<br>• RSA parameters (`n`, `e`) vs EC parameters (`crv`, `x`, `y`)<br>• `.env` Secret vs Public JWKS (`jwks.json`)<br>• Why JWKS endpoints are public and safe<br>• Zero-downtime key rotation architecture |
| **06** | **[06-security-and-attacks.md](file:///Users/mky1207/Desktop/Ticketing%20System%20/jwt-guide/06-security-and-attacks.md)** | • Step-by-step breakdowns of the 6 critical JWT attacks:<br>&nbsp;&nbsp;1. `alg: none` exploit<br>&nbsp;&nbsp;2. Key confusion (RS256 Public Key as HS256 Secret)<br>&nbsp;&nbsp;3. Weak HMAC keys & offline GPU brute force<br>&nbsp;&nbsp;4. Audience & Recipient substitution attacks<br>&nbsp;&nbsp;5. Encryption without signature assumptions<br>&nbsp;&nbsp;6. Invalid Elliptic Curve attacks<br>• Bearer Token theft vs Signature forgery<br>• Browser storage: XSS (`localStorage`) vs CSRF (`HttpOnly` cookies)<br>• 8-point production security audit checklist |
| **07** | **[07-code-cookbook.md](file:///Users/mky1207/Desktop/Ticketing%20System%20/jwt-guide/07-code-cookbook.md)** | • Symmetric HS256: Issuer & Express API Middleware<br>• Asymmetric RS256 with Remote JWKS (Auth0 / Google / Okta)<br>• Asymmetric ES256 with local OpenSSL keypairs<br>• Direct JWE Encryption & Decryption (`A256GCM`)<br>• Nested JWT implementation (Sign-then-Encrypt)<br>• Standardized `jose` error code mapping table |

---

## Fast Diagnostic Flowchart

* **"I want to protect data against tampering, but everyone can see it"** $\to$ Use **JWS (Signed JWT)** ([03-signing-jws.md](file:///Users/mky1207/Desktop/Ticketing%20System%20/jwt-guide/03-signing-jws.md)).
* **"I have sensitive user data (PII, SSN, keys) that third parties must NOT read"** $\to$ Use **JWE (Encrypted JWT)** ([04-encryption-jwe.md](file:///Users/mky1207/Desktop/Ticketing%20System%20/jwt-guide/04-encryption-jwe.md)).
* **"My tokens are getting rejected by my API"** $\to$ Check Claims Set Validation ([02-claims-and-validation.md](file:///Users/mky1207/Desktop/Ticketing%20System%20/jwt-guide/02-claims-and-validation.md)) or Code Cookbook ([07-code-cookbook.md](file:///Users/mky1207/Desktop/Ticketing%20System%20/jwt-guide/07-code-cookbook.md)).
* **"I'm preparing for a security audit / penetration test"** $\to$ Review the Checklist in ([06-security-and-attacks.md](file:///Users/mky1207/Desktop/Ticketing%20System%20/jwt-guide/06-security-and-attacks.md)).
