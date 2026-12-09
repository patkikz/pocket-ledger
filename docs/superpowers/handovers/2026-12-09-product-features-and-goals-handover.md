# PocketLedger — Session Handover (2026-12-09)

## Summary of Work Completed

### 1. Workspace Persona & Engineering Principles
- **Commit `fd802ba`** (rebased onto `origin/master` commit `b6643be`): Added `AGENTS.md` defining the **Senior Full Stack Software Developer** persona and project engineering guidelines (double-entry integrity, SQLite/Postgres parity, query performance, PWA sync, and verification).

### 2. Phase 1 — Pay Bill Account Override
- **Backend (`src/ledger.mjs`, `src/ledger-pg.mjs`):** Updated `postRecurringRule()` to accept an optional `accountId` override while keeping `recurring_rules.account_id` unchanged (validated via `requireOwnedAccount` in `recordTransaction`).
- **Frontend (`public/index.html`, `public/js/budgets.js`):** Added `#payBillAccount` (`Account / Wallet` selector) to `#payBillOverlay`, populated from active accounts and pre-selected to the rule's default account.
- **Tests (`tests/security-and-export.test.mjs`):** Verified alternate wallet debiting, rule default preservation, and cross-tenant rejection.

### 3. Phase 2 — Household Split & Contribution Summary
- **Shared Aggregation & Backend (`src/ledger-shared.mjs`, `src/ledger.mjs`, `src/ledger-pg.mjs`):** Added `buildHouseholdSummary()` and returned `householdSummary` (`totalContributedMinor`, `totalSpentMinor`, and per-member `contributedMinor`, `spentMinor`, `contributionSharePct`) in `getCycleDashboard()` for `household` scope (`null` in `personal`). Postgres runs member queries in the existing `Promise.all` batch.
- **Frontend (`public/index.html`, `public/js/dashboard.js`, `public/js/quick-entry.js`, `public/styles.css`):** Added the `#householdSplitSection` **Partner Split** card in Overview (Household scope only) with a proportional contribution bar, member breakdown, and `+ Contribute` shortcut opening Quick Entry in `CONTRIBUTE` mode.
- **Tests (`tests/household.test.mjs`):** Verified pooled member shares/totals in `household` scope and `null` isolation in `personal` scope.

### 4. Phase 3 — Dedicated Insights Tab (`/insights`) & Inline SVG Charts
- **Shared Aggregation & Backend (`src/ledger-shared.mjs`, `src/ledger.mjs`, `src/ledger-pg.mjs`, `src/server.mjs`):** Added `buildCycleWindows()`, `buildSpendingInsights()`, `getSpendingInsights()` (supporting `MONTHLY` and `SEMI_MONTHLY` cycles, excluding transfers, netting refunds), `GET /api/insights`, and `/insights` in `SPA_ROUTES`.
- **Frontend (`public/index.html`, `public/js/insights.js`, `public/js/state.js`, `public/js/dashboard.js`, `public/app.js`, `public/styles.css`):** Added the 4th **Insights** nav tab and `#view-insights` with cycle-range selector (`3`, `6`, `12` cycles), summary pills, interactive inline SVG **Category Breakdown** donut chart, **Last N Cycles** grouped Income vs. Spending bar chart, and skeleton loading across tab & scope switches.
- **Tests (`tests/insights.test.mjs`):** Verified multi-cycle monthly/semi-monthly bucketing, refund netting, transfer exclusion, household/tenant isolation, and `/insights` SPA route fallback.

### 5. Phase 4 — Savings Goals / Sinking Funds
- **Schema & Parity (`src/ledger-shared.mjs`, `src/ledger.mjs`, `src/ledger-pg.mjs`):** Added `savings_goals` table + `idx_savings_goals_user` / `idx_savings_goals_household` indexes, `formatGoalRow()`, `assertNonNegativeIntegerMinor()`, and `listSavingsGoals`, `getSavingsGoal`, `createSavingsGoal`, `updateSavingsGoal`, and `contributeToSavingsGoal` (recording an atomic double-entry `TRANSFER` to `linkedAccountId` when `sourceAccountId` is provided, maintaining 0-cent drift), plus `savingsGoals` in `getCycleDashboard()`.
- **HTTP API (`src/server.mjs`):** Added `GET /api/goals`, `POST /api/goals`, `PATCH /api/goals/:id`, `DELETE /api/goals/:id` (soft-archive), and `POST /api/goals/:id/contribute`.
- **Frontend (`public/index.html`, `public/js/goals.js`, `public/js/dashboard.js`, `public/js/state.js`, `public/app.js`, `public/styles.css`, `public/sw.js`):** Added **Savings Goals** under **Accounts**, `#goalModalOverlay`, `#contributeGoalOverlay`, Accounts skeleton placeholders, and bumped `CACHE_NAME` to `'pocketledger-shell-v44'` with `/js/insights.js` and `/js/goals.js` in `SHELL_ASSETS`.
- **Tests (`tests/goals.test.mjs`, `tests/postgres-ledger.test.mjs`):** Verified goal CRUD, linked-transfer 0-cent drift, manual progress contributions, cross-tenant & Personal/Household isolation, and Postgres DDL creation.

## Verification
- `npm test`: **72/72 tests passed** (`0` failed, `0` skipped) after rebasing onto `origin/master` (`b6643be`).

## Potential Next Ideas
- Live production smoke check on Render for **Insights**, **Savings Goals**, **Partner Split**, **Pay Bill** account override, and 2-minute PIN background grace lock (`b6643be`).
- Optional **iOS Shortcuts / Android MacroDroid SMS webhook** (`POST /api/ingest/sms`) if automated GCash transaction logging is desired later.
