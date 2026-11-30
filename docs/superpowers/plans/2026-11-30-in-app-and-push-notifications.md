# In-App & Mobile Web Push Notifications — Implementation Plan

## Goal
Add real-time **In-App Notifications** (bell icon + unread badge + notification feed) and **Mobile PWA Web Push Notifications** (VAPID-based background lock-screen alerts on Android Chrome and iOS 16.4+ Home Screen PWAs) for Household partner activity, due bills, and budget cap alerts.

---

## Notification Triggers
1. **Partner Activity (Household)**:
   - Partner logs an expense/income/contribution in Household (`"Ana logged ₱3,500.00 in Groceries"`, `"Ana contributed ₱10,000.00 to Almario Residence"`).
   - Partner joins or leaves the Household.
   - *(Only sent to the other member(s), never back to the actor.)*
2. **Due Bill Reminders**:
   - Recurring bills in `Due Soon` whose `next_due_date` is today or tomorrow (deduplicated per `rule_id + next_due_date` so each cycle only alerts once).
3. **Budget Cap Alerts**:
   - When an expense pushes a category to `>= 80%` or `>= 100%` of its `monthly_cap_minor` (deduplicated per `category_id + cycle_start + threshold`).

---

## Phase 1: In-App Notifications (Bell, Feed & Live SSE)
1. **Schema (`src/ledger.mjs`, `src/ledger-pg.mjs`)**:
   - `notifications (id, user_id, household_id, kind, title, body, link_view, link_scope, dedup_key, is_read, created_at)`
   - User preference columns on `users`: `notify_partner INTEGER/BOOLEAN DEFAULT 1`, `notify_bills INTEGER/BOOLEAN DEFAULT 1`, `notify_budgets INTEGER/BOOLEAN DEFAULT 1`.
   - Methods: `createNotification`, `listNotifications(userId, { limit })`, `markNotificationRead(userId, id)`, `markAllNotificationsRead(userId)`.
2. **Server & SSE (`src/server.mjs`)**:
   - `GET /api/notifications` → `{ items, unreadCount }`
   - `POST /api/notifications/:id/read` and `POST /api/notifications/read-all`
   - Emit SSE `event: notification` via `notifyUser(targetUserId, ...)` whenever a notification is created so the bell badge updates live.
3. **Frontend (`public/index.html`, `public/styles.css`, `public/js/notifications.js`)**:
   - Bell button (`#openNotificationsBtn`) + unread badge (`#notifBadge`) in `.topbar-actions`.
   - Notification dropdown (desktop) / sheet (mobile) with **Mark all read** and tap-to-navigate (`switchView` + `setScope`).

---

## Phase 2: Mobile PWA Web Push (VAPID + Service Worker)
1. **Dependencies & Config (`package.json`, `src/push.mjs`)**:
   - Use `web-push` (or VAPID keys via `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` env vars; auto-generate dev keys if unset or log setup instructions).
   - `push_subscriptions (id, user_id, endpoint UNIQUE, p256dh, auth, user_agent, created_at)` in SQLite & Postgres.
2. **Server Endpoints (`src/server.mjs`)**:
   - `GET /api/push/vapid-public-key`
   - `POST /api/push/subscribe` (saves browser `PushSubscription`)
   - `DELETE /api/push/subscribe` (removes subscription)
   - `POST /api/push/test` (sends a test push to the user's subscribed devices)
   - Automatically clean up `404` / `410 Gone` expired push endpoints.
3. **Service Worker (`public/sw.js`)**:
   - `self.addEventListener('push', ...)` → displays OS notification with `/icons/icon-192.png` and deep-link `data.url`.
   - `self.addEventListener('notificationclick', ...)` → focuses existing PWA tab or opens the target route.
4. **Profile → Notifications Settings (`public/index.html`, `public/js/profile.js`)**:
   - Explicit **"Enable Push Notifications"** toggle (required by iOS Safari 16.4+ user-gesture rule) + iOS "Add to Home Screen" guidance when viewed in mobile Safari browser mode.
   - Toggles for **Partner activity**, **Due bill reminders**, **Budget cap alerts**, and a **Send test notification** button.

---

## Phase 3: Verification
- Unit & HTTP tests in `tests/notifications.test.mjs`:
  - Partner transaction creates notification for spouse only (not actor) and respects `notifyPartner` preference.
  - Budget `80%` / `100%` threshold deduplication per cycle.
  - Due-bill reminder deduplication per `rule_id + next_due_date`.
  - Push subscription CRUD + mocked `web-push` delivery & `410 Gone` cleanup.
