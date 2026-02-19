// ============================================================
// netlify/functions/cronHourly.js
//
// Hourly orchestrator — called by cron-job.org every hour.
// Runs the full automation pipeline:
//   1. fetchFixtures      — pull latest data from API-Football
//   2. generatePrediction — AI predictions for new fixtures
//   3. resolvePredictions — mark finished matches as correct/wrong
//   4. generateBlog       — daily blog post (07:00 UTC only)
//
// SETUP (FREE):
// 1. Go to cron-job.org → Create Cronjob
// 2. URL: https://YOUR-SITE.netlify.app/.netlify/functions/cronHourly
// 3. Schedule: Every hour (*/60 or cron expression: 0 * * * *)
// 4. Add header: x-cron-secret = <your CRON_SECRET value>
// ============================================================

'use strict';

const https = require('https');

const CORS_HEADERS = {
  'Content-Type':                'application/json',
  'Access-Control-Allow-Origin': '*',
};

/**
 * callFunction(name, siteUrl, secret)
 * Makes an internal HTTPS GET to another Netlify Function
 * on the same site. Uses native https — no fetch, no axios.
 */
function callFunction(name, siteUrl, secret) {
  return new Promise((resolve) => {
    const url = `${siteUrl}/.netlify/functions/${name}`;
    let hostname, path;

    try {
      const parsed = new URL(url);
      hostname = parsed.hostname;
      path     = parsed.pathname;
    } catch (_) {
      return resolve({ status: 500, error: 'Invalid URL: ' + url });
    }

    const options = {
      hostname,
      path,
      method:  'GET',
      headers: {
        'x-cron-secret': secret || '',
        'User-Agent':    'SmartFootballCron/1.0',
        'Connection':    'close',
      },
      rejectUnauthorized: true,
      timeout: 25000, // Netlify functions timeout at 26 s
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch (_) {
          resolve({ status: res.statusCode, body: data.slice(0, 200) });
        }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 408, error: `${name} timed out` });
    });

    req.on('error', (err) => {
      resolve({ status: 500, error: err.message });
    });

    req.end();
  });
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  // ── Security: verify cron secret ──────────────────────────
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret) {
    const incoming = event.headers?.['x-cron-secret'] || event.headers?.['X-Cron-Secret'];
    if (incoming !== cronSecret) {
      console.warn('[cronHourly] Unauthorized call — wrong or missing x-cron-secret');
      return {
        statusCode: 401,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: 'Unauthorized' }),
      };
    }
  }

  // ── Determine site URL ─────────────────────────────────────
  // process.env.URL is set automatically by Netlify in production.
  // Fallback to SITE_URL for testing.
  const siteUrl = (process.env.URL || process.env.SITE_URL || '').replace(/\/$/, '');
  if (!siteUrl) {
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: 'URL env var not set — Netlify sets this automatically in production' }),
    };
  }

  const secret    = process.env.CRON_SECRET || '';
  const utcHour   = new Date().getUTCHours();
  const startedAt = new Date().toISOString();
  const log       = { startedAt, utcHour, siteUrl, steps: [] };

  console.log(`[cronHourly] Starting at ${startedAt} (UTC hour: ${utcHour})`);

  // ── Step 1: Fetch fixtures ─────────────────────────────────
  try {
    const r = await callFunction('fetchFixtures', siteUrl, secret);
    const step = { step: 'fetchFixtures', status: r.status };
    if (r.body?.inserted !== undefined) { step.inserted = r.body.inserted; step.updated = r.body.updated; }
    if (r.error)   step.error = r.error;
    log.steps.push(step);
    console.log('[cronHourly] fetchFixtures →', r.status, r.body?.inserted, 'inserted');
  } catch (e) {
    log.steps.push({ step: 'fetchFixtures', error: e.message });
  }

  // Brief pause between steps
  await new Promise((r) => setTimeout(r, 3000));

  // ── Step 2: Generate predictions ──────────────────────────
  try {
    const r = await callFunction('generatePrediction', siteUrl, secret);
    const step = { step: 'generatePrediction', status: r.status };
    if (r.body?.generated !== undefined) step.generated = r.body.generated;
    if (r.error) step.error = r.error;
    log.steps.push(step);
    console.log('[cronHourly] generatePrediction →', r.status, r.body?.generated, 'generated');
  } catch (e) {
    log.steps.push({ step: 'generatePrediction', error: e.message });
  }

  await new Promise((r) => setTimeout(r, 3000));

  // ── Step 3: Resolve predictions ───────────────────────────
  try {
    const r = await callFunction('resolvePredictions', siteUrl, secret);
    const step = { step: 'resolvePredictions', status: r.status };
    if (r.body?.resolved !== undefined) step.resolved = r.body.resolved;
    if (r.error) step.error = r.error;
    log.steps.push(step);
    console.log('[cronHourly] resolvePredictions →', r.status, r.body?.resolved, 'resolved');
  } catch (e) {
    log.steps.push({ step: 'resolvePredictions', error: e.message });
  }

  // ── Step 4: Daily blog at 07:00 UTC ───────────────────────
  if (utcHour === 7) {
    await new Promise((r) => setTimeout(r, 3000));
    try {
      const r = await callFunction('generateBlog', siteUrl, secret);
      const step = { step: 'generateBlog', status: r.status };
      if (r.body?.slug) step.slug = r.body.slug;
      if (r.error) step.error = r.error;
      log.steps.push(step);
      console.log('[cronHourly] generateBlog →', r.status, r.body?.slug);
    } catch (e) {
      log.steps.push({ step: 'generateBlog', error: e.message });
    }
  }

  log.completedAt = new Date().toISOString();
  console.log('[cronHourly] Done —', JSON.stringify(log.steps));

  return {
    statusCode: 200,
    headers: CORS_HEADERS,
    body: JSON.stringify({ success: true, ...log }),
  };
};
