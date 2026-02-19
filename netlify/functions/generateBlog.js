// ============================================================
// netlify/functions/generateBlog.js
//
// Generates a GPT-4 blog post about today's matches and
// saves it permanently to MongoDB collection: blogs
//
// Called by: cronHourly.js at 07:00 UTC daily
// Test:       GET /.netlify/functions/generateBlog
//
// Blog types rotate daily:
//   Mon → results-review (last weekend)
//   Tue-Thu → daily-preview
//   Fri/Sat → weekend-picks
//   Sun → results-review
// ============================================================

'use strict';

const https  = require('https');
const { connectToDatabase } = require('./utils/mongodb');

const CORS_HEADERS = {
  'Content-Type':                'application/json',
  'Access-Control-Allow-Origin': '*',
};

// ── OpenAI HTTPS helper (same pattern as generatePrediction) ─
function callOpenAI(messages, maxTokens = 1200) {
  return new Promise((resolve, reject) => {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) return reject(new Error('OPENAI_API_KEY env var is not set.'));

    const body = JSON.stringify({
      model:       'gpt-4o-mini',
      messages,
      max_tokens:  maxTokens,
      temperature: 0.6, // Slightly higher for more natural writing
      response_format: { type: 'json_object' },
    });

    const options = {
      hostname: 'api.openai.com',
      path:     '/v1/chat/completions',
      method:   'POST',
      headers: {
        'Authorization':  `Bearer ${apiKey}`,
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Connection':     'keep-alive',
        'User-Agent':     'SmartFootballPredictions/1.0',
      },
      rejectUnauthorized: true,
      timeout: 25000,
    };

    const req = https.request(options, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`OpenAI HTTP ${res.statusCode}: ${raw.slice(0, 200)}`));
        }
        try {
          const json = JSON.parse(raw);
          const content = json.choices?.[0]?.message?.content;
          if (!content) return reject(new Error('OpenAI returned empty content'));
          resolve(content);
        } catch (e) {
          reject(new Error(`Failed to parse OpenAI response: ${e.message}`));
        }
      });
    });

    req.on('timeout', () => { req.destroy(); reject(new Error('OpenAI timed out')); });
    req.on('error',   (e) => reject(new Error(`OpenAI HTTPS error: ${e.message}`)));
    req.write(body);
    req.end();
  });
}

// ── Helpers ──────────────────────────────────────────────────
function buildSlug(title, date) {
  const titleSlug = title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .trim()
    .slice(0, 60);
  return `${titleSlug}-${date}`;
}

function getBlogType(dayOfWeek) {
  // 0=Sun, 1=Mon, 5=Fri, 6=Sat
  if (dayOfWeek === 0 || dayOfWeek === 1) return 'results-review';
  if (dayOfWeek === 5 || dayOfWeek === 6) return 'weekend-picks';
  return 'daily-preview';
}

function estimateReadingTime(htmlContent) {
  const text  = htmlContent.replace(/<[^>]+>/g, '');
  const words = text.trim().split(/\s+/).length;
  return Math.max(Math.round(words / 200), 1);
}

// ── Main Handler ─────────────────────────────────────────────
exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  try {
    const { db } = await connectToDatabase();

    // Ensure indexes
    await db.collection('blogs').createIndex({ slug: 1 }, { unique: true, background: true });

    const now        = new Date();
    const dateStr    = now.toISOString().split('T')[0]; // YYYY-MM-DD
    const dayOfWeek  = now.getUTCDay();
    const category   = getBlogType(dayOfWeek);

    // Check: don't generate more than one blog per day per category
    const existing = await db.collection('blogs').findOne({
      category,
      createdAt: { $gte: new Date(dateStr + 'T00:00:00Z') },
    });
    if (existing) {
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          success: true,
          message: 'Blog already generated today',
          slug:    existing.slug,
        }),
      };
    }

    // Get today's top matches (for context)
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const topMatches = await db.collection('fixtures')
      .find({ matchDate: { $gte: now, $lte: tomorrow }, status: 'NS' })
      .sort({ leagueId: 1, matchDate: 1 })
      .limit(8)
      .toArray();

    // Get predictions for these matches
    const matchIds = topMatches.map(m => m.apiId);
    const preds    = await db.collection('predictions')
      .find({ fixtureId: { $in: matchIds } })
      .toArray();
    const predMap  = new Map(preds.map(p => [p.fixtureId, p]));

    // Build match summary for the prompt
    const matchSummary = topMatches.map(m => {
      const p = predMap.get(m.apiId);
      return `- ${m.homeTeam} vs ${m.awayTeam} (${m.leagueName})${p ? ` — predicted ${p.predictedWinner === 'home' ? m.homeTeam + ' win' : p.predictedWinner === 'away' ? m.awayTeam + ' win' : 'Draw'} at ${p.confidenceScore}% confidence, xG ${p.homeXG}–${p.awayXG}` : ''}`;
    }).join('\n');

    const systemPrompt = `You are a professional football journalist writing for SmartFootballPredictions.com.
Write engaging, factual, SEO-optimised articles about football predictions and analysis.
Always respond with valid JSON only — no markdown outside JSON.`;

    const categoryDesc = {
      'weekend-picks':  "Weekend football picks and predictions for all the top matches",
      'daily-preview':  "Daily football preview focusing on today's most important matches",
      'results-review': "Review and analysis of recent results compared to our predictions",
    }[category];

    const userPrompt = `Write a ${categoryDesc} blog article for today (${dateStr}).

Today's key matches:
${matchSummary || 'Various fixtures across European leagues'}

Return a JSON object with EXACTLY these fields:
{
  "title": <string, compelling SEO blog title, max 70 chars>,
  "seoTitle": <string, SEO title tag max 65 chars>,
  "metaDescription": <string, meta description max 160 chars>,
  "excerpt": <string, 1-2 sentence summary, max 200 chars>,
  "content": <string, full article in HTML format, minimum 500 words, using <h2>, <h3>, <p>, <ul>, <li> tags. Include an intro, 2-3 sections with headers, key statistics, and a conclusion. Reference specific matches.>,
  "tags": <array of 4-6 relevant string tags, e.g. ["Premier League", "Predictions", "Weekend Tips"]>,
  "relatedMatches": <array of match slugs from the fixture slugs if available, max 4>
}

Requirements:
- Minimum 500 words in the content field
- Include specific match analysis with statistics
- Mention odds/probabilities where available
- Professional but engaging tone
- Include gambling responsibility disclaimer at the end`;

    const aiContent = await callOpenAI([
      { role: 'system', content: systemPrompt },
      { role: 'user',   content: userPrompt   },
    ], 1400);

    let ai;
    try {
      ai = JSON.parse(aiContent);
    } catch (e) {
      throw new Error(`Failed to parse blog JSON: ${e.message}`);
    }

    if (!ai.title || !ai.content) {
      throw new Error('OpenAI returned blog without required title/content fields');
    }

    const slug        = buildSlug(ai.title, dateStr);
    const readingTime = estimateReadingTime(ai.content);

    const blog = {
      title:           ai.title.slice(0, 100),
      slug,
      seoTitle:        (ai.seoTitle || ai.title).slice(0, 70),
      metaDescription: (ai.metaDescription || ai.excerpt || '').slice(0, 160),
      excerpt:         (ai.excerpt || '').slice(0, 250),
      content:         ai.content,
      category,
      tags:            Array.isArray(ai.tags) ? ai.tags.slice(0, 8) : [],
      relatedMatches:  Array.isArray(ai.relatedMatches) ? ai.relatedMatches.slice(0, 4) : [],
      isPublished:     true,
      readingTime,
      createdAt:       now,
      updatedAt:       now,
    };

    await db.collection('blogs').insertOne(blog);

    console.log(`[generateBlog] ✅ Created: "${blog.title}" (${slug})`);

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        success:     true,
        slug,
        title:       blog.title,
        category,
        readingTime,
      }),
    };

  } catch (err) {
    console.error('[generateBlog] Error:', err.message);
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ success: false, error: err.message }),
    };
  }
};
