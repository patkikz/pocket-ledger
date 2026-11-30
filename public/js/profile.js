import {
  state,
  showToast,
  apiFetch,
  handleActionError,
  readErrorMessage,
  withButtonLoading,
  switchView,
  applyTheme,
  getUserInitials,
} from './state.js';
import { fetchDashboard } from './dashboard.js';
import { confirmDialog } from './confirm.js';

const DEMO_EMAILS = new Set(['patrick@pocketledger.app', 'alex.isolated@pocketledger.app']);
let selectedAvatarColor = '#6366f1';

function syncAvatarDisplay(user) {
  const initials = getUserInitials(user);
  const color = user?.avatarColor || '#6366f1';
  const topbarAvatar = document.getElementById('topbarAvatar');
  const profileAvatarLg = document.getElementById('profileAvatarLg');
  if (topbarAvatar) {
    topbarAvatar.textContent = initials;
    topbarAvatar.style.background = color;
  }
  if (profileAvatarLg) {
    profileAvatarLg.textContent = initials;
    profileAvatarLg.style.background = color;
  }
}

export function closeProfileDropdown() {
  const dropdown = document.getElementById('profileDropdown');
  const btn = document.getElementById('openProfileBtn');
  if (dropdown) dropdown.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

export function switchAccountTab(tabName, { push = true } = {}) {
  switchView('profile', { push, accountTab: tabName });
}

export function renderProfile(user, accounts = []) {
  if (!user) return;
  selectedAvatarColor = user.avatarColor || '#6366f1';
  syncAvatarDisplay(user);

  const displayName = user.displayName || (user.email ? user.email.split('@')[0] : '—');
  const dropdownName = document.getElementById('dropdownDisplayName');
  const dropdownEmail = document.getElementById('dropdownEmail');
  if (dropdownName) dropdownName.textContent = displayName;
  if (dropdownEmail) dropdownEmail.textContent = user.email || '—';

  document.getElementById('profileEmail').textContent = user.email || '—';
  document.getElementById('profileNameInput').value = user.displayName || '';

  document.querySelectorAll('#profileColorPicker .color-swatch').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.color === selectedAvatarColor);
  });

  const activeTheme = user.theme || 'system';
  document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
    const isActive = btn.dataset.themeChoice === activeTheme;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-checked', String(isActive));
  });
  applyTheme(activeTheme);

  document.getElementById('currencySelect').value = user.homeCurrencyCode || 'USD';
  const freq = user.budgetCycleFrequency || 'MONTHLY';
  const freqSelect = document.getElementById('cycleFrequencySelect');
  if (freqSelect) freqSelect.value = freq;
  document.getElementById('cycleStartDayRow')?.classList.toggle('hidden', freq === 'SEMI_MONTHLY');
  document.getElementById('cycleStartDaySelect').value = String(user.budgetCycleStartDay || 1);

  const defaultAccountSelect = document.getElementById('defaultAccountSelect');
  if (defaultAccountSelect) {
    const activeAccounts = accounts.filter((a) => !a.isArchived);
    defaultAccountSelect.innerHTML = '<option value="">Smart default (last used)</option>' +
      activeAccounts.map((a) => `<option value="${a.id}">${a.name}</option>`).join('');
    defaultAccountSelect.value = user.defaultAccountId && activeAccounts.some((a) => a.id === user.defaultAccountId)
      ? user.defaultAccountId
      : '';
  }

  const isDemo = DEMO_EMAILS.has(String(user.email || '').toLowerCase());
  document.getElementById('demoPasswordNotice').classList.toggle('hidden', !isDemo);
  document.getElementById('changePasswordFields').classList.toggle('hidden', isDemo);

  document.getElementById('demoPinNotice')?.classList.toggle('hidden', !isDemo);
  document.getElementById('pinSettingsFields')?.classList.toggle('hidden', isDemo);
  const pinBadge = document.getElementById('pinStatusBadge');
  const removePinBtn = document.getElementById('removePinBtn');
  const savePinBtn = document.getElementById('savePinBtn');
  if (pinBadge) {
    pinBadge.textContent = user.hasPin ? 'Enabled' : 'Not set';
    pinBadge.classList.toggle('enabled', Boolean(user.hasPin));
  }
  if (removePinBtn) {
    removePinBtn.classList.toggle('hidden', !user.hasPin);
  }
  if (savePinBtn) {
    savePinBtn.textContent = user.hasPin ? 'Update PIN' : 'Set PIN';
  }

  const np = document.getElementById('notifyPartnerToggle');
  if (np) np.checked = user.notifyPartner !== false;
  const nb = document.getElementById('notifyBillsToggle');
  if (nb) nb.checked = user.notifyBills !== false;
  const nbg = document.getElementById('notifyBudgetsToggle');
  if (nbg) nbg.checked = user.notifyBudgets !== false;

  syncPushStatus();
  renderHouseholdPanel(user);
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

async function syncPushStatus() {
  const btn = document.getElementById('pushSubToggleBtn');
  const testBtn = document.getElementById('testPushBtn');
  const hint = document.getElementById('pushStatusHint');
  const iosHint = document.getElementById('iosPushHint');
  if (!btn) return;

  const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent || '');
  const isStandalone = window.matchMedia?.('(display-mode: standalone)')?.matches || navigator.standalone === true;
  if (iosHint) {
    iosHint.classList.toggle('hidden', !(isIos && !isStandalone));
  }

  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    btn.disabled = true;
    btn.textContent = 'Unavailable';
    if (hint) hint.textContent = isIos && !isStandalone
      ? 'Add to Home Screen to enable push on iOS'
      : 'Push notifications are not supported in this browser';
    testBtn?.classList.add('hidden');
    return;
  }

  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    const isSubscribed = Boolean(sub);
    btn.disabled = false;
    btn.textContent = isSubscribed ? 'Enabled' : 'Enable';
    btn.classList.toggle('btn-primary', isSubscribed);
    btn.classList.toggle('btn-secondary', !isSubscribed);
    testBtn?.classList.toggle('hidden', !isSubscribed);
  } catch {
    btn.disabled = false;
  }
}

function renderHouseholdPanel(user) {
  const emptyState = document.getElementById('householdEmptyState');
  const activeState = document.getElementById('householdActiveState');
  if (!emptyState || !activeState) return;

  const hh = user?.household || null;
  emptyState.classList.toggle('hidden', Boolean(hh));
  activeState.classList.toggle('hidden', !hh);
  if (!hh) {
    document.getElementById('householdInviteCodeRow')?.classList.add('hidden');
    return;
  }

  document.getElementById('householdActiveName').textContent = hh.name || 'Our Household';
  const count = hh.members?.length || 1;
  document.getElementById('householdMemberCount').textContent = `${count} ${count === 1 ? 'member' : 'members'}`;

  const membersList = document.getElementById('householdMembersList');
  if (membersList) {
    membersList.innerHTML = (hh.members || [])
      .map((m) => {
        const initials = getUserInitials({ displayName: m.displayName, email: m.email });
        const label = m.displayName || m.email;
        return `<div class="household-member-item">
          <div class="household-member-info">
            <span class="profile-avatar-sm" style="background:${m.avatarColor || '#6366f1'};">${initials}</span>
            <span class="household-member-name">${label}</span>
          </div>
          <span class="household-member-role">${m.role}</span>
        </div>`;
      })
      .join('');
  }

  const hhFreq = hh.budgetCycleFrequency || 'MONTHLY';
  const hhFreqSelect = document.getElementById('hhCycleFrequencySelect');
  if (hhFreqSelect) hhFreqSelect.value = hhFreq;
  document.getElementById('hhCycleStartDayRow')?.classList.toggle('hidden', hhFreq === 'SEMI_MONTHLY');
  const hhDaySelect = document.getElementById('hhCycleStartDaySelect');
  if (hhDaySelect) hhDaySelect.value = String(hh.budgetCycleStartDay || 1);
}

async function patchProfile(patch, successMessage) {
  const res = await apiFetch('/api/profile', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    showToast(await readErrorMessage(res, 'Could not update profile.'), true);
    return null;
  }
  const data = await res.json();
  state.user = data.user;
  renderProfile(data.user, state.dashboard?.accounts || []);
  if (successMessage) showToast(successMessage);
  return data.user;
}

export function initProfileHandlers() {
  const openProfileBtn = document.getElementById('openProfileBtn');
  const profileDropdown = document.getElementById('profileDropdown');

  openProfileBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const willOpen = profileDropdown.classList.contains('hidden');
    profileDropdown.classList.toggle('hidden', !willOpen);
    openProfileBtn.setAttribute('aria-expanded', String(willOpen));
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.profile-menu-wrap')) {
      closeProfileDropdown();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeProfileDropdown();
  });

  document.getElementById('openAccountPageBtn').addEventListener('click', () => {
    closeProfileDropdown();
    switchAccountTab('preferences');
    switchView('profile');
  });

  document.getElementById('backToDashboardBtn').addEventListener('click', () => {
    switchView('home');
  });

  document.querySelector('.account-sidebar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-account-tab]');
    if (!btn) return;
    switchAccountTab(btn.dataset.accountTab);
  });

  document.getElementById('dropdownLogoutBtn').addEventListener('click', () => {
    closeProfileDropdown();
    document.getElementById('logoutBtn').click();
  });

  document.getElementById('profileColorPicker').addEventListener('click', (e) => {
    const swatch = e.target.closest('.color-swatch');
    if (!swatch) return;
    selectedAvatarColor = swatch.dataset.color;
    document.querySelectorAll('#profileColorPicker .color-swatch').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.color === selectedAvatarColor);
    });
  });

  document.getElementById('profileIdentityForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const saveBtn = document.getElementById('saveIdentityBtn');
    const displayName = document.getElementById('profileNameInput').value.trim();
    await withButtonLoading(saveBtn, 'Saving...', async () => {
      try {
        await patchProfile(
          { displayName, avatarColor: selectedAvatarColor },
          'Profile updated.'
        );
      } catch (err) {
        handleActionError(err, 'Could not update profile.');
      }
    });
  });

  async function handleThemeChoice(e) {
    const item = e.target.closest('[data-theme-choice]');
    if (!item) return;
    const theme = item.dataset.themeChoice;
    applyTheme(theme);
    try {
      await patchProfile({ theme });
    } catch (err) {
      handleActionError(err, 'Could not update theme.');
    }
  }

  document.getElementById('dropdownThemeList').addEventListener('click', handleThemeChoice);
  document.getElementById('themeRadioList').addEventListener('click', handleThemeChoice);

  document.getElementById('currencySelect').addEventListener('change', async (e) => {
    const homeCurrencyCode = e.target.value;
    try {
      const updated = await patchProfile({ homeCurrencyCode }, `Home currency updated to ${homeCurrencyCode}.`);
      if (updated) await fetchDashboard();
    } catch (err) {
      handleActionError(err, 'Could not update currency.');
    }
  });

  document.getElementById('cycleFrequencySelect')?.addEventListener('change', async (e) => {
    const budgetCycleFrequency = e.target.value;
    document.getElementById('cycleStartDayRow')?.classList.toggle('hidden', budgetCycleFrequency === 'SEMI_MONTHLY');
    try {
      const label = budgetCycleFrequency === 'SEMI_MONTHLY' ? 'Semi-Monthly (1st–15th & 16th–End)' : 'Monthly';
      const updated = await patchProfile(
        { budgetCycleFrequency },
        `Budget cycle frequency updated to ${label}.`
      );
      if (updated) await fetchDashboard();
    } catch (err) {
      handleActionError(err, 'Could not update cycle frequency.');
    }
  });

  document.getElementById('cycleStartDaySelect').addEventListener('change', async (e) => {
    const budgetCycleStartDay = Number(e.target.value);
    try {
      const updated = await patchProfile(
        { budgetCycleStartDay },
        `Monthly budget reset day updated to Day ${budgetCycleStartDay}.`
      );
      if (updated) await fetchDashboard();
    } catch (err) {
      handleActionError(err, 'Could not update budget reset day.');
    }
  });

  document.getElementById('defaultAccountSelect').addEventListener('change', async (e) => {
    const defaultAccountId = e.target.value || null;
    try {
      const updated = await patchProfile({ defaultAccountId }, 'Default quick-entry account updated.');
      if (updated) {
        state.selectedAccountId = updated.defaultAccountId || state.dashboard?.smartDefaults?.accountId || null;
      }
    } catch (err) {
      handleActionError(err, 'Could not update default account.');
    }
  });

  document.getElementById('changePasswordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const currentPassword = document.getElementById('currentPasswordInput').value;
    const newPassword = document.getElementById('newPasswordInput').value;
    const confirmPassword = document.getElementById('confirmPasswordInput').value;
    if (newPassword !== confirmPassword) {
      showToast('New passwords do not match.', true);
      return;
    }
    const saveBtn = document.getElementById('savePasswordBtn');
    await withButtonLoading(saveBtn, 'Updating...', async () => {
      try {
        const res = await apiFetch('/api/auth/change-password', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ currentPassword, newPassword }),
        });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not update password.'), true);
          return;
        }
        e.target.reset();
        showToast('Password updated.');
      } catch (err) {
        handleActionError(err, 'Could not update password.');
      }
    });
  });

  document.getElementById('pinSettingsForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const pin = document.getElementById('pinInput').value.trim();
    if (!/^\d{4}$/.test(pin)) {
      showToast('PIN must be exactly 4 digits.', true);
      return;
    }
    const saveBtn = document.getElementById('savePinBtn');
    await withButtonLoading(saveBtn, 'Saving...', async () => {
      try {
        const res = await apiFetch('/api/auth/pin', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pin }),
        });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not save PIN.'), true);
          return;
        }
        const data = await res.json();
        state.user = data.user;
        try {
          sessionStorage.setItem('pl_pin_unlocked', data.user.id);
        } catch {
          // ignore
        }
        e.target.reset();
        renderProfile(data.user, state.dashboard?.accounts || []);
        showToast('App PIN saved.');
      } catch (err) {
        handleActionError(err, 'Could not save PIN.');
      }
    });
  });

  document.getElementById('removePinBtn')?.addEventListener('click', async (e) => {
    const confirmed = await confirmDialog({
      title: 'Remove App PIN?',
      message: 'PocketLedger will no longer ask for a PIN when opened.',
      confirmText: 'Remove PIN',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!confirmed) return;
    await withButtonLoading(e.currentTarget, 'Removing...', async () => {
      try {
        const res = await apiFetch('/api/auth/pin', { method: 'DELETE' });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not remove PIN.'), true);
          return;
        }
        const data = await res.json();
        state.user = data.user;
        renderProfile(data.user, state.dashboard?.accounts || []);
        showToast('App PIN removed.');
      } catch (err) {
        handleActionError(err, 'Could not remove PIN.');
      }
    });
  });

  document.getElementById('txDateInput').addEventListener('change', (e) => {
    if (e.target.value) {
      state.referenceDate = e.target.value;
      fetchDashboard().catch((err) => handleActionError(err, 'Could not load dashboard.'));
    }
  });

  [
    ['notifyPartnerToggle', 'notifyPartner', 'Partner activity notifications'],
    ['notifyBillsToggle', 'notifyBills', 'Due bill reminders'],
    ['notifyBudgetsToggle', 'notifyBudgets', 'Budget cap alerts'],
  ].forEach(([elId, field, label]) => {
    document.getElementById(elId)?.addEventListener('change', async (e) => {
      try {
        await patchProfile({ [field]: e.target.checked }, `${label} ${e.target.checked ? 'enabled' : 'disabled'}.`);
      } catch (err) {
        handleActionError(err, `Could not update ${label.toLowerCase()}.`);
      }
    });
  });

  document.getElementById('pushSubToggleBtn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      showToast('Push notifications are not supported on this device/browser.', true);
      return;
    }
    await withButtonLoading(btn, 'Updating...', async () => {
      try {
        const reg = await navigator.serviceWorker.ready;
        const existing = await reg.pushManager.getSubscription();
        if (existing) {
          await apiFetch('/api/push/subscribe', {
            method: 'DELETE',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ endpoint: existing.endpoint }),
          });
          await existing.unsubscribe();
          showToast('Mobile push notifications disabled.');
          await syncPushStatus();
          return;
        }

        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          showToast('Notification permission was not granted.', true);
          return;
        }

        const keyRes = await apiFetch('/api/push/vapid-public-key');
        if (!keyRes.ok) {
          showToast('Could not fetch push key.', true);
          return;
        }
        const { publicKey } = await keyRes.json();
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
        const subJson = sub.toJSON();
        const saveRes = await apiFetch('/api/push/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint: subJson.endpoint, keys: subJson.keys }),
        });
        if (!saveRes.ok) {
          showToast(await readErrorMessage(saveRes, 'Could not save push subscription.'), true);
          return;
        }
        showToast('Mobile push notifications enabled!');
        await syncPushStatus();
      } catch (err) {
        handleActionError(err, 'Could not update push notifications.');
      }
    });
  });

  document.getElementById('testPushBtn')?.addEventListener('click', async (e) => {
    await withButtonLoading(e.currentTarget, 'Sending...', async () => {
      try {
        const res = await apiFetch('/api/push/test', { method: 'POST' });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not send test notification.'), true);
          return;
        }
        const data = await res.json();
        showToast(data.sent > 0 ? 'Test push sent! Check your device.' : 'No active push devices found.');
      } catch (err) {
        handleActionError(err, 'Could not send test notification.');
      }
    });
  });

  document.getElementById('createHouseholdBtn')?.addEventListener('click', async (e) => {
    const name = document.getElementById('householdNameInput')?.value.trim() || 'Our Household';
    await withButtonLoading(e.currentTarget, 'Creating...', async () => {
      try {
        const res = await apiFetch('/api/household', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name }),
        });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not create household.'), true);
          return;
        }
        showToast('Household created! Invite your partner below.');
        await fetchDashboard();
      } catch (err) {
        handleActionError(err, 'Could not create household.');
      }
    });
  });

  document.getElementById('joinHouseholdBtn')?.addEventListener('click', async (e) => {
    const codeInput = document.getElementById('joinHouseholdCodeInput');
    const code = codeInput?.value.trim().toUpperCase();
    if (!code) {
      showToast('Please enter the 6-character invite code.', true);
      return;
    }
    await withButtonLoading(e.currentTarget, 'Joining...', async () => {
      try {
        const res = await apiFetch('/api/household/join', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code }),
        });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not join household.'), true);
          return;
        }
        if (codeInput) codeInput.value = '';
        state.activeScope = 'household';
        try { localStorage.setItem('pl_scope', 'household'); } catch {}
        showToast('Joined household!');
        await fetchDashboard();
      } catch (err) {
        handleActionError(err, 'Could not join household.');
      }
    });
  });

  document.getElementById('inviteHouseholdBtn')?.addEventListener('click', async (e) => {
    await withButtonLoading(e.currentTarget, 'Generating...', async () => {
      try {
        const res = await apiFetch('/api/household/invite', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not create invite code.'), true);
          return;
        }
        const data = await res.json();
        const codeEl = document.getElementById('householdInviteCodeText');
        if (codeEl) codeEl.textContent = data.invite.code;
        document.getElementById('householdInviteCodeRow')?.classList.remove('hidden');
        showToast('Invite code generated (valid for 24 hours).');
      } catch (err) {
        handleActionError(err, 'Could not create invite code.');
      }
    });
  });

  document.getElementById('copyHouseholdCodeBtn')?.addEventListener('click', async () => {
    const code = document.getElementById('householdInviteCodeText')?.textContent?.trim();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      showToast(`Copied invite code ${code}`);
    } catch {
      showToast(`Invite code: ${code}`);
    }
  });

  document.getElementById('hhCycleFrequencySelect')?.addEventListener('change', async (e) => {
    const budgetCycleFrequency = e.target.value;
    document.getElementById('hhCycleStartDayRow')?.classList.toggle('hidden', budgetCycleFrequency === 'SEMI_MONTHLY');
    try {
      const res = await apiFetch('/api/household', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ budgetCycleFrequency }),
      });
      if (!res.ok) {
        showToast(await readErrorMessage(res, 'Could not update household cycle.'), true);
        return;
      }
      showToast('Household cycle frequency updated.');
      await fetchDashboard();
    } catch (err) {
      handleActionError(err, 'Could not update household cycle.');
    }
  });

  document.getElementById('hhCycleStartDaySelect')?.addEventListener('change', async (e) => {
    const budgetCycleStartDay = Number(e.target.value);
    try {
      const res = await apiFetch('/api/household', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ budgetCycleStartDay }),
      });
      if (!res.ok) {
        showToast(await readErrorMessage(res, 'Could not update household reset day.'), true);
        return;
      }
      showToast(`Household reset day updated to Day ${budgetCycleStartDay}.`);
      await fetchDashboard();
    } catch (err) {
      handleActionError(err, 'Could not update household reset day.');
    }
  });

  document.getElementById('leaveHouseholdBtn')?.addEventListener('click', async (e) => {
    const confirmed = await confirmDialog({
      title: 'Leave household?',
      message: 'You will switch back to your Personal ledger. Your Personal accounts and transactions will not be affected.',
      confirmText: 'Leave',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!confirmed) return;
    await withButtonLoading(e.currentTarget, 'Leaving...', async () => {
      try {
        const res = await apiFetch('/api/household/leave', { method: 'POST' });
        if (!res.ok) {
          showToast(await readErrorMessage(res, 'Could not leave household.'), true);
          return;
        }
        state.activeScope = 'personal';
        try { localStorage.setItem('pl_scope', 'personal'); } catch {}
        showToast('Left household.');
        await fetchDashboard();
      } catch (err) {
        handleActionError(err, 'Could not leave household.');
      }
    });
  });
}
