// ============================================================
// netlify/functions/generatePrediction.js
//
// Generates AI predictions for unpredicted upcoming fixtures.
// Uses OpenAI chat completions via native https.request.
// Stores results in MongoDB collection: predictions
//
// Called by: cronHourly.js (every hour)
// Test:       GET /.netlify/functions/generatePrediction
//
// Processes up to 20 fixtures per run to stay within the
// Netlify Function 26-second timeout.
// ============================================================

'use strict';

const https  = require('https');
const { connectToDatabase } = require('./utils/mongodb');

const CORS_HEADERS = {
  'Content-Type':                'application/json',
  'Access-Control-Allow-Origin': '*',
};

// Max fixtures to predict per invocation (keep inside timeout)
const MAX_PER_RUN    = 20;
// Delay between OpenAI calls to avoid rate-limit (ms)
const OPENAI_DELAY   = 1500;

// ── OpenAI HTTPS helper ──────────────────────────────────────

/**
 * callOpenAI(messages, maxTokens)
 * Sends a chat completions request to api.openai.com using
 * native https.request — no fetch, no axios.
 * Returns the parsed message content string.
 */
function callOpenAI(messages, maxTokens = 900) {
  return new Promise((resolve, reject) => {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      return reject(new Error('OPENAI_API_KEY env var is not set.'));
    }

    const body = JSON.stringify({
      model:       'gpt-4o-mini',       // Cost-effective; change to gpt-4o for higher quality
      messages,
      max_tokens:  maxTokens,
      temperature: 0.3,                 // Low temperature = consistent, factual output
      response_format: { type: 'json_object' }, // Enforce JSON output
    });

    const options = {
      hostname: 'api.openai.com',
      path:     '/v1/chat/completions',
      method:   'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type':  'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Connection':    'keep-alive',
        'User-Agent':    'SmartFootballPredictions/1.0',
      },
      rejectUnauthorized: true,
      timeout: 20000, // 20 s — OpenAI can be slow
    };

    const req = https.request(options, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(
            `OpenAI returned HTTP ${res.statusCode}: ${raw.slice(0, 300)}`
          ));
        }
        try {
          const json    = JSON.parse(raw);
          const content = json.choices?.[0]?.message?.content;
          if (!content) {
            return reject(new Error('OpenAI returned empty content'));
          }
          resolve(content);
        } catch (e) {
          reject(new Error(`Failed to parse OpenAI response: ${e.message}`));
        }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('OpenAI request timed out after 20 s'));
    });

    req.on('error', (err) => {
      reject(new Error(`OpenAI HTTPS error: ${err.message}`));
    });

    req.write(body);
    req.end();
  });
}

// ── Poisson distribution helper ──────────────────────────────

/**
 * poissonProb(lambda, k)
 * P(X = k) for a Poisson distribution.
 */
function poissonProb(lambda, k) {
  if (lambda <= 0) return k === 0 ? 1 : 0;
  let logP = -lambda + k * Math.log(lambda);
  for (let i = 1; i <= k; i++) logP -= Math.log(i);
  return Math.exp(logP);
}

/**
 * calcProbabilities(homeXG, awayXG)
 * Computes win/draw/loss and over-2.5 probabilities from
 * expected goals using Poisson distribution.
 */
function calcProbabilities(homeXG, awayXG) {
  const maxGoals = 8;
  let homeWin = 0, draw = 0, awayWin = 0, over25 = 0;

  for (let h = 0; h <= maxGoals; h++) {
    for (let a = 0; a <= maxGoals; a++) {
      const p = poissonProb(homeXG, h) * poissonProb(awayXG, a);
      if (h > a)  homeWin += p;
      else if (h === a) draw += p;
      else        awayWin += p;
      if (h + a > 2) over25 += p;
    }
  }

  const total = homeWin + draw + awayWin;
  return {
    homeWinProbability: Math.round((homeWin / total) * 100),
    drawProbability:    Math.round((draw    / total) * 100),
    awayWinProbability: Math.round((awayWin / total) * 100),
    over25Probability:  Math.round(over25 * 100),
  };
}

// ── Build slug ────────────────────────────────────────────────
function buildSlug(home, away, date) {
  const c = (s) => s.toLowerCase().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').trim();
  const d = new Date(date).toISOString().split('T')[0];
  return `${c(home)}-vs-${c(away)}-${d}`;
}

// ── Main Handler ─────────────────────────────────────────────
exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  const generated = [];
  const errors    = [];

  try {
    const { db } = await connectToDatabase();

    // Ensure index
    await db.collection('predictions').createIndex({ fixtureId: 1 }, { unique: true, background: true });
    await db.collection('predictions').createIndex({ slug: 1 },       { background: true });

    // ── 1. Find fixtures that have no prediction yet ───────────
    const now    = new Date();
    const cutoff = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const existingPredictions = await db.collection('predictions')
      .distinct('fixtureId');

    const fixtures = await db.collection('fixtures')
      .find({
        matchDate: { $gte: now, $lte: cutoff },
        status:    'NS',                        // Not started only
        apiId:     { $nin: existingPredictions },
      })
      .sort({ matchDate: 1 })
      .limit(MAX_PER_RUN)
      .toArray();

    console.log(`[generatePrediction] ${fixtures.length} fixtures need predictions`);

    // ── 2. Generate prediction for each fixture ────────────────
    for (const fixture of fixtures) {
      try {
        const dateStr = new Date(fixture.matchDate).toLocaleDateString('en-GB', {
          weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
        });

        // Prompt — structured JSON response required
        const systemPrompt = `You are a professional football statistical analyst. 
You produce precise, data-driven match predictions in JSON format.
Always respond with valid JSON only — no markdown, no explanation outside JSON.`;

        const userPrompt = `Predict the following football match and return a JSON object with EXACTLY these fields:

Match: ${fixture.homeTeam} vs ${fixture.awayTeam}
League: ${fixture.leagueName} (${fixture.leagueCountry})
Date: ${dateStr}
Venue: ${fixture.venue || 'Unknown'}

Required JSON fields (return ALL of them):
{
  "homeXG": <float, expected goals for home team, e.g. 1.6>,
  "awayXG": <float, expected goals for away team, e.g. 1.1>,
  "predictedWinner": <"home" | "draw" | "away">,
  "expectedCorners": <float, total expected corners, e.g. 10.5>,
  "expectedYellowCards": <float, total expected yellow cards, e.g. 3.8>,
  "keyFacts": <array of exactly 4 short factual strings about this match>,
  "analysis": <string, 3 paragraphs of HTML (<p> tags), 200-300 words total, factual analysis>,
  "seoTitle": <string, SEO title max 65 chars>,
  "metaDescription": <string, SEO meta description max 160 chars>
}

Base xG on: league position, recent form (last 5 matches), home/away record, H2H history, key injuries if known.
Be precise and factual. No fabricated statistics.`;

        const content = await callOpenAI([
          { role: 'system', content: systemPrompt },
          { role: 'user',   content: userPrompt   },
        ]);

        // Parse AI response
        let ai;
        try {
          ai = JSON.parse(content);
        } catch (parseErr) {
          throw new Error(`JSON parse failed: ${parseErr.message}. Raw: ${content.slice(0, 200)}`);
        }

        // Validate required fields
        const homeXG = parseFloat(ai.homeXG) || 1.3;
        const awayXG = parseFloat(ai.awayXG) || 1.0;

        if (isNaN(homeXG) || isNaN(awayXG) || homeXG < 0 || awayXG < 0) {
          throw new Error(`Invalid xG values: homeXG=${ai.homeXG} awayXG=${ai.awayXG}`);
        }

        // Calculate probabilities using Poisson
        const probs = calcProbabilities(homeXG, awayXG);

        // Build confidence score (higher = more decisive result)
        const maxProb     = Math.max(probs.homeWinProbability, probs.drawProbability, probs.awayWinProbability);
        const confidenceScore = Math.min(Math.round(40 + (maxProb - 33) * 1.8), 95);

        // Normalise predicted winner using Poisson result if AI disagrees
        let predictedWinner = ai.predictedWinner;
        if (!['home', 'draw', 'away'].includes(predictedWinner)) {
          if (probs.homeWinProbability >= probs.drawProbability && probs.homeWinProbability >= probs.awayWinProbability) {
            predictedWinner = 'home';
          } else if (probs.awayWinProbability >= probs.homeWinProbability && probs.awayWinProbability >= probs.drawProbability) {
            predictedWinner = 'away';
          } else {
            predictedWinner = 'draw';
          }
        }

        const slug = fixture.slug || buildSlug(fixture.homeTeam, fixture.awayTeam, fixture.matchDate);

        const prediction = {
          // Links back to fixture
          fixtureId:   fixture.apiId,
          slug,

          // Team names (denormalised for quick reads)
          homeTeam:    fixture.homeTeam,
          awayTeam:    fixture.awayTeam,
          leagueName:  fixture.leagueName,
          leagueCountry: fixture.leagueCountry,
          leagueFlag:  fixture.leagueFlag,
          matchDate:   fixture.matchDate,

          // Poisson-derived probabilities
          homeWinProbability: probs.homeWinProbability,
          drawProbability:    probs.drawProbability,
          awayWinProbability: probs.awayWinProbability,
          over25Probability:  probs.over25Probability,

          // AI-derived values
          homeXG,
          awayXG,
          predictedWinner,
          confidenceScore,
          expectedCorners:     parseFloat(ai.expectedCorners)     || 10.0,
          expectedYellowCards: parseFloat(ai.expectedYellowCards) || 3.5,
          keyFacts:            Array.isArray(ai.keyFacts) ? ai.keyFacts.slice(0, 4) : [],
          analysis:            ai.analysis    || '',
          seoTitle:            ai.seoTitle    || `${fixture.homeTeam} vs ${fixture.awayTeam} Prediction`,
          metaDescription:     ai.metaDescription || '',

          // Resolution tracking
          isResolved:        false,
          actualResult:      null,
          predictionCorrect: null,
          actualGoalsHome:   null,
          actualGoalsAway:   null,
          resolvedAt:        null,

          // Timestamps
          createdAt:  new Date(),
          updatedAt:  new Date(),
        };

        // Upsert to MongoDB
        await db.collection('predictions').updateOne(
          { fixtureId: fixture.apiId },
          { $set: prediction, $setOnInsert: { createdAt: new Date() } },
          { upsert: true }
        );

        generated.push({ slug, homeTeam: fixture.homeTeam, awayTeam: fixture.awayTeam, confidenceScore });
        console.log(`[generatePrediction] ✅ ${fixture.homeTeam} vs ${fixture.awayTeam} — confidence ${confidenceScore}%`);

        // Delay between OpenAI calls
        await new Promise((r) => setTimeout(r, OPENAI_DELAY));

      } catch (fixtureErr) {
        console.error(`[generatePrediction] ❌ ${fixture.homeTeam} vs ${fixture.awayTeam}:`, fixtureErr.message);
        errors.push({ fixture: `${fixture.homeTeam} vs ${fixture.awayTeam}`, error: fixtureErr.message });
      }
    }

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        success:   true,
        generated: generated.length,
        details:   generated,
        errors,
      }),
    };

  } catch (err) {
    console.error('[generatePrediction] Fatal:', err.message);
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ success: false, error: err.message }),
    };
  }
};
