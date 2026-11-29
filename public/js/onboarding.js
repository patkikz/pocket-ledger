import {
  state,
  apiFetch,
  showToast,
  formatMoney,
  withButtonLoading,
  handleActionError,
  readErrorMessage,
  getUserInitials,
} from './state.js';
import { fetchDashboard } from './dashboard.js';

let currentStep = 0;
let selectedColor = '#6366f1';
let selectedAccountType = 'CASH_CHECKING';
let initialized = false;

function getSkipKey(userId) {
  return `pl_onboarding_skipped_${userId}`;
}

function isSkipped(userId) {
  if (!userId) return true;
  try {
    return sessionStorage.getItem(getSkipKey(userId)) === '1';
  } catch {
    return false;
  }
}

function markSkipped(userId) {
  if (!userId) return;
  try {
    sessionStorage.setItem(getSkipKey(userId), '1');
  } catch {
    // ignore storage errors
  }
}

function showStep(n) {
  const dirClass = n >= currentStep ? 'ob-anim-forward' : 'ob-anim-back';
  currentStep = n;
  const steps = [
    document.getElementById('obStep1'),
    document.getElementById('obStep2'),
    document.getElementById('obStep3'),
  ];
  const pills = [
    document.getElementById('obPill0'),
    document.getElementById('obPill1'),
    document.getElementById('obPill2'),
  ];
  steps.forEach((el, idx) => {
    if (!el) return;
    el.classList.remove('ob-anim-forward', 'ob-anim-back');
    if (idx === n) {
      el.classList.remove('hidden');
      void el.offsetWidth;
      el.classList.add(dirClass);
    } else {
      el.classList.add('hidden');
    }
  });
  pills.forEach((pill, idx) => {
    if (!pill) return;
    pill.classList.remove('active', 'done');
    if (idx === n) pill.classList.add('active');
    else if (idx < n) pill.classList.add('done');
  });
}

function syncPreviewAvatar(user) {
  const nameVal = document.getElementById('obNameInput')?.value.trim();
  const avatarEl = document.getElementById('obPreviewAvatar');
  if (!avatarEl) return;
  avatarEl.textContent = getUserInitials({ displayName: nameVal, email: user?.email });
  avatarEl.style.background = selectedColor;
}

function syncSummary() {
  const name = document.getElementById('obAccNameInput')?.value.trim() || 'Account';
  const balNum = Number(document.getElementById('obAccBalInput')?.value || 0);
  const currency = document.getElementById('obCurrencySelect')?.value || state.currencyCode || 'USD';
  const minor = Number.isFinite(balNum) ? Math.round(balNum * 100) : 0;
  const el = document.getElementById('obSummaryText');
  if (el) {
    el.textContent = `${name} · ${formatMoney(minor, currency)}`;
  }
}

export function maybeShowOnboarding(user, accounts = []) {
  const overlay = document.getElementById('onboardingOverlay');
  if (!overlay || !user) return;
  if (accounts.length > 0 || isSkipped(user.id)) {
    overlay.classList.add('hidden');
    return;
  }

  selectedColor = user.avatarColor || '#6366f1';
  selectedAccountType = 'CASH_CHECKING';
  document.getElementById('obNameInput').value = user.displayName || '';
  document.getElementById('obCurrencySelect').value = user.homeCurrencyCode || 'USD';
  document.getElementById('obCycleDaySelect').value = String(user.budgetCycleStartDay || 1);
  document.querySelectorAll('#obColorPicker .color-swatch').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.color === selectedColor);
  });
  syncPreviewAvatar(user);
  syncSummary();
  currentStep = 0;
  showStep(0);
  overlay.classList.remove('hidden');
}

export function initOnboardingHandlers() {
  if (initialized) return;
  initialized = true;

  const overlay = document.getElementById('onboardingOverlay');
  if (!overlay) return;

  document.getElementById('obNameInput').addEventListener('input', () => syncPreviewAvatar(state.user));

  document.getElementById('obColorPicker').addEventListener('click', (e) => {
    const swatch = e.target.closest('.color-swatch');
    if (!swatch) return;
    selectedColor = swatch.dataset.color;
    document.querySelectorAll('#obColorPicker .color-swatch').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.color === selectedColor);
    });
    syncPreviewAvatar(state.user);
  });

  document.getElementById('obPresetStrip').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-ob-preset]');
    if (!chip) return;
    const [name, type] = chip.dataset.obPreset.split('|');
    selectedAccountType = type;
    document.getElementById('obAccNameInput').value = name;
    document.querySelectorAll('#obPresetStrip .ob-type-card').forEach((c) => {
      c.classList.toggle('selected', c === chip);
    });
    syncSummary();
  });

  document.getElementById('obCurrencySelect').addEventListener('change', syncSummary);
  document.getElementById('obAccNameInput').addEventListener('input', syncSummary);
  document.getElementById('obAccBalInput').addEventListener('input', syncSummary);

  document.getElementById('obSkipBtn').addEventListener('click', () => {
    markSkipped(state.user?.id);
    overlay.classList.add('hidden');
  });

  document.getElementById('obNext1Btn').addEventListener('click', () => showStep(1));
  document.getElementById('obBack2Btn').addEventListener('click', () => showStep(0));
  document.getElementById('obNext2Btn').addEventListener('click', () => {
    const accName = document.getElementById('obAccNameInput').value.trim();
    if (!accName) {
      showToast('Please enter an account name.', true);
      document.getElementById('obAccNameInput').focus();
      return;
    }
    syncSummary();
    showStep(2);
  });
  document.getElementById('obBack3Btn').addEventListener('click', () => showStep(1));

  document.getElementById('obFinishBtn').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const displayName = document.getElementById('obNameInput').value.trim();
    const homeCurrencyCode = document.getElementById('obCurrencySelect').value;
    const budgetCycleStartDay = Number(document.getElementById('obCycleDaySelect').value);
    const accName = document.getElementById('obAccNameInput').value.trim() || 'Cash Wallet';
    const initialBalanceMinor = Math.round(Number(document.getElementById('obAccBalInput').value || 0) * 100);

    await withButtonLoading(btn, 'Setting up...', async () => {
      try {
        const profileRes = await apiFetch('/api/profile', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            displayName,
            avatarColor: selectedColor,
            homeCurrencyCode,
            budgetCycleStartDay,
          }),
        });
        if (!profileRes.ok) {
          showToast(await readErrorMessage(profileRes, 'Could not save profile.'), true);
          return;
        }

        const accRes = await apiFetch('/api/accounts', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: accName,
            type: selectedAccountType,
            initialBalanceMinor,
          }),
        });
        if (!accRes.ok) {
          showToast(await readErrorMessage(accRes, 'Could not create account.'), true);
          return;
        }

        overlay.classList.add('hidden');
        await fetchDashboard();
        showToast('Welcome to PocketLedger!');
      } catch (err) {
        handleActionError(err, 'Could not complete setup.');
      }
    });
  });
}
