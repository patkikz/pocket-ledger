# Household Workspace, Personal→Household Contribute Shortcut & Semi-Monthly Cycles — Implementation Plan

## Goal
Support a dual-workspace model (**Personal** + **Household**) so couples/partners can pool their budgets (e.g. 15th & 30th salaries) into a shared Household ledger while keeping private Personal accounts, plus an optional **Semi-Monthly** budget cycle (`1st–15th` and `16th–End of month`). Solo users with no household continue to see only **Personal**.

---

## Phase 1: Semi-Monthly Budget Cycles (`1st–15th` & `16th–End`)
1. **Schema & Migration (`src/ledger.mjs`, `src/ledger-pg.mjs`)**
   - Add `budget_cycle_frequency TEXT NOT NULL DEFAULT 'MONTHLY'` (`'MONTHLY' | 'SEMI_MONTHLY'`) to `users` (and `households` in Phase 2).
   - Return `budgetCycleFrequency` from `getUser()` and accept it in `updateUserProfile()`.
2. **Cycle Window Math (`getBudgetCycleWindow`)**
   - For `'MONTHLY'`: existing `budgetCycleStartDay` (1–28) behavior.
   - For `'SEMI_MONTHLY'`:
     - If `day <= 15`: `cycleStart = YYYY-MM-01`, `cycleEnd = YYYY-MM-15`.
     - If `day >= 16`: `cycleStart = YYYY-MM-16`, `cycleEnd = YYYY-MM-<lastDayOfMonth>`.
   - Previous cycle calculation in `getCycleDashboard()` steps back 1 half-month (16th→1st of same month, or 1st→16th of prior month).
3. **Frontend (`public/js/dashboard.js`, `public/js/profile.js`, `public/index.html`)**
   - Add `Cycle Frequency` selector (`Monthly` vs `Semi-Monthly (1st–15th & 16th–End)`) in **Profile → Preferences** (hide/disable `Budget reset day` when `Semi-Monthly` is active).
   - Update `shiftReferenceMonth(delta)` so `‹` / `›` steps by half-month when `budgetCycleFrequency === 'SEMI_MONTHLY'`.
4. **Tests (`tests/ledger-core.test.mjs`, `tests/edit-and-insights.test.mjs`)**
   - Verify `1st–15th` and `16th–28/30/31` boundaries (including Feb/leap year), cycle-over-cycle deltas, and `PATCH /api/profile` validation.

---

## Phase 2: Household Workspace, Invites & `[ Personal | Household ]` Switcher
1. **Schema & Migration (`src/ledger.mjs`, `src/ledger-pg.mjs`)**
   - New tables:
     - `households (id, name, currency_code, budget_cycle_frequency, budget_cycle_start_day, created_by, created_at)`
     - `household_members (household_id, user_id, role, joined_at)` (`role`: `'OWNER' | 'MEMBER'`)
     - `household_invites (id, household_id, code, invited_email, expires_at, created_by, used_at, created_at)`
   - Add nullable `household_id TEXT` to `accounts`, `categories`, `transactions`, `ledger_entries`, and `recurring_rules`:
     - `household_id IS NULL` → Personal ledger (scoped to `user_id`).
     - `household_id = <id>` → Household ledger (scoped to verified `household_members`).
2. **Backend API & Realtime (`src/server.mjs`, `src/ledger.mjs`, `src/ledger-pg.mjs`)**
   - `GET /api/household`, `POST /api/household` (creates household + seeds starter categories), `POST /api/household/invite` (6-char code + optional Resend email), `POST /api/household/join`, `POST /api/household/leave`.
   - Scope dashboard, accounts, categories, transactions, recurring rules, and CSV export by `?scope=personal|household` (default `personal`, verifying membership when `household`).
   - Broadcast SSE `ledger_updated` to all `household_members` when a Household mutation occurs.
3. **Frontend UI (`public/index.html`, `public/js/profile.js`, `public/js/dashboard.js`, `public/styles.css`)**
   - Render `[ Personal | Household ]` pill switcher only when `user.household` exists.
   - Show author initials badge on Household transactions (`transactions.user_id`).
   - Add **Household** section in **Profile** for creating, inviting, joining via 6-char code, and leaving.
4. **Tests**
   - Multi-user household isolation (User C cannot access User A+B's household), invite expiry/reuse guards, and SSE broadcast to both members.

---

## Phase 3: Personal → Household "Contribute" Transfer Shortcut
1. **Atomic Cross-Ledger Endpoint (`POST /api/household/contribute`)**
   - Validates `personalAccountId` (owned by `userId` with `household_id IS NULL`) and `householdAccountId` (owned by user's `household_id`), plus integer `amountMinor > 0`, `occurredOn`, and optional `note`.
   - Inside a single DB transaction (`runInTransaction`), records:
     1. Outflow in Personal (`EXPENSE` or `CONTRIBUTION` to a `"Household Contribution"` category, updating `personalAccountId` balance).
     2. Inflow in Household (`INCOME` / contribution into `householdAccountId`, updating `householdAccountId` balance).
   - Maintains 0-cent ledger drift on both Personal and Household ledgers, and broadcasts SSE to both Personal (user) and Household (all members).
2. **Frontend Quick-Entry Shortcut**
   - When the user belongs to a Household, add a **"To Household"** tab/action in Quick Entry (`#quickEntryOverlay`) to pick Personal source account → Household destination account → amount → **Contribute**.
3. **Tests**
   - Verify atomic rollback on invalid account/scope, 0-cent drift on both ledgers after contribute + voiding, and updated Safe-to-Spend on both Personal and Household dashboards.
