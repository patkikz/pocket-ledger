# PocketLedger — Session Handover (2026-11-30)

## Summary of Work Completed

### 1. Cycle Switcher, Semi-Monthly Cycles & Household Workspace
- **Commit `8d68028`**: Revamped the Overview cycle switcher with 44px touch targets and skeleton loading (`is-cycle-loading`).
- **Commit `2bb3418`**: Added semi-monthly budget cycles (`1st–15th` and `16th–End`), Household shared workspace (`Personal` / `Household` scope switcher), Household **Contribute** shortcut, and revamped Quick Entry UI.
- **Commit `48244a5`**: Added semi-monthly recurring bills, variable-amount **Pay Bill** modal (`#payBillOverlay`), and the **Unpaid Bills** KPI card.
- **Commit `b9d29f1`**: Added smooth sliding pill transitions to the scope switcher and Quick Entry tabs.

### 2. In-App Notifications, Web Push & Cascade Voiding
- **Commit `21c8d3b`**: Added in-app notifications (partner activity, budget cap deduplication at 80%/100%, due bill alerts), mobile Web Push via VAPID (`src/push.mjs`), and Profile notification settings.
- **Commit `6b834f5`**: Moved Notification Settings to a dedicated **Notifications** tab in Profile, and fixed household contribution reversal (`voidTransaction`) so voiding a linked contribution cascades to void the counterpart transaction and recalculate both accounts.

### 3. Brevo Email Sending & Bill Payment Fix
- **Commit `ca05214`**: Added Brevo HTTP API (`POST https://api.brevo.com/v3/smtp/email`) support to `src/mailer.mjs` via `BREVO_API_KEY` and `BREVO_FROM_EMAIL`, prioritized ahead of Resend while keeping Resend and console fallbacks intact (`tests/mailer.test.mjs`).
- **Commit `911e4ba`**: Fixed missing `withButtonLoading` import in `public/js/budgets.js` so **Confirm & Mark Paid** in the Pay Bill modal submits properly, and bumped `CACHE_NAME` in `public/sw.js`.

### 4. Production Performance, Skeleton Loading & Realtime Sync Polish
- **Commit `822faf2`**: Parallelized `getCycleDashboard` Postgres queries via `Promise.all`, added batched `verifyAllAccountsIntegrity`, tuned the `pg.Pool` (`max: 10`, `idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 5000`), added gzip compression + in-memory ETag static caching in `src/server.mjs`, and removed artificial 450ms boot/navigation delays in `public/app.js`.
- **Commit `7bf18a3`**: Eliminated the duplicate `GET /api/dashboard` fetch after `POST /api/transactions` by applying `data.dashboard` directly (`applyDashboardData` in `public/js/dashboard.js`), parallelized `emitTransactionNotifications`, made `notifyScope` non-blocking on transaction saves, and added skeleton loading across **Overview**, **Accounts**, **Activity**, and **Personal / Household** scope switches.
- **Commit `133a44e`**: Added `markLocalDashboardFresh()` in `public/js/realtime.js` / `public/js/dashboard.js` to stop SSE `ledger_updated` self-sync from double-loading `dashboard`, removed the noisy `window.focus` refresh (keeping `visibilitychange` when SSE is closed or `>= 30s` stale), and optimized `reconcileAccountBalance` / `POST /api/accounts/reconcile`.
- **Commit `d091773`**: Combined session + user auth into a single `JOIN` (`getSessionAndUser`), throttled `checkDueBillNotifications` on `GET /api/notifications` (5-minute cooldown, cleared on recurring rule changes), switched `hashPassword` / `verifyPassword` to non-blocking `crypto.scrypt`, batch-inserted starter categories in `registerUser`, and added `household_id`, `recurring_rules`, and `LOWER(email)` Postgres indexes.

## Verification
- `npm test`: **64/64 tests passed** (`0` failed, `0` skipped) across all suites (including `tests/mailer.test.mjs`, `tests/notifications.test.mjs`, `tests/household.test.mjs`, `tests/profile.test.mjs`, `tests/security.test.mjs`, `tests/api-and-ui.test.mjs`).

## Render / Live Environment Notes
- Ensure `BREVO_API_KEY` and `BREVO_FROM_EMAIL` (`Patkikz <kikazaru29@gmail.com>`) are set in **Render Dashboard → Environment** so live verification emails send via Brevo.
- Service Worker cache version is `pocketledger-shell-v40` in `public/sw.js`.
