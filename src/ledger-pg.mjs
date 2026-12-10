import pg from 'pg';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DEMO_EMAILS, VALID_AVATAR_COLORS, VALID_THEMES, VALID_CYCLE_FREQUENCIES, hashPin } from './ledger.mjs';
import {
  buildHouseholdSummary,
  buildCycleWindows,
  buildSpendingInsights,
  formatGoalRow,
  assertNonNegativeIntegerMinor,
} from './ledger-shared.mjs';

const { Pool } = pg;

const VALID_ACCOUNT_TYPES = new Set(['CASH_CHECKING', 'SAVINGS', 'CREDIT_CARD']);
const VALID_CATEGORY_KINDS = new Set(['EXPENSE', 'INCOME']);
const VALID_TX_TYPES = new Set(['EXPENSE', 'REFUND', 'INCOME', 'TRANSFER', 'ADJUSTMENT']);
const VALID_FREQUENCIES = new Set(['MONTHLY', 'SEMI_MONTHLY', 'WEEKLY', 'YEARLY']);
const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const STARTER_CATEGORIES = [
  { name: 'Groceries', kind: 'EXPENSE', monthlyCapMinor: 50000, icon: 'shopping-bag', color: '#10b981' },
  { name: 'Dining & Coffee', kind: 'EXPENSE', monthlyCapMinor: 30000, icon: 'utensils', color: '#f59e0b' },
  { name: 'Transport', kind: 'EXPENSE', monthlyCapMinor: 20000, icon: 'car', color: '#3b82f6' },
  { name: 'Bills & Subs', kind: 'EXPENSE', monthlyCapMinor: 100000, icon: 'zap', color: '#8b5cf6' },
  { name: 'Income / Paycheck', kind: 'INCOME', monthlyCapMinor: null, icon: 'briefcase', color: '#14b8a6' },
];

function scryptAsync(password, salt, keylen) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)).toString('hex');
  return `${salt}:${derived}`;
}

async function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  const expected = Buffer.from(keyHex, 'hex');
  const actual = await scryptAsync(password, salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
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

function escapeCsvField(val) {
  if (val === null || val === undefined) return '';
  const str = String(val);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function createPostgresLedger(connectionString, { pool: injectedPool } = {}) {
  const isLocal = !connectionString || connectionString.includes('localhost') || connectionString.includes('127.0.0.1');
  const pool = injectedPool || new Pool({
    connectionString,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  const txStorage = new AsyncLocalStorage();

  async function query(sql, params = []) {
    const ctx = txStorage.getStore();
    if (ctx) {
      return ctx.client.query(sql, params);
    }
    return pool.query(sql, params);
  }

  async function queryOne(sql, params = []) {
    const res = await query(sql, params);
    return res.rows[0] || null;
  }

  async function queryAll(sql, params = []) {
    const res = await query(sql, params);
    return res.rows;
  }

  async function runInTransaction(fn) {
    const existing = txStorage.getStore();
    if (existing) {
      const spName = `sp_${existing.depth}`;
      existing.depth += 1;
      await existing.client.query(`SAVEPOINT ${spName}`);
      try {
        const result = await fn();
        existing.depth -= 1;
        await existing.client.query(`RELEASE SAVEPOINT ${spName}`);
        return result;
      } catch (err) {
        existing.depth -= 1;
        try {
          await existing.client.query(`ROLLBACK TO SAVEPOINT ${spName}`);
          await existing.client.query(`RELEASE SAVEPOINT ${spName}`);
        } catch {
          // ignore rollback errors
        }
        throw err;
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await txStorage.run({ client, depth: 1 }, fn);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback errors
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async function init() {
    const statements = [
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        display_name TEXT,
        avatar_color TEXT NOT NULL DEFAULT '#6366f1',
        theme TEXT NOT NULL DEFAULT 'system',
        default_account_id TEXT,
        home_currency_code TEXT NOT NULL DEFAULT 'USD',
        budget_cycle_start_day INTEGER NOT NULL DEFAULT 1 CHECK (budget_cycle_start_day BETWEEN 1 AND 28),
        last_used_account_id TEXT,
        password_hash TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('CASH_CHECKING', 'SAVINGS', 'CREDIT_CARD')),
        include_in_safe_to_spend BOOLEAN NOT NULL DEFAULT TRUE,
        cached_balance_minor BIGINT NOT NULL DEFAULT 0,
        is_archived BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS categories (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('EXPENSE', 'INCOME')),
        monthly_cap_minor BIGINT,
        icon TEXT NOT NULL DEFAULT 'tag',
        color TEXT NOT NULL DEFAULT '#6366f1',
        usage_count INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 999999,
        is_archived BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS recurring_rules (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        title TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('EXPENSE', 'INCOME', 'TRANSFER')),
        default_amount_minor BIGINT NOT NULL CHECK (default_amount_minor > 0),
        account_id TEXT NOT NULL REFERENCES accounts(id),
        transfer_destination_account_id TEXT REFERENCES accounts(id),
        category_id TEXT REFERENCES categories(id),
        frequency TEXT NOT NULL CHECK (frequency IN ('MONTHLY', 'SEMI_MONTHLY', 'WEEKLY', 'YEARLY')),
        next_due_date TEXT NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        type TEXT NOT NULL CHECK (type IN ('EXPENSE', 'REFUND', 'INCOME', 'TRANSFER', 'ADJUSTMENT')),
        amount_minor BIGINT NOT NULL,
        account_id TEXT NOT NULL REFERENCES accounts(id),
        transfer_destination_account_id TEXT REFERENCES accounts(id),
        category_id TEXT REFERENCES categories(id),
        occurred_on TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        recurring_rule_id TEXT REFERENCES recurring_rules(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        voided_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS ledger_entries (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        transaction_id TEXT NOT NULL REFERENCES transactions(id),
        account_id TEXT NOT NULL REFERENCES accounts(id),
        signed_amount_minor BIGINT NOT NULL,
        occurred_on TEXT NOT NULL,
        created_at TEXT NOT NULL,
        voided_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_categories_user ON categories(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_transactions_user_date ON transactions(user_id, occurred_on)`,
      `CREATE INDEX IF NOT EXISTS idx_ledger_entries_account ON ledger_entries(user_id, account_id, voided_at)`,
      `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
      `CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_hash ON password_reset_tokens(token_hash)`,
      `CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user ON password_reset_tokens(user_id)`,
      `CREATE TABLE IF NOT EXISTS email_verification_codes (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_email_verification_codes_user ON email_verification_codes(user_id)`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_color TEXT NOT NULL DEFAULT '#6366f1'`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS theme TEXT NOT NULL DEFAULT 'system'`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS default_account_id TEXT`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS pin_hash TEXT`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS budget_cycle_frequency TEXT NOT NULL DEFAULT 'MONTHLY'`,
      `ALTER TABLE categories ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE`,
      `ALTER TABLE categories ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 999999`,
      `CREATE TABLE IF NOT EXISTS households (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        currency_code TEXT NOT NULL DEFAULT 'USD',
        budget_cycle_frequency TEXT NOT NULL DEFAULT 'MONTHLY',
        budget_cycle_start_day INTEGER NOT NULL DEFAULT 1 CHECK (budget_cycle_start_day BETWEEN 1 AND 28),
        created_by TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS household_members (
        household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'MEMBER' CHECK (role IN ('OWNER', 'MEMBER')),
        joined_at TEXT NOT NULL,
        PRIMARY KEY (household_id, user_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_household_members_user ON household_members(user_id)`,
      `CREATE TABLE IF NOT EXISTS household_invites (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
        code TEXT NOT NULL UNIQUE,
        invited_email TEXT,
        created_by TEXT NOT NULL REFERENCES users(id),
        expires_at TEXT NOT NULL,
        used_at TEXT,
        used_by TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_household_invites_code ON household_invites(code)`,
      `ALTER TABLE accounts ADD COLUMN IF NOT EXISTS household_id TEXT`,
      `ALTER TABLE categories ADD COLUMN IF NOT EXISTS household_id TEXT`,
      `ALTER TABLE recurring_rules ADD COLUMN IF NOT EXISTS household_id TEXT`,
      `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS household_id TEXT`,
      `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS linked_transaction_id TEXT`,
      `ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS household_id TEXT`,
      `CREATE INDEX IF NOT EXISTS idx_accounts_household ON accounts(household_id)`,
      `CREATE INDEX IF NOT EXISTS idx_categories_household ON categories(household_id)`,
      `CREATE INDEX IF NOT EXISTS idx_transactions_household_date ON transactions(household_id, occurred_on)`,
      `CREATE INDEX IF NOT EXISTS idx_ledger_entries_household ON ledger_entries(household_id, account_id, voided_at)`,
      `CREATE INDEX IF NOT EXISTS idx_recurring_rules_user ON recurring_rules(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_recurring_rules_household ON recurring_rules(household_id)`,
      `CREATE INDEX IF NOT EXISTS idx_users_lower_email ON users (LOWER(email))`,
      `ALTER TABLE recurring_rules DROP CONSTRAINT IF EXISTS recurring_rules_frequency_check`,
      `ALTER TABLE recurring_rules ADD CONSTRAINT recurring_rules_frequency_check CHECK (frequency IN ('MONTHLY', 'SEMI_MONTHLY', 'WEEKLY', 'YEARLY'))`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_partner BOOLEAN NOT NULL DEFAULT TRUE`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_bills BOOLEAN NOT NULL DEFAULT TRUE`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_budgets BOOLEAN NOT NULL DEFAULT TRUE`,
      `CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        household_id TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('PARTNER_ACTIVITY', 'DUE_BILL', 'BUDGET_ALERT')),
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        link_view TEXT NOT NULL DEFAULT 'home',
        link_scope TEXT NOT NULL DEFAULT 'personal',
        dedup_key TEXT,
        is_read BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications(user_id, created_at DESC)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_dedup ON notifications(user_id, dedup_key) WHERE dedup_key IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS push_subscriptions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        user_agent TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id)`,
      `CREATE TABLE IF NOT EXISTS savings_goals (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        household_id TEXT,
        name TEXT NOT NULL,
        target_amount_minor BIGINT NOT NULL CHECK (target_amount_minor > 0),
        saved_amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (saved_amount_minor >= 0),
        linked_account_id TEXT REFERENCES accounts(id),
        target_date TEXT,
        color TEXT NOT NULL DEFAULT '#10b981',
        is_archived BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_savings_goals_user ON savings_goals(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_savings_goals_household ON savings_goals(household_id)`,
    ];

    const hasEmailVerifiedCol = await queryOne(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'email_verified_at'`
    );

    for (const sql of statements) {
      await query(sql);
    }

    if (!hasEmailVerifiedCol) {
      await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TEXT`);
      const unverifiedDemo = await queryOne(
        `SELECT id FROM users WHERE email_verified_at IS NULL AND LOWER(email) IN ('patrick@pocketledger.app', 'alex.isolated@pocketledger.app') LIMIT 1`
      );
      if (unverifiedDemo) {
        await query(
          `UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL AND LOWER(email) IN ('patrick@pocketledger.app', 'alex.isolated@pocketledger.app')`
        );
      }
    }
  }

  async function healthCheck() {
    const row = await queryOne('SELECT 1 AS ok');
    return Number(row?.ok) === 1;
  }

  async function getUserHousehold(userId) {
    const membership = await queryOne(`
      SELECT h.*, hm.role
      FROM household_members hm
      JOIN households h ON h.id = hm.household_id
      WHERE hm.user_id = $1
      LIMIT 1
    `, [userId]);
    if (!membership) return null;

    const memberRows = await queryAll(`
      SELECT hm.user_id, hm.role, hm.joined_at, u.display_name, u.email, u.avatar_color
      FROM household_members hm
      JOIN users u ON u.id = hm.user_id
      WHERE hm.household_id = $1
      ORDER BY hm.joined_at ASC
    `, [membership.id]);

    return {
      id: membership.id,
      name: membership.name,
      currencyCode: membership.currency_code,
      budgetCycleFrequency: membership.budget_cycle_frequency || 'MONTHLY',
      budgetCycleStartDay: Number(membership.budget_cycle_start_day || 1),
      role: membership.role,
      members: memberRows.map((m) => ({
        userId: m.user_id,
        role: m.role,
        joinedAt: m.joined_at,
        displayName: m.display_name || null,
        email: m.email,
        avatarColor: m.avatar_color || '#6366f1',
      })),
    };
  }

  async function listHouseholdMemberIds(householdId) {
    if (!householdId) return [];
    const rows = await queryAll(`SELECT user_id FROM household_members WHERE household_id = $1`, [householdId]);
    return rows.map((r) => r.user_id);
  }

  async function resolveScope(userId, scope = 'personal') {
    if (scope === 'household') {
      const hh = await getUserHousehold(userId);
      if (!hh) {
        const err = new Error('You are not a member of a household');
        err.statusCode = 403;
        throw err;
      }
      return { scope: 'household', userId, householdId: hh.id, household: hh };
    }
    return { scope: 'personal', userId, householdId: null, household: null };
  }

  function scopeFilter(resolved, alias = '', paramIdx = 1) {
    const prefix = alias ? `${alias}.` : '';
    if (resolved.householdId) {
      return { sql: `${prefix}household_id = $${paramIdx}`, params: [resolved.householdId], nextIdx: paramIdx + 1 };
    }
    return { sql: `${prefix}user_id = $${paramIdx} AND ${prefix}household_id IS NULL`, params: [resolved.userId], nextIdx: paramIdx + 1 };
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

  async function createHousehold(userId, { name = 'Our Household' } = {}) {
    const existing = await getUserHousehold(userId);
    if (existing) {
      const err = new Error('You already belong to a household');
      err.statusCode = 409;
      throw err;
    }
    const user = await getUser(userId);
    if (!user) throw new Error('User not found');
    const cleanName = String(name || '').trim() || 'Our Household';
    if (cleanName.length > 60) {
      throw new RangeError('Household name must be 60 characters or fewer');
    }

    return runInTransaction(async () => {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      await query(`
        INSERT INTO households (id, name, currency_code, budget_cycle_frequency, budget_cycle_start_day, created_by, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [id, cleanName, user.homeCurrencyCode, user.budgetCycleFrequency || 'MONTHLY', user.budgetCycleStartDay || 1, userId, now]);

      await query(`
        INSERT INTO household_members (household_id, user_id, role, joined_at)
        VALUES ($1, $2, 'OWNER', $3)
      `, [id, userId, now]);

      const starters = [
        { name: 'Groceries', kind: 'EXPENSE', monthlyCapMinor: 50000, icon: 'shopping-cart', color: '#10b981' },
        { name: 'Dining Out', kind: 'EXPENSE', monthlyCapMinor: 25000, icon: 'utensils', color: '#f59e0b' },
        { name: 'Transport', kind: 'EXPENSE', monthlyCapMinor: 15000, icon: 'car', color: '#3b82f6' },
        { name: 'Utilities', kind: 'EXPENSE', monthlyCapMinor: 20000, icon: 'zap', color: '#8b5cf6' },
        { name: 'Salary / Pool', kind: 'INCOME', monthlyCapMinor: null, icon: 'briefcase', color: '#22c55e' },
      ];
      for (let i = 0; i < starters.length; i += 1) {
        const s = starters[i];
        await query(`
          INSERT INTO categories (id, user_id, household_id, name, kind, monthly_cap_minor, icon, color, usage_count, sort_order, created_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9, $10)
        `, [crypto.randomUUID(), userId, id, s.name, s.kind, s.monthlyCapMinor, s.icon, s.color, i + 1, now]);
      }

      return getUserHousehold(userId);
    });
  }

  async function updateHouseholdSettings(userId, { name, currencyCode, budgetCycleFrequency, budgetCycleStartDay } = {}) {
    const hh = await getUserHousehold(userId);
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

    await query(`
      UPDATE households
      SET name = $1, currency_code = $2, budget_cycle_frequency = $3, budget_cycle_start_day = $4
      WHERE id = $5
    `, [nextName, nextCurrency, nextFreq, nextStartDay, hh.id]);

    return getUserHousehold(userId);
  }

  async function createHouseholdInvite(userId, { invitedEmail = null, ttlHours = 24 } = {}) {
    const hh = await getUserHousehold(userId);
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
      const clash = await queryOne(`SELECT id FROM household_invites WHERE code = $1`, [code]);
      if (!clash) break;
      code = generateInviteCode();
    }

    const id = crypto.randomUUID();
    await query(`
      INSERT INTO household_invites (id, household_id, code, invited_email, created_by, expires_at, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `, [id, hh.id, code, cleanEmail, userId, expiresAt, now.toISOString()]);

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

  async function createNotification(userId, {
    householdId = null,
    kind,
    title,
    body = '',
    linkView = 'home',
    linkScope = 'personal',
    dedupKey = null,
  }) {
    const user = await getUser(userId);
    if (!user) return null;
    if (kind === 'PARTNER_ACTIVITY' && !user.notifyPartner) return null;
    if (kind === 'DUE_BILL' && !user.notifyBills) return null;
    if (kind === 'BUDGET_ALERT' && !user.notifyBudgets) return null;

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const inserted = await queryOne(`
      INSERT INTO notifications (
        id, user_id, household_id, kind, title, body, link_view, link_scope, dedup_key, is_read, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, FALSE, $10)
      ON CONFLICT DO NOTHING
      RETURNING id
    `, [id, userId, householdId, kind, title, body, linkView, linkScope, dedupKey, now]);

    if (!inserted) return null;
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

  async function listNotifications(userId, { limit = 30 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
    const rows = await queryAll(`
      SELECT * FROM notifications
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT $2
    `, [userId, safeLimit]);

    const unreadRow = await queryOne(`
      SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = $1 AND is_read = FALSE
    `, [userId]);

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

  async function markNotificationRead(userId, notificationId) {
    await query(`UPDATE notifications SET is_read = TRUE WHERE id = $1 AND user_id = $2`, [notificationId, userId]);
    const unreadRow = await queryOne(`SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = $1 AND is_read = FALSE`, [userId]);
    return { unreadCount: Number(unreadRow?.cnt ?? 0) };
  }

  async function markAllNotificationsRead(userId) {
    await query(`UPDATE notifications SET is_read = TRUE WHERE user_id = $1 AND is_read = FALSE`, [userId]);
    return { unreadCount: 0 };
  }

  async function savePushSubscription(userId, { endpoint, keys, userAgent = '' } = {}) {
    if (!endpoint || typeof endpoint !== 'string') throw new TypeError('Push subscription endpoint is required');
    if (!keys?.p256dh || !keys?.auth) throw new TypeError('Push subscription keys (p256dh, auth) are required');
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await query(`
      INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT(endpoint) DO UPDATE SET
        user_id = EXCLUDED.user_id,
        p256dh = EXCLUDED.p256dh,
        auth = EXCLUDED.auth,
        user_agent = EXCLUDED.user_agent
    `, [id, userId, endpoint.trim(), String(keys.p256dh), String(keys.auth), String(userAgent || '').slice(0, 200), now]);
    return { ok: true };
  }

  async function deletePushSubscription(userId, endpoint) {
    if (!endpoint) return { deleted: false };
    await query(`DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2`, [userId, String(endpoint).trim()]);
    return { deleted: true };
  }

  async function deletePushSubscriptionByEndpoint(endpoint) {
    if (!endpoint) return;
    await query(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [String(endpoint).trim()]);
  }

  async function listPushSubscriptions(userId) {
    const rows = await queryAll(`SELECT * FROM push_subscriptions WHERE user_id = $1 ORDER BY created_at DESC`, [userId]);
    return rows.map((r) => ({
      id: r.id,
      endpoint: r.endpoint,
      keys: { p256dh: r.p256dh, auth: r.auth },
      userAgent: r.user_agent || '',
      createdAt: r.created_at,
    }));
  }

  async function checkDueBillNotifications(userId, todayStr = new Date().toISOString().slice(0, 10)) {
    const user = await getUser(userId);
    if (!user || !user.notifyBills) return [];

    const [y, m, d] = todayStr.split('-').map(Number);
    const tomorrowStr = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    const hh = await getUserHousehold(userId);

    const created = [];
    const rules = await queryAll(`
      SELECT * FROM recurring_rules
      WHERE is_active = TRUE
        AND next_due_date <= $1
        AND ((user_id = $2 AND household_id IS NULL)${hh ? ' OR household_id = $3' : ''})
    `, hh ? [tomorrowStr, userId, hh.id] : [tomorrowStr, userId]);

    for (const r of rules) {
      const isHh = Boolean(r.household_id);
      const currency = isHh && hh ? hh.currencyCode : user.homeCurrencyCode;
      const amtStr = formatNotifMoney(r.default_amount_minor, currency);
      const whenLabel = r.next_due_date < todayStr
        ? 'Overdue'
        : r.next_due_date === todayStr
          ? 'Due today'
          : 'Due tomorrow';
      const notif = await createNotification(userId, {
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

  async function emitTransactionNotifications(actorUserId, tx, scope, { skipPartner = false, resolved: preResolved = null, cat: preCat = null } = {}) {
    if (!tx || tx.type === 'ADJUSTMENT') return;
    const needHousehold = scope === 'household' && !preResolved?.household && (tx.householdId && !skipPartner || (tx.type === 'EXPENSE' && tx.categoryId));
    const needCategory = tx.type === 'EXPENSE' && tx.categoryId && !preCat;
    const [actor, fetchedHh, fetchedCat] = await Promise.all([
      getUser(actorUserId),
      needHousehold ? getUserHousehold(actorUserId) : Promise.resolve(null),
      needCategory ? getCategory(actorUserId, tx.categoryId, scope) : Promise.resolve(null),
    ]);
    const hh = preResolved?.household || fetchedHh;
    const cat = preCat || fetchedCat;
    if (!actor) return;
    const actorName = actor.displayName || actor.email.split('@')[0];

    if (scope === 'household' && tx.householdId && !skipPartner) {
      const currency = hh?.currencyCode || actor.homeCurrencyCode;
      const amtStr = formatNotifMoney(tx.amountMinor, currency);
      const actionVerb = tx.type === 'INCOME' ? 'added income' : tx.type === 'REFUND' ? 'logged a refund of' : tx.type === 'TRANSFER' ? 'transferred' : 'logged';
      const catPart = tx.categoryName ? ` in ${tx.categoryName}` : '';
      const title = `${actorName} ${actionVerb} ${amtStr}${catPart}`;
      const body = tx.note ? `${hh?.name || 'Household'} · ${tx.note}` : (hh?.name || 'Household');
      const memberIds = await listHouseholdMemberIds(tx.householdId);
      await Promise.all(
        memberIds
          .filter((memberId) => memberId !== actorUserId)
          .map((memberId) =>
            createNotification(memberId, {
              householdId: tx.householdId,
              kind: 'PARTNER_ACTIVITY',
              title,
              body,
              linkView: 'home',
              linkScope: 'household',
            })
          )
      );
    }

    if (tx.type === 'EXPENSE' && tx.categoryId) {
      if (cat && cat.kind === 'EXPENSE' && cat.monthlyCapMinor && cat.monthlyCapMinor > 0) {
        const cycleStartDay = hh ? hh.budgetCycleStartDay : actor.budgetCycleStartDay;
        const cycleFrequency = hh ? hh.budgetCycleFrequency : actor.budgetCycleFrequency;
        const { cycleStart, cycleEnd } = getBudgetCycleWindow(tx.occurredOn, cycleStartDay, cycleFrequency);
        const resolved = preResolved || await resolveScope(actorUserId, scope);
        const sf = scopeFilter(resolved);
        const spendRow = await queryOne(`
          SELECT
            COALESCE(SUM(CASE WHEN type = 'EXPENSE' THEN amount_minor ELSE 0 END), 0) -
            COALESCE(SUM(CASE WHEN type = 'REFUND' THEN amount_minor ELSE 0 END), 0) AS net_minor
          FROM transactions
          WHERE ${sf.sql} AND category_id = $${sf.nextIdx} AND voided_at IS NULL
            AND occurred_on >= $${sf.nextIdx + 1} AND occurred_on <= $${sf.nextIdx + 2} AND type IN ('EXPENSE', 'REFUND')
        `, [...sf.params, cat.id, cycleStart, cycleEnd]);

        const netMinor = Number(spendRow?.net_minor ?? 0);
        const pct = Math.round((netMinor / cat.monthlyCapMinor) * 100);
        if (pct >= 80) {
          const threshold = pct >= 100 ? 100 : 80;
          const label = threshold === 100
            ? `${cat.name} hit ${pct}% (over budget)`
            : `${cat.name} reached ${pct}% of cap`;
          const targets = scope === 'household' && hh ? await listHouseholdMemberIds(hh.id) : [actorUserId];
          await Promise.all(
            targets.map((targetId) =>
              createNotification(targetId, {
                householdId: hh?.id ?? null,
                kind: 'BUDGET_ALERT',
                title: label,
                body: hh ? `${hh.name} · Monthly Budgets` : 'Personal · Monthly Budgets',
                linkView: 'home',
                linkScope: scope,
                dedupKey: `cap:${cat.id}:${cycleStart}:${threshold}`,
              })
            )
          );
        }
      }
    }
  }

  async function joinHouseholdByCode(userId, rawCode) {
    const existing = await getUserHousehold(userId);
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

    return runInTransaction(async () => {
      const invite = await queryOne(`SELECT * FROM household_invites WHERE code = $1`, [code]);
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
      await query(`
        INSERT INTO household_members (household_id, user_id, role, joined_at)
        VALUES ($1, $2, 'MEMBER', $3)
      `, [invite.household_id, userId, now]);

      await query(`
        UPDATE household_invites SET used_at = $1, used_by = $2 WHERE id = $3
      `, [now, userId, invite.id]);

      const hh = await getUserHousehold(userId);
      const joiner = await getUser(userId);
      const joinerName = joiner?.displayName || joiner?.email?.split('@')[0] || 'Your partner';
      const memberIds = await listHouseholdMemberIds(invite.household_id);
      for (const memberId of memberIds) {
        if (memberId !== userId) {
          await createNotification(memberId, {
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

  async function leaveHousehold(userId) {
    const hh = await getUserHousehold(userId);
    if (!hh) return { left: false };
    return runInTransaction(async () => {
      await query(`DELETE FROM household_members WHERE household_id = $1 AND user_id = $2`, [hh.id, userId]);
      const remaining = await queryOne(`SELECT COUNT(*) AS cnt FROM household_members WHERE household_id = $1`, [hh.id]);
      if (Number(remaining?.cnt ?? 0) === 0) {
        await query(`DELETE FROM households WHERE id = $1`, [hh.id]);
      }
      return { left: true, householdId: hh.id };
    });
  }

  async function contributeToHousehold(userId, {
    personalAccountId,
    householdAccountId,
    amountMinor,
    occurredOn = new Date().toISOString().slice(0, 10),
    note = '',
  }) {
    assertPositiveIntegerMinor(amountMinor, 'amountMinor');
    const hh = await getUserHousehold(userId);
    if (!hh) {
      const err = new Error('You must belong to a household to contribute');
      err.statusCode = 403;
      throw err;
    }

    return runInTransaction(async () => {
      await requireOwnedAccount(userId, personalAccountId, 'Personal account', 'personal');
      await requireOwnedAccount(userId, householdAccountId, 'Household account', 'household');

      let personalCat = await queryOne(`
        SELECT * FROM categories
        WHERE user_id = $1 AND household_id IS NULL AND kind = 'EXPENSE' AND LOWER(name) = 'household contribution'
        LIMIT 1
      `, [userId]);
      if (!personalCat) {
        personalCat = await createCategory(userId, {
          name: 'Household Contribution',
          kind: 'EXPENSE',
          monthlyCapMinor: null,
          icon: 'users',
          color: '#818cf8',
        }, 'personal');
      }

      let hhCat = await queryOne(`
        SELECT * FROM categories
        WHERE household_id = $1 AND kind = 'INCOME' AND is_archived = FALSE
        ORDER BY sort_order ASC, usage_count DESC, created_at ASC
        LIMIT 1
      `, [hh.id]);
      if (!hhCat) {
        hhCat = await createCategory(userId, {
          name: 'Partner Contribution',
          kind: 'INCOME',
          monthlyCapMinor: null,
          icon: 'briefcase',
          color: '#22c55e',
        }, 'household');
      }

      const cleanNote = String(note || '').trim();
      const personalTransaction = await recordTransaction(userId, {
        type: 'EXPENSE',
        amountMinor,
        accountId: personalAccountId,
        categoryId: personalCat.id,
        occurredOn,
        note: cleanNote || `Contribution to ${hh.name}`,
      }, 'personal');

      const householdTransaction = await recordTransaction(userId, {
        type: 'INCOME',
        amountMinor,
        accountId: householdAccountId,
        categoryId: hhCat.id,
        occurredOn,
        note: cleanNote || 'Household Contribution',
      }, 'household', { skipPartnerNotification: true });

      await query(`UPDATE transactions SET linked_transaction_id = $1 WHERE id = $2`, [householdTransaction.id, personalTransaction.id]);
      await query(`UPDATE transactions SET linked_transaction_id = $1 WHERE id = $2`, [personalTransaction.id, householdTransaction.id]);
      personalTransaction.linkedTransactionId = householdTransaction.id;
      householdTransaction.linkedTransactionId = personalTransaction.id;

      const actor = await getUser(userId);
      const actorName = actor?.displayName || actor?.email?.split('@')[0] || 'Your partner';
      const amtStr = formatNotifMoney(amountMinor, hh.currencyCode || actor?.homeCurrencyCode);
      const memberIds = await listHouseholdMemberIds(hh.id);
      for (const memberId of memberIds) {
        if (memberId !== userId) {
          await createNotification(memberId, {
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

  async function recalculateAccountBalance(userId, accountId) {
    const row = await queryOne(`
      SELECT COALESCE(SUM(signed_amount_minor), 0) AS total_minor
      FROM ledger_entries
      WHERE account_id = $1 AND voided_at IS NULL
    `, [accountId]);

    const totalMinor = Number(row?.total_minor ?? 0);
    await query(`
      UPDATE accounts SET cached_balance_minor = $1 WHERE id = $2
    `, [totalMinor, accountId]);
    return totalMinor;
  }

  async function requireOwnedAccount(userId, accountId, label = 'Account', scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, '', 2);
    const acc = await queryOne(`SELECT * FROM accounts WHERE id = $1 AND ${sf.sql}`, [accountId, ...sf.params]);
    if (!acc) throw new Error(`${label} not found or access denied for tenant ${userId}`);
    return acc;
  }

  async function requireOwnedCategory(userId, categoryId, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, '', 2);
    const cat = await queryOne(`SELECT * FROM categories WHERE id = $1 AND ${sf.sql}`, [categoryId, ...sf.params]);
    if (!cat) throw new Error(`Category not found or access denied for tenant ${userId}`);
    return cat;
  }

  function formatUserRow(u) {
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

  async function getUser(userId) {
    const u = await queryOne(`SELECT * FROM users WHERE id = $1`, [userId]);
    return formatUserRow(u);
  }

  async function createUser({ id = crypto.randomUUID(), email, homeCurrencyCode = 'USD', budgetCycleStartDay = 1, password = null, emailVerified = true }) {
    if (!email || typeof email !== 'string') throw new TypeError('Valid user email is required');
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) throw new TypeError('Valid user email is required');
    if (!Number.isInteger(budgetCycleStartDay) || budgetCycleStartDay < 1 || budgetCycleStartDay > 28) {
      throw new RangeError('budgetCycleStartDay must be an integer between 1 and 28');
    }
    const passwordHash = password !== null && password !== undefined ? await hashPassword(password) : null;
    const now = new Date().toISOString();
    const verifiedAt = emailVerified ? now : null;
    await query(`
      INSERT INTO users (id, email, home_currency_code, budget_cycle_start_day, password_hash, email_verified_at, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `, [id, normalizedEmail, homeCurrencyCode.toUpperCase(), budgetCycleStartDay, passwordHash, verifiedAt, now]);

    return getUser(id);
  }

  async function registerUser({ email, password, homeCurrencyCode = 'USD', budgetCycleStartDay = 1, emailVerified = false }) {
    if (!email || typeof email !== 'string' || !email.trim() || !email.includes('@')) {
      const err = new TypeError('Valid user email is required');
      err.statusCode = 400;
      throw err;
    }
    if (typeof password !== 'string' || password.length < 8) {
      const err = new RangeError('Password must be at least 8 characters');
      err.statusCode = 400;
      throw err;
    }
    const normalizedEmail = email.trim().toLowerCase();
    const existing = await queryOne(`SELECT id FROM users WHERE LOWER(email) = $1`, [normalizedEmail]);
    if (existing) {
      const err = new Error('An account with this email already exists');
      err.code = 'DUPLICATE_EMAIL';
      err.statusCode = 409;
      throw err;
    }

    return runInTransaction(async () => {
      const user = await createUser({
        email: normalizedEmail,
        password,
        homeCurrencyCode,
        budgetCycleStartDay,
        emailVerified,
      });
      const now = new Date().toISOString();
      const valuesSql = [];
      const params = [];
      STARTER_CATEGORIES.forEach((cat, idx) => {
        const base = idx * 9;
        valuesSql.push(`($${base + 1}, $${base + 2}, NULL, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, 0, $${base + 8}, FALSE, $${base + 9})`);
        params.push(
          crypto.randomUUID(),
          user.id,
          cat.name,
          cat.kind,
          cat.monthlyCapMinor ?? null,
          cat.icon || 'tag',
          cat.color || '#6366f1',
          idx + 1,
          now
        );
      });
      await query(`
        INSERT INTO categories (id, user_id, household_id, name, kind, monthly_cap_minor, icon, color, usage_count, sort_order, is_archived, created_at)
        VALUES ${valuesSql.join(', ')}
      `, params);
      return user;
    });
  }

  async function authenticateUser({ email, password }) {
    if (typeof email !== 'string' || typeof password !== 'string') return null;
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail || !password) return null;
    const row = await queryOne(`SELECT * FROM users WHERE LOWER(email) = $1`, [normalizedEmail]);
    if (!row || !row.password_hash) return null;
    if (!(await verifyPassword(password, row.password_hash))) return null;
    if (!row.email_verified_at) {
      const err = new Error('Please confirm your email address before signing in.');
      err.code = 'EMAIL_NOT_VERIFIED';
      err.statusCode = 403;
      throw err;
    }
    return formatUserRow(row);
  }

  async function createSession(userId, ttlMs = DEFAULT_SESSION_TTL_MS) {
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashSessionToken(rawToken);
    const id = crypto.randomUUID();
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();

    await query(`
      INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
      VALUES ($1, $2, $3, $4, $5)
    `, [id, userId, tokenHash, expiresAt, createdAt]);

    return { id, userId, rawToken, expiresAt, createdAt };
  }

  async function getSessionByToken(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') return null;
    const tokenHash = hashSessionToken(rawToken);
    const row = await queryOne(`SELECT * FROM sessions WHERE token_hash = $1`, [tokenHash]);
    if (!row) return null;
    if (Date.parse(row.expires_at) <= Date.now()) {
      await query(`DELETE FROM sessions WHERE id = $1`, [row.id]);
      return null;
    }
    return {
      id: row.id,
      userId: row.user_id,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    };
  }

  async function getSessionAndUser(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') return null;
    const tokenHash = hashSessionToken(rawToken);
    const row = await queryOne(`
      SELECT s.id AS session_id, s.user_id AS session_user_id, s.expires_at AS session_expires_at, s.created_at AS session_created_at,
             u.*
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1
    `, [tokenHash]);
    if (!row) return null;
    if (Date.parse(row.session_expires_at) <= Date.now()) {
      await query(`DELETE FROM sessions WHERE id = $1`, [row.session_id]);
      return null;
    }
    return {
      session: {
        id: row.session_id,
        userId: row.session_user_id,
        expiresAt: row.session_expires_at,
        createdAt: row.session_created_at,
      },
      user: formatUserRow(row),
    };
  }

  async function renewSessionIfNeeded(sessionId, ttlMs = DEFAULT_SESSION_TTL_MS) {
    const row = await queryOne(`SELECT * FROM sessions WHERE id = $1`, [sessionId]);
    if (!row) return null;
    const remainingMs = Date.parse(row.expires_at) - Date.now();
    if (remainingMs >= ttlMs / 2) {
      return { renewed: false, expiresAt: row.expires_at };
    }
    const newExpiresAt = new Date(Date.now() + ttlMs).toISOString();
    await query(`UPDATE sessions SET expires_at = $1 WHERE id = $2`, [newExpiresAt, sessionId]);
    return { renewed: true, expiresAt: newExpiresAt };
  }

  async function deleteSessionByToken(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') return false;
    const tokenHash = hashSessionToken(rawToken);
    const res = await query(`DELETE FROM sessions WHERE token_hash = $1`, [tokenHash]);
    return (res.rowCount || 0) > 0;
  }

  async function updateUserProfile(userId, {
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
    const user = await getUser(userId);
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
        const acc = await requireOwnedAccount(userId, defaultAccountId, 'Default account');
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

    const nextNotifyPartner = notifyPartner !== undefined ? Boolean(notifyPartner) : Boolean(user.notifyPartner);
    const nextNotifyBills = notifyBills !== undefined ? Boolean(notifyBills) : Boolean(user.notifyBills);
    const nextNotifyBudgets = notifyBudgets !== undefined ? Boolean(notifyBudgets) : Boolean(user.notifyBudgets);

    await query(`
      UPDATE users
      SET display_name = $1, avatar_color = $2, theme = $3, default_account_id = $4,
          home_currency_code = $5, budget_cycle_start_day = $6, budget_cycle_frequency = $7,
          notify_partner = $8, notify_bills = $9, notify_budgets = $10
      WHERE id = $11
    `, [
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
      userId,
    ]);
    return getUser(userId);
  }

  async function updateUserSettings(userId, { homeCurrencyCode, budgetCycleStartDay }) {
    return updateUserProfile(userId, { homeCurrencyCode, budgetCycleStartDay });
  }

  async function changePassword(userId, { currentPassword, newPassword, currentSessionToken = null } = {}) {
    const row = await queryOne(`SELECT id, email, password_hash FROM users WHERE id = $1`, [userId]);
    if (!row) throw new Error('User not found');
    if (DEMO_EMAILS.has(String(row.email).toLowerCase())) {
      const err = new Error('Demo accounts cannot change password');
      err.statusCode = 403;
      throw err;
    }
    if (!row.password_hash || !(await verifyPassword(currentPassword, row.password_hash))) {
      const err = new Error('Current password is incorrect');
      err.statusCode = 400;
      throw err;
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      throw new RangeError('New password must be at least 8 characters long');
    }
    const nextHash = await hashPassword(newPassword);
    await runInTransaction(async () => {
      await query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [nextHash, userId]);
      if (currentSessionToken && typeof currentSessionToken === 'string') {
        const currentHash = hashSessionToken(currentSessionToken);
        await query(`DELETE FROM sessions WHERE user_id = $1 AND token_hash != $2`, [userId, currentHash]);
      } else {
        await query(`DELETE FROM sessions WHERE user_id = $1`, [userId]);
      }
    });
    return true;
  }

  function hashResetToken(rawToken) {
    return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
  }

  async function createPasswordResetToken(email, { ttlMinutes = 30 } = {}) {
    if (typeof email !== 'string' || !email.trim()) return null;
    const normalizedEmail = email.trim().toLowerCase();
    if (DEMO_EMAILS.has(normalizedEmail)) return null;

    const row = await queryOne(
      `SELECT id, email, password_hash FROM users WHERE LOWER(email) = $1`,
      [normalizedEmail]
    );
    if (!row || !row.password_hash) return null;

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashResetToken(rawToken);
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMinutes * 60 * 1000).toISOString();

    await runInTransaction(async () => {
      await query(`DELETE FROM password_reset_tokens WHERE user_id = $1 AND used_at IS NULL`, [row.id]);
      await query(
        `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [crypto.randomUUID(), row.id, tokenHash, expiresAt, createdAt]
      );
    });

    return { rawToken, email: row.email, expiresAt };
  }

  function hashVerificationCode(userId, code) {
    return crypto.createHash('sha256').update(`${userId}:${String(code).trim()}`).digest('hex');
  }

  async function createEmailVerificationCode(email, { ttlMinutes = 15 } = {}) {
    if (typeof email !== 'string' || !email.trim()) return null;
    const normalizedEmail = email.trim().toLowerCase();
    if (DEMO_EMAILS.has(normalizedEmail)) return null;

    const row = await queryOne(
      `SELECT id, email, email_verified_at FROM users WHERE LOWER(email) = $1`,
      [normalizedEmail]
    );
    if (!row || row.email_verified_at) return null;

    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashVerificationCode(row.id, code);
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMinutes * 60 * 1000).toISOString();

    await runInTransaction(async () => {
      await query(`DELETE FROM email_verification_codes WHERE user_id = $1 AND used_at IS NULL`, [row.id]);
      await query(
        `INSERT INTO email_verification_codes (id, user_id, code_hash, attempts, expires_at, created_at)
         VALUES ($1, $2, $3, 0, $4, $5)`,
        [crypto.randomUUID(), row.id, codeHash, expiresAt, createdAt]
      );
    });

    return { code, email: row.email, expiresAt };
  }

  async function verifyEmailCode({ email, code } = {}) {
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const cleanCode = typeof code === 'string' ? code.trim() : '';
    if (!normalizedEmail || !/^\d{6}$/.test(cleanCode)) {
      const err = new Error('Please enter a valid 6-digit verification code.');
      err.statusCode = 400;
      throw err;
    }

    const userRow = await queryOne(
      `SELECT id, email, email_verified_at FROM users WHERE LOWER(email) = $1`,
      [normalizedEmail]
    );
    if (!userRow) {
      const err = new Error('Verification code is invalid or expired.');
      err.statusCode = 400;
      throw err;
    }
    if (userRow.email_verified_at) {
      return getUser(userRow.id);
    }

    const codeRow = await queryOne(
      `SELECT id, code_hash, attempts, expires_at
       FROM email_verification_codes
       WHERE user_id = $1 AND used_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1`,
      [userRow.id]
    );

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
      await query(`UPDATE email_verification_codes SET attempts = $1 WHERE id = $2`, [nextAttempts, codeRow.id]);
      const err = new Error(
        nextAttempts >= 5
          ? 'Too many incorrect codes. Please request a new verification code.'
          : 'Verification code is invalid.'
      );
      err.statusCode = 400;
      throw err;
    }

    await runInTransaction(async () => {
      await query(`UPDATE email_verification_codes SET used_at = $1 WHERE id = $2`, [nowIso, codeRow.id]);
      await query(`UPDATE users SET email_verified_at = $1 WHERE id = $2 AND email_verified_at IS NULL`, [nowIso, userRow.id]);
    });

    return getUser(userRow.id);
  }

  async function consumePasswordResetToken({ token, newPassword } = {}) {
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
    const resetRow = await queryOne(
      `SELECT prt.id, prt.user_id, prt.expires_at, prt.used_at, u.email
       FROM password_reset_tokens prt
       JOIN users u ON u.id = prt.user_id
       WHERE prt.token_hash = $1`,
      [tokenHash]
    );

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

    const nextHash = await hashPassword(newPassword);
    await runInTransaction(async () => {
      const updated = await queryOne(
        `UPDATE password_reset_tokens
         SET used_at = $1
         WHERE id = $2 AND used_at IS NULL AND expires_at > $3
         RETURNING id`,
        [nowIso, resetRow.id, nowIso]
      );
      if (!updated) {
        const err = new Error('Reset link is invalid or expired');
        err.statusCode = 400;
        throw err;
      }
      await query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [nextHash, resetRow.user_id]);
      await query(`DELETE FROM sessions WHERE user_id = $1`, [resetRow.user_id]);
    });

    return true;
  }

  async function setPin(userId, pin) {
    const row = await queryOne(`SELECT id, email FROM users WHERE id = $1`, [userId]);
    if (!row) throw new Error('User not found');
    if (DEMO_EMAILS.has(String(row.email).toLowerCase())) {
      const err = new Error('Demo accounts cannot set a PIN');
      err.statusCode = 403;
      throw err;
    }
    const nextHash = hashPin(pin);
    await query(`UPDATE users SET pin_hash = $1 WHERE id = $2`, [nextHash, userId]);
    return getUser(userId);
  }

  async function removePin(userId) {
    const row = await queryOne(`SELECT id, email FROM users WHERE id = $1`, [userId]);
    if (!row) throw new Error('User not found');
    if (DEMO_EMAILS.has(String(row.email).toLowerCase())) {
      const err = new Error('Demo accounts cannot modify PIN settings');
      err.statusCode = 403;
      throw err;
    }
    await query(`UPDATE users SET pin_hash = NULL WHERE id = $1`, [userId]);
    return getUser(userId);
  }

  async function verifyPin(userId, pin) {
    if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) {
      return false;
    }
    const row = await queryOne(`SELECT pin_hash FROM users WHERE id = $1`, [userId]);
    if (!row || !row.pin_hash) {
      return false;
    }
    return verifyPassword(pin, row.pin_hash);
  }

  async function getAccount(userId, accountId, scope = 'personal') {
    const row = await requireOwnedAccount(userId, accountId, 'Account', scope);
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

  async function createAccount(userId, {
    id = crypto.randomUUID(),
    name,
    type,
    initialBalanceMinor = 0,
    includeInSafeToSpend,
    occurredOn = new Date().toISOString().slice(0, 10),
  }, scope = 'personal') {
    if (!VALID_ACCOUNT_TYPES.has(type)) throw new TypeError(`Invalid account type: ${type}`);
    assertSignedIntegerMinor(initialBalanceMinor, 'initialBalanceMinor');
    const resolved = await resolveScope(userId, scope);

    const defaultSafeToSpend = includeInSafeToSpend !== undefined
      ? Boolean(includeInSafeToSpend)
      : type === 'CASH_CHECKING';

    return runInTransaction(async () => {
      const now = new Date().toISOString();
      await query(`
        INSERT INTO accounts (id, user_id, household_id, name, type, include_in_safe_to_spend, cached_balance_minor, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, 0, $7)
      `, [id, userId, resolved.householdId, name.trim(), type, defaultSafeToSpend, now]);

      if (!resolved.householdId) {
        const user = await getUser(userId);
        if (user && !user.lastUsedAccountId) {
          await query(`UPDATE users SET last_used_account_id = $1 WHERE id = $2`, [id, userId]);
        }
      }

      if (initialBalanceMinor !== 0) {
        const txId = crypto.randomUUID();
        const entryId = crypto.randomUUID();
        await query(`
          INSERT INTO transactions (
            id, user_id, household_id, type, amount_minor, account_id, transfer_destination_account_id,
            category_id, occurred_on, note, created_at, updated_at
          ) VALUES ($1, $2, $3, 'ADJUSTMENT', $4, $5, NULL, NULL, $6, 'Opening Balance', $7, $8)
        `, [txId, userId, resolved.householdId, initialBalanceMinor, id, occurredOn, now, now]);

        await query(`
          INSERT INTO ledger_entries (
            id, user_id, household_id, transaction_id, account_id, signed_amount_minor, occurred_on, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `, [entryId, userId, resolved.householdId, txId, id, initialBalanceMinor, occurredOn, now]);

        await recalculateAccountBalance(userId, id);
      }

      return getAccount(userId, id, scope);
    });
  }

  async function listAccounts(userId, scope = 'personal', preResolved = null) {
    const resolved = preResolved || await resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    const rows = await queryAll(`
      SELECT * FROM accounts WHERE ${sf.sql} AND is_archived = FALSE ORDER BY created_at ASC
    `, sf.params);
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

  async function updateAccount(userId, accountId, { name, includeInSafeToSpend, isArchived } = {}, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, '', 5);
    const acc = await getAccount(userId, accountId, scope);
    const nextName = name !== undefined ? String(name).trim() : acc.name;
    if (!nextName) throw new TypeError('Account name cannot be empty');
    const nextSafe = includeInSafeToSpend !== undefined ? Boolean(includeInSafeToSpend) : acc.includeInSafeToSpend;
    const nextArchived = isArchived !== undefined ? Boolean(isArchived) : acc.isArchived;

    await query(`
      UPDATE accounts
      SET name = $1, include_in_safe_to_spend = $2, is_archived = $3
      WHERE id = $4 AND ${sf.sql}
    `, [nextName, nextSafe, nextArchived, accountId, ...sf.params]);

    return getAccount(userId, accountId, scope);
  }

  async function getCategory(userId, categoryId, scope = 'personal') {
    const row = await requireOwnedCategory(userId, categoryId, scope);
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

  async function createCategory(userId, {
    id = crypto.randomUUID(),
    name,
    kind,
    monthlyCapMinor = null,
    icon = 'tag',
    color = '#6366f1',
  }, scope = 'personal') {
    if (!VALID_CATEGORY_KINDS.has(kind)) throw new TypeError(`Invalid category kind: ${kind}`);
    if (monthlyCapMinor !== null && monthlyCapMinor !== undefined) {
      assertPositiveIntegerMinor(monthlyCapMinor, 'monthlyCapMinor');
    }
    const resolved = await resolveScope(userId, scope);
    const now = new Date().toISOString();
    await query(`
      INSERT INTO categories (id, user_id, household_id, name, kind, monthly_cap_minor, icon, color, usage_count, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9)
    `, [id, userId, resolved.householdId, name.trim(), kind, monthlyCapMinor ?? null, icon, color, now]);

    return getCategory(userId, id, scope);
  }

  async function updateCategoryCap(userId, categoryId, monthlyCapMinor, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, '', 3);
    await requireOwnedCategory(userId, categoryId, scope);
    if (monthlyCapMinor !== null) assertPositiveIntegerMinor(monthlyCapMinor, 'monthlyCapMinor');
    await query(`
      UPDATE categories SET monthly_cap_minor = $1 WHERE id = $2 AND ${sf.sql}
    `, [monthlyCapMinor, categoryId, ...sf.params]);
    return getCategory(userId, categoryId, scope);
  }

  async function updateCategory(userId, categoryId, { name, monthlyCapMinor, color, isArchived, sortOrder } = {}, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, '', 7);
    const cat = await getCategory(userId, categoryId, scope);
    const nextName = name !== undefined ? String(name).trim() : cat.name;
    if (!nextName) throw new TypeError('Category name cannot be empty');
    let nextCap = cat.monthlyCapMinor;
    if (monthlyCapMinor !== undefined) {
      if (monthlyCapMinor !== null) assertPositiveIntegerMinor(monthlyCapMinor, 'monthlyCapMinor');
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
    const nextArchived = isArchived !== undefined ? Boolean(isArchived) : Boolean(cat.isArchived);
    await query(`
      UPDATE categories SET name = $1, monthly_cap_minor = $2, color = $3, sort_order = $4, is_archived = $5 WHERE id = $6 AND ${sf.sql}
    `, [nextName, nextCap, nextColor, nextSortOrder, nextArchived, categoryId, ...sf.params]);
    return getCategory(userId, categoryId, scope);
  }

  async function reorderCategories(userId, orderedIds, scope = 'personal') {
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      throw new TypeError('orderedIds must be a non-empty array');
    }
    const resolved = await resolveScope(userId, scope);
    const sfUpdate = scopeFilter(resolved, '', 3);
    const sfList = scopeFilter(resolved);
    return runInTransaction(async () => {
      for (let idx = 0; idx < orderedIds.length; idx += 1) {
        const id = String(orderedIds[idx]);
        await requireOwnedCategory(userId, id, scope);
        await query(`UPDATE categories SET sort_order = $1 WHERE id = $2 AND ${sfUpdate.sql}`, [idx + 1, id, ...sfUpdate.params]);
      }
      const rows = await queryAll(`
        SELECT id, name, sort_order FROM categories WHERE ${sfList.sql} AND is_archived = FALSE ORDER BY sort_order ASC, usage_count DESC, name ASC
      `, sfList.params);
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        sortOrder: Number(row.sort_order ?? 999999),
      }));
    });
  }

  async function getTransaction(userId, transactionId, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, 't', 2);
    const row = await queryOne(`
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
      WHERE t.id = $1 AND ${sf.sql}
    `, [transactionId, ...sf.params]);

    if (!row) throw new Error(`Transaction not found or access denied for tenant ${userId}`);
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

  async function recordTransaction(userId, {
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
    if (!VALID_TX_TYPES.has(type)) throw new TypeError(`Invalid transaction type: ${type}`);

    if (type === 'ADJUSTMENT') {
      assertSignedIntegerMinor(amountMinor, 'amountMinor');
      if (amountMinor === 0) throw new RangeError('Adjustment amountMinor cannot be 0 in integer minor units');
    } else {
      assertPositiveIntegerMinor(amountMinor, 'amountMinor');
    }

    const resolved = await resolveScope(userId, scope);

    return runInTransaction(async () => {
      const now = new Date().toISOString();
      let verifiedCat = null;

      if (type === 'TRANSFER') {
        if (!transferDestinationAccountId) throw new Error('TRANSFER requires transferDestinationAccountId');
        if (transferDestinationAccountId === accountId) throw new Error('TRANSFER source and destination accounts must be different');
        if (categoryId !== null && categoryId !== undefined) throw new Error('TRANSFER must not carry a categoryId');
        await Promise.all([
          requireOwnedAccount(userId, accountId, 'Source account', scope),
          requireOwnedAccount(userId, transferDestinationAccountId, 'Destination account', scope),
        ]);
      } else if (type === 'EXPENSE' || type === 'REFUND') {
        if (!categoryId) throw new Error(`${type} requires a categoryId`);
        const [, cat] = await Promise.all([
          requireOwnedAccount(userId, accountId, 'Source account', scope),
          requireOwnedCategory(userId, categoryId, scope),
        ]);
        if (cat.kind !== 'EXPENSE') throw new Error(`${type} must use an EXPENSE category (got ${cat.kind})`);
        verifiedCat = cat;
      } else if (type === 'INCOME') {
        if (!categoryId) throw new Error('INCOME requires a categoryId');
        const [, cat] = await Promise.all([
          requireOwnedAccount(userId, accountId, 'Source account', scope),
          requireOwnedCategory(userId, categoryId, scope),
        ]);
        if (cat.kind !== 'INCOME') throw new Error(`INCOME must use an INCOME category (got ${cat.kind})`);
        verifiedCat = cat;
      } else {
        await requireOwnedAccount(userId, accountId, 'Source account', scope);
      }

      await query(`
        INSERT INTO transactions (
          id, user_id, household_id, type, amount_minor, account_id, transfer_destination_account_id,
          category_id, occurred_on, note, recurring_rule_id, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      `, [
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
        now,
      ]);

      if (type === 'EXPENSE') {
        await query(`
          INSERT INTO ledger_entries (id, user_id, household_id, transaction_id, account_id, signed_amount_minor, occurred_on, created_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `, [crypto.randomUUID(), userId, resolved.householdId, id, accountId, -amountMinor, occurredOn, now]);
        await recalculateAccountBalance(userId, accountId);
      } else if (type === 'REFUND' || type === 'INCOME' || type === 'ADJUSTMENT') {
        await query(`
          INSERT INTO ledger_entries (id, user_id, household_id, transaction_id, account_id, signed_amount_minor, occurred_on, created_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `, [crypto.randomUUID(), userId, resolved.householdId, id, accountId, amountMinor, occurredOn, now]);
        await recalculateAccountBalance(userId, accountId);
      } else if (type === 'TRANSFER') {
        await query(`
          INSERT INTO ledger_entries (id, user_id, household_id, transaction_id, account_id, signed_amount_minor, occurred_on, created_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `, [crypto.randomUUID(), userId, resolved.householdId, id, accountId, -amountMinor, occurredOn, now]);
        await query(`
          INSERT INTO ledger_entries (id, user_id, household_id, transaction_id, account_id, signed_amount_minor, occurred_on, created_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `, [crypto.randomUUID(), userId, resolved.householdId, id, transferDestinationAccountId, amountMinor, occurredOn, now]);
        await recalculateAccountBalance(userId, accountId);
        await recalculateAccountBalance(userId, transferDestinationAccountId);
      }

      if (!resolved.householdId) {
        await query(`UPDATE users SET last_used_account_id = $1 WHERE id = $2`, [accountId, userId]);
      }
      if (categoryId) {
        const sf = scopeFilter(resolved, '', 2);
        await query(`
          UPDATE categories SET usage_count = usage_count + 1 WHERE id = $1 AND ${sf.sql}
        `, [categoryId, ...sf.params]);
      }

      const created = await getTransaction(userId, id, scope);
      await emitTransactionNotifications(userId, created, scope, {
        skipPartner: skipPartnerNotification,
        resolved,
        cat: verifiedCat,
      });
      return created;
    });
  }

  async function voidTransaction(userId, transactionId, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sfTx = scopeFilter(resolved, '', 4);
    const sfLe = scopeFilter(resolved, '', 3);
    return runInTransaction(async () => {
      const tx = await getTransaction(userId, transactionId, scope);
      if (tx.voidedAt) return tx;
      const now = new Date().toISOString();
      await query(`
        UPDATE transactions SET voided_at = $1, updated_at = $2 WHERE id = $3 AND ${sfTx.sql}
      `, [now, now, transactionId, ...sfTx.params]);
      await query(`
        UPDATE ledger_entries SET voided_at = $1 WHERE transaction_id = $2 AND ${sfLe.sql}
      `, [now, transactionId, ...sfLe.params]);

      await recalculateAccountBalance(userId, tx.accountId);
      if (tx.transferDestinationAccountId) {
        await recalculateAccountBalance(userId, tx.transferDestinationAccountId);
      }

      if (tx.linkedTransactionId) {
        const linked = await queryOne(`SELECT id, account_id, transfer_destination_account_id, voided_at FROM transactions WHERE id = $1`, [tx.linkedTransactionId]);
        if (linked && !linked.voided_at) {
          await query(`UPDATE transactions SET voided_at = $1, updated_at = $2 WHERE id = $3`, [now, now, linked.id]);
          await query(`UPDATE ledger_entries SET voided_at = $1 WHERE transaction_id = $2`, [now, linked.id]);
          await recalculateAccountBalance(userId, linked.account_id);
          if (linked.transfer_destination_account_id) {
            await recalculateAccountBalance(userId, linked.transfer_destination_account_id);
          }
        }
      }
      return getTransaction(userId, transactionId, scope);
    });
  }

  async function updateTransaction(userId, transactionId, { amountMinor, categoryId, occurredOn, note } = {}, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sfTx = scopeFilter(resolved, '', 7);
    const sfLe = scopeFilter(resolved, '', 4);
    return runInTransaction(async () => {
      const tx = await getTransaction(userId, transactionId, scope);
      if (tx.voidedAt) throw new Error('Cannot edit a voided transaction');
      if (tx.type === 'ADJUSTMENT') throw new Error('Cannot edit a balance adjustment transaction');

      const nextAmount = amountMinor !== undefined ? amountMinor : tx.amountMinor;
      assertPositiveIntegerMinor(nextAmount, 'amountMinor');

      let nextCategoryId = tx.categoryId;
      if (categoryId !== undefined) {
        if (tx.type === 'TRANSFER') {
          if (categoryId !== null) throw new Error('TRANSFER must not carry a categoryId');
          nextCategoryId = null;
        } else {
          if (!categoryId) throw new Error(`${tx.type} requires a categoryId`);
          const cat = await requireOwnedCategory(userId, categoryId, scope);
          const expectedKind = tx.type === 'INCOME' ? 'INCOME' : 'EXPENSE';
          if (cat.kind !== expectedKind) throw new Error(`${tx.type} must use a ${expectedKind} category (got ${cat.kind})`);
          nextCategoryId = categoryId;
        }
      }

      const nextOccurredOn = occurredOn !== undefined ? String(occurredOn) : tx.occurredOn;
      const nextNote = note !== undefined ? String(note) : tx.note;
      const now = new Date().toISOString();

      await query(`
        UPDATE transactions
        SET amount_minor = $1, category_id = $2, occurred_on = $3, note = $4, updated_at = $5
        WHERE id = $6 AND ${sfTx.sql}
      `, [nextAmount, nextCategoryId, nextOccurredOn, nextNote, now, transactionId, ...sfTx.params]);

      if (tx.type === 'EXPENSE') {
        await query(`
          UPDATE ledger_entries SET signed_amount_minor = $1, occurred_on = $2
          WHERE transaction_id = $3 AND ${sfLe.sql} AND account_id = $${sfLe.nextIdx} AND voided_at IS NULL
        `, [-nextAmount, nextOccurredOn, transactionId, ...sfLe.params, tx.accountId]);
        await recalculateAccountBalance(userId, tx.accountId);
      } else if (tx.type === 'REFUND' || tx.type === 'INCOME') {
        await query(`
          UPDATE ledger_entries SET signed_amount_minor = $1, occurred_on = $2
          WHERE transaction_id = $3 AND ${sfLe.sql} AND account_id = $${sfLe.nextIdx} AND voided_at IS NULL
        `, [nextAmount, nextOccurredOn, transactionId, ...sfLe.params, tx.accountId]);
        await recalculateAccountBalance(userId, tx.accountId);
      } else if (tx.type === 'TRANSFER') {
        await query(`
          UPDATE ledger_entries SET signed_amount_minor = $1, occurred_on = $2
          WHERE transaction_id = $3 AND ${sfLe.sql} AND account_id = $${sfLe.nextIdx} AND voided_at IS NULL
        `, [-nextAmount, nextOccurredOn, transactionId, ...sfLe.params, tx.accountId]);
        await query(`
          UPDATE ledger_entries SET signed_amount_minor = $1, occurred_on = $2
          WHERE transaction_id = $3 AND ${sfLe.sql} AND account_id = $${sfLe.nextIdx} AND voided_at IS NULL
        `, [nextAmount, nextOccurredOn, transactionId, ...sfLe.params, tx.transferDestinationAccountId]);
        await recalculateAccountBalance(userId, tx.accountId);
        await recalculateAccountBalance(userId, tx.transferDestinationAccountId);
      }

      return getTransaction(userId, transactionId, scope);
    });
  }

  async function reconcileAccountBalance(userId, accountId, actualBalanceMinor, occurredOn = new Date().toISOString().slice(0, 10), note = 'Balance Reconciliation', scope = 'personal') {
    assertSignedIntegerMinor(actualBalanceMinor, 'actualBalanceMinor');
    return runInTransaction(async () => {
      const acc = await getAccount(userId, accountId, scope);
      const deltaMinor = actualBalanceMinor - acc.cachedBalanceMinor;
      if (deltaMinor === 0) {
        return { adjusted: false, deltaMinor: 0, account: acc, transaction: null };
      }
      const tx = await recordTransaction(userId, {
        type: 'ADJUSTMENT',
        amountMinor: deltaMinor,
        accountId,
        occurredOn,
        note,
      }, scope);
      return {
        adjusted: true,
        deltaMinor,
        account: { ...acc, cachedBalanceMinor: actualBalanceMinor },
        transaction: tx,
      };
    });
  }

  async function verifyAccountIntegrity(userId, accountId, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    const acc = await getAccount(userId, accountId, scope);
    const row = await queryOne(`
      SELECT COALESCE(SUM(signed_amount_minor), 0) AS ledger_sum
      FROM ledger_entries
      WHERE ${sf.sql} AND account_id = $${sf.nextIdx} AND voided_at IS NULL
    `, [...sf.params, accountId]);

    const ledgerSumMinor = Number(row?.ledger_sum ?? 0);
    return {
      accountId: acc.id,
      cachedBalanceMinor: acc.cachedBalanceMinor,
      ledgerSumMinor,
      driftMinor: acc.cachedBalanceMinor - ledgerSumMinor,
      isValid: acc.cachedBalanceMinor === ledgerSumMinor,
    };
  }

  async function verifyAllAccountsIntegrity(userId, scope = 'personal', preloadedAccounts = null, preResolved = null) {
    const resolved = preResolved || await resolveScope(userId, scope);
    const sf = scopeFilter(resolved);
    const [accounts, sumRows] = await Promise.all([
      preloadedAccounts ? Promise.resolve(preloadedAccounts) : listAccounts(userId, scope),
      queryAll(`
        SELECT account_id, COALESCE(SUM(signed_amount_minor), 0) AS ledger_sum
        FROM ledger_entries
        WHERE ${sf.sql} AND voided_at IS NULL
        GROUP BY account_id
      `, sf.params),
    ]);
    const sumByAccountId = new Map(sumRows.map((r) => [r.account_id, Number(r.ledger_sum ?? 0)]));
    return accounts.map((acc) => {
      const ledgerSumMinor = sumByAccountId.get(acc.id) ?? 0;
      return {
        accountId: acc.id,
        cachedBalanceMinor: acc.cachedBalanceMinor,
        ledgerSumMinor,
        driftMinor: acc.cachedBalanceMinor - ledgerSumMinor,
        isValid: acc.cachedBalanceMinor === ledgerSumMinor,
      };
    });
  }

  async function getRecurringRule(userId, ruleId, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, 'r', 2);
    const row = await queryOne(`
      SELECT r.*, a.name AS account_name, c.name AS category_name
      FROM recurring_rules r
      JOIN accounts a ON a.id = r.account_id
      LEFT JOIN categories c ON c.id = r.category_id
      WHERE r.id = $1 AND ${sf.sql}
    `, [ruleId, ...sf.params]);
    if (!row) throw new Error(`Recurring rule not found or access denied for tenant ${userId}`);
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

  async function createRecurringRule(userId, {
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
    if (!VALID_FREQUENCIES.has(frequency)) throw new TypeError(`Invalid frequency: ${frequency}`);
    assertPositiveIntegerMinor(defaultAmountMinor, 'defaultAmountMinor');
    const resolved = await resolveScope(userId, scope);
    await requireOwnedAccount(userId, accountId, 'Account', scope);
    if (type === 'TRANSFER') {
      await requireOwnedAccount(userId, transferDestinationAccountId, 'Destination account', scope);
    } else if (categoryId) {
      await requireOwnedCategory(userId, categoryId, scope);
    }
    const now = new Date().toISOString();
    await query(`
      INSERT INTO recurring_rules (
        id, user_id, household_id, title, type, default_amount_minor, account_id,
        transfer_destination_account_id, category_id, frequency, next_due_date, is_active, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, TRUE, $12)
    `, [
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
      now,
    ]);

    return getRecurringRule(userId, id, scope);
  }

  async function postRecurringRule(userId, ruleId, overrides = {}, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, '', 3);
    return runInTransaction(async () => {
      const rule = await getRecurringRule(userId, ruleId, scope);
      const amountMinor = overrides.amountMinor !== undefined ? overrides.amountMinor : rule.defaultAmountMinor;
      const accountId = overrides.accountId || rule.accountId;
      const occurredOn = overrides.occurredOn || rule.nextDueDate;
      const note = overrides.note !== undefined ? overrides.note : `${rule.title} (1-Tap Recurring)`;

      const tx = await recordTransaction(userId, {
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
      await query(`
        UPDATE recurring_rules SET next_due_date = $1 WHERE id = $2 AND ${sf.sql}
      `, [updatedNextDue, rule.id, ...sf.params]);

      return {
        transaction: tx,
        rule: await getRecurringRule(userId, rule.id, scope),
      };
    });
  }

  async function skipRecurringRuleCycle(userId, ruleId, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, '', 3);
    const rule = await getRecurringRule(userId, ruleId, scope);
    const updatedNextDue = advanceDueDate(rule.nextDueDate, rule.frequency);
    await query(`
      UPDATE recurring_rules SET next_due_date = $1 WHERE id = $2 AND ${sf.sql}
    `, [updatedNextDue, rule.id, ...sf.params]);
    return getRecurringRule(userId, rule.id, scope);
  }

  async function updateRecurringRule(userId, ruleId, {
    title,
    defaultAmountMinor,
    accountId,
    categoryId,
    nextDueDate,
    isActive,
  } = {}, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, '', 8);
    const rule = await getRecurringRule(userId, ruleId, scope);
    const nextTitle = title !== undefined ? String(title).trim() : rule.title;
    if (!nextTitle) throw new TypeError('Recurring rule title cannot be empty');
    const nextAmount = defaultAmountMinor !== undefined ? defaultAmountMinor : rule.defaultAmountMinor;
    assertPositiveIntegerMinor(nextAmount, 'defaultAmountMinor');

    const nextAccountId = accountId !== undefined ? accountId : rule.accountId;
    await requireOwnedAccount(userId, nextAccountId, 'Account', scope);

    const nextCategoryId = categoryId !== undefined ? categoryId : rule.categoryId;
    if (nextCategoryId) await requireOwnedCategory(userId, nextCategoryId, scope);

    const nextDue = nextDueDate !== undefined ? String(nextDueDate) : rule.nextDueDate;
    const nextActive = isActive !== undefined ? Boolean(isActive) : rule.isActive;

    await query(`
      UPDATE recurring_rules
      SET title = $1, default_amount_minor = $2, account_id = $3, category_id = $4, next_due_date = $5, is_active = $6
      WHERE id = $7 AND ${sf.sql}
    `, [nextTitle, nextAmount, nextAccountId, nextCategoryId, nextDue, nextActive, ruleId, ...sf.params]);

    return getRecurringRule(userId, ruleId, scope);
  }

  async function getCycleDashboard(userId, referenceDateStr = new Date().toISOString().slice(0, 10), scope = 'personal', { user: preUser = null } = {}) {
    const [user, resolved] = await Promise.all([
      preUser ? Promise.resolve(preUser) : getUser(userId),
      resolveScope(userId, scope),
    ]);
    if (!user) throw new Error('User not found');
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
    const [csY, csM, csD] = cycleStart.split('-').map(Number);
    const prevRefDt = new Date(Date.UTC(csY, csM - 1, csD - 1));
    const { cycleStart: prevCycleStart, cycleEnd: prevCycleEnd } = getBudgetCycleWindow(
      prevRefDt.toISOString().slice(0, 10),
      cycleStartDay,
      cycleFrequency
    );

    const [
      household,
      accounts,
      periodRows,
      prevPeriodRows,
      allCategoryRows,
      recurringRows,
      txRows,
      hhMemberRows,
      hhMemberTxRows,
      savingsGoals,
    ] = await Promise.all([
      resolved.household ? Promise.resolve(resolved.household) : getUserHousehold(userId),
      listAccounts(userId, scope, resolved),
      queryAll(`
        SELECT type, category_id, COALESCE(SUM(amount_minor), 0) AS sum_minor
        FROM transactions
        WHERE ${sf.sql}
          AND voided_at IS NULL
          AND occurred_on >= $${sf.nextIdx}
          AND occurred_on <= $${sf.nextIdx + 1}
          AND type IN ('INCOME', 'EXPENSE', 'REFUND')
        GROUP BY type, category_id
      `, [...sf.params, cycleStart, cycleEnd]),
      queryAll(`
        SELECT type, category_id, COALESCE(SUM(amount_minor), 0) AS sum_minor
        FROM transactions
        WHERE ${sf.sql}
          AND voided_at IS NULL
          AND occurred_on >= $${sf.nextIdx}
          AND occurred_on <= $${sf.nextIdx + 1}
          AND type IN ('INCOME', 'EXPENSE', 'REFUND')
        GROUP BY type, category_id
      `, [...sf.params, prevCycleStart, prevCycleEnd]),
      queryAll(`
        SELECT * FROM categories WHERE ${sf.sql} ORDER BY sort_order ASC, usage_count DESC, name ASC
      `, sf.params),
      queryAll(`
        SELECT r.*, a.name AS account_name, c.name AS category_name
        FROM recurring_rules r
        JOIN accounts a ON a.id = r.account_id
        LEFT JOIN categories c ON c.id = r.category_id
        WHERE ${sfRule.sql} AND r.is_active = TRUE
        ORDER BY r.next_due_date ASC
      `, sfRule.params),
      queryAll(`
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
      `, sfTx.params),
      resolved.householdId
        ? queryAll(`
            SELECT hm.user_id, hm.role, u.display_name, u.email, u.avatar_color
            FROM household_members hm
            JOIN users u ON u.id = hm.user_id
            WHERE hm.household_id = $1
            ORDER BY hm.role DESC, hm.joined_at ASC
          `, [resolved.householdId])
        : Promise.resolve(null),
      resolved.householdId
        ? queryAll(`
            SELECT user_id, type, COALESCE(SUM(amount_minor), 0) AS sum_minor
            FROM transactions
            WHERE household_id = $1
              AND voided_at IS NULL
              AND occurred_on >= $2
              AND occurred_on <= $3
              AND type IN ('INCOME', 'EXPENSE', 'REFUND')
            GROUP BY user_id, type
          `, [resolved.householdId, cycleStart, cycleEnd])
        : Promise.resolve(null),
      listSavingsGoals(userId, scope, resolved),
    ]);

    let safeLiquidAssetsMinor = 0;
    let netLiquidityMinor = 0;
    let creditCardDebtMinor = 0;

    for (const acc of accounts) {
      netLiquidityMinor += acc.cachedBalanceMinor;
      if (acc.type === 'CREDIT_CARD') {
        if (acc.cachedBalanceMinor < 0) creditCardDebtMinor += Math.abs(acc.cachedBalanceMinor);
      } else if (acc.includeInSafeToSpend) {
        safeLiquidAssetsMinor += acc.cachedBalanceMinor;
      }
    }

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

    const rawCategories = allCategoryRows.filter((c) => !c.is_archived);
    const archivedCategories = allCategoryRows
      .filter((c) => c.is_archived)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((c) => ({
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
      if (c.kind === 'EXPENSE' && monthlyCapMinor !== null) totalMonthlyCapMinor += monthlyCapMinor;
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
        percentUsed: monthlyCapMinor && monthlyCapMinor > 0 ? Math.round((netSpentMinor / monthlyCapMinor) * 100) : 0,
      };
    });

    let unpaidRecurringMinor = 0;
    const dueRecurringRules = recurringRows.map((r) => {
      const amt = Number(r.default_amount_minor);
      const isDueInCycle = r.next_due_date <= cycleEnd;
      if (isDueInCycle && r.type === 'EXPENSE') unpaidRecurringMinor += amt;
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

    const expenseCategories = categories.filter((c) => c.kind === 'EXPENSE');
    const smartDefaultAccountId = (!resolved.householdId && user.lastUsedAccountId) || (accounts[0]?.id ?? null);
    const smartDefaultCategoryId = expenseCategories[0]?.id ?? null;
    const householdSummary = resolved.householdId && hhMemberRows && hhMemberTxRows
      ? buildHouseholdSummary(hhMemberRows, hhMemberTxRows)
      : null;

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
      savingsGoals,
      recentTransactions,
    };
  }

  async function listSavingsGoals(userId, scope = 'personal', preResolved = null) {
    const resolved = preResolved || await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, 'g');
    const rows = await queryAll(`
      SELECT g.*, a.name AS linked_account_name
      FROM savings_goals g
      LEFT JOIN accounts a ON a.id = g.linked_account_id
      WHERE ${sf.sql} AND g.is_archived = FALSE
      ORDER BY g.created_at ASC
    `, sf.params);
    return rows.map(formatGoalRow);
  }

  async function getSavingsGoal(userId, goalId, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, 'g', 2);
    const row = await queryOne(`
      SELECT g.*, a.name AS linked_account_name
      FROM savings_goals g
      LEFT JOIN accounts a ON a.id = g.linked_account_id
      WHERE g.id = $1 AND ${sf.sql}
    `, [goalId, ...sf.params]);
    if (!row) throw new Error(`Savings goal not found or access denied for tenant ${userId}`);
    return formatGoalRow(row);
  }

  async function createSavingsGoal(userId, {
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
    const resolved = await resolveScope(userId, scope);
    const cleanLinkedId = linkedAccountId ? String(linkedAccountId).trim() : null;
    if (cleanLinkedId) {
      await requireOwnedAccount(userId, cleanLinkedId, 'Linked account', scope);
    }
    const cleanDate = targetDate ? String(targetDate).trim() : null;
    const now = new Date().toISOString();
    await query(`
      INSERT INTO savings_goals (
        id, user_id, household_id, name, target_amount_minor, saved_amount_minor,
        linked_account_id, target_date, color, is_archived, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, FALSE, $10, $11)
    `, [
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
      now,
    ]);
    return getSavingsGoal(userId, id, scope);
  }

  async function updateSavingsGoal(userId, goalId, {
    name,
    targetAmountMinor,
    savedAmountMinor,
    linkedAccountId,
    targetDate,
    color,
    isArchived,
  } = {}, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, '', 10);
    const goal = await getSavingsGoal(userId, goalId, scope);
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
        await requireOwnedAccount(userId, nextLinkedId, 'Linked account', scope);
      }
    }
    const nextTargetDate = targetDate !== undefined ? (targetDate ? String(targetDate).trim() : null) : goal.targetDate;
    const nextColor = color !== undefined && color ? String(color).trim() : goal.color;
    const nextArchived = isArchived !== undefined ? Boolean(isArchived) : goal.isArchived;
    const now = new Date().toISOString();

    await query(`
      UPDATE savings_goals
      SET name = $1, target_amount_minor = $2, saved_amount_minor = $3,
          linked_account_id = $4, target_date = $5, color = $6, is_archived = $7, updated_at = $8
      WHERE id = $9 AND ${sf.sql}
    `, [
      nextName,
      nextTarget,
      nextSaved,
      nextLinkedId,
      nextTargetDate,
      nextColor,
      nextArchived,
      now,
      goalId,
      ...sf.params,
    ]);
    return getSavingsGoal(userId, goalId, scope);
  }

  async function contributeToSavingsGoal(userId, goalId, {
    amountMinor,
    sourceAccountId = null,
    occurredOn = new Date().toISOString().slice(0, 10),
    note = '',
  }, scope = 'personal') {
    assertPositiveIntegerMinor(amountMinor, 'amountMinor');
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, '', 4);
    return runInTransaction(async () => {
      const goal = await getSavingsGoal(userId, goalId, scope);
      let tx = null;
      if (sourceAccountId) {
        if (!goal.linkedAccountId) {
          throw new Error('Link a destination account to this goal before transferring funds');
        }
        if (sourceAccountId === goal.linkedAccountId) {
          throw new Error('Source and destination goal accounts must be different');
        }
        tx = await recordTransaction(userId, {
          type: 'TRANSFER',
          amountMinor,
          accountId: sourceAccountId,
          transferDestinationAccountId: goal.linkedAccountId,
          occurredOn,
          note: String(note || '').trim() || `Goal: ${goal.name}`,
        }, scope);
      }
      const now = new Date().toISOString();
      await query(`
        UPDATE savings_goals
        SET saved_amount_minor = saved_amount_minor + $1, updated_at = $2
        WHERE id = $3 AND ${sf.sql}
      `, [amountMinor, now, goalId, ...sf.params]);
      return {
        goal: await getSavingsGoal(userId, goalId, scope),
        transaction: tx,
      };
    });
  }

  async function getSpendingInsights(
    userId,
    referenceDateStr = new Date().toISOString().slice(0, 10),
    scope = 'personal',
    { cycles = 6, user: preUser = null } = {}
  ) {
    const [user, resolved] = await Promise.all([
      preUser ? Promise.resolve(preUser) : getUser(userId),
      resolveScope(userId, scope),
    ]);
    if (!user) throw new Error('User not found');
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

    const [txRows, categories, accounts] = await Promise.all([
      queryAll(`
        SELECT id, occurred_on, type, category_id, account_id, amount_minor, note
        FROM transactions
        WHERE ${sf.sql}
          AND voided_at IS NULL
          AND occurred_on >= $${sf.nextIdx}
          AND occurred_on <= $${sf.nextIdx + 1}
          AND type IN ('INCOME', 'EXPENSE', 'REFUND')
      `, [...sf.params, earliestStart, latestEnd]),
      queryAll(`
        SELECT id, name, color
        FROM categories
        WHERE ${sf.sql} AND kind = 'EXPENSE'
      `, sf.params),
      queryAll(`
        SELECT id, name, type
        FROM accounts
        WHERE ${sf.sql}
      `, sf.params),
    ]);

    return {
      scope: resolved.scope,
      cycleFrequency,
      ...buildSpendingInsights({ windows, txRows, categories, accounts, referenceDateStr }),
    };
  }

  async function listTransactions(userId, { limit = 30, offset = 0, type = 'ALL', search = '', scope = 'personal' } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, 't');
    const whereClauses = [sf.sql];
    const params = [...sf.params];
    let pIdx = sf.nextIdx;

    if (type === 'EXPENSE') {
      whereClauses.push(`t.type IN ('EXPENSE', 'REFUND')`);
    } else if (type === 'INCOME' || type === 'TRANSFER') {
      whereClauses.push(`t.type = $${pIdx++}`);
      params.push(type);
    }

    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      const pattern = `%${trimmedSearch.toLowerCase()}%`;
      whereClauses.push(`(
        LOWER(COALESCE(t.note, '')) LIKE $${pIdx}
        OR LOWER(COALESCE(c.name, '')) LIKE $${pIdx + 1}
        OR LOWER(COALESCE(a.name, '')) LIKE $${pIdx + 2}
        OR LOWER(COALESCE(da.name, '')) LIKE $${pIdx + 3}
      )`);
      params.push(pattern, pattern, pattern, pattern);
      pIdx += 4;
    }

    const whereSql = whereClauses.join(' AND ');
    const countRow = await queryOne(`
      SELECT COUNT(*) AS total
      FROM transactions t
      JOIN accounts a ON a.id = t.account_id
      LEFT JOIN accounts da ON da.id = t.transfer_destination_account_id
      LEFT JOIN categories c ON c.id = t.category_id
      WHERE ${whereSql}
    `, params);

    const totalCount = Number(countRow?.total ?? 0);

    const rows = await queryAll(`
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
      LIMIT $${pIdx} OFFSET $${pIdx + 1}
    `, [...params, safeLimit, safeOffset]);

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

  async function exportLedgerCsv(userId, scope = 'personal') {
    const resolved = await resolveScope(userId, scope);
    const sf = scopeFilter(resolved, 'le');
    const rows = await queryAll(`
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
    `, sf.params);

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
    isAsync: true,
    pool,
    init,
    healthCheck,
    createUser,
    registerUser,
    authenticateUser,
    createSession,
    getSessionByToken,
    getSessionAndUser,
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
    verifyAllAccountsIntegrity,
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
