import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildHouseholdSummary,
  buildCycleWindows,
  buildSpendingInsights,
  formatGoalRow,
  assertNonNegativeIntegerMinor,
} from './ledger-shared.mjs';

const VALID_ACCOUNT_TYPES = new Set(['CASH_CHECKING', 'SAVINGS', 'CREDIT_CARD']);
const VALID_CATEGORY_KINDS = new Set(['EXPENSE', 'INCOME']);
const VALID_TX_TYPES = new Set(['EXPENSE', 'REFUND', 'INCOME', 'TRANSFER', 'ADJUSTMENT']);
const VALID_FREQUENCIES = new Set(['MONTHLY', 'SEMI_MONTHLY', 'WEEKLY', 'YEARLY']);
export const DEMO_EMAILS = new Set(['patrick@pocketledger.app', 'alex.isolated@pocketledger.app']);
export const VALID_AVATAR_COLORS = new Set(['#6366f1', '#10b981', '#f59e0b', '#f43f5e', '#38bdf8', '#a855f7']);
export const VALID_THEMES = new Set(['system', 'dark', 'light']);
export const VALID_CYCLE_FREQUENCIES = new Set(['MONTHLY', 'SEMI_MONTHLY']);
const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const STARTER_CATEGORIES = [
  { name: 'Groceries', kind: 'EXPENSE', monthlyCapMinor: 50000, icon: 'shopping-bag', color: '#10b981' },
  { name: 'Dining & Coffee', kind: 'EXPENSE', monthlyCapMinor: 30000, icon: 'utensils', color: '#f59e0b' },
  { name: 'Transport', kind: 'EXPENSE', monthlyCapMinor: 20000, icon: 'car', color: '#3b82f6' },
  { name: 'Bills & Subs', kind: 'EXPENSE', monthlyCapMinor: 100000, icon: 'zap', color: '#8b5cf6' },
  { name: 'Income / Paycheck', kind: 'INCOME', monthlyCapMinor: null, icon: 'briefcase', color: '#14b8a6' },
];

function hashSecret(secret) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(secret, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 8) {
    const err = new TypeError('Password must be at least 8 characters long');
    err.code = 'INVALID_PASSWORD';
    err.statusCode = 400;
    throw err;
  }
  return hashSecret(password);
}

export function hashPin(pin) {
  if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) {
    const err = new RangeError('PIN must be exactly 4 digits');
    err.statusCode = 400;
    throw err;
  }
  return hashSecret(pin);
}

export function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split(':');
  if (parts.length !== 2) {
    return false;
  }
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (expectedBuf.length !== 64) {
    return false;
  }
  const actualBuf = crypto.scryptSync(password, salt, 64);
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function hashSessionToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function assertPositiveIntegerMinor(val, label = 'amountMinor') {
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val <= 0) {
    throw new TypeError(`${label} must be a positive safe integer in integer minor units (got ${val})`);
  }
}

function assertSignedIntegerMinor(val, label = 'amountMinor') {
  if (typeof val !== 'number' || !Number.isSafeInteger(val)) {
    throw new TypeError(`${label} must be a signed safe integer in integer minor units (got ${val})`);
  }
}

export function createLedgerDb(dbPath = ':memory:') {
  if (dbPath && dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      display_name TEXT,
      avatar_color TEXT NOT NULL DEFAULT '#6366f1',
      theme TEXT NOT NULL DEFAULT 'system',
      default_account_id TEXT,
      home_currency_code TEXT NOT NULL DEFAULT 'USD',
      budget_cycle_start_day INTEGER NOT NULL DEFAULT 1 CHECK (budget_cycle_start_day BETWEEN 1 AND 28),
      budget_cycle_frequency TEXT NOT NULL DEFAULT 'MONTHLY',
      last_used_account_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('CASH_CHECKING', 'SAVINGS', 'CREDIT_CARD')),
      include_in_safe_to_spend INTEGER NOT NULL DEFAULT 1,
      cached_balance_minor INTEGER NOT NULL DEFAULT 0,
      is_archived INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('EXPENSE', 'INCOME')),
      monthly_cap_minor INTEGER,
      icon TEXT NOT NULL DEFAULT 'tag',
      color TEXT NOT NULL DEFAULT '#6366f1',
      usage_count INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 999999,
      is_archived INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS recurring_rules (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('EXPENSE', 'INCOME', 'TRANSFER')),
      default_amount_minor INTEGER NOT NULL CHECK (default_amount_minor > 0),
      account_id TEXT NOT NULL REFERENCES accounts(id),
      transfer_destination_account_id TEXT REFERENCES accounts(id),
      category_id TEXT REFERENCES categories(id),
      frequency TEXT NOT NULL CHECK (frequency IN ('MONTHLY', 'SEMI_MONTHLY', 'WEEKLY', 'YEARLY')),
      next_due_date TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      type TEXT NOT NULL CHECK (type IN ('EXPENSE', 'REFUND', 'INCOME', 'TRANSFER', 'ADJUSTMENT')),
      amount_minor INTEGER NOT NULL,
      account_id TEXT NOT NULL REFERENCES accounts(id),
      transfer_destination_account_id TEXT REFERENCES accounts(id),
      category_id TEXT REFERENCES categories(id),
      occurred_on TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      recurring_rule_id TEXT REFERENCES recurring_rules(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      voided_at TEXT
    );

    CREATE TABLE IF NOT EXISTS ledger_entries (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      transaction_id TEXT NOT NULL REFERENCES transactions(id),
      account_id TEXT NOT NULL REFERENCES accounts(id),
      signed_amount_minor INTEGER NOT NULL,
      occurred_on TEXT NOT NULL,
      created_at TEXT NOT NULL,
      voided_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id);
    CREATE INDEX IF NOT EXISTS idx_categories_user ON categories(user_id);
    CREATE INDEX IF NOT EXISTS idx_transactions_user_date ON transactions(user_id, occurred_on);
    CREATE INDEX IF NOT EXISTS idx_ledger_entries_account ON ledger_entries(user_id, account_id, voided_at);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_hash ON password_reset_tokens(token_hash);
    CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user ON password_reset_tokens(user_id);

    CREATE TABLE IF NOT EXISTS email_verification_codes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_email_verification_codes_user ON email_verification_codes(user_id);

    CREATE TABLE IF NOT EXISTS households (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      currency_code TEXT NOT NULL DEFAULT 'USD',
      budget_cycle_frequency TEXT NOT NULL DEFAULT 'MONTHLY',
      budget_cycle_start_day INTEGER NOT NULL DEFAULT 1 CHECK (budget_cycle_start_day BETWEEN 1 AND 28),
      created_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS household_members (
      household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'MEMBER' CHECK (role IN ('OWNER', 'MEMBER')),
      joined_at TEXT NOT NULL,
      PRIMARY KEY (household_id, user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_household_members_user ON household_members(user_id);

    CREATE TABLE IF NOT EXISTS household_invites (
      id TEXT PRIMARY KEY,
      household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      code TEXT NOT NULL UNIQUE,
      invited_email TEXT,
      created_by TEXT NOT NULL REFERENCES users(id),
      expires_at TEXT NOT NULL,
      used_at TEXT,
      used_by TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_household_invites_code ON household_invites(code);

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      household_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('PARTNER_ACTIVITY', 'DUE_BILL', 'BUDGET_ALERT')),
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      link_view TEXT NOT NULL DEFAULT 'home',
      link_scope TEXT NOT NULL DEFAULT 'personal',
      dedup_key TEXT,
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications(user_id, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_dedup ON notifications(user_id, dedup_key) WHERE dedup_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);

    CREATE TABLE IF NOT EXISTS savings_goals (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      household_id TEXT,
      name TEXT NOT NULL,
      target_amount_minor INTEGER NOT NULL CHECK (target_amount_minor > 0),
      saved_amount_minor INTEGER NOT NULL DEFAULT 0 CHECK (saved_amount_minor >= 0),
      linked_account_id TEXT REFERENCES accounts(id),
      target_date TEXT,
      color TEXT NOT NULL DEFAULT '#10b981',
      is_archived INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_savings_goals_user ON savings_goals(user_id);
    CREATE INDEX IF NOT EXISTS idx_savings_goals_household ON savings_goals(household_id);
  `);

  const userColumns = db.prepare(`PRAGMA table_info(users)`).all();
  if (!userColumns.some((col) => col.name === 'password_hash')) {
    db.exec(`ALTER TABLE users ADD COLUMN password_hash TEXT`);
  }
  if (!userColumns.some((col) => col.name === 'email_verified_at')) {
    db.exec(`ALTER TABLE users ADD COLUMN email_verified_at TEXT`);
    db.exec(`UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL AND LOWER(email) IN ('patrick@pocketledger.app', 'alex.isolated@pocketledger.app')`);
  }
  if (!userColumns.some((col) => col.name === 'display_name')) {
    db.exec(`ALTER TABLE users ADD COLUMN display_name TEXT`);
  }
  if (!userColumns.some((col) => col.name === 'avatar_color')) {
    db.exec(`ALTER TABLE users ADD COLUMN avatar_color TEXT NOT NULL DEFAULT '#6366f1'`);
  }
  if (!userColumns.some((col) => col.name === 'theme')) {
    db.exec(`ALTER TABLE users ADD COLUMN theme TEXT NOT NULL DEFAULT 'system'`);
  }
  if (!userColumns.some((col) => col.name === 'default_account_id')) {
    db.exec(`ALTER TABLE users ADD COLUMN default_account_id TEXT`);
  }
  if (!userColumns.some((col) => col.name === 'pin_hash')) {
    db.exec(`ALTER TABLE users ADD COLUMN pin_hash TEXT`);
  }
  if (!userColumns.some((col) => col.name === 'budget_cycle_frequency')) {
    db.exec(`ALTER TABLE users ADD COLUMN budget_cycle_frequency TEXT NOT NULL DEFAULT 'MONTHLY'`);
  }
  if (!userColumns.some((col) => col.name === 'notify_partner')) {
    db.exec(`ALTER TABLE users ADD COLUMN notify_partner INTEGER NOT NULL DEFAULT 1`);
  }
  if (!userColumns.some((col) => col.name === 'notify_bills')) {
    db.exec(`ALTER TABLE users ADD COLUMN notify_bills INTEGER NOT NULL DEFAULT 1`);
  }
  if (!userColumns.some((col) => col.name === 'notify_budgets')) {
    db.exec(`ALTER TABLE users ADD COLUMN notify_budgets INTEGER NOT NULL DEFAULT 1`);
  }

  const categoryColumns = db.prepare(`PRAGMA table_info(categories)`).all();
  if (!categoryColumns.some((col) => col.name === 'is_archived')) {
    db.exec(`ALTER TABLE categories ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0`);
  }
  if (!categoryColumns.some((col) => col.name === 'sort_order')) {
    db.exec(`ALTER TABLE categories ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 999999`);
  }

  for (const tbl of ['accounts', 'categories', 'recurring_rules', 'transactions', 'ledger_entries']) {
    const cols = db.prepare(`PRAGMA table_info(${tbl})`).all();
    if (!cols.some((col) => col.name === 'household_id')) {
      db.exec(`ALTER TABLE ${tbl} ADD COLUMN household_id TEXT`);
    }
  }
  const txCols = db.prepare(`PRAGMA table_info(transactions)`).all();
  if (!txCols.some((col) => col.name === 'linked_transaction_id')) {
    db.exec(`ALTER TABLE transactions ADD COLUMN linked_transaction_id TEXT`);
  }

  const rrMaster = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'recurring_rules'`).get();
  if (rrMaster?.sql && !rrMaster.sql.includes('SEMI_MONTHLY')) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      BEGIN IMMEDIATE;
      CREATE TABLE recurring_rules_new (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        title TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('EXPENSE', 'INCOME', 'TRANSFER')),
        default_amount_minor INTEGER NOT NULL CHECK (default_amount_minor > 0),
        account_id TEXT NOT NULL REFERENCES accounts(id),
        transfer_destination_account_id TEXT REFERENCES accounts(id),
        category_id TEXT REFERENCES categories(id),
        frequency TEXT NOT NULL CHECK (frequency IN ('MONTHLY', 'SEMI_MONTHLY', 'WEEKLY', 'YEARLY')),
        next_due_date TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        household_id TEXT
      );
      INSERT INTO recurring_rules_new (
        id, user_id, title, type, default_amount_minor, account_id,
        transfer_destination_account_id, category_id, frequency, next_due_date,
        is_active, created_at, household_id
      )
      SELECT id, user_id, title, type, default_amount_minor, account_id,
             transfer_destination_account_id, category_id, frequency, next_due_date,
             is_active, created_at, household_id
      FROM recurring_rules;
      DROP TABLE recurring_rules;
      ALTER TABLE recurring_rules_new RENAME TO recurring_rules;
      COMMIT;
      PRAGMA foreign_keys = ON;
    `);
  }

  let txDepth = 0;
  function runInTransaction(fn) {
    const spName = `sp_${txDepth}`;
    if (txDepth === 0) {
      db.exec('BEGIN IMMEDIATE');
    } else {
      db.exec(`SAVEPOINT ${spName}`);
    }
    txDepth += 1;
    try {
      const result = fn();
      txDepth -= 1;
      if (txDepth === 0) {
        db.exec('COMMIT');
      } else {
        db.exec(`RELEASE SAVEPOINT ${spName}`);
      }
      return result;
    } catch (err) {
      txDepth -= 1;
      try {
        if (txDepth === 0) {
          db.exec('ROLLBACK');
        } else {
          db.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName}`);
        }
      } catch {
        // ignore rollback error if already rolled back
      }
      throw err;
    }
  }

  function getUserHousehold(userId) {
    const membership = db.prepare(`
      SELECT h.*, hm.role
      FROM household_members hm
      JOIN households h ON h.id = hm.household_id
      WHERE hm.user_id = ?
      LIMIT 1
    `).get(userId);
    if (!membership) return null;

    const members = db.prepare(`
      SELECT hm.user_id, hm.role, hm.joined_at, u.display_name, u.email, u.avatar_color
      FROM household_members hm
      JOIN users u ON u.id = hm.user_id
      WHERE hm.household_id = ?
      ORDER BY hm.joined_at ASC
    `).all(membership.id).map((m) => ({
      userId: m.user_id,
      role: m.role,
      joinedAt: m.joined_at,
      displayName: m.display_name || null,
      email: m.email,
      avatarColor: m.avatar_color || '#6366f1',
    }));

    return {
      id: membership.id,
      name: membership.name,
      currencyCode: membership.currency_code,
      budgetCycleFrequency: membership.budget_cycle_frequency || 'MONTHLY',
      budgetCycleStartDay: Number(membership.budget_cycle_start_day || 1),
      role: membership.role,
      members,
    };
  }

  function listHouseholdMemberIds(householdId) {
    if (!householdId) return [];
    return db.prepare(`SELECT user_id FROM household_members WHERE household_id = ?`).all(householdId).map((r) => r.user_id);
  }

  function resolveScope(userId, scope = 'personal') {
    if (scope === 'household') {
      const hh = getUserHousehold(userId);
      if (!hh) {
        const err = new Error('You are not a member of a household');
        err.statusCode = 403;
        throw err;
      }
      return { scope: 'household', userId, householdId: hh.id, household: hh };
    }
    return { scope: 'personal', userId, householdId: null, household: null };
  }

  function scopeFilter(resolved, alias = '') {
    const prefix = alias ? `${alias}.` : '';
    if (resolved.householdId) {
      return { sql: `${prefix}household_id = ?`, params: [resolved.householdId] };
    }
    return { sql: `${prefix}user_id = ? AND ${prefix}household_id IS NULL`, params: [resolved.userId] };
  }

  function generateInviteCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i += 1) {
      code += chars[bytes[i] % chars.length];
    }
    return code;
  }

  function createHousehold(userId, { name = 'Our Household' } = {}) {
    const existing = getUserHousehold(userId);
    if (existing) {
      const err = new Error('You already belong to a household');
      err.statusCode = 409;
      throw err;
    }
    const user = getUser(userId);
    if (!user) throw new Error('User not found');
    const cleanName = String(name || '').trim() || 'Our Household';
    if (cleanName.length > 60) {
      throw new RangeError('Household name must be 60 characters or fewer');
    }

    return runInTransaction(() => {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO households (id, name, currency_code, budget_cycle_frequency, budget_cycle_start_day, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, cleanName, user.homeCurrencyCode, user.budgetCycleFrequency || 'MONTHLY', user.budgetCycleStartDay || 1, userId, now);

      db.prepare(`
        INSERT INTO household_members (household_id, user_id, role, joined_at)
        VALUES (?, ?, 'OWNER', ?)
      `).run(id, userId, now);

      const starters = [
        { name: 'Groceries', kind: 'EXPENSE', monthlyCapMinor: 50000, icon: 'shopping-cart', color: '#10b981' },
        { name: 'Dining Out', kind: 'EXPENSE', monthlyCapMinor: 25000, icon: 'utensils', color: '#f59e0b' },
        { name: 'Transport', kind: 'EXPENSE', monthlyCapMinor: 15000, icon: 'car', color: '#3b82f6' },
        { name: 'Utilities', kind: 'EXPENSE', monthlyCapMinor: 20000, icon: 'zap', color: '#8b5cf6' },
        { name: 'Salary / Pool', kind: 'INCOME', monthlyCapMinor: null, icon: 'briefcase', color: '#22c55e' },
      ];
      for (let i = 0; i < starters.length; i += 1) {
        const s = starters[i];
        db.prepare(`
          INSERT INTO categories (id, user_id, household_id, name, kind, monthly_cap_minor, icon, color, usage_count, sort_order, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        `).run(crypto.randomUUID(), userId, id, s.name, s.kind, s.monthlyCapMinor, s.icon, s.color, i + 1, now);
      }

      return getUserHousehold(userId);
    });
  }

  function updateHouseholdSettings(userId, { name, currencyCode, budgetCycleFrequency, budgetCycleStartDay } = {}) {
    const hh = getUserHousehold(userId);
    if (!hh) {
      const err = new Error('You are not a member of a household');
      err.statusCode = 404;
      throw err;
    }
    const nextName = name !== undefined ? String(name).trim() : hh.name;
    if (!nextName || nextName.length > 60) {
      throw new RangeError('Household name must be 1 to 60 characters');
    }
    const nextCurrency = currencyCode ? String(currencyCode).toUpperCase() : hh.currencyCode;
    const nextFreq = budgetCycleFrequency !== undefined ? budgetCycleFrequency : hh.budgetCycleFrequency;
    if (!VALID_CYCLE_FREQUENCIES.has(nextFreq)) {
      throw new RangeError('budgetCycleFrequency must be MONTHLY or SEMI_MONTHLY');
    }
    const nextStartDay = budgetCycleStartDay !== undefined ? Number(budgetCycleStartDay) : hh.budgetCycleStartDay;
    if (!Number.isInteger(nextStartDay) || nextStartDay < 1 || nextStartDay > 28) {
      throw new RangeError('budgetCycleStartDay must be an integer between 1 and 28');
    }

    db.prepare(`
      UPDATE households
      SET name = ?, currency_code = ?, budget_cycle_frequency = ?, budget_cycle_start_day = ?
      WHERE id = ?
    `).run(nextName, nextCurrency, nextFreq, nextStartDay, hh.id);

    return getUserHousehold(userId);
  }

  function createHouseholdInvite(userId, { invitedEmail = null, ttlHours = 24 } = {}) {
    const hh = getUserHousehold(userId);
    if (!hh) {
      const err = new Error('You must belong to a household to invite someone');
      err.statusCode = 403;
      throw err;
    }
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlHours * 60 * 60 * 1000).toISOString();
    const cleanEmail = invitedEmail ? String(invitedEmail).trim().toLowerCase() : null;

    let code = generateInviteCode();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const clash = db.prepare(`SELECT id FROM household_invites WHERE code = ?`).get(code);
      if (!clash) break;
      code = generateInviteCode();
    }

    const id = crypto.randomUUID();
    db.prepare(`
      INSERT INTO household_invites (id, household_id, code, invited_email, created_by, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, hh.id, code, cleanEmail, userId, expiresAt, now.toISOString());

    return {
      id,
      householdId: hh.id,
      householdName: hh.name,
      code,
      invitedEmail: cleanEmail,
      expiresAt,
    };
  }

  const NOTIF_CURRENCY_SYMBOLS = { USD: '$', PHP: '₱', EUR: '€', GBP: '£' };

  function formatNotifMoney(amountMinor, currencyCode = 'USD') {
    const sym = NOTIF_CURRENCY_SYMBOLS[currencyCode] || `${currencyCode} `;
    const abs = Math.abs(Number(amountMinor) || 0);
    const whole = Math.floor(abs / 100).toLocaleString('en-US');
    const cents = String(abs % 100).padStart(2, '0');
    return `${sym}${whole}.${cents}`;
  }

  function createNotification(userId, {
    householdId = null,
    kind,
    title,
    body = '',
    linkView = 'home',
    linkScope = 'personal',
    dedupKey = null,
  }) {
    const user = getUser(userId);
    if (!user) return null;
    if (kind === 'PARTNER_ACTIVITY' && !user.notifyPartner) return null;
    if (kind === 'DUE_BILL' && !user.notifyBills) return null;
    if (kind === 'BUDGET_ALERT' && !user.notifyBudgets) return null;

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const res = db.prepare(`
      INSERT OR IGNORE INTO notifications (
        id, user_id, household_id, kind, title, body, link_view, link_scope, dedup_key, is_read, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(id, userId, householdId, kind, title, body, linkView, linkScope, dedupKey, now);

    if (Number(res.changes) === 0) return null;
    return {
      id,
      userId,
      householdId,
      kind,
      title,
      body,
      linkView,
      linkScope,
      isRead: false,
      createdAt: now,
    };
  }

  function listNotifications(userId, { limit = 30 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
    const rows = db.prepare(`
      SELECT * FROM notifications
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT ?
    `).all(userId, safeLimit);

    const unreadRow = db.prepare(`
      SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = ? AND is_read = 0
    `).get(userId);

    return {
      items: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        householdId: r.household_id ?? null,
        kind: r.kind,
        title: r.title,
        body: r.body,
        linkView: r.link_view,
        linkScope: r.link_scope,
        isRead: Boolean(r.is_read),
        createdAt: r.created_at,
      })),
      unreadCount: Number(unreadRow?.cnt ?? 0),
    };
  }

  function markNotificationRead(userId, notificationId) {
    db.prepare(`UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?`).run(notificationId, userId);
    const unreadRow = db.prepare(`SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = ? AND is_read = 0`).get(userId);
    return { unreadCount: Number(unreadRow?.cnt ?? 0) };
  }

  function markAllNotificationsRead(userId) {
    db.prepare(`UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0`).run(userId);
    return { unreadCount: 0 };
  }

  function savePushSubscription(userId, { endpoint, keys, userAgent = '' } = {}) {
    if (!endpoint || typeof endpoint !== 'string') throw new TypeError('Push subscription endpoint is required');
    if (!keys?.p256dh || !keys?.auth) throw new TypeError('Push subscription keys (p256dh, auth) are required');
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET
        user_id = excluded.user_id,
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        user_agent = excluded.user_agent
    `).run(id, userId, endpoint.trim(), String(keys.p256dh), String(keys.auth), String(userAgent || '').slice(0, 200), now);
    return { ok: true };
  }

  function deletePushSubscription(userId, endpoint) {
    if (!endpoint) return { deleted: false };
    const res = db.prepare(`DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?`).run(userId, String(endpoint).trim());
    return { deleted: Number(res.changes) > 0 };
  }

  function deletePushSubscriptionByEndpoint(endpoint) {
    if (!endpoint) return;
    db.prepare(`DELETE FROM push_subscriptions WHERE endpoint = ?`).run(String(endpoint).trim());
  }

  function listPushSubscriptions(userId) {
    return db.prepare(`SELECT * FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC`).all(userId).map((r) => ({
      id: r.id,
      endpoint: r.endpoint,
      keys: { p256dh: r.p256dh, auth: r.auth },
      userAgent: r.user_agent || '',
      createdAt: r.created_at,
    }));
  }

  function checkDueBillNotifications(userId, todayStr = new Date().toISOString().slice(0, 10)) {
    const user = getUser(userId);
    if (!user || !user.notifyBills) return [];

    const [y, m, d] = todayStr.split('-').map(Number);
    const tomorrowStr = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    const hh = getUserHousehold(userId);

    const created = [];
    const rules = db.prepare(`
      SELECT * FROM recurring_rules
      WHERE is_active = 1
        AND next_due_date <= ?
        AND ((user_id = ? AND household_id IS NULL)${hh ? ' OR household_id = ?' : ''})
    `).all(...(hh ? [tomorrowStr, userId, hh.id] : [tomorrowStr, userId]));

    for (const r of rules) {
      const isHh = Boolean(r.household_id);
      const currency = isHh && hh ? hh.currencyCode : user.homeCurrencyCode;
      const amtStr = formatNotifMoney(r.default_amount_minor, currency);
      const whenLabel = r.next_due_date < todayStr
        ? 'Overdue'
        : r.next_due_date === todayStr
          ? 'Due today'
          : 'Due tomorrow';
      const notif = createNotification(userId, {
        householdId: r.household_id ?? null,
        kind: 'DUE_BILL',
        title: `${r.title} · ${whenLabel} (${amtStr})`,
        body: isHh && hh ? `${hh.name} · Due Soon` : 'Personal · Due Soon',
        linkView: 'home',
        linkScope: isHh ? 'household' : 'personal',
        dedupKey: `due:${r.id}:${r.next_due_date}`,
      });
      if (notif) created.push(notif);
    }
    return created;
  }

  function emitTransactionNotifications(actorUserId, tx, scope, { skipPartner = false } = {}) {
    if (!tx || tx.type === 'ADJUSTMENT') return;
    const actor = getUser(actorUserId);
    if (!actor) return;
    const actorName = actor.displayName || actor.email.split('@')[0];

    if (scope === 'household' && tx.householdId && !skipPartner) {
      const hh = getUserHousehold(actorUserId);
      const currency = hh?.currencyCode || actor.homeCurrencyCode;
      const amtStr = formatNotifMoney(tx.amountMinor, currency);
      const actionVerb = tx.type === 'INCOME' ? 'added income' : tx.type === 'REFUND' ? 'logged a refund of' : tx.type === 'TRANSFER' ? 'transferred' : 'logged';
      const catPart = tx.categoryName ? ` in ${tx.categoryName}` : '';
      const title = `${actorName} ${actionVerb} ${amtStr}${catPart}`;
      const body = tx.note ? `${hh?.name || 'Household'} · ${tx.note}` : (hh?.name || 'Household');
      for (const memberId of listHouseholdMemberIds(tx.householdId)) {
        if (memberId !== actorUserId) {
          createNotification(memberId, {
            householdId: tx.householdId,
            kind: 'PARTNER_ACTIVITY',
            title,
            body,
            linkView: 'home',
            linkScope: 'household',
          });
        }
      }
    }

    if (tx.type === 'EXPENSE' && tx.categoryId) {
      const hh = scope === 'household' ? getUserHousehold(actorUserId) : null;
      const cat = getCategory(actorUserId, tx.categoryId, scope);
      if (cat && cat.kind === 'EXPENSE' && cat.monthlyCapMinor && cat.monthlyCapMinor > 0) {
        const cycleStartDay = hh ? hh.budgetCycleStartDay : actor.budgetCycleStartDay;
        const cycleFrequency = hh ? hh.budgetCycleFrequency : actor.budgetCycleFrequency;
        const { cycleStart, cycleEnd } = getBudgetCycleWindow(tx.occurredOn, cycleStartDay, cycleFrequency);
        const resolved = resolveScope(actorUserId, scope);
        const sf = scopeFilter(resolved);
        const spendRow = db.prepare(`
          SELECT
            COALESCE(SUM(CASE WHEN type = 'EXPENSE' THEN amount_minor ELSE 0 END), 0) -
            COALESCE(SUM(CASE WHEN type = 'REFUND' THEN amount_minor ELSE 0 END), 0) AS net_minor
          FROM transactions
          WHERE ${sf.sql} AND category_id = ? AND voided_at IS NULL
            AND occurred_on >= ? AND occurred_on <= ? AND type IN ('EXPENSE', 'REFUND')
        `).get(...sf.params, cat.id, cycleStart, cycleEnd);

        const netMinor = Number(spendRow?.net_minor ?? 0);
        const pct = Math.round((netMinor / cat.monthlyCapMinor) * 100);
        if (pct >= 80) {
          const threshold = pct >= 100 ? 100 : 80;
          const label = threshold === 100
            ? `${cat.name} hit ${pct}% (over budget)`
            : `${cat.name} reached ${pct}% of cap`;
          const targets = scope === 'household' && hh ? listHouseholdMemberIds(hh.id) : [actorUserId];
          for (const targetId of targets) {
            createNotification(targetId, {
              householdId: hh?.id ?? null,
              kind: 'BUDGET_ALERT',
              title: label,
              body: hh ? `${hh.name} · Monthly Budgets` : 'Personal · Monthly Budgets',
              linkView: 'home',
              linkScope: scope,
              dedupKey: `cap:${cat.id}:${cycleStart}:${threshold}`,
            });
          }
        }
      }
    }
  }

  function joinHouseholdByCode(userId, rawCode) {
    const existing = getUserHousehold(userId);
    if (existing) {
      const err = new Error('You already belong to a household. Leave it first to join another.');
      err.statusCode = 409;
      throw err;
    }
    const code = String(rawCode || '').trim().toUpperCase();
    if (!code) {
      const err = new Error('Invite code is required');
      err.statusCode = 400;
      throw err;
    }

    return runInTransaction(() => {
      const invite = db.prepare(`SELECT * FROM household_invites WHERE code = ?`).get(code);
      if (!invite || invite.used_at) {
        const err = new Error('Invalid or already used invite code');
        err.statusCode = 404;
        throw err;
      }
      if (Date.parse(invite.expires_at) <= Date.now()) {
        const err = new Error('Invite code has expired');
        err.statusCode = 410;
        throw err;
      }
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO household_members (household_id, user_id, role, joined_at)
        VALUES (?, ?, 'MEMBER', ?)
      `).run(invite.household_id, userId, now);

      db.prepare(`
        UPDATE household_invites SET used_at = ?, used_by = ? WHERE id = ?
      `).run(now, userId, invite.id);

      const hh = getUserHousehold(userId);
      const joiner = getUser(userId);
      const joinerName = joiner?.displayName || joiner?.email?.split('@')[0] || 'Your partner';
      for (const memberId of listHouseholdMemberIds(invite.household_id)) {
        if (memberId !== userId) {
          createNotification(memberId, {
            householdId: invite.household_id,
            kind: 'PARTNER_ACTIVITY',
            title: `${joinerName} joined ${hh?.name || 'your household'}`,
            body: 'Household · Tap to view shared budget',
            linkView: 'home',
            linkScope: 'household',
          });
        }
      }

      return hh;
    });
  }

  function leaveHousehold(userId) {
    const hh = getUserHousehold(userId);
    if (!hh) return { left: false };
    return runInTransaction(() => {
      db.prepare(`DELETE FROM household_members WHERE household_id = ? AND user_id = ?`).run(hh.id, userId);
      const remaining = db.prepare(`SELECT COUNT(*) AS cnt FROM household_members WHERE household_id = ?`).get(hh.id);
      if (Number(remaining?.cnt ?? 0) === 0) {
        db.prepare(`DELETE FROM households WHERE id = ?`).run(hh.id);
      }
      return { left: true, householdId: hh.id };
    });
  }

  function contributeToHousehold(userId, {
    personalAccountId,
    householdAccountId,
    amountMinor,
    occurredOn = new Date().toISOString().slice(0, 10),
    note = '',
  }) {
    assertPositiveIntegerMinor(amountMinor, 'amountMinor');
    const hh = getUserHousehold(userId);
    if (!hh) {
      const err = new Error('You must belong to a household to contribute');
      err.statusCode = 403;
      throw err;
    }

    return runInTransaction(() => {
      requireOwnedAccount(userId, personalAccountId, 'Personal account', 'personal');
      requireOwnedAccount(userId, householdAccountId, 'Household account', 'household');

      let personalCat = db.prepare(`
        SELECT * FROM categories
        WHERE user_id = ? AND household_id IS NULL AND kind = 'EXPENSE' AND LOWER(name) = 'household contribution'
        LIMIT 1
      `).get(userId);
      if (!personalCat) {
        personalCat = createCategory(userId, {
          name: 'Household Contribution',
          kind: 'EXPENSE',
          monthlyCapMinor: null,
          icon: 'users',
          color: '#818cf8',
        }, 'personal');
      }

      let hhCat = db.prepare(`
        SELECT * FROM categories
        WHERE household_id = ? AND kind = 'INCOME' AND is_archived = 0
        ORDER BY sort_order ASC, usage_count DESC, created_at ASC
        LIMIT 1
      `).get(hh.id);
      if (!hhCat) {
        hhCat = createCategory(userId, {
          name: 'Partner Contribution',
          kind: 'INCOME',
          monthlyCapMinor: null,
          icon: 'briefcase',
          color: '#22c55e',
        }, 'household');
      }

      const cleanNote = String(note || '').trim();
      const personalTransaction = recordTransaction(userId, {
        type: 'EXPENSE',
        amountMinor,
        accountId: personalAccountId,
        categoryId: personalCat.id,
        occurredOn,
        note: cleanNote || `Contribution to ${hh.name}`,
      }, 'personal');

      const householdTransaction = recordTransaction(userId, {
        type: 'INCOME',
        amountMinor,
        accountId: householdAccountId,
        categoryId: hhCat.id,
        occurredOn,
        note: cleanNote || 'Household Contribution',
      }, 'household', { skipPartnerNotification: true });

      db.prepare(`UPDATE transactions SET linked_transaction_id = ? WHERE id = ?`).run(householdTransaction.id, personalTransaction.id);
      db.prepare(`UPDATE transactions SET linked_transaction_id = ? WHERE id = ?`).run(personalTransaction.id, householdTransaction.id);
      personalTransaction.linkedTransactionId = householdTransaction.id;
      householdTransaction.linkedTransactionId = personalTransaction.id;

      const actor = getUser(userId);
      const actorName = actor?.displayName || actor?.email?.split('@')[0] || 'Your partner';
      const amtStr = formatNotifMoney(amountMinor, hh.currencyCode || actor?.homeCurrencyCode);
      for (const memberId of listHouseholdMemberIds(hh.id)) {
        if (memberId !== userId) {
          createNotification(memberId, {
            householdId: hh.id,
            kind: 'PARTNER_ACTIVITY',
            title: `${actorName} contributed ${amtStr} to ${hh.name}`,
            body: cleanNote || 'Personal → Household contribution',
            linkView: 'home',
            linkScope: 'household',
          });
        }
      }

      return { personalTransaction, householdTransaction };
    });
  }

  function recalculateAccountBalance(userId, accountId) {
    const row = db.prepare(`
      SELECT COALESCE(SUM(signed_amount_minor), 0) AS total_minor
      FROM ledger_entries
      WHERE account_id = ? AND voided_at IS NULL
    `).get(accountId);

    const totalMinor = Number(row?.total_minor ?? 0);
    db.prepare(`
      UPDATE accounts
      SET cached_balance_minor = ?
      WHERE id = ?
    `).run(totalMinor, accountId);

    return totalMinor;
  }

  function requireOwnedAccount(userId, accountId, label = 'Account', scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    const acc = db.prepare(`SELECT * FROM accounts WHERE id = ? AND ${sf.sql}`).get(accountId, ...sf.params);
    if (!acc) {
      throw new Error(`${label} not found or access denied for tenant ${userId}`);
    }
    return acc;
  }

  function requireOwnedCategory(userId, categoryId, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    const cat = db.prepare(`SELECT * FROM categories WHERE id = ? AND ${sf.sql}`).get(categoryId, ...sf.params);
    if (!cat) {
      throw new Error(`Category not found or access denied for tenant ${userId}`);
    }
    return cat;
  }

  function createUser({ id = crypto.randomUUID(), email, homeCurrencyCode = 'USD', budgetCycleStartDay = 1, emailVerified = true }) {
    if (!email || typeof email !== 'string') {
      throw new TypeError('Valid user email is required');
    }
    if (!Number.isInteger(budgetCycleStartDay) || budgetCycleStartDay < 1 || budgetCycleStartDay > 28) {
      throw new RangeError('budgetCycleStartDay must be an integer between 1 and 28');
    }
    const now = new Date().toISOString();
    const verifiedAt = emailVerified ? now : null;
    db.prepare(`
      INSERT INTO users (id, email, home_currency_code, budget_cycle_start_day, email_verified_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, email.trim(), homeCurrencyCode.toUpperCase(), budgetCycleStartDay, verifiedAt, now);

    return getUser(id);
  }

  function registerUser({ email, password, homeCurrencyCode = 'USD', budgetCycleStartDay = 1, emailVerified = false } = {}) {
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      const err = new TypeError('Valid user email is required');
      err.code = 'INVALID_EMAIL';
      err.statusCode = 400;
      throw err;
    }
    const normalizedEmail = email.trim().toLowerCase();
    const passwordHash = hashPassword(password);

    if (typeof homeCurrencyCode !== 'string' || !homeCurrencyCode.trim()) {
      throw new TypeError('Valid homeCurrencyCode is required');
    }
    const cycleDay = Number(budgetCycleStartDay);
    if (!Number.isInteger(cycleDay) || cycleDay < 1 || cycleDay > 28) {
      throw new RangeError('budgetCycleStartDay must be an integer between 1 and 28');
    }

    return runInTransaction(() => {
      const existing = db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(normalizedEmail);
      if (existing) {
        const err = new Error('An account with this email already exists');
        err.code = 'DUPLICATE_EMAIL';
        err.statusCode = 409;
        throw err;
      }

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const verifiedAt = emailVerified ? now : null;
      db.prepare(`
        INSERT INTO users (id, email, password_hash, home_currency_code, budget_cycle_start_day, email_verified_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, normalizedEmail, passwordHash, homeCurrencyCode.trim().toUpperCase(), cycleDay, verifiedAt, now);

      for (const cat of STARTER_CATEGORIES) {
        createCategory(id, cat);
      }

      return getUser(id);
    });
  }

  function authenticateUser({ email, password } = {}) {
    if (typeof email !== 'string' || typeof password !== 'string') {
      return null;
    }
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) {
      return null;
    }
    const row = db.prepare(`SELECT id, password_hash, email_verified_at FROM users WHERE LOWER(email) = ?`).get(normalizedEmail);
    if (!row || !row.password_hash) {
      return null;
    }
    if (!verifyPassword(password, row.password_hash)) {
      return null;
    }
    if (!row.email_verified_at) {
      const err = new Error('Please confirm your email address before signing in.');
      err.code = 'EMAIL_NOT_VERIFIED';
      err.statusCode = 403;
      throw err;
    }
    return getUser(row.id);
  }

  function createSession(userId, ttlMs = DEFAULT_SESSION_TTL_MS) {
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs)) {
      throw new TypeError('ttlMs must be a finite number');
    }
    const user = getUser(userId);
    if (!user) {
      throw new Error('User not found');
    }
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashSessionToken(rawToken);
    const id = crypto.randomUUID();
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();

    db.prepare(`
      INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, userId, tokenHash, expiresAt, createdAt);

    return {
      rawToken,
      session: { id, userId, expiresAt, createdAt },
    };
  }

  function getSessionByToken(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') {
      return null;
    }
    const tokenHash = hashSessionToken(rawToken);
    const row = db.prepare(`
      SELECT id, user_id, expires_at, created_at
      FROM sessions
      WHERE token_hash = ?
    `).get(tokenHash);
    if (!row) {
      return null;
    }
    const expiresMs = Date.parse(row.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      db.prepare(`DELETE FROM sessions WHERE id = ?`).run(row.id);
      return null;
    }
    return {
      id: row.id,
      userId: row.user_id,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    };
  }

  function renewSessionIfNeeded(sessionId, ttlMs = DEFAULT_SESSION_TTL_MS) {
    if (!sessionId || typeof sessionId !== 'string') {
      return null;
    }
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new TypeError('ttlMs must be a positive finite number');
    }
    const row = db.prepare(`SELECT id, expires_at FROM sessions WHERE id = ?`).get(sessionId);
    if (!row) {
      return null;
    }
    const nowMs = Date.now();
    const expiresMs = Date.parse(row.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      db.prepare(`DELETE FROM sessions WHERE id = ?`).run(row.id);
      return null;
    }
    if (expiresMs - nowMs < ttlMs / 2) {
      const nextExpiresAt = new Date(nowMs + ttlMs).toISOString();
      db.prepare(`UPDATE sessions SET expires_at = ? WHERE id = ?`).run(nextExpiresAt, row.id);
      return { renewed: true, expiresAt: nextExpiresAt };
    }
    return { renewed: false, expiresAt: row.expires_at };
  }

  function deleteSessionByToken(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') {
      return false;
    }
    const tokenHash = hashSessionToken(rawToken);
    const result = db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(tokenHash);
    return Number(result.changes) > 0;
  }

  function getUser(userId) {
    const u = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
    if (!u) return null;
    return {
      id: u.id,
      email: u.email,
      displayName: u.display_name ?? null,
      avatarColor: u.avatar_color || '#6366f1',
      theme: u.theme || 'system',
      defaultAccountId: u.default_account_id ?? null,
      homeCurrencyCode: u.home_currency_code,
      budgetCycleStartDay: Number(u.budget_cycle_start_day),
      budgetCycleFrequency: u.budget_cycle_frequency || 'MONTHLY',
      notifyPartner: u.notify_partner !== undefined ? Boolean(u.notify_partner) : true,
      notifyBills: u.notify_bills !== undefined ? Boolean(u.notify_bills) : true,
      notifyBudgets: u.notify_budgets !== undefined ? Boolean(u.notify_budgets) : true,
      lastUsedAccountId: u.last_used_account_id,
      hasPin: Boolean(u.pin_hash),
      emailVerified: Boolean(u.email_verified_at),
      createdAt: u.created_at,
    };
  }

  function updateUserProfile(userId, {
    displayName,
    avatarColor,
    theme,
    defaultAccountId,
    homeCurrencyCode,
    budgetCycleStartDay,
    budgetCycleFrequency,
    notifyPartner,
    notifyBills,
    notifyBudgets,
  } = {}) {
    const user = getUser(userId);
    if (!user) throw new Error('User not found');

    let nextDisplayName = user.displayName;
    if (displayName !== undefined) {
      if (displayName === null) {
        nextDisplayName = null;
      } else {
        if (typeof displayName !== 'string') {
          throw new TypeError('displayName must be a string');
        }
        const trimmed = displayName.trim();
        if (trimmed.length > 60) {
          throw new RangeError('displayName must be 60 characters or fewer');
        }
        nextDisplayName = trimmed.length > 0 ? trimmed : null;
      }
    }

    let nextAvatarColor = user.avatarColor;
    if (avatarColor !== undefined) {
      if (typeof avatarColor !== 'string' || !VALID_AVATAR_COLORS.has(avatarColor.toLowerCase())) {
        throw new RangeError('Invalid avatarColor');
      }
      nextAvatarColor = avatarColor.toLowerCase();
    }

    let nextTheme = user.theme;
    if (theme !== undefined) {
      if (typeof theme !== 'string' || !VALID_THEMES.has(theme)) {
        throw new RangeError('theme must be system, dark, or light');
      }
      nextTheme = theme;
    }

    let nextDefaultAccountId = user.defaultAccountId;
    if (defaultAccountId !== undefined) {
      if (defaultAccountId === null || defaultAccountId === '') {
        nextDefaultAccountId = null;
      } else {
        const acc = requireOwnedAccount(userId, defaultAccountId, 'Default account');
        if (acc.is_archived) {
          throw new RangeError('Default account cannot be archived');
        }
        nextDefaultAccountId = acc.id;
      }
    }

    const nextCurrency = homeCurrencyCode ? homeCurrencyCode.toUpperCase() : user.homeCurrencyCode;
    const nextStartDay = budgetCycleStartDay !== undefined ? Number(budgetCycleStartDay) : user.budgetCycleStartDay;
    if (!Number.isInteger(nextStartDay) || nextStartDay < 1 || nextStartDay > 28) {
      throw new RangeError('budgetCycleStartDay must be an integer between 1 and 28');
    }

    let nextCycleFrequency = user.budgetCycleFrequency || 'MONTHLY';
    if (budgetCycleFrequency !== undefined) {
      if (typeof budgetCycleFrequency !== 'string' || !VALID_CYCLE_FREQUENCIES.has(budgetCycleFrequency)) {
        throw new RangeError('budgetCycleFrequency must be MONTHLY or SEMI_MONTHLY');
      }
      nextCycleFrequency = budgetCycleFrequency;
    }

    const nextNotifyPartner = notifyPartner !== undefined ? (notifyPartner ? 1 : 0) : (user.notifyPartner ? 1 : 0);
    const nextNotifyBills = notifyBills !== undefined ? (notifyBills ? 1 : 0) : (user.notifyBills ? 1 : 0);
    const nextNotifyBudgets = notifyBudgets !== undefined ? (notifyBudgets ? 1 : 0) : (user.notifyBudgets ? 1 : 0);

    db.prepare(`
      UPDATE users
      SET display_name = ?, avatar_color = ?, theme = ?, default_account_id = ?,
          home_currency_code = ?, budget_cycle_start_day = ?, budget_cycle_frequency = ?,
          notify_partner = ?, notify_bills = ?, notify_budgets = ?
      WHERE id = ?
    `).run(
      nextDisplayName,
      nextAvatarColor,
      nextTheme,
      nextDefaultAccountId,
      nextCurrency,
      nextStartDay,
      nextCycleFrequency,
      nextNotifyPartner,
      nextNotifyBills,
      nextNotifyBudgets,
      userId
    );
    return getUser(userId);
  }

  function updateUserSettings(userId, { homeCurrencyCode, budgetCycleStartDay }) {
    return updateUserProfile(userId, { homeCurrencyCode, budgetCycleStartDay });
  }

  function changePassword(userId, { currentPassword, newPassword, currentSessionToken = null } = {}) {
    const row = db.prepare(`SELECT id, email, password_hash FROM users WHERE id = ?`).get(userId);
    if (!row) throw new Error('User not found');
    if (DEMO_EMAILS.has(String(row.email).toLowerCase())) {
      const err = new Error('Demo accounts cannot change password');
      err.statusCode = 403;
      throw err;
    }
    if (!row.password_hash || !verifyPassword(currentPassword, row.password_hash)) {
      const err = new Error('Current password is incorrect');
      err.statusCode = 400;
      throw err;
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      throw new RangeError('New password must be at least 8 characters long');
    }
    const nextHash = hashPassword(newPassword);
    runInTransaction(() => {
      db.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).run(nextHash, userId);
      if (currentSessionToken && typeof currentSessionToken === 'string') {
        const currentHash = hashSessionToken(currentSessionToken);
        db.prepare(`DELETE FROM sessions WHERE user_id = ? AND token_hash != ?`).run(userId, currentHash);
      } else {
        db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
      }
    });
    return true;
  }

  function hashVerificationCode(userId, code) {
    return crypto.createHash('sha256').update(`${userId}:${String(code).trim()}`).digest('hex');
  }

  function createEmailVerificationCode(email, { ttlMinutes = 15 } = {}) {
    if (typeof email !== 'string' || !email.trim()) return null;
    const normalizedEmail = email.trim().toLowerCase();
    if (DEMO_EMAILS.has(normalizedEmail)) return null;

    const row = db
      .prepare(`SELECT id, email, email_verified_at FROM users WHERE LOWER(email) = ?`)
      .get(normalizedEmail);
    if (!row || row.email_verified_at) return null;

    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashVerificationCode(row.id, code);
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMinutes * 60 * 1000).toISOString();

    runInTransaction(() => {
      db.prepare(`DELETE FROM email_verification_codes WHERE user_id = ? AND used_at IS NULL`).run(row.id);
      db.prepare(
        `INSERT INTO email_verification_codes (id, user_id, code_hash, attempts, expires_at, created_at)
         VALUES (?, ?, ?, 0, ?, ?)`
      ).run(crypto.randomUUID(), row.id, codeHash, expiresAt, createdAt);
    });

    return { code, email: row.email, expiresAt };
  }

  function verifyEmailCode({ email, code } = {}) {
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const cleanCode = typeof code === 'string' ? code.trim() : '';
    if (!normalizedEmail || !/^\d{6}$/.test(cleanCode)) {
      const err = new Error('Please enter a valid 6-digit verification code.');
      err.statusCode = 400;
      throw err;
    }

    const userRow = db
      .prepare(`SELECT id, email, email_verified_at FROM users WHERE LOWER(email) = ?`)
      .get(normalizedEmail);
    if (!userRow) {
      const err = new Error('Verification code is invalid or expired.');
      err.statusCode = 400;
      throw err;
    }
    if (userRow.email_verified_at) {
      return getUser(userRow.id);
    }

    const codeRow = db
      .prepare(
        `SELECT id, code_hash, attempts, expires_at
         FROM email_verification_codes
         WHERE user_id = ? AND used_at IS NULL
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .get(userRow.id);

    const nowIso = new Date().toISOString();
    if (!codeRow || codeRow.expires_at <= nowIso) {
      const err = new Error('Verification code is invalid or expired.');
      err.statusCode = 400;
      throw err;
    }
    if (Number(codeRow.attempts) >= 5) {
      const err = new Error('Too many incorrect codes. Please request a new verification code.');
      err.statusCode = 400;
      throw err;
    }

    const expectedHash = hashVerificationCode(userRow.id, cleanCode);
    if (expectedHash !== codeRow.code_hash) {
      const nextAttempts = Number(codeRow.attempts) + 1;
      db.prepare(`UPDATE email_verification_codes SET attempts = ? WHERE id = ?`).run(nextAttempts, codeRow.id);
      const err = new Error(
        nextAttempts >= 5
          ? 'Too many incorrect codes. Please request a new verification code.'
          : 'Verification code is invalid.'
      );
      err.statusCode = 400;
      throw err;
    }

    runInTransaction(() => {
      db.prepare(`UPDATE email_verification_codes SET used_at = ? WHERE id = ?`).run(nowIso, codeRow.id);
      db.prepare(`UPDATE users SET email_verified_at = ? WHERE id = ? AND email_verified_at IS NULL`).run(nowIso, userRow.id);
    });

    return getUser(userRow.id);
  }

  function hashResetToken(rawToken) {
    return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
  }

  function createPasswordResetToken(email, { ttlMinutes = 30 } = {}) {
    if (typeof email !== 'string' || !email.trim()) return null;
    const normalizedEmail = email.trim().toLowerCase();
    if (DEMO_EMAILS.has(normalizedEmail)) return null;

    const row = db
      .prepare(`SELECT id, email, password_hash FROM users WHERE LOWER(email) = ?`)
      .get(normalizedEmail);
    if (!row || !row.password_hash) return null;

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashResetToken(rawToken);
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMinutes * 60 * 1000).toISOString();

    runInTransaction(() => {
      db.prepare(`DELETE FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL`).run(row.id);
      db.prepare(
        `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(crypto.randomUUID(), row.id, tokenHash, expiresAt, createdAt);
    });

    return { rawToken, email: row.email, expiresAt };
  }

  function consumePasswordResetToken({ token, newPassword } = {}) {
    if (typeof token !== 'string' || !token.trim()) {
      const err = new Error('Reset link is invalid or expired');
      err.statusCode = 400;
      throw err;
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      const err = new RangeError('New password must be at least 8 characters long');
      err.statusCode = 400;
      throw err;
    }

    const tokenHash = hashResetToken(token.trim());
    const nowIso = new Date().toISOString();
    const resetRow = db
      .prepare(
        `SELECT prt.id, prt.user_id, prt.expires_at, prt.used_at, u.email
         FROM password_reset_tokens prt
         JOIN users u ON u.id = prt.user_id
         WHERE prt.token_hash = ?`
      )
      .get(tokenHash);

    if (!resetRow || resetRow.used_at || resetRow.expires_at <= nowIso) {
      const err = new Error('Reset link is invalid or expired');
      err.statusCode = 400;
      throw err;
    }
    if (DEMO_EMAILS.has(String(resetRow.email).toLowerCase())) {
      const err = new Error('Demo accounts cannot reset password');
      err.statusCode = 403;
      throw err;
    }

    const nextHash = hashPassword(newPassword);
    runInTransaction(() => {
      const result = db
        .prepare(
          `UPDATE password_reset_tokens
           SET used_at = ?
           WHERE id = ? AND used_at IS NULL AND expires_at > ?`
        )
        .run(nowIso, resetRow.id, nowIso);
      if (!result || result.changes === 0) {
        const err = new Error('Reset link is invalid or expired');
        err.statusCode = 400;
        throw err;
      }
      db.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).run(nextHash, resetRow.user_id);
      db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(resetRow.user_id);
    });

    return true;
  }

  function setPin(userId, pin) {
    const row = db.prepare(`SELECT id, email FROM users WHERE id = ?`).get(userId);
    if (!row) throw new Error('User not found');
    if (DEMO_EMAILS.has(String(row.email).toLowerCase())) {
      const err = new Error('Demo accounts cannot set a PIN');
      err.statusCode = 403;
      throw err;
    }
    const nextHash = hashPin(pin);
    db.prepare(`UPDATE users SET pin_hash = ? WHERE id = ?`).run(nextHash, userId);
    return getUser(userId);
  }

  function removePin(userId) {
    const row = db.prepare(`SELECT id, email FROM users WHERE id = ?`).get(userId);
    if (!row) throw new Error('User not found');
    if (DEMO_EMAILS.has(String(row.email).toLowerCase())) {
      const err = new Error('Demo accounts cannot modify PIN settings');
      err.statusCode = 403;
      throw err;
    }
    db.prepare(`UPDATE users SET pin_hash = NULL WHERE id = ?`).run(userId);
    return getUser(userId);
  }

  function verifyPin(userId, pin) {
    if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) {
      return false;
    }
    const row = db.prepare(`SELECT pin_hash FROM users WHERE id = ?`).get(userId);
    if (!row || !row.pin_hash) {
      return false;
    }
    return verifyPassword(pin, row.pin_hash);
  }

  function createAccount(userId, {
    id = crypto.randomUUID(),
    name,
    type,
    initialBalanceMinor = 0,
    includeInSafeToSpend,
    occurredOn = new Date().toISOString().slice(0, 10),
  }, scope = 'personal') {
    if (!VALID_ACCOUNT_TYPES.has(type)) {
      throw new TypeError(`Invalid account type: ${type}`);
    }
    assertSignedIntegerMinor(initialBalanceMinor, 'initialBalanceMinor');
    const resolved = resolveScope(userId, scope);

    const defaultSafeToSpend = includeInSafeToSpend !== undefined
      ? Boolean(includeInSafeToSpend)
      : type === 'CASH_CHECKING';

    return runInTransaction(() => {
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO accounts (id, user_id, household_id, name, type, include_in_safe_to_spend, cached_balance_minor, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?)
      `).run(id, userId, resolved.householdId, name.trim(), type, defaultSafeToSpend ? 1 : 0, now);

      // Set last_used_account_id if user doesn't have one yet (personal scope)
      if (!resolved.householdId) {
        const user = getUser(userId);
        if (user && !user.lastUsedAccountId) {
          db.prepare(`UPDATE users SET last_used_account_id = ? WHERE id = ?`).run(id, userId);
        }
      }

      if (initialBalanceMinor !== 0) {
        const txId = crypto.randomUUID();
        const entryId = crypto.randomUUID();
        db.prepare(`
          INSERT INTO transactions (
            id, user_id, household_id, type, amount_minor, account_id, transfer_destination_account_id,
            category_id, occurred_on, note, created_at, updated_at
          ) VALUES (?, ?, ?, 'ADJUSTMENT', ?, ?, NULL, NULL, ?, 'Opening Balance', ?, ?)
        `).run(txId, userId, resolved.householdId, initialBalanceMinor, id, occurredOn, now, now);

        db.prepare(`
          INSERT INTO ledger_entries (
            id, user_id, household_id, transaction_id, account_id, signed_amount_minor, occurred_on, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(entryId, userId, resolved.householdId, txId, id, initialBalanceMinor, occurredOn, now);

        recalculateAccountBalance(userId, id);
      }

      return getAccount(userId, id, scope);
    });
  }

  function getAccount(userId, accountId, scope = 'personal') {
    const row = requireOwnedAccount(userId, accountId, 'Account', scope);
    return {
      id: row.id,
      userId: row.user_id,
      householdId: row.household_id ?? null,
      name: row.name,
      type: row.type,
      includeInSafeToSpend: Boolean(row.include_in_safe_to_spend),
      cachedBalanceMinor: Number(row.cached_balance_minor),
      isArchived: Boolean(row.is_archived),
      createdAt: row.created_at,
    };
  }

  function listAccounts(userId, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    const rows = db.prepare(`
      SELECT * FROM accounts WHERE ${sf.sql} AND is_archived = 0 ORDER BY created_at ASC
    `).all(...sf.params);
    return rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      householdId: row.household_id ?? null,
      name: row.name,
      type: row.type,
      includeInSafeToSpend: Boolean(row.include_in_safe_to_spend),
      cachedBalanceMinor: Number(row.cached_balance_minor),
      isArchived: Boolean(row.is_archived),
      createdAt: row.created_at,
    }));
  }

  function updateAccount(userId, accountId, { name, includeInSafeToSpend, isArchived } = {}, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    const acc = getAccount(userId, accountId, scope);
    const nextName = name !== undefined ? String(name).trim() : acc.name;
    if (!nextName) {
      throw new TypeError('Account name cannot be empty');
    }
    const nextSafe = includeInSafeToSpend !== undefined ? Boolean(includeInSafeToSpend) : acc.includeInSafeToSpend;
    const nextArchived = isArchived !== undefined ? Boolean(isArchived) : acc.isArchived;

    db.prepare(`
      UPDATE accounts
      SET name = ?, include_in_safe_to_spend = ?, is_archived = ?
      WHERE id = ? AND ${sf.sql}
    `).run(nextName, nextSafe ? 1 : 0, nextArchived ? 1 : 0, accountId, ...sf.params);

    return getAccount(userId, accountId, scope);
  }

  function createCategory(userId, {
    id = crypto.randomUUID(),
    name,
    kind,
    monthlyCapMinor = null,
    icon = 'tag',
    color = '#6366f1',
  }, scope = 'personal') {
    if (!VALID_CATEGORY_KINDS.has(kind)) {
      throw new TypeError(`Invalid category kind: ${kind}`);
    }
    if (monthlyCapMinor !== null && monthlyCapMinor !== undefined) {
      assertPositiveIntegerMinor(monthlyCapMinor, 'monthlyCapMinor');
    }
    const resolved = resolveScope(userId, scope);
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO categories (id, user_id, household_id, name, kind, monthly_cap_minor, icon, color, usage_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(id, userId, resolved.householdId, name.trim(), kind, monthlyCapMinor ?? null, icon, color, now);

    return getCategory(userId, id, scope);
  }

  function getCategory(userId, categoryId, scope = 'personal') {
    const row = requireOwnedCategory(userId, categoryId, scope);
    return {
      id: row.id,
      userId: row.user_id,
      householdId: row.household_id ?? null,
      name: row.name,
      kind: row.kind,
      monthlyCapMinor: row.monthly_cap_minor !== null ? Number(row.monthly_cap_minor) : null,
      icon: row.icon,
      color: row.color,
      usageCount: Number(row.usage_count),
      sortOrder: Number(row.sort_order ?? 999999),
      isArchived: Boolean(row.is_archived),
      createdAt: row.created_at,
    };
  }

  function updateCategoryCap(userId, categoryId, monthlyCapMinor, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    requireOwnedCategory(userId, categoryId, scope);
    if (monthlyCapMinor !== null) {
      assertPositiveIntegerMinor(monthlyCapMinor, 'monthlyCapMinor');
    }
    db.prepare(`
      UPDATE categories SET monthly_cap_minor = ? WHERE id = ? AND ${sf.sql}
    `).run(monthlyCapMinor, categoryId, ...sf.params);
    return getCategory(userId, categoryId, scope);
  }

  function updateCategory(userId, categoryId, { name, monthlyCapMinor, color, isArchived, sortOrder } = {}, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    const cat = getCategory(userId, categoryId, scope);
    const nextName = name !== undefined ? String(name).trim() : cat.name;
    if (!nextName) {
      throw new TypeError('Category name cannot be empty');
    }
    let nextCap = cat.monthlyCapMinor;
    if (monthlyCapMinor !== undefined) {
      if (monthlyCapMinor !== null) {
        assertPositiveIntegerMinor(monthlyCapMinor, 'monthlyCapMinor');
      }
      nextCap = cat.kind === 'INCOME' ? null : monthlyCapMinor;
    }
    let nextColor = cat.color;
    if (color !== undefined) {
      const c = String(color).trim();
      if (!/^#[0-9a-fA-F]{6}$/.test(c)) {
        throw new TypeError('Category color must be a 6-digit hex code');
      }
      nextColor = c;
    }
    const nextSortOrder = sortOrder !== undefined ? Number(sortOrder) : cat.sortOrder;
    const nextArchived = isArchived !== undefined ? (isArchived ? 1 : 0) : (cat.isArchived ? 1 : 0);
    db.prepare(`
      UPDATE categories SET name = ?, monthly_cap_minor = ?, color = ?, sort_order = ?, is_archived = ? WHERE id = ? AND ${sf.sql}
    `).run(nextName, nextCap, nextColor, nextSortOrder, nextArchived, categoryId, ...sf.params);
    return getCategory(userId, categoryId, scope);
  }

  function reorderCategories(userId, orderedIds, scope = 'personal') {
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      throw new TypeError('orderedIds must be a non-empty array');
    }
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    return runInTransaction(() => {
      const stmt = db.prepare(`UPDATE categories SET sort_order = ? WHERE id = ? AND ${sf.sql}`);
      orderedIds.forEach((id, idx) => {
        requireOwnedCategory(userId, String(id), scope);
        stmt.run(idx + 1, String(id), ...sf.params);
      });
      return db.prepare(`
        SELECT * FROM categories WHERE ${sf.sql} AND is_archived = 0 ORDER BY sort_order ASC, usage_count DESC, name ASC
      `).all(...sf.params).map((row) => ({
        id: row.id,
        name: row.name,
        sortOrder: Number(row.sort_order ?? 999999),
      }));
    });
  }

  function recordTransaction(userId, {
    id = crypto.randomUUID(),
    type,
    amountMinor,
    accountId,
    transferDestinationAccountId = null,
    categoryId = null,
    occurredOn = new Date().toISOString().slice(0, 10),
    note = '',
    recurringRuleId = null,
  }, scope = 'personal', { skipPartnerNotification = false } = {}) {
    if (!VALID_TX_TYPES.has(type)) {
      throw new TypeError(`Invalid transaction type: ${type}`);
    }

    if (type === 'ADJUSTMENT') {
      assertSignedIntegerMinor(amountMinor, 'amountMinor');
      if (amountMinor === 0) {
        throw new RangeError('Adjustment amountMinor cannot be 0 in integer minor units');
      }
    } else {
      assertPositiveIntegerMinor(amountMinor, 'amountMinor');
    }

    const resolved = resolveScope(userId, scope);

    return runInTransaction(() => {
      requireOwnedAccount(userId, accountId, 'Source account', scope);
      const now = new Date().toISOString();

      if (type === 'TRANSFER') {
        if (!transferDestinationAccountId) {
          throw new Error('TRANSFER requires transferDestinationAccountId');
        }
        if (transferDestinationAccountId === accountId) {
          throw new Error('TRANSFER source and destination accounts must be different');
        }
        if (categoryId !== null && categoryId !== undefined) {
          throw new Error('TRANSFER must not carry a categoryId');
        }
        requireOwnedAccount(userId, transferDestinationAccountId, 'Destination account', scope);
      } else if (type === 'EXPENSE' || type === 'REFUND') {
        if (!categoryId) {
          throw new Error(`${type} requires a categoryId`);
        }
        const cat = requireOwnedCategory(userId, categoryId, scope);
        if (cat.kind !== 'EXPENSE') {
          throw new Error(`${type} must use an EXPENSE category (got ${cat.kind})`);
        }
      } else if (type === 'INCOME') {
        if (!categoryId) {
          throw new Error('INCOME requires a categoryId');
        }
        const cat = requireOwnedCategory(userId, categoryId, scope);
        if (cat.kind !== 'INCOME') {
          throw new Error(`INCOME must use an INCOME category (got ${cat.kind})`);
        }
      }

      db.prepare(`
        INSERT INTO transactions (
          id, user_id, household_id, type, amount_minor, account_id, transfer_destination_account_id,
          category_id, occurred_on, note, recurring_rule_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        userId,
        resolved.householdId,
        type,
        amountMinor,
        accountId,
        type === 'TRANSFER' ? transferDestinationAccountId : null,
        type === 'TRANSFER' || type === 'ADJUSTMENT' ? null : categoryId,
        occurredOn,
        note ?? '',
        recurringRuleId ?? null,
        now,
        now
      );

      // Write double-entry signed postings into ledger_entries
      if (type === 'EXPENSE') {
        db.prepare(`
          INSERT INTO ledger_entries (id, user_id, household_id, transaction_id, account_id, signed_amount_minor, occurred_on, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(crypto.randomUUID(), userId, resolved.householdId, id, accountId, -amountMinor, occurredOn, now);
        recalculateAccountBalance(userId, accountId);
      } else if (type === 'REFUND' || type === 'INCOME') {
        db.prepare(`
          INSERT INTO ledger_entries (id, user_id, household_id, transaction_id, account_id, signed_amount_minor, occurred_on, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(crypto.randomUUID(), userId, resolved.householdId, id, accountId, amountMinor, occurredOn, now);
        recalculateAccountBalance(userId, accountId);
      } else if (type === 'ADJUSTMENT') {
        db.prepare(`
          INSERT INTO ledger_entries (id, user_id, household_id, transaction_id, account_id, signed_amount_minor, occurred_on, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(crypto.randomUUID(), userId, resolved.householdId, id, accountId, amountMinor, occurredOn, now);
        recalculateAccountBalance(userId, accountId);
      } else if (type === 'TRANSFER') {
        // Outflow from source account
        db.prepare(`
          INSERT INTO ledger_entries (id, user_id, household_id, transaction_id, account_id, signed_amount_minor, occurred_on, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(crypto.randomUUID(), userId, resolved.householdId, id, accountId, -amountMinor, occurredOn, now);
        // Inflow to destination account
        db.prepare(`
          INSERT INTO ledger_entries (id, user_id, household_id, transaction_id, account_id, signed_amount_minor, occurred_on, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(crypto.randomUUID(), userId, resolved.householdId, id, transferDestinationAccountId, amountMinor, occurredOn, now);

        recalculateAccountBalance(userId, accountId);
        recalculateAccountBalance(userId, transferDestinationAccountId);
      }

      // Smart defaults: update user's last_used_account_id (personal) & category usage_count
      if (!resolved.householdId) {
        db.prepare(`UPDATE users SET last_used_account_id = ? WHERE id = ?`).run(accountId, userId);
      }
      if (categoryId) {
        const sf = scopeFilter(resolved);
        db.prepare(`
          UPDATE categories SET usage_count = usage_count + 1 WHERE id = ? AND ${sf.sql}
        `).run(categoryId, ...sf.params);
      }

      const created = getTransaction(userId, id, scope);
      emitTransactionNotifications(userId, created, scope, { skipPartner: skipPartnerNotification });
      return created;
    });
  }

  function getTransaction(userId, transactionId, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved, 't');
    const row = db.prepare(`
      SELECT t.*,
             a.name AS account_name,
             da.name AS transfer_destination_account_name,
             c.name AS category_name,
             c.icon AS category_icon,
             c.color AS category_color,
             u.display_name AS author_display_name,
             u.email AS author_email,
             u.avatar_color AS author_avatar_color
      FROM transactions t
      JOIN accounts a ON a.id = t.account_id
      LEFT JOIN accounts da ON da.id = t.transfer_destination_account_id
      LEFT JOIN categories c ON c.id = t.category_id
      LEFT JOIN users u ON u.id = t.user_id
      WHERE t.id = ? AND ${sf.sql}
    `).get(transactionId, ...sf.params);

    if (!row) {
      throw new Error(`Transaction not found or access denied for tenant ${userId}`);
    }
    return {
      id: row.id,
      userId: row.user_id,
      householdId: row.household_id ?? null,
      authorDisplayName: row.author_display_name || null,
      authorEmail: row.author_email || null,
      authorAvatarColor: row.author_avatar_color || '#6366f1',
      type: row.type,
      amountMinor: Number(row.amount_minor),
      accountId: row.account_id,
      accountName: row.account_name,
      transferDestinationAccountId: row.transfer_destination_account_id,
      transferDestinationAccountName: row.transfer_destination_account_name,
      categoryId: row.category_id,
      categoryName: row.category_name,
      categoryIcon: row.category_icon,
      categoryColor: row.category_color,
      occurredOn: row.occurred_on,
      note: row.note,
      recurringRuleId: row.recurring_rule_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      voidedAt: row.voided_at,
      linkedTransactionId: row.linked_transaction_id ?? null,
    };
  }

  function voidTransaction(userId, transactionId, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    return runInTransaction(() => {
      const tx = getTransaction(userId, transactionId, scope);
      if (tx.voidedAt) {
        return tx;
      }
      const now = new Date().toISOString();
      db.prepare(`
        UPDATE transactions SET voided_at = ?, updated_at = ? WHERE id = ? AND ${sf.sql}
      `).run(now, now, transactionId, ...sf.params);

      db.prepare(`
        UPDATE ledger_entries SET voided_at = ? WHERE transaction_id = ? AND ${sf.sql}
      `).run(now, transactionId, ...sf.params);

      recalculateAccountBalance(userId, tx.accountId);
      if (tx.transferDestinationAccountId) {
        recalculateAccountBalance(userId, tx.transferDestinationAccountId);
      }

      if (tx.linkedTransactionId) {
        const linked = db.prepare(`SELECT id, account_id, transfer_destination_account_id, voided_at FROM transactions WHERE id = ?`).get(tx.linkedTransactionId);
        if (linked && !linked.voided_at) {
          db.prepare(`UPDATE transactions SET voided_at = ?, updated_at = ? WHERE id = ?`).run(now, now, linked.id);
          db.prepare(`UPDATE ledger_entries SET voided_at = ? WHERE transaction_id = ?`).run(now, linked.id);
          recalculateAccountBalance(userId, linked.account_id);
          if (linked.transfer_destination_account_id) {
            recalculateAccountBalance(userId, linked.transfer_destination_account_id);
          }
        }
      }

      return getTransaction(userId, transactionId, scope);
    });
  }

  function updateTransaction(userId, transactionId, { amountMinor, categoryId, occurredOn, note } = {}, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    return runInTransaction(() => {
      const tx = getTransaction(userId, transactionId, scope);
      if (tx.voidedAt) {
        throw new Error('Cannot edit a voided transaction');
      }
      if (tx.type === 'ADJUSTMENT') {
        throw new Error('Cannot edit a balance adjustment transaction');
      }

      const nextAmount = amountMinor !== undefined ? amountMinor : tx.amountMinor;
      assertPositiveIntegerMinor(nextAmount, 'amountMinor');

      let nextCategoryId = tx.categoryId;
      if (categoryId !== undefined) {
        if (tx.type === 'TRANSFER') {
          if (categoryId !== null) {
            throw new Error('TRANSFER must not carry a categoryId');
          }
          nextCategoryId = null;
        } else {
          if (!categoryId) {
            throw new Error(`${tx.type} requires a categoryId`);
          }
          const cat = requireOwnedCategory(userId, categoryId, scope);
          const expectedKind = tx.type === 'INCOME' ? 'INCOME' : 'EXPENSE';
          if (cat.kind !== expectedKind) {
            throw new Error(`${tx.type} must use a ${expectedKind} category (got ${cat.kind})`);
          }
          nextCategoryId = categoryId;
        }
      }

      const nextOccurredOn = occurredOn !== undefined ? String(occurredOn) : tx.occurredOn;
      const nextNote = note !== undefined ? String(note) : tx.note;
      const now = new Date().toISOString();

      db.prepare(`
        UPDATE transactions
        SET amount_minor = ?, category_id = ?, occurred_on = ?, note = ?, updated_at = ?
        WHERE id = ? AND ${sf.sql}
      `).run(nextAmount, nextCategoryId, nextOccurredOn, nextNote, now, transactionId, ...sf.params);

      if (tx.type === 'EXPENSE') {
        db.prepare(`
          UPDATE ledger_entries SET signed_amount_minor = ?, occurred_on = ?
          WHERE transaction_id = ? AND ${sf.sql} AND account_id = ? AND voided_at IS NULL
        `).run(-nextAmount, nextOccurredOn, transactionId, ...sf.params, tx.accountId);
        recalculateAccountBalance(userId, tx.accountId);
      } else if (tx.type === 'REFUND' || tx.type === 'INCOME') {
        db.prepare(`
          UPDATE ledger_entries SET signed_amount_minor = ?, occurred_on = ?
          WHERE transaction_id = ? AND ${sf.sql} AND account_id = ? AND voided_at IS NULL
        `).run(nextAmount, nextOccurredOn, transactionId, ...sf.params, tx.accountId);
        recalculateAccountBalance(userId, tx.accountId);
      } else if (tx.type === 'TRANSFER') {
        db.prepare(`
          UPDATE ledger_entries SET signed_amount_minor = ?, occurred_on = ?
          WHERE transaction_id = ? AND ${sf.sql} AND account_id = ? AND voided_at IS NULL
        `).run(-nextAmount, nextOccurredOn, transactionId, ...sf.params, tx.accountId);
        db.prepare(`
          UPDATE ledger_entries SET signed_amount_minor = ?, occurred_on = ?
          WHERE transaction_id = ? AND ${sf.sql} AND account_id = ? AND voided_at IS NULL
        `).run(nextAmount, nextOccurredOn, transactionId, ...sf.params, tx.transferDestinationAccountId);
        recalculateAccountBalance(userId, tx.accountId);
        recalculateAccountBalance(userId, tx.transferDestinationAccountId);
      }

      return getTransaction(userId, transactionId, scope);
    });
  }

  function reconcileAccountBalance(userId, accountId, actualBalanceMinor, occurredOn = new Date().toISOString().slice(0, 10), note = 'Balance Reconciliation', scope = 'personal') {
    assertSignedIntegerMinor(actualBalanceMinor, 'actualBalanceMinor');
    return runInTransaction(() => {
      const acc = getAccount(userId, accountId, scope);
      const deltaMinor = actualBalanceMinor - acc.cachedBalanceMinor;
      if (deltaMinor === 0) {
        return { adjusted: false, deltaMinor: 0, account: acc, transaction: null };
      }
      const tx = recordTransaction(userId, {
        type: 'ADJUSTMENT',
        amountMinor: deltaMinor,
        accountId,
        occurredOn,
        note,
      }, scope);
      return {
        adjusted: true,
        deltaMinor,
        account: getAccount(userId, accountId, scope),
        transaction: tx,
      };
    });
  }

  function verifyAccountIntegrity(userId, accountId, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    const acc = getAccount(userId, accountId, scope);
    const row = db.prepare(`
      SELECT COALESCE(SUM(signed_amount_minor), 0) AS ledger_sum
      FROM ledger_entries
      WHERE ${sf.sql} AND account_id = ? AND voided_at IS NULL
    `).get(...sf.params, accountId);

    const ledgerSumMinor = Number(row?.ledger_sum ?? 0);
    return {
      accountId: acc.id,
      cachedBalanceMinor: acc.cachedBalanceMinor,
      ledgerSumMinor,
      driftMinor: acc.cachedBalanceMinor - ledgerSumMinor,
      isValid: acc.cachedBalanceMinor === ledgerSumMinor,
    };
  }

  function formatYmd(year, monthIndex0, day) {
    const d = new Date(Date.UTC(year, monthIndex0, day));
    return d.toISOString().slice(0, 10);
  }

  function getBudgetCycleWindow(referenceDateStr, budgetCycleStartDay = 1, budgetCycleFrequency = 'MONTHLY') {
    const [y, m, d] = referenceDateStr.split('-').map(Number);
    const monthIdx = m - 1;
    if (budgetCycleFrequency === 'SEMI_MONTHLY') {
      if (d <= 15) {
        return {
          cycleStart: formatYmd(y, monthIdx, 1),
          cycleEnd: formatYmd(y, monthIdx, 15),
        };
      }
      const lastDay = new Date(Date.UTC(y, monthIdx + 1, 0)).getUTCDate();
      return {
        cycleStart: formatYmd(y, monthIdx, 16),
        cycleEnd: formatYmd(y, monthIdx, lastDay),
      };
    }

    let startYear = y;
    let startMonthIdx = monthIdx;

    if (d < budgetCycleStartDay) {
      startMonthIdx -= 1;
      if (startMonthIdx < 0) {
        startMonthIdx = 11;
        startYear -= 1;
      }
    }

    const cycleStart = formatYmd(startYear, startMonthIdx, budgetCycleStartDay);
    // Next cycle starts 1 month later on budgetCycleStartDay; cycleEnd is 1 day before next cycle start
    const nextCycleStartDate = new Date(Date.UTC(startYear, startMonthIdx + 1, budgetCycleStartDay));
    nextCycleStartDate.setUTCDate(nextCycleStartDate.getUTCDate() - 1);
    const cycleEnd = nextCycleStartDate.toISOString().slice(0, 10);

    return { cycleStart, cycleEnd };
  }

  function advanceDueDate(dateStr, frequency) {
    const [y, m, d] = dateStr.split('-').map(Number);
    if (frequency === 'SEMI_MONTHLY') {
      if (d <= 15) {
        const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
        return formatYmd(y, m - 1, lastDay);
      }
      return formatYmd(y, m, 15);
    }
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (frequency === 'WEEKLY') {
      dt.setUTCDate(dt.getUTCDate() + 7);
    } else if (frequency === 'YEARLY') {
      dt.setUTCFullYear(dt.getUTCFullYear() + 1);
    } else {
      dt.setUTCMonth(dt.getUTCMonth() + 1);
    }
    return dt.toISOString().slice(0, 10);
  }

  function createRecurringRule(userId, {
    id = crypto.randomUUID(),
    title,
    type = 'EXPENSE',
    defaultAmountMinor,
    accountId,
    transferDestinationAccountId = null,
    categoryId = null,
    frequency = 'MONTHLY',
    nextDueDate,
  }, scope = 'personal') {
    if (!VALID_FREQUENCIES.has(frequency)) {
      throw new TypeError(`Invalid frequency: ${frequency}`);
    }
    assertPositiveIntegerMinor(defaultAmountMinor, 'defaultAmountMinor');
    const resolved = resolveScope(userId, scope);
    requireOwnedAccount(userId, accountId, 'Account', scope);
    if (type === 'TRANSFER') {
      requireOwnedAccount(userId, transferDestinationAccountId, 'Destination account', scope);
    } else if (categoryId) {
      requireOwnedCategory(userId, categoryId, scope);
    }
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO recurring_rules (
        id, user_id, household_id, title, type, default_amount_minor, account_id,
        transfer_destination_account_id, category_id, frequency, next_due_date, is_active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `).run(
      id,
      userId,
      resolved.householdId,
      title.trim(),
      type,
      defaultAmountMinor,
      accountId,
      transferDestinationAccountId,
      categoryId,
      frequency,
      nextDueDate,
      now
    );

    return getRecurringRule(userId, id, scope);
  }

  function getRecurringRule(userId, ruleId, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved, 'r');
    const row = db.prepare(`
      SELECT r.*, a.name AS account_name, c.name AS category_name
      FROM recurring_rules r
      JOIN accounts a ON a.id = r.account_id
      LEFT JOIN categories c ON c.id = r.category_id
      WHERE r.id = ? AND ${sf.sql}
    `).get(ruleId, ...sf.params);

    if (!row) {
      throw new Error(`Recurring rule not found or access denied for tenant ${userId}`);
    }
    return {
      id: row.id,
      userId: row.user_id,
      householdId: row.household_id ?? null,
      title: row.title,
      type: row.type,
      defaultAmountMinor: Number(row.default_amount_minor),
      accountId: row.account_id,
      accountName: row.account_name,
      transferDestinationAccountId: row.transfer_destination_account_id,
      categoryId: row.category_id,
      categoryName: row.category_name,
      frequency: row.frequency,
      nextDueDate: row.next_due_date,
      isActive: Boolean(row.is_active),
    };
  }

  function postRecurringRule(userId, ruleId, overrides = {}, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    return runInTransaction(() => {
      const rule = getRecurringRule(userId, ruleId, scope);
      const amountMinor = overrides.amountMinor !== undefined ? overrides.amountMinor : rule.defaultAmountMinor;
      const accountId = overrides.accountId || rule.accountId;
      const occurredOn = overrides.occurredOn || rule.nextDueDate;
      const note = overrides.note !== undefined ? overrides.note : `${rule.title} (1-Tap Recurring)`;

      const tx = recordTransaction(userId, {
        type: rule.type,
        amountMinor,
        accountId,
        transferDestinationAccountId: rule.transferDestinationAccountId,
        categoryId: rule.categoryId,
        occurredOn,
        note,
        recurringRuleId: rule.id,
      }, scope);

      const updatedNextDue = advanceDueDate(rule.nextDueDate, rule.frequency);
      db.prepare(`
        UPDATE recurring_rules SET next_due_date = ? WHERE id = ? AND ${sf.sql}
      `).run(updatedNextDue, rule.id, ...sf.params);

      return {
        transaction: tx,
        rule: getRecurringRule(userId, rule.id, scope),
      };
    });
  }

  function skipRecurringRuleCycle(userId, ruleId, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    const rule = getRecurringRule(userId, ruleId, scope);
    const updatedNextDue = advanceDueDate(rule.nextDueDate, rule.frequency);
    db.prepare(`
      UPDATE recurring_rules SET next_due_date = ? WHERE id = ? AND ${sf.sql}
    `).run(updatedNextDue, rule.id, ...sf.params);
    return getRecurringRule(userId, rule.id, scope);
  }

  function updateRecurringRule(userId, ruleId, {
    title,
    defaultAmountMinor,
    accountId,
    categoryId,
    nextDueDate,
    isActive,
  } = {}, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    const rule = getRecurringRule(userId, ruleId, scope);
    const nextTitle = title !== undefined ? String(title).trim() : rule.title;
    if (!nextTitle) {
      throw new TypeError('Recurring rule title cannot be empty');
    }
    const nextAmount = defaultAmountMinor !== undefined ? defaultAmountMinor : rule.defaultAmountMinor;
    assertPositiveIntegerMinor(nextAmount, 'defaultAmountMinor');

    const nextAccountId = accountId !== undefined ? accountId : rule.accountId;
    requireOwnedAccount(userId, nextAccountId, 'Account', scope);

    const nextCategoryId = categoryId !== undefined ? categoryId : rule.categoryId;
    if (nextCategoryId) {
      requireOwnedCategory(userId, nextCategoryId, scope);
    }

    const nextDue = nextDueDate !== undefined ? String(nextDueDate) : rule.nextDueDate;
    const nextActive = isActive !== undefined ? Boolean(isActive) : rule.isActive;

    db.prepare(`
      UPDATE recurring_rules
      SET title = ?, default_amount_minor = ?, account_id = ?, category_id = ?, next_due_date = ?, is_active = ?
      WHERE id = ? AND ${sf.sql}
    `).run(nextTitle, nextAmount, nextAccountId, nextCategoryId, nextDue, nextActive ? 1 : 0, ruleId, ...sf.params);

    return getRecurringRule(userId, ruleId, scope);
  }

  function getCycleDashboard(userId, referenceDateStr = new Date().toISOString().slice(0, 10), scope = 'personal') {
    const user = getUser(userId);
    if (!user) throw new Error('User not found');
    const resolved = resolveScope(userId, scope);
    const household = resolved.household || getUserHousehold(userId);
    const sf = scopeFilter(resolved);
    const sfTx = scopeFilter(resolved, 't');
    const sfRule = scopeFilter(resolved, 'r');

    const cycleStartDay = resolved.household ? resolved.household.budgetCycleStartDay : user.budgetCycleStartDay;
    const cycleFrequency = resolved.household ? resolved.household.budgetCycleFrequency : user.budgetCycleFrequency;

    const { cycleStart, cycleEnd } = getBudgetCycleWindow(
      referenceDateStr,
      cycleStartDay,
      cycleFrequency
    );
    const accounts = listAccounts(userId, scope);

    let safeLiquidAssetsMinor = 0;
    let netLiquidityMinor = 0;
    let creditCardDebtMinor = 0;

    for (const acc of accounts) {
      netLiquidityMinor += acc.cachedBalanceMinor;
      if (acc.type === 'CREDIT_CARD') {
        if (acc.cachedBalanceMinor < 0) {
          creditCardDebtMinor += Math.abs(acc.cachedBalanceMinor);
        }
      } else if (acc.includeInSafeToSpend) {
        safeLiquidAssetsMinor += acc.cachedBalanceMinor;
      }
    }

    // Period income & net spending (strictly filtering type IN ('INCOME', 'EXPENSE', 'REFUND') and voided_at IS NULL)
    const periodRows = db.prepare(`
      SELECT type, category_id, COALESCE(SUM(amount_minor), 0) AS sum_minor
      FROM transactions
      WHERE ${sf.sql}
        AND voided_at IS NULL
        AND occurred_on >= ?
        AND occurred_on <= ?
        AND type IN ('INCOME', 'EXPENSE', 'REFUND')
      GROUP BY type, category_id
    `).all(...sf.params, cycleStart, cycleEnd);

    let totalIncomeMinor = 0;
    let totalSpentMinor = 0;
    const categorySpendMap = new Map();

    for (const r of periodRows) {
      const amt = Number(r.sum_minor);
      if (r.type === 'INCOME') {
        totalIncomeMinor += amt;
      } else if (r.type === 'EXPENSE') {
        totalSpentMinor += amt;
        categorySpendMap.set(r.category_id, (categorySpendMap.get(r.category_id) || 0) + amt);
      } else if (r.type === 'REFUND') {
        totalSpentMinor -= amt;
        categorySpendMap.set(r.category_id, (categorySpendMap.get(r.category_id) || 0) - amt);
      }
    }

    // Previous cycle window & aggregates for cycle-over-cycle spending insights
    const [csY, csM, csD] = cycleStart.split('-').map(Number);
    const prevRefDt = new Date(Date.UTC(csY, csM - 1, csD - 1));
    const { cycleStart: prevCycleStart, cycleEnd: prevCycleEnd } = getBudgetCycleWindow(
      prevRefDt.toISOString().slice(0, 10),
      cycleStartDay,
      cycleFrequency
    );

    const prevPeriodRows = db.prepare(`
      SELECT type, category_id, COALESCE(SUM(amount_minor), 0) AS sum_minor
      FROM transactions
      WHERE ${sf.sql}
        AND voided_at IS NULL
        AND occurred_on >= ?
        AND occurred_on <= ?
        AND type IN ('INCOME', 'EXPENSE', 'REFUND')
      GROUP BY type, category_id
    `).all(...sf.params, prevCycleStart, prevCycleEnd);

    let previousTotalIncomeMinor = 0;
    let previousTotalSpentMinor = 0;
    const prevCategorySpendMap = new Map();

    for (const r of prevPeriodRows) {
      const amt = Number(r.sum_minor);
      if (r.type === 'INCOME') {
        previousTotalIncomeMinor += amt;
      } else if (r.type === 'EXPENSE') {
        previousTotalSpentMinor += amt;
        prevCategorySpendMap.set(r.category_id, (prevCategorySpendMap.get(r.category_id) || 0) + amt);
      } else if (r.type === 'REFUND') {
        previousTotalSpentMinor -= amt;
        prevCategorySpendMap.set(r.category_id, (prevCategorySpendMap.get(r.category_id) || 0) - amt);
      }
    }

    const rawCategories = db.prepare(`
      SELECT * FROM categories
      WHERE ${sf.sql} AND is_archived = 0
      ORDER BY sort_order ASC, usage_count DESC, name ASC
    `).all(...sf.params);

    const archivedCategories = db.prepare(`
      SELECT * FROM categories
      WHERE ${sf.sql} AND is_archived = 1
      ORDER BY name ASC
    `).all(...sf.params).map((c) => ({
      id: c.id,
      name: c.name,
      kind: c.kind,
      icon: c.icon,
      color: c.color,
      monthlyCapMinor: c.monthly_cap_minor !== null ? Number(c.monthly_cap_minor) : null,
      isArchived: true,
    }));

    let totalMonthlyCapMinor = 0;
    const categories = rawCategories.map((c) => {
      const monthlyCapMinor = c.monthly_cap_minor !== null ? Number(c.monthly_cap_minor) : null;
      const netSpentMinor = c.kind === 'EXPENSE' ? (categorySpendMap.get(c.id) || 0) : 0;
      const previousNetSpentMinor = c.kind === 'EXPENSE' ? (prevCategorySpendMap.get(c.id) || 0) : 0;
      if (c.kind === 'EXPENSE' && monthlyCapMinor !== null) {
        totalMonthlyCapMinor += monthlyCapMinor;
      }
      return {
        id: c.id,
        name: c.name,
        kind: c.kind,
        icon: c.icon,
        color: c.color,
        usageCount: Number(c.usage_count),
        monthlyCapMinor,
        netSpentMinor,
        previousNetSpentMinor,
        deltaMinor: netSpentMinor - previousNetSpentMinor,
        remainingCapMinor: monthlyCapMinor !== null ? monthlyCapMinor - netSpentMinor : null,
        percentUsed: monthlyCapMinor && monthlyCapMinor > 0
          ? Math.round((netSpentMinor / monthlyCapMinor) * 100)
          : 0,
      };
    });

    // Upcoming recurring rules due on or before cycleEnd
    const recurringRows = db.prepare(`
      SELECT r.*, a.name AS account_name, c.name AS category_name
      FROM recurring_rules r
      JOIN accounts a ON a.id = r.account_id
      LEFT JOIN categories c ON c.id = r.category_id
      WHERE ${sfRule.sql} AND r.is_active = 1
      ORDER BY r.next_due_date ASC
    `).all(...sfRule.params);

    let unpaidRecurringMinor = 0;
    const dueRecurringRules = recurringRows.map((r) => {
      const amt = Number(r.default_amount_minor);
      const isDueInCycle = r.next_due_date <= cycleEnd;
      if (isDueInCycle && r.type === 'EXPENSE') {
        unpaidRecurringMinor += amt;
      }
      return {
        id: r.id,
        title: r.title,
        type: r.type,
        defaultAmountMinor: amt,
        accountId: r.account_id,
        accountName: r.account_name,
        categoryId: r.category_id,
        categoryName: r.category_name,
        frequency: r.frequency,
        nextDueDate: r.next_due_date,
        isDueInCycle,
      };
    });

    const safeToSpendMinor = safeLiquidAssetsMinor - unpaidRecurringMinor;

    // Recent transactions list
    const txRows = db.prepare(`
      SELECT t.*,
             a.name AS account_name,
             da.name AS transfer_destination_account_name,
             c.name AS category_name,
             c.icon AS category_icon,
             c.color AS category_color,
             u.display_name AS author_display_name,
             u.email AS author_email,
             u.avatar_color AS author_avatar_color
      FROM transactions t
      JOIN accounts a ON a.id = t.account_id
      LEFT JOIN accounts da ON da.id = t.transfer_destination_account_id
      LEFT JOIN categories c ON c.id = t.category_id
      LEFT JOIN users u ON u.id = t.user_id
      WHERE ${sfTx.sql}
      ORDER BY t.occurred_on DESC, t.created_at DESC
      LIMIT 100
    `).all(...sfTx.params);

    const recentTransactions = txRows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      householdId: row.household_id ?? null,
      authorDisplayName: row.author_display_name || null,
      authorEmail: row.author_email || null,
      authorAvatarColor: row.author_avatar_color || '#6366f1',
      type: row.type,
      amountMinor: Number(row.amount_minor),
      accountId: row.account_id,
      accountName: row.account_name,
      transferDestinationAccountId: row.transfer_destination_account_id,
      transferDestinationAccountName: row.transfer_destination_account_name,
      categoryId: row.category_id,
      categoryName: row.category_name,
      categoryIcon: row.category_icon,
      categoryColor: row.category_color,
      occurredOn: row.occurred_on,
      note: row.note,
      voidedAt: row.voided_at,
    }));

    // Smart defaults for the <5s mobile quick entry keypad
    const expenseCategories = categories.filter((c) => c.kind === 'EXPENSE');
    const smartDefaultAccountId = (!resolved.householdId && user.lastUsedAccountId) || (accounts[0]?.id ?? null);
    const smartDefaultCategoryId = expenseCategories[0]?.id ?? null;

    let householdSummary = null;
    if (resolved.householdId) {
      const memberRows = db.prepare(`
        SELECT hm.user_id, hm.role, u.display_name, u.email, u.avatar_color
        FROM household_members hm
        JOIN users u ON u.id = hm.user_id
        WHERE hm.household_id = ?
        ORDER BY hm.role DESC, hm.joined_at ASC
      `).all(resolved.householdId);
      const memberTxRows = db.prepare(`
        SELECT user_id, type, COALESCE(SUM(amount_minor), 0) AS sum_minor
        FROM transactions
        WHERE household_id = ?
          AND voided_at IS NULL
          AND occurred_on >= ?
          AND occurred_on <= ?
          AND type IN ('INCOME', 'EXPENSE', 'REFUND')
        GROUP BY user_id, type
      `).all(resolved.householdId, cycleStart, cycleEnd);
      householdSummary = buildHouseholdSummary(memberRows, memberTxRows);
    }

    return {
      scope: resolved.scope,
      household,
      householdSummary,
      user: { ...user, household },
      cycleStart,
      cycleEnd,
      prevCycleStart,
      prevCycleEnd,
      totalIncomeMinor,
      totalSpentMinor,
      previousTotalIncomeMinor,
      previousTotalSpentMinor,
      spentDeltaMinor: totalSpentMinor - previousTotalSpentMinor,
      totalMonthlyCapMinor,
      safeLiquidAssetsMinor,
      unpaidRecurringMinor,
      safeToSpendMinor,
      netLiquidityMinor,
      creditCardDebtMinor,
      smartDefaults: {
        accountId: smartDefaultAccountId,
        categoryId: smartDefaultCategoryId,
      },
      accounts,
      categories,
      archivedCategories,
      dueRecurringRules,
      savingsGoals: listSavingsGoals(userId, scope),
      recentTransactions,
    };
  }

  function listSavingsGoals(userId, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved, 'g');
    const rows = db.prepare(`
      SELECT g.*, a.name AS linked_account_name
      FROM savings_goals g
      LEFT JOIN accounts a ON a.id = g.linked_account_id
      WHERE ${sf.sql} AND g.is_archived = 0
      ORDER BY g.created_at ASC
    `).all(...sf.params);
    return rows.map(formatGoalRow);
  }

  function getSavingsGoal(userId, goalId, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved, 'g');
    const row = db.prepare(`
      SELECT g.*, a.name AS linked_account_name
      FROM savings_goals g
      LEFT JOIN accounts a ON a.id = g.linked_account_id
      WHERE g.id = ? AND ${sf.sql}
    `).get(goalId, ...sf.params);
    if (!row) throw new Error(`Savings goal not found or access denied for tenant ${userId}`);
    return formatGoalRow(row);
  }

  function createSavingsGoal(userId, {
    id = crypto.randomUUID(),
    name,
    targetAmountMinor,
    savedAmountMinor = 0,
    linkedAccountId = null,
    targetDate = null,
    color = '#10b981',
  }, scope = 'personal') {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName) throw new TypeError('Savings goal name is required');
    assertPositiveIntegerMinor(targetAmountMinor, 'targetAmountMinor');
    assertNonNegativeIntegerMinor(savedAmountMinor, 'savedAmountMinor');
    const resolved = resolveScope(userId, scope);
    const cleanLinkedId = linkedAccountId ? String(linkedAccountId).trim() : null;
    if (cleanLinkedId) {
      requireOwnedAccount(userId, cleanLinkedId, 'Linked account', scope);
    }
    const cleanDate = targetDate ? String(targetDate).trim() : null;
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO savings_goals (
        id, user_id, household_id, name, target_amount_minor, saved_amount_minor,
        linked_account_id, target_date, color, is_archived, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(
      id,
      userId,
      resolved.householdId,
      cleanName,
      targetAmountMinor,
      savedAmountMinor,
      cleanLinkedId,
      cleanDate || null,
      color || '#10b981',
      now,
      now
    );
    return getSavingsGoal(userId, id, scope);
  }

  function updateSavingsGoal(userId, goalId, {
    name,
    targetAmountMinor,
    savedAmountMinor,
    linkedAccountId,
    targetDate,
    color,
    isArchived,
  } = {}, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    const goal = getSavingsGoal(userId, goalId, scope);
    const nextName = name !== undefined ? String(name).trim() : goal.name;
    if (!nextName) throw new TypeError('Savings goal name cannot be empty');
    const nextTarget = targetAmountMinor !== undefined ? targetAmountMinor : goal.targetAmountMinor;
    assertPositiveIntegerMinor(nextTarget, 'targetAmountMinor');
    const nextSaved = savedAmountMinor !== undefined ? savedAmountMinor : goal.savedAmountMinor;
    assertNonNegativeIntegerMinor(nextSaved, 'savedAmountMinor');
    let nextLinkedId = goal.linkedAccountId;
    if (linkedAccountId !== undefined) {
      nextLinkedId = linkedAccountId ? String(linkedAccountId).trim() : null;
      if (nextLinkedId) {
        requireOwnedAccount(userId, nextLinkedId, 'Linked account', scope);
      }
    }
    const nextTargetDate = targetDate !== undefined ? (targetDate ? String(targetDate).trim() : null) : goal.targetDate;
    const nextColor = color !== undefined && color ? String(color).trim() : goal.color;
    const nextArchived = isArchived !== undefined ? (isArchived ? 1 : 0) : (goal.isArchived ? 1 : 0);
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE savings_goals
      SET name = ?, target_amount_minor = ?, saved_amount_minor = ?,
          linked_account_id = ?, target_date = ?, color = ?, is_archived = ?, updated_at = ?
      WHERE id = ? AND ${sf.sql}
    `).run(
      nextName,
      nextTarget,
      nextSaved,
      nextLinkedId,
      nextTargetDate,
      nextColor,
      nextArchived,
      now,
      goalId,
      ...sf.params
    );
    return getSavingsGoal(userId, goalId, scope);
  }

  function contributeToSavingsGoal(userId, goalId, {
    amountMinor,
    sourceAccountId = null,
    occurredOn = new Date().toISOString().slice(0, 10),
    note = '',
  }, scope = 'personal') {
    assertPositiveIntegerMinor(amountMinor, 'amountMinor');
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    return runInTransaction(() => {
      const goal = getSavingsGoal(userId, goalId, scope);
      let tx = null;
      if (sourceAccountId) {
        if (!goal.linkedAccountId) {
          throw new Error('Link a destination account to this goal before transferring funds');
        }
        if (sourceAccountId === goal.linkedAccountId) {
          throw new Error('Source and destination goal accounts must be different');
        }
        tx = recordTransaction(userId, {
          type: 'TRANSFER',
          amountMinor,
          accountId: sourceAccountId,
          transferDestinationAccountId: goal.linkedAccountId,
          occurredOn,
          note: String(note || '').trim() || `Goal: ${goal.name}`,
        }, scope);
      }
      const now = new Date().toISOString();
      db.prepare(`
        UPDATE savings_goals
        SET saved_amount_minor = saved_amount_minor + ?, updated_at = ?
        WHERE id = ? AND ${sf.sql}
      `).run(amountMinor, now, goalId, ...sf.params);
      return {
        goal: getSavingsGoal(userId, goalId, scope),
        transaction: tx,
      };
    });
  }

  function getSpendingInsights(
    userId,
    referenceDateStr = new Date().toISOString().slice(0, 10),
    scope = 'personal',
    { cycles = 6, user: preUser = null } = {}
  ) {
    const user = preUser || getUser(userId);
    if (!user) throw new Error('User not found');
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    const cycleStartDay = resolved.household ? resolved.household.budgetCycleStartDay : user.budgetCycleStartDay;
    const cycleFrequency = resolved.household ? resolved.household.budgetCycleFrequency : user.budgetCycleFrequency;

    const windows = buildCycleWindows(
      referenceDateStr,
      cycleStartDay,
      cycleFrequency,
      cycles,
      getBudgetCycleWindow
    );
    const earliestStart = windows[0].cycleStart;
    const latestEnd = windows[windows.length - 1].cycleEnd;

    const txRows = db.prepare(`
      SELECT id, occurred_on, type, category_id, account_id, amount_minor, note
      FROM transactions
      WHERE ${sf.sql}
        AND voided_at IS NULL
        AND occurred_on >= ?
        AND occurred_on <= ?
        AND type IN ('INCOME', 'EXPENSE', 'REFUND')
    `).all(...sf.params, earliestStart, latestEnd);

    const categories = db.prepare(`
      SELECT id, name, color
      FROM categories
      WHERE ${sf.sql} AND kind = 'EXPENSE'
    `).all(...sf.params);

    const accounts = db.prepare(`
      SELECT id, name, type
      FROM accounts
      WHERE ${sf.sql}
    `).all(...sf.params);

    return {
      scope: resolved.scope,
      cycleFrequency,
      ...buildSpendingInsights({ windows, txRows, categories, accounts, referenceDateStr }),
    };
  }

  function listTransactions(userId, { limit = 30, offset = 0, type = 'ALL', search = '', scope = 'personal' } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved, 't');
    const whereClauses = [sf.sql];
    const params = [...sf.params];

    if (type === 'EXPENSE') {
      whereClauses.push(`t.type IN ('EXPENSE', 'REFUND')`);
    } else if (type === 'INCOME' || type === 'TRANSFER') {
      whereClauses.push(`t.type = ?`);
      params.push(type);
    }

    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      const pattern = `%${trimmedSearch.toLowerCase()}%`;
      whereClauses.push(`(
        LOWER(COALESCE(t.note, '')) LIKE ?
        OR LOWER(COALESCE(c.name, '')) LIKE ?
        OR LOWER(COALESCE(a.name, '')) LIKE ?
        OR LOWER(COALESCE(da.name, '')) LIKE ?
      )`);
      params.push(pattern, pattern, pattern, pattern);
    }

    const whereSql = whereClauses.join(' AND ');

    const countRow = db.prepare(`
      SELECT COUNT(*) AS total
      FROM transactions t
      JOIN accounts a ON a.id = t.account_id
      LEFT JOIN accounts da ON da.id = t.transfer_destination_account_id
      LEFT JOIN categories c ON c.id = t.category_id
      WHERE ${whereSql}
    `).get(...params);

    const totalCount = Number(countRow?.total ?? 0);

    const rows = db.prepare(`
      SELECT t.*,
             a.name AS account_name,
             da.name AS transfer_destination_account_name,
             c.name AS category_name,
             c.icon AS category_icon,
             c.color AS category_color,
             u.display_name AS author_display_name,
             u.email AS author_email,
             u.avatar_color AS author_avatar_color
      FROM transactions t
      JOIN accounts a ON a.id = t.account_id
      LEFT JOIN accounts da ON da.id = t.transfer_destination_account_id
      LEFT JOIN categories c ON c.id = t.category_id
      LEFT JOIN users u ON u.id = t.user_id
      WHERE ${whereSql}
      ORDER BY t.occurred_on DESC, t.created_at DESC
      LIMIT ? OFFSET ?
    `).all(...params, safeLimit, safeOffset);

    const items = rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      householdId: row.household_id ?? null,
      authorDisplayName: row.author_display_name || null,
      authorEmail: row.author_email || null,
      authorAvatarColor: row.author_avatar_color || '#6366f1',
      type: row.type,
      amountMinor: Number(row.amount_minor),
      accountId: row.account_id,
      accountName: row.account_name,
      transferDestinationAccountId: row.transfer_destination_account_id,
      transferDestinationAccountName: row.transfer_destination_account_name,
      categoryId: row.category_id,
      categoryName: row.category_name,
      categoryIcon: row.category_icon,
      categoryColor: row.category_color,
      occurredOn: row.occurred_on,
      note: row.note,
      voidedAt: row.voided_at,
    }));

    const nextOffset = safeOffset + items.length;
    return {
      items,
      totalCount,
      hasMore: nextOffset < totalCount,
      nextOffset,
    };
  }

  function escapeCsvField(val) {
    if (val === null || val === undefined) return '';
    const str = String(val);
    if (str.includes(',') || str.includes('"') || str.includes('\n')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  function exportLedgerCsv(userId, scope = 'personal') {
    const resolved = resolveScope(userId, scope);
    const sf = scopeFilter(resolved, 'le');
    const rows = db.prepare(`
      SELECT le.id AS entry_id,
             le.transaction_id,
             le.occurred_on,
             t.type,
             a.name AS account_name,
             COALESCE(c.name, '') AS category_name,
             le.signed_amount_minor,
             t.note
      FROM ledger_entries le
      JOIN transactions t ON t.id = le.transaction_id
      JOIN accounts a ON a.id = le.account_id
      LEFT JOIN categories c ON c.id = t.category_id
      WHERE ${sf.sql} AND le.voided_at IS NULL
      ORDER BY le.occurred_on ASC, le.created_at ASC
    `).all(...sf.params);

    const header = 'entry_id,transaction_id,occurred_on,type,account_name,category_name,signed_amount_minor,formatted_amount,note';
    const lines = [header];

    for (const r of rows) {
      const signedMinor = Number(r.signed_amount_minor);
      const formatted = (signedMinor / 100).toFixed(2);
      lines.push([
        escapeCsvField(r.entry_id),
        escapeCsvField(r.transaction_id),
        escapeCsvField(r.occurred_on),
        escapeCsvField(r.type),
        escapeCsvField(r.account_name),
        escapeCsvField(r.category_name),
        String(signedMinor),
        formatted,
        escapeCsvField(r.note),
      ].join(','));
    }

    return lines.join('\n') + '\n';
  }

  return {
    db,
    createUser,
    registerUser,
    authenticateUser,
    createSession,
    getSessionByToken,
    renewSessionIfNeeded,
    deleteSessionByToken,
    getUser,
    getUserHousehold,
    listHouseholdMemberIds,
    createHousehold,
    updateHouseholdSettings,
    createHouseholdInvite,
    joinHouseholdByCode,
    leaveHousehold,
    contributeToHousehold,
    createNotification,
    listNotifications,
    markNotificationRead,
    markAllNotificationsRead,
    checkDueBillNotifications,
    savePushSubscription,
    deletePushSubscription,
    deletePushSubscriptionByEndpoint,
    listPushSubscriptions,
    updateUserProfile,
    updateUserSettings,
    changePassword,
    createPasswordResetToken,
    consumePasswordResetToken,
    createEmailVerificationCode,
    verifyEmailCode,
    setPin,
    removePin,
    verifyPin,
    createAccount,
    getAccount,
    listAccounts,
    updateAccount,
    createCategory,
    getCategory,
    updateCategoryCap,
    updateCategory,
    reorderCategories,
    recordTransaction,
    getTransaction,
    updateTransaction,
    voidTransaction,
    reconcileAccountBalance,
    verifyAccountIntegrity,
    getBudgetCycleWindow,
    createRecurringRule,
    getRecurringRule,
    postRecurringRule,
    skipRecurringRuleCycle,
    updateRecurringRule,
    getCycleDashboard,
    getSpendingInsights,
    listSavingsGoals,
    getSavingsGoal,
    createSavingsGoal,
    updateSavingsGoal,
    contributeToSavingsGoal,
    listTransactions,
    exportLedgerCsv,
  };
}
