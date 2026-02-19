// ============================================================
// netlify/functions/fetchFixtures.js
//
// Fetches upcoming fixtures (today → +7 days) from
// v3.football.api-sports.io using Node's native https module.
// No fetch, no axios. Works on Netlify + Node 18.
//
// Upserts results into MongoDB collection: fixtures
//
// Called by: cronHourly.js (hourly)
// Test manually: GET /.netlify/functions/fetchFixtures
// ============================================================

'use strict';

const https  = require('https');
const { connectToDatabase } = require('./utils/mongodb');

// ── Constants ────────────────────────────────────────────────
const API_HOST = 'v3.football.api-sports.io';

// League IDs to fetch (edit to add/remove leagues)
const LEAGUE_IDS = [
  39,   // Premier League
  140,  // La Liga
  135,  // Serie A
  78,   // Bundesliga
  61,   // Ligue 1
  2,    // UEFA Champions League
  94,   // Primeira Liga (Portugal)
  71,   // Brasileirão A
  72,   // Brasileirão B
  40,   // Championship
  41,   // League One
  65,   // Ligue 2
  136,  // Serie B
  79,   // 2. Bundesliga
  88,   // Eredivisie
];

// Flags mapped to league ID
const LEAGUE_FLAGS = {
  39:'🏴󠁧󠁢󠁥󠁮󠁧󠁿', 140:'🇪🇸', 135:'🇮🇹', 78:'🇩🇪', 61:'🇫🇷', 2:'🇪🇺',
  94:'🇵🇹', 71:'🇧🇷', 72:'🇧🇷', 40:'🏴󠁧󠁢󠁥󠁮󠁧󠁿', 41:'🏴󠁧󠁢󠁥󠁮󠁧󠁿', 65:'🇫🇷',
  136:'🇮🇹', 79:'🇩🇪', 88:'🇳🇱',
};

const CORS_HEADERS = {
  'Content-Type':                'application/json',
  'Access-Control-Allow-Origin': '*',
};

// ── Helpers ──────────────────────────────────────────────────

/**
 * makeApiRequest(path)
 * Fires a single HTTPS GET to api-sports.io using keep-alive.
 * Returns parsed JSON body or throws on HTTP / parse errors.
 */
function makeApiRequest(path) {
  return new Promise((resolve, reject) => {
    const apiKey = process.env.FOOTBALL_API_KEY;
    if (!apiKey) {
      return reject(new Error('FOOTBALL_API_KEY env var is not set.'));
    }

    const options = {
      hostname: API_HOST,
      path,
      method:   'GET',
      headers: {
        'x-apisports-key': apiKey,
        'Accept':          'application/json',
        // Keep-alive reduces TLS handshake overhead across league calls
        'Connection':      'keep-alive',
        'User-Agent':      'SmartFootballPredictions/1.0',
      },
      // TLS / connection settings
      rejectUnauthorized: true,  // Always verify SSL cert in production
      timeout:            15000, // 15 s hard limit
    };

    const req = https.request(options, (res) => {
      let raw = '';

      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        // Non-2xx → reject with status info
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(
            `API-Football returned HTTP ${res.statusCode} for ${path}. Body: ${raw.slice(0, 200)}`
          ));
        }
        // Parse JSON
        try {
          const parsed = JSON.parse(raw);
          // api-sports wraps errors in { errors: { ... } }
          if (parsed.errors && Object.keys(parsed.errors).length > 0) {
            const errMsg = JSON.stringify(parsed.errors);
            return reject(new Error(`API-Football API error: ${errMsg}`));
          }
          resolve(parsed);
        } catch (parseErr) {
          reject(new Error(`Failed to parse API-Football response: ${parseErr.message}`));
        }
      });
    });

    // Network-level timeout
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Request to API-Football timed out after 15 s: ${path}`));
    });

    // Network-level error (DNS fail, refused, TLS fail, etc.)
    req.on('error', (err) => {
      reject(new Error(`HTTPS request error to API-Football: ${err.message}`));
    });

    req.end();
  });
}

/**
 * formatDate(date)
 * Returns YYYY-MM-DD in UTC, which api-sports expects.
 */
function formatDate(date) {
  return date.toISOString().split('T')[0];
}

/**
 * buildSlug(homeTeam, awayTeam, dateStr)
 * Creates a URL-safe slug for each fixture.
 * Example: "man-city-vs-liverpool-2026-02-22"
 */
function buildSlug(homeTeam, awayTeam, dateStr) {
  const clean = (s) =>
    s.toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .trim();
  return `${clean(homeTeam)}-vs-${clean(awayTeam)}-${dateStr}`;
}

/**
 * mapFixture(raw, leagueId)
 * Maps the raw API-Football fixture object to our DB schema.
 */
function mapFixture(raw, leagueId) {
  const f  = raw.fixture;
  const l  = raw.league;
  const t  = raw.teams;
  const g  = raw.goals;
  const sc = raw.score;

  const matchDate = new Date(f.date);
  const dateStr   = formatDate(matchDate);

  return {
    // Primary key — never changes for this fixture
    apiId:         f.id,

    // League
    leagueId:      l.id      || leagueId,
    leagueName:    l.name    || '',
    leagueCountry: l.country || '',
    leagueSeason:  l.season  || new Date().getFullYear(),
    leagueRound:   l.round   || '',
    leagueFlag:    LEAGUE_FLAGS[l.id] || LEAGUE_FLAGS[leagueId] || '⚽',

    // Teams
    homeTeamId:   t.home?.id   || 0,
    homeTeam:     t.home?.name || '',
    homeTeamLogo: t.home?.logo || '',
    awayTeamId:   t.away?.id   || 0,
    awayTeam:     t.away?.name || '',
    awayTeamLogo: t.away?.logo || '',

    // Match info
    matchDate,
    venue:        f.venue?.name || '',
    city:         f.venue?.city || '',
    referee:      f.referee    || '',
    status:       f.status?.short || 'NS',
    statusLong:   f.status?.long  || 'Not Started',
    elapsed:      f.status?.elapsed || null,

    // Scores
    goalsHome:    g?.home ?? null,
    goalsAway:    g?.away ?? null,
    htHome:       sc?.halftime?.home  ?? null,
    htAway:       sc?.halftime?.away  ?? null,
    ftHome:       sc?.fulltime?.home  ?? null,
    ftAway:       sc?.fulltime?.away  ?? null,

    // SEO slug — unique URL for this match
    slug:         buildSlug(t.home?.name || '', t.away?.name || '', dateStr),

    // Timestamps
    updatedAt:    new Date(),
  };
}

// ── Main Handler ─────────────────────────────────────────────
exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  const startTime = Date.now();
  const results   = { inserted: 0, updated: 0, errors: [], leagues: [] };

  try {
    const { db } = await connectToDatabase();
    const collection = db.collection('fixtures');

    // Ensure index on apiId for fast upserts
    await collection.createIndex({ apiId: 1 }, { unique: true, background: true });
    await collection.createIndex({ matchDate: 1 }, { background: true });
    await collection.createIndex({ leagueName: 1 }, { background: true });

    // Build date range: today → +7 days
    const today   = new Date();
    const endDate = new Date(today.getTime() + 7 * 24 * 60 * 60 * 1000);
    const fromStr = formatDate(today);
    const toStr   = formatDate(endDate);

    console.log(`[fetchFixtures] Fetching ${LEAGUE_IDS.length} leagues from ${fromStr} to ${toStr}`);

    // Fetch each league sequentially to avoid rate-limit (10 req/min on free plan)
    for (const leagueId of LEAGUE_IDS) {
      try {
        const currentYear = new Date().getFullYear();
        const path = `/fixtures?league=${leagueId}&season=${currentYear}&from=${fromStr}&to=${toStr}`;

        console.log(`[fetchFixtures] League ${leagueId}: ${path}`);
        const data = await makeApiRequest(path);

        const fixtures = data.response || [];
        console.log(`[fetchFixtures] League ${leagueId}: ${fixtures.length} fixtures`);

        // Upsert all fixtures for this league
        let inserted = 0, updated = 0;
        for (const raw of fixtures) {
          const doc = mapFixture(raw, leagueId);
          const result = await collection.updateOne(
            { apiId: doc.apiId },
            { $set: doc, $setOnInsert: { createdAt: new Date() } },
            { upsert: true }
          );
          if (result.upsertedCount > 0) inserted++;
          else if (result.modifiedCount > 0) updated++;
        }

        results.inserted += inserted;
        results.updated  += updated;
        results.leagues.push({ leagueId, count: fixtures.length, inserted, updated });

        // Throttle: wait 6 s between leagues to respect 10 req/min free plan
        // Comment this out if you're on a paid plan
        if (LEAGUE_IDS.indexOf(leagueId) < LEAGUE_IDS.length - 1) {
          await new Promise((r) => setTimeout(r, 6000));
        }

      } catch (leagueErr) {
        console.error(`[fetchFixtures] League ${leagueId} error:`, leagueErr.message);
        results.errors.push({ leagueId, error: leagueErr.message });
        // Continue with next league — don't abort the whole run
      }
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[fetchFixtures] Done in ${elapsed}s — inserted: ${results.inserted}, updated: ${results.updated}`);

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        success:  true,
        elapsed:  elapsed + 's',
        inserted: results.inserted,
        updated:  results.updated,
        leagues:  results.leagues,
        errors:   results.errors,
      }),
    };

  } catch (err) {
    console.error('[fetchFixtures] Fatal error:', err.message);
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ success: false, error: err.message }),
    };
  }
};
