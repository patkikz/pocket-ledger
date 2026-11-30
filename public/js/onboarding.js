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

function getSkipKey(user) {
  if (!user?.id) return '';
  if (state.activeScope === 'household' && user.household?.id) {
    return `pl_onboarding_skipped_hh_${user.household.id}_${user.id}`;
  }
  return `pl_onboarding_skipped_${user.id}`;
}

function isSkipped(user) {
  const key = getSkipKey(user);
  if (!key) return true;
  try {
    return sessionStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function markSkipped(user) {
  const key = getSkipKey(user);
  if (!key) return;
  try {
    sessionStorage.setItem(key, '1');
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
  if (accounts.length > 0 || isSkipped(user)) {
    overlay.classList.add('hidden');
    return;
  }

  const isHousehold = state.activeScope === 'household' && Boolean(user.household);
  const hh = user.household;

  const step1Title = document.querySelector('#obStep1 .ob-title');
  const step1Sub = document.querySelector('#obStep1 .ob-sub');
  const nameLabel = document.querySelector('label[for="obNameInput"]');
  const colorPickerWrap = document.getElementById('obColorPicker')?.closest('.field-group');

  if (step1Title) step1Title.textContent = isHousehold ? 'Set up your household' : 'Welcome to PocketLedger';
  if (step1Sub) step1Sub.textContent = isHousehold
    ? 'Name your shared space and add your first pooled account.'
    : "Let's personalize your profile first.";
  if (nameLabel) nameLabel.textContent = isHousehold ? 'Household Name' : 'Display Name';
  colorPickerWrap?.classList.toggle('hidden', isHousehold);

  selectedColor = user.avatarColor || '#6366f1';
  selectedAccountType = 'CASH_CHECKING';
  document.getElementById('obNameInput').value = isHousehold ? (hh.name || 'Our Household') : (user.displayName || '');
  document.getElementById('obAccNameInput').value = isHousehold ? 'Joint Pool' : 'Cash Wallet';
  document.getElementById('obCurrencySelect').value = isHousehold ? (hh.currencyCode || 'USD') : (user.homeCurrencyCode || 'USD');
  const freq = isHousehold ? (hh.budgetCycleFrequency || 'MONTHLY') : (user.budgetCycleFrequency || 'MONTHLY');
  const obFreqSelect = document.getElementById('obCycleFrequencySelect');
  if (obFreqSelect) obFreqSelect.value = freq;
  document.getElementById('obCycleDayGroup')?.classList.toggle('hidden', freq === 'SEMI_MONTHLY');
  document.getElementById('obCycleDaySelect').value = String(isHousehold ? (hh.budgetCycleStartDay || 1) : (user.budgetCycleStartDay || 1));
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
    markSkipped(state.user);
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
  document.getElementById('obCycleFrequencySelect')?.addEventListener('change', (e) => {
    document.getElementById('obCycleDayGroup')?.classList.toggle('hidden', e.target.value === 'SEMI_MONTHLY');
  });

  document.getElementById('obFinishBtn').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const displayName = document.getElementById('obNameInput').value.trim();
    const homeCurrencyCode = document.getElementById('obCurrencySelect').value;
    const budgetCycleFrequency = document.getElementById('obCycleFrequencySelect')?.value || 'MONTHLY';
    const budgetCycleStartDay = Number(document.getElementById('obCycleDaySelect').value);
    const accName = document.getElementById('obAccNameInput').value.trim() || 'Cash Wallet';
    const initialBalanceMinor = Math.round(Number(document.getElementById('obAccBalInput').value || 0) * 100);

    await withButtonLoading(btn, 'Setting up...', async () => {
      try {
        const isHousehold = state.activeScope === 'household' && Boolean(state.user?.household);
        const profileRes = isHousehold
          ? await apiFetch('/api/household', {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                name: displayName || 'Our Household',
                currencyCode: homeCurrencyCode,
                budgetCycleFrequency,
                budgetCycleStartDay,
              }),
            })
          : await apiFetch('/api/profile', {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                displayName,
                avatarColor: selectedColor,
                homeCurrencyCode,
                budgetCycleFrequency,
                budgetCycleStartDay,
              }),
            });
        if (!profileRes.ok) {
          showToast(await readErrorMessage(profileRes, 'Could not save preferences.'), true);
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
