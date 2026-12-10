# PocketLedger — Session Handover (2026-12-10)

## Summary of Work Completed

### 1. Mobile Insights Chart Responsiveness & Overflow Fixes
- **Commit `cb93684`:** Fixed mobile layout issues on `#view-insights` in `public/styles.css` and `public/js/insights.js`:
  - Forced `.insights-grid` to `1fr`, stacked `.insights-donut-wrap` vertically with a full-width legend, arranged `.insights-summary-row` into a balanced 2-column + full-width `Top spend` grid on `<= 680px`.
  - Added horizontal scrolling (`.insights-bars-wrap`) and increased per-cycle SVG width (`cycles.length * 54`) with `min-width` for `> 6` cycles so 12-cycle charts stay legible and auto-scroll to the latest cycle.
- **Commit `021de92`:** Prevented long category names (e.g., `"Patpat Birthday Photo Coverage & Photobooth"`) from blowing out `.insights-card` and viewport width by adding `flex: 1 1 0%; min-width: 0;` to `.insights-legend-left`, `flex-shrink: 0` to `.insights-legend-right`, and `min-width: 0; max-width: 100%; overflow: hidden` on `.insights-card`.

### 2. Mobile Floating Icon-Only Bottom Navigation
- **Commit `8aec8a8`:** Redesigned `.main-nav` on mobile (`<= 680px`) into a centered floating glass pill at the bottom of the viewport (`env(safe-area-inset-bottom)`-aware) with icon-only tabs (`22×22`, bold stroke, `aria-label` + `title` preserved in `public/index.html`):
  - Moved `.topbar` `background` and `backdrop-filter` into `.topbar::before` in `public/styles.css` so `position: fixed` on `.main-nav` anchors to the viewport.
  - Added `.main-nav::before` sliding highlight pill driven by `--nav-index` in `switchView()` (`public/js/state.js`) with smooth `transform` and icon scale/stroke transitions (respecting `prefers-reduced-motion`).
  - Added Facebook-style passive `window` `scroll` listener in `public/app.js` (`8px` threshold) to hide `.main-nav` (`.nav-hidden`) on scroll down and reveal it on scroll up or near the top (`<= 16px`).

### 3. Insights Quick Wins & Phase 2 Analytics
- **Commit `d6fa4c9`:**
  - **Quick Wins (`public/js/insights.js`, `public/styles.css`):**
    - Tap-to-inspect cycle bars (`data-insight-cycle`) with inline `In · Out · Net (%)` detail readout below the chart.
    - `Bars | Net` mode toggle on the trend card (`trendMode = 'bars' | 'net'`) adding a zero-baseline surplus/deficit bar chart.
    - Cycle-over-cycle `↑ / ↓ vs last` delta subtitles under category names in the donut legend.
    - `View <Category> in Activity →` drill-down link when a category slice/row is selected, pre-filling `#activitySearchInput` and navigating to Activity.
  - **Phase 2 Backend & Parity (`src/ledger-shared.mjs`, `src/ledger.mjs`, `src/ledger-pg.mjs`):**
    - Extended `buildSpendingInsights()` and kept SQLite/Postgres `getSpendingInsights()` in parity (expanding the existing `txRows` query and batching `accounts` inside `Promise.all` in Postgres) to return:
      - `pace` (`totalDays`, `elapsedDays`, `remainingDays`, `progressPct`, `dailyBurnMinor`, `projectedSpentMinor`)
      - `topExpenses` (top 5 `EXPENSE` transactions in the current cycle)
      - `walletBreakdown` (per-account net spend after refunds, transfers excluded, with `sharePct`)
  - **Phase 2 Frontend & SW (`public/index.html`, `public/js/insights.js`, `public/styles.css`, `public/sw.js`):**
    - Added **Cycle Pace & Projection** (`#insightsPaceCard`), **Biggest Expenses** (`#insightsTopExpensesCard`), and **Spend by Wallet** (`#insightsWalletsCard`) cards with skeleton placeholders.
    - Bumped `CACHE_NAME` in `public/sw.js` to `'pocketledger-shell-v50'`.
  - **Tests (`tests/insights.test.mjs`):** Added assertions for `pace`, `topExpenses`, and `walletBreakdown`.

## Verification
- `npm test`: **72/72 tests passed** (`0` failed, `0` skipped) as of commit `d6fa4c9`.

## Potential Next Ideas
- **Brevo Custom Domain:** Add a custom domain with **DKIM** and **DMARC** DNS records in Brevo and update `BREVO_FROM_EMAIL` on Render so verification/notification emails stop landing in Spam.
- **Live Production Smoke Check on Render:** Verify the floating bottom nav, `pocketledger-shell-v50` SW update, Insights Phase 2 cards, Savings Goals, and Partner Split on mobile PWA.
- **Automated GCash SMS Webhook (`POST /api/ingest/sms`):** Optional endpoint for iOS Shortcuts / Android MacroDroid auto-logging.
