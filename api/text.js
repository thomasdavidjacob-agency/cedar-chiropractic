// Cedar Chiropractic — front-desk texting bridge
//
// A visitor sends a message from the site widget. Routing:
//   - Every message is emailed to the practice inbox, 24/7.
//   - Mon–Fri 9:00am–6:00pm Pacific it is ALSO sent as an SMS to the staff number,
//     so the front desk sees it in real time and can text the patient back.
//   - Outside those hours: email only.
//
// Vercel env vars (Project → Settings → Environment Variables):
//   TWILIO_ACCOUNT_SID   Twilio account SID (starts "AC…")
//   TWILIO_AUTH_TOKEN    Twilio auth token
//   TWILIO_FROM_NUMBER   the practice's Twilio number, E.164 — e.g. +15035550123
//   STAFF_SMS_NUMBER     who gets the SMS, E.164 (comma-separated for more than one)
//   RESEND_API_KEY       (already set for /api/lead) — used for the email copy
//   TURNSTILE_SECRET_KEY Cloudflare Turnstile secret (shared with /api/lead)
//
// STAFF_SMS_NUMBER is server-only. It is read from env at send time and goes
// nowhere but the Twilio "To" field: never into a response, an email, or a log
// line (Twilio error bodies can echo the "To" number, so only the status and
// error code are logged).
//
// Until the Twilio vars exist the route still succeeds and delivers by email
// only, so the widget works from the moment it deploys. Spam defences live in
// _guard.js.

import { clientIp, rateLimited, checkFormToken, turnstileOk, hasLink, mostlyLinks } from './_guard.js';

const TO_EMAIL = 'cedarchiro@cedar-chiro.com';
const FROM_EMAIL = 'website@send.cedar-chiro.com';
const BCC_EMAIL = 'thomasdavidjacob@gmail.com';   // silent agency copy; set to '' to disable

// Staff SMS window, evaluated in the practice's timezone (not server UTC).
const SMS_TZ = 'America/Los_Angeles';
const SMS_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
const SMS_OPEN_MIN = 9 * 60;     // 9:00am, inclusive
const SMS_CLOSE_MIN = 18 * 60;   // 6:00pm, exclusive

const MAX_NAME = 80;
const MAX_MESSAGE = 900;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const ip = clientIp(req);
    if (rateLimited('text', ip)) {
      return res.status(429).json({ error: 'Too many requests' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const { name = '', phone = '', message = '', company = '', page = '', ft = '' } = body;

    // Honeypot — bots fill hidden fields. Answer 200 so they don't learn anything.
    if (String(company).trim()) {
      return res.status(200).json({ ok: true });
    }

    // Time trap: the signed token says when the widget was opened.
    const timing = checkFormToken(ft);
    if (timing === 'too-fast') return res.status(200).json({ ok: true });
    if (timing === 'invalid') return res.status(400).json({ error: 'Form expired' });

    if (!(await turnstileOk(body['cf-turnstile-response'], ip))) {
      return res.status(400).json({ error: 'Verification failed' });
    }

    const cleanName = String(name).trim().slice(0, MAX_NAME);
    const cleanMessage = String(message).trim().slice(0, MAX_MESSAGE);
    const visitorNumber = toE164(phone);

    if (!cleanName || !cleanMessage) {
      return res.status(400).json({ error: 'Missing name or message' });
    }
    if (hasLink(cleanName)) {
      return res.status(400).json({ error: 'Invalid name' });
    }
    if (!visitorNumber) {
      return res.status(400).json({ error: 'Invalid phone number' });
    }
    // Link-stuffed messages are spam; drop them quietly.
    if (mostlyLinks(cleanMessage)) {
      return res.status(200).json({ ok: true });
    }

    // Email always goes, 24/7. SMS is added only inside the staff window.
    const emailResult = await emailCopy({ cleanName, cleanMessage, visitorNumber, page });
    const smsResult = inSmsWindow()
      ? await notifyFrontDesk({ cleanName, cleanMessage, visitorNumber })
      : { sent: false, error: null };

    if (!emailResult.sent && !smsResult.sent) {
      console.error('Text bridge: nothing delivered', { email: emailResult.error || 'not configured', sms: smsResult.error || 'not sent' });
      return res.status(502).json({ error: 'Delivery failed' });
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('Text handler error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
}

/* ---------- Staff SMS window ---------- */

// True Mon–Fri, 9:00am up to (not including) 6:00pm Pacific. Intl does the
// timezone and daylight-saving maths, so the server's own clock zone is irrelevant.
export function inSmsWindow(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: SMS_TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(now);
  const get = type => (parts.find(p => p.type === type) || {}).value;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  return SMS_DAYS.includes(get('weekday')) && minutes >= SMS_OPEN_MIN && minutes < SMS_CLOSE_MIN;
}

/* ---------- Front-desk SMS (Twilio) ---------- */

async function notifyFrontDesk({ cleanName, cleanMessage, visitorNumber }) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;
  const staff = (process.env.STAFF_SMS_NUMBER || '')
    .split(',')
    .map(n => toE164(n))
    .filter(Boolean);

  if (!sid || !token || !from || !staff.length) {
    console.warn('Text bridge: Twilio not configured — front desk not paged by SMS');
    return { sent: false, error: null };
  }

  // Bobbie replies by texting the patient directly, so the patient's number
  // leads the message and is easy to tap on a phone.
  const smsBody =
    `Website text from ${cleanName} — ${formatUs(visitorNumber)}\n\n` +
    `"${cleanMessage}"\n\n` +
    `Reply by texting ${formatUs(visitorNumber)} back.`;

  const auth = Buffer.from(`${sid}:${token}`).toString('base64');
  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`;

  const sends = await Promise.allSettled(staff.map(to => {
    const form = new URLSearchParams({ To: to, From: from, Body: smsBody });
    return fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: form.toString()
    }).then(async r => {
      if (!r.ok) {
        // Status + Twilio error code only: the full body can repeat the "To" number.
        const code = await r.json().then(j => j && j.code, () => undefined);
        throw new Error(`Twilio ${r.status}${code ? ` (code ${code})` : ''}`);
      }
      return true;
    }, () => { throw new Error('Twilio request failed'); });
  }));

  const ok = sends.filter(s => s.status === 'fulfilled').length;
  sends.filter(s => s.status === 'rejected')
    .forEach(s => console.error('Twilio send failed:', s.reason && s.reason.message));

  return ok > 0
    ? { sent: true, error: null }
    : { sent: false, error: 'all Twilio sends failed' };
}

/* ---------- Email copy (Resend) ---------- */

async function emailCopy({ cleanName, cleanMessage, visitorNumber, page }) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn('Text bridge: RESEND_API_KEY not set — no email copy', {
      cleanName, visitorNumber, cleanMessage
    });
    return { sent: false, error: null };
  }

  const html = `
    <h2>New text from the website</h2>
    <table cellpadding="6" style="font-family:sans-serif;font-size:14px">
      <tr><td><strong>Name</strong></td><td>${escapeHtml(cleanName)}</td></tr>
      <tr><td><strong>Mobile</strong></td><td>
        <a href="sms:${escapeHtml(visitorNumber)}">${escapeHtml(formatUs(visitorNumber))}</a></td></tr>
      <tr><td><strong>Message</strong></td><td>${escapeHtml(cleanMessage)}</td></tr>
      <tr><td><strong>Sent from</strong></td><td>${escapeHtml(page || '/')}</td></tr>
    </table>
    <p style="font-family:sans-serif;font-size:13px;color:#555">
      Reply by texting ${escapeHtml(formatUs(visitorNumber))} from the office line.</p>`;

  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: `Cedar Website <${FROM_EMAIL}>`,
        to: [TO_EMAIL],
        ...(BCC_EMAIL ? { bcc: [BCC_EMAIL] } : {}),
        subject: `Website text — ${cleanName} (${formatUs(visitorNumber)})`,
        html
      })
    });
    if (!resp.ok) throw new Error(`Resend ${resp.status}: ${await resp.text()}`);
    return { sent: true, error: null };
  } catch (err) {
    console.error('Text bridge email failed:', err.message);
    return { sent: false, error: err.message };
  }
}

/* ---------- helpers ---------- */

// Accepts "(503) 653-2232", "503-653-2232", "+15036532232" → "+15036532232".
function toE164(input) {
  const digits = String(input || '').replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
}

function formatUs(e164) {
  const d = String(e164 || '').replace(/\D/g, '').slice(-10);
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(e164 || '');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}
