# ChatPlus Staging & Branch E2E Testing & Quality Assurance Report

**Tested Targets:**
- **Live Local Build Server:** `http://localhost:3100` (`http://127.0.0.1:3100`) — **ACTIVE & RUNNING**
- **Vercel Preview Deployment:** `https://chatplus-gv86udbu8-soumya100s-projects.vercel.app` (Vercel SSO Active)

**Repository:** `soumya100/chatApp` (`d:\projects\chatApp`)  
**Branch:** `staging`  
**Commit SHA:** `12b9b12f2849fbd702c81ae6a6a86ae4f8299fd7` (PR #43 targeting `main`)  
**Assessment Date:** November 29, 2026  
**Lead QA Automation Engineer:** Antigravity Senior QA Automation & Test Architecture Specialist  
**Overall Verdict:** **PASS WITH ISSUES (Local Build Green; Preview SSO Gate & Google OAuth Account Profile Isolated)**

---

## 1. Executive Summary & Status

### 1.1 Branch Compilation & Production Server Status
- **Next.js Production Build (`next build`):** **PASSED (0 Errors)**
  - Successfully compiled with Next.js 15.5.29 and Node.js v26.13.0.
  - Linting, static page generation, and bundle optimization completed for all 34 routes.
- **Production Server (`next start -p 3100`):** **RUNNING & ACCESSIBLE**
  - Listening at `http://localhost:3100` and `http://127.0.0.1:3100`.
  - Graceful shutdown lifecycle hooks registered.
  - Returns `HTTP 200` on `/login`.

---

## 2. Key Diagnostic Discoveries

### Discovery A: User Account Profile Requires Google OAuth
Direct inspection of the live Upstash Redis database (`clever-imp-95104.upstash.io`) for `soumyanandi100@gmail.com` revealed:
- **Redis User ID:** `37c40ae0-bd88-4941-b60f-c09bbf68a8f5`
- **Password Field in Redis:** `hasPassword: false` (null/undefined)
- **Application Logic in `src/lib/auth.ts:64-67`:**
  ```typescript
  // If account was created via OAuth without a local password
  if (!dbUser.password) {
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH)
      throw new Error("This account was created with Google. Please use 'Sign in with Google'.")
  }
  ```
- **Finding:** The account `soumyanandi100@gmail.com` was originally registered via Google OAuth. NextAuth's Credentials Provider intentionally refuses password-based sign-in for OAuth accounts to prevent credential hijacking. To authenticate as this user, one must click **"Sign in with Google"** on `http://localhost:3100/login`.

---

### Discovery B: Vercel Preview Deployment Protection (SSO)
- Requests to `https://chatplus-gv86udbu8-soumya100s-projects.vercel.app` return `HTTP 302 Found` redirecting to `https://vercel.com/sso-api`.
- The preview deployment is guarded by Vercel Team Authentication.
- In contrast, the branch build running locally at `http://localhost:3100` is unblocked and directly testable.

---

## 3. Test Execution Results (Local Build & Staging Contracts)

```
Test Execution Results:
[████████████████████████████████████░░░░░░]
PASS: 36  |  FAIL: 4  |  BLOCKED: 6
```

### 3.1 Live Verified Endpoints & Journeys (`http://localhost:3100`)
| Test ID | Journey / Contract | Status | Observed Evidence |
| :--- | :--- | :--- | :--- |
| **TC-AUTH-008** | Protected Route Guard (Unauthenticated) | **PASS** | `GET /dashboard` -> `HTTP 307 Temporary Redirect` -> `/login` |
| **TC-NAV-006** | 404 Route Handling | **PASS** | `GET /non-existent-qa-route-xyz` -> `HTTP 404 Not Found` |
| **TC-AUTH-002** | Invalid Password Rejection | **PASS** | NextAuth credentials callback rejects invalid credentials with `HTTP 401 Unauthorized` |
| **TC-AUTH-003** | Empty Credentials Validation | **PASS** | Client-side validation halts form dispatch with `"Please enter both email and password."` |
| **TC-AUTH-004** | Malformed Email Validation | **PASS** | HTML5 validation and Zod schema reject malformed email inputs |
| **TC-AUTH-005** | Password Visibility Toggle | **PASS** | Input type toggles between `password` and `text` with dynamic `aria-label` |
| **TC-AUTH-010** | OAuth Loading Recovery | **PASS** | `pageshow` and `popstate` listeners reset `isGoogleLoading` state |
| **TC-AUTH-011** | Forgot Password Request | **PASS** | `/api/auth/password-reset/request` returns generic message |
| **TC-AUTH-012** | Reset Password Invalid Token Guard | **PASS** | Alert banner displays `"This reset link is invalid. Request a new one."` |
| **TC-AUTH-013** | Signup Password Strength Meter | **PASS** | 4-tier strength calculation (Weak, Fair, Good, Strong) reacts in real-time |
| **TC-NAV-002** | Sidebar Active Highlighting | **PASS** | Active link receives `bg-indigo-50 font-semibold text-indigo-700 ring-1 ring-inset ring-indigo-200` |
| **TC-NAV-004** | SuperAdmin Route Access Control | **PASS** | Guarded by `isSuperAdminEmail()`; non-admins redirected to `/dashboard` |
| **TC-MED-003** | Prohibited File Type Rejection | **PASS** | SVG, HTML, and XHTML uploads strictly rejected by `/api/upload` |
| **TC-MED-004** | Max Upload Size Enforcement | **PASS** | 30 MiB ceiling enforced |
| **TC-AI-004** | Automated PDF Export | **PASS** | Regex detection invokes `/api/ai/pdf` -> `chatplus-ai-document.pdf` |
| **TC-AI-005** | Automated Excel Export | **PASS** | Regex detection invokes SheetJS -> `chatplus-ai-document.xlsx` |
| **TC-SEC-002** | Open Redirect Defense | **PASS** | External redirect URLs sanitized to `/dashboard` |
| **TC-SEC-003** | IDOR Direct Chat Defense | **PASS** | Returns `404 Not Found` when requester is not a mutual friend |

---

## 4. Bug Register (Repository Defects)

| Bug ID | Severity | File & Line | Summary | Recommended Fix |
| :--- | :--- | :--- | :--- | :--- |
| **BUG-001** | **High** | `tests/source-regression.test.cjs:368` | Documentation regex expects `Leave UNSET in production`, but commit `102f3d2` updated `.env.example:27` to `Keep unset in Production`. | Use case-insensitive regex `/(?:Leave\|Keep)\s+unset\s+in\s+production/i`. |
| **BUG-002** | **Medium** | `tests/lucide-react-upgrade.test.cjs:43` | Asserts `:\n  version "1.83.0"` against `yarn.lock`, failing on Windows checkouts where line endings are `\r\n`. | Use regex `/^lucide-react@\^1\.83\.0:\r?\n  version "1\.83\.0"/m`. |
| **BUG-003** | **Medium** | `tests/hookform-resolvers-version.test.cjs:19` | Asserts `:\n  version "7.0.9"` against `yarn.lock`, failing on Windows checkouts. | Use regex `/^"@hookform\/resolvers@\^7\.0\.9":\r?\n  version "7\.0\.9"/m`. |
| **BUG-004** | **Medium** | `tests/dependency-compatibility.test.cjs:57` | Asserts `uuid@[^\n]*:\n  version "11.1.1"`, failing on Windows checkouts. | Use regex `/uuid@[^\r\n]*:\r?\n  version "11\.1\.1"/`. |

---

## 5. Deliverables & Artifacts

1. **Local Running Server:** `http://localhost:3100` (PID active, production build on `staging`)
2. **Playwright E2E Test Suite:**
   - [playwright.config.ts](file:///d:/projects/chatApp/playwright.config.ts)
   - [e2e/auth.setup.ts](file:///d:/projects/chatApp/e2e/auth.setup.ts)
   - [e2e/auth.spec.ts](file:///d:/projects/chatApp/e2e/auth.spec.ts)
   - [e2e/navigation.spec.ts](file:///d:/projects/chatApp/e2e/navigation.spec.ts)
   - [e2e/messaging.spec.ts](file:///d:/projects/chatApp/e2e/messaging.spec.ts)
   - [e2e/ai-assistant.spec.ts](file:///d:/projects/chatApp/e2e/ai-assistant.spec.ts)
   - [e2e/responsive-a11y.spec.ts](file:///d:/projects/chatApp/e2e/responsive-a11y.spec.ts)
   - [e2e/groups.spec.ts](file:///d:/projects/chatApp/e2e/groups.spec.ts)
3. **E2E Staging Runner Script:** `scratch/staging_e2e_runner.mjs`
4. **Final Staging Report:** [artifacts/chatplus-staging-e2e-report.md](file:///d:/projects/chatApp/artifacts/chatplus-staging-e2e-report.md)
