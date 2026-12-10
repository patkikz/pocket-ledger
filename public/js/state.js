import { openModal, closeModal, closeAllModals } from './modal.js';
export { openModal, closeModal, closeAllModals };

export function getTodayIsoDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export const state = {
  user: null,
  demoEnabled: false,
  authMode: 'login',
  currencyCode: 'USD',
  referenceDate: getTodayIsoDate(),
  activeScope: 'personal',
  activeView: 'home',
  activeAccountTab: 'preferences',
  historyFilter: 'ALL',
  searchQuery: '',
  txType: 'EXPENSE',
  digitsMinor: 0,
  selectedAccountId: null,
  selectedDestinationAccountId: null,
  selectedCategoryId: null,
  dashboard: null,
  insightsCycles: 6,
  activity: {
    items: [],
    totalCount: 0,
    hasMore: false,
    nextOffset: 0,
    isLoading: false,
    loadedOnce: false,
  },
};

const CURRENCY_SYMBOLS = {
  USD: '$',
  PHP: '₱',
  EUR: '€',
  GBP: '£',
};

let onAuthRequired = null;
let onViewChange = null;

export function setAuthRequiredHandler(fn) {
  onAuthRequired = fn;
}

export function setViewChangeHandler(fn) {
  onViewChange = fn;
}

export async function withButtonLoading(btn, loadingText, fn) {
  if (!btn || btn.disabled) return;
  const span = btn.querySelector('span');
  const originalText = span ? span.textContent : btn.textContent;
  btn.disabled = true;
  if (span) span.textContent = loadingText;
  else btn.textContent = loadingText;
  try {
    return await fn();
  } finally {
    btn.disabled = false;
    if (span) span.textContent = originalText;
    else btn.textContent = originalText;
  }
}

export function formatMoney(amountMinor, currencyCode = state.currencyCode) {
  const sym = CURRENCY_SYMBOLS[currencyCode] || `${currencyCode} `;
  const isNeg = amountMinor < 0;
  const abs = Math.abs(amountMinor);
  const whole = Math.floor(abs / 100).toLocaleString('en-US');
  const cents = String(abs % 100).padStart(2, '0');
  return `${isNeg ? '-' : ''}${sym}${whole}.${cents}`;
}

export function showToast(msg, isError = false) {
  const toast = document.getElementById('toastBanner');
  const iconSvg = isError
    ? '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>'
    : '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>';
  toast.innerHTML = `<span class="toast-icon">${iconSvg}</span><span class="toast-msg"></span><button type="button" class="toast-close" aria-label="Dismiss"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>`;
  toast.querySelector('.toast-msg').textContent = msg;
  toast.querySelector('.toast-close').addEventListener('click', () => {
    clearTimeout(showToast._timer);
    toast.classList.add('hidden');
  });
  toast.classList.toggle('error', isError);
  toast.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    toast.classList.add('hidden');
  }, 4000);
}

export function parseRoute(pathname = window.location.pathname) {
  const clean = (pathname || '/').replace(/\/+$/, '') || '/';
  if (clean === '/accounts') return { viewName: 'accounts', accountTab: 'preferences' };
  if (clean === '/activity') return { viewName: 'history', accountTab: 'preferences' };
  if (clean === '/insights') return { viewName: 'insights', accountTab: 'preferences' };
  if (clean === '/profile/security' || clean === '/account/security') return { viewName: 'profile', accountTab: 'security' };
  if (clean === '/profile/notifications' || clean === '/account/notifications') return { viewName: 'profile', accountTab: 'notifications' };
  if (clean === '/profile' || clean === '/profile/preferences' || clean === '/account' || clean === '/account/preferences') {
    return { viewName: 'profile', accountTab: 'preferences' };
  }
  return { viewName: 'home', accountTab: 'preferences' };
}

export function buildRoutePath(viewName, accountTab = 'preferences') {
  if (viewName === 'accounts') return '/accounts';
  if (viewName === 'history') return '/activity';
  if (viewName === 'insights') return '/insights';
  if (viewName === 'profile') {
    if (accountTab === 'security') return '/profile/security';
    if (accountTab === 'notifications') return '/profile/notifications';
    return '/profile';
  }
  return '/';
}

export function switchView(viewName, { push = true, accountTab = state.activeAccountTab } = {}) {
  state.activeView = viewName;
  state.activeAccountTab = accountTab || 'preferences';
  let activeIdx = 0;
  document.querySelectorAll('.nav-tab').forEach((tab, idx) => {
    const isActive = tab.dataset.view === viewName;
    tab.classList.toggle('active', isActive);
    if (isActive) activeIdx = idx;
  });
  const mainNav = document.querySelector('.main-nav');
  if (mainNav) {
    mainNav.style.setProperty('--nav-index', String(activeIdx));
    mainNav.classList.toggle('hidden', viewName === 'profile');
    mainNav.classList.remove('nav-hidden');
  }
  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });
  if (viewName === 'profile') {
    document.querySelectorAll('.account-nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.accountTab === state.activeAccountTab);
    });
    document.querySelectorAll('.account-tab-panel').forEach((panel) => {
      panel.classList.toggle('hidden', panel.id !== `accountTab-${state.activeAccountTab}`);
    });
  }
  if (push && typeof window !== 'undefined' && window.history?.pushState) {
    const nextPath = buildRoutePath(viewName, state.activeAccountTab);
    if (window.location.pathname !== nextPath) {
      window.history.pushState({ viewName, accountTab: state.activeAccountTab }, '', nextPath);
    }
  }
  if (onViewChange) onViewChange(viewName);
}

const SCOPED_API_PREFIXES = [
  '/api/dashboard',
  '/api/insights',
  '/api/goals',
  '/api/transactions',
  '/api/accounts',
  '/api/categories',
  '/api/recurring',
  '/api/export.csv',
];

export function withScope(url, scope = state.activeScope) {
  if (scope !== 'household') return url;
  const isScoped = SCOPED_API_PREFIXES.some((p) => url.startsWith(p));
  if (!isScoped || /[?&]scope=/.test(url)) return url;
  return url + (url.includes('?') ? '&' : '?') + 'scope=household';
}

export async function apiFetch(url, opts = {}) {
  const res = await fetch(withScope(url), opts);
  if (res.status === 401) {
    if (onAuthRequired) onAuthRequired();
    const err = new Error('Authentication required');
    err.isAuthError = true;
    throw err;
  }
  return res;
}

export function handleActionError(err, fallbackMsg = 'Request failed') {
  if (err?.isAuthError) return;
  showToast(err?.message || fallbackMsg, true);
}

export async function readErrorMessage(res, fallbackMsg) {
  const data = await res.json().catch(() => ({}));
  return data.error || fallbackMsg;
}

export function applyTheme(theme = 'system') {
  const mode = theme === 'light' || theme === 'dark' ? theme : 'system';
  try {
    localStorage.setItem('pl_theme', mode);
  } catch {
    // ignore storage errors in restricted contexts
  }
  const resolved = mode === 'system'
    ? (window.matchMedia?.('(prefers-color-scheme: light)')?.matches ? 'light' : 'dark')
    : mode;
  document.documentElement.dataset.theme = resolved;
}

export function getUserInitials(user) {
  const source = (user?.displayName || user?.email || '?').trim();
  if (!source) return '?';
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}
