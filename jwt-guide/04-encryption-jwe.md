# 04. Encryption and JSON Web Encryption (JWE)

---

## 1. What is JWE (RFC 7516)?

While a signed token (JWS) allows everyone to read its payload, **JSON Web Encryption (JWE)** renders the claims completely **opaque (confidential)** to third parties.

### When should you use JWE?
* When the token carries **Personally Identifiable Information (PII)** (social security numbers, phone numbers, health data).
* When the token carries **internal infrastructure secrets** or confidential customer state that the user or client device must not be able to read or reverse-engineer.

---

## 2. Why Envelope Encryption (Hybrid Cryptography)?

You cannot efficiently encrypt large data using asymmetric algorithms (RSA or ECDH):
* **RSA size limitation:** An RSA-2048 key can only encrypt up to 214 bytes of data directly.
* **Speed:** Asymmetric math is 100x–1000x slower than symmetric AES operations.

To solve this, JWE uses **Envelope Encryption**:

```
                       [ Recipient's Public Key ]
                                   │
                                   ▼
 [ Random 256-bit CEK ] ──────────────────────► [ Part 2: Encrypted Key ]
           │
           ▼
 [ Plaintext Payload ]  ──────────────────────► [ Part 4: Ciphertext ] + [ Part 5: Auth Tag ]
```

1. **Step 1:** The sender generates a random, single-use symmetric key called the **Content Encryption Key (CEK)**.
2. **Step 2:** The payload is encrypted using the CEK with an ultra-fast symmetric cipher (like **AES-256-GCM**).
3. **Step 3:** The CEK itself is encrypted using the recipient's public key (like **RSA-OAEP-256**).

---

## 3. The 5 Parts of a Compact JWE

A compact JWE contains **5 Base64URL-encoded parts** joined by dots (`.`):

```
eyJhbGciOi... . UGhIOguC7... . AxY8DCtDa... . KDlTtXch... . 9hH0vgRf...
├────────────┤  ├───────────┤  ├───────────┤  ├──────────┤  ├──────────┤
   Protected      Encrypted        Init         Ciphertext     Auth Tag
    Header           Key       Vector (IV)
```

| Part # | Component | How it is generated | What it does |
| :---: | :--- | :--- | :--- |
| **1** | **Protected Header** | Base64URL of JSON header | Declares algorithms (`alg`, `enc`) and key ID (`kid`). |
| **2** | **Encrypted Key** | Base64URL of encrypted CEK | Holds the encrypted Content Encryption Key. *(Empty string if using Direct Encryption).* |
| **3** | **Initialization Vector (IV)** | Base64URL of random nonce | 96-bit or 128-bit random bytes. Guarantees that encrypting the same text twice produces completely different ciphertexts. |
| **4** | **Ciphertext** | Base64URL of encrypted payload | The opaque encrypted data. |
| **5** | **Authentication Tag** | Base64URL of AEAD checksum | Integrity tag from the cipher. Proves the ciphertext and header were not tampered with. |

---

## 4. Key Management Modes in JWE

JWE supports 5 distinct ways to manage the Content Encryption Key:

```
┌──────────────────────────────────────┬──────────────────────┬──────────────────────────────────────────┐
│ Mode                                 │ Header `alg`         │ How CEK is Handled                      │
├──────────────────────────────────────┼──────────────────────┼──────────────────────────────────────────┤
│ 1. Key Encryption (Asymmetric)       │ RSA-OAEP-256         │ CEK is randomly generated; encrypted     │
│                                      │                      │ with recipient's public RSA key.         │
│ 2. Key Wrapping (Symmetric)          │ A256KW               │ CEK is randomly generated; wrapped       │
│                                      │                      │ with a shared symmetric AES key.         │
│ 3. Direct Key Agreement              │ ECDH-ES              │ Diffie-Hellman key exchange directly     │
│                                      │                      │ computes the CEK; Encrypted Key is empty.│
│ 4. Key Agreement with Key Wrapping   │ ECDH-ES+A256KW       │ Diffie-Hellman derives a wrap key, which │
│                                      │                      │ wraps a randomly generated CEK.          │
│ 5. Direct Encryption                 │ dir                  │ A pre-shared symmetric key is used       │
│                                      │                      │ directly as the CEK; EncKey is empty.    │
└──────────────────────────────────────┴──────────────────────┴──────────────────────────────────────────┘
```

---

## 5. AEAD and Additional Authenticated Data (AAD)

Modern ciphers like **AES-256-GCM** are **AEAD (Authenticated Encryption with Associated Data)** ciphers.

### Why is this critical?
If an attacker could modify the header (for instance, changing the algorithm), they could trick the decryption engine.
To prevent this, JWE feeds the **Base64URL-encoded Protected Header** into the encryption engine as **Additional Authenticated Data (AAD)**:

$$\text{Ciphertext, AuthTag} = \text{Encrypt}_{\text{CEK}}\big(\text{Plaintext}, \, \text{IV}, \, \text{AAD}=\text{b64Header}\big)$$

* The **Header is not encrypted** (the receiver needs it to know how to decrypt).
* BUT the **Header is authenticated** by the `AuthTag`. If an attacker changes even 1 character in the header, decryption throws an integrity failure!

---

## 6. The Producer / Consumer Key Inversion Problem

A crucial theoretical insight from Chapter 5 of the handbook:

```
                      JWS (Signing)                       JWE (Encryption)
                 ┌─────────────────────┐             ┌─────────────────────┐
Producer (Sender)│  Holds PRIVATE Key  │             │  Holds PUBLIC Key   │
                 └──────────┬──────────┘             └──────────┬──────────┘
                            │                                   │
                            ▼                                   ▼
Consumer (Server)┌─────────────────────┐             ┌─────────────────────┐
                 │  Holds PUBLIC Key   │             │  Holds PRIVATE Key  │
                 └─────────────────────┘             └─────────────────────┘
```

* **In JWS:** The sender is the only one with the private key. Therefore, JWS **guarantees who sent the token**.
* **In JWE:** The sender uses the recipient's **public key** to encrypt. Because public keys are public, **anyone in the world could create an encrypted token!** 

> [!WARNING]
> **JWE alone guarantees confidentiality, but NOT authenticity.** 
> Decrypting a JWE proves that only you can read it, but it does **not** prove who created it.

---

## 7. Nested JWTs (Sign-then-Encrypt)

To achieve both **Confidentiality** (only recipient reads) and **Authenticity** (proves sender identity), you use a **Nested JWT**:

```
[ Step 1: Sign with Sender's Private Key ]
Payload JSON ─────────────────────────────► Produces 3-Part JWS (Signed)
                                                  │
                                                  ▼
[ Step 2: Encrypt with Recipient's Public Key ]
JWS String ───────────────────────────────► Produces 5-Part JWE (Encrypted)
                                            (Header contains "cty": "JWT")
```

### The Unpacking Rules for the Consumer:
1. Decrypt the outer JWE using your **Private Key**.
2. Notice the header has `cty: "JWT"` (indicating a nested token).
3. Verify the inner JWS signature using the sender's **Public Key**.
4. Validate the claims set (`exp`, `iss`, `aud`).
5. **Rule:** Never trust claims in a nested JWT if either decryption OR signature verification fails!
