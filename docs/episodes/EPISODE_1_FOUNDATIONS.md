# Episode 1: The Foundations of Identity & Access
*A Focused Deep Dive: Why Passwords Failed, What OAuth 2.0 and OIDC Do, and How PKCE Protects Apps*

---

## The Hook: Why Are We Talking About This?
In modern banking and enterprise systems, authentication is the front door. If you get it wrong, user accounts are hijacked, databases are leaked, and regulatory fines follow.
Yet, many developers find authentication intimidating because acronyms like OAuth, OIDC, JWT, and PKCE get tossed around without context.
This episode breaks down the foundational concepts from absolute zero.

---

## 1. The Core Mental Model: AuthN vs. AuthZ

Before writing a single line of code, you must understand the difference between proving identity and checking permissions:

* **Authentication (AuthN) = Identity ("Who are you?")**
  * *The Analogy:* Showing your Driver's License or Passport at the airport check-in desk. The agent looks at your photo, full name, and birth date to confirm you are who you claim to be.
  * *In Software:* Proving that the human sitting at the browser is "Alice, employee ID #12345".

* **Authorization (AuthZ) = Permission ("What are you allowed to do?")**
  * *The Analogy:* A hotel key-card. The electronic door lock on Room 402 doesn't have a camera or a passport scanner. It does not care what your name is or what your nationality is. It only asks: *"Does this piece of plastic hold the cryptographic permission to unlock Room 402 right now?"*
  * *In Software:* Deciding whether Alice is permitted to view, edit, or delete Ticket #987.

---

## 2. The Dark Ages: The Password Anti-Pattern

Back in the early 2000s, websites like Yelp and LinkedIn wanted to help you find friends who were already in your contacts.
To do this, they displayed a prompt:
> *"Enter your Yahoo or Gmail username and password so we can check your contacts list."*

People actually typed their real master email passwords into random third-party websites!

### Why this was a catastrophic security disaster:
1. **Total Access:** You gave the app your master key. Yelp could read all your private personal emails, purchase receipts, and tax documents.
2. **No Granular Limits:** You could not say: *"Yelp can see my contacts, but cannot read my inbox."*
3. **No Simple Revocation:** If you wanted to revoke Yelp's access, you had to change your Gmail password, which broke every other phone and app you owned.
4. **Breach Amplification:** If Yelp got hacked, the hackers now had your real email password.

The industry realized a new rule: **Applications must NEVER handle or store user passwords for other services.**

---

## 3. The Solution: OAuth 2.0 (Delegated Authorization)

OAuth 2.0 was created to solve this problem. Its entire principle is **Delegation**.
Instead of giving an app your password, you give it a temporary, limited-scope **Access Token**.

### The Valet Key Analogy:
When you pull up to a restaurant and hand your car to the valet attendant, you do not give them your master house keys and your safe combination. 
You give them a **valet key**.
* The valet key can start the engine and drive the car 50 feet into a parking space.
* The valet key CANNOT unlock the trunk or the locked glovebox.
* If the valet attendant tries to open your trunk, the key physically fails.

That valet key is what OAuth calls an **Access Token**.

---

## 4. Why OAuth 2.0 Failed at "Login" (And How OIDC Was Born)

OAuth 2.0 was designed for **APIs**, not for logging people into websites.
When developers tried to use OAuth 2.0 to make "Sign in with Google" buttons, they hit a major roadblock:

* The shopping website received an Access Token from Google.
* The shopping website looked at the Access Token and realized:
  - *"Wait... who is this person?"*
  - *"What is their name so I can say 'Welcome, Alex'?"*
  - *"What is their email address so I can send an order receipt?"*
  - *"Did this person actually type their password just now, or did someone pass me a stolen access token from a game?"*

**Pure OAuth 2.0 had no concept of identity.** It only issued anonymous key cards.

### Enter OpenID Connect (OIDC) in 2014
To fix this, the security industry added a standardized identity layer on top of OAuth 2.0 called **OpenID Connect (OIDC)**:

$$\text{OpenID Connect (OIDC)} = \text{OAuth 2.0} + \text{Identity (The ID Token)}$$

Under OIDC:
* You still get an **Access Token** (from OAuth) to call the backend API.
* But you ALSO get an **ID Token** (from OIDC) — a cryptographically signed digital ID card that contains:
  ```json
  {
    "sub": "user-uuid-123",
    "name": "Local Case Agent",
    "preferred_username": "local-case-agent",
    "email": "agent@bank.local"
  }
  ```
Now the frontend website can read the ID Token, display the user's name, and know exactly who logged in!

---

## 5. PKCE: The Secret Handshake Defending Browser Apps

### The Public Client Problem
A backend server (like a Python or Java API running in a secure datacenter) can keep a secret password called a `client_secret` safe in an environment variable.
However, **React applications running in a browser cannot keep secrets**. 
Anyone can open Chrome DevTools, inspect JavaScript files, or decompile mobile apps. Browser apps are **Public Clients**.

### The Attack: Stealing the Authorization Code
In the standard OAuth flow:
1. The user logs in at Keycloak.
2. Keycloak redirects the browser back with a code: `http://localhost:5173/?code=XYZ`.
3. The app swaps `code=XYZ` for tokens.

Because public browser apps have no `client_secret`, if a malicious browser extension, rogue WiFi router, or malware intercepts `code=XYZ`, **the attacker could swap that code with Keycloak and steal the Access Token!**

### How PKCE (Proof Key for Code Exchange, "Pixy") Solves This
PKCE creates a **dynamic, one-time secret for every single login attempt**:

1. **`code_verifier`**: Right before redirecting, the browser generates a random 64-character secret string and keeps it strictly in browser memory.
2. **`code_challenge`**: The browser runs SHA-256 on that secret:
   $$\text{code\_challenge} = \text{BASE64URL}(\text{SHA256}(\text{code\_verifier}))$$
3. **The Challenge Sent**: The browser redirects to Keycloak, sending the `code_challenge` (the scrambled puzzle), but **holding onto the secret**. Keycloak writes down: *"Whoever swaps this login code must present the secret that matches this challenge."*
4. **Code Returned**: The user logs in. Keycloak redirects back with `?code=XYZ`.
5. **The Proof Presented**: The genuine browser tab sends `code=XYZ` **plus the original raw `code_verifier`** to Keycloak.
6. **Verification**: Keycloak runs SHA-256 on the verifier. It matches! Keycloak releases the tokens.

**Why the Attacker is Defeated:**
Even if an attacker stole `?code=XYZ`, they do not have the `code_verifier` that was generated in the victim's private browser memory. When the attacker tries to swap the code, Keycloak demands the verifier, the attacker fails, and the attack is thwarted.

---

## Episode 1 Recap Questions for Discussion
1. Why is an Access Token like a valet key, while an ID Token is like a driver's license?
2. What went wrong when developers tried to use pure OAuth 2.0 for logging into websites?
3. Why can a React Single Page App never store a traditional `client_secret`?
4. How does the one-way mathematical property of SHA-256 make PKCE unbreakable to code-sniffing attackers?
