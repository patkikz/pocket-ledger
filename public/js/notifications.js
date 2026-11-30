import { state, apiFetch, switchView } from './state.js';
import { fetchDashboard, syncScopeThumb } from './dashboard.js';

let cachedNotifications = [];
let initialized = false;

function formatRelativeTime(isoStr) {
  if (!isoStr) return '';
  const diffMs = Date.now() - Date.parse(isoStr);
  if (!Number.isFinite(diffMs) || diffMs < 60000) return 'Just now';
  const mins = Math.floor(diffMs / 60000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return 'Yesterday';
  return `${days}d ago`;
}

function getKindDotColor(kind) {
  if (kind === 'PARTNER_ACTIVITY') return 'var(--text-emerald)';
  if (kind === 'DUE_BILL') return '#f59e0b';
  if (kind === 'BUDGET_ALERT') return 'var(--text-rose)';
  return 'var(--accent-primary)';
}

function renderNotifications(items, unreadCount) {
  const badge = document.getElementById('notifBadge');
  if (badge) {
    badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
    badge.classList.toggle('hidden', unreadCount <= 0);
  }

  const listEl = document.getElementById('notifList');
  if (!listEl) return;

  if (!items || items.length === 0) {
    listEl.innerHTML = `<div class="notif-empty">You're all caught up! No notifications yet.</div>`;
    return;
  }

  listEl.innerHTML = items
    .map((n) => {
      const dotColor = getKindDotColor(n.kind);
      const timeLabel = formatRelativeTime(n.createdAt);
      const sub = n.body ? `${n.body} · ${timeLabel}` : timeLabel;
      return `<button type="button" class="notif-item ${n.isRead ? '' : 'unread'}" data-notif-id="${n.id}" data-link-view="${n.linkView || 'home'}" data-link-scope="${n.linkScope || 'personal'}">
        <span class="notif-dot" style="background:${dotColor};" aria-hidden="true"></span>
        <span class="notif-item-body">
          <span class="notif-item-title"></span>
          <span class="notif-item-sub"></span>
        </span>
        ${n.isRead ? '' : '<span class="notif-unread-dot" aria-hidden="true"></span>'}
      </button>`;
    })
    .join('');

  listEl.querySelectorAll('.notif-item').forEach((btn, idx) => {
    const item = items[idx];
    if (!item) return;
    btn.querySelector('.notif-item-title').textContent = item.title;
    const timeLabel = formatRelativeTime(item.createdAt);
    btn.querySelector('.notif-item-sub').textContent = item.body ? `${item.body} · ${timeLabel}` : timeLabel;
  });
}

export async function fetchNotifications() {
  try {
    const res = await apiFetch('/api/notifications?limit=30', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    cachedNotifications = data.items || [];
    renderNotifications(cachedNotifications, Number(data.unreadCount || 0));
  } catch {
    // ignore background fetch errors
  }
}

export function closeNotificationsDropdown() {
  const dropdown = document.getElementById('notifDropdown');
  const btn = document.getElementById('openNotificationsBtn');
  if (dropdown) dropdown.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

export function initNotificationHandlers() {
  if (initialized) return;
  initialized = true;

  const openBtn = document.getElementById('openNotificationsBtn');
  const dropdown = document.getElementById('notifDropdown');
  if (!openBtn || !dropdown) return;

  openBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const willOpen = dropdown.classList.contains('hidden');
    document.getElementById('profileDropdown')?.classList.add('hidden');
    document.getElementById('openProfileBtn')?.setAttribute('aria-expanded', 'false');
    dropdown.classList.toggle('hidden', !willOpen);
    openBtn.setAttribute('aria-expanded', String(willOpen));
    if (willOpen) fetchNotifications();
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.notif-menu-wrap')) {
      closeNotificationsDropdown();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeNotificationsDropdown();
  });

  document.getElementById('markAllNotifsReadBtn')?.addEventListener('click', async () => {
    try {
      const res = await apiFetch('/api/notifications/read-all', { method: 'POST' });
      if (!res.ok) return;
      cachedNotifications = cachedNotifications.map((n) => ({ ...n, isRead: true }));
      renderNotifications(cachedNotifications, 0);
    } catch {
      // ignore
    }
  });

  document.getElementById('notifList')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-notif-id]');
    if (!btn) return;
    const notifId = btn.dataset.notifId;
    const linkView = btn.dataset.linkView || 'home';
    const linkScope = btn.dataset.linkScope === 'household' && state.user?.household ? 'household' : 'personal';

    try {
      await apiFetch(`/api/notifications/${notifId}/read`, { method: 'POST' });
      cachedNotifications = cachedNotifications.map((n) => (n.id === notifId ? { ...n, isRead: true } : n));
      const unreadCount = cachedNotifications.filter((n) => !n.isRead).length;
      renderNotifications(cachedNotifications, unreadCount);
    } catch {
      // ignore
    }

    closeNotificationsDropdown();
    let scopeChanged = false;
    if (linkScope !== state.activeScope) {
      state.activeScope = linkScope;
      scopeChanged = true;
      try { localStorage.setItem('pl_scope', linkScope); } catch {}
      document.querySelectorAll('.scope-pill').forEach((b) => {
        b.classList.toggle('active', b.dataset.scope === linkScope);
      });
      syncScopeThumb();
    }
    if (state.activeView !== linkView) {
      switchView(linkView);
    }
    if (scopeChanged) {
      await fetchDashboard();
    }
  });
}
