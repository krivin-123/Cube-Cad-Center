/**
 * Notification Service for Cube Cad Center
 * Server-side transactional email (Resend primary, Brevo/Nodemailer optional)
 * and Indian TRAI DLT-compliant SMS.
 *
 * Reliability & Security Guarantees:
 * - Server-side only; zero secret leakage to browser clients or logs
 * - Branded orange/charcoal/neutral HTML emails + plain-text alternatives
 * - Strict HTML escaping and header newline injection prevention
 * - Deterministic notification job IDs + Resend Idempotency-Key header
 * - Clear separation of pending / provider_accepted / delivered / failed / skipped states
 * - Preview safety guard prevents Vercel Preview deployments from emailing real customers
 * - Bounded serverless-safe dispatch + Svix webhook signature verification
 */

const https = require('https');
const http = require('http');
const crypto = require('crypto');

// Fallback in-memory idempotency set for legacy direct method calls without a durable store
const legacyIdempotencyStore = new Set();

function maskPhone(phone) {
    if (!phone) return 'N/A';
    const clean = String(phone).replace(/\D/g, '');
    if (clean.length < 4) return '***';
    return clean.slice(0, 2) + 'X'.repeat(Math.max(0, clean.length - 4)) + clean.slice(-2);
}

function maskEmail(email) {
    if (!email) return 'N/A';
    const parts = String(email).trim().split('@');
    if (parts.length !== 2) return '***';
    const user = parts[0];
    const domain = parts[1];
    if (!user) return `***@${domain}`;
    const maskedUser = user.length <= 2
        ? user[0] + '***'
        : user[0] + '***' + user[user.length - 1];
    return `${maskedUser}@${domain}`;
}

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function stripNewlines(str) {
    if (!str) return '';
    return String(str).replace(/[\r\n]+/g, ' ').trim();
}

function formatISTDate(dateStr) {
    if (!dateStr) return '';
    const parts = String(dateStr).split('-').map(Number);
    if (parts.length !== 3 || isNaN(parts[0]) || isNaN(parts[1]) || isNaN(parts[2])) {
        return String(dateStr);
    }
    const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], 6, 30, 0));
    return new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        year: 'numeric'
    }).format(dt);
}

function formatISTDateTime(dateStr, timeSlotStr) {
    const cleanTime = String(timeSlotStr || '').trim();
    if (!dateStr) return cleanTime ? `${cleanTime} IST (Asia/Kolkata)` : '';
    const dateFormatted = formatISTDate(dateStr);
    return cleanTime
        ? `${dateFormatted} at ${cleanTime} IST (Asia/Kolkata)`
        : `${dateFormatted} (Asia/Kolkata)`;
}

function resolveBranchInfo(branchRaw) {
    const branch = String(branchRaw || '').trim();
    const lower = branch.toLowerCase();
    if (lower.includes('bopal')) {
        return {
            label: branch || 'Bopal Branch',
            address: 'C449, 4th Floor, SoBo Center, South Bopal, Above Gwalia, Ahmedabad 380058',
            mapsUrl: 'https://maps.google.com/?q=Cube+CAD+Center+South+Bopal+Ahmedabad'
        };
    }
    if (lower.includes('satellite')) {
        return {
            label: branch || 'Satellite Branch',
            address: '310, Iscon Emporio, Beside Star Bazaar, Near Jodhpur Cross Road, Satellite, Ahmedabad 380015',
            mapsUrl: 'https://maps.google.com/?q=Cube+Cad+Center+Satellite+Ahmedabad'
        };
    }
    return {
        label: branch || 'Cube Cad Center',
        address: '',
        mapsUrl: ''
    };
}

function extractEmailAddress(fromHeader) {
    const raw = String(fromHeader || '').trim();
    const match = raw.match(/<([^>]+)>/);
    return (match ? match[1] : raw).toLowerCase().trim();
}

function isPlaceholderValue(val) {
    const s = String(val || '').trim();
    if (!s) return true;
    return /^(re_your_|xkeysib_your_|whsec_your_|your_)/i.test(s) || s.includes('...');
}

function sanitizeErrorMessage(errMsg) {
    return String(errMsg || 'Unknown email delivery error')
        .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 240);
}

function resolveDefaultSiteUrl() {
    if (process.env.SITE_URL && !isPlaceholderValue(process.env.SITE_URL)) {
        return process.env.SITE_URL.replace(/\/+$/, '');
    }
    if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
        return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`.replace(/\/+$/, '');
    }
    return 'https://quick-bassoon-8mqsi12.vercel.app';
}

function wrapBrandedEmail({ title, preheader, badgeText, badgeBg, badgeColor, bodyHtml, siteUrl, assetBaseUrl }) {
    const logoUrl = `${assetBaseUrl || siteUrl}/assets/images/logo.png`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#F9FAFB;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;-webkit-font-smoothing:antialiased;">
<span style="display:none!important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;">${escapeHtml(preheader || '')}</span>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#F9FAFB;padding:24px 12px;">
  <tr>
    <td align="center">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:580px;background-color:#FFFFFF;border:1px solid #E5E7EB;border-radius:16px;overflow:hidden;">
        <tr>
          <td style="padding:24px 28px;border-bottom:1px solid #E5E7EB;background-color:#FFFFFF;">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
              <tr>
                <td valign="middle">
                  <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                    <tr>
                      <td valign="middle" style="padding-right:12px;">
                        <img src="${escapeHtml(logoUrl)}" alt="Cube Cad Center" width="38" height="38" style="display:block;border-radius:8px;border:0;outline:none;">
                      </td>
                      <td valign="middle">
                        <div style="font-size:18px;font-weight:800;color:#111827;line-height:1.2;">Cube Cad Center</div>
                        <div style="font-size:12px;color:#6B7280;margin-top:2px;">CAD, BIM &amp; Engineering Training &bull; Ahmedabad</div>
                      </td>
                    </tr>
                  </table>
                </td>
                <td align="right" valign="middle">
                  <span style="display:inline-block;background-color:${badgeBg};color:${badgeColor};font-size:11px;font-weight:700;padding:5px 10px;border-radius:999px;white-space:nowrap;">${escapeHtml(badgeText)}</span>
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:28px;">
            ${bodyHtml}
          </td>
        </tr>
        <tr>
          <td style="padding:18px 28px;background-color:#F9FAFB;border-top:1px solid #E5E7EB;text-align:center;font-size:12px;color:#6B7280;line-height:1.5;">
            <div>Cube Cad Center &bull; Ahmedabad, Gujarat, India</div>
            <div style="margin-top:4px;">
              Questions? Reply to <a href="mailto:info@cubecadcenter.com" style="color:#C45100;text-decoration:none;font-weight:600;">info@cubecadcenter.com</a> &bull; Call <a href="tel:+919978999694" style="color:#C45100;text-decoration:none;font-weight:600;">+91 99789 99694</a>
            </div>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

class NotificationService {
    constructor() {
        this.emailEnabled = process.env.EMAIL_ENABLED === 'true';
        this.smsEnabled = process.env.SMS_ENABLED === 'true';

        this.siteUrl = resolveDefaultSiteUrl();
        this.assetBaseUrl = (process.env.PUBLIC_ASSET_URL || this.siteUrl).replace(/\/+$/, '');
        this.emailFrom = process.env.EMAIL_FROM || 'Cube Cad Center <noreply@cubecadcenter.co>';
        this.replyTo = process.env.EMAIL_REPLY_TO || 'info@cubecadcenter.com';
        this.adminEmail = process.env.ADMIN_NOTIFICATION_EMAIL || process.env.ADMIN_EMAIL || 'cubecadcenter0711@gmail.com';
        this.adminPhone = process.env.ADMIN_PHONE || '';

        this.emailProvider = (process.env.EMAIL_PROVIDER || 'resend').toLowerCase().trim();
        this.smsProvider = (process.env.SMS_PROVIDER || 'msg91').toLowerCase().trim();

        this.dltValid = !!(
            process.env.SMS_SENDER_ID &&
            process.env.DLT_ENTITY_ID &&
            (process.env.DLT_TEMPLATE_ID_RECEIVED || process.env.DLT_TEMPLATE_ID_BOOKING)
        );

        if (this.smsEnabled && !this.dltValid) {
            console.warn('[Notification Warning] SMS_ENABLED is true but TRAI DLT variables are missing. SMS sending bypassed.');
        }
    }

    getPreviewAllowlist() {
        const raw = [
            process.env.EMAIL_PREVIEW_ALLOWLIST || '',
            process.env.EMAIL_TEST_RECIPIENT || ''
        ].filter(Boolean).join(',');
        return new Set(
            raw.split(',')
                .map(s => s.trim().toLowerCase())
                .filter(Boolean)
        );
    }

    getConfigStatus() {
        const enabled = Boolean(this.emailEnabled);
        const provider = (this.emailProvider || 'resend').toLowerCase().trim();
        const apiKey = process.env.RESEND_API_KEY || '';
        const hasApiKey = provider === 'resend'
            ? (Boolean(apiKey) && !isPlaceholderValue(apiKey))
            : provider === 'brevo'
                ? (Boolean(process.env.BREVO_API_KEY) && !isPlaceholderValue(process.env.BREVO_API_KEY))
                : Boolean(process.env.SMTP_HOST);
        const fromEmail = extractEmailAddress(this.emailFrom);
        const isRestrictedTestSender = fromEmail.endsWith('@resend.dev');
        const isVercelPreview = process.env.VERCEL_ENV === 'preview';
        const webhookSecretConfigured = Boolean(process.env.RESEND_WEBHOOK_SECRET) && !isPlaceholderValue(process.env.RESEND_WEBHOOK_SECRET);
        const previewAllowlist = Array.from(this.getPreviewAllowlist());

        return {
            enabled,
            provider,
            hasApiKey,
            readyToSend: Boolean(enabled && hasApiKey),
            from: stripNewlines(this.emailFrom),
            replyTo: stripNewlines(this.replyTo),
            adminRecipient: maskEmail(this.adminEmail),
            isRestrictedTestSender,
            isVercelPreview,
            previewAllowlistCount: previewAllowlist.length,
            webhookSecretConfigured,
            siteUrl: this.siteUrl
        };
    }

    evaluateDeliveryPolicy(recipientEmail) {
        const cleanTo = stripNewlines(recipientEmail || '').toLowerCase();
        if (!cleanTo || !cleanTo.includes('@')) {
            return { allowed: false, status: 'skipped_unconfigured', code: 'INVALID_RECIPIENT', reason: 'Missing or invalid recipient email address.' };
        }
        if (!this.emailEnabled) {
            return { allowed: false, status: 'skipped_unconfigured', code: 'EMAIL_DISABLED', reason: 'EMAIL_ENABLED is false or not configured.' };
        }
        if (this.emailProvider === 'resend') {
            const apiKey = process.env.RESEND_API_KEY || '';
            if (!apiKey || isPlaceholderValue(apiKey)) {
                return { allowed: false, status: 'skipped_unconfigured', code: 'MISSING_RESEND_API_KEY', reason: 'RESEND_API_KEY is missing or contains a placeholder.' };
            }
        }
        // Safe Preview guard: never send unsolicited emails from Vercel Preview deployments
        if (process.env.VERCEL_ENV === 'preview') {
            const allowlist = this.getPreviewAllowlist();
            if (!allowlist.has(cleanTo)) {
                return {
                    allowed: false,
                    status: 'skipped_preview',
                    code: 'PREVIEW_SAFETY_BLOCK',
                    reason: 'Suppressed in Vercel Preview environment because recipient is not in EMAIL_PREVIEW_ALLOWLIST.'
                };
            }
        }
        // Refuse restricted @resend.dev test sender for non-test recipients in production
        const fromAddr = extractEmailAddress(this.emailFrom);
        if (fromAddr.endsWith('@resend.dev')) {
            const allowlist = this.getPreviewAllowlist();
            if (!allowlist.has(cleanTo)) {
                return {
                    allowed: false,
                    status: 'skipped_unconfigured',
                    code: 'RESTRICTED_TEST_SENDER',
                    reason: 'Cannot send customer/production email using a resend.dev test sender; verify your own domain for EMAIL_FROM.'
                };
            }
        }
        return { allowed: true };
    }

    async postJson(urlStr, headers, payload, timeoutMs = 4500) {
        return new Promise((resolve, reject) => {
            const u = new URL(urlStr);
            const isHttps = u.protocol === 'https:';
            const client = isHttps ? https : http;
            const data = JSON.stringify(payload);
            const req = client.request({
                hostname: u.hostname,
                port: u.port || (isHttps ? 443 : 80),
                path: u.pathname + u.search,
                method: 'POST',
                headers: Object.assign({
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(data)
                }, headers)
            }, (res) => {
                let body = '';
                res.on('data', chunk => body += chunk);
                res.on('end', () => {
                    if (res.statusCode >= 200 && res.statusCode < 300) {
                        try { resolve(JSON.parse(body || '{}')); } catch (e) { resolve({ body }); }
                    } else {
                        const err = new Error(`HTTP ${res.statusCode}: ${body.slice(0, 180)}`);
                        err.statusCode = res.statusCode;
                        reject(err);
                    }
                });
            });
            req.setTimeout(timeoutMs, () => {
                req.destroy(new Error(`Email provider request timed out after ${timeoutMs}ms`));
            });
            req.on('error', reject);
            req.write(data);
            req.end();
        });
    }

    async sendEmail({ to, subject, html, text, idempotencyKey, tags }) {
        const policy = this.evaluateDeliveryPolicy(to);
        if (!policy.allowed) {
            return { skipped: true, code: policy.code, status: policy.status, reason: policy.reason };
        }

        const safeSubject = stripNewlines(subject);
        const safeTo = stripNewlines(to);
        const safeFrom = stripNewlines(this.emailFrom);
        const safeReplyTo = stripNewlines(this.replyTo);

        if (this.emailProvider === 'resend') {
            const apiKey = process.env.RESEND_API_KEY;
            if (!apiKey || isPlaceholderValue(apiKey)) {
                return { skipped: true, code: 'MISSING_RESEND_API_KEY', status: 'skipped_unconfigured', reason: 'RESEND_API_KEY missing.' };
            }
            const headers = { 'Authorization': `Bearer ${apiKey}` };
            if (idempotencyKey) {
                headers['Idempotency-Key'] = String(idempotencyKey).slice(0, 256);
            }
            const payload = {
                from: safeFrom,
                to: [safeTo],
                reply_to: safeReplyTo,
                subject: safeSubject,
                html,
                text
            };
            if (Array.isArray(tags) && tags.length > 0) {
                payload.tags = tags;
            }
            return this.postJson('https://api.resend.com/emails', headers, payload);
        }

        if (this.emailProvider === 'brevo') {
            const apiKey = process.env.BREVO_API_KEY;
            if (!apiKey) return { skipped: true, code: 'MISSING_BREVO_KEY', status: 'skipped_unconfigured', reason: 'BREVO_API_KEY missing.' };
            return this.postJson('https://api.brevo.com/v3/smtp/email', {
                'api-key': apiKey
            }, {
                sender: { name: 'Cube Cad Center', email: safeFrom.replace(/.*<([^>]+)>.*/, '$1') },
                to: [{ email: safeTo }],
                replyTo: { email: safeReplyTo },
                subject: safeSubject,
                htmlContent: html,
                textContent: text
            });
        }

        if (this.emailProvider === 'nodemailer') {
            const nodemailer = require('nodemailer');
            const transporter = nodemailer.createTransport({
                host: process.env.SMTP_HOST || 'localhost',
                port: Number(process.env.SMTP_PORT) || 587,
                secure: process.env.SMTP_SECURE === 'true',
                auth: {
                    user: process.env.SMTP_USER,
                    pass: process.env.SMTP_PASS
                }
            });
            return transporter.sendMail({
                from: safeFrom,
                to: safeTo,
                replyTo: safeReplyTo,
                subject: safeSubject,
                text,
                html
            });
        }

        return { skipped: true, code: 'UNKNOWN_PROVIDER', status: 'skipped_unconfigured', reason: `Unknown EMAIL_PROVIDER '${this.emailProvider}'` };
    }

    buildEmailForEvent(eventType, appointment) {
        const bookingRef = String(appointment.bookingRef || appointment.booking_ref || appointment.id || '');
        const rawName = String(appointment.name || 'Student').trim();
        const rawProgram = String(appointment.program || appointment.service || 'Career Counseling').trim();
        const rawDate = String(appointment.date || '').trim();
        const rawTimeSlot = String(appointment.timeSlot || appointment.time_slot || '').trim();
        const branchInfo = resolveBranchInfo(appointment.branch);
        const istDate = formatISTDate(rawDate);
        const istDateTime = formatISTDateTime(rawDate, rawTimeSlot);

        const safeName = escapeHtml(rawName);
        const safeRef = escapeHtml(bookingRef);
        const safeProgram = escapeHtml(rawProgram);
        const safeBranch = escapeHtml(branchInfo.label);
        const safeAddress = escapeHtml(branchInfo.address);
        const safeDateTime = escapeHtml(istDateTime);

        if (eventType === 'customer_request_received') {
            const subject = 'Booking request received — Cube CAD Center';
            const bodyHtml = `
<p style="font-size:16px;margin:0 0 14px 0;">Hi <strong>${safeName}</strong>,</p>
<p style="font-size:14px;line-height:1.6;color:#374151;margin:0 0 20px 0;">
  We have received your counseling / demo session request. Your booking is currently <strong>awaiting admin approval</strong> (not yet confirmed) and our team will email you once your slot is reviewed.
</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#F9FAFB;border:1px solid #E5E7EB;border-radius:12px;padding:18px;margin:0 0 22px 0;">
  <tr><td style="padding:6px 0;font-size:13px;color:#6B7280;width:135px;">Booking Reference</td><td style="padding:6px 0;font-size:14px;font-weight:700;color:#C45100;font-family:monospace;">${safeRef}</td></tr>
  <tr><td style="padding:6px 0;font-size:13px;color:#6B7280;">Program</td><td style="padding:6px 0;font-size:14px;font-weight:600;color:#111827;">${safeProgram}</td></tr>
  <tr><td style="padding:6px 0;font-size:13px;color:#6B7280;">Requested Date &amp; Time</td><td style="padding:6px 0;font-size:14px;font-weight:600;color:#111827;">${safeDateTime}</td></tr>
  <tr><td style="padding:6px 0;font-size:13px;color:#6B7280;">Branch</td><td style="padding:6px 0;font-size:14px;color:#111827;">${safeBranch}${safeAddress ? `<div style="font-size:12px;color:#6B7280;margin-top:2px;">${safeAddress}</div>` : ''}</td></tr>
  <tr><td style="padding:6px 0;font-size:13px;color:#6B7280;">Current Status</td><td style="padding:6px 0;"><span style="display:inline-block;background-color:#FEF3C7;color:#92400E;font-size:12px;font-weight:700;padding:3px 9px;border-radius:999px;">Pending Approval</span></td></tr>
</table>
<p style="font-size:13px;color:#4B5563;line-height:1.6;margin:0;">
  Need changes before confirmation? Reply to <a href="mailto:info@cubecadcenter.com" style="color:#C45100;font-weight:600;">info@cubecadcenter.com</a> or call <a href="tel:+919978999694" style="color:#C45100;font-weight:600;">+91 99789 99694</a>.
</p>`;
            const html = wrapBrandedEmail({
                title: subject,
                preheader: `Request ${bookingRef} received and awaiting admin approval.`,
                badgeText: 'Pending Approval',
                badgeBg: '#FEF3C7',
                badgeColor: '#92400E',
                bodyHtml,
                siteUrl: this.siteUrl,
                assetBaseUrl: this.assetBaseUrl
            });
            const text = [
                `Hi ${rawName},`,
                '',
                'We have received your booking request at Cube CAD Center. It is currently Pending approval (awaiting admin review and not yet confirmed).',
                '',
                `Booking Reference: ${bookingRef}`,
                `Program: ${rawProgram}`,
                `Requested Date & Time: ${istDateTime}`,
                `Branch: ${branchInfo.label}${branchInfo.address ? ` (${branchInfo.address})` : ''}`,
                'Status: Pending approval',
                '',
                'Questions? Reply to info@cubecadcenter.com or call +91 99789 99694.',
                'Cube CAD Center, Ahmedabad'
            ].join('\n');

            return { subject, html, text };
        }

        if (eventType === 'admin_new_booking') {
            const safeCustomerHeaderName = stripNewlines(rawName || 'Student');
            const subject = `New booking request — ${safeCustomerHeaderName}`;
            const reviewUrl = `${this.siteUrl}/admin.html?booking=${encodeURIComponent(bookingRef)}#appointments`;
            const bodyHtml = `
<p style="font-size:15px;font-weight:700;margin:0 0 12px 0;color:#111827;">New Booking Request Awaiting Review</p>
<p style="font-size:14px;line-height:1.6;color:#374151;margin:0 0 18px 0;">
  A student submitted a booking request. Sign in to the Admin Dashboard to review and approve or reschedule the slot.
</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#F9FAFB;border:1px solid #E5E7EB;border-radius:12px;padding:18px;margin:0 0 22px 0;">
  <tr><td style="padding:5px 0;font-size:13px;color:#6B7280;width:135px;">Booking Reference</td><td style="padding:5px 0;font-size:14px;font-weight:700;color:#C45100;font-family:monospace;">${safeRef}</td></tr>
  <tr><td style="padding:5px 0;font-size:13px;color:#6B7280;">Customer Name</td><td style="padding:5px 0;font-size:14px;font-weight:600;color:#111827;">${safeName}</td></tr>
  <tr><td style="padding:5px 0;font-size:13px;color:#6B7280;">Phone</td><td style="padding:5px 0;font-size:14px;color:#111827;">${escapeHtml(appointment.phone || 'Not provided')}</td></tr>
  <tr><td style="padding:5px 0;font-size:13px;color:#6B7280;">Email</td><td style="padding:5px 0;font-size:14px;color:#111827;">${escapeHtml(appointment.email || 'Not provided')}</td></tr>
  <tr><td style="padding:5px 0;font-size:13px;color:#6B7280;">Program</td><td style="padding:5px 0;font-size:14px;font-weight:600;color:#111827;">${safeProgram}</td></tr>
  <tr><td style="padding:5px 0;font-size:13px;color:#6B7280;">Requested Date &amp; Time</td><td style="padding:5px 0;font-size:14px;font-weight:600;color:#111827;">${safeDateTime}</td></tr>
  <tr><td style="padding:5px 0;font-size:13px;color:#6B7280;">Branch</td><td style="padding:5px 0;font-size:14px;color:#111827;">${safeBranch}</td></tr>
  <tr><td style="padding:5px 0;font-size:13px;color:#6B7280;">Notes</td><td style="padding:5px 0;font-size:13px;color:#374151;">${escapeHtml(appointment.notes || 'None')}</td></tr>
</table>
<p style="margin:0 0 14px 0;">
  <a href="${escapeHtml(reviewUrl)}" style="display:inline-block;background-color:#C45100;color:#FFFFFF;text-decoration:none;padding:12px 22px;border-radius:999px;font-size:14px;font-weight:700;">Review in Admin Dashboard</a>
</p>
<p style="font-size:12px;color:#6B7280;margin:0;">Admin authentication is required before any booking can be approved.</p>`;
            const html = wrapBrandedEmail({
                title: subject,
                preheader: `New booking ${bookingRef} from ${safeCustomerHeaderName}`,
                badgeText: 'Action Required',
                badgeBg: '#FFF7ED',
                badgeColor: '#C45100',
                bodyHtml,
                siteUrl: this.siteUrl,
                assetBaseUrl: this.assetBaseUrl
            });
            const text = [
                `New booking request — ${safeCustomerHeaderName}`,
                '',
                `Booking Reference: ${bookingRef}`,
                `Name: ${rawName}`,
                `Phone: ${appointment.phone || 'Not provided'}`,
                `Email: ${appointment.email || 'Not provided'}`,
                `Program: ${rawProgram}`,
                `Requested Date & Time: ${istDateTime}`,
                `Branch: ${branchInfo.label}`,
                `Notes: ${appointment.notes || 'None'}`,
                '',
                `Review in Admin Dashboard (requires admin sign-in): ${reviewUrl}`
            ].join('\n');

            return { subject, html, text };
        }

        if (eventType === 'customer_booking_confirmed') {
            const subject = 'Your booking is confirmed — Cube CAD Center';
            const summaryLinePlain = `Hi ${rawName}, your booking for ${rawProgram} is confirmed for ${istDate || rawDate} at ${rawTimeSlot} IST. Your booking reference is ${bookingRef}.`;
            const bodyHtml = `
<p style="font-size:16px;margin:0 0 14px 0;">Hi <strong>${safeName}</strong>,</p>
<p style="font-size:15px;line-height:1.6;color:#111827;margin:0 0 20px 0;">
  Your booking for <strong>${safeProgram}</strong> is confirmed for <strong>${escapeHtml(istDate || rawDate)} at ${escapeHtml(rawTimeSlot)} IST</strong> (Asia/Kolkata). Your booking reference is <strong style="color:#C45100;font-family:monospace;">${safeRef}</strong>.
</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#F9FAFB;border:1px solid #E5E7EB;border-radius:12px;padding:18px;margin:0 0 22px 0;">
  <tr><td style="padding:6px 0;font-size:13px;color:#6B7280;width:135px;">Booking Reference</td><td style="padding:6px 0;font-size:14px;font-weight:700;color:#C45100;font-family:monospace;">${safeRef}</td></tr>
  <tr><td style="padding:6px 0;font-size:13px;color:#6B7280;">Program</td><td style="padding:6px 0;font-size:14px;font-weight:600;color:#111827;">${safeProgram}</td></tr>
  <tr><td style="padding:6px 0;font-size:13px;color:#6B7280;">Confirmed Date &amp; Time</td><td style="padding:6px 0;font-size:14px;font-weight:700;color:#111827;">${safeDateTime}</td></tr>
  <tr><td style="padding:6px 0;font-size:13px;color:#6B7280;">Branch</td><td style="padding:6px 0;font-size:14px;color:#111827;">${safeBranch}${safeAddress ? `<div style="font-size:12px;color:#6B7280;margin-top:2px;">${safeAddress}</div>` : ''}</td></tr>
  <tr><td style="padding:6px 0;font-size:13px;color:#6B7280;">Status</td><td style="padding:6px 0;"><span style="display:inline-block;background-color:#DCFCE7;color:#166534;font-size:12px;font-weight:700;padding:3px 9px;border-radius:999px;">Confirmed</span></td></tr>
</table>
${branchInfo.mapsUrl ? `<p style="margin:0 0 18px 0;"><a href="${escapeHtml(branchInfo.mapsUrl)}" style="display:inline-block;background-color:#C45100;color:#FFFFFF;text-decoration:none;padding:11px 20px;border-radius:999px;font-size:13px;font-weight:700;">Open Campus Location</a></p>` : ''}
<p style="font-size:13px;color:#4B5563;line-height:1.6;margin:0;">
  We look forward to welcoming you. For rescheduling, call <a href="tel:+919978999694" style="color:#C45100;font-weight:600;">+91 99789 99694</a> or email <a href="mailto:info@cubecadcenter.com" style="color:#C45100;font-weight:600;">info@cubecadcenter.com</a>.
</p>`;
            const html = wrapBrandedEmail({
                title: subject,
                preheader: summaryLinePlain,
                badgeText: 'Confirmed',
                badgeBg: '#DCFCE7',
                badgeColor: '#166534',
                bodyHtml,
                siteUrl: this.siteUrl,
                assetBaseUrl: this.assetBaseUrl
            });
            const text = [
                summaryLinePlain,
                '',
                `Timezone: Asia/Kolkata (IST)`,
                `Branch: ${branchInfo.label}${branchInfo.address ? ` — ${branchInfo.address}` : ''}`,
                branchInfo.mapsUrl ? `Map: ${branchInfo.mapsUrl}` : '',
                '',
                'Questions? Call +91 99789 99694 or reply to info@cubecadcenter.com.',
                'Cube CAD Center, Ahmedabad'
            ].filter(Boolean).join('\n');

            return { subject, html, text };
        }

        // Cancelled status notification
        const subject = `Booking cancelled — Cube CAD Center`;
        const bodyHtml = `
<p style="font-size:16px;margin:0 0 14px 0;">Hi <strong>${safeName}</strong>,</p>
<p style="font-size:14px;line-height:1.6;color:#374151;margin:0 0 20px 0;">
  Your booking for <strong>${safeProgram}</strong> scheduled for ${safeDateTime} (Reference: <strong style="font-family:monospace;">${safeRef}</strong>) has been cancelled.
</p>
<p style="font-size:13px;color:#4B5563;margin:0;">
  To book a new slot, visit our website or contact <a href="mailto:info@cubecadcenter.com" style="color:#C45100;font-weight:600;">info@cubecadcenter.com</a>.
</p>`;
        const html = wrapBrandedEmail({
            title: subject,
            preheader: `Booking ${bookingRef} cancelled.`,
            badgeText: 'Cancelled',
            badgeBg: '#FEE2E2',
            badgeColor: '#991B1B',
            bodyHtml,
            siteUrl: this.siteUrl,
            assetBaseUrl: this.assetBaseUrl
        });
        const text = `Hi ${rawName},\n\nYour booking for ${rawProgram} scheduled for ${istDateTime} (Reference: ${bookingRef}) has been cancelled.\n\nTo book again, reply to info@cubecadcenter.com or call +91 99789 99694.\nCube CAD Center, Ahmedabad`;
        return { subject, html, text };
    }

    buildInitialBookingJobs(appointment) {
        const bookingRef = String(appointment.bookingRef || appointment.booking_ref || appointment.id || '').trim();
        const nowIso = new Date().toISOString();
        const jobs = [];
        const snapshot = {
            bookingRef,
            booking_ref: bookingRef,
            name: String(appointment.name || ''),
            email: String(appointment.email || ''),
            phone: String(appointment.phone || ''),
            program: String(appointment.program || appointment.service || ''),
            branch: String(appointment.branch || ''),
            date: String(appointment.date || ''),
            time_slot: String(appointment.time_slot || appointment.timeSlot || ''),
            notes: String(appointment.notes || ''),
            status: 'Pending'
        };

        if (appointment.email && String(appointment.email).includes('@')) {
            jobs.push({
                id: `${bookingRef}__customer_request_received`,
                booking_ref: bookingRef,
                event_type: 'customer_request_received',
                audience: 'customer',
                recipient_email: String(appointment.email).toLowerCase().trim(),
                recipient_masked: maskEmail(appointment.email),
                status: 'pending',
                retryable: true,
                attempts: 0,
                max_attempts: 3,
                provider: this.emailProvider,
                provider_message_id: '',
                idempotency_key: `booking-${bookingRef}-customer_request_received`,
                payload: snapshot,
                last_event_type: 'queued',
                last_error: '',
                next_retry_at: nowIso,
                created_at: nowIso,
                updated_at: nowIso
            });
        }

        jobs.push({
            id: `${bookingRef}__admin_new_booking`,
            booking_ref: bookingRef,
            event_type: 'admin_new_booking',
            audience: 'admin',
            recipient_email: String(this.adminEmail).toLowerCase().trim(),
            recipient_masked: maskEmail(this.adminEmail),
            status: 'pending',
            retryable: true,
            attempts: 0,
            max_attempts: 3,
            provider: this.emailProvider,
            provider_message_id: '',
            idempotency_key: `booking-${bookingRef}-admin_new_booking`,
            payload: snapshot,
            last_event_type: 'queued',
            last_error: '',
            next_retry_at: nowIso,
            created_at: nowIso,
            updated_at: nowIso
        });

        return jobs;
    }

    buildConfirmationJobs(savedAppointment) {
        const bookingRef = String(savedAppointment.bookingRef || savedAppointment.booking_ref || savedAppointment.id || '').trim();
        if (!savedAppointment.email || !String(savedAppointment.email).includes('@')) {
            return [];
        }
        const nowIso = new Date().toISOString();
        const snapshot = {
            bookingRef,
            booking_ref: bookingRef,
            name: String(savedAppointment.name || ''),
            email: String(savedAppointment.email || ''),
            phone: String(savedAppointment.phone || ''),
            program: String(savedAppointment.program || savedAppointment.service || ''),
            branch: String(savedAppointment.branch || ''),
            date: String(savedAppointment.date || ''),
            time_slot: String(savedAppointment.time_slot || savedAppointment.timeSlot || ''),
            status: 'Confirmed'
        };

        return [{
            id: `${bookingRef}__customer_booking_confirmed`,
            booking_ref: bookingRef,
            event_type: 'customer_booking_confirmed',
            audience: 'customer',
            recipient_email: String(savedAppointment.email).toLowerCase().trim(),
            recipient_masked: maskEmail(savedAppointment.email),
            status: 'pending',
            retryable: true,
            attempts: 0,
            max_attempts: 3,
            provider: this.emailProvider,
            provider_message_id: '',
            idempotency_key: `booking-${bookingRef}-customer_booking_confirmed`,
            payload: snapshot,
            last_event_type: 'queued',
            last_error: '',
            next_retry_at: nowIso,
            created_at: nowIso,
            updated_at: nowIso
        }];
    }

    async dispatchJob(job, store, opts = {}) {
        if (!job || !job.id) return { skipped: true, reason: 'invalid_job' };

        let workingJob = job;
        if (store && typeof store.claimJob === 'function') {
            const claimRes = await store.claimJob(job.id, opts);
            if (!claimRes || !claimRes.claimed) {
                return { skipped: true, reason: claimRes?.reason || 'not_claimed', job: claimRes?.job || job };
            }
            workingJob = claimRes.job;
        }

        const recipient = workingJob.audience === 'admin'
            ? (this.adminEmail || workingJob.recipient_email)
            : workingJob.recipient_email;

        const tpl = this.buildEmailForEvent(workingJob.event_type, workingJob.payload || {});
        const policy = this.evaluateDeliveryPolicy(recipient);
        if (!policy.allowed) {
            if (store && typeof store.updateJob === 'function') {
                await store.updateJob(workingJob.id, {
                    status: policy.status,
                    retryable: policy.status === 'skipped_unconfigured',
                    last_event_type: policy.code.toLowerCase(),
                    last_error: policy.reason
                });
            }
            return { skipped: true, status: policy.status, reason: policy.reason };
        }

        const attemptSend = () => this.sendEmail({
            to: recipient,
            subject: tpl.subject,
            html: tpl.html,
            text: tpl.text,
            idempotencyKey: workingJob.idempotency_key || workingJob.id,
            tags: [
                { name: 'event_type', value: String(workingJob.event_type || 'booking').replace(/[^a-zA-Z0-9_-]/g, '_') },
                { name: 'booking_ref', value: String(workingJob.booking_ref || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_') }
            ]
        });

        try {
            let result = await attemptSend();
            if (result && result.skipped) {
                if (store && typeof store.updateJob === 'function') {
                    await store.updateJob(workingJob.id, {
                        status: result.status || 'skipped_unconfigured',
                        retryable: result.status !== 'skipped_preview',
                        last_event_type: (result.code || 'skipped').toLowerCase(),
                        last_error: result.reason || ''
                    });
                }
                return result;
            }
            const nowIso = new Date().toISOString();
            const updated = {
                status: 'provider_accepted',
                provider_message_id: String(result?.id || result?.messageId || ''),
                retryable: false,
                last_event_type: 'api.accepted',
                last_error: '',
                accepted_at: nowIso,
                next_retry_at: ''
            };
            if (store && typeof store.updateJob === 'function') {
                await store.updateJob(workingJob.id, updated);
            }
            return { accepted: true, ...updated };
        } catch (err1) {
            const sc = Number(err1?.statusCode || 0);
            const transient = !sc || sc === 429 || sc >= 500;
            if (transient && !opts.skipImmediateRetry) {
                try {
                    await new Promise(r => setTimeout(r, 350));
                    const retryRes = await attemptSend();
                    const nowIso = new Date().toISOString();
                    const updated = {
                        status: 'provider_accepted',
                        provider_message_id: String(retryRes?.id || retryRes?.messageId || ''),
                        retryable: false,
                        last_event_type: 'api.accepted',
                        last_error: '',
                        accepted_at: nowIso,
                        next_retry_at: ''
                    };
                    if (store && typeof store.updateJob === 'function') {
                        await store.updateJob(workingJob.id, updated);
                    }
                    return { accepted: true, ...updated };
                } catch (err2) {
                    err1 = err2;
                }
            }

            const finalCode = Number(err1?.statusCode || 0);
            const isPermanentClientError = finalCode === 400 || finalCode === 401 || finalCode === 403 || finalCode === 422;
            const attempts = Number(workingJob.attempts || 1);
            const maxAttempts = Number(workingJob.max_attempts || 3);
            const canRetryLater = !isPermanentClientError && attempts < maxAttempts;
            const backoffMs = attempts <= 1 ? 5 * 60 * 1000 : 30 * 60 * 1000;
            const cleanErr = sanitizeErrorMessage(err1?.message);
            console.error(`[Notification Failure] ${workingJob.id} (${maskEmail(recipient)}): ${cleanErr}`);

            const failedPatch = {
                status: 'failed',
                retryable: canRetryLater,
                last_event_type: 'api.error',
                last_error: cleanErr,
                next_retry_at: canRetryLater ? new Date(Date.now() + backoffMs).toISOString() : ''
            };
            if (store && typeof store.updateJob === 'function') {
                await store.updateJob(workingJob.id, failedPatch);
            }
            return { failed: true, error: cleanErr, ...failedPatch };
        }
    }

    async dispatchJobs(jobs, store, opts = {}) {
        if (!Array.isArray(jobs) || jobs.length === 0) return [];
        const settled = await Promise.allSettled(
            jobs.map(job => this.dispatchJob(job, store, opts))
        );
        return settled.map(s => (s.status === 'fulfilled' ? s.value : { failed: true, error: sanitizeErrorMessage(s.reason?.message) }));
    }

    verifyResendWebhookSignature(rawBody, headers = {}, webhookSecret = process.env.RESEND_WEBHOOK_SECRET) {
        if (!webhookSecret || isPlaceholderValue(webhookSecret)) {
            return { valid: false, status: 503, error: 'RESEND_WEBHOOK_SECRET is not configured' };
        }

        const normHeaders = {};
        for (const [k, v] of Object.entries(headers || {})) {
            normHeaders[String(k).toLowerCase()] = Array.isArray(v) ? v[0] : v;
        }
        const svixId = String(normHeaders['svix-id'] || '').trim();
        const svixTs = String(normHeaders['svix-timestamp'] || '').trim();
        const svixSig = String(normHeaders['svix-signature'] || '').trim();
        if (!svixId || !svixTs || !svixSig) {
            return { valid: false, status: 400, error: 'Missing required svix webhook headers' };
        }

        const tsNum = Number(svixTs);
        if (!Number.isFinite(tsNum)) {
            return { valid: false, status: 400, error: 'Invalid svix-timestamp header' };
        }
        const nowSec = Math.floor(Date.now() / 1000);
        if (Math.abs(nowSec - tsNum) > 300) {
            return { valid: false, status: 400, error: 'Webhook timestamp outside 5-minute tolerance window' };
        }

        const secretPart = String(webhookSecret).trim().replace(/^whsec_/, '');
        const keyBytes = Buffer.from(secretPart, 'base64');
        const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
        const signedContent = `${svixId}.${svixTs}.${bodyStr}`;
        const expectedBuf = crypto.createHmac('sha256', keyBytes).update(signedContent).digest();

        const candidates = svixSig.split(/\s+/).filter(Boolean);
        let matched = false;
        for (const token of candidates) {
            const parts = token.split(',');
            if (parts.length !== 2 || parts[0] !== 'v1') continue;
            const sigBuf = Buffer.from(parts[1], 'base64');
            if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) {
                matched = true;
                break;
            }
        }
        if (!matched) {
            return { valid: false, status: 401, error: 'Invalid webhook signature' };
        }

        let payload = null;
        try {
            payload = JSON.parse(bodyStr);
        } catch (e) {
            return { valid: false, status: 400, error: 'Invalid JSON webhook body' };
        }
        return { valid: true, svixId, payload };
    }

    async sendSms({ phone, messageText, templateId }) {
        if (!this.smsEnabled || !this.dltValid || !phone) return { skipped: true };

        const cleanDigits = String(phone).replace(/\D/g, '');
        const recipient = cleanDigits.length === 12 && cleanDigits.startsWith('91')
            ? cleanDigits.slice(2)
            : cleanDigits.slice(-10);

        if (!/^[6-9]\d{9}$/.test(recipient)) {
            console.warn(`[SMS Warning] Invalid recipient phone format: ${maskPhone(recipient)}`);
            return { skipped: true };
        }

        const senderId = process.env.SMS_SENDER_ID;

        if (this.smsProvider === 'msg91') {
            const authKey = process.env.MSG91_AUTH_KEY;
            if (!authKey) return { skipped: true };
            return this.postJson('https://api.msg91.com/api/v2/sendsms', { 'authkey': authKey }, {
                sender: senderId,
                route: '4',
                country: '91',
                dlt_te_id: templateId,
                sms: [{ message: messageText, to: [recipient] }]
            });
        }

        if (this.smsProvider === 'fast2sms') {
            const apiKey = process.env.FAST2SMS_API_KEY;
            if (!apiKey) return { skipped: true };
            return this.postJson('https://www.fast2sms.com/dev/bulkV2', { 'authorization': apiKey }, {
                route: 'dlt',
                sender_id: senderId,
                message: templateId,
                flash: 0,
                numbers: recipient
            });
        }

        return { skipped: true };
    }

    dispatchSmsForEvent(eventType, appointment) {
        if (!this.smsEnabled || !this.dltValid || !appointment || !appointment.phone) return;
        const appointmentId = appointment.bookingRef || appointment.booking_ref || String(appointment.id || '');
        const formattedDateTime = formatISTDateTime(appointment.date, appointment.timeSlot || appointment.time_slot);
        if (eventType === 'customer_request_received') {
            const dltTemplateId = process.env.DLT_TEMPLATE_ID_RECEIVED || process.env.DLT_TEMPLATE_ID_BOOKING;
            const smsText = `Hi ${String(appointment.name || '').slice(0, 20)}, your Cube Cad Center appointment request ${appointmentId} for ${(appointment.program || 'Counseling').slice(0, 25)} at ${String(appointment.branch || '').slice(0, 20)} is received. We will confirm shortly. Call 9978999694`;
            this.dispatchWithRetry(() => this.sendSms({ phone: appointment.phone, messageText: smsText, templateId: dltTemplateId }), `Student SMS (${maskPhone(appointment.phone)})`);
            if (this.adminPhone) {
                this.dispatchWithRetry(() => this.sendSms({ phone: this.adminPhone, messageText: `New CCC Request ${appointmentId}: ${String(appointment.name || '').slice(0, 15)}, ${appointment.phone}, ${formattedDateTime}. Call 9978999694`, templateId: dltTemplateId }), `Admin SMS (${maskPhone(this.adminPhone)})`);
            }
        } else if (eventType === 'customer_booking_confirmed') {
            const templateId = process.env.DLT_TEMPLATE_ID_CONFIRMED;
            const smsText = `Hi ${String(appointment.name || '').slice(0, 15)}, your appointment ${appointmentId} at Cube Cad Center ${String(appointment.branch || '').slice(0, 15)} on ${formattedDateTime.slice(0, 20)} is confirmed. See you there! Call 9978999694`;
            this.dispatchWithRetry(() => this.sendSms({ phone: appointment.phone, messageText: smsText, templateId }), `Student confirmation SMS (${maskPhone(appointment.phone)})`);
        } else if (eventType === 'customer_booking_cancelled') {
            const templateId = process.env.DLT_TEMPLATE_ID_CANCELLED;
            const smsText = `Hi ${String(appointment.name || '').slice(0, 15)}, your appointment ${appointmentId} at Cube Cad Center on ${formattedDateTime.slice(0, 20)} has been cancelled. To reschedule, visit cubecadcenter.co`;
            this.dispatchWithRetry(() => this.sendSms({ phone: appointment.phone, messageText: smsText, templateId }), `Student cancellation SMS (${maskPhone(appointment.phone)})`);
        }
    }

    // Legacy compatibility wrappers (used by unit tests & SQLite fallback paths)
    async notifyAppointmentCreated(appointment) {
        const appointmentId = appointment.bookingRef || appointment.booking_ref || String(appointment.id);
        const idempotencyKey = `${appointmentId}:request_received`;
        if (legacyIdempotencyStore.has(idempotencyKey)) {
            return { idempotentSkipped: true };
        }
        legacyIdempotencyStore.add(idempotencyKey);

        const jobs = this.buildInitialBookingJobs(appointment);
        for (const job of jobs) {
            const tpl = this.buildEmailForEvent(job.event_type, job.payload);
            const desc = job.audience === 'admin'
                ? `Admin email (${maskEmail(this.adminEmail)})`
                : `Student email (${maskEmail(job.recipient_email)})`;
            this.dispatchWithRetry(() => this.sendEmail({
                to: job.audience === 'admin' ? this.adminEmail : job.recipient_email,
                subject: tpl.subject,
                html: tpl.html,
                text: tpl.text,
                idempotencyKey: job.idempotency_key
            }), desc);
        }

        const dltTemplateId = process.env.DLT_TEMPLATE_ID_RECEIVED || process.env.DLT_TEMPLATE_ID_BOOKING;
        const formattedDateTime = formatISTDateTime(appointment.date, appointment.timeSlot || appointment.time_slot);
        const smsText = `Hi ${String(appointment.name || '').slice(0, 20)}, your Cube Cad Center appointment request ${appointmentId} for ${(appointment.program || 'Counseling').slice(0, 25)} at ${String(appointment.branch || '').slice(0, 20)} is received. We will confirm shortly. Call 9978999694`;
        this.dispatchWithRetry(() => this.sendSms({
            phone: appointment.phone,
            messageText: smsText,
            templateId: dltTemplateId
        }), `Student SMS (${maskPhone(appointment.phone)})`);

        if (this.adminPhone) {
            this.dispatchWithRetry(() => this.sendSms({
                phone: this.adminPhone,
                messageText: `New CCC Request ${appointmentId}: ${String(appointment.name || '').slice(0, 15)}, ${appointment.phone}, ${formattedDateTime}. Call 9978999694`,
                templateId: dltTemplateId
            }), `Admin SMS (${maskPhone(this.adminPhone)})`);
        }

        return { dispatched: true };
    }

    async notifyStatusChange(appointment, newStatus) {
        const appointmentId = appointment.bookingRef || appointment.booking_ref || String(appointment.id);
        const idempotencyKey = `${appointmentId}:${String(newStatus || '').toLowerCase()}`;
        if (legacyIdempotencyStore.has(idempotencyKey)) {
            return { idempotentSkipped: true };
        }
        legacyIdempotencyStore.add(idempotencyKey);

        const isConfirmed = newStatus === 'Confirmed';
        const isCancelled = newStatus === 'Cancelled' || newStatus === 'Rejected';
        const formattedDateTime = formatISTDateTime(appointment.date, appointment.timeSlot || appointment.time_slot);

        if (appointment.email) {
            const evType = isConfirmed ? 'customer_booking_confirmed' : 'customer_booking_cancelled';
            const tpl = this.buildEmailForEvent(evType, { ...appointment, bookingRef: appointmentId });
            this.dispatchWithRetry(() => this.sendEmail({
                to: appointment.email,
                subject: tpl.subject,
                html: tpl.html,
                text: tpl.text,
                idempotencyKey: `booking-${appointmentId}-${evType}`
            }), `Student status update email (${maskEmail(appointment.email)})`);
        }

        if (isConfirmed) {
            const templateId = process.env.DLT_TEMPLATE_ID_CONFIRMED;
            const smsText = `Hi ${String(appointment.name || '').slice(0, 15)}, your appointment ${appointmentId} at Cube Cad Center ${String(appointment.branch || '').slice(0, 15)} on ${formattedDateTime.slice(0, 20)} is confirmed. See you there! Call 9978999694`;
            this.dispatchWithRetry(() => this.sendSms({
                phone: appointment.phone,
                messageText: smsText,
                templateId
            }), `Student confirmation SMS (${maskPhone(appointment.phone)})`);
        } else if (isCancelled) {
            const templateId = process.env.DLT_TEMPLATE_ID_CANCELLED;
            const smsText = `Hi ${String(appointment.name || '').slice(0, 15)}, your appointment ${appointmentId} at Cube Cad Center on ${formattedDateTime.slice(0, 20)} has been cancelled. To reschedule, visit cubecadcenter.co`;
            this.dispatchWithRetry(() => this.sendSms({
                phone: appointment.phone,
                messageText: smsText,
                templateId
            }), `Student cancellation SMS (${maskPhone(appointment.phone)})`);
        }

        return { dispatched: true };
    }

    dispatchWithRetry(fn, description) {
        setImmediate(async () => {
            try {
                await fn();
            } catch (err1) {
                console.warn(`[Notification] 1st attempt failed for ${description}: ${sanitizeErrorMessage(err1.message)}. Retrying in 1.5s...`);
                setTimeout(async () => {
                    try {
                        await fn();
                    } catch (err2) {
                        console.error(`[Notification Error] 2nd attempt failed for ${description}: ${sanitizeErrorMessage(err2.message)}`);
                    }
                }, 1500);
            }
        });
    }
}

module.exports = new NotificationService();
module.exports.NotificationService = NotificationService;
module.exports.maskPhone = maskPhone;
module.exports.maskEmail = maskEmail;
module.exports.escapeHtml = escapeHtml;
module.exports.stripNewlines = stripNewlines;
module.exports.formatISTDateTime = formatISTDateTime;
module.exports.formatISTDate = formatISTDate;
module.exports.resolveBranchInfo = resolveBranchInfo;
