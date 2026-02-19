// ============================================================
// netlify/functions/getMatches.js
//
// Public API — reads upcoming fixtures + their predictions
// from MongoDB and returns them grouped by league.
//
// Called by: frontend (index.html)
// URL:  /.netlify/functions/getMatches
// Params:
//   ?days=7          — how many days ahead (default 7, max 30)
//   ?league=Premier%20League  — filter by league name
//   ?date=2026-02-22          — filter by specific date (UTC)
//   ?status=NS               — filter by fixture status
// ============================================================

'use strict';

const { connectToDatabase } = require('./utils/mongodb');

const CORS_HEADERS = {
  'Content-Type':                'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods':'GET, OPTIONS',
  'Access-Control-Allow-Headers':'Content-Type',
};

exports.handler = async (event) => {
  // Handle CORS pre-flight
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  try {
    const { db } = await connectToDatabase();
    const params  = event.queryStringParameters || {};

    // ── Query parameters ──────────────────────────────────────
    const days    = Math.min(parseInt(params.days)   || 7,  30);
    const league  = params.league ? decodeURIComponent(params.league) : null;
    const dateStr = params.date   || null;
    const status  = params.status || null;

    // ── Build date range ──────────────────────────────────────
    const now    = new Date();
    // Start from beginning of today (midnight UTC)
    const today  = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const cutoff = new Date(today.getTime() + days * 24 * 60 * 60 * 1000);

    // ── Build MongoDB query ───────────────────────────────────
    const query = {};

    if (dateStr) {
      // Specific date: match everything on that UTC day
      const dayStart = new Date(dateStr + 'T00:00:00Z');
      const dayEnd   = new Date(dateStr + 'T23:59:59Z');
      query.matchDate = { $gte: dayStart, $lte: dayEnd };
    } else {
      query.matchDate = { $gte: today, $lte: cutoff };
    }

    if (league) {
      query.leagueName = league;
    }

    if (status) {
      query.status = status;
    }

    // ── Fetch fixtures and predictions in parallel ────────────
    const [fixtures, predictions] = await Promise.all([
      db.collection('fixtures')
        .find(query)
        .sort({ matchDate: 1, leagueId: 1 })
        .limit(400)
        .toArray(),

      db.collection('predictions')
        .find({}, { projection: {
          fixtureId: 1, slug: 1,
          homeWinProbability: 1, drawProbability: 1, awayWinProbability: 1,
          homeXG: 1, awayXG: 1, predictedWinner: 1, confidenceScore: 1,
          over25Probability: 1, expectedCorners: 1, expectedYellowCards: 1,
          isResolved: 1, predictionCorrect: 1,
        }})
        .toArray(),
    ]);

    // ── Build prediction lookup map ────────────────────────────
    const predMap = new Map();
    for (const p of predictions) {
      predMap.set(p.fixtureId, {
        homeWinProbability: p.homeWinProbability,
        drawProbability:    p.drawProbability,
        awayWinProbability: p.awayWinProbability,
        homeXG:             p.homeXG,
        awayXG:             p.awayXG,
        predictedWinner:    p.predictedWinner,
        confidenceScore:    p.confidenceScore,
        over25Probability:  p.over25Probability,
        expectedCorners:    p.expectedCorners,
        expectedYellowCards:p.expectedYellowCards,
        isResolved:         p.isResolved,
        predictionCorrect:  p.predictionCorrect,
        slug:               p.slug,
      });
    }

    // ── Group fixtures by league ───────────────────────────────
    const grouped  = new Map(); // leagueName → group object
    let totalPredicted = 0;

    for (const f of fixtures) {
      const key = f.leagueName || 'Other';

      if (!grouped.has(key)) {
        grouped.set(key, {
          league:  key,
          leagueId: f.leagueId || 0,
          flag:    f.leagueFlag    || '⚽',
          country: f.leagueCountry || '',
          matches: [],
        });
      }

      const prediction = predMap.get(f.apiId) || null;
      if (prediction) totalPredicted++;

      grouped.get(key).matches.push({
        apiId:       f.apiId,
        slug:        f.slug,
        homeTeam:    f.homeTeam,
        awayTeam:    f.awayTeam,
        homeTeamId:  f.homeTeamId,
        awayTeamId:  f.awayTeamId,
        homeTeamLogo:f.homeTeamLogo,
        awayTeamLogo:f.awayTeamLogo,
        matchDate:   f.matchDate,
        status:      f.status,
        statusLong:  f.statusLong,
        elapsed:     f.elapsed,
        goalsHome:   f.goalsHome,
        goalsAway:   f.goalsAway,
        venue:       f.venue,
        city:        f.city,
        leagueName:  f.leagueName,
        leagueFlag:  f.leagueFlag,
        leagueCountry: f.leagueCountry,
        leagueRound: f.leagueRound,
        prediction,
      });
    }

    // ── Sort groups by leagueId (top leagues first) ────────────
    const leagueOrder = [2, 39, 140, 135, 78, 61, 94, 71, 72, 40, 41, 65, 136, 79, 88];
    const groupedArray = Array.from(grouped.values()).sort((a, b) => {
      const ai = leagueOrder.indexOf(a.leagueId);
      const bi = leagueOrder.indexOf(b.leagueId);
      if (ai === -1 && bi === -1) return a.league.localeCompare(b.league);
      if (ai === -1) return 1;
      if (bi === -1) return -1;
      return ai - bi;
    });

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        success:        true,
        total:          fixtures.length,
        totalPredicted,
        grouped:        groupedArray,
      }),
    };

  } catch (err) {
    console.error('[getMatches] Error:', err.message);
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ success: false, error: err.message }),
    };
  }
};
