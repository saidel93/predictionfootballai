// ============================================================
// netlify/functions/utils/mongodb.js
// Shared MongoDB connection with keep-alive and caching.
// All Netlify Functions import this — ONE connection per
// warm container, never more.
// ============================================================

'use strict';

const { MongoClient } = require('mongodb');

const MONGODB_URI = process.env.MONGODB_URI;
const DB_NAME     = 'smartfootball';

// Module-level cache: survives across warm invocations
let cachedClient = null;
let cachedDb     = null;

async function connectToDatabase() {
  // Return cached connection if still alive
  if (cachedClient && cachedDb) {
    try {
      await cachedDb.command({ ping: 1 });
      return { client: cachedClient, db: cachedDb };
    } catch (_) {
      cachedClient = null;
      cachedDb     = null;
    }
  }

  if (!MONGODB_URI) {
    throw new Error('MONGODB_URI env var is not set in Netlify Dashboard.');
  }

  const client = new MongoClient(MONGODB_URI, {
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS:          30000,
    maxPoolSize:              1,
    minPoolSize:              0,
    keepAlive:                true,
    keepAliveInitialDelay:    120000,
    retryWrites:              true,
    retryReads:               true,
  });

  await client.connect();

  const db = client.db(DB_NAME);
  cachedClient = client;
  cachedDb     = db;

  console.log('[MongoDB] Connected —', DB_NAME);
  return { client, db };
}

module.exports = { connectToDatabase, DB_NAME };
