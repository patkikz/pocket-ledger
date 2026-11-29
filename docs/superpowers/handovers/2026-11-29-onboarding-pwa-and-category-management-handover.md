# PocketLedger — Session Handover (2026-11-29)

## Summary of Work Completed

### 1. First-Time 3-Step Onboarding Wizard & Full-Page Overlays
- **Commit `b110bd9`**: Added `public/js/onboarding.js` and `#onboardingOverlay` in `public/index.html` with a 3-step setup flow (Profile, First Account, Monthly Budget) using translucent glass surfaces over ambient background glows.
- **Commit `6d2ec79`**: Locked both `html` and `body` (`overflow: hidden; height: 100dvh;`) whenever `#onboardingOverlay` or `#pinLockOverlay` is visible so full-page overlays never show a background scrollbar.

### 2. PWA Icons, iOS Home Screen Icon & Mobile Zoom Lock
- **Commit `5a62f52`**: Regenerated `public/icons/icon-192.png` and `public/icons/icon-512.png` from the gradient wallet `public/icons/icon.svg`.
- **Commit `d795c36`**: Added opaque 180×180 `public/icons/apple-touch-icon.png` (`#090d16` background) and cache-busted `apple-touch-icon` links (`?v=2`) in `public/index.html`.
- **Commit `06cf5c4`**: Disabled mobile & standalone PWA pinch/double-tap zoom via `<meta name="viewport">` (`maximum-scale=1, user-scalable=no`), `touch-action: pan-x pan-y` on `html, body` in `public/styles.css`, and WebKit `gesture*` listeners in `public/app.js`.

### 3. Category Management, Swipe-Left Actions & Custom Ordering
- **Commit `3df1a60`**: Added soft-archive category deletion (`is_archived` on `categories`, `DELETE /api/categories/:id`, mobile swipe-left trash reveal, desktop trash button, and warning `confirmDialog`).
- **Commit `82b51cf`**:
  - **Restore Archived Categories**: `getCycleDashboard` in `src/ledger.mjs` and `src/ledger-pg.mjs` returns `archivedCategories`; `public/js/dashboard.js` and `public/js/budgets.js` render a collapsible **Archived categories (N)** bar with **Restore** buttons (`PATCH /api/categories/:id` `{ isArchived: false }`).
  - **Immediate Delete UI Sync**: `public/js/budgets.js` updates `state.dashboard.categories` and calls `renderAll()` immediately on `DELETE /api/categories/:id` success before `fetchDashboard()` syncs.
  - **Shared Swipe-Left Gesture**: Extracted `public/js/swipe.js` (`attachSwipeLeft`) and applied swipe-left trash/undo actions to **Recurring Bills** (`#recurringList`) and **Activity Transactions** (`#fullTxList`).
  - **Category Color Picker & Custom Order**: Added `sort_order` + `PATCH /api/categories/reorder` in `src/ledger.mjs`, `src/ledger-pg.mjs`, and `src/server.mjs`; added a 7-color badge swatch picker in `#categoryModalOverlay` and a **Reorder / Done** (`↑` / `↓`) mode in Monthly Budgets.
  - **Service Worker**: Added `/js/swipe.js` to `SHELL_ASSETS` and bumped `CACHE_NAME` to `'pocketledger-shell-v18'` in `public/sw.js`.
- **Commit `1346039`**:
  - **Postgres Reorder Fix**: Fixed `reorderCategories` in `src/ledger-pg.mjs` to use `queryOne`, `query`, and `queryAll` directly inside `runInTransaction(async () => { ... })` (fixing `txQuery is not a function`).
  - **Mobile Activity Cleanup**: Hid the redundant inline `.tx-actions [data-void-tx]` (**Undo**) button on mobile (`<= 680px`) in `public/styles.css` since the swipe-left slider handles it, and bumped `CACHE_NAME` to `'pocketledger-shell-v19'` in `public/sw.js`.

## Verification
- `npm test`: **58/58 tests passed** (`0` failed, `0` skipped), including new assertions in `tests/edit-and-insights.test.mjs` for `DELETE /api/categories/:id`, `archivedCategories`, restoring + updating color, and `PATCH /api/categories/reorder`.

## Next Checks on Live / Device
1. Remove any previously pinned iOS Home Screen icon, hard-refresh Safari, and re-add to Home Screen to verify `apple-touch-icon.png?v=2`.
2. Verify pinch-zoom lock, full-page PIN lock (no scrollbar), category swipe-left delete, restore archived categories, color picker, and category reordering on mobile & desktop.
