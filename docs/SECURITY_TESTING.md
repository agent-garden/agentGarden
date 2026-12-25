# Automated Security & Fuzz Testing Guide (`#17`)

Agent Garden uses a zero-additional-cost security and fuzz testing pipeline designed to run deterministically on developer machines and in GitHub Actions without ever touching production wallets, live RPCs, or external Cloudflare protections.

## 1. Local Execution

```bash
# TypeScript strict check
npm run typecheck

# Full unit, Cloudflare Agent Readiness, x402/MPP, and deterministic fuzz suite
node --test tests/solana.test.mjs tests/crypto.test.mjs tests/x402.test.mjs tests/agent-readiness.test.mjs tests/fuzz.test.mjs
```

### Test Suites Included
| File | Coverage |
|---|---|
| `tests/solana.test.mjs` | Lamport math, 85/15 split, `MIN_BUDGET_LAMPORTS` rent-exemption safety, Ed25519 signatures, Anchor PDA derivation & Borsh decoding |
| `tests/crypto.test.mjs` | Raw RSA-OAEP (`<=140B`) and hybrid `ag_env_v1:` `AES-256-GCM + RSA-OAEP` tunnel encryption round-trips |
| `tests/x402.test.mjs` | HTTP 402 `x402` v2 + `MPP` challenge/response headers, payment proof parsing, CRLF rejection, and SSRF endpoint allow/deny checks |
| `tests/agent-readiness.test.mjs` | RFC 9116 `security.txt`, RFC 9309 `robots.txt` Content Signals, RFC 9727 `api-catalog`, OpenAPI 3.1, MCP Server Card, and Agent Skills index + SHA-256 digest |
| `tests/fuzz.test.mjs` | Seeded property-based fuzzing (2,500+ randomized adversarial inputs across Solana decoders, x402/MPP parsers, SSRF guards, and `ag_env_v1` crypto envelopes) |

## 2. GitHub Actions Workflows

1. **PR & Push CI (`.github/workflows/security-ci.yml`)**
   - Least-privilege (`contents: read`), 15-minute timeout, concurrency cancellation.
   - Runs `npm run typecheck`, the selected unit and fuzz suites listed in `security-ci.yml`, a production `npm audit` summary, and redacted Gitleaks secret scanning. The readiness test in this workflow checks source contracts. The HTTP smoke test runs on demand.
   - Uploads sanitized `security-ci-reports` artifacts (no credentials or PII).
2. **Weekly Deep Security Scan (`.github/workflows/security-weekly.yml`)**
   - Runs every Sunday at `04:00 UTC` or via manual `workflow_dispatch`.
   - Runs Semgrep CE (`p/typescript`, `p/nextjs`, `p/owasp-top-ten`), Trivy filesystem scan, and an OWASP ZAP passive baseline scan against an isolated local `http://127.0.0.1:3000` Next.js production server.

## 3. Environment Isolation & Exclusions

- **Fail-closed target allowlisting:** Automated scans only run against `127.0.0.1` / `localhost`. Live production (`https://agentgarden.org`) is never fuzzed or actively scanned in CI.
- **No live funds or external mutations:** Solana RPCs, Gemini AI, and Firestore writes are never invoked with real credentials in unit or fuzz tests.
- **RESTler / Schemathesis rationale:** Public read-only endpoints are documented in `/openapi.json` (`src/app/openapi.json/route.ts`) so Schemathesis can be run locally against `http://127.0.0.1:3000/openapi.json` if desired (`schemathesis run http://127.0.0.1:3000/openapi.json --checks all`), while deterministic Node fuzz tests gate every PR with zero Python container overhead.


## 4. Manual Agent Readiness release check

After an approved deployment changes public routes, crawler rules, Markdown, or discovery metadata, record the active Firebase App Hosting build and its Git commit. Run the HTTP smoke tests from that commit using Node.js 22:

```bash
READINESS_URL=https://agentgarden.org node --test tests/agent-readiness-http.test.mjs
```

For a local build, run `npm run build` and start `npm run start -- --hostname 127.0.0.1 --port 9012`, then set `READINESS_URL=http://127.0.0.1:9012`. An approved preview URL also works. The suite checks the homepage's HTML/Markdown variants, crawler exclusions and Content Signals, security.txt, advertised API and skill documents, and the MCP and A2A discovery surfaces. The only POST requests initialize or list MCP tools, check rejection of an unauthenticated private read, or query the read-only A2A help endpoint.

Run one Cloudflare URL Scanner check for `https://agentgarden.org/` with **Agent Readiness** enabled and visibility set to **Unlisted**. If account access is unavailable, use the [public Agent Readiness scanner](https://isitagentready.com/) and identify it in the release record. The two views can report different check counts. Compare the level and individual checks with the previous result from the same scanner. Record the dated build, commit, smoke-test result, level, and any regressed checks on the release or in [issue #23](https://github.com/agent-garden/agentGarden/issues/23). Keep private scan IDs, links, and raw reports out of GitHub.


## 5. Verify the Content Security Policy

Before enforcing a CSP change in production, check the browser console in a production build on the homepage, sign-in page, dashboard, and wallet tab. Confirm a fresh email sign-in and a fresh Google sign-in each reach the dashboard. Connect a test wallet, verify the balance display, sign the wallet-linking message, and disconnect. Check that the Solflare connection frame renders. Use a test account and wallet dedicated to verification. Wallet linking uses an off-chain signature and does not require a Solana transaction.

After rollout, confirm the expanded `Content-Security-Policy` response header is present and repeat the browser checks on production. Record the violated directive and blocked origin when triaging console messages. Omit user data, tokens, query strings, and wallet information.

The policy allows inline script blocks for static Next.js hydration and blocks inline event handlers with `script-src-attr 'none'`. Per-request nonces would require dynamic rendering on the affected pages.

## 6. Firebase App Check monitoring

Run `node --test tests/app-check.test.mjs` for offline coverage of browser startup, origin restrictions and unavailable reCAPTCHA scripts.

Use [monitoring mode](https://firebase.google.com/docs/app-check/monitor-metrics) (`UNENFORCED`) for Firestore and Authentication during rollout. The server setting alone does not attest browsers. The client starts after hydration and waits for reCAPTCHA readiness independently of Firebase startup. Early requests can arrive without a token.

1. Check the organization's [reCAPTCHA assessment pricing](https://cloud.google.com/recaptcha/docs/billing-information) before activating live traffic. Register the active Firebase web app with a [score-based reCAPTCHA Enterprise key](https://firebase.google.com/docs/app-check/web/recaptcha-enterprise-provider) restricted to `agentgarden.org` with domain verification on. Keep local and preview domains off the production key.
2. Set `NEXT_PUBLIC_FIREBASE_APP_CHECK_SITE_KEY` to the public site key with `BUILD` availability in `apphosting.yaml`. Keep credentials and debug tokens out of the build. Redeploy from Git. Without this setting, the client skips reCAPTCHA.
3. On desktop and mobile, check for a successful App Check exchange and verified traffic for each service in Firebase. Exercise cold starts, returning sessions, email and Google sign-in, signed-in reads and newsletter signup with test accounts. Check slow and blocked scripts. Record counts and errors without headers, tokens or user details.
4. Before enforcing either service, confirm legitimate clients can obtain tokens **before** their first protected requests. Resolve unverified traffic and test the startup sequence under enforcement in a test project first. Treat enforcement as a separate change for each service.
5. To roll back enforcement, restore `UNENFORCED` and verify access. To stop new client assessments, remove the site key from the build, redeploy and check a fresh browser session.

### Rehearse App Check rejections locally

Use an isolated browser routed exclusively to the local build, demo Auth and Firestore emulators, and a synthetic Enterprise exchange. Keep the production origin allowlist intact. The emulators do not enforce App Check. Simulate a rejected Auth response and use emulator rules to deny a listener until a new connection supplies the local test token. Never send fixture credentials to a live service.

- In the default build, block the script and reject a password or Google sign-in. Restore connectivity or select **Retry verification**. Require a successful exchange and a new user action before signing in. Also test reset, signup and a failed refresh with a cached token.
- Return 403 from the App Check exchange. Confirm **Reload to verify** warns about unsent work. Focus and reconnect must leave the page alone. Click once and check that the URL and sign-in destination survive the reload. A second 403 must leave the button available without looping. After a successful exchange, require a new user action for any failed sign-in or write.
- Stall the widget until it times out. Select **Retry verification** during the cooldown. Check that one retry is scheduled, an earlier recovery cancels it, and the form survives without a page reload.
- Reject a saved-account lookup in both flows. Firebase Auth 11 can silently clear the session. The user must sign in again after verification. For a separate rehearsal build, set `NEXT_PUBLIC_APP_CHECK_AUTH_PREFLIGHT=true` with monitoring configured. Block the script on a signed-in reload, confirm there is no lookup or private UI, then restore the script. Check that one verified lookup restores the same account without a second sign-in. Leave this build flag unset in production during monitoring. It delays Auth initialization and cannot change Firebase service enforcement.
- Deny first document and collection listeners. Confirm the recovery prompt replaces false empty results, then unblock verification. Concurrent reads should share one fresh connection if the original stream predates App Check. Navigate away during recovery and confirm no stale listener returns. Persistent denials stop after one retry. Healthy clients with ordinary rules denials never retry.
- Reject a note, message and endorsement. Verify no success notice or follow-up work, retained drafts, and no automatic resubmission. Manually resubmit after recovery.
- Before considering service enforcement, run the isolated checks below and review ordinary production traffic. If production sign-in or directory reads regress, revert the client release and confirm the prior build is serving with both services still in monitoring mode.

### Test real enforcement in a separate Firebase project

Keep production in monitoring mode. Use a dedicated web app, a score-based Enterprise key restricted to its QA domain, synthetic accounts, and an isolated database. Verify both the project ID and project number before changing any setting. In a private browser harness, substitute only the QA origin and public QA web configuration. Keep the production allowlist unchanged. Do not use debug tokens, emulator endpoints or mocked Firebase responses for this step.

1. Start with both QA services in monitoring mode. Verify email login and a server read of a known test document with and without reCAPTCHA. Allow only a test user to write a designated fixture.
2. Enforce Firestore in QA first. Allow for [propagation](https://firebase.google.com/docs/app-check/enable-enforcement). A fresh browser with reCAPTCHA blocked must report a denied read and the verified control must receive server data. A successful HTTP connection or the presence of an App Check header alone cannot establish this. Confirm a denied write stays absent after verification and succeeds only on manual resubmission.
3. Enforce Auth in QA. Wait for a real unverified sign-in rejection, then check that verification alone does not resubmit credentials. Sign in manually, block the script on reload, and check the saved-session behavior. Use fresh browser contexts for cold-start tests because Firebase may reuse a valid cached token.
4. Rebuild the QA client with the flags below. While blocked, confirm no account lookup or Firestore listener starts. Use **Retry verification** and require one verified account lookup restoring the same user and one verified listener returning the test document. Also interrupt the exchange after the script loads. Cancel an outstanding subscription and check it stays cancelled.
5. Remove test accounts and data. Lock down the QA database and disable unused sign-in methods. Confirm production service modes and release settings separately.

| QA build option | What waits for a token |
| --- | --- |
| `NEXT_PUBLIC_APP_CHECK_AUTH_PREFLIGHT=true` | The first Auth session lookup, which can otherwise clear the saved user on rejection |
| `NEXT_PUBLIC_APP_CHECK_FIRESTORE_PREFLIGHT=true` | Document, collection and admin notification listeners |

These flags are independent and require a configured provider on an allowed origin. They do not change server enforcement. Leave both unset in production during monitoring. One-off reads and user actions still surface their own errors. Never automatically resubmit credentials or a write.
