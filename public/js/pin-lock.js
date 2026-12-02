import { state, apiFetch, showToast, getUserInitials } from './state.js';

export const BACKGROUND_LOCK_MS = 2 * 60 * 1000;

let enteredPin = '';
let verifying = false;
let lockoutTimer = null;
let hiddenAtMs = null;

function formatCountdown(totalSeconds) {
  const s = Math.max(0, Math.ceil(totalSeconds));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  if (mins === 0) return `${secs}s`;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

function setPinKeypadDisabled(disabled) {
  document.querySelectorAll('#pinLockOverlay [data-pin-key]').forEach((btn) => {
    btn.disabled = disabled;
  });
}

function stopPinCountdown() {
  if (lockoutTimer) {
    clearInterval(lockoutTimer);
    lockoutTimer = null;
  }
  setPinKeypadDisabled(false);
}

function startPinCountdown(retryAfterSeconds) {
  stopPinCountdown();
  let remaining = Math.max(1, Math.ceil(Number(retryAfterSeconds) || 60));
  setPinKeypadDisabled(true);
  setPinError(`PIN locked. Try again in ${formatCountdown(remaining)}.`);

  lockoutTimer = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      stopPinCountdown();
      setPinError('');
      return;
    }
    setPinError(`PIN locked. Try again in ${formatCountdown(remaining)}.`);
  }, 1000);
}

export function isStandalonePwa() {
  if (typeof window === 'undefined') return false;
  return Boolean(
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    window.matchMedia?.('(display-mode: minimal-ui)')?.matches ||
    window.matchMedia?.('(display-mode: fullscreen)')?.matches ||
    window.navigator?.standalone === true
  );
}

function renderDots() {
  const dotsEl = document.getElementById('pinDots');
  if (!dotsEl) return;
  if (dotsEl.children.length !== 4) {
    dotsEl.innerHTML = '<span class="pin-dot"></span><span class="pin-dot"></span><span class="pin-dot"></span><span class="pin-dot"></span>';
  }
  for (let i = 0; i < 4; i += 1) {
    dotsEl.children[i].classList.toggle('filled', i < enteredPin.length);
  }
}

function triggerDotShake() {
  const dotsEl = document.getElementById('pinDots');
  if (!dotsEl) return;
  dotsEl.classList.remove('shake');
  void dotsEl.offsetWidth;
  dotsEl.classList.add('shake');
}

function setPinError(msg = '') {
  const errEl = document.getElementById('pinLockError');
  if (!errEl) return;
  errEl.textContent = msg;
  errEl.classList.toggle('hidden', !msg);
  if (!msg) {
    document.getElementById('toastBanner')?.classList.add('hidden');
  }
}

export function clearPinSession() {
  stopPinCountdown();
  hiddenAtMs = null;
  enteredPin = '';
  document.getElementById('pinLockOverlay')?.classList.add('hidden');
}

export function shouldLockAfterBackground(backgroundedAtMs, nowMs = Date.now(), graceMs = BACKGROUND_LOCK_MS) {
  if (typeof backgroundedAtMs !== 'number' || !Number.isFinite(backgroundedAtMs)) return false;
  return nowMs - backgroundedAtMs >= graceMs;
}

function isAppLocked() {
  const overlay = document.getElementById('pinLockOverlay');
  return Boolean(overlay && !overlay.classList.contains('hidden'));
}

function markAppBackgrounded(nowMs = Date.now()) {
  if (!state.user?.hasPin || !isStandalonePwa()) return;
  if (hiddenAtMs === null) {
    hiddenAtMs = nowMs;
  }
}

function checkBackgroundLockTimeout(nowMs = Date.now()) {
  if (document.visibilityState === 'hidden') return;
  const backgroundedAt = hiddenAtMs;
  hiddenAtMs = null;
  if (!state.user?.hasPin || !isStandalonePwa()) return;
  if (isAppLocked()) return;
  if (shouldLockAfterBackground(backgroundedAt, nowMs)) {
    lockAppNow(state.user);
  }
}

export function lockAppNow(user = state.user) {
  if (!user?.hasPin || !isStandalonePwa()) return;
  enteredPin = '';
  setPinError('');
  renderDots();
  const avatarEl = document.getElementById('pinLockAvatar');
  if (avatarEl) {
    avatarEl.textContent = getUserInitials(user);
    avatarEl.style.background = user.avatarColor || '#6366f1';
  }
  const label = document.getElementById('pinLockUserLabel');
  if (label) {
    const rawName = user.displayName || (user.email ? user.email.split('@')[0] : '');
    const firstName = rawName.trim().split(/\s+/)[0];
    label.textContent = firstName ? `Welcome back, ${firstName}` : 'Welcome back';
  }
  document.getElementById('pinLockOverlay')?.classList.remove('hidden');
}

export function requirePinIfEnabled(user) {
  if (!user?.hasPin || !isStandalonePwa()) {
    clearPinSession();
    return;
  }
  lockAppNow(user);
}

async function submitPin() {
  if (verifying || enteredPin.length < 4) return;
  verifying = true;
  renderDots();
  setPinError('');
  try {
    const res = await apiFetch('/api/auth/pin/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin: enteredPin }),
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      const msg = errData.error || 'Incorrect PIN. Please try again.';
      enteredPin = '';
      renderDots();
      triggerDotShake();
      if (res.status === 429 || (errData.retryAfterSeconds && errData.attemptsRemaining === 0)) {
        const secs = errData.retryAfterSeconds || Number(res.headers.get('retry-after')) || 900;
        startPinCountdown(secs);
      } else {
        setPinError(msg);
      }
      showToast(msg, true);
      return;
    }
    stopPinCountdown();
    hiddenAtMs = null;
    enteredPin = '';
    renderDots();
    setPinError('');
    document.getElementById('pinLockOverlay')?.classList.add('hidden');
  } catch {
    setPinError('Unable to verify PIN right now.');
  } finally {
    verifying = false;
    renderDots();
  }
}

export function initPinLockHandlers() {
  const overlay = document.getElementById('pinLockOverlay');
  if (!overlay) return;

  overlay.addEventListener('pointerdown', (e) => {
    const keyBtn = e.target.closest('[data-pin-key]');
    if (!keyBtn || keyBtn.disabled) return;
    e.preventDefault();
    const key = keyBtn.dataset.pinKey;
    setPinError('');
    if (key === 'clear') {
      enteredPin = '';
    } else if (key === 'back') {
      enteredPin = enteredPin.slice(0, -1);
    } else if (/^\d$/.test(key) && enteredPin.length < 4) {
      enteredPin += key;
    }
    renderDots();
    if (enteredPin.length === 4) submitPin();
  });

  document.getElementById('pinLogoutBtn')?.addEventListener('click', () => {
    clearPinSession();
    document.getElementById('logoutBtn')?.click();
    showToast('Signed out.');
  });

  document.addEventListener('keydown', (e) => {
    if (overlay.classList.contains('hidden')) return;
    if (/^\d$/.test(e.key) && enteredPin.length < 4) {
      setPinError('');
      enteredPin += e.key;
      renderDots();
      if (enteredPin.length === 4) submitPin();
    } else if (e.key === 'Backspace') {
      enteredPin = enteredPin.slice(0, -1);
      renderDots();
    } else if (e.key === 'Enter' && enteredPin.length >= 4) {
      submitPin();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      markAppBackgrounded();
    } else if (document.visibilityState === 'visible') {
      checkBackgroundLockTimeout();
    }
  });

  window.addEventListener('pagehide', () => {
    markAppBackgrounded();
  });

  window.addEventListener('pageshow', (e) => {
    if (e.persisted) {
      checkBackgroundLockTimeout();
    }
  });

  window.addEventListener('focus', () => {
    checkBackgroundLockTimeout();
  });
}
