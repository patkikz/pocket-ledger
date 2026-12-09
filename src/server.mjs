import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createLedgerDb } from './ledger.mjs';
import { createPostgresLedger } from './ledger-pg.mjs';
import { seedDefaultTenants } from './seed.mjs';
import { createRateLimiter, getClientIp } from './rate-limit.mjs';
import { createMailer } from './mailer.mjs';
import { createPushService } from './push.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const SESSION_COOKIE_NAME = 'pl_session';
const SESSION_MAX_AGE_SECONDS = 2592000; // 30 days
const DEMO_EMAILS = new Set([
  'patrick@pocketledger.app',
  'alex.isolated@pocketledger.app',
]);

function parseCookies(req) {
  const header = req.headers?.cookie;
  if (!header || typeof header !== 'string') {
    return {};
  }
  const cookies = {};
  for (const part of header.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const name = part.slice(0, eqIdx).trim();
    if (!name) continue;
    const rawVal = part.slice(eqIdx + 1).trim();
    try {
      cookies[name] = decodeURIComponent(rawVal);
    } catch {
      cookies[name] = rawVal;
    }
  }
  return cookies;
}

function isSecureRequest(req) {
  const forwardedProto = String(req.headers?.['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return forwardedProto === 'https' || Boolean(req.socket?.encrypted);
}

function buildSessionCookie(rawToken, req, maxAgeSeconds = SESSION_MAX_AGE_SECONDS) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken || '')}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isSecureRequest(req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.json', '.svg']);
const staticAssetCache = new Map();

function acceptsGzip(req) {
  const enc = req?.headers?.['accept-encoding'];
  return typeof enc === 'string' && /\bgzip\b/i.test(enc);
}

function getStaticAsset(filePath) {
  const stat = fs.statSync(filePath);
  const cached = staticAssetCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    return cached;
  }
  const raw = fs.readFileSync(filePath);
  const ext = path.extname(filePath);
  const gz = COMPRESSIBLE_EXTS.has(ext) && raw.length >= 1024 ? zlib.gzipSync(raw) : null;
  const etag = `"${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`;
  const entry = { mtimeMs: stat.mtimeMs, raw, gz, etag, ext };
  staticAssetCache.set(filePath, entry);
  return entry;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const jsonBuf = Buffer.from(JSON.stringify(payload));
  if (jsonBuf.length >= 1024 && acceptsGzip(res._req)) {
    const gz = zlib.gzipSync(jsonBuf);
    res.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8',
      'content-encoding': 'gzip',
      vary: 'Accept-Encoding',
      ...extraHeaders,
    });
    return res.end(gz);
  }
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  res.end(jsonBuf);
}

export function createAppHandler({
  dbPath,
  databaseUrl = process.env.DATABASE_URL,
  disableDemo = process.env.DISABLE_DEMO === '1',
  mailer = createMailer(),
  pushService = createPushService(),
} = {}) {
  const usePostgres = !dbPath && Boolean(databaseUrl);
  const resolvedDbPath = dbPath || process.env.DB_PATH || path.join(__dirname, '..', 'pocket-ledger.sqlite');
  const ledger = usePostgres
    ? createPostgresLedger(databaseUrl)
    : createLedgerDb(resolvedDbPath);

  let demoUserId = null;
  let secondUserId = null;
  let personalUserId = null;
  let readyPromise = null;

  async function ensureReady() {
    if (!readyPromise) {
      readyPromise = (async () => {
        if (ledger.init) {
          await ledger.init();
        }
        const seeded = await seedDefaultTenants(ledger, { disableDemo });
        demoUserId = seeded.demoUserId;
        secondUserId = seeded.secondUserId;
        personalUserId = seeded.personalUserId;
      })();
    }
    return readyPromise;
  }

  // Eagerly seed synchronous SQLite immediately so tests inspecting demoUserId synchronously work
  if (!ledger.isAsync) {
    const seeded = seedDefaultTenants(ledger, { disableDemo });
    demoUserId = seeded.demoUserId;
    secondUserId = seeded.secondUserId;
    personalUserId = seeded.personalUserId;
    readyPromise = Promise.resolve();
  }

  const demoEnabled = !disableDemo;
  const sseClients = new Map();
  const loginLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 5 });
  const loginIpLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 20 });
  const registerLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 10 });
  const pinLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 5 });
  const passwordChangeLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 5 });
  const forgotPasswordIpLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 10 });
  const forgotPasswordEmailLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 3 });
  const resetPasswordLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 10 });
  const verifyEmailIpLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 15 });
  const verifyEmailKeyLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 5 });
  const resendVerificationLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 3 });

  function getAppBaseUrl(req) {
    const configured = process.env.APP_BASE_URL ? String(process.env.APP_BASE_URL).trim() : '';
    if (configured) return configured.replace(/\/+$/, '');
    const protoHeader = req.headers?.['x-forwarded-proto'];
    const proto = typeof protoHeader === 'string' && protoHeader.trim()
      ? protoHeader.split(',')[0].trim()
      : 'http';
    const hostHeader = req.headers?.['x-forwarded-host'] || req.headers?.host || 'localhost:3000';
    const host = String(hostHeader).split(',')[0].trim();
    return `${proto}://${host}`;
  }

  function formatRetryDuration(retryAfterSeconds) {
    const total = Math.max(1, Math.ceil(retryAfterSeconds));
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    if (mins === 0) return `${secs}s`;
    if (secs === 0) return `${mins}m`;
    return `${mins}m ${secs}s`;
  }

  function notifyUser(userId, reason = 'mutation', extra = {}) {
    const clients = sseClients.get(userId);
    if (!clients || clients.size === 0) return;
    const frame = `event: ledger_updated\ndata: ${JSON.stringify({ reason, ts: Date.now(), ...extra })}\n\n`;
    for (const clientRes of clients) {
      try {
        clientRes.write(frame);
      } catch {
        clients.delete(clientRes);
      }
    }
  }

  function getRequestScope(url) {
    return url.searchParams.get('scope') === 'household' ? 'household' : 'personal';
  }

  async function notifyScope(userId, reason, scope = 'personal') {
    if (scope === 'household') {
      const hh = await ledger.getUserHousehold(userId);
      if (hh) {
        const memberIds = await ledger.listHouseholdMemberIds(hh.id);
        for (const memberId of memberIds) {
          notifyUser(memberId, reason, { scope: 'household' });
        }
        return;
      }
    }
    notifyUser(userId, reason, { scope: 'personal' });
  }

  async function pushLatestToPeers(actorUserId) {
    try {
      const hh = await ledger.getUserHousehold(actorUserId);
      if (!hh) return;
      const memberIds = await ledger.listHouseholdMemberIds(hh.id);
      for (const memberId of memberIds) {
        if (memberId === actorUserId) continue;
        const { items } = await ledger.listNotifications(memberId, { limit: 1 });
        const latest = items?.[0];
        if (latest && !latest.isRead) {
          await pushService.sendToUser(ledger, memberId, {
            title: latest.title,
            body: latest.body,
            url: '/',
            tag: `pl-${latest.kind.toLowerCase()}`,
          });
        }
      }
    } catch {
      // Never block HTTP mutation on push delivery failures
    }
  }

  const heartbeatTimer = setInterval(() => {
    for (const clients of sseClients.values()) {
      for (const clientRes of clients) {
        try {
          clientRes.write(': ping\n\n');
        } catch {
          clients.delete(clientRes);
        }
      }
    }
  }, 25000);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  const lastDueBillCheckByUser = new Map();

  async function resolveAuthSession(rawToken) {
    if (!rawToken) return { session: null, user: null };
    if (ledger.getSessionAndUser) {
      const result = await ledger.getSessionAndUser(rawToken);
      return result || { session: null, user: null };
    }
    const session = await ledger.getSessionByToken(rawToken);
    const user = session ? await ledger.getUser(session.userId) : null;
    return { session, user };
  }

  const handler = async (req, res) => {
    res._req = req;
    try {
      await ensureReady();
      const url = new URL(req.url, 'http://localhost');
      const cookies = parseCookies(req);
      const rawToken = cookies[SESSION_COOKIE_NAME] || null;

      if (req.method === 'GET' && url.pathname === '/api/health') {
        try {
          if (ledger.healthCheck) {
            await ledger.healthCheck();
          } else {
            ledger.db.prepare('SELECT 1 AS ok').get();
          }
          return sendJson(res, 200, { ok: true, status: 'healthy' });
        } catch (err) {
          return sendJson(res, 503, { ok: false, status: 'unhealthy', error: err.message });
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/register') {
        const clientIp = getClientIp(req);
        const regCheck = registerLimiter.check(clientIp);
        if (!regCheck.allowed) {
          return sendJson(
            res,
            429,
            {
              error: `Too many registration attempts. Please try again in ${formatRetryDuration(regCheck.retryAfterSeconds)}.`,
              retryAfterSeconds: regCheck.retryAfterSeconds,
            },
            { 'retry-after': String(regCheck.retryAfterSeconds) }
          );
        }
        registerLimiter.recordFailure(clientIp);
        const body = await readJsonBody(req);
        let user;
        try {
          user = await ledger.registerUser({
            email: body.email,
            password: body.password,
            ...(body.homeCurrencyCode !== undefined ? { homeCurrencyCode: body.homeCurrencyCode } : {}),
            ...(body.budgetCycleStartDay !== undefined ? { budgetCycleStartDay: body.budgetCycleStartDay } : {}),
          });
        } catch (err) {
          const status = err.statusCode || (err.code === 'DUPLICATE_EMAIL' ? 409 : 400);
          return sendJson(res, status, { error: err.message || 'Registration failed' });
        }
        const otp = await ledger.createEmailVerificationCode(user.email, { ttlMinutes: 15 });
        if (otp?.code) {
          try {
            await mailer.sendEmailVerificationCode({
              to: otp.email,
              code: otp.code,
              expiresMinutes: 15,
            });
          } catch (mailErr) {
            console.error('[PocketLedger] Failed to send verification email:', mailErr);
            return sendJson(res, 502, {
              error: 'Account created, but we could not send the verification email. Please try Resend Code.',
              requiresVerification: true,
              email: user.email,
            });
          }
        }
        return sendJson(res, 201, {
          requiresVerification: true,
          email: user.email,
          message: 'We sent a 6-digit verification code to your email.',
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/verify-email') {
        const clientIp = getClientIp(req);
        const ipCheck = verifyEmailIpLimiter.check(clientIp);
        if (!ipCheck.allowed) {
          return sendJson(
            res,
            429,
            {
              error: `Too many verification attempts. Please try again in ${formatRetryDuration(ipCheck.retryAfterSeconds)}.`,
              retryAfterSeconds: ipCheck.retryAfterSeconds,
            },
            { 'retry-after': String(ipCheck.retryAfterSeconds) }
          );
        }
        const body = await readJsonBody(req);
        const normalizedEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const verifyKey = `${clientIp}:${normalizedEmail}`;
        const keyCheck = verifyEmailKeyLimiter.check(verifyKey);
        if (!keyCheck.allowed) {
          return sendJson(
            res,
            429,
            {
              error: `Too many verification attempts. Please try again in ${formatRetryDuration(keyCheck.retryAfterSeconds)}.`,
              retryAfterSeconds: keyCheck.retryAfterSeconds,
            },
            { 'retry-after': String(keyCheck.retryAfterSeconds) }
          );
        }

        let user;
        try {
          user = await ledger.verifyEmailCode({ email: body.email, code: body.code });
        } catch (err) {
          verifyEmailIpLimiter.recordFailure(clientIp);
          verifyEmailKeyLimiter.recordFailure(verifyKey);
          return sendJson(res, err.statusCode || 400, { error: err.message || 'Verification failed' });
        }

        verifyEmailKeyLimiter.reset(verifyKey);
        const { rawToken: sessionToken } = await ledger.createSession(user.id);
        return sendJson(res, 200, { user }, { 'set-cookie': buildSessionCookie(sessionToken, req) });
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/resend-verification') {
        const clientIp = getClientIp(req);
        const body = await readJsonBody(req);
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return sendJson(res, 400, { error: 'Please enter a valid email address.' });
        }
        const resendKey = `${clientIp}:${email}`;
        const resendCheck = resendVerificationLimiter.check(resendKey);
        if (!resendCheck.allowed) {
          return sendJson(
            res,
            429,
            {
              error: `Please wait ${formatRetryDuration(resendCheck.retryAfterSeconds)} before requesting another code.`,
              retryAfterSeconds: resendCheck.retryAfterSeconds,
            },
            { 'retry-after': String(resendCheck.retryAfterSeconds) }
          );
        }
        resendVerificationLimiter.recordFailure(resendKey);

        const otp = await ledger.createEmailVerificationCode(email, { ttlMinutes: 15 });
        if (otp?.code) {
          try {
            await mailer.sendEmailVerificationCode({
              to: otp.email,
              code: otp.code,
              expiresMinutes: 15,
            });
          } catch (mailErr) {
            console.error('[PocketLedger] Failed to resend verification email:', mailErr);
            return sendJson(res, 502, { error: 'Unable to send verification email right now. Please try again shortly.' });
          }
        }
        return sendJson(res, 200, {
          ok: true,
          message: 'If an unverified account exists for that email, a new code has been sent.',
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/login') {
        const clientIp = getClientIp(req);
        const ipCheck = loginIpLimiter.check(clientIp);
        if (!ipCheck.allowed) {
          return sendJson(
            res,
            429,
            {
              error: `Too many login attempts. Please try again in ${formatRetryDuration(ipCheck.retryAfterSeconds)}.`,
              retryAfterSeconds: ipCheck.retryAfterSeconds,
            },
            { 'retry-after': String(ipCheck.retryAfterSeconds) }
          );
        }
        const body = await readJsonBody(req);
        const normalizedEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const loginKey = `${clientIp}:${normalizedEmail}`;
        const keyCheck = loginLimiter.check(loginKey);
        if (!keyCheck.allowed) {
          return sendJson(
            res,
            429,
            {
              error: `Too many failed login attempts. Please try again in ${formatRetryDuration(keyCheck.retryAfterSeconds)}.`,
              retryAfterSeconds: keyCheck.retryAfterSeconds,
            },
            { 'retry-after': String(keyCheck.retryAfterSeconds) }
          );
        }
        if (disableDemo && DEMO_EMAILS.has(normalizedEmail)) {
          return sendJson(res, 403, { error: 'Demo accounts are disabled' });
        }
        let user;
        try {
          user = await ledger.authenticateUser({
            email: body.email,
            password: body.password,
          });
        } catch (err) {
          if (err.code === 'EMAIL_NOT_VERIFIED') {
            const resendKey = `${clientIp}:${normalizedEmail}`;
            let codeSent = false;
            if (resendVerificationLimiter.check(resendKey).allowed) {
              resendVerificationLimiter.recordFailure(resendKey);
              const otp = await ledger.createEmailVerificationCode(normalizedEmail, { ttlMinutes: 15 });
              if (otp?.code) {
                try {
                  await mailer.sendEmailVerificationCode({
                    to: otp.email,
                    code: otp.code,
                    expiresMinutes: 15,
                  });
                  codeSent = true;
                } catch (mailErr) {
                  console.error('[PocketLedger] Failed to send verification email on login:', mailErr);
                }
              }
            }
            return sendJson(res, 403, {
              error: codeSent
                ? 'Please confirm your email address. We sent a fresh 6-digit code to your inbox.'
                : err.message,
              code: 'EMAIL_NOT_VERIFIED',
              email: normalizedEmail,
              codeSent,
            });
          }
          throw err;
        }
        if (!user) {
          loginLimiter.recordFailure(loginKey);
          loginIpLimiter.recordFailure(clientIp);
          return sendJson(res, 401, { error: 'Invalid email or password' });
        }
        loginLimiter.reset(loginKey);
        const { rawToken: sessionToken } = await ledger.createSession(user.id);
        return sendJson(res, 200, { user }, { 'set-cookie': buildSessionCookie(sessionToken, req) });
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
        if (rawToken) {
          await ledger.deleteSessionByToken(rawToken);
        }
        return sendJson(res, 200, { ok: true }, { 'set-cookie': buildSessionCookie('', req, 0) });
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/forgot-password') {
        const clientIp = getClientIp(req);
        const ipCheck = forgotPasswordIpLimiter.check(clientIp);
        if (!ipCheck.allowed) {
          return sendJson(
            res,
            429,
            {
              error: `Too many password reset requests. Please try again in ${formatRetryDuration(ipCheck.retryAfterSeconds)}.`,
              retryAfterSeconds: ipCheck.retryAfterSeconds,
            },
            { 'retry-after': String(ipCheck.retryAfterSeconds) }
          );
        }

        const body = await readJsonBody(req);
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return sendJson(res, 400, { error: 'Please enter a valid email address.' });
        }

        const emailKey = `${clientIp}:${email}`;
        const emailCheck = forgotPasswordEmailLimiter.check(emailKey);
        if (!emailCheck.allowed) {
          return sendJson(
            res,
            429,
            {
              error: `Too many reset requests for this email. Please try again in ${formatRetryDuration(emailCheck.retryAfterSeconds)}.`,
              retryAfterSeconds: emailCheck.retryAfterSeconds,
            },
            { 'retry-after': String(emailCheck.retryAfterSeconds) }
          );
        }

        forgotPasswordIpLimiter.recordFailure(clientIp);
        forgotPasswordEmailLimiter.recordFailure(emailKey);

        const created = await ledger.createPasswordResetToken(email, { ttlMinutes: 30 });
        if (created?.rawToken) {
          const resetUrl = `${getAppBaseUrl(req)}/?resetToken=${encodeURIComponent(created.rawToken)}`;
          try {
            await mailer.sendPasswordResetEmail({
              to: created.email,
              resetUrl,
              expiresMinutes: 30,
            });
          } catch (mailErr) {
            console.error('[PocketLedger] Failed to send password reset email:', mailErr);
            return sendJson(res, 502, { error: 'Unable to send reset email right now. Please try again shortly.' });
          }
        }

        return sendJson(res, 200, {
          ok: true,
          message: 'If an account exists for that email, a password reset link has been sent.',
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/reset-password') {
        const clientIp = getClientIp(req);
        const resetCheck = resetPasswordLimiter.check(clientIp);
        if (!resetCheck.allowed) {
          return sendJson(
            res,
            429,
            {
              error: `Too many password reset attempts. Please try again in ${formatRetryDuration(resetCheck.retryAfterSeconds)}.`,
              retryAfterSeconds: resetCheck.retryAfterSeconds,
            },
            { 'retry-after': String(resetCheck.retryAfterSeconds) }
          );
        }
        resetPasswordLimiter.recordFailure(clientIp);

        const body = await readJsonBody(req);
        try {
          await ledger.consumePasswordResetToken({
            token: body.token,
            newPassword: body.newPassword,
          });
        } catch (err) {
          const status = err.statusCode || 400;
          return sendJson(res, status, { error: err.message || 'Reset link is invalid or expired' });
        }

        return sendJson(
          res,
          200,
          { ok: true, message: 'Password updated. Please sign in with your new password.' },
          { 'set-cookie': buildSessionCookie('', req, 0) }
        );
      }

      if (req.method === 'GET' && url.pathname === '/api/auth/me') {
        const { session, user } = await resolveAuthSession(rawToken);
        if (!session || !user) {
          return sendJson(res, 200, { authenticated: false, user: null, demoEnabled });
        }
        const shouldRenew = Date.parse(session.expiresAt) - Date.now() < 15 * 24 * 60 * 60 * 1000;
        const renewal = shouldRenew ? await ledger.renewSessionIfNeeded(session.id) : null;
        const extraHeaders = renewal?.renewed ? { 'set-cookie': buildSessionCookie(rawToken, req) } : {};
        return sendJson(res, 200, { authenticated: true, user, demoEnabled }, extraHeaders);
      }

      if (url.pathname.startsWith('/api/')) {
        const { session, user } = await resolveAuthSession(rawToken);
        if (!session || !user) {
          return sendJson(res, 401, { error: 'Authentication required' });
        }
        const userId = session.userId;
        const shouldRenew = Date.parse(session.expiresAt) - Date.now() < 15 * 24 * 60 * 60 * 1000;
        const renewal = shouldRenew ? await ledger.renewSessionIfNeeded(session.id) : null;
        const authHeaders = renewal?.renewed ? { 'set-cookie': buildSessionCookie(rawToken, req) } : {};
        const replyJson = (statusCode, payload) => sendJson(res, statusCode, payload, authHeaders);

        if (req.method === 'GET' && url.pathname === '/api/events') {
          req.setTimeout?.(0);
          res.setTimeout?.(0);
          req.socket?.setKeepAlive?.(true);
          req.socket?.setNoDelay?.(true);
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            ...authHeaders,
          });
          res.flushHeaders?.();
          res.write(': connected\n\n');
          if (!sseClients.has(userId)) {
            sseClients.set(userId, new Set());
          }
          const userStreams = sseClients.get(userId);
          userStreams.add(res);
          req.on('close', () => {
            userStreams.delete(res);
            if (userStreams.size === 0) {
              sseClients.delete(userId);
            }
          });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/dashboard') {
          const scope = getRequestScope(url);
          const refDate = url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
          const dash = await ledger.getCycleDashboard(userId, refDate, scope, { user });
          const integrityAudits = ledger.verifyAllAccountsIntegrity
            ? await ledger.verifyAllAccountsIntegrity(userId, scope, dash.accounts)
            : await Promise.all(
                dash.accounts.map((a) => ledger.verifyAccountIntegrity(userId, a.id, scope))
              );
          return replyJson(200, {
            ...dash,
            integrityAudits,
          });
        }

        if (req.method === 'GET' && url.pathname === '/api/insights') {
          const scope = getRequestScope(url);
          const refDate = url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
          const cycles = Number(url.searchParams.get('cycles') || 6);
          const insights = await ledger.getSpendingInsights(userId, refDate, scope, { cycles, user });
          return replyJson(200, insights);
        }

        if (req.method === 'GET' && url.pathname === '/api/transactions') {
          const scope = getRequestScope(url);
          const limit = Number(url.searchParams.get('limit') || 30);
          const offset = Number(url.searchParams.get('offset') || 0);
          const type = url.searchParams.get('type') || 'ALL';
          const search = url.searchParams.get('q') || '';
          const result = await ledger.listTransactions(userId, { limit, offset, type, search, scope });
          return replyJson(200, result);
        }

        if (req.method === 'POST' && url.pathname === '/api/transactions') {
          const scope = getRequestScope(url);
          const body = await readJsonBody(req);
          const tx = await ledger.recordTransaction(userId, {
            type: body.type,
            amountMinor: Number(body.amountMinor),
            accountId: body.accountId,
            transferDestinationAccountId: body.transferDestinationAccountId || null,
            categoryId: body.categoryId || null,
            occurredOn: body.occurredOn || new Date().toISOString().slice(0, 10),
            note: body.note || '',
          }, scope);

          const dash = await ledger.getCycleDashboard(userId, tx.occurredOn, scope, { user });
          const catSummary = dash.categories.find((c) => c.id === tx.categoryId);
          void notifyScope(userId, 'transaction_created', scope).catch(() => {});
          if (scope === 'household') void pushLatestToPeers(userId);
          return replyJson(201, {
            transaction: tx,
            categoryRemainingCapMinor: catSummary ? catSummary.remainingCapMinor : null,
            dashboard: dash,
          });
        }

        const txPatchMatch = url.pathname.match(/^\/api\/transactions\/([^/]+)$/);
        if (req.method === 'PATCH' && txPatchMatch) {
          const scope = getRequestScope(url);
          const txId = txPatchMatch[1];
          const body = await readJsonBody(req);
          try {
            const updated = await ledger.updateTransaction(userId, txId, {
              amountMinor: body.amountMinor !== undefined ? Number(body.amountMinor) : undefined,
              categoryId: body.categoryId !== undefined ? body.categoryId : undefined,
              occurredOn: body.occurredOn !== undefined ? body.occurredOn : undefined,
              note: body.note !== undefined ? body.note : undefined,
            }, scope);
            await notifyScope(userId, 'transaction_updated', scope);
            return replyJson(200, { transaction: updated });
          } catch (err) {
            const status = /access denied|not found/i.test(err.message) ? 403 : 400;
            return replyJson(status, { error: err.message });
          }
        }

        const accPatchMatch = url.pathname.match(/^\/api\/accounts\/([^/]+)$/);
        if (req.method === 'PATCH' && accPatchMatch) {
          const scope = getRequestScope(url);
          const accountId = accPatchMatch[1];
          const body = await readJsonBody(req);
          try {
            const account = await ledger.updateAccount(userId, accountId, {
              name: body.name,
              includeInSafeToSpend: body.includeInSafeToSpend,
              isArchived: body.isArchived,
            }, scope);
            await notifyScope(userId, 'account_updated', scope);
            return replyJson(200, { account });
          } catch (err) {
            const status = /access denied|not found/i.test(err.message) ? 403 : 400;
            return replyJson(status, { error: err.message });
          }
        }

        if (req.method === 'PATCH' && url.pathname === '/api/categories/reorder') {
          const scope = getRequestScope(url);
          const body = await readJsonBody(req);
          try {
            const categories = await ledger.reorderCategories(userId, body.orderedIds, scope);
            await notifyScope(userId, 'category_updated', scope);
            return replyJson(200, { categories });
          } catch (err) {
            const status = /access denied|not found/i.test(err.message) ? 403 : 400;
            return replyJson(status, { error: err.message });
          }
        }

        const catPatchMatch = url.pathname.match(/^\/api\/categories\/([^/]+)$/);
        if (req.method === 'PATCH' && catPatchMatch) {
          const scope = getRequestScope(url);
          const categoryId = catPatchMatch[1];
          const body = await readJsonBody(req);
          try {
            const category = await ledger.updateCategory(userId, categoryId, {
              name: body.name,
              monthlyCapMinor: body.monthlyCapMinor !== undefined
                ? (body.monthlyCapMinor !== null ? Number(body.monthlyCapMinor) : null)
                : undefined,
              color: body.color,
              isArchived: body.isArchived,
              sortOrder: body.sortOrder,
            }, scope);
            await notifyScope(userId, 'category_updated', scope);
            return replyJson(200, { category });
          } catch (err) {
            const status = /access denied|not found/i.test(err.message) ? 403 : 400;
            return replyJson(status, { error: err.message });
          }
        }
        if (req.method === 'DELETE' && catPatchMatch) {
          const scope = getRequestScope(url);
          const categoryId = catPatchMatch[1];
          try {
            const category = await ledger.updateCategory(userId, categoryId, { isArchived: true }, scope);
            await notifyScope(userId, 'category_updated', scope);
            return replyJson(200, { category });
          } catch (err) {
            const status = /access denied|not found/i.test(err.message) ? 403 : 400;
            return replyJson(status, { error: err.message });
          }
        }

        const recurringPatchMatch = url.pathname.match(/^\/api\/recurring\/([^/]+)$/);
        if (req.method === 'PATCH' && recurringPatchMatch) {
          const scope = getRequestScope(url);
          const ruleId = recurringPatchMatch[1];
          const body = await readJsonBody(req);
          try {
            const rule = await ledger.updateRecurringRule(userId, ruleId, {
              title: body.title,
              defaultAmountMinor: body.defaultAmountMinor !== undefined ? Number(body.defaultAmountMinor) : undefined,
              accountId: body.accountId,
              categoryId: body.categoryId,
              nextDueDate: body.nextDueDate,
              isActive: body.isActive,
            }, scope);
            lastDueBillCheckByUser.clear();
            await notifyScope(userId, 'recurring_updated', scope);
            return replyJson(200, { rule });
          } catch (err) {
            const status = /access denied|not found/i.test(err.message) ? 403 : 400;
            return replyJson(status, { error: err.message });
          }
        }

        const voidMatch = url.pathname.match(/^\/api\/transactions\/([^/]+)\/void$/);
        if (req.method === 'POST' && voidMatch) {
          const scope = getRequestScope(url);
          const txId = voidMatch[1];
          try {
            const voided = await ledger.voidTransaction(userId, txId, scope);
            if (voided.linkedTransactionId) {
              await notifyScope(userId, 'transaction_voided', 'personal');
              await notifyScope(userId, 'transaction_voided', 'household');
            } else {
              await notifyScope(userId, 'transaction_voided', scope);
            }
            return replyJson(200, { transaction: voided });
          } catch (err) {
            return replyJson(403, { error: err.message });
          }
        }

        const recurringPostMatch = url.pathname.match(/^\/api\/recurring\/([^/]+)\/post$/);
        if (req.method === 'POST' && recurringPostMatch) {
          const scope = getRequestScope(url);
          const ruleId = recurringPostMatch[1];
          const body = await readJsonBody(req);
          const result = await ledger.postRecurringRule(userId, ruleId, body, scope);
          await notifyScope(userId, 'recurring_posted', scope);
          return replyJson(200, result);
        }

        const recurringSkipMatch = url.pathname.match(/^\/api\/recurring\/([^/]+)\/skip$/);
        if (req.method === 'POST' && recurringSkipMatch) {
          const scope = getRequestScope(url);
          const ruleId = recurringSkipMatch[1];
          const rule = await ledger.skipRecurringRuleCycle(userId, ruleId, scope);
          await notifyScope(userId, 'recurring_skipped', scope);
          return replyJson(200, { rule });
        }

        if (req.method === 'POST' && url.pathname === '/api/accounts/reconcile') {
          const scope = getRequestScope(url);
          const body = await readJsonBody(req);
          const result = await ledger.reconcileAccountBalance(
            userId,
            body.accountId,
            Number(body.actualBalanceMinor),
            body.occurredOn || new Date().toISOString().slice(0, 10),
            body.note || 'Weekly Desktop Balance Reconciliation',
            scope
          );
          void notifyScope(userId, 'account_reconciled', scope).catch(() => {});
          return replyJson(200, result);
        }

        if (req.method === 'POST' && url.pathname === '/api/accounts') {
          const scope = getRequestScope(url);
          const body = await readJsonBody(req);
          const account = await ledger.createAccount(userId, {
            name: body.name,
            type: body.type,
            initialBalanceMinor: Number(body.initialBalanceMinor || 0),
            includeInSafeToSpend: body.includeInSafeToSpend,
          }, scope);
          await notifyScope(userId, 'account_created', scope);
          return replyJson(201, { account });
        }

        if (req.method === 'POST' && url.pathname === '/api/categories') {
          const scope = getRequestScope(url);
          const body = await readJsonBody(req);
          const category = await ledger.createCategory(userId, {
            name: body.name,
            kind: body.kind || 'EXPENSE',
            monthlyCapMinor: body.monthlyCapMinor !== null && body.monthlyCapMinor !== undefined ? Number(body.monthlyCapMinor) : null,
            color: body.color || '#6366f1',
          }, scope);
          await notifyScope(userId, 'category_created', scope);
          return replyJson(201, { category });
        }

        const catCapMatch = url.pathname.match(/^\/api\/categories\/([^/]+)\/cap$/);
        if (req.method === 'POST' && catCapMatch) {
          const scope = getRequestScope(url);
          const categoryId = catCapMatch[1];
          const body = await readJsonBody(req);
          const category = await ledger.updateCategoryCap(
            userId,
            categoryId,
            body.monthlyCapMinor !== null && body.monthlyCapMinor !== undefined ? Number(body.monthlyCapMinor) : null,
            scope
          );
          await notifyScope(userId, 'category_cap_updated', scope);
          return replyJson(200, { category });
        }

        if (req.method === 'POST' && url.pathname === '/api/recurring') {
          const scope = getRequestScope(url);
          const body = await readJsonBody(req);
          const rule = await ledger.createRecurringRule(userId, {
            title: body.title,
            type: body.type || 'EXPENSE',
            defaultAmountMinor: Number(body.defaultAmountMinor),
            accountId: body.accountId,
            categoryId: body.categoryId || null,
            frequency: body.frequency || 'MONTHLY',
            nextDueDate: body.nextDueDate,
          }, scope);
          lastDueBillCheckByUser.clear();
          await notifyScope(userId, 'recurring_created', scope);
          return replyJson(201, { rule });
        }

        if (req.method === 'GET' && url.pathname === '/api/goals') {
          const scope = getRequestScope(url);
          const goals = await ledger.listSavingsGoals(userId, scope);
          return replyJson(200, { goals });
        }

        if (req.method === 'POST' && url.pathname === '/api/goals') {
          const scope = getRequestScope(url);
          const body = await readJsonBody(req);
          const goal = await ledger.createSavingsGoal(userId, {
            name: body.name,
            targetAmountMinor: Number(body.targetAmountMinor),
            savedAmountMinor: body.savedAmountMinor !== undefined ? Number(body.savedAmountMinor) : 0,
            linkedAccountId: body.linkedAccountId || null,
            targetDate: body.targetDate || null,
            color: body.color || '#10b981',
          }, scope);
          void notifyScope(userId, 'goal_created', scope).catch(() => {});
          return replyJson(201, { goal });
        }

        const goalContribMatch = url.pathname.match(/^\/api\/goals\/([^/]+)\/contribute$/);
        if (req.method === 'POST' && goalContribMatch) {
          const scope = getRequestScope(url);
          const goalId = goalContribMatch[1];
          const body = await readJsonBody(req);
          try {
            const result = await ledger.contributeToSavingsGoal(userId, goalId, {
              amountMinor: Number(body.amountMinor),
              sourceAccountId: body.sourceAccountId || null,
              occurredOn: body.occurredOn || new Date().toISOString().slice(0, 10),
              note: body.note || '',
            }, scope);
            void notifyScope(userId, 'goal_contributed', scope).catch(() => {});
            return replyJson(200, result);
          } catch (err) {
            const status = /access denied|not found/i.test(err.message) ? 403 : 400;
            return replyJson(status, { error: err.message });
          }
        }

        const goalMatch = url.pathname.match(/^\/api\/goals\/([^/]+)$/);
        if (goalMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
          const scope = getRequestScope(url);
          const goalId = goalMatch[1];
          try {
            if (req.method === 'DELETE') {
              const goal = await ledger.updateSavingsGoal(userId, goalId, { isArchived: true }, scope);
              void notifyScope(userId, 'goal_deleted', scope).catch(() => {});
              return replyJson(200, { goal });
            }
            const body = await readJsonBody(req);
            const goal = await ledger.updateSavingsGoal(userId, goalId, {
              ...(body.name !== undefined ? { name: body.name } : {}),
              ...(body.targetAmountMinor !== undefined ? { targetAmountMinor: Number(body.targetAmountMinor) } : {}),
              ...(body.savedAmountMinor !== undefined ? { savedAmountMinor: Number(body.savedAmountMinor) } : {}),
              ...(body.linkedAccountId !== undefined ? { linkedAccountId: body.linkedAccountId } : {}),
              ...(body.targetDate !== undefined ? { targetDate: body.targetDate } : {}),
              ...(body.color !== undefined ? { color: body.color } : {}),
            }, scope);
            void notifyScope(userId, 'goal_updated', scope).catch(() => {});
            return replyJson(200, { goal });
          } catch (err) {
            const status = /access denied|not found/i.test(err.message) ? 403 : 400;
            return replyJson(status, { error: err.message });
          }
        }

        if (req.method === 'POST' && url.pathname === '/api/settings') {
          const body = await readJsonBody(req);
          const updatedUser = await ledger.updateUserSettings(userId, {
            homeCurrencyCode: body.homeCurrencyCode,
            budgetCycleStartDay: body.budgetCycleStartDay,
          });
          notifyUser(userId, 'settings_updated');
          return replyJson(200, { user: updatedUser });
        }

        if (req.method === 'PATCH' && url.pathname === '/api/profile') {
          const body = await readJsonBody(req);
          const updatedUser = await ledger.updateUserProfile(userId, {
            ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
            ...(body.avatarColor !== undefined ? { avatarColor: body.avatarColor } : {}),
            ...(body.theme !== undefined ? { theme: body.theme } : {}),
            ...(body.defaultAccountId !== undefined ? { defaultAccountId: body.defaultAccountId } : {}),
            ...(body.homeCurrencyCode !== undefined ? { homeCurrencyCode: body.homeCurrencyCode } : {}),
            ...(body.budgetCycleStartDay !== undefined ? { budgetCycleStartDay: body.budgetCycleStartDay } : {}),
            ...(body.budgetCycleFrequency !== undefined ? { budgetCycleFrequency: body.budgetCycleFrequency } : {}),
            ...(body.notifyPartner !== undefined ? { notifyPartner: body.notifyPartner } : {}),
            ...(body.notifyBills !== undefined ? { notifyBills: body.notifyBills } : {}),
            ...(body.notifyBudgets !== undefined ? { notifyBudgets: body.notifyBudgets } : {}),
          });
          notifyUser(userId, 'profile_updated');
          return replyJson(200, { user: updatedUser });
        }

        if (req.method === 'POST' && url.pathname === '/api/auth/change-password') {
          const pwCheck = passwordChangeLimiter.check(userId);
          if (!pwCheck.allowed) {
            return sendJson(
              res,
              429,
              {
                error: `Too many password attempts. Please try again in ${formatRetryDuration(pwCheck.retryAfterSeconds)}.`,
                retryAfterSeconds: pwCheck.retryAfterSeconds,
              },
              { ...authHeaders, 'retry-after': String(pwCheck.retryAfterSeconds) }
            );
          }
          const body = await readJsonBody(req);
          try {
            await ledger.changePassword(userId, {
              currentPassword: body.currentPassword,
              newPassword: body.newPassword,
              currentSessionToken: rawToken,
            });
            passwordChangeLimiter.reset(userId);
            return replyJson(200, { ok: true });
          } catch (err) {
            passwordChangeLimiter.recordFailure(userId);
            throw err;
          }
        }

        if (req.method === 'POST' && url.pathname === '/api/auth/pin') {
          const body = await readJsonBody(req);
          const updatedUser = await ledger.setPin(userId, body.pin);
          pinLimiter.reset(userId);
          return replyJson(200, { ok: true, user: updatedUser });
        }

        if (req.method === 'DELETE' && url.pathname === '/api/auth/pin') {
          const updatedUser = await ledger.removePin(userId);
          pinLimiter.reset(userId);
          return replyJson(200, { ok: true, user: updatedUser });
        }

        if (req.method === 'POST' && url.pathname === '/api/auth/pin/verify') {
          const pinCheck = pinLimiter.check(userId);
          if (!pinCheck.allowed) {
            return sendJson(
              res,
              429,
              {
                valid: false,
                error: `Too many failed PIN attempts. Try again in ${formatRetryDuration(pinCheck.retryAfterSeconds)}.`,
                retryAfterSeconds: pinCheck.retryAfterSeconds,
              },
              { ...authHeaders, 'retry-after': String(pinCheck.retryAfterSeconds) }
            );
          }
          const body = await readJsonBody(req);
          const valid = await ledger.verifyPin(userId, body.pin);
          if (!valid) {
            pinLimiter.recordFailure(userId);
            const after = pinLimiter.check(userId);
            const attemptsRemaining = after.allowed ? after.remaining : 0;
            const detail = attemptsRemaining > 0
              ? `Incorrect PIN. ${attemptsRemaining} attempt${attemptsRemaining === 1 ? '' : 's'} remaining.`
              : `Incorrect PIN. Too many attempts—locked for ${formatRetryDuration(after.retryAfterSeconds)}.`;
            return replyJson(400, { valid: false, error: detail, attemptsRemaining, retryAfterSeconds: after.retryAfterSeconds });
          }
          pinLimiter.reset(userId);
          return replyJson(200, { valid: true });
        }

        if (req.method === 'GET' && url.pathname === '/api/household') {
          const household = await ledger.getUserHousehold(userId);
          return replyJson(200, { household });
        }

        if (req.method === 'POST' && url.pathname === '/api/household') {
          const body = await readJsonBody(req);
          try {
            const household = await ledger.createHousehold(userId, { name: body.name });
            await notifyScope(userId, 'household_created', 'household');
            return replyJson(201, { household });
          } catch (err) {
            return replyJson(err.statusCode || 400, { error: err.message });
          }
        }

        if (req.method === 'PATCH' && url.pathname === '/api/household') {
          const body = await readJsonBody(req);
          try {
            const household = await ledger.updateHouseholdSettings(userId, {
              name: body.name,
              currencyCode: body.currencyCode,
              budgetCycleFrequency: body.budgetCycleFrequency,
              budgetCycleStartDay: body.budgetCycleStartDay,
            });
            await notifyScope(userId, 'household_updated', 'household');
            return replyJson(200, { household });
          } catch (err) {
            return replyJson(err.statusCode || 400, { error: err.message });
          }
        }

        if (req.method === 'POST' && url.pathname === '/api/household/invite') {
          const body = await readJsonBody(req);
          try {
            const invite = await ledger.createHouseholdInvite(userId, {
              invitedEmail: body.invitedEmail || null,
            });
            return replyJson(201, { invite });
          } catch (err) {
            return replyJson(err.statusCode || 400, { error: err.message });
          }
        }

        if (req.method === 'POST' && url.pathname === '/api/household/join') {
          const body = await readJsonBody(req);
          try {
            const household = await ledger.joinHouseholdByCode(userId, body.code);
            await notifyScope(userId, 'household_joined', 'household');
            void pushLatestToPeers(userId);
            return replyJson(200, { household });
          } catch (err) {
            return replyJson(err.statusCode || 400, { error: err.message });
          }
        }

        if (req.method === 'POST' && url.pathname === '/api/household/leave') {
          try {
            const hh = await ledger.getUserHousehold(userId);
            const memberIds = hh ? await ledger.listHouseholdMemberIds(hh.id) : [];
            const result = await ledger.leaveHousehold(userId);
            for (const memberId of memberIds) {
              notifyUser(memberId, 'household_left', { scope: 'household' });
            }
            return replyJson(200, { ok: true, ...result });
          } catch (err) {
            return replyJson(err.statusCode || 400, { error: err.message });
          }
        }

        if (req.method === 'POST' && url.pathname === '/api/household/contribute') {
          const body = await readJsonBody(req);
          try {
            const result = await ledger.contributeToHousehold(userId, {
              personalAccountId: body.personalAccountId,
              householdAccountId: body.householdAccountId,
              amountMinor: Number(body.amountMinor),
              occurredOn: body.occurredOn || new Date().toISOString().slice(0, 10),
              note: body.note || '',
            });
            await notifyScope(userId, 'household_contribute', 'personal');
            await notifyScope(userId, 'household_contribute', 'household');
            void pushLatestToPeers(userId);
            return replyJson(201, result);
          } catch (err) {
            const status = err.statusCode || (/access denied|not found/i.test(err.message) ? 403 : 400);
            return replyJson(status, { error: err.message });
          }
        }

        if (req.method === 'GET' && url.pathname === '/api/notifications') {
          const nowMs = Date.now();
          const lastCheck = lastDueBillCheckByUser.get(userId) || 0;
          if (nowMs - lastCheck >= 5 * 60 * 1000) {
            lastDueBillCheckByUser.set(userId, nowMs);
            const dueCreated = await ledger.checkDueBillNotifications(userId);
            for (const n of dueCreated) {
              void pushService.sendToUser(ledger, userId, { title: n.title, body: n.body, url: '/', tag: 'pl-due-bill' });
            }
          }
          const limit = Number(url.searchParams.get('limit') || 30);
          const result = await ledger.listNotifications(userId, { limit });
          return replyJson(200, result);
        }

        if (req.method === 'POST' && url.pathname === '/api/notifications/read-all') {
          const result = await ledger.markAllNotificationsRead(userId);
          return replyJson(200, result);
        }

        const notifReadMatch = url.pathname.match(/^\/api\/notifications\/([^/]+)\/read$/);
        if (req.method === 'POST' && notifReadMatch) {
          const result = await ledger.markNotificationRead(userId, notifReadMatch[1]);
          return replyJson(200, result);
        }

        if (req.method === 'GET' && url.pathname === '/api/push/vapid-public-key') {
          return replyJson(200, { publicKey: pushService.getPublicKey() });
        }

        if (req.method === 'POST' && url.pathname === '/api/push/subscribe') {
          const body = await readJsonBody(req);
          try {
            await ledger.savePushSubscription(userId, {
              endpoint: body.endpoint,
              keys: body.keys,
              userAgent: req.headers['user-agent'] || '',
            });
            return replyJson(201, { ok: true });
          } catch (err) {
            return replyJson(400, { error: err.message });
          }
        }

        if (req.method === 'DELETE' && url.pathname === '/api/push/subscribe') {
          const body = await readJsonBody(req);
          const result = await ledger.deletePushSubscription(userId, body.endpoint);
          return replyJson(200, { ok: true, ...result });
        }

        if (req.method === 'POST' && url.pathname === '/api/push/test') {
          const result = await pushService.sendToUser(ledger, userId, {
            title: 'PocketLedger',
            body: 'Push notifications are working on this device!',
            url: '/',
            tag: 'pl-test',
          });
          return replyJson(200, result);
        }

        if (req.method === 'GET' && url.pathname === '/api/export.csv') {
          const scope = getRequestScope(url);
          const csv = await ledger.exportLedgerCsv(userId, scope);
          res.writeHead(200, {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': `attachment; filename="pocket-ledger-${scope}-${userId}.csv"`,
            ...authHeaders,
          });
          return res.end(csv);
        }

        return replyJson(404, { error: 'API endpoint not found' });
      }

      // Static file server & SPA route fallback for PWA frontend
      const SPA_ROUTES = new Set([
        '/',
        '/overview',
        '/accounts',
        '/activity',
        '/insights',
        '/profile',
        '/profile/preferences',
        '/profile/notifications',
        '/profile/security',
        '/account',
        '/account/preferences',
        '/account/notifications',
        '/account/security',
      ]);
      const safePath = SPA_ROUTES.has(url.pathname) ? '/index.html' : url.pathname;
      const filePath = path.join(PUBLIC_DIR, path.normalize(safePath));
      if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('Not found');
      }

      const asset = getStaticAsset(filePath);
      const cacheControl = asset.ext === '.html' || asset.ext === '.js' || asset.ext === '.css'
        ? 'no-cache, must-revalidate'
        : 'public, max-age=3600';
      if (req.headers?.['if-none-match'] === asset.etag) {
        res.writeHead(304, {
          etag: asset.etag,
          'cache-control': cacheControl,
        });
        return res.end();
      }
      const headers = {
        'content-type': MIME_TYPES[asset.ext] || 'application/octet-stream',
        'cache-control': cacheControl,
        etag: asset.etag,
      };
      if (asset.gz && acceptsGzip(req)) {
        headers['content-encoding'] = 'gzip';
        headers.vary = 'Accept-Encoding';
        res.writeHead(200, headers);
        return res.end(asset.gz);
      }
      res.writeHead(200, headers);
      res.end(asset.raw);
    } catch (err) {
      const status = err?.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : 400;
      sendJson(res, status, { error: err.message || 'Bad request' });
    }
  };

  return {
    handler,
    ledger,
    ensureReady,
    get demoUserId() { return demoUserId; },
    get secondUserId() { return secondUserId; },
    get personalUserId() { return personalUserId; },
  };
}

export function createAppServer(opts = {}) {
  const app = createAppHandler(opts);
  const server = http.createServer(app.handler);
  return { server, ...app };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3000);
  const { server, ensureReady } = createAppServer();
  ensureReady()
    .then(() => {
      server.listen(port, host, () => {
        console.log(`PocketLedger V1 running at http://${host}:${port}`);
      });
    })
    .catch((err) => {
      console.error('Failed to initialize PocketLedger:', err);
      process.exit(1);
    });
}
