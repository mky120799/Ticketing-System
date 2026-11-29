# 03. Signing and JSON Web Signatures (JWS)

---

## 1. What is JWS (RFC 7515)?

**JSON Web Signature (JWS)** defines the cryptographic mechanism for signing arbitrary content so that recipients can verify the authenticity and integrity of the data.

When a JWT is signed, it is a **JWS**.

---

## 2. Anatomy of a JWS (Compact Serialization)

The compact serialization form encodes the token into a URL-safe string containing three elements separated by periods (`.`):

```
eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.XbPfbIHMI6ar...
├───────────────────────────────────┤├─────────────────────────┤├──────────────┤
         Base64URL(Header)                 Base64URL(Payload)       Base64URL(Sig)
```

### The Step-by-Step Construction Algorithm:

```
  JSON Header: {"alg":"HS256","typ":"JWT"}
          │ UTF-8 bytes
          ▼
     Base64URL() ──► "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"
                                                          ──┐
                                                            ├─► "Header.Payload"
  JSON Payload: {"sub":"123","role":"admin"}              ──┘         │
          │ UTF-8 bytes                                               │
          ▼                                                           ▼
     Base64URL() ──► "eyJzdWIiOiIxMjMiLCJyb2xlIjoiYWRtaW4ifQ"     Sign(Key, Data)
                                                                      │
                                                                      ▼
                                                               Signature Bytes
                                                                      │
                                                                      ▼
                                                                 Base64URL()
                                                                      │
                                                                      ▼
                                                              "tjV...Signature"
```

1. Convert `Header` JSON object to UTF-8 bytes and compute `base64url(HeaderBytes)`.
2. Convert `Payload` JSON object to UTF-8 bytes and compute `base64url(PayloadBytes)`.
3. Concatenate the two with a dot: `SigningInput = "${b64Header}.${b64Payload}"`.
4. Apply the signing algorithm with the key over the `SigningInput` bytes to produce the raw signature bytes.
5. Compute `base64url(SignatureBytes)`.
6. Final token: `"${b64Header}.${b64Payload}.${b64Signature}"`.

---

## 3. JWS Header Parameters

| Header Field | Type | Required? | Meaning / Value |
| :---: | :---: | :---: | :--- |
| **`alg`** | String | **Yes** | Cryptographic algorithm used to sign (e.g. `"HS256"`, `"RS256"`, `"ES256"`). |
| **`typ`** | String | No | Media type. Set to `"JWT"` when tokens might be mixed with other JOSE objects. |
| **`cty`** | String | No | Content Type. Only set to `"JWT"` in **Nested JWTs** (when payload is another token). |
| **`kid`** | String | No | **Key ID.** A unique string identifying which key in a JWKS signed this token. |
| **`jku`** | URI | No | JWK Set URL pointing to the public key set. (Must use HTTPS). |
| **`jwk`** | Object | No | The public key directly embedded inside the header as a JWK object. |
| **`x5c`** | Array | No | X.509 public key certificate chain in DER format. |
| **`crit`** | Array | No | Lists header extensions that the verifier **must** understand or reject the token. |

---

## 4. Symmetric vs. Asymmetric Signing: The Wax Seal Analogy

Understanding the difference between symmetric and asymmetric signing is essential for system architecture:

```
                         SYMMETRIC (HS256)
               Same shared secret used for both sides

   [Auth Server] ───── Uses Shared Secret ────► Creates Signature
   [API Server]  ───── Uses Shared Secret ────► Verifies Signature
   ⚠️ DANGER: Since API has the secret, a compromised API can forge tokens!


                        ASYMMETRIC (RS256 / ES256)
               Separate Private and Public Key Pair

   [Auth Server] ───── Uses PRIVATE Key ──────► Creates Signature
   [API Server]  ───── Uses PUBLIC Key  ──────► Verifies Signature
   ✅ SECURE: API only has the public key. It can NEVER forge tokens!
```

### The Wax Seal & Magnifying Glass Analogy:
* **Asymmetric Private Key:** An intricately carved, one-of-a-kind **Wax Stamp Seal** kept locked in the king's castle (Auth Server). Only the king can stamp the letter.
* **Asymmetric Public Key:** A **Magnifying Glass** distributed to every guard in every province (API Servers). The guards can inspect the seal under the glass and verify it is authentic, but none of the guards can carve or stamp letters of their own!

---

## 5. Cryptographic Algorithm Deep Dive

### A. HMAC (HS256, HS384, HS512)
* **Underlying Math:** Hash-based Message Authentication Code combining SHA-256 with a secret:
  $$\text{HMAC}(K, M) = H\Big((K' \oplus \text{opad}) \parallel H\big((K' \oplus \text{ipad}) \parallel M\big)\Big)$$
* **Key Length:** Must be $\ge$ the hash digest size. For HS256, the key **must be $\ge 256$ bits (32 bytes)**.
* **Performance:** Extremely fast (millions of ops/sec).
* **Architecture:** Suitable only when the issuer and consumer are within the same trust boundary.

### B. RSA (RS256 vs. PS256)
* **RS256 (RSASSA-PKCS1-v1_5 + SHA-256):**
  * The traditional standard for public-key signing.
  * Based on the mathematical difficulty of **Integer Factorization** of large semiprime numbers ($n = p \times q$).
  * Minimum key length: **2048 bits**.
* **PS256 (RSASSA-PSS + SHA-256):**
  * Uses the **Probabilistic Signature Scheme (PSS)** with a random salt.
  * More mathematically robust against potential attacks on PKCS#1 v1.5 padding.
  * **Recommended over RS256** in modern enterprise specifications (FAPI / Open Banking).

### C. ECDSA (ES256, ES384, ES512)
* **ES256 (ECDSA using P-256 curve and SHA-256):**
  * Based on the **Elliptic Curve Discrete Logarithm Problem** over the prime field curve:
    $$y^2 = x^3 - 3x + b \pmod p$$
  * Produces a signature consisting of two 32-byte integers: $(r, s)$, resulting in a compact 64-byte raw signature.
* **Key Comparison:**
  A **256-bit Elliptic Curve key (ES256)** provides equivalent cryptographic strength to a **3072-bit RSA key**, but uses a fraction of the bandwidth and CPU power!
* **Recommendation:** **ES256 is the modern default** for mobile devices, high-throughput microservices, and serverless architectures.

---

## 6. Non-Compact Serialization: JWS JSON Serialization

While compact serialization produces a single dot-separated string with one signature, **JWS JSON Serialization** allows a token to carry **multiple signatures simultaneously**:

```json
{
  "payload": "eyJzdWIiOiIxMjM0NTY3ODkwIiwicm9sZSI6ImFkbWluIn0",
  "signatures": [
    {
      "protected": "eyJhbGciOiJSUzI1NiJ9",
      "header": { "kid": "enterprise-rsa-key" },
      "signature": "cC4hiUPoj9Eetdgtv3hF80EGrhuB..."
    },
    {
      "protected": "eyJhbGciOiJFUzI1NiJ9",
      "header": { "kid": "mobile-ec-key" },
      "signature": "DtEhU3ljbEg8L38VWAfUAqOyKAM6..."
    }
  ]
}
```

* **Use Case:** When an internal token must be verified by multiple independent organizations with completely different crypto hardware (e.g., one requires RSA HSM, another requires ECDSA).
* **Flattened JSON Serialization:** When only a single signature is placed into the JSON structure, omitting the `signatures` array and elevating `protected`, `header`, and `signature` to the root object.
