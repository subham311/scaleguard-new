import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import nodemailer from 'nodemailer';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOG_DIR = path.join(__dirname, '..', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'support_emails.log');

const DEFAULT_SUPPORT_EMAIL = 'scaleguard.app@gmail.com';

export class EmailNotConfiguredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EmailNotConfiguredError';
    this.code = 'EMAIL_NOT_CONFIGURED';
  }
}

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function appendSupportLog(entry) {
  try {
    if (!fs.existsSync(LOG_DIR)) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
    }
    fs.appendFileSync(LOG_FILE, entry, 'utf8');
  } catch (err) {
    console.warn('⚠️ [Email Service] Could not write support log file:', err.message);
  }
}

function getSupportRecipient() {
  return (process.env.SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim();
}

function getSmtpConfig() {
  const user = (process.env.SMTP_USER || process.env.GMAIL_USER || '').trim();
  const pass = (process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD || '').trim();
  const host = (process.env.SMTP_HOST || '').trim();
  const port = process.env.SMTP_PORT ? Number(process.env.SMTP_PORT) : undefined;

  if (!user || !pass) {
    return null;
  }

  if (host) {
    return {
      host,
      port: port || 587,
      secure: process.env.SMTP_SECURE === 'true' || port === 465,
      auth: { user, pass },
    };
  }

  // Default to Gmail SMTP if user is a Gmail address or GMAIL_* vars are used
  return {
    service: 'gmail',
    auth: { user, pass },
  };
}

/**
 * Sends an email using configured provider:
 * 1. Resend HTTPS API (RESEND_API_KEY)
 * 2. Brevo HTTPS API (BREVO_API_KEY + BREVO_FROM_EMAIL/SUPPORT_FROM_EMAIL)
 * 3. SMTP via Nodemailer (SMTP_USER/SMTP_PASS or GMAIL_USER/GMAIL_APP_PASSWORD)
 */
async function dispatchEmail({ to, from, replyTo, subject, text, html }) {
  const resendApiKey = process.env.RESEND_API_KEY?.trim();
  if (resendApiKey) {
    const resendFrom =
      from ||
      process.env.RESEND_FROM_EMAIL?.trim() ||
      process.env.SUPPORT_FROM_EMAIL?.trim() ||
      'ScaleGuard Support <onboarding@resend.dev>';

    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: resendFrom,
        to: [to],
        ...(replyTo ? { reply_to: replyTo } : {}),
        subject,
        text,
        html,
      }),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(`Resend API error (${response.status}): ${errBody}`);
    }

    const data = await response.json().catch(() => ({}));
    console.log(`✅ [Email Service] Sent via Resend to ${to} (id: ${data?.id || 'ok'})`);
    return { provider: 'resend', id: data?.id || null };
  }

  const brevoApiKey = process.env.BREVO_API_KEY?.trim();
  if (brevoApiKey) {
    const senderEmail = (
      process.env.BREVO_FROM_EMAIL ||
      process.env.SUPPORT_FROM_EMAIL ||
      getSupportRecipient()
    ).trim();

    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': brevoApiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        sender: { name: 'ScaleGuard Support', email: senderEmail },
        to: [{ email: to }],
        ...(replyTo ? { replyTo: { email: replyTo.match(/<([^>]+)>/)?.[1] || replyTo } } : {}),
        subject,
        textContent: text,
        htmlContent: html,
      }),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(`Brevo API error (${response.status}): ${errBody}`);
    }

    const data = await response.json().catch(() => ({}));
    console.log(`✅ [Email Service] Sent via Brevo to ${to} (messageId: ${data?.messageId || 'ok'})`);
    return { provider: 'brevo', id: data?.messageId || null };
  }

  const smtpConfig = getSmtpConfig();
  if (smtpConfig) {
    const transporter = nodemailer.createTransport(smtpConfig);
    const smtpFrom =
      from ||
      process.env.SUPPORT_FROM_EMAIL?.trim() ||
      process.env.SMTP_FROM?.trim() ||
      `"ScaleGuard Support" <${smtpConfig.auth.user}>`;

    const info = await transporter.sendMail({
      from: smtpFrom,
      to,
      ...(replyTo ? { replyTo } : {}),
      subject,
      text,
      html,
    });

    console.log(`✅ [Email Service] Sent via SMTP to ${to} (messageId: ${info.messageId})`);
    return { provider: 'smtp', id: info.messageId };
  }

  throw new EmailNotConfiguredError(
    'Support email delivery is not configured on the server. Set RESEND_API_KEY, BREVO_API_KEY, or GMAIL_USER + GMAIL_APP_PASSWORD (or SMTP_HOST/SMTP_USER/SMTP_PASS).'
  );
}

/**
 * Routes merchant inquiry to ScaleGuard support inbox (scaleguard.app@gmail.com)
 * and sends an automatic confirmation receipt to the merchant.
 *
 * @param {object} params
 * @param {string} params.name - Merchant contact name
 * @param {string} params.email - Merchant email address
 * @param {string} params.subject - Support inquiry subject
 * @param {string} params.message - Detailed inquiry message
 * @param {string} params.shopDomain - Domain of the shop requesting support
 */
export async function sendSupportEmail({ name, email, subject, message, shopDomain }) {
  const recipient = getSupportRecipient();
  const cleanName = sanitizeHeaderValue(name);
  const cleanEmail = sanitizeHeaderValue(email);
  const cleanSubject = sanitizeHeaderValue(subject);
  const cleanShop = sanitizeHeaderValue(shopDomain || 'Unknown Shop');
  const submittedAt = new Date().toISOString();

  console.log(`[Email Service] Routing support inquiry to ${recipient}`);
  console.log(`From: ${cleanName} <${cleanEmail}> | Shop: ${cleanShop} | Subject: ${cleanSubject}`);

  const plainText = [
    `New ScaleGuard Support Inquiry`,
    `========================================`,
    `Shop Domain: ${cleanShop}`,
    `Merchant:    ${cleanName} <${cleanEmail}>`,
    `Subject:     ${cleanSubject}`,
    `Submitted:   ${submittedAt}`,
    ``,
    `Message:`,
    `${message}`,
  ].join('\n');

  const htmlBody = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 640px; margin: 0 auto; color: #1A1D23; border: 1px solid #E8ECF0; border-radius: 10px; overflow: hidden;">
      <div style="background: #5C6AC4; color: #FFFFFF; padding: 18px 24px;">
        <h2 style="margin: 0; font-size: 18px;">New ScaleGuard Support Inquiry</h2>
      </div>
      <div style="padding: 24px; background: #FFFFFF;">
        <table style="width: 100%; border-collapse: collapse; margin-bottom: 18px; font-size: 14px;">
          <tr><td style="padding: 6px 0; color: #6D7175; width: 130px;"><strong>Shop Domain:</strong></td><td style="padding: 6px 0;">${escapeHtml(cleanShop)}</td></tr>
          <tr><td style="padding: 6px 0; color: #6D7175;"><strong>Merchant:</strong></td><td style="padding: 6px 0;">${escapeHtml(cleanName)} &lt;${escapeHtml(cleanEmail)}&gt;</td></tr>
          <tr><td style="padding: 6px 0; color: #6D7175;"><strong>Subject:</strong></td><td style="padding: 6px 0;">${escapeHtml(cleanSubject)}</td></tr>
          <tr><td style="padding: 6px 0; color: #6D7175;"><strong>Submitted At:</strong></td><td style="padding: 6px 0;">${escapeHtml(submittedAt)}</td></tr>
        </table>
        <div style="background: #F9FAFB; border: 1px solid #E8ECF0; border-radius: 8px; padding: 16px; white-space: pre-wrap; font-size: 14px; line-height: 1.55;">${escapeHtml(message)}</div>
      </div>
    </div>
  `;

  appendSupportLog(`
======================================================================
[${submittedAt}] SUPPORT INQUIRY ROUTED TO ${recipient}
Shop Domain: ${cleanShop}
Merchant:    ${cleanName} <${cleanEmail}>
Subject:     ${cleanSubject}
Message:
${message}
======================================================================
`);

  const result = await dispatchEmail({
    to: recipient,
    replyTo: cleanName ? `"${cleanName}" <${cleanEmail}>` : cleanEmail,
    subject: `[ScaleGuard Support] ${cleanSubject} (${cleanShop})`,
    text: plainText,
    html: htmlBody,
  });

  // Send automatic confirmation receipt to the merchant
  try {
    await sendAutoConfirmation({ name: cleanName, email: cleanEmail });
  } catch (confirmErr) {
    console.warn(`⚠️ [Email Service] Support email delivered to ${recipient}, but auto-confirmation to ${cleanEmail} failed:`, confirmErr.message);
  }

  return result;
}

/**
 * Sends an automated confirmation receipt to the merchant.
 *
 * @param {object} params
 * @param {string} params.name - Merchant name
 * @param {string} params.email - Merchant email address
 */
export async function sendAutoConfirmation({ name, email }) {
  const cleanName = sanitizeHeaderValue(name);
  const cleanEmail = sanitizeHeaderValue(email);
  const supportEmail = getSupportRecipient();
  const confirmationText = `Hi ${cleanName || 'there'},\n\nWe have received your enquiry and will get back to you within 48 hours.\n\nBest regards,\nScaleGuard Support Team`;

  console.log(`[Email Service] Sending auto-confirmation to ${cleanName} <${cleanEmail}>`);

  appendSupportLog(`
======================================================================
[${new Date().toISOString()}] AUTOMATED CONFIRMATION TO ${cleanName} <${cleanEmail}>
From:    ${supportEmail}
Subject: ScaleGuard Support: Enquiry Received
Message:
${confirmationText}
======================================================================
`);

  return await dispatchEmail({
    to: cleanEmail,
    replyTo: supportEmail,
    subject: 'ScaleGuard Support: We have received your enquiry',
    text: confirmationText,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; color: #1A1D23; line-height: 1.55;">
        <p>Hi ${escapeHtml(cleanName || 'there')},</p>
        <p>We have received your enquiry and will get back to you within 48 hours.</p>
        <p style="color: #6D7175; font-size: 13px;">Best regards,<br/>ScaleGuard Support Team</p>
      </div>
    `,
  });
}
