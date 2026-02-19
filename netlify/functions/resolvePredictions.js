// ============================================================
// netlify/functions/resolvePredictions.js
//
// Checks finished matches against stored predictions
// and updates accuracy stats in MongoDB.
//
// Called by: cronHourly.js (every hour)
// ============================================================

'use strict';

const { connectToDatabase } = require('./utils/mongodb');

const CORS_HEADERS = {
  'Content-Type':                'application/json',
  'Access-Control-Allow-Origin': '*',
};

// Statuses that mean the match is fully finished
const FINISHED_STATUSES = ['FT', 'AET', 'PEN', 'AWD', 'WO'];

// Get ISO week string e.g. "2026-W07"
function getWeekKey(date) {
  const d     = new Date(date);
  const day   = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const year  = d.getUTCFullYear();
  const week  = Math.ceil(((d - new Date(Date.UTC(year, 0, 1))) / 86400000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  let resolved = 0;
  const errors = [];

  try {
    const { db } = await connectToDatabase();

    await db.collection('accuracy').createIndex(
      { weekKey: 1, type: 1, league: 1 }, { background: true }
    );

    // Find unresolved predictions for matches that might be finished
    const cutoffDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000); // 7 days back
    const unresolved = await db.collection('predictions')
      .find({ isResolved: false, matchDate: { $gte: cutoffDate } })
      .toArray();

    console.log(`[resolvePredictions] ${unresolved.length} unresolved predictions to check`);

    for (const pred of unresolved) {
      try {
        const fixture = await db.collection('fixtures').findOne({ apiId: pred.fixtureId });
        if (!fixture) continue;

        // Only resolve if finished
        if (!FINISHED_STATUSES.includes(fixture.status)) continue;

        const gH = fixture.goalsHome;
        const gA = fixture.goalsAway;
        if (gH === null || gH === undefined || gA === null || gA === undefined) continue;

        // Determine actual result
        let actualResult;
        if (gH > gA)       actualResult = 'home';
        else if (gA > gH)  actualResult = 'away';
        else               actualResult = 'draw';

        const predictionCorrect = pred.predictedWinner === actualResult;

        // Update prediction document
        await db.collection('predictions').updateOne(
          { _id: pred._id },
          { $set: {
            isResolved:        true,
            actualResult,
            predictionCorrect,
            actualGoalsHome:   gH,
            actualGoalsAway:   gA,
            resolvedAt:        new Date(),
            updatedAt:         new Date(),
          }}
        );

        // Update weekly accuracy stats
        const weekKey = getWeekKey(pred.matchDate);
        const inc     = { total: 1, correct: predictionCorrect ? 1 : 0 };

        // Overall weekly stat
        await db.collection('accuracy').updateOne(
          { weekKey, type: 'overall' },
          { $inc: inc, $setOnInsert: { weekKey, type: 'overall', createdAt: new Date() }, $set: { updatedAt: new Date() } },
          { upsert: true }
        );

        // Per-league weekly stat
        if (pred.leagueName) {
          await db.collection('accuracy').updateOne(
            { weekKey, type: 'league', league: pred.leagueName },
            { $inc: inc, $setOnInsert: { weekKey, type: 'league', league: pred.leagueName, createdAt: new Date() }, $set: { updatedAt: new Date() } },
            { upsert: true }
          );
        }

        resolved++;
        console.log(`[resolvePredictions] ${pred.homeTeam} vs ${pred.awayTeam}: predicted ${pred.predictedWinner}, actual ${actualResult} — ${predictionCorrect ? '✅' : '❌'}`);

      } catch (predErr) {
        errors.push({ prediction: pred.slug, error: predErr.message });
        console.error('[resolvePredictions]', predErr.message);
      }
    }

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({ success: true, resolved, checked: unresolved.length, errors }),
    };

  } catch (err) {
    console.error('[resolvePredictions] Fatal:', err.message);
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ success: false, error: err.message }),
    };
  }
};
