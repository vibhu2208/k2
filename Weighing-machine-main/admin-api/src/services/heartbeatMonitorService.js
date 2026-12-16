'use strict';

const { query, getSiteId } = require('../db');

const DEFAULT_ALERT_TO = 'weighbridge.gurgaon@gmail.com';

let timer = null;
let transport = null;
let nodemailer = null;
let checkInFlight = false;
/** True once a "heartbeat lost" mail was sent for the current outage. */
let alertSent = false;
let outageStartedAt = null;

function loadNodemailer() {
  if (nodemailer) return nodemailer;
  try {
    // Lazy load so a missing optional install never crashes the whole API.
    // eslint-disable-next-line global-require
    nodemailer = require('nodemailer');
    return nodemailer;
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') {
      console.warn('[heartbeat] nodemailer not installed — heartbeat alert mail disabled');
      return null;
    }
    throw err;
  }
}

function envInt(key, fallback) {
  const n = parseInt(process.env[key] || '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function getConfig() {
  const user = (process.env.SMTP_USER || process.env.MAIL_USER || '').trim();
  const pass = (process.env.SMTP_PASS || process.env.MAIL_PASS || '').trim();
  return {
    to: (process.env.HEARTBEAT_ALERT_EMAIL || DEFAULT_ALERT_TO).trim(),
    staleMinutes: envInt('HEARTBEAT_STALE_MINUTES', 20),
    checkSeconds: envInt('HEARTBEAT_CHECK_SECONDS', 60),
    host: (process.env.SMTP_HOST || process.env.MAIL_HOST || 'smtp.gmail.com').trim(),
    port: envInt('SMTP_PORT', envInt('MAIL_PORT', 587)),
    secure: /^(true|1)$/i.test(process.env.SMTP_SECURE || process.env.MAIL_SECURE || ''),
    user,
    pass,
    from: (process.env.ALERT_MAIL_FROM || user).trim(),
  };
}

function getTransport(cfg) {
  if (!transport) {
    const mailer = loadNodemailer();
    if (!mailer) throw new Error('nodemailer is not installed');
    transport = mailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: { user: cfg.user, pass: cfg.pass },
    });
  }
  return transport;
}

function formatIst(date) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'medium',
  }).format(date);
}

async function sendMail(cfg, subject, text) {
  await getTransport(cfg).sendMail({ from: cfg.from, to: cfg.to, subject, text });
}

/**
 * Check sites.last_seen_at (written by the weighbridge PC heartbeat) and mail
 * once when it is older than the threshold; mail again when it recovers.
 */
async function checkHeartbeat() {
  if (checkInFlight) return { skipped: 'in_flight' };
  checkInFlight = true;
  try {
    const cfg = getConfig();
    const siteId = getSiteId();
    const res = await query('SELECT id, name, last_seen_at FROM sites WHERE id = $1', [siteId]);
    const site = res.rows[0];
    if (!site || !site.last_seen_at) return { skipped: 'no_heartbeat_yet' };

    const lastSeen = new Date(site.last_seen_at);
    const ageMin = (Date.now() - lastSeen.getTime()) / 60000;
    const label = site.name || site.id;

    if (ageMin > cfg.staleMinutes) {
      if (alertSent) return { stale: true, alreadyAlerted: true };
      const mins = Math.floor(ageMin);
      await sendMail(
        cfg,
        `[Weighbridge] ${label}: sync heartbeat lost for ${mins} min`,
        [
          `The weighbridge PC has not sent a sync heartbeat for more than ${cfg.staleMinutes} minutes.`,
          '',
          `Site: ${label} (${site.id})`,
          `Last heartbeat: ${formatIst(lastSeen)} IST`,
          `Silent for: ~${mins} minutes`,
          '',
          'Please check that the weighbridge PC is on, has internet, and the app is running.',
        ].join('\n'),
      );
      alertSent = true;
      outageStartedAt = lastSeen;
      console.log(`[heartbeat] alert mailed to ${cfg.to} (silent ${mins} min)`);
      return { stale: true, alerted: true };
    }

    if (alertSent) {
      await sendMail(
        cfg,
        `[Weighbridge] ${label}: sync heartbeat recovered`,
        [
          'The weighbridge PC is syncing again.',
          '',
          `Site: ${label} (${site.id})`,
          `Last heartbeat: ${formatIst(lastSeen)} IST`,
          outageStartedAt ? `Previous heartbeat before outage: ${formatIst(outageStartedAt)} IST` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      );
      alertSent = false;
      outageStartedAt = null;
      console.log(`[heartbeat] recovery mailed to ${cfg.to}`);
      return { recovered: true };
    }
    return { ok: true };
  } finally {
    checkInFlight = false;
  }
}

function startHeartbeatMonitor() {
  if (timer) return false;
  if (!loadNodemailer()) return false;
  const cfg = getConfig();
  if (!cfg.user || !cfg.pass) {
    console.warn(
      '[heartbeat] SMTP_USER / SMTP_PASS not set in admin-api/.env — heartbeat alert mail disabled',
    );
    return false;
  }
  const run = () =>
    checkHeartbeat().catch((err) => {
      console.warn('[heartbeat] check failed:', err.message);
    });
  timer = setInterval(run, cfg.checkSeconds * 1000);
  if (typeof timer.unref === 'function') timer.unref();
  run();
  console.log(
    `[heartbeat] monitor started: mail ${cfg.to} if no heartbeat for >${cfg.staleMinutes} min`,
  );
  return true;
}

module.exports = { startHeartbeatMonitor, checkHeartbeat };
