function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseSender(fromStr) {
  const trimmed = String(fromStr || '').trim();
  const match = trimmed.match(/^(.+?)\s*<([^>]+)>$/);
  if (match) {
    return { name: match[1].replace(/^["']|["']$/g, '').trim() || 'PocketLedger', email: match[2].trim() };
  }
  return { name: 'PocketLedger', email: trimmed };
}

/**
 * Create an email sender backed by Brevo or Resend's HTTP API, with a console
 * fallback when neither BREVO_API_KEY nor RESEND_API_KEY is configured.
 */
export function createMailer({
  apiKey = process.env.RESEND_API_KEY || '',
  from = process.env.RESEND_FROM_EMAIL || 'PocketLedger <onboarding@resend.dev>',
  brevoApiKey = process.env.BREVO_API_KEY || '',
  brevoFrom = process.env.BREVO_FROM_EMAIL || process.env.RESEND_FROM_EMAIL || '',
  fetchImpl = fetch,
  logger = console,
} = {}) {
  const trimmedKey = String(apiKey || '').trim();
  const trimmedFrom = String(from || '').trim();
  const trimmedBrevoKey = String(brevoApiKey || '').trim();
  const trimmedBrevoFrom = String(brevoFrom || '').trim();

  async function postBrevoEmail({ to, subject, text, html }) {
    const sender = parseSender(trimmedBrevoFrom);
    const response = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': trimmedBrevoKey,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        sender,
        to: [{ email: to }],
        subject,
        textContent: text,
        htmlContent: html,
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new Error(`Brevo API error (${response.status}): ${errorBody || 'Unknown error'}`);
    }

    const data = await response.json().catch(() => ({}));
    return { delivered: true, mode: 'brevo', id: data.messageId || null };
  }

  async function postResendEmail({ to, subject, text, html }) {
    const response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${trimmedKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: trimmedFrom,
        to: [to],
        subject,
        text,
        html,
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new Error(`Resend API error (${response.status}): ${errorBody || 'Unknown error'}`);
    }

    const data = await response.json().catch(() => ({}));
    return { delivered: true, mode: 'resend', id: data.id || null };
  }

  function hasRemoteProvider() {
    return Boolean((trimmedBrevoKey && trimmedBrevoFrom) || (trimmedKey && trimmedFrom));
  }

  async function sendEmail({ to, subject, text, html }) {
    if (trimmedBrevoKey && trimmedBrevoFrom) {
      return postBrevoEmail({ to, subject, text, html });
    }
    return postResendEmail({ to, subject, text, html });
  }

  async function sendPasswordResetEmail({ to, resetUrl, expiresMinutes = 30 }) {
    if (!hasRemoteProvider()) {
      logger.info(`[PocketLedger] Password reset link for ${to}: ${resetUrl}`);
      return { delivered: false, mode: 'console' };
    }

    const safeUrl = escapeHtml(resetUrl);
    const subject = 'Reset your PocketLedger password';
    const text = [
      'We received a request to reset your PocketLedger password.',
      '',
      `Reset your password using this link (valid for ${expiresMinutes} minutes):`,
      resetUrl,
      '',
      'If you did not request this, you can safely ignore this email.',
    ].join('\n');

    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; color: #0f172a;">
        <h2 style="margin-bottom: 12px;">Reset your PocketLedger password</h2>
        <p style="line-height: 1.5;">We received a request to reset your password. This link expires in <strong>${expiresMinutes} minutes</strong> and can only be used once.</p>
        <p style="margin: 24px 0;">
          <a href="${safeUrl}" style="display: inline-block; background: #10b981; color: #ffffff; text-decoration: none; padding: 12px 20px; border-radius: 10px; font-weight: 600;">Reset Password</a>
        </p>
        <p style="font-size: 13px; color: #64748b; word-break: break-all;">Or copy and paste this link:<br>${safeUrl}</p>
        <p style="font-size: 13px; color: #64748b;">If you did not request this, you can safely ignore this email.</p>
      </div>
    `.trim();

    return sendEmail({ to, subject, text, html });
  }

  async function sendEmailVerificationCode({ to, code, expiresMinutes = 15 }) {
    if (!hasRemoteProvider()) {
      logger.info(`[PocketLedger] Email verification code for ${to}: ${code}`);
      return { delivered: false, mode: 'console' };
    }

    const safeCode = escapeHtml(code);
    const subject = 'Confirm your PocketLedger email';
    const text = [
      'Welcome to PocketLedger!',
      '',
      `Your 6-digit confirmation code is: ${code}`,
      `This code expires in ${expiresMinutes} minutes.`,
      '',
      'If you did not create an account, you can safely ignore this email.',
    ].join('\n');

    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; color: #0f172a;">
        <h2 style="margin-bottom: 12px;">Confirm your PocketLedger email</h2>
        <p style="line-height: 1.5;">Enter this 6-digit code in PocketLedger to activate your account. It expires in <strong>${expiresMinutes} minutes</strong>.</p>
        <div style="margin: 24px 0; padding: 16px; background: #f1f5f9; border-radius: 12px; text-align: center; font-size: 30px; font-weight: 700; letter-spacing: 0.35em; color: #0f172a;">${safeCode}</div>
        <p style="font-size: 13px; color: #64748b;">If you did not create an account, you can safely ignore this email.</p>
      </div>
    `.trim();

    return sendEmail({ to, subject, text, html });
  }

  return { sendPasswordResetEmail, sendEmailVerificationCode };
}
