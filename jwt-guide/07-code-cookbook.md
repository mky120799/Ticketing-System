# 07. Code Cookbook (Production Recipes)

Complete, battle-tested implementation patterns using the zero-dependency, standard-compliant **`jose`** library (compatible with Node.js 18+, Bun, Deno, and Cloudflare Workers).

```bash
npm install jose
```

---

## 1. Symmetric HS256: Issuer & Verifier

### Issuer (Auth Server)
```typescript
import * as jose from 'jose'

// Secret MUST be at least 32 bytes (256 bits)
const secret = new TextEncoder().encode(process.env.JWT_SECRET!)

export async function createAccessToken(user: { id: string; role: string }): Promise<string> {
  return await new jose.SignJWT({ role: user.role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(user.id)
    .setIssuer('https://auth.mycompany.com')
    .setAudience('https://api.mycompany.com')
    .setIssuedAt()
    .setExpirationTime('15m') // Short expiration: 15 minutes
    .sign(secret)
}
```

### Verifier (API Middleware)
```typescript
import * as jose from 'jose'
import { Request, Response, NextFunction } from 'express'

const secret = new TextEncoder().encode(process.env.JWT_SECRET!)

export async function authMiddleware(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or malformed Authorization header' })
  }

  const token = authHeader.split(' ')[1]

  try {
    const { payload } = await jose.jwtVerify(token, secret, {
      issuer: 'https://auth.mycompany.com',
      audience: 'https://api.mycompany.com',
      algorithms: ['HS256'], // Explicit whitelist prevents alg: none and key confusion
      clockTolerance: 30     // 30 seconds clock drift tolerance
    })

    // Attach validated claims to the request context
    req.user = {
      id: payload.sub as string,
      role: payload.role as string
    }

    next()
  } catch (err: any) {
    if (err.code === 'ERR_JWT_EXPIRED') {
      return res.status(401).json({ error: 'Token expired', code: 'TOKEN_EXPIRED' })
    }
    if (err.code === 'ERR_JWT_CLAIM_VALIDATION_FAILED') {
      return res.status(403).json({ error: 'Claim mismatch (issuer or audience invalid)' })
    }
    return res.status(401).json({ error: 'Invalid token' })
  }
}
```

---

## 2. Asymmetric RS256 / ES256 with Remote JWKS (Auth0 / Google / Okta)

This is the industry-standard architecture for modern APIs verifying tokens issued by identity providers.

```typescript
import * as jose from 'jose'
import { Request, Response, NextFunction } from 'express'

// Remote JWKS resolver with in-memory caching and automatic key rotation
const JWKS = jose.createRemoteJWKSet(
  new URL('https://YOUR_DOMAIN.auth0.com/.well-known/jwks.json'),
  {
    cooldownDuration: 30000, // Wait 30s before refetching on unknown kid (prevents DoS)
    cacheMaxAge: 600000       // Cache keys in memory for 10 minutes
  }
)

export async function verifyIdpToken(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' })
  }

  const token = authHeader.substring(7)

  try {
    const { payload, protectedHeader } = await jose.jwtVerify(token, JWKS, {
      issuer: 'https://YOUR_DOMAIN.auth0.com/',
      audience: 'https://api.mycompany.com',
      algorithms: ['RS256'] // Enforce expected algorithm
    })

    req.user = {
      id: payload.sub,
      email: payload.email,
      roles: (payload['https://mycompany.com/roles'] as string[]) || []
    }

    next()
  } catch (err) {
    return res.status(401).json({ error: 'Token verification failed' })
  }
}
```

---

## 3. Asymmetric ES256: Local Public/Private Key Pair

ECDSA (ES256) is faster and uses much smaller keys than RSA.

### Step 1: Generate Keypair using OpenSSL
```bash
# Generate P-256 Elliptic Curve Private Key
openssl ecparam -name prime256v1 -genkey -noout -out ec_private.pem

# Extract Public Key
openssl ec -in ec_private.pem -pubout -out ec_public.pem
```

### Step 2: Implementation in Node.js
```typescript
import * as jose from 'jose'
import fs from 'fs'

const privatePem = fs.readFileSync('ec_private.pem', 'utf8')
const publicPem = fs.readFileSync('ec_public.pem', 'utf8')

// Sign with Private Key
export async function signWithECDSA(user: { id: string }) {
  const privateKey = await jose.importPKCS8(privatePem, 'ES256')

  return await new jose.SignJWT({ userId: user.id })
    .setProtectedHeader({ alg: 'ES256', typ: 'JWT' })
    .setSubject(user.id)
    .setIssuer('https://auth.mycompany.com')
    .setAudience('https://api.mycompany.com')
    .setExpirationTime('10m')
    .sign(privateKey)
}

// Verify with Public Key
export async function verifyWithECDSA(token: string) {
  const publicKey = await jose.importSPKI(publicPem, 'ES256')

  const { payload } = await jose.jwtVerify(token, publicKey, {
    issuer: 'https://auth.mycompany.com',
    audience: 'https://api.mycompany.com',
    algorithms: ['ES256']
  })

  return payload
}
```

---

## 4. Encrypted Token (JWE): AES-256-GCM

Use JWE when the claims contain sensitive user data (PII, SSN, API secrets) that must remain opaque to the client and third parties.

```typescript
import * as jose from 'jose'

// 256-bit symmetric key (exactly 32 bytes)
const ENCRYPTION_KEY = new TextEncoder().encode(process.env.ENCRYPTION_SECRET_32_BYTES!)

// Encrypt Claims -> Produces 5-part JWE string
export async function encryptUserData(data: Record<string, any>): Promise<string> {
  const plaintext = new TextEncoder().encode(JSON.stringify(data))

  return await new jose.CompactEncrypt(plaintext)
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' }) // Direct Encryption
    .encrypt(ENCRYPTION_KEY)
}

// Decrypt 5-part JWE -> Extracts Claims
export async function decryptUserData(jweString: string): Promise<Record<string, any>> {
  const { plaintext } = await jose.compactDecrypt(jweString, ENCRYPTION_KEY)
  const decodedString = new TextDecoder().decode(plaintext)
  return JSON.parse(decodedString)
}
```

---

## 5. Nested JWT (Sign-then-Encrypt)

Provides both **Authenticity** (proves who issued it) and **Confidentiality** (nobody can read it).

```typescript
import * as jose from 'jose'

export async function createNestedToken(
  payloadData: object,
  senderPrivateKeyPem: string,
  recipientPublicKeyPem: string
): Promise<string> {
  const senderPrivateKey = await jose.importPKCS8(senderPrivateKeyPem, 'RS256')
  const recipientPublicKey = await jose.importSPKI(recipientPublicKeyPem, 'RSA-OAEP-256')

  // Step 1: Sign payload (Produces JWS)
  const jws = await new jose.SignJWT(payloadData)
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(senderPrivateKey)

  // Step 2: Encrypt the signed JWS string (Produces JWE)
  const jwe = await new jose.CompactEncrypt(new TextEncoder().encode(jws))
    .setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM', cty: 'JWT' })
    .encrypt(recipientPublicKey)

  return jwe
}

export async function verifyNestedToken(
  nestedToken: string,
  recipientPrivateKeyPem: string,
  senderPublicKeyPem: string
) {
  const recipientPrivateKey = await jose.importPKCS8(recipientPrivateKeyPem, 'RSA-OAEP-256')
  const senderPublicKey = await jose.importSPKI(senderPublicKeyPem, 'RS256')

  // Step 1: Decrypt outer JWE
  const { plaintext } = await jose.compactDecrypt(nestedToken, recipientPrivateKey)
  const innerJws = new TextDecoder().decode(plaintext)

  // Step 2: Verify inner JWS signature
  const { payload } = await jose.jwtVerify(innerJws, senderPublicKey, {
    algorithms: ['RS256']
  })

  return payload
}
```

---

## 6. Comprehensive `jose` Error Reference Table

When `jose.jwtVerify()` rejects a token, it throws an error with a standardized `code` property:

| Error Code | Reason | What your API should return |
| :--- | :--- | :--- |
| `ERR_JWT_EXPIRED` | Current time $\ge$ `exp` claim | `401 Unauthorized` (`{ code: "TOKEN_EXPIRED" }`) |
| `ERR_JWT_CLAIM_VALIDATION_FAILED` | `iss` or `aud` mismatch | `403 Forbidden` (`{ code: "INVALID_CLAIMS" }`) |
| `ERR_JWS_SIGNATURE_VERIFICATION_FAILED` | Signature does not match key (tampering detected) | `401 Unauthorized` (`{ code: "INVALID_SIGNATURE" }`) |
| `ERR_JWS_INVALID` | Malformed JWT string (not 3 dot-separated parts) | `400 Bad Request` (`{ code: "MALFORMED_TOKEN" }`) |
| `ERR_JWKS_NO_MATCHING_KEY` | Header `kid` does not match any key in the JWKS | `401 Unauthorized` (`{ code: "UNKNOWN_KEY" }`) |
