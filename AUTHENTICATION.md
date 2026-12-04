# Authentication Implementation Plan

## Overview

This document outlines the JWT-based authentication system for HabitCraft, implemented using Test-Driven Development (TDD) principles.

## Architecture

### Authentication Flow

```
┌─────────────────────────────────────────────────────────────────┐
│                        Registration Flow                         │
└─────────────────────────────────────────────────────────────────┘

User → Registration Form → POST /api/v1/auth/register
                                    ↓
                         Validate email & password
                                    ↓
                         Hash password (bcrypt, 10 rounds)
                                    ↓
                         Save user to database
                                    ↓
                         Generate JWT tokens
                                    ↓
                         Return access + refresh tokens
                                    ↓
                         Set HttpOnly cookies (server-side)

┌─────────────────────────────────────────────────────────────────┐
│                           Login Flow                             │
└─────────────────────────────────────────────────────────────────┘

User → Login Form → POST /api/v1/auth/login
                              ↓
                   Verify email exists
                              ↓
                   Compare password (bcrypt.compare)
                              ↓
                   Generate JWT tokens
                              ↓
                   Return access + refresh tokens
                              ↓
                   Set HttpOnly cookies (server-side)

┌─────────────────────────────────────────────────────────────────┐
│                      Authenticated Request                       │
└─────────────────────────────────────────────────────────────────┘

User → Request + JWT → JWT Middleware
                              ↓
                   Verify token signature
                              ↓
                   Check expiration
                              ↓
                   Extract userId from payload
                              ↓
                   Attach to req.userId
                              ↓
                   Route Handler → Response

┌─────────────────────────────────────────────────────────────────┐
│                       Token Refresh Flow                         │
└─────────────────────────────────────────────────────────────────┘

User → Expired Access Token → POST /api/v1/auth/refresh
                                       ↓
                            Validate refresh token (signature + DB)
                                       ↓
                            Revoke old refresh token in database
                                       ↓
                            Generate new access + refresh tokens
                                       ↓
                            Store new refresh token hash in database
                                       ↓
                            Set new HttpOnly cookies
```

## Backend Implementation (Node.js/Express)

The Go server (`server/`, habitcraft-vxln) implements the same endpoints,
tokens, cookies and refresh-token storage, so the two are interchangeable while
both run on one `JWT_SECRET`. Its specifics are in
[server/README.md](server/README.md#authentication).

### Dependencies

```json
{
  "bcrypt": "^5.1.1",
  "jsonwebtoken": "^9.0.2",
  "express-validator": "^7.0.1"
}
```

### Endpoints

#### 1. User Registration
- **Endpoint:** `POST /api/v1/auth/register`
- **Request Body:**
  ```json
  {
    "email": "user@example.com",
    "password": "SecurePassword123",
    "name": "John Doe"
  }
  ```
- **Validation:**
  - Email: Valid email format, unique in database
  - Password: Min 8 chars, at least 1 uppercase, 1 lowercase, 1 number
  - Name: Required, min 2 chars, max 100 chars
- **Response (201):**
  ```json
  {
    "user": {
      "id": "uuid",
      "email": "user@example.com",
      "name": "John Doe"
    },
    "accessToken": "eyJhbGciOiJIUzI1NiIs...",
    "refreshToken": "eyJhbGciOiJIUzI1NiIs..."
  }
  ```

#### 2. User Login
- **Endpoint:** `POST /api/v1/auth/login`
- **Request Body:**
  ```json
  {
    "email": "user@example.com",
    "password": "SecurePassword123"
  }
  ```
- **Response (200):**
  ```json
  {
    "user": {
      "id": "uuid",
      "email": "user@example.com",
      "name": "John Doe"
    },
    "accessToken": "eyJhbGciOiJIUzI1NiIs...",
    "refreshToken": "eyJhbGciOiJIUzI1NiIs..."
  }
  ```

#### 3. Token Refresh
- **Endpoint:** `POST /api/v1/auth/refresh`
- **Request:** Refresh token read from HttpOnly cookie (or body for backwards compatibility)
- **Behavior:**
  - Validates refresh token signature and checks database
  - Revokes the old refresh token (token rotation)
  - Generates new access AND refresh tokens
  - Stores new refresh token hash in database
  - Sets new HttpOnly cookies
- **Response (200):**
  ```json
  {
    "accessToken": "eyJhbGciOiJIUzI1NiIs..."
  }
  ```
  (New refreshToken is set via HttpOnly cookie)

#### Change Password
- **Endpoint:** `PUT /api/v1/users/me/password`
- **Headers:** `Authorization: Bearer <accessToken>` (or the `accessToken` cookie)
- **Request Body:** `currentPassword`, `newPassword`, `confirmPassword`
- **Behavior:**
  - Verifies the current password (wrong one: 401)
  - Revokes **every** refresh token for the user, the caller's included, so
    every session started with the old password must sign in again
  - Issues the caller a fresh access + refresh token, set as HttpOnly cookies
    and returned in the body, so the user stays signed in where they made the
    change (habitcraft-4k7v)
- **Response (200):**
  ```json
  {
    "message": "Password changed successfully",
    "accessToken": "eyJhbGciOiJIUzI1NiIs...",
    "refreshToken": "eyJhbGciOiJIUzI1NiIs..."
  }
  ```
- Access tokens issued before the change, on any device, stay valid until they
  expire (15 minutes): they are not checked against the database.

#### 4. User Profile
- **Endpoint:** `GET /api/v1/users/me`
- **Headers:** `Authorization: Bearer <accessToken>`
- **Response (200):**
  ```json
  {
    "id": "uuid",
    "email": "user@example.com",
    "name": "John Doe",
    "createdAt": "2025-01-15T10:30:00Z"
  }
  ```

#### 5. Update Profile
- **Endpoint:** `PUT /api/v1/users/me`
- **Headers:** `Authorization: Bearer <accessToken>`
- **Request Body (at least one field required):**
  ```json
  {
    "name": "New Name",
    "email": "newemail@example.com"
  }
  ```
- **Validation:**
  - Name (optional): Min 1 char, max 100 chars, trimmed
  - Email (optional): Valid email format, normalized to lowercase, must be unique
- **Response (200):**
  ```json
  {
    "id": "uuid",
    "email": "newemail@example.com",
    "name": "New Name",
    "createdAt": "2025-01-15T10:30:00Z"
  }
  ```
- **Error Responses:**
  - 400: Invalid email format or no fields provided
  - 401: Invalid or missing access token
  - 409: Email is already in use by another user

### JWT Token Configuration

**Access Token:**
- Expiration: 15 minutes
- Payload: `{ userId, type: 'access', jti: '<unique-id>' }`
- Used for: API authentication

**Refresh Token:**
- Expiration: 7 days
- Payload: `{ userId, type: 'refresh', jti: '<unique-id>' }`
- Used for: Generating new access tokens
- Storage: Hash stored in database for validation/revocation

### Middleware

#### JWT Authentication Middleware (`jwtAuth.js`)

Handles JWT authentication for protected routes. The access token can arrive
two ways, and `openapi.yaml` declares both as alternative security schemes on
every protected operation: `cookieAuth` (the httpOnly `accessToken` cookie the
web client sends) and `bearerAuth` (an `Authorization: Bearer` header, which
the mobile client sends). When both are present, the cookie wins.

```javascript
// Pseudo-code structure
function jwtAuthMiddleware(req, res, next) {
  // 1. Take the token from the accessToken cookie, else the Authorization
  //    header (a header not of the form "Bearer <token>" is a 401)
  // 2. Verify token signature with JWT_SECRET
  // 3. Check token expiration
  // 4. Validate token type (must be 'access')
  // 5. Attach userId to req.userId
  // 6. Call next()

  // Error handling:
  // - Missing token: 401 Unauthorized
  // - Invalid token: 401 Unauthorized
  // - Expired token: 401 Unauthorized
}
```

### Security Features

1. **Password Hashing:** bcrypt with 10 salt rounds
2. **Token Signing:** HMAC-SHA256 (HS256) algorithm
3. **Token Expiration:** Short-lived access tokens, long-lived refresh tokens
4. **Token Uniqueness:** Each token has a unique `jti` (JWT ID) claim
5. **Refresh Token Rotation:** Old refresh tokens are revoked on each refresh
6. **Token Revocation:** Refresh tokens are stored in database and can be revoked (e.g., on logout)
7. **Input Validation:** express-validator for all inputs
8. **Error Handling:** Generic error messages to prevent user enumeration
9. **HTTPS Only:** Tokens should only be transmitted over HTTPS in production
10. **Security Event Logging:** All auth events logged (logins, failures, token refresh)
11. **Passwords Node filtered before hashing:** the Node backend's `sanitizeBody` ran passwords through js-xss and `trim()` before bcrypt. The Go server hashes the password as sent, and falls back to Node's form for a password hashed that way, then re-hashes it as typed at the next login (habitcraft-ti91; see [server/README.md](server/README.md))

## Frontend Implementation (Next.js)

### Auth Context

**Location:** `frontend/context/AuthContext.tsx`

```typescript
interface AuthContextType {
  user: User | null
  login: (email: string, password: string) => Promise<void>
  register: (email: string, password: string, name: string) => Promise<void>
  logout: () => void
  isLoading: boolean
  isAuthenticated: boolean
}
```

### Custom Hooks

1. **useAuth()** - Access auth context
2. **useRequireAuth()** - Redirect if not authenticated

### Pages

1. **Login Page:** `/login` - Email/password form
2. **Registration Page:** `/register` - Email/password/name form

### API Client Updates

**Location:** `frontend/lib/api.ts`

- Uses HttpOnly cookies for authentication (credentials: 'include')
- Intercept 401 responses on API calls
- Attempt token refresh automatically
- Retry failed request with new token
- Redirect to login if refresh fails

**Session Recovery:** `frontend/context/AuthContext.tsx`

- On page load, checks session via `/api/v1/users/me`
- If access token expired (401), automatically attempts refresh
- On successful refresh, retries session check
- User stays logged in without interruption

### Protected Routes

**Wrapper Component:** `ProtectedRoute.tsx`

```typescript
// Pseudo-code
function ProtectedRoute({ children }) {
  const { isAuthenticated, isLoading } = useAuth()

  if (isLoading) return <LoadingSpinner />
  if (!isAuthenticated) return <Navigate to="/login" />

  return children
}
```

## Mobile Implementation (React Native / Expo)

The mobile client shares the backend but not the web client's mechanics: it has
no cookie jar, so it reads the `accessToken` / `refreshToken` copies the auth
endpoints put in the response **body** and stores them in the device keychain
(`expo-secure-store`, via `mobile/src/lib/storage.ts`).

### Screens

The auth stack (`mobile/src/navigation/AuthNavigator.tsx`) is:

```
Welcome  ──"Get Started"──▶  Register  ──success──▶  Dashboard
   │                            │
   │                            └──"Log in"──┐
   └────"Log In"────────────────────────────▶ Login ──success──▶ Dashboard
                                                │
                                                └──"Sign up"──▶ Register
```

`Welcome` is the initial route, so signing up and logging in carry equal weight
for someone opening the app for the first time. Logging out returns here.

**Registration asks for three fields — name, email, password.** There is no
confirm-password field; the password input carries a reveal toggle instead,
which is what lets a user check what they typed without typing it twice. Both
screens build their inputs from `mobile/src/components/FormField.tsx`, which
keeps each error attached to the field that caused it.

### Two things that are easy to break

**Autofill is entirely `textContentType` / `autoComplete`.** Without them iOS
never offers Strong Password and never saves to the Keychain, and Android never
fills. The pairing matters: Register's password is `newPassword` /
`new-password` and carries `passwordRules` describing the 8–72 range so the
generated password passes server validation; Login's email is `username` (not
`emailAddress`), which is what pairs an address with a password in the OS
credential store so sign-up's saved credential comes back at login.

**Validation limits come from the generated file, never literals.**
`mobile/src/utils/authUtils.ts` reads `requestLimits.register.*` from
`mobile/src/types/apiLimits.generated.ts`. A literal that drifts below the
server's limit does not tighten anything — it just moves the rejection from the
form to a 400 the user cannot act on (habitcraft-h7q7, habitcraft-467).

**The password maximum is capped on both screens' inputs, or on neither.**
Register's and Login's password inputs both set `maxLength` to
`requestLimits.register.password.maxLength`, so a pasted passphrase is cut at
the same point in both places. Capping only Register would register the
truncated value while Login sent the whole paste, and the user would be told
their password is wrong. Login borrows the register number because the spec
declares no limit on the login body. Adding one there trips the
`request-property-max-length-set` breaking-change rule. bcrypt reads only the
first 72 bytes, so the cap cannot lock out an older, longer password. Register's
form validation still checks the maximum, for values that arrive without typing
(habitcraft-eipw).

### Error shapes

The auth routes return three different error bodies and only one has a
`message` key, so `extractErrorMessage` in `mobile/src/lib/auth.ts` reads all
three in order — `errors[].msg` (`ValidationErrors`), then `message`
(`DetailedError`, e.g. rate limits), then `error` (`Error`, e.g. the
duplicate-email 409 and the login 401). `message` must precede `error`: a
`DetailedError` carries both, and `error` is the terse label while `message` is
the sentence a user can act on.

Reading only `message` is what made a duplicate-email signup report "Request
failed with status code 409" (habitcraft-tvro.1). Registration now recognises
that status and offers a **"Log in instead"** action carrying the email over to
a prefilled login form.

## Database Schema

**Note:** The users table already exists with all required fields.

```sql
CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    name VARCHAR(100) NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Refresh tokens for rotation and revocation
CREATE TABLE refresh_tokens (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash VARCHAR(64) NOT NULL UNIQUE,  -- SHA256 hash
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    revoked BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
```

## Environment Variables

```env
# JWT Configuration
JWT_SECRET=your-secret-key-change-in-production-min-32-chars
JWT_ACCESS_EXPIRATION=15m
JWT_REFRESH_EXPIRATION=7d

# Password Requirements
PASSWORD_MIN_LENGTH=8
PASSWORD_REQUIRE_UPPERCASE=true
PASSWORD_REQUIRE_LOWERCASE=true
PASSWORD_REQUIRE_NUMBER=true
```

## Security Considerations

### Production Checklist

In place today:
- **Security Hardening** - Rate limiting, input sanitization, CORS, security headers
- **Production Configuration** - JWT secrets, HTTPS, environment variables

Planned for the Go server, tracked in beads: rate limiting (habitcraft-xhmk),
email verification
(habitcraft-uuim), password reset (habitcraft-1h7e), and an auth hardening
backlog (habitcraft-zr0t) covering expired refresh-token cleanup, refresh-token
reuse detection, failed-login lockout and session management.

### Common Attacks & Mitigations

1. **Brute Force:** Rate limiting on login endpoint
2. **User Enumeration:** Generic error messages
3. **Token Theft:** Short expiration, HTTPS only, httpOnly cookies
4. **XSS:** Sanitize inputs, CSP headers
5. **CSRF:** SameSite cookies, CSRF tokens

### Rate limiting depends on a bounded proxy trust boundary

Every limiter in `backend/middleware/rateLimiter.js` keys on `req.ip`, which
Express derives from `X-Forwarded-For` — a header the caller writes. How much of
that chain is believed is the `trust proxy` setting, so it is a security control,
not deployment plumbing.

`trust proxy` must never be `true`. Blanket trust accepts the whole
caller-supplied chain, which lets anyone send a fresh address per request and
walk past the login, password-change and account-delete limiters. It reads as
protected in code review while doing nothing at runtime (habitcraft-jxo).

`backend/config/proxy.js` supplies a **hop count** instead: the number of
proxies actually in front of the service. Production is Cloud Run with a domain
mapping and no external load balancer, so that is `1` — one Google front end,
which appends the connecting address and makes the last entry the only unforgeable
one. `TRUSTED_PROXY_HOPS` overrides it if the topology gains a hop, and an
unusable value throws at startup rather than falling back, because a silently
wrong count either restores the bypass or collapses every client into one bucket.

For the same reason, security log entries take `req.ip` rather than the leftmost
`X-Forwarded-For` entry. Reading the header directly let a caller choose the
address recorded against their own failed logins.

The Go server (`server/habitcraft/ratelimit.go`, habitcraft-xhmk) applies the
same rule with the same variable. Its production is also Cloud Run behind one
Google front end (habitcraft-vxln.9), so the binary's default is also `1`, and an
unusable `TRUSTED_PROXY_HOPS` stops it at startup. Embedded as a package, its
zero value is `0`, which ignores the header.

### Tokens pin their algorithm

`config/jwt.js` exports `JWT_ALGORITHM` / `JWT_ALGORITHMS`, and both `jwt.sign`
and both `jwt.verify` call sites pass them. Tokens are signed with a shared
secret, so HS256 is the only algorithm this service uses, and an allowlist means
a token's own `alg` header can never widen what verification accepts. This is
defence in depth: jsonwebtoken 9.x already rejects `alg=none` and refuses an
asymmetric algorithm against a string key.

## Related Documentation

- [Getting Started Guide](GETTING_STARTED.md)
- [API Specification](shared/api-spec/openapi.yaml) (the API contract — see [shared/api-spec/README.md](shared/api-spec/README.md))
- [Database Migrations](db/README.md) (schema source of truth; generated dump in [server/schema/schema.sql](server/schema/schema.sql))
- [Backend README](backend/README.md)
- [Frontend README](frontend/README.md)

## Questions & Troubleshooting

### Common Issues

**Q: Why are access tokens so short-lived (15 min)?**
A: Short-lived access tokens minimize the risk if a token is stolen. Refresh tokens allow seamless renewal.

**Q: Should tokens be stored in localStorage or cookies?**
A: Cookies (httpOnly, secure, SameSite) are more secure against XSS. localStorage is simpler but more vulnerable.

**Q: What if a user's refresh token is stolen?**
A: Token rotation limits the damage - each refresh invalidates the previous token. If a stolen token is used after the legitimate user refreshes, it will be rejected. Users can also logout to revoke all tokens.

**Q: How do I test JWT authentication locally?**
A: Use tools like Postman or curl with the Authorization header: `Authorization: Bearer <token>`

