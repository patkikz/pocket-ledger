import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BACKGROUND_LOCK_MS,
  shouldLockAfterBackground,
  initPinLockHandlers,
  requirePinIfEnabled,
  clearPinSession,
} from '../public/js/pin-lock.js';
import { state } from '../public/js/state.js';

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    toggle: (cls, force) => {
      if (force === undefined) {
        if (set.has(cls)) {
          set.delete(cls);
          return false;
        }
        set.add(cls);
        return true;
      }
      if (force) set.add(cls);
      else set.delete(cls);
      return Boolean(force);
    },
    contains: (cls) => set.has(cls),
  };
}

function createPinLockDomMock({ standalone = true } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();

  const overlay = {
    classList: createClassList(['hidden']),
    addEventListener: () => {},
  };
  const dots = {
    children: Array.from({ length: 4 }, () => ({ classList: createClassList() })),
    innerHTML: '',
    classList: createClassList(),
    offsetWidth: 0,
  };
  const errEl = {
    textContent: '',
    classList: createClassList(['hidden']),
  };
  const avatarEl = {
    textContent: '',
    style: {},
  };
  const labelEl = {
    textContent: '',
  };
  const toastEl = {
    classList: createClassList(['hidden']),
  };

  const elements = {
    pinLockOverlay: overlay,
    pinDots: dots,
    pinLockError: errEl,
    pinLockAvatar: avatarEl,
    pinLockUserLabel: labelEl,
    toastBanner: toastEl,
  };

  const mockDocument = {
    visibilityState: 'visible',
    getElementById: (id) => elements[id] || null,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };

  const mockWindow = {
    navigator: { standalone: false },
    matchMedia: (query) => ({
      matches: standalone && query === '(display-mode: standalone)',
    }),
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };

  const dispatchDoc = (type, event = {}) => {
    for (const fn of docListeners.get(type) || []) fn(event);
  };
  const dispatchWin = (type, event = {}) => {
    for (const fn of winListeners.get(type) || []) fn(event);
  };

  return {
    mockDocument,
    mockWindow,
    overlay,
    errEl,
    dispatchDoc,
    dispatchWin,
  };
}

test('shouldLockAfterBackground checks validity and 2-minute threshold', () => {
  assert.equal(BACKGROUND_LOCK_MS, 2 * 60 * 1000);
  assert.equal(shouldLockAfterBackground(null, 500_000), false);
  assert.equal(shouldLockAfterBackground(undefined, 500_000), false);
  assert.equal(shouldLockAfterBackground(Number.NaN, 500_000), false);
  assert.equal(shouldLockAfterBackground(100_000, 100_000 + BACKGROUND_LOCK_MS - 1), false);
  assert.equal(shouldLockAfterBackground(100_000, 100_000 + BACKGROUND_LOCK_MS), true);
  assert.equal(shouldLockAfterBackground(100_000, 100_000 + BACKGROUND_LOCK_MS + 5_000), true);
});

test('PIN lock: locks on launch, stays unlocked for < 2 min background, locks at >= 2 min', () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevDateNow = Date.now;
  const prevUser = state.user;

  let nowMs = 1_000_000;
  Date.now = () => nowMs;

  const { mockDocument, mockWindow, overlay, errEl, dispatchDoc, dispatchWin } = createPinLockDomMock({
    standalone: true,
  });
  globalThis.document = mockDocument;
  globalThis.window = mockWindow;

  try {
    state.user = { id: 'u1', email: 'test@example.com', displayName: 'Pat', hasPin: true };
    clearPinSession();
    initPinLockHandlers();

    // Cold launch locks immediately
    requirePinIfEnabled(state.user);
    assert.equal(overlay.classList.contains('hidden'), false);

    // Simulate user unlocking
    overlay.classList.add('hidden');

    // Quick app switch (30s) should NOT lock on hide or return
    mockDocument.visibilityState = 'hidden';
    dispatchDoc('visibilitychange');
    dispatchWin('pagehide');
    assert.equal(overlay.classList.contains('hidden'), true);

    nowMs += 30_000;
    mockDocument.visibilityState = 'visible';
    dispatchDoc('visibilitychange');
    dispatchWin('pageshow', { persisted: true });
    dispatchWin('focus');
    assert.equal(overlay.classList.contains('hidden'), true);

    // Background at t=0, pagehide at t=60s, return at t=125s -> should lock (preserves earliest timestamp)
    nowMs = 2_000_000;
    mockDocument.visibilityState = 'hidden';
    dispatchDoc('visibilitychange');
    nowMs += 60_000;
    dispatchWin('pagehide');
    assert.equal(overlay.classList.contains('hidden'), true);

    nowMs += 65_000; // 125_000ms total since initial hide
    mockDocument.visibilityState = 'visible';
    dispatchDoc('visibilitychange');
    assert.equal(overlay.classList.contains('hidden'), false);

    // If already locked with an error message, returning after >= 2m must not clobber the error
    errEl.textContent = 'Incorrect PIN. Please try again.';
    errEl.classList.remove('hidden');
    nowMs = 3_000_000;
    mockDocument.visibilityState = 'hidden';
    dispatchDoc('visibilitychange');
    nowMs += BACKGROUND_LOCK_MS + 10_000;
    mockDocument.visibilityState = 'visible';
    dispatchDoc('visibilitychange');
    assert.equal(errEl.textContent, 'Incorrect PIN. Please try again.');
    assert.equal(errEl.classList.contains('hidden'), false);
  } finally {
    clearPinSession();
    state.user = prevUser;
    Date.now = prevDateNow;
    globalThis.document = prevDocument;
    globalThis.window = prevWindow;
  }
});

test('PIN lock: does not lock outside standalone PWA mode', () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevDateNow = Date.now;
  const prevUser = state.user;

  let nowMs = 1_000_000;
  Date.now = () => nowMs;

  const { mockDocument, mockWindow, overlay, dispatchDoc, dispatchWin } = createPinLockDomMock({
    standalone: false,
  });
  globalThis.document = mockDocument;
  globalThis.window = mockWindow;

  try {
    state.user = { id: 'u1', email: 'test@example.com', hasPin: true };
    clearPinSession();
    initPinLockHandlers();

    requirePinIfEnabled(state.user);
    assert.equal(overlay.classList.contains('hidden'), true);

    mockDocument.visibilityState = 'hidden';
    dispatchDoc('visibilitychange');
    nowMs += BACKGROUND_LOCK_MS + 60_000;
    mockDocument.visibilityState = 'visible';
    dispatchDoc('visibilitychange');
    dispatchWin('focus');
    assert.equal(overlay.classList.contains('hidden'), true);
  } finally {
    clearPinSession();
    state.user = prevUser;
    Date.now = prevDateNow;
    globalThis.document = prevDocument;
    globalThis.window = prevWindow;
  }
});
