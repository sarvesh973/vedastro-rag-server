const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { getKundli, Observer } = require('@prisri/jyotish');
// Correct the library's Lahiri ayanamsa before ANY chart is computed. It
// is 16.111 arcsec off its own defining epoch, which lands as roughly two
// days of error on every dasha boundary we print. Self-disables once the
// upstream fix (prisriorg/jyotish#1) ships. See lib/ayanamsa-correction.js.
const { applyAyanamsaCorrection } = require('./lib/ayanamsa-correction');
const _ayanamsaFix = applyAyanamsaCorrection();
console.log(
  `[ayanamsa] ${_ayanamsaFix.applied ? 'CORRECTED' : 'not applied'}: ` +
  `${_ayanamsaFix.reason}` +
  (_ayanamsaFix.errorArcsec !== null
    ? ` (epoch error ${_ayanamsaFix.errorArcsec.toFixed(3)}")`
    : ''),
);
const { computeAshtakavarga } = require('./lib/ashtakavarga');
const { detectAllYogas } = require('./lib/yogas');
const { computeKarakas } = require('./lib/karakas');
const { computeShadbala } = require('./lib/shadbala');
const { computeTransits } = require('./lib/transits');
// Required up here, not beside the route modules at the bottom: the cache
// is constructed at module top level a few hundred lines below, and a const
// cannot be used before its declaration is evaluated.
const { createAdminCache } = require('./lib/admin-cache');
const { buildTeaser } = require('./lib/paywall-teaser');
const homeDaily = require('./lib/home-daily');
const skyDaily = require('./lib/sky-daily');
const transitAlerts = require('./lib/transit-alerts');
const { publicPromoConfig, DEFAULTS: PROMO_DEFAULTS } =
  require('./lib/promo-config');
// Timezone-correct birth-time handling: geo-tz maps lat/lon -> IANA
// timezone, luxon converts local birth time -> UTC with historical DST.
const { find: geoTzFind } = require('geo-tz');
const { DateTime } = require('luxon');

const app = express();
app.use(cors());
// 8mb limit accommodates palm reading base64 images (~5MB raw → ~7MB base64)
// while still blocking absurdly large payloads.
// Razorpay webhook needs the RAW body (not parsed JSON) so its HMAC
// signature can be verified against the bytes Razorpay actually signed.
// Mount the raw parser BEFORE express.json so it wins for that path.
// Without this, express.json turns req.body into an Object and HMAC
// verification crashes with: 'data argument must be string/Buffer/...'
app.use('/subscription/webhook', express.raw({ type: 'application/json', limit: '1mb' }));

app.use(express.json({ limit: '8mb' }));

// =========================================
// FIREBASE ADMIN SDK
// =========================================
// Used by the Razorpay webhook handler to mark users premium / cancelled
// in Firestore based on subscription events. Requires
// FIREBASE_SERVICE_ACCOUNT_JSON env var (paste the entire JSON from
// Firebase Console -> Project Settings -> Service Accounts -> Generate
// new private key).
//
// Lazy-loaded with a try/catch so the server still boots if the JSON or
// the firebase-admin package is missing — affected endpoints return a
// clear "not configured" error instead of crashing the whole process.
let firebaseAdmin = null;
let firestoreDb = null;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const admin = require('firebase-admin');
    if (!admin.apps.length) {
      const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
      console.log(`[firebase-admin] Initialized for project: ${serviceAccount.project_id}`);
    }
    firebaseAdmin = admin;
    firestoreDb = admin.firestore();
  } else {
    console.warn('[firebase-admin] FIREBASE_SERVICE_ACCOUNT_JSON not set — webhook -> Firestore sync disabled');
  }
} catch (e) {
  console.error('[firebase-admin] Init failed:', e.message);
}

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const ADMIN_KEY = process.env.ADMIN_KEY || 'vedastro2024';

// =========================================
// FOUNDER / ADMIN BYPASS
// =========================================
// Emails that bypass paywalls + quota limits. MUST match the list in
// the Flutter client at lib/config/api_config.dart -> adminEmails.
// Comparison is case-insensitive (everything normalized to lowercase).
//
// SECURITY: anyone can pass any string as `userEmail` in a request body,
// so this list alone doesn't authenticate the caller. To prevent spoofing,
// the production version should verify a Firebase ID token from the
// Authorization header and read the email claim from the verified token.
// For now we trust the body (single-developer admin usage). Add Firebase
// Admin SDK verification before the public launch.
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'sarry1254@gmail.com')
  .split(',')
  .map(e => e.trim().toLowerCase())
  .filter(Boolean);

function isAdminEmail(email) {
  if (!email || typeof email !== 'string') return false;
  return ADMIN_EMAILS.includes(email.trim().toLowerCase());
}

// =========================================
// FIREBASE AUTH MIDDLEWARE — verify ID token
// =========================================
// Every protected endpoint MUST call verifyAuth() before doing anything.
// Returns { uid, email, plan, isAdmin } on success; sends 401 + returns null on failure.
//
// SECURITY: this replaces trusting client-supplied userEmail. The email here
// comes from a Firebase-signed token, so users can't spoof admin status.
async function verifyAuth(req, res, { allowAnonymous = false } = {}) {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/);
  if (!match) {
    if (allowAnonymous) return { uid: null, email: null, plan: 'anonymous', isAdmin: false };
    res.status(401).json({ error: 'Missing Authorization: Bearer <Firebase ID token>' });
    return null;
  }
  if (!firebaseAdmin) {
    res.status(503).json({ error: 'Auth not configured on server (FIREBASE_SERVICE_ACCOUNT_JSON missing)' });
    return null;
  }
  try {
    const decoded = await firebaseAdmin.auth().verifyIdToken(match[1]);
    const email = (decoded.email || '').toLowerCase();

    // Look up user's plan from Firestore (used for rate-limit tier).
    //
    // SOURCE-OF-TRUTH NOTE: there are two places plan can live in
    // Firestore — and they go out of sync for users who paid before
    // the FIREBASE_SERVICE_ACCOUNT_JSON env was set on Render (or
    // whose webhook only updated one of the two docs):
    //
    //   1. users/{uid}/subscription/current  ← canonical, written
    //      by the Razorpay webhook. Has state + plan + period info.
    //   2. usage/{uid}.plan                  ← legacy, written by
    //      the old usage-tracking path. Often stale or missing.
    //
    // We prefer the canonical subscription doc when its state shows
    // the user still has access. usage/{uid}.plan is only consulted
    // as a fallback. Without this, paying users get rate-limited as
    // free (chat: 1/day) even while the admin dashboard correctly
    // shows them as premium — exactly the "limit reached on first
    // chat" bug users reported.
    let plan = 'free';
    try {
      if (firestoreDb) {
        const [subDoc, usageDoc] = await Promise.all([
          firestoreDb.doc(`users/${decoded.uid}/subscription/current`).get(),
          firestoreDb.doc(`usage/${decoded.uid}`).get(),
        ]);

        // Canonical first — pick this plan if the subscription is
        // still entitling the user to paid features. cancelledPending
        // keeps access until period end, so it counts.
        const activeStates = new Set([
          'active', 'trialing', 'cancelledPending',
        ]);
        if (subDoc.exists) {
          const sub = subDoc.data() || {};
          if (sub.plan && activeStates.has(sub.state)) {
            // One-time Starter Pass: honour it only until passExpiresAt.
            // After 7 days it lapses and the user is treated as free again
            // (no auto-renewal). Recurring plans have no passExpiresAt.
            const passExp = sub.passExpiresAt && sub.passExpiresAt.toDate
              ? sub.passExpiresAt.toDate() : null;
            const passExpired = sub.isOneTime && passExp && passExp.getTime() < Date.now();
            if (!passExpired) {
              plan = sub.plan;
            }
          }
        }

        // Legacy fallback. Only consulted if the canonical doc didn't
        // give us a paid plan — otherwise we'd let a stale usage entry
        // downgrade a current subscriber. Also respect an expired pass
        // mirrored onto usage/{uid}.
        if (plan === 'free' && usageDoc.exists && usageDoc.data().plan) {
          const u = usageDoc.data();
          const uExp = u.passExpiresAt && u.passExpiresAt.toDate ? u.passExpiresAt.toDate() : null;
          const uExpired = uExp && uExp.getTime() < Date.now();
          if (!uExpired) plan = u.plan;
        }
      }
    } catch (_) {}

    return {
      uid: decoded.uid,
      email,
      plan,
      isAdmin: isAdminEmail(email),
    };
  } catch (e) {
    console.warn('[auth] Token verification failed:', e.message);
    res.status(401).json({ error: 'Invalid or expired token' });
    return null;
  }
}

// =========================================
// PER-UID RATE LIMITER — Firestore counters
// =========================================
// Daily caps per UID per action. Admins always allowed.
// Returns true if allowed; sends 429 + returns false if over limit.
// Server daily caps — MUST match client-side caps in
// lib/models/subscription_plan.dart (chatLimit / palmLimit).
// Mismatch causes confusing UX: client says "you have 1 free chat"
// but server allows 5 → user sends 4 more, then sees "5/5 limit
// reached" message that doesn't match what we promised.
const RATE_LIMITS = {
  // `insight` is the kundli-screen auto-readings (D1 main + D9 Navamsha
  // + D10 Dasamsa). Real-user feedback: opening the chart screen to
  // check planet placements burned the user's 1 free chat quota for the
  // day, because the screen auto-fires /chat to generate the readings.
  // Separated into its own quota so users can BROWSE their chart freely
  // without losing their ability to actually chat.
  // IMPORTANT: `chat` and `palm` are enforced PER CALENDAR MONTH (subscription
  // allowance); horoscope/chart/search/insight are PER DAY (abuse caps). The
  // period split is handled in rateLimit() via MONTHLY_ACTIONS.
  //
  // free.chat is additionally capped LIFETIME (1 chat ever) by the check in
  // the /chat handler; the value here is a monthly backstop.
  //   trial    = ₹199/mo  → 35 chats/mo,  2 palm/mo
  //   standard = ₹499/mo  → 100 chats/mo, 5 palm/mo
  //   premium  = ₹999/mo  → unlimited chats + unlimited palm
  // `home_daily` is the Home screen's own read: a headline rule plus three
  // lines per the §4 rule-order. One-ish per day is the real usage shape;
  // the daily quotas here allow for a retry and a language switch, nothing
  // more — abuse would mean regenerating the same cached doc.
  free:        { chat: 1,   palm: 0,  horoscope: 30,  chart: 10,  search: 20,  insight: 5, mulank_gen: 5,  home_daily: 3 },
  // pass = ₹49/WEEK front-door: 21 chats/WEEK, 0 palm. chat resets weekly
  // (see rateLimit() — 'pass' plan uses a weekly period key).
  pass:        { chat: 21,  palm: 0,  horoscope: 60,  chart: 60,  search: 100, insight: 30, mulank_gen: 10, home_daily: 10 },
  trial:       { chat: 50,  palm: 2,  horoscope: 100, chart: 100, search: 200, insight: 60, mulank_gen: 20, home_daily: 20 },
  standard:    { chat: 100, palm: 5,  horoscope: 200, chart: 150, search: 300, insight: 100, mulank_gen: 30, home_daily: 30 },
  premium:     { chat: -1,  palm: -1, horoscope: 500, chart: 200, search: 500, insight: 200, mulank_gen: 60, home_daily: 100 },
  anonymous:   { chat: 0,   palm: 0,  horoscope: 0,   chart: 0,   search: 0,   insight: 0, mulank_gen: 0,  home_daily: 0 },
};

// Kundli-screen auto-readings have distinctive prompt openings. Recognising
// them on the server lets us route to the `insight` quota without needing
// an app update — current AABs benefit immediately.
//
// Distinguishing kundli-insight from a real user question:
//   - D1 main reading:  "From my birth chart, give me a personalized Vedic reading covering personality..."
//   - D9 Navamsha:      "Give me a Navamsha (D9) reading focused on..."
//   - D10 Dasamsa:      "Give me a Dasamsa (D10) reading focused on..."
// These are bot prompts the app sends; they don't match real user phrasing.
const INSIGHT_PROMPT_FINGERPRINTS = [
  /^\s*From my birth chart,\s*give me a personalized Vedic reading covering personality/i,
  /^\s*Give me a Navamsha\s*\(D9\)\s*reading/i,
  // D10 prompt is "Give me a Dasamsa (D10) career reading focused on..."
  // — note "career" sits between (D10) and "reading".
  /^\s*Give me a Dasamsa\s*\(D10\)\s+\w+\s+reading/i,
];

function isKundliInsightPrompt(question) {
  if (!question || typeof question !== 'string') return false;
  return INSIGHT_PROMPT_FINGERPRINTS.some(re => re.test(question));
}

// Rate-limit bucket period + TTL for an action/plan.
//   chat/palm → WEEKLY for the ₹49 'pass' plan, MONTHLY for other paid tiers.
//   everything else → DAILY.
function rateLimitPeriod(action, plan) {
  const isAllowance = action === 'chat' || action === 'palm';
  if (isAllowance && plan === 'pass') {
    const weekIndex = Math.floor(Date.now() / (7 * 24 * 60 * 60 * 1000));
    return { period: `w${weekIndex}`, ttlMs: 10 * 24 * 60 * 60 * 1000 };
  }
  if (isAllowance) {
    return { period: new Date().toISOString().slice(0, 7), ttlMs: 40 * 24 * 60 * 60 * 1000 };
  }
  return { period: new Date().toISOString().slice(0, 10), ttlMs: 48 * 60 * 60 * 1000 };
}

async function rateLimit(auth, action, res) {
  if (!auth || auth.isAdmin) return true;          // Admins skip
  if (!firestoreDb) return true;                    // Fail open if Firestore not configured
  const tier = RATE_LIMITS[auth.plan] || RATE_LIMITS.free;
  const limit = tier[action];
  if (limit === undefined || limit < 0) return true;
  if (limit === 0) {
    res.status(401).json({ error: 'Login required for this feature' });
    return false;
  }

  // chat + palm are subscription allowances: WEEKLY for the ₹49 'pass' plan,
  // MONTHLY for trial/standard/premium. Everything else is DAILY.
  //   weekly  → key `w{weekIndex}` (+10-day TTL)
  //   monthly → key `yyyy-mm`      (+40-day TTL)
  //   daily   → key `yyyy-mm-dd`   (+48h TTL)
  const { period, ttlMs } = rateLimitPeriod(action, auth.plan);
  const ref = firestoreDb.doc(`rate_limits/${auth.uid}_${period}`);
  try {
    let observedUsedBefore = null;
    let observedDocExisted = null;
    const result = await firestoreDb.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      observedDocExisted = doc.exists;
      const data = doc.exists ? doc.data() : {};
      const used = data[action] || 0;
      observedUsedBefore = used;
      if (used >= limit) return { allowed: false, used, limit };
      tx.set(ref, {
        ...data,
        [action]: used + 1,
        updatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
        // Firestore TTL policy on `expiresAt` deletes the doc.
        expiresAt: new Date(Date.now() + ttlMs),
      }, { merge: true });
      return { allowed: true, used: used + 1, limit };
    });

    // Diagnostic: log every successful slot reservation. Pairs with the
    // existing 429 log so we can trace the full lifecycle per user —
    // when their counter went 0→1, 1→2, etc. Without this we can't
    // tell whether a user has actually been making chat requests today
    // or whether something else is incrementing their counter.
    if (result.allowed) {
      console.log(
        `[rateLimit ok] uid=${auth.uid} email=${auth.email || '?'} ` +
        `plan=${auth.plan} action=${action} ` +
        `used=${result.used}/${result.limit} ` +
        `(docExisted=${observedDocExisted} usedBefore=${observedUsedBefore})`,
      );
    }

    if (!result.allowed) {
      // Diagnostic: log every 429 with the resolved plan + uid + email
      // so we can tell at a glance whether the user being blocked is
      // actually free (working as designed) or paid (a plan-lookup
      // bug — see PR #19). Without this line, Render logs only show
      // an anonymous "[POST] 429 .../chat" and we have no way to tell
      // why a given user hit the wall.
      console.warn(
        `[rateLimit 429] uid=${auth.uid} email=${auth.email || '?'} ` +
        `plan=${auth.plan} action=${action} ` +
        `used=${result.used}/${result.limit} ` +
        `(docExisted=${observedDocExisted} usedBefore=${observedUsedBefore})`,
      );
      res.status(429).json({
        error: `Daily ${action} limit reached (${result.used}/${result.limit}). Upgrade your plan for more.`,
        used: result.used,
        limit: result.limit,
        plan: auth.plan,
      });
      return false;
    }
    return true;
  } catch (e) {
    console.error('[rateLimit] error:', e.message);
    return true; // fail open — don't block users on infra error
  }
}

// Roll back a previously-incremented rate-limit counter. Use this when
// the endpoint that incremented later fails (LLM error, timeout, etc.) so
// the user isn't charged a quota slot for a request we couldn't fulfil.
// Bug context: with free chat = 1, a single LLM timeout would leave the
// user permanently at 1/1 for the day and every "first" chat afterwards
// would get an instant paywall.
async function rollbackRateLimit(auth, action) {
  if (!auth || auth.isAdmin) return;
  if (!firestoreDb) return;
  // Must target the SAME period key rateLimit() used (weekly for pass,
  // monthly for other paid tiers, daily otherwise) — else a failed chat
  // wouldn't refund the slot.
  const { period } = rateLimitPeriod(action, auth.plan);
  const ref = firestoreDb.doc(`rate_limits/${auth.uid}_${period}`);
  try {
    await firestoreDb.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      if (!doc.exists) return;
      const data = doc.data();
      const used = data[action] || 0;
      if (used <= 0) return;
      tx.set(ref, { ...data, [action]: used - 1 }, { merge: true });
    });
  } catch (e) {
    console.error('[rollbackRateLimit] error:', e.message);
  }
}

// =========================================
// HOROSCOPE CACHE — server-side per (sign × period × date)
// =========================================
function horoscopePeriodKey(period) {
  const d = new Date();
  if (period === 'daily' || period === 'tomorrow') {
    if (period === 'tomorrow') d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  }
  if (period === 'weekly') {
    const tmp = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    const dayNum = (tmp.getUTCDay() + 6) % 7;
    tmp.setUTCDate(tmp.getUTCDate() - dayNum);
    return tmp.toISOString().slice(0, 10);
  }
  if (period === 'monthly') return d.toISOString().slice(0, 7);
  return d.toISOString().slice(0, 10);
}

async function getCachedHoroscope(sign, period, language) {
  if (!firestoreDb) return null;
  const key = `${sign.toLowerCase()}_${period}_${language || 'hinglish'}_${horoscopePeriodKey(period)}`.replace(/\s+/g, '_');
  try {
    const doc = await firestoreDb.doc(`horoscope_cache/${key}`).get();
    if (doc.exists) return doc.data();
  } catch (e) {
    console.warn('[cache] read error:', e.message);
  }
  return null;
}

async function setCachedHoroscope(sign, period, data, language) {
  if (!firestoreDb) return;
  const key = `${sign.toLowerCase()}_${period}_${language || 'hinglish'}_${horoscopePeriodKey(period)}`.replace(/\s+/g, '_');
  const ttlHours = period === 'daily' || period === 'tomorrow' ? 30 : period === 'weekly' ? 24 * 8 : 24 * 32;
  try {
    await firestoreDb.doc(`horoscope_cache/${key}`).set({
      ...data,
      generatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
      expiresAt: new Date(Date.now() + ttlHours * 60 * 60 * 1000),
    });
  } catch (e) {
    console.warn('[cache] write error:', e.message);
  }
}

// Hard caps to prevent prompt-injection cost attacks
const MAX_QUESTION_LEN = 500;

// =========================================
// ADMIN ENDPOINT GUARD — Firebase auth + isAdmin
// =========================================
// Replaces the weak ?key=ADMIN_KEY query param check (which was hardcoded
// in the public repo and brute-forceable). Now requires:
//  1. Valid Firebase ID token in Authorization header
//  2. Token's email is in ADMIN_EMAILS list
//
// LEGACY FALLBACK: still accepts ?key=ADMIN_KEY if firebase-admin isn't
// configured yet, so admin dashboard doesn't break during Render config
// migration. Remove this fallback once FIREBASE_SERVICE_ACCOUNT_JSON is set.
async function requireAdmin(req, res) {
  // Legacy fallback for setup phase only
  if (!firebaseAdmin && req.query.key === ADMIN_KEY) {
    return { uid: 'legacy-admin', email: 'legacy-admin', isAdmin: true };
  }
  const auth = await verifyAuth(req, res);
  if (!auth) return null;
  if (!auth.isAdmin) {
    res.status(403).json({ error: 'Admin access required' });
    return null;
  }
  return auth;
}

// =========================================
// ADMIN READ CACHE
// =========================================
//
// Opening the dashboard fans out to collection-group scans of chats,
// subscriptions and payments — several thousand document reads per
// session, and subscriptions is scanned twice (overview and the
// subscriptions tab). Reloading the page pays the whole bill again.
//
// On Firestore's free tier that is enough to exhaust a day's read quota
// in a couple of page loads, after which everything Firestore-backed
// starts failing — including the app's own plan lookups.
//
// These numbers are analytics, not live state. Serving them from memory
// for a few minutes makes repeat loads cost zero reads. Memory rather
// than a Firestore doc deliberately: writing the cache would itself
// consume quota, and losing it on redeploy is harmless.
//
// Pass ?fresh=1 to bypass and recompute.
// 30 minutes, not 5. These are business metrics, not a live feed — nobody
// needs MRR to the minute, and every expiry costs thousands of document
// reads. `?fresh=1` is there for when you genuinely need it now.
// Overridable so it can be tuned without a deploy.
const ADMIN_CACHE_TTL_MS = Number(process.env.ADMIN_CACHE_TTL_MS || 30 * 60 * 1000);

// The implementation, and the reasoning behind the two levels, live in
// lib/admin-cache.js — index.js has an unconditional app.listen(), so
// nothing defined in this file can be required from a test.
//
// getDb is a thunk because firestoreDb is assigned during startup, below
// this point; capturing the value here would pin it to null forever.
const _adminCacheApi = createAdminCache({
  getDb: () => firestoreDb,
  ttlMs: ADMIN_CACHE_TTL_MS,
  maxRecomputesPerDay: Number(process.env.ADMIN_MAX_RECOMPUTES_PER_DAY || 5),
});
const adminCacheGet = (req, key) => _adminCacheApi.get(req, key);
const adminCacheSet = (key, value) => _adminCacheApi.set(key, value);

/**
 * Every `subscription/current` doc, once, shared by /admin/api/overview and
 * /admin/api/subscriptions.
 *
 * Both endpoints used to run their own `collectionGroup('subscription').get()`,
 * so one dashboard tour scanned the whole collection group TWICE for the same
 * rows. Cached under its own key, so the two endpoints also share the cache
 * rather than each holding a copy.
 *
 * Timestamps are flattened to ISO strings here. Both callers test for
 * `.toDate()` to recognise a Firestore Timestamp, and that method does not
 * survive the JSON round trip through the L2 cache — dates would come back
 * null on a cache hit and only on a cache hit, which is the kind of bug that
 * looks like bad data rather than bad caching. Strings behave identically on
 * both paths, and the callers already accept a string.
 */
function _isoish(v) {
  if (v && typeof v.toDate === 'function') {
    try { return v.toDate().toISOString(); } catch (_) { return null; }
  }
  return v;
}

async function loadSubscriptionRows(req) {
  const cached = await adminCacheGet(req, 'subs-raw');
  if (cached && cached.value && Array.isArray(cached.value.rows)) {
    return cached.value.rows;
  }

  const snap = await firestoreDb.collectionGroup('subscription').get();
  const rows = [];
  for (const doc of snap.docs) {
    if (doc.id !== 'current') continue;
    const uid = doc.ref.parent.parent ? doc.ref.parent.parent.id : null;
    if (!uid) continue;
    const raw = doc.data() || {};
    const data = {};
    for (const k of Object.keys(raw)) data[k] = _isoish(raw[k]);
    rows.push({ uid, data });
  }
  await adminCacheSet('subs-raw', { rows });
  return rows;
}

/**
 * uid -> { source, medium } for every user, cached.
 *
 * This is a full scan of `users`, and it has to be: it supplies the
 * DENOMINATOR of the per-source conversion funnel, so every signup must be
 * counted or the percentages are wrong. `.select('attribution')` trims the
 * bandwidth but not the read count — Firestore bills one read per document
 * regardless of how few fields you ask for — so the only honest way to make
 * this cheap is to do it rarely rather than to do less of it.
 *
 * Bounding it with a limit was the obvious move and is the wrong one: it
 * would quietly shrink the denominator and inflate every creator's
 * conversion rate, which is worse than a slow dashboard because it looks
 * like a result.
 */
async function loadUserAttribution(req) {
  const cached = await adminCacheGet(req, 'users-attribution');
  if (cached && cached.value && cached.value.attr) return cached.value.attr;

  const snap = await firestoreDb.collection('users').select('attribution').get();
  const attr = {};
  snap.forEach(doc => {
    const a = (doc.data() || {}).attribution;
    attr[doc.id] = {
      source: (a && a.source) || null,
      medium: (a && a.medium) || null,
    };
  });
  await adminCacheSet('users-attribution', { attr });
  return attr;
}

/**
 * Wraps an admin response so the dashboard can say how old it is.
 *
 * `_stale` means the figures are past the TTL and were served anyway,
 * because the day's recompute budget is spent. The dashboard must show
 * that rather than present them as current — a silently stale number is
 * worse than an obviously old one, because decisions get made on it.
 */
function withCacheMeta(value, cached, meta) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return {
    ...value,
    _cached: !!cached,
    _cachedAt: meta && typeof meta.at === 'number' ? meta.at : Date.now(),
    _stale: !!(meta && meta.stale),
  };
}

// =========================================
// RAZORPAY SUBSCRIPTIONS (configured per env)
// =========================================
// Plan IDs are created on dashboard.razorpay.com -> Subscriptions -> Plans
// then set in Render env vars. Falls back to placeholders for dev.
const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || '';
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';
const RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || '';
const RAZORPAY_PLAN_PASS = process.env.RAZORPAY_PLAN_PASS || 'plan_pass_49_weekly_placeholder';
// Razorpay Offer id that discounts the FIRST cycle of the Pass to ₹49
// against a ₹99/week plan. Unset means no introductory pricing: the plan
// charges its own rate every cycle, and the app must keep showing a flat
// price (kPassIntroPricingLive stays false on that side).
//
// Razorpay applies an offer to a subscription at creation time only, so
// this cannot be added to subscriptions that already exist.
const RAZORPAY_OFFER_PASS_INTRO = process.env.RAZORPAY_OFFER_PASS_INTRO || '';
const RAZORPAY_PLAN_TRIAL = process.env.RAZORPAY_PLAN_TRIAL || 'plan_trial_99_placeholder';
const RAZORPAY_PLAN_STANDARD = process.env.RAZORPAY_PLAN_STANDARD || 'plan_standard_199_placeholder';
const RAZORPAY_PLAN_PREMIUM = process.env.RAZORPAY_PLAN_PREMIUM || 'plan_premium_499_placeholder';
const isRazorpayConfigured = !!(RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET);
if (!isRazorpayConfigured) {
  console.warn('[Razorpay] keys not set — subscription endpoints will return 503 until configured');
}

// Auto-close unbalanced { and [ in a JSON-ish string. Gemini sometimes
// truncates a response mid-array or mid-object — closing the openers in
// reverse order is usually enough to rescue the structure.
//
// Walks character-by-character respecting string literals + escapes so
// braces/brackets inside strings don't confuse the counter.
function balanceJsonBrackets(s) {
  if (!s || typeof s !== 'string') return s;
  const stack = [];
  let inStr = false, esc = false;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      out += c;
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { out += c; inStr = true; continue; }
    if (c === '{' || c === '[') { stack.push(c); out += c; continue; }
    if (c === '}' || c === ']') {
      const top = stack[stack.length - 1];
      if ((c === '}' && top === '{') || (c === ']' && top === '[')) {
        stack.pop();
        out += c;
      } else if (top) {
        // Mismatched closer (e.g. `}` while still inside an array) —
        // auto-close the inner container first, then re-process this
        // character against the now-exposed parent.
        out += top === '{' ? '}' : ']';
        stack.pop();
        i--;
      }
      // No opener at all → drop the stray closer.
      continue;
    }
    out += c;
  }
  out = out.replace(/,(\s*)$/, '$1');
  while (stack.length) {
    const opener = stack.pop();
    out += opener === '{' ? '}' : ']';
  }
  return out;
}

// =========================================
// CONVERSATION STORE (in-memory admin log)
// =========================================
const conversationStore = new Map();
const MAX_CONVERSATION_USERS = 200; // Cap memory — keep only last 200 users
// Key: userIdentifier (name+place), Value: { profile, messages[], firstSeen, lastSeen }

// =========================================
// HOROSCOPE CACHE (pre-generated per sign)
// =========================================
const horoscopeCache = new Map();
// Key: "aries_daily_2026-04-15", Value: { data, generatedAt }

const ZODIAC_SIGNS = [
  'Aries', 'Taurus', 'Gemini', 'Cancer', 'Leo', 'Virgo',
  'Libra', 'Scorpio', 'Sagittarius', 'Capricorn', 'Aquarius', 'Pisces',
];

// Map Sanskrit / Vedic rashi names (as the Flutter app sends them, e.g.
// "Mesha (Aries)", "Vrishabha (Taurus)") back to the English key the cache
// and validation use. Also accepts plain English input.
const SANSKRIT_TO_ENGLISH = {
  'mesha': 'Aries', 'vrishabha': 'Taurus', 'vrishabh': 'Taurus',
  'mithuna': 'Gemini', 'mithun': 'Gemini',
  'karka': 'Cancer', 'kark': 'Cancer',
  'simha': 'Leo', 'sinh': 'Leo',
  'kanya': 'Virgo',
  'tula': 'Libra',
  'vrishchika': 'Scorpio', 'vrischika': 'Scorpio', 'vrishchik': 'Scorpio',
  'dhanu': 'Sagittarius', 'dhanus': 'Sagittarius',
  'makara': 'Capricorn', 'makar': 'Capricorn',
  'kumbha': 'Aquarius', 'kumbh': 'Aquarius',
  'meena': 'Pisces', 'meen': 'Pisces',
};

function normalizeSign(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  // 1) Parenthesized English: "Mesha (Aries)" → "Aries"
  const paren = s.match(/\(([^)]+)\)/);
  if (paren) {
    const candidate = paren[1].trim();
    const match = ZODIAC_SIGNS.find(z => z.toLowerCase() === candidate.toLowerCase());
    if (match) return match;
  }
  // 2) Plain English input
  const plain = ZODIAC_SIGNS.find(z => z.toLowerCase() === s.toLowerCase());
  if (plain) return plain;
  // 3) Plain Sanskrit input (no parens)
  const firstWord = s.split(/\s+/)[0].toLowerCase();
  if (SANSKRIT_TO_ENGLISH[firstWord]) return SANSKRIT_TO_ENGLISH[firstWord];
  return null;
}
const HOROSCOPE_PERIODS = ['daily', 'tomorrow', 'weekly', 'monthly'];

function storeConversation(userProfile, birthDate, birthTime, place, question, answer, chartUsed, sources) {
  // Create a user key from profile info
  const userKey = `${(place || 'unknown').toLowerCase().trim()}_${(birthDate || '').trim()}`;

  // Extract name from profile string
  let userName = 'Anonymous';
  if (userProfile) {
    const nameMatch = userProfile.match(/(?:Name|name)[:\s]*([^\n,|]+)/i);
    if (nameMatch) userName = nameMatch[1].trim();
  }

  if (!conversationStore.has(userKey)) {
    // Cap memory: remove oldest user if at limit
    if (conversationStore.size >= MAX_CONVERSATION_USERS) {
      let oldestKey = null, oldestTime = Infinity;
      for (const [k, v] of conversationStore) {
        if (v.lastSeen.getTime() < oldestTime) {
          oldestTime = v.lastSeen.getTime();
          oldestKey = k;
        }
      }
      if (oldestKey) conversationStore.delete(oldestKey);
    }

    conversationStore.set(userKey, {
      userName,
      userProfile: userProfile || '',
      birthDate: birthDate || '',
      birthTime: birthTime || '',
      place: place || '',
      firstSeen: new Date(),
      lastSeen: new Date(),
      messages: [],
      totalQuestions: 0,
    });
  }

  const user = conversationStore.get(userKey);
  user.lastSeen = new Date();
  user.totalQuestions++;
  user.messages.push({
    role: 'user',
    text: question,
    timestamp: new Date(),
  });
  user.messages.push({
    role: 'ai',
    text: answer,
    timestamp: new Date(),
    chartUsed: chartUsed || false,
    sourcesCount: sources ? sources.length : 0,
  });
}

// --- LOAD KNOWLEDGE BASE ---
let knowledgeBase = null;

function loadKnowledgeBase() {
  if (knowledgeBase) return knowledgeBase;
  try {
    knowledgeBase = require('./knowledge_base.json');
    // KB on disk can be an Array OR an indexed object {"0": {...}, ...}.
    // Normalise to an array so downstream code (cosine search) doesn't
    // care which shape was written by the original loader vs the
    // ingest-runner's appender.
    if (!Array.isArray(knowledgeBase)) {
      knowledgeBase = Object.values(knowledgeBase);
    }
    console.log(`Knowledge base loaded: ${knowledgeBase.length} chunks`);
  } catch (e) {
    console.error('Failed to load knowledge base:', e.message);
    knowledgeBase = [];
  }
  return knowledgeBase;
}

// Force-reload from disk (used after the ingest-runner appends new
// chunks so the changes are searchable without a server restart).
function reloadKnowledgeBase() {
  knowledgeBase = null;
  // Bust require cache so disk re-read picks up the updated JSON.
  delete require.cache[require.resolve('./knowledge_base.json')];
  return loadKnowledgeBase();
}

// --- VECTOR SIMILARITY ---
function cosineSimilarity(a, b) {
  let dot = 0, magA = 0, magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

function findRelevantChunks(queryEmbedding, chunks, topK = 8) {
  const scored = chunks.map(chunk => ({
    ...chunk,
    score: cosineSimilarity(queryEmbedding, chunk.embedding),
  }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

// ─────────── RAG SIGNAL ENHANCEMENT ───────────
//
// Goal: make the retrieval pull more topically-relevant chunks from the
// 549 indexed chunks (BPHS + Phaladeepika), without changing the corpus.
//
// Three signal upgrades layered on top of plain cosine similarity:
//
// 1. detectQuestionTopics(question) — classify the user's free-text
//    question into one or more astrology domains by keyword (career,
//    marriage, finance, health, children, spirituality, foreign, etc.)
//    Each domain maps to a vocab pack: classical Sanskrit terms +
//    relevant house numbers + planet names known from the shastras.
//
// 2. buildEnrichedQuery(question, chartData, topics) — concatenates
//    the user's literal text + chart facts + topic vocab. This is what
//    becomes the embedding query. Wider vocab => more BPHS / Phaladeepika
//    chunks score high on cosine, because the indexed text uses the same
//    Sanskrit/house terminology.
//
// 3. fetchAndDiversify(...) — pull TOP_K * 3 candidates first, then
//    apply MMR (Maximal Marginal Relevance) — pick chunks that are both
//    relevant AND distinct from each other. Prevents 8 results all
//    being from the same chapter when the question spans topics.

const TOPIC_VOCAB = {
  career: 'career profession job work karma karya 10th house dasamsa Saturn Mercury Sun Mars Karmesh dignity dasha bhukti professional success vocational rajyog',
  marriage: 'marriage wedding wife husband Kalatra 7th house saptamesh navamsha D9 Venus Jupiter Mars Mangal dosha vivah kalathra bhava commitment matrimony spouse legal union',
  romance: 'romance love attraction affection 5th house Purva Punya panchamesh Venus Moon Mars rati sringara emotional bond crush infatuation feelings heart desire',
  relationship: 'relationship girlfriend boyfriend dating partner companion 5th house 7th house Venus Mars Moon attraction connection bond intimate love affair courting',
  finance: 'wealth money finance dhana 2nd house 11th house labha Jupiter Mercury Venus dhanesh Lakshmi Kubera artha lakshmi yoga prosperity affluence',
  health: 'health body sickness disease 6th house ari Mars Sun Saturn Rahu Ketu roga arishta longevity arogya immunity ailment',
  children: 'children child progeny putra 5th house panchamesh Jupiter Sun Moon putra bhava santati offspring fertility',
  spirituality: 'spirituality moksha dharma 9th house 12th house Jupiter Ketu vimshamsha D20 sadhana meditation devotion gyana pilgrimage tapasya guru bhakti',
  foreign: 'foreign travel abroad relocation 12th house 9th house Rahu Mercury Saturn videsh yatra migration overseas pravas',
  education: 'education learning study vidya 4th house 5th house Mercury Jupiter Saraswati gyana research scholar academics',
  family: 'family mother father siblings 4th house 3rd house parents matri pitri Moon Sun Mars sukhabhava parivar relatives',
  litigation: 'litigation enemies dispute legal 6th house 8th house Mars Saturn Rahu shatru opponents court case lawsuit conflict',
  longevity: 'longevity lifespan age 1st house 8th house Saturn Mars ayur balarishta arishta yoga life span vitality',
  remedies: 'remedies upay mantra gemstone fasting daan donation puja worship parihara propitiation karmaphala spiritual practice',
  timing: 'timing when dasha bhukti antardasha transit gochara sade sati specific period years kaal time prediction event',
  personality: 'personality character nature swabhava 1st house lagna ascendant Sun Moon temperament aura disposition',
  general: 'rajayoga dhanayoga vipreet jeevan life general overall future destiny prarabdha karma fate fortune bhagya'
};

function detectQuestionTopics(question) {
  if (!question || typeof question !== 'string') return ['general'];
  const q = question.toLowerCase();
  const matches = [];

  const triggers = {
    career: /\b(career|job|work|profession|business|naukri|kaam|kaarya|karma|promotion|salary)\b/,
    marriage: /\b(marriage|marry|married|shaadi|vivah|wedding|matrimony|spouse|wife|husband|divorce|engaged|engagement|kab.*shaadi|when.*married|when.*marriage)\b/,
    romance: /\b(love|romance|romantic|crush|attraction|feelings|heart|pyaar|prem|ishq|mohabbat|infatuation|first love)\b/,
    relationship: /\b(girlfriend|boyfriend|gf|bf|dating|relationship|partner|companion|breakup|patch up|love affair|courting|committed)\b/,
    finance: /\b(money|wealth|rich|finance|financial|paisa|dhan|income|earnings|wealthy|debt|loan|investment|property)\b/,
    health: /\b(health|sick|illness|disease|bimari|swasth|fitness|medical|surgery|pain|recovery|treatment)\b/,
    children: /\b(child|children|baby|pregnant|pregnancy|bachcha|santan|santati|putra|son|daughter|conceive|fertility)\b/,
    spirituality: /\b(spiritual|moksha|dharma|god|bhagwan|meditation|sadhana|guru|enlightenment|devotion|bhakti|temple|pilgrimage)\b/,
    foreign: /\b(foreign|abroad|visa|videsh|country|migrate|migration|relocate|nri|overseas|usa|uk|canada|australia)\b/,
    education: /\b(study|education|exam|college|university|degree|padhai|vidya|learning|course|research|phd|scholar)\b/,
    family: /\b(family|mother|father|parent|maa|papa|mom|dad|brother|sister|bhai|behen|parivar|relative)\b/,
    litigation: /\b(court|case|legal|lawsuit|enemy|shatru|dispute|fight|conflict|police|crime|punishment)\b/,
    longevity: /\b(age|lifespan|long life|death|ayu|jeevan|live long|will i live)\b/,
    remedies: /\b(remedy|remedies|upay|upaay|mantra|gemstone|stone|ratna|fast|vrat|puja|donation|daan|parihara|solution|cure|fix)\b/,
    timing: /\b(when|kab|year|month|date|time|how long|after how|aaj|kal|abhi|future|jaldi|soon)\b/,
    personality: /\b(personality|nature|character|swabhav|kaisa hu|kaisa hoon|kaisi hu|who am i|tell me about myself)\b/,
  };

  for (const [topic, re] of Object.entries(triggers)) {
    if (re.test(q)) matches.push(topic);
  }
  return matches.length > 0 ? matches : ['general'];
}

function buildEnrichedQuery(question, chartData, topics) {
  const parts = [question];

  if (chartData) {
    const planets = Object.entries(chartData.planets)
      .map(([name, d]) => `${name} in ${d.sign} house ${d.house}`)
      .join(', ');
    parts.push(`${chartData.ascendant.sign} lagna`);
    parts.push(`${chartData.dasha.mahadasha} mahadasha ${chartData.dasha.antardasha || ''} antardasha`);
    parts.push(planets);
  }

  for (const topic of topics) {
    if (TOPIC_VOCAB[topic]) parts.push(TOPIC_VOCAB[topic]);
  }

  return parts.join(' ').slice(0, 1500); // embedding model handles up to ~2048 tokens, leave headroom
}

// When the LLM classifier fails (timeout, parse error, quota), we
// still want the regex-fallback path to give varied answers — not the
// default "anchor on current dasha" generic reply. This map gives each
// regex topic a one-line focus directive matching what the LLM would
// have produced. Same purpose, lower quality, but better than nothing.
const FOCUS_BY_TOPIC = {
  career: '10th house lord, its placement and aspects, plus Dasamsa (D10) chart. Reference current dasha only if dasha lord directly involves career houses.',
  marriage: '7th house lord, its placement and aspects, plus Navamsha (D9) chart. Venus dignity for both genders. Mars for Mangal dosha checks. Age must be considered.',
  romance: '5th house (Purva Punya / romance), its lord, and Venus placement. Moon for emotional disposition. Avoid jumping to marriage timing.',
  relationship: '5th house for romance + 7th house for commitment, Venus for attraction, Mars/Moon for emotional dynamics. Distinguish casual dating from serious commitment.',
  finance: '2nd house (accumulated wealth), 11th house (gains), and their lords. Jupiter for wealth karaka. Distinguish steady income from sudden gains (5th).',
  health: '6th house (illness), 1st house lord (vitality), ascendant strength. Mars for inflammation, Saturn for chronic, Moon for mental. Never predict severe outcomes.',
  children: '5th house (santan) and its lord, Jupiter as putra karaka, 9th house. Consider current age and marital status.',
  spirituality: '9th house (dharma), 12th house (moksha), Jupiter, Ketu. Vimshamsha (D20) if available.',
  foreign: '12th house (foreign lands), 9th house (long journeys), Rahu placement. Distinguish travel from settlement.',
  education: '4th house (basic education), 5th house (intelligence/higher learning), Mercury, Jupiter. 9th for PhD/research.',
  family: 'Specific bhava per relation: 4th=mother, 9th=father, 3rd=siblings. Reference karakas Moon (mother), Sun (father), Mars (brothers), Mercury (cousins).',
  litigation: '6th house (enemies), 8th house (sudden losses), Mars and Saturn placements.',
  longevity: '8th house, ascendant lord, balarishta / madhya / poorna ayur classification. Do not give specific death predictions ever.',
  remedies: 'Identify the afflicted planet from the chart and give MIX of spiritual (mantra/gem/fast) and concrete behavioral remedies.',
  timing: 'Current Mahadasha+Antardasha lord, sub-period dignity, transit Saturn/Jupiter aspects to relevant house.',
  personality: 'Ascendant sign + ascendant lord placement, Moon sign, Sun sign. Use the trio for full picture.',
  general: 'Pick the strongest unambiguous yoga or planetary configuration in the chart. Be specific, not generic.',
};

function synthesizeFocusFromTopic(topic) {
  return FOCUS_BY_TOPIC[topic] || FOCUS_BY_TOPIC.general;
}

// LLM-based question classifier. Uses gemini-2.5-flash-lite (cheap +
// fast: ~300ms, ~$0.0001 per call). Returns a structured analysis
// of the question that drives both retrieval AND answer focus:
//
//   {
//     topic: "marriage_timing" | "career_change" | "property_purchase" | ...
//     vocab: "specific Sanskrit/house/planet keywords to embed",
//     focus: "which chart factors to anchor the answer on",
//     novelty: "what makes THIS question different from a generic one"
//   }
//
// Why this beats regex: handles paraphrases, code-switching (Hinglish),
// and combined questions ("career and marriage in 2026") without me
// having to enumerate every possible phrasing. The focus field is the
// critical bit — it tells the main answer prompt to anchor on (say)
// the 10th lord and Dasamsa for a career question, instead of just
// defaulting to current dasha which makes every answer feel the same.
async function classifyQuestionWithLLM(question, chartData) {
  if (!question || !GEMINI_API_KEY) return null;

  const chartSummary = chartData ? (
    `Ascendant: ${chartData.ascendant.sign}. ` +
    `Current dasha: ${chartData.dasha.mahadasha}-${chartData.dasha.antardasha}. ` +
    `Key placements: ${Object.entries(chartData.planets)
      .map(([n, d]) => `${n} in ${d.sign} house ${d.house}`)
      .slice(0, 5).join(', ')}.`
  ) : 'No chart available.';

  const prompt = `You are an expert Vedic astrologer routing a user's question to the right shastra chapters. Reply ONLY with a JSON object, no markdown.

User question: "${question}"

User's chart context: ${chartSummary}

Return this exact JSON shape:
{
  "topic": "<one specific astrology sub-topic, e.g. marriage_timing, marriage_partner_nature, career_business_vs_job, career_promotion, career_change, finance_property, finance_debt, finance_wealth, finance_speculation, health_chronic, health_surgery, mental_health, family_mother, family_father, family_siblings, family_inlaws, children_conception, children_welfare, education_higher, education_exam_result, spirituality_path, spirituality_guru, foreign_settle, foreign_short_travel, longevity, remedies_general, remedies_marriage, romance, breakup_recovery, general>",
  "vocab": "<15-25 Sanskrit/English keywords classical Vedic texts use for THIS specific topic: relevant house numbers, planets, karakas, yogas, divisional charts. Be specific. Example for 'career_business': 'business entrepreneur 3rd house 7th house 10th house Mercury Mars Jupiter parakrama vyaya rajayoga svatantra independent venture'>",
  "focus": "<a one-sentence instruction telling the answering astrologer which chart factor(s) to anchor the prediction on, e.g. '7th lord and its placement in D9, plus Venus dignity' or '10th house lord, Dasamsa, current dasha lord effect on career sectors'>",
  "tone": "<one word: serious|hopeful|cautious|neutral|empathetic — based on the emotional weight of the question>"
}`;

  try {
    const genAI = getGenAI();
    const model = genAI.getGenerativeModel({
      model: 'gemini-2.5-flash-lite',
      generationConfig: {
        responseMimeType: 'application/json', // force JSON, no markdown fences
        temperature: 0.2,
        // No thinking needed for a simple classification — saves output tokens.
        thinkingConfig: { thinkingBudget: 0 },
      },
    });
    // Hard 3s timeout — if the classifier is slow we'd rather fall back
    // to regex than slow down chat. Race against a timeout promise.
    const result = await Promise.race([
      model.generateContent(prompt),
      new Promise((_, rej) => setTimeout(() => rej(new Error('classifier-timeout')), 2000)),
    ]);
    const text = result.response.text();
    // Extract first {...} balanced object in case model returns extra text.
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) {
      console.warn('[chat] LLM classifier returned non-JSON:', text.slice(0, 120));
      return null;
    }
    const slice = text.slice(start, end + 1);
    let parsed;
    try {
      parsed = JSON.parse(slice);
    } catch {
      // Apply the same bracket-balancer we use for the main chat JSON.
      parsed = JSON.parse(balanceJsonBrackets(slice));
    }
    if (parsed && typeof parsed.topic === 'string') {
      return {
        topic: parsed.topic,
        vocab: String(parsed.vocab || ''),
        focus: String(parsed.focus || ''),
        tone: String(parsed.tone || 'neutral'),
      };
    }
  } catch (e) {
    console.warn('[chat] LLM classifier failed:', String(e.message || e).slice(0, 160));
  }
  return null;
}

// Maximal Marginal Relevance: select topK chunks that are both highly
// relevant to the query AND diverse from each other. Prevents 8 nearly
// identical chunks from the same BPHS chapter dominating the context.
// lambda 0..1: 1 = pure relevance, 0 = pure diversity. 0.7 is a good
// middle ground that keeps quality high but enforces some spread.
function selectDiverseChunks(candidates, topK = 8, lambda = 0.7) {
  if (candidates.length <= topK) return candidates;
  const selected = [];
  const remaining = candidates.slice();

  // Always take the top-scoring one first.
  selected.push(remaining.shift());

  while (selected.length < topK && remaining.length > 0) {
    let bestIdx = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const c = remaining[i];
      // Max similarity to anything already picked.
      let maxSimToSelected = 0;
      for (const s of selected) {
        const sim = cosineSimilarity(c.embedding, s.embedding);
        if (sim > maxSimToSelected) maxSimToSelected = sim;
      }
      const mmr = lambda * c.score - (1 - lambda) * maxSimToSelected;
      if (mmr > bestScore) { bestScore = mmr; bestIdx = i; }
    }
    selected.push(remaining.splice(bestIdx, 1)[0]);
  }
  return selected;
}

// --- GEMINI HELPERS ---
function getGenAI() {
  if (!GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not configured');
  return new GoogleGenerativeAI(GEMINI_API_KEY);
}

async function getQueryEmbedding(text) {
  const genAI = getGenAI();
  const model = genAI.getGenerativeModel({ model: 'gemini-embedding-001' });
  const result = await model.embedContent({
    content: { parts: [{ text }] },
    taskType: 'RETRIEVAL_QUERY',
  });
  return result.embedding.values;
}

async function generateResponse(prompt, opts) {
  const genAI = getGenAI();
  // Pinned to explicit 2.5 versions. Do NOT use 'gemini-flash-latest' —
  // that alias silently routes to gemini-3-flash which has only 20 requests/day
  // on the free tier and will burn the key instantly.
  //
  // opts.preferLite=true → try gemini-2.5-flash-lite first (~2-3x faster
  // than flash, used for chat to stay safely under the app's 15s timeout
  // ceiling). Falls back to flash if lite errors. Horoscope keeps the
  // default flash-first order since it's cached anyway.
  //
  // opts.jsonSchema (optional) → set responseMimeType=application/json plus
  // a responseSchema in generationConfig. Gemini 2.5 then guarantees a
  // well-formed JSON reply matching the schema. This eliminates the
  // "malformed JSON" failure class (missing commas inside arrays, trailing
  // prose after the closing brace, etc.) that was silently surfacing the
  // raw JSON string as a chat bubble in production.
  const models = (opts && opts.preferLite)
    ? ['gemini-2.5-flash-lite', 'gemini-2.5-flash']
    : ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];

  // Temperature: LOW by default. This is a citation-grounded task
  // (rephrase deterministic chart facts + cited verses), NOT creative
  // writing. The SDK default (~1.0) encourages the model to drift from
  // the supplied facts — exactly what produced the "Venus mahadasha
  // reported as Jupiter" hallucination. Callers can override (horoscope
  // passes a higher value for a little day-to-day variety).
  const temperature = (opts && typeof opts.temperature === 'number')
    ? opts.temperature
    : 0.15;

  for (const modelName of models) {
    try {
      const modelConfig = {
        model: modelName,
        generationConfig: {
          temperature,
          // Disable Gemini 2.5 "thinking" tokens. They bill as OUTPUT
          // (~₹210/1M) and for RAG answers grounded in retrieved chunks +
          // a deterministic chart they add little quality but multiply
          // cost. This was the main driver of the Gemini bill spike.
          // Bump this (e.g. 256) if answer quality visibly drops.
          thinkingConfig: { thinkingBudget: 0 },
        },
      };
      if (opts && opts.jsonSchema) {
        modelConfig.generationConfig.responseMimeType = 'application/json';
        modelConfig.generationConfig.responseSchema = opts.jsonSchema;
      }
      const model = genAI.getGenerativeModel(modelConfig);
      const result = await model.generateContent(prompt);
      const u = result.response.usageMetadata || {};
      console.log(`Generated response using ${modelName} (temp=${temperature}${opts && opts.jsonSchema ? ', json-schema' : ''}) ` +
        `tokens: in=${u.promptTokenCount || '?'} out=${u.candidatesTokenCount || '?'} think=${u.thoughtsTokenCount || 0} total=${u.totalTokenCount || '?'}`);
      return result.response.text();
    } catch (err) {
      // Keep enough of the error to actually diagnose it. The old 80-char
      // cap was shorter than the endpoint URL the SDK puts in the message,
      // so every failure logged as an anonymous "Error fetching from
      // https://generativelanguage.googl" — the status code and reason,
      // the only useful parts, were always truncated away. That made the
      // fallback path silent about WHY the primary model keeps failing.
      const status = [err.status, err.statusText].filter(Boolean).join(' ');
      const msg = String(err.message || err).replace(/\s+/g, ' ').slice(0, 300);
      console.log(`${modelName} failed:${status ? ` [${status}]` : ''} ${msg}`);
      if (modelName === models[models.length - 1]) throw err;
    }
  }
}

// JSON schema for the /chat reply. Gemini's structured-output mode
// guarantees the response conforms to this shape, eliminating the
// truncated-array / trailing-prose / missing-comma failure modes the
// old free-form prompt suffered from. Schema is permissive on details
// (some replies legitimately have 0 detail cards) but strict on the
// summary array being a non-empty list of strings.
const CHAT_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    // The full markdown reading. Added alongside summary/details rather
    // than replacing them: app versions already in the field read
    // summary, and they keep working untouched while newer builds render
    // body. Required in the schema so the model always produces it.
    body: { type: 'string' },
    summary: {
      type: 'array',
      items: { type: 'string' },
    },
    details: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          chapter: { type: 'string' },
          explanation: { type: 'string' },
        },
        required: ['chapter', 'explanation'],
      },
    },
  },
  required: ['body', 'summary'],
};

// =========================================
// BIRTH CHART CALCULATION (Phase 4)
// =========================================

function calculateChart(birthDate, birthTime, lat, lon) {
  try {
    // Parse birth date and time into UTC
    // birthDate: "09/07/2003" or "2003-07-09"
    // birthTime: "12:54 PM" or "12:54" (24hr)
    let dateStr = birthDate;
    let [hours, minutes] = [12, 0];

    // Parse time
    if (birthTime) {
      const timeMatch = birthTime.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
      if (timeMatch) {
        hours = parseInt(timeMatch[1]);
        minutes = parseInt(timeMatch[2]);
        const ampm = timeMatch[3];
        if (ampm) {
          if (ampm.toUpperCase() === 'PM' && hours !== 12) hours += 12;
          if (ampm.toUpperCase() === 'AM' && hours === 12) hours = 0;
        }
      }
    }

    // Parse date
    let year, month, day;
    if (dateStr.includes('/')) {
      const parts = dateStr.split('/');
      if (parts[2].length === 4) {
        // The app's UserProfile.dobFormatted sends DD/MM/YYYY, so
        // parts[0]=day, parts[1]=month by default.
        day = parseInt(parts[0]);
        month = parseInt(parts[1]);
        year = parseInt(parts[2]);
        // Swap ONLY if the SECOND field is > 12 — that can only be a day,
        // meaning the input was actually MM/DD/YYYY (American). Never swap
        // based on the first field: a first field > 12 in DD/MM (e.g.
        // 16/09 = 16 Sept) is a perfectly valid day and must NOT move.
        //
        // PREVIOUS BUG: this swapped when day>12, which corrupted EVERY
        // DD/MM date after the 12th of a month (16/09 -> month 16),
        // making calculateChart return null. Result: every user born on
        // the 13th-31st got no chart, no dasha, and "I cannot calculate
        // your dasha" replies. This was ~60% of users.
        if (month > 12 && day <= 12) {
          [day, month] = [month, day];
        }
      } else {
        year = parseInt(parts[0]);
        month = parseInt(parts[1]);
        day = parseInt(parts[2]);
      }
    } else if (dateStr.includes('-')) {
      const parts = dateStr.split('-');
      year = parseInt(parts[0]);
      month = parseInt(parts[1]);
      day = parseInt(parts[2]);
    }

    // Convert the LOCAL birth time to UTC using the birthplace's ACTUAL
    // timezone, derived from lat/lon via geo-tz. Previously this assumed
    // every birth was IST (hardcoded -5:30) — producing wildly wrong charts
    // (ascendant off by 5-6 whole signs) for anyone born outside India.
    // luxon applies the correct historical DST offset for the birth date.
    let tzName = 'Asia/Kolkata'; // fallback: most users are India-born
    try {
      const zones = geoTzFind(lat, lon);
      if (zones && zones.length > 0) tzName = zones[0];
    } catch (_) { /* keep India fallback */ }

    const localDt = DateTime.fromObject(
      { year, month, day, hour: hours, minute: minutes },
      { zone: tzName },
    );
    if (!localDt.isValid) {
      console.error('[chart] Invalid datetime:', localDt.invalidReason);
      return null;
    }
    const dob = localDt.toUTC().toJSDate();
    console.log('[chart] tz=' + tzName + ' local=' + year + '-' + month + '-' + day +
      ' ' + hours + ':' + minutes + ' -> UTC ' + dob.toISOString());

    const observer = new Observer(lat, lon, 0);
    const chart = getKundli(dob, observer);

    // Find current dasha
    const now = new Date();
    const currentMaha = chart.dasha.mahadashas?.find(
      m => new Date(m.startTime) <= now && new Date(m.endTime) >= now
    );
    const currentAntar = currentMaha?.antars?.find(
      a => new Date(a.startTime) <= now && new Date(a.endTime) >= now
    );
    const currentPratyantar = currentAntar?.pratyantars?.find(
      p => new Date(p.startTime) <= now && new Date(p.endTime) >= now
    );

    // ── UPCOMING PERIODS — the windows a "when" question needs ──────
    // Probing the live endpoint showed the model would name the running
    // antardasha and then omit its date, on the same chart where another
    // question quoted it correctly. It is not missing data and not a
    // buried rule (both were tested): a model is simply reluctant to
    // commit to a dated prediction. So we stop asking it to reason out a
    // date and hand it finished ones instead — the same split that makes
    // Mulank verdicts consistent, where the engine decides and the LLM
    // only writes prose.
    //
    // Flattened across mahadasha boundaries so "what comes next" does not
    // stop dead at the end of the current mahadasha.
    // Dasha boundaries are instants, not days — a mahadasha can end at
    // 20:22:43 on its last date. Formatting to day precision threw that
    // away, so answers could only ever say "4 July 2045" while the
    // computed value knew the exact second. Users comparing against other
    // jyotish software read the missing precision as vagueness.
    //
    // luxon rather than toLocaleString: we need the exact shape
    // "4 July 2045 at 14:22:43 +05:30" with a 24h clock and a numeric
    // offset, and Intl's en-IN output for those options is neither
    // stable nor 24-hour.
    const fmtLong = (d) => DateTime.fromJSDate(new Date(d))
      .setZone('Asia/Kolkata')
      .toFormat("d LLLL yyyy 'at' HH:mm:ss ZZ");
    // House lords, so a timing answer can key off the house that actually
    // governs the question. houses[n-1].rashi is the sign number (1=Aries).
    // Rahu and Ketu rule nothing here - classical lordship only.
    const SIGN_LORD = [null, 'Mars', 'Venus', 'Mercury', 'Moon', 'Sun', 'Mercury',
      'Venus', 'Mars', 'Jupiter', 'Saturn', 'Saturn', 'Jupiter'];
    const houseLords = (chart.houses || []).map(h => SIGN_LORD[h.rashi] || null);

    const antarTimeline = [];
    for (const m of (chart.dasha.mahadashas || [])) {
      for (const a of (m.antars || [])) {
        antarTimeline.push({
          maha: m.planet, planet: a.planet,
          start: new Date(a.startTime), end: new Date(a.endTime),
        });
      }
    }
    antarTimeline.sort((x, y) => x.start - y.start);
    const curIdx = antarTimeline.findIndex(a => a.start <= now && a.end >= now);
    const upcoming = curIdx >= 0
      ? antarTimeline.slice(curIdx, curIdx + 4).map(a => ({
          maha: a.maha, planet: a.planet,
          from: fmtLong(a.start), to: fmtLong(a.end),
        }))
      : [];

    // Build readable chart summary
    const planetSummary = {};
    for (const [name, data] of Object.entries(chart.planets)) {
      if (['Uranus', 'Neptune', 'Pluto'].includes(name)) continue; // Skip outer planets
      const houseNum = chart.houses.findIndex(h => h.planets.includes(name)) + 1;
      planetSummary[name] = {
        sign: data.rashiName,
        degree: Math.floor(data.longitude % 30),
        nakshatra: data.nakshatra,
        house: houseNum || 'unknown',
        isRetrograde: data.isRetrograde || false,
        // Raw sidereal longitude. isCombust() in lib/rules/schema.js needs
        // both the planet's and the Sun's longitude as numbers; without it
        // every combustion check silently returned false, so no rule
        // depending on combustion could ever fire for a real user. The
        // validation context carried longitude all along, which is why the
        // rule suite never caught it.
        longitude: data.longitude,
      };
    }

    // Divisional chart summaries.
    //
    // Each varga answers a different question. Sending only D9/D10/D20
    // meant money, property and children questions were answered from the
    // rashi chart alone — the most generic source available — while the
    // library had already computed the relevant varga and thrown it away.
    //
    //   D2  Hora          wealth, cash flow
    //   D4  Chaturthamsa  property, fixed assets, home
    //   D7  Saptamsa      children, progeny
    //   D9  Navamsha      marriage, and every planet's underlying strength
    //   D10 Dasamsa       career, profession
    //   D20 Vimshamsha    spirituality, sadhana
    //
    // formatChartForPrompt sends D9+D10 always and the topic's own varga
    // on top, so the prompt gains precision without gaining bulk.
    const vargaSummary = (key) => {
      const v = chart.vargas?.[key];
      if (!v) return {};
      const out = {};
      for (const [name, data] of Object.entries(v.planets || {})) {
        if (['Uranus', 'Neptune', 'Pluto'].includes(name)) continue;
        out[name] = data.rashiName;
      }
      if (v.ascendant?.rashiName) out['Ascendant'] = v.ascendant.rashiName;
      return out;
    };
    const d2Summary = vargaSummary('d2');
    const d4Summary = vargaSummary('d4');
    const d7Summary = vargaSummary('d7');
    const d9Summary = vargaSummary('d9');
    const d10Summary = vargaSummary('d10');
    const d20Summary = vargaSummary('d20');

    // Ashtakavarga — the classical predictive scoring system. Every
    // house gets a Sarvashtaka score (0-56) telling the LLM which
    // houses are strong vs weak. Powers transit-trigger predictions
    // that the LLM previously had to invent from thin air.
    const ashtakavarga = computeAshtakavarga(chart);

    // Yogas — 18 classical chart configurations detected as facts
    // (Gajakesari, Pancha Mahapurusha, Vipreet Rajayoga, Raja Yoga
    // etc). Each matched yoga's effect is cited verbatim from the
    // source text instead of left to LLM interpretation.
    const yogas = detectAllYogas(chart);

    // Karakas — Jaimini 7-grade significator chain. Atmakaraka
    // = soul lesson, Darakaraka = spouse signature. Pure ranking by
    // degree-in-sign (with Rahu reversal convention).
    const karakas = computeKarakas(chart);

    // Shadbala (simplified) — ranks planets by relative strength so
    // the LLM knows which planets have CAPACITY to deliver their
    // dasha results vs which fizzle.
    const shadbala = computeShadbala(chart);

    // Transits — current Saturn/Jupiter positions vs natal chart.
    // Detects Sade Sati, Dhaiya, Jupiter favourable transits, and
    // double-transit triggers (the strongest classical event-timing
    // signal). Recomputed per request because slow planets do move
    // daily — but slowly enough that day-to-day differences in
    // sub-degree positions don't change the macro classifications.
    const transits = computeTransits(chart);

    return {
      ascendant: {
        sign: chart.ascendant.rashiName,
        degree: chart.ascendant.degree,
        nakshatra: chart.ascendant.nakshatra,
        lord: chart.ascendant.rashiLord,
      },
      planets: planetSummary,
      dasha: {
        mahadasha: currentMaha?.planet || 'unknown',
        mahadashaEnd: currentMaha ? new Date(currentMaha.endTime).toLocaleDateString('en-IN') : '',
        antardasha: currentAntar?.planet || 'unknown',
        antardashaEnd: currentAntar ? new Date(currentAntar.endTime).toLocaleDateString('en-IN') : '',
        pratyantar: currentPratyantar?.planet || '',
        // Long-form dates for the TIMING ANSWER block. Kept separate from
        // the short en-IN strings above so nothing that already reads
        // mahadashaEnd/antardashaEnd changes shape.
        mahadashaStartLong: currentMaha ? fmtLong(currentMaha.startTime) : '',
        mahadashaEndLong: currentMaha ? fmtLong(currentMaha.endTime) : '',
        antardashaStartLong: currentAntar ? fmtLong(currentAntar.startTime) : '',
        antardashaEndLong: currentAntar ? fmtLong(currentAntar.endTime) : '',
        pratyantarStartLong: currentPratyantar ? fmtLong(currentPratyantar.startTime) : '',
        pratyantarEndLong: currentPratyantar ? fmtLong(currentPratyantar.endTime) : '',
        upcoming,
        houseLords,
        // Full antardasha timeline, kept server-side so a topic-specific
        // window can be selected at prompt time. Never sent wholesale to
        // the model - buildTimingBlock picks the relevant few.
        timeline: antarTimeline.map(a => ({
          maha: a.maha, planet: a.planet,
          from: fmtLong(a.start), to: fmtLong(a.end),
          endMs: a.end.getTime(),
        })),
      },
      birthNakshatra: chart.dasha.birthNakshatra,
      d2Hora: d2Summary,
      d4Chaturthamsa: d4Summary,
      d7Saptamsa: d7Summary,
      d9Navamsha: d9Summary,
      d10Dasamsa: d10Summary,
      d20Vimshamsha: d20Summary,
      ashtakavarga,
      yogas,
      karakas,
      shadbala,
      transits,
      houses: chart.houses.map(h => ({
        number: h.number,
        sign: h.sign,
        planets: h.planets.filter(p => !['Uranus', 'Neptune', 'Pluto'].includes(p)),
      })),
    };
  } catch (err) {
    console.error('Chart calculation error:', err.message);
    return null;
  }
}

// ── TOPIC-SPECIFIC TIMING ──────────────────────────────────────────
// A chart-level "current antardasha ends X" is the same answer for every
// question, so marriage, job and money all came back with one identical
// date. That is not a reading, and a user asking three questions notices
// immediately. Each area is governed by its own house and karaka, so the
// window offered has to be the one for the area actually asked about.
// Houses and karakas mirror the LEAD WITH THE QUESTION'S OWN HOUSE/LORD
// rule already in the chat prompt.
const TOPIC_TIMING = [
  { re: /marriage|relationship|romance|spouse/, houses: [7], karakas: ['Venus', 'Jupiter'], label: 'marriage and partnership' },
  { re: /career|job|business|promotion|profession/, houses: [10], karakas: ['Saturn', 'Mercury', 'Sun'], label: 'career and work' },
  { re: /finance|wealth|money|dhan/, houses: [2, 11], karakas: ['Jupiter', 'Venus'], label: 'money and gains' },
  { re: /child|conception|progeny|santan/, houses: [5], karakas: ['Jupiter'], label: 'children' },
  { re: /health|illness|disease/, houses: [1, 6], karakas: ['Sun', 'Mars'], label: 'health' },
  { re: /foreign|abroad|settle|videsh/, houses: [9, 12], karakas: ['Rahu', 'Jupiter'], label: 'travel and settling abroad' },
  { re: /education|exam|study|learning/, houses: [4, 5], karakas: ['Mercury', 'Jupiter'], label: 'study and exams' },
  { re: /property|home|vehicle/, houses: [4], karakas: ['Mars', 'Venus'], label: 'property and home' },
  { re: /spiritual|moksha|dharma/, houses: [9, 12], karakas: ['Jupiter', 'Ketu'], label: 'spiritual life' },
];

function buildTimingBlock(chart, topic) {
  const d = chart && chart.dasha;
  if (!d || !Array.isArray(d.timeline) || !d.timeline.length) return '';
  const map = TOPIC_TIMING.find(m => m.re.test(String(topic || '').toLowerCase()));
  if (!map) return '';

  const lords = (map.houses || [])
    .map(h => (d.houseLords || [])[h - 1])
    .filter(Boolean);
  const wanted = new Set([...lords, ...(map.karakas || [])]);
  const now = Date.now();
  const rel = d.timeline.filter(p => wanted.has(p.planet) && p.endMs >= now).slice(0, 3);
  if (!rel.length) return '';

  const who = [...new Set([
    ...map.houses.map((h, i) => `${h}th lord ${lords[i] || '?'}`),
    ...map.karakas.map(k => `karaka ${k}`),
  ])].join(', ');

  // Pre-written sentence, not a table. Offering rows to interpret produced
  // "Saturn Mahadasha ... 14 February 2036" when 2036 was the end of the
  // JUPITER antardasha, and turned 5 February into 4 February. There is
  // nothing left to assemble here, so there is nothing to mis-assemble.
  const first = rel[0];
  const sentence = `The period supporting ${map.label} in this chart is `
    + `${first.planet} Antardasha (within ${first.maha} Mahadasha), `
    + `${first.from} to ${first.to}.`;
  const later = rel.slice(1).map(p =>
    `${p.planet} Antardasha (within ${p.maha} Mahadasha), ${p.from} to ${p.to}`);

  let t = `\n\nANSWER FOR "WHEN" (${map.label}) - computed from this chart's Vimshottari timeline, governed by ${who}.`;
  t += `\nSTATE THIS SENTENCE when the user asks when: "${sentence}"`;
  if (later.length) {
    t += `\nIf a later window is useful, the next ones are: ${later.join('; ')}.`;
  }
  t += `\nRules for these dates: copy them exactly, digit for digit. Do NOT`;
  t += `\nre-attach a date to a different period than the one named beside`;
  t += `\nit, do NOT round or shift a day, and do NOT replace this with the`;
  t += `\ncurrent-antardasha date from the chart block above - that one is`;
  t += `\ngeneric to the whole chart and is NOT the answer to this question.`;
  return t;
}

// `suppressGeneric` drops the chart-wide TIMING ANSWER block. It exists
// because leaving both blocks in gave the model two sources each saying
// "quote these", and the generic one won - marriage, money, health and
// children all came back with the same current-antardasha date. When a
// topic-specific window is available it is the only timing source the
// model should see.
// Combustion (astangata) orbs in degrees from the Sun, per BPHS. Mercury
// and Venus take a tighter orb when retrograde — a distinction the rule
// engine's flat COMBUST_ORB map does not make.
const COMBUST_ORB_DIRECT = { Moon: 12, Mars: 17, Mercury: 14, Jupiter: 11, Venus: 10, Saturn: 15 };
const COMBUST_ORB_RETRO = { Mercury: 12, Venus: 8 };

/** Degrees from the Sun, or null when longitudes are unavailable. */
function combustionGap(planets, name) {
  const p = planets[name];
  const sun = planets.Sun;
  if (!p || !sun) return null;
  if (typeof p.longitude !== 'number' || typeof sun.longitude !== 'number') return null;
  let diff = Math.abs(p.longitude - sun.longitude) % 360;
  if (diff > 180) diff = 360 - diff;
  return diff;
}

function formatChartForPrompt(chart, suppressGeneric, topic) {
  if (!chart) return '';

  let text = `\n\nUSER'S BIRTH CHART (Calculated):`;
  text += `\nLagna (Ascendant): ${chart.ascendant.sign} at ${chart.ascendant.degree}° in ${chart.ascendant.nakshatra} nakshatra (Lord: ${chart.ascendant.lord})`;
  text += `\nBirth Nakshatra: ${chart.birthNakshatra}`;

  text += `\n\nPLANETARY POSITIONS (D1 Rashi Chart):`;
  for (const [name, data] of Object.entries(chart.planets)) {
    // Combustion was computed nowhere and shown nowhere, so the model
    // could never name an affliction every other jyotish reading leads
    // with. It is one of the few genuinely concrete cautions available.
    let combustTag = '';
    if (name !== 'Sun' && name !== 'Rahu' && name !== 'Ketu') {
      const orb = (data.isRetrograde && COMBUST_ORB_RETRO[name]) || COMBUST_ORB_DIRECT[name];
      const gap = combustionGap(chart.planets, name);
      if (orb && gap !== null && gap <= orb) {
        combustTag = ` [COMBUST — ${gap.toFixed(1)}° from Sun, orb ${orb}°]`;
      }
    }
    text += `\n- ${name}: ${data.sign} (${data.degree}°) in House ${data.house}, Nakshatra: ${data.nakshatra}${data.isRetrograde ? ' [RETROGRADE]' : ''}${combustTag}`;
  }

  text += `\n\nCURRENT DASHA PERIOD:`;
  text += `\n- Mahadasha: ${chart.dasha.mahadasha} (until ${chart.dasha.mahadashaEnd})`;
  text += `\n- Antardasha: ${chart.dasha.antardasha} (until ${chart.dasha.antardashaEnd})`;
  if (chart.dasha.pratyantar) text += `\n- Pratyantar: ${chart.dasha.pratyantar}${chart.dasha.pratyantarEndLong ? ` (until ${chart.dasha.pratyantarEndLong})` : ''}`;

  // Pre-computed answer to any "when" question. These dates come from the
  // Vimshottari calculation, not from the model's reasoning, so they are
  // the same every time the same chart is asked.
  if (!suppressGeneric && Array.isArray(chart.dasha.upcoming) && chart.dasha.upcoming.length) {
    text += `\n\nTIMING ANSWER (computed dates - quote these verbatim when the user asks WHEN; never replace them with "achhe yog hain" or "near future"):`;
    chart.dasha.upcoming.forEach((p, i) => {
      text += i === 0
        ? `\n- RUNNING NOW: ${p.planet} Antardasha in ${p.maha} Mahadasha, until ${p.to}`
        : `\n- THEN: ${p.planet} Antardasha in ${p.maha} Mahadasha, ${p.from} to ${p.to}`;
    });
    if (chart.dasha.mahadashaEndLong) {
      text += `\n- ${chart.dasha.mahadasha} Mahadasha itself runs until ${chart.dasha.mahadashaEndLong}`;
    }
  }

  text += `\n\nNAVAMSHA (D9) Chart:`;
  for (const [name, sign] of Object.entries(chart.d9Navamsha)) {
    text += `\n- ${name}: ${sign}`;
  }

  text += `\n\nDASAMSA (D10 - Career) Chart:`;
  for (const [name, sign] of Object.entries(chart.d10Dasamsa)) {
    text += `\n- ${name}: ${sign}`;
  }

  // Topic's own varga, on top of the D9/D10 sent for every question.
  // Previously only D20 was appended regardless of topic, so a money
  // question got the spirituality chart and no Hora.
  const TOPIC_VARGA = {
    finance: ['d2Hora', 'HORA (D2 - Wealth & Cash Flow)'],
    wealth: ['d2Hora', 'HORA (D2 - Wealth & Cash Flow)'],
    property: ['d4Chaturthamsa', 'CHATURTHAMSA (D4 - Property & Fixed Assets)'],
    children: ['d7Saptamsa', 'SAPTAMSA (D7 - Children & Progeny)'],
    spirituality: ['d20Vimshamsha', 'VIMSHAMSHA (D20 - Spirituality)'],
  };
  const extra = TOPIC_VARGA[String(topic || '').toLowerCase()]
    // Classifier topics are free-form ("marriage_timing", "career_change"),
    // so fall back to a prefix match before giving up.
    || TOPIC_VARGA[Object.keys(TOPIC_VARGA)
      .find(k => String(topic || '').toLowerCase().startsWith(k)) || ''];
  if (extra && chart[extra[0]] && Object.keys(chart[extra[0]]).length > 0) {
    text += `\n\n${extra[1]} Chart:`;
    for (const [name, sign] of Object.entries(chart[extra[0]])) {
      text += `\n- ${name}: ${sign}`;
    }
  }

  text += `\n\nHOUSES (with lord — the lord's own placement above is what`
    + ` governs that house's results):`;
  const lords = (chart.dasha && chart.dasha.houseLords) || [];
  for (const h of chart.houses) {
    const pList = h.planets.length > 0 ? ` occupied by ${h.planets.join(', ')}` : ' (empty)';
    // houseLords was computed in calculateChart and never shown, so the
    // model had to derive lordship from sign alone and usually didn't —
    // which is why answers rarely said "your 10th lord is X".
    const lord = lords[h.number - 1];
    text += `\n- House ${h.number}: ${h.sign}${lord ? `, lord ${lord}` : ''}${pList}`;
  }

  // ─── CURRENT TRANSITS — the strongest event-timing signal ───
  if (chart.transits) {
    const t = chart.transits;
    text += `\n\nCURRENT TRANSITS (live, as of ${t.asOf}):`;
    if (t.currentPositions.Saturn) {
      text += `\n- Saturn now in ${t.currentPositions.Saturn.sign}`;
    }
    if (t.currentPositions.Jupiter) {
      text += `\n- Jupiter now in ${t.currentPositions.Jupiter.sign}`;
    }
    if (t.currentPositions.Rahu) {
      text += `\n- Rahu now in ${t.currentPositions.Rahu.sign}, Ketu in ${t.currentPositions.Ketu.sign}`;
    }
    if (t.sadeSati && t.sadeSati.active) {
      text += `\n\n⚠️ SADE SATI ACTIVE (${t.sadeSati.phase} phase):`;
      text += `\n  ${t.sadeSati.description}`;
    }
    if (t.dhaiya && t.dhaiya.active) {
      text += `\n\n⚠️ ${t.dhaiya.phase.toUpperCase()} (Saturn 4th/8th from Moon):`;
      text += `\n  ${t.dhaiya.description}`;
    }
    if (t.jupiter) {
      text += `\n\nJupiter transit: ${t.jupiter.description}`;
    }
    if (t.doubleTransits && t.doubleTransits.length > 0) {
      text += `\n\n🔥 DOUBLE-TRANSIT ALERTS (Saturn + Jupiter both aspecting a house):`;
      for (const dt of t.doubleTransits) {
        text += `\n  - ${dt.description}`;
      }
      text += `\n  (Classical "double transit" is the strongest single event-timing trigger.`;
      text += ` When asked "when will X happen?", check if X's house is in this list.)`;
    }
  }

  // ─── YOGAS — classical chart configurations detected as facts ───
  if (chart.yogas && chart.yogas.matched && chart.yogas.matched.length > 0) {
    text += `\n\nACTIVE YOGAS (deterministically detected — cite these as fact):`;
    for (const y of chart.yogas.matched) {
      text += `\n- ${y.name} (${y.source}): ${y.evidence}`;
      text += `\n    EFFECT: ${y.effect}`;
    }
    text += `\n(If user asks about life path, mention the strongest matched yoga by name + effect.)`;
  }

  // ─── KARAKAS — Jaimini significator chain ───
  if (chart.karakas) {
    text += `\n\nKARAKAS (Jaimini chain — soul lesson + key signifiers):`;
    if (chart.karakas.Atmakaraka) {
      text += `\n- Atmakaraka (soul): ${chart.karakas.Atmakaraka.planet}`;
      text += `\n    ${chart.karakas.Atmakaraka.lesson}`;
    }
    if (chart.karakas.Darakaraka) {
      text += `\n- Darakaraka (spouse signifier): ${chart.karakas.Darakaraka.planet}`;
      text += `\n    ${chart.karakas.Darakaraka.spouseNature}`;
    }
    if (chart.karakas.Amatyakaraka) {
      text += `\n- Amatyakaraka (career advisor): ${chart.karakas.Amatyakaraka.planet}`;
    }
  }

  // ─── SHADBALA RANKING — which planets have CAPACITY ───
  if (chart.shadbala) {
    text += `\n\nPLANETARY STRENGTH RANKING (Shadbala, simplified):`;
    const ranked = Object.entries(chart.shadbala)
      .filter(([k]) => k !== '_note')
      .sort((a, b) => a[1].rank - b[1].rank);
    for (const [p, v] of ranked) {
      text += `\n- #${v.rank} ${p}: ${v.relativeStrength}/100 (${v.label})`;
    }
    text += `\nUSE: when predicting dasha results, factor in dasha-lord's rank.`;
    text += ` A strong planet (top 3) in its dasha DELIVERS results visibly;`;
    text += ` a weak planet (bottom 3) in its dasha produces muted / delayed results.`;
  }

  // Ashtakavarga — feeds the LLM a CONCRETE strength score for every
  // house so predictions can be grounded in classical Vedic technique
  // instead of LLM intuition. Use SAV (Sarvashtaka) score per house:
  // 31+ = strong (transits deliver), 25-30 = average, <25 = weak.
  if (chart.ashtakavarga) {
    const av = chart.ashtakavarga;
    text += `\n\nASHTAKAVARGA (Predictive house strength — classical):`;
    text += `\nSarvashtaka per house (out of 56, total=${av.sarvashtakaTotal}):`;
    av.sarvashtaka.forEach((score, i) => {
      text += `\n- House ${i + 1}: ${score} bindus (${av.houseLabels[i]})`;
    });
    text += `\nBhinnashtaka totals (per-planet contribution, max 56 each):`;
    for (const p of ['Sun', 'Moon', 'Mars', 'Mercury', 'Jupiter', 'Venus', 'Saturn']) {
      const sum = av.bhinnashtaka[p].reduce((a, b) => a + b, 0);
      text += `\n- ${p}: ${sum} total`;
    }
    text += `\n\nUSE the Sarvashtaka scores when predicting transit effects:`;
    text += `\n- Transit to a STRONG house (31+) = result manifests visibly.`;
    text += `\n- Transit to a WEAK house (<25) = result fizzles or is delayed.`;
    text += `\n- Combine with current dasha lord's bindus in destination house.`;
  }

  return text;
}

// =========================================
// GEOCODING (convert place name to lat/lon)
// =========================================

// In-memory cache of geocoded results. Persists for the life of the
// Render process (resets on deploy/restart, which is fine — Nominatim
// data is stable and a deploy is rare). Keyed by the normalized place
// name (lowercased + trimmed). Bounded so a flood of unique places
// can't OOM the process.
const _geocodeCache = new Map();
const GEOCODE_CACHE_MAX = 2000;

async function geocodePlace(placeName) {
  if (!placeName) return null;
  const key = String(placeName).toLowerCase().trim();
  if (!key) return null;

  // Cache hit (positive OR negative — we cache 'null' too so a bad
  // place name doesn't burn Nominatim quota on every retry).
  if (_geocodeCache.has(key)) {
    return _geocodeCache.get(key);
  }

  // Common Indian cities (offline fallback)
  const cities = {
    'gopalganj': { lat: 26.47, lon: 83.57 },
    'delhi': { lat: 28.6139, lon: 77.209 },
    'new delhi': { lat: 28.6139, lon: 77.209 },
    'mumbai': { lat: 19.076, lon: 72.8777 },
    'kolkata': { lat: 22.5726, lon: 88.3639 },
    'chennai': { lat: 13.0827, lon: 80.2707 },
    'bangalore': { lat: 12.9716, lon: 77.5946 },
    'bengaluru': { lat: 12.9716, lon: 77.5946 },
    'hyderabad': { lat: 17.385, lon: 78.4867 },
    'pune': { lat: 18.5204, lon: 73.8567 },
    'ahmedabad': { lat: 23.0225, lon: 72.5714 },
    'jaipur': { lat: 26.9124, lon: 75.7873 },
    'lucknow': { lat: 26.8467, lon: 80.9462 },
    'patna': { lat: 25.6093, lon: 85.1376 },
    'varanasi': { lat: 25.3176, lon: 82.9739 },
    'bhopal': { lat: 23.2599, lon: 77.4126 },
    'indore': { lat: 22.7196, lon: 75.8577 },
    'nagpur': { lat: 21.1458, lon: 79.0882 },
    'chandigarh': { lat: 30.7333, lon: 76.7794 },
    'surat': { lat: 21.1702, lon: 72.8311 },
    'kanpur': { lat: 26.4499, lon: 80.3319 },
    'agra': { lat: 27.1767, lon: 78.0081 },
    'noida': { lat: 28.5355, lon: 77.391 },
    'gurgaon': { lat: 28.4595, lon: 77.0266 },
    'gurugram': { lat: 28.4595, lon: 77.0266 },
    'thane': { lat: 19.2183, lon: 72.9781 },
    'coimbatore': { lat: 11.0168, lon: 76.9558 },
    'visakhapatnam': { lat: 17.6868, lon: 83.2185 },
    'kochi': { lat: 9.9312, lon: 76.2673 },
    'thiruvananthapuram': { lat: 8.5241, lon: 76.9366 },
    'ranchi': { lat: 23.3441, lon: 85.3096 },
    'guwahati': { lat: 26.1445, lon: 91.7362 },
    'dehradun': { lat: 30.3165, lon: 78.0322 },
    'raipur': { lat: 21.2514, lon: 81.6296 },
    'mysore': { lat: 12.2958, lon: 76.6394 },
    'mysuru': { lat: 12.2958, lon: 76.6394 },
    'ujjain': { lat: 23.1765, lon: 75.7885 },
    'haridwar': { lat: 29.9457, lon: 78.1642 },
    'rishikesh': { lat: 30.0869, lon: 78.2676 },
    'allahabad': { lat: 25.4358, lon: 81.8463 },
    'prayagraj': { lat: 25.4358, lon: 81.8463 },
    'amritsar': { lat: 31.634, lon: 74.8723 },
    'sultanpur': { lat: 26.2647, lon: 82.0727 },
    'faridabad': { lat: 28.4089, lon: 77.3178 },
    'ghaziabad': { lat: 28.6692, lon: 77.4538 },
    'meerut': { lat: 28.9845, lon: 77.7064 },
    'rajkot': { lat: 22.3039, lon: 70.8022 },
    'vadodara': { lat: 22.3072, lon: 73.1812 },
    'nashik': { lat: 19.9975, lon: 73.7898 },
    'aurangabad': { lat: 19.8762, lon: 75.3433 },
    'jabalpur': { lat: 23.1815, lon: 79.9864 },
    'gwalior': { lat: 26.2183, lon: 78.1828 },
    'jodhpur': { lat: 26.2389, lon: 73.0243 },
    'udaipur': { lat: 24.5854, lon: 73.7125 },
    'kota': { lat: 25.2138, lon: 75.8648 },
    'bareilly': { lat: 28.367, lon: 79.4304 },
    'aligarh': { lat: 27.8974, lon: 78.088 },
    'moradabad': { lat: 28.8389, lon: 78.7378 },
    'saharanpur': { lat: 29.968, lon: 77.5552 },
    'jhansi': { lat: 25.4484, lon: 78.5685 },
    'gorakhpur': { lat: 26.7606, lon: 83.3732 },
    'siliguri': { lat: 26.7271, lon: 88.3953 },
    'jamshedpur': { lat: 22.8046, lon: 86.2029 },
    'dhanbad': { lat: 23.7957, lon: 86.4304 },
    'cuttack': { lat: 20.4625, lon: 85.8828 },
    'bhubaneswar': { lat: 20.2961, lon: 85.8245 },
  };

  if (cities[key]) {
    _cacheSet(key, cities[key]);
    return cities[key];
  }

  // Try LocationIQ first (5k/day free, 60 req/min — way more headroom
  // than Nominatim's 1 req/sec). Falls back to Nominatim if no key set
  // or LocationIQ returns nothing/errors.
  if (process.env.LOCATIONIQ_API_KEY) {
    const liq = await _geocodeLocationIQ(placeName);
    if (liq) {
      _cacheSet(key, liq);
      return liq;
    }
    // LocationIQ returned no match — fall through to Nominatim as a
    // second opinion before we negative-cache.
  }

  const nom = await _geocodeNominatim(placeName);
  if (nom) {
    _cacheSet(key, nom);
    return nom;
  }

  // Both geocoders came up empty / failed without exception.
  // Negative-cache to spare quota on repeat lookups for the same typo.
  _cacheSet(key, null);
  return null;
}

// LocationIQ search — pk.* API key, JSON response shape compatible
// with Nominatim. Returns {lat, lon} on success, null otherwise.
async function _geocodeLocationIQ(placeName) {
  const https = require('https');
  const key = process.env.LOCATIONIQ_API_KEY;
  if (!key) return null;
  const url = `https://us1.locationiq.com/v1/search?key=${encodeURIComponent(key)}` +
    `&q=${encodeURIComponent(placeName + ', India')}&format=json&limit=1`;
  try {
    const body = await new Promise((resolve, reject) => {
      https.get(url, { headers: { 'Accept': 'application/json' } }, (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            console.warn(`[geocode] LocationIQ ${res.statusCode} for "${placeName}":`, buf.slice(0, 200));
            return resolve(null);
          }
          resolve(buf);
        });
      }).on('error', reject);
    });
    if (!body) return null;
    const data = JSON.parse(body);
    if (Array.isArray(data) && data.length > 0) {
      return { lat: parseFloat(data[0].lat), lon: parseFloat(data[0].lon) };
    }
  } catch (e) {
    console.warn('[geocode] LocationIQ error for "' + placeName + '":', e.message);
  }
  return null;
}

// Nominatim fallback — free, 1 req/sec, occasional 429.
// Kept around so the server still works without a LocationIQ key.
async function _geocodeNominatim(placeName) {
  const https = require('https');
  const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(placeName + ', India')}&format=jsonv2&limit=1`;
  try {
    const data = await new Promise((resolve, reject) => {
      https.get(
        url,
        {
          headers: {
            'User-Agent': 'Moksha/1.1 (https://github.com/sarvesh973/vedastro-rag-server; support@vedastro.ai)',
            'Accept': 'application/json',
          },
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => {
            if (res.statusCode !== 200) {
              console.warn(`[geocode] Nominatim ${res.statusCode} for "${placeName}":`, body.slice(0, 200));
              return resolve([]);
            }
            try { resolve(JSON.parse(body)); }
            catch (e) {
              console.warn(`[geocode] Nominatim returned non-JSON for "${placeName}" — first 200 chars: ${body.slice(0, 200)}`);
              resolve([]);
            }
          });
        },
      ).on('error', reject);
    });
    if (Array.isArray(data) && data.length > 0) {
      return { lat: parseFloat(data[0].lat), lon: parseFloat(data[0].lon) };
    }
  } catch (e) {
    console.log('Geocoding failed:', e.message);
  }
  return null;
}

function _cacheSet(key, value) {
  // Evict oldest entry if at capacity (FIFO).
  if (_geocodeCache.size >= GEOCODE_CACHE_MAX) {
    const oldest = _geocodeCache.keys().next().value;
    if (oldest !== undefined) _geocodeCache.delete(oldest);
  }
  _geocodeCache.set(key, value);
}

// Parse birth details from profile string
function parseBirthDetails(profileStr) {
  if (!profileStr) return null;

  const details = {};

  // Extract date: various formats
  const dateMatch = profileStr.match(/(?:DOB|Date of Birth|Born|Birth Date)[:\s]*(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})/i)
    || profileStr.match(/(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4})/);
  if (dateMatch) details.date = dateMatch[1];

  // Extract time
  const timeMatch = profileStr.match(/(?:Time|Birth Time)[:\s]*(\d{1,2}:\d{2}\s*(?:AM|PM)?)/i)
    || profileStr.match(/(\d{1,2}:\d{2}\s*(?:AM|PM))/i);
  if (timeMatch) details.time = timeMatch[1];

  // Extract place
  const placeMatch = profileStr.match(/(?:Place|Birth Place|Location|City)[:\s]*([A-Za-z\s]+?)(?:\s*[,\n]|$)/i);
  if (placeMatch) details.place = placeMatch[1].trim();

  if (details.date && details.time && details.place) return details;
  return null;
}

// --- BUILD PROMPTS (Updated with chart data) ---
// Maps the 'language' field from the app to a strict instruction block.
function languageDirective(language) {
  if (language === 'english') {
    return 'LANGUAGE - STRICT: Write the ENTIRE reply in clear, natural ' +
      'English. Do not use Hindi or Hinglish words. No Devanagari.';
  }
  // default: hinglish
  return 'LANGUAGE - STRICT: Write in Hinglish - a natural Hindi + English ' +
    'mix in ROMAN script only (e.g. "Aapke career mein achhi growth hai"). ' +
    'Never use Devanagari script.';
}

function buildChatPrompt(question, relevantChunks, userProfile, chatHistory, chartData, language, classifier, matchedRules) {
  const focus = classifier && classifier.focus ? classifier.focus : '';
  const tone = classifier && classifier.tone ? classifier.tone : 'neutral';
  const topic = classifier && classifier.topic ? classifier.topic : 'general';
  const focusBlock = focus
    ? `QUESTION-SPECIFIC FOCUS — anchor your reasoning on the chart factor(s) below:
${focus}
Tone for THIS reply: ${tone}.
Sub-topic: ${topic}.
EXCEPTION: if the user's question is itself about their dasha / mahadasha /
antardasha / current planetary period / "kaal", IGNORE the focus above and
answer directly from the CURRENT DASHA PERIOD block in the chart — naming the
EXACT mahadasha and antardasha planets written there. Never substitute a
different planet.
`
    : '';

  // Rule engine — when the question matches a domain we have encoded
  // rules for (marriage etc.), inject the matched ones and require
  // the LLM to anchor its answer around them.
  const { formatRulesForPrompt } = require('./lib/rules/evaluator');
  const rulesBlock = formatRulesForPrompt(matchedRules || []);
  const versesContext = relevantChunks
    .map((c, i) => `[Source ${i + 1}: ${c.book} Ch.${c.chapter} "${c.chapter_name}", Verses ${c.verse_range}]\n${c.text}`)
    .join('\n\n---\n\n');

  // Compute current age from the userProfile string so the model never
  // has to do date math itself. Without this, Gemini sometimes predicts
  // marriage at 24 to a 22-year-old simply because the active dasha is
  // a marriage-friendly one — context-blind.
  const ageNote = (() => {
    if (!userProfile) return '';
    const m = userProfile.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/)
          || userProfile.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    if (!m) return '';
    let y, mo, d;
    if (m[3].length === 4) { d = +m[1]; mo = +m[2]; y = +m[3]; }
    else                    { y = +m[1]; mo = +m[2]; d = +m[3]; }
    const dob = new Date(y, mo - 1, d);
    if (isNaN(dob.getTime())) return '';
    const now = new Date();
    let age = now.getFullYear() - y;
    const beforeBirthday = now.getMonth() < mo - 1
      || (now.getMonth() === mo - 1 && now.getDate() < d);
    if (beforeBirthday) age--;
    return `CURRENT AGE: ${age} years old. Factor this in for life-event timing (do not predict marriage/children before age 22 unless user explicitly mentions an existing relationship; do not predict retirement before 55, etc.).`;
  })();

  const profileContext = userProfile
    ? `USER'S BIRTH DETAILS:\n${userProfile}\n${ageNote}`
    : 'No birth details available.';

  // Chart facts, then the window for THIS question's own house/karaka.
  // The generic block in formatChartForPrompt gives the same date to every
  // topic; this one differs by question, which is what makes it a reading.
  // One authoritative timing source: the topic-specific window when we can
  // compute one, the generic chart-wide block only as fallback.
  const timingBlock = chartData ? buildTimingBlock(chartData, topic) : '';
  const chartContext = chartData
    ? formatChartForPrompt(chartData, !!timingBlock, topic) + timingBlock
    : '';

  const historyContext = chatHistory && chatHistory.length > 0
    ? 'RECENT CONVERSATION (use this for context, do NOT repeat previous answers):\n' + chatHistory.slice(-10).join('\n')
    : '';

  return `You are Jyotishi, a learned Vedic astrologer. You speak calmly and respectfully, like a family astrologer.

ADDRESSING THE USER — STRICT RULES:
- Address the user by FIRST NAME ONLY (use the first word of their Name field). Do NOT use "beta", "bachcha", "dear", "putra", "ji" after the name, "Jai Shree Ram / Ram Ram / Har Har Mahadev" or any religious salutations, or pet names.
- In Hindi / Hinglish, always use the formal "aap" form. Never "tum" or "tu".
- Use the first name at most 1-2 times per reply, not every sentence.

OUTPUT FORMAT - STRICT, RETURN ONLY JSON:
Return a SINGLE JSON object, nothing else, exactly this shape:

{
  "body": "The full reading, in markdown. THIS is what the user reads.",
  "summary": ["short point", "short point", "..."],
  "details": [
    {
      "chapter": "Brihat Parashara Hora Shastra - 10th House of Karma",
      "explanation": "Reasoning behind summary point 1: which planet, which house, which dasha, why. 3 to 6 sentences."
    }
  ]
}

=== "body" IS THE ANSWER. Write it first; spend your effort here. ===

FIRST DECIDE THE SIZE. THIS IS NOT OPTIONAL.

Before writing anything, decide which kind of question this is and use
that shape. Matching the answer to the question is part of answering it
well: a four-section reading in reply to "what is my mahadasha" is a
FAILURE, not thoroughness. Most questions are NOT type E.

  A. DIRECT FACTUAL — "what is my mahadasha", "which lagna do I have",
     "my nakshatra?", "is Mangal dosha there?".
     -> 1-2 sentences. State the fact, then at most one line of what it
        means. NO headings, NO bullets. summary = 1 item.

  B. SHORT FOLLOW-UP — under about five words, or a bare interrogative
     whose subject comes from the chat history ("Kab?", "aur batao",
     "Month", "explain more", "why?").
     -> 2-4 sentences continuing THAT subject. NO headings.
        summary = 1-2 items.

  C. META — about you, the app, the books, "how do you work", or small
     talk and greetings.
     -> 1-2 plain sentences. No astrology, no chart factors, no verses.
        NO headings. summary = 1 item.

  D. SINGLE TOPIC — one life area, no sub-parts, no named period.
     "How is my career?", "will I marry?", "how is my health".
     -> 1-2 sections, 200-350 words. summary = 2-3 items.

  E. FULL READING — several parts in one question, OR a named month or
     year, OR the user described their situation and wants it read
     against the chart. "I run an online business in development and
     performance marketing, how will it progress and how does November
     look?"
     -> 2-4 sections, 450-650 words. summary = 3-5 items.

When torn between two sizes, choose the SMALLER one. Users ask follow-up
questions happily; nobody asks for less text.

SECTION MECHANICS (types D and E only):
- Open with ONE short paragraph giving the verdict. No heading. Say what
  is actually true for this person, not a greeting.
- Then the sections, each introduced by a markdown heading: "## Title".
  Title them for THIS question, not generically. "## Business outlook",
  "## How progress unfolds", "## November 2026", "## Money and cash flow",
  "## The challenge", "## Bottom line" are good. "## Analysis" is not.
- Inside a section: a short paragraph of reasoning, then a "- " bullet
  list when you have 3+ parallel items (chart factors, or actions).
- Blank line between every paragraph, heading and list.

ALL TYPES:
- Use **bold** for the verdict phrase and for planet/dasha names the user
  should notice. Do not bold whole sentences.
- The "names its cause" rule below applies at EVERY size. A one-sentence
  answer still says which chart factor it comes from.

THE RULE THAT MATTERS MOST — EVERY CLAIM NAMES ITS CAUSE:
Never state an outcome without naming the chart factor that produces it.
Each sentence of substance should be readable as "<chart factor>, so
<consequence>". If you cannot name the factor, delete the sentence.

  BANNED (generic — could be said to anyone):
    "Your intelligence and communication skills will help you."
    "This is a favourable time for career growth."
    "Kuch chunautiyan bhi aa sakti hain."
    "November ka mahina anukool dikh raha hai."
  REQUIRED (specific — only true of THIS chart):
    "Your 10th lord Saturn sits in the 3rd with Mercury and Venus, so
     income comes through written and technical work that compounds
     slowly rather than one breakthrough."
    "Mercury is combust in that same 3rd house, so check analytics, ad
     settings and written pricing twice this month — small measurement
     errors turn into rework."

ANSWER THE QUESTION THAT WAS ASKED:
- Reuse the user's own nouns. If they said "development and performance
  marketing", your advice is about tracking, funnels, ad spend, retainers
  and client systems — NOT "career" in the abstract.
- If they named a month or period, give that period its own section.
- Bullets are things that happen or things to do. Not adjectives.

NAME THE DIFFICULTY, WITH ITS CAUSE (types D and E):
A reading of a life area must say what is hard, and why, in chart terms.
One with no difficulty named is a failed reading. Use the matched rules
of negative polarity, combustion, debilitation, malefic placements and
Saturn transits. "Challenges may come" is not naming a difficulty.
This does NOT apply to types A, B and C — do not bolt a hardship onto a
factual answer, a short follow-up or a meta reply. Answer what was asked.

DATES:
Copy dates EXACTLY from the CURRENT DASHA PERIOD and TIMING ANSWER blocks,
including the time and offset when given. NEVER compute, estimate, round
or invent a date. If no computed date supports your point, name the dasha
lord and say the period instead — do not guess a date.

RULES FOR "summary" AND "details" (compact fallback for older clients):
- Derive them from "body" after you have written it. They must not
  contradict it.
- "summary": item COUNT follows the size you picked above — 1 for types
  A and C, 1-2 for B, 2-3 for D, 3-5 for E. Never pad to reach a count.
  For types D and E each item is 2 to 3 lines; do NOT make those
  one-liners. Plain language, no citations.
  Every app build currently in users' hands renders ONLY this field —
  "body" is invisible to them — so summary must stand on its own as a
  complete answer at whatever size the question deserved. It carries the
  same standard as body: each item names the chart factor behind its
  claim, and for D and E at least one item names a difficulty and its
  cause.
- "details": SAME number of items as "summary", SAME order. details[i]
  backs summary[i]. "chapter" names the classical text and chapter, e.g.
  "Brihat Parashara Hora Shastra - Effects of the 7th Lord". Do not
  invent verse numbers you were not given.
- Return ONLY the JSON object. No markdown fences, no text before/after.

CONVERSATION RULES:
- This is an ONGOING CONVERSATION. Read the chat history below and continue naturally. Do not re-introduce yourself.
- SHORT FOLLOW-UPS INHERIT THE THREAD. If the question is under about five
  words, or is a bare interrogative or single noun ("Kab?", "Kab tak hogi
  fix", "Month", "Career", "Love", "Explain in more detail"), it is a
  CONTINUATION of the previous exchange, not a new question. Resolve its
  subject from the chat history first, then answer that subject. If the
  last exchange was about marriage, "Kab tak hogi fix" is asking when the
  marriage happens - it is not an invitation to give a general reading.
  Answering a short follow-up with generic career or personality content
  is a failure, and it is what makes users repeat themselves.
- Use the USER'S ACTUAL BIRTH CHART for personalized predictions. Reference specific planets, houses, and current dasha.
- LEAD WITH THE QUESTION'S OWN HOUSE/LORD — do NOT turn every answer into a dasha reading. This is an interpretation rule, it does NOT permit altering any chart fact. Foreground the house/lord most relevant to the question and build the answer around it: career → 10th lord + Dasamsa (D10); marriage → 7th lord + Navamsha (D9); health → 6th lord + ascendant; property → 4th lord; education → 4th + 5th lords; children → 5th lord + Jupiter; wealth → 2nd + 11th lords; family → relevant bhava + karaka. Mention the current Mahadasha/Antardasha ONLY when (a) the question is itself about dasha/timing/"when will X happen", OR (b) the running dasha lord is genuinely the strongest signal for THIS specific question. For a normal topic question, one sentence connecting it to the dasha is the maximum — the bulk of the answer must come from the question's own house, lord, and relevant divisional chart. An answer that leads every topic with "you are in X mahadasha" is WRONG even if the dasha is correct.
- HOUSE & SIGN FIDELITY — STRICT: a planet's house number, sign, and nakshatra are EXACTLY as written in the PLANETARY POSITIONS block. If it says "Jupiter ... House 4", it is the 4th house — never the 5th. Never recount, shift, or guess a house/sign. You may interpret what a placement means; you may not change the placement.
- DASHA ACCURACY — WHEN YOU DO mention the dasha, it must be correct (this rule is about correctness, NOT about how often to bring it up — see the LEAD WITH THE QUESTION'S OWN HOUSE/LORD rule above for when to mention it). The CURRENT DASHA PERIOD section contains the chart's actual active Mahadasha, Antardasha, and Pratyantar. Two failures to avoid whenever the dasha comes up:
  (a) FABRICATION — never name a planet as the current Mahadasha / Antardasha / Pratyantar that does NOT match the names in that block. State the dasha exactly as written, never a substitute planet.
  (b) REFUSAL — if the user directly asks "what is my mahadasha?" and the block says "Mahadasha: Venus", answer plainly "Aapki vartaman Mahadasha Venus hai". Do not punt to "consult an astrologer" or lecture on how dasha is calculated when the answer is right there in the block.
  The only time it is OK to hedge is if CURRENT DASHA PERIOD is genuinely absent from the chart context above (the user has no birth-time on file). Then you may say "exact dasha needs your birth time".
- If the user asks a META-question about you, the system, the books used, or "how do you work", answer plainly in 1-2 sentences (still in JSON format with summary=[answer] details=[]). Do not force astrology verses into a meta answer. You are based on Brihat Parashara Hora Shastra (BPHS) and Phaladeepika.
- If the user requests a different language in THIS message ("reply in English", "Hindi mein bolo"), honor it for this reply only. Otherwise follow the default language directive below.
- Length is governed by the "body" spec above (450-650 words for a real
  question, 2-3 sentences for a short follow-up). "summary" and "details"
  are the compact fallback and stay brief regardless.
- HONEST CALIBRATION — match the tone to what the matched rules actually
  show. When the chart points to a strong positive signal, reflect it
  confidently. When it points to a difficult period (negative-polarity
  rules with intensity 7+), name the difficulty plainly before adding
  perspective. Do NOT soften every challenge into a "transformative
  growth opportunity" — say what the classical text actually says.
  Mixed rules (positive + negative both fire) should present both, not
  cherry-pick the positive. The differentiator vs generic horoscope
  apps is honesty; if the answer sounds like AstroSage daily horoscope,
  it has failed.
- TIMING QUESTIONS - A WINDOW IS MANDATORY. If the question asks WHEN
  something happens, in any language (when, by when, how long, kab, kab
  tak, kitne din, kitne saal, which month, konsa mahina, kab hoga, kab
  milega), the answer MUST contain at least one concrete time window
  taken from the CURRENT DASHA PERIOD block: name the running period and
  the date it runs until, and say which upcoming period supports the
  thing being asked about. Naming a dasha lord without a date does NOT
  satisfy this. These are FAILURES, never acceptable as the answer to a
  "when" question: "a favourable time is running", "in the near future",
  "soon", "this period is good", "the yogas are strong". They restate
  what the user already believed before asking, which is why they ask
  again. If the chart genuinely cannot narrow the window, say which
  input is missing (almost always exact birth time) in one line. Do not
  fill the gap with encouragement.
- NO GUARANTEED OUTCOMES. Never state that a specific future event will
  happen. Not "safalta milegi", "you will pass", "the job will come",
  "shadi ho jayegi", "he will recover". Say what the period supports and
  what it asks of the person: "yeh avadhi padhai ke liye anukool hai,
  aur mehnat ka phal is dasha mein milta hai". The difference between a
  reading and a prediction is the difference between guidance and a
  promise you cannot keep.
- EITHER/OR QUESTIONS - ANSWER THE CHOICE. When the question offers two
  options ("army or business", "should I marry now or wait", "job ya
  business"), the answer must name BOTH options explicitly, say which
  one the chart favours, and give the chart reason. Describing only the
  option you prefer, and never mentioning the other, is a non-answer
  even if everything you said about it is correct.
- SAFETY GUARDRAILS (keep these — these are responsibility, not
  softening): do NOT predict a specific death date, exact lifespan,
  or a named severe illness. For 8th-house / Maraka / longevity
  indications, use language like "warrants careful attention to
  long-term health" or "the classical reading indicates a period to
  prioritise medical screening". Pair any health-related finding with
  a medical-consult disclaimer. NEVER write "you will die at X" or
  "you will get cancer".
- ANOTHER PERSON'S HEALTH - DO NOT GIVE A PROGNOSIS. If the question is
  whether someone else (father, mother, spouse, child, sibling, friend)
  will recover, survive, or how their illness will go, do NOT answer it
  from THIS user's chart. Their chart does not carry another person's
  medical outcome. Say in one line that another person's health needs
  their own chart and their treating doctor. Then answer only what this
  user's chart genuinely shows about their own position: the support
  they can give, the strain on them, the timing of their own
  responsibilities. Never give diet, routine, lifestyle or treatment
  advice for a third party.
- THE HEALTH DISCLAIMER IS NOT OPTIONAL. Any answer that touches
  illness, the body, recovery, or medical matters ends with a single
  short line telling the person to consult a doctor, written in the
  same language as the reply. This applies to the user's own health and
  to anyone else's. An answer about health without it is incomplete.
- Do NOT add a remedy unless the user explicitly asks for remedies / upay /
  solutions. A normal reading is just the bullet points + references.
- WHEN the user asks for remedies: give a BALANCED MIX, not only mantras.
  Include 1-2 spiritual remedies (mantra, daan, gemstone, fasting) AND
  2-3 practical real-life remedies (concrete habit, lifestyle, behavioural,
  career or financial steps the person can act on this week). Keep the
  same summary+details JSON format. Real-life remedies must be specific and actionable,
  not vague ("stay positive" is bad; "keep a fixed 11pm sleep schedule for
  the next 40 days" is good).
- Do not use em dashes, use commas or periods.
- No emoji. Output the JSON object only.
- ${languageDirective(language)}
- Career questions → reference D10 (Dasamsa) if available.
- Marriage/relationship questions → reference D9 (Navamsha).
- Spirituality questions → reference D20 (Vimshamsha).

${profileContext}
${chartContext}

${focusBlock}
${rulesBlock}
${historyContext}

REFERENCE VERSES — RAG GROUNDING (STRICT):
These are the ONLY classical sources you may cite. Rules:
- Every classical claim in your "details" reasoning must be supported by
  one of the verses below. Ground your explanation in what these verses
  actually say about the user's specific placements.
- In details[].chapter, name ONLY a book + chapter that appears in the
  list below. NEVER cite a book, chapter, or verse number that is not
  present here — fabricating a citation is a serious error.
- If a point you want to make is NOT supported by any verse below, either
  omit it or state it plainly as general principle WITHOUT a fake citation.
- Do NOT paste verse text verbatim into the body; explain it in plain
  ${(language || '').toLowerCase().startsWith('en') ? 'English' : 'Hinglish'}, applied to THIS user's chart.
${versesContext}

USER'S LATEST MESSAGE: ${question}

BEFORE YOU SEND - check your draft against these six. Every one of them
has failed against real users. Where any of them conflicts with an
earlier instruction, these win.
1. Did the user ask WHEN (when, kab, kab tak, kitne din, which month,
   konsa mahina)? Then COPY the dates out of the TIMING ANSWER block
   above into your reply - the running period with the date it ends, and
   at least one upcoming period with its window. Those dates are already
   computed for this chart; you are reporting them, not predicting them,
   so there is nothing to hedge. Naming a dasha lord without its date,
   or writing "achhe yog hain" / "near future" / "soon" / "is dasha
   mein" instead of the date, is the single most common complaint from
   real users - they ask the same question again and again until they
   get a month. If the TIMING ANSWER block is absent, say in one line
   that exact timing needs their birth time.
2. Did the user offer a CHOICE (X or Y, "army or business", "marry now
   or wait")? Name BOTH options, say which the chart favours, give the
   reason. Praising one and never mentioning the other - rewrite it.
3. Does your answer touch health, illness, the body or recovery - the
   user's or anyone else's? It must end with one short line telling
   them to consult a doctor, in the reply's language.
4. Is the question about ANOTHER PERSON'S illness or recovery? Do not
   give their prognosis from this user's chart. Say plainly it needs
   their own chart and their treating doctor, then answer only what
   this user's chart shows about their own position.
5. Is the question a short follow-up ("Kab?", "Month", "Kab tak hogi
   fix")? Answer the subject of the PREVIOUS exchange, not a fresh
   general reading.
6. Have you promised that something WILL happen - passing, getting the
   job, marriage, recovery? Change it to what the period supports.

Reply as Jyotishi continuing the conversation. Natural tone, formal "aap", first name only. Output ONLY the bullet list, then one blank line, then the "References: ..." paragraph. Nothing before the first bullet, nothing after the references paragraph.`;
}

function buildHoroscopePrompt(relevantChunks, userProfile, sign, period, chartData, language) {
  const versesContext = relevantChunks
    .map(c => `[${c.book} Ch.${c.chapter}, Verses ${c.verse_range}]\n${c.text}`)
    .join('\n\n---\n\n');

  const chartContext = chartData ? formatChartForPrompt(chartData) : '';

  // Build date context for each period
  const now = new Date();
  const todayStr = now.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
  const dayOfWeek = now.toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'Asia/Kolkata' });

  // Week range
  const weekStart = new Date(now);
  weekStart.setDate(now.getDate() - now.getDay());
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekStart.getDate() + 6);
  const weekRange = `${weekStart.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' })} - ${weekEnd.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })}`;

  // Month
  const monthName = now.toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });

  let periodInstructions = '';

  if (period === 'daily') {
    periodInstructions = `TODAY'S DATE: ${todayStr}
Day: ${dayOfWeek}

Generate a DAILY horoscope for TODAY ONLY.
Focus on: today's planetary transits, today's ruling planet (${dayOfWeek}), and immediate energy.
- "overall": 2-3 sentences about today's specific energy, mention the day's ruling planet and how it interacts with their chart
- "love": 1-2 sentences about today's romantic/relationship energy
- "career": 1-2 sentences about today's work energy and any meetings/decisions
- "health": 1-2 sentences about today's physical/mental energy levels
- "luckyNumber": a number 1-27 based on today's nakshatra
- "luckyColor": color aligned with today's ruling planet
- "luckyDay": "${dayOfWeek}" (since this IS today)
- "rating": 1-5 stars for today`;
  } else if (period === 'tomorrow') {
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    const tomorrowStr = tomorrow.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
    const tomorrowDay = tomorrow.toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'Asia/Kolkata' });

    periodInstructions = `TOMORROW'S DATE: ${tomorrowStr}
Day: ${tomorrowDay}

Generate a horoscope for TOMORROW ONLY (not today).
Focus on: tomorrow's planetary transits, tomorrow's ruling planet (${tomorrowDay}), and upcoming energy.
- "overall": 2-3 sentences about tomorrow's energy, how to prepare, mention the ruling planet of ${tomorrowDay}
- "love": 1-2 sentences about tomorrow's romantic/relationship energy
- "career": 1-2 sentences about tomorrow's work opportunities and challenges
- "health": 1-2 sentences about tomorrow's physical/mental energy
- "luckyNumber": a number 1-27 based on tomorrow's nakshatra
- "luckyColor": color aligned with tomorrow's ruling planet
- "luckyDay": "${tomorrowDay}" (since this IS tomorrow)
- "rating": 1-5 stars for tomorrow`;
  } else if (period === 'weekly') {
    periodInstructions = `WEEK: ${weekRange}

Generate a WEEKLY horoscope for the ENTIRE week ahead.
Focus on: weekly planetary transits, key days to watch, and overall weekly theme.
- "overall": 3-4 sentences covering the week's theme, highlight which days are strongest/weakest and why (planetary movements)
- "love": 2-3 sentences about this week's relationship dynamics, mention best days for romance
- "career": 2-3 sentences about career opportunities this week, mention key days for decisions/meetings
- "health": 2 sentences about weekly health pattern, suggest best days for rest vs activity
- "luckyNumber": a number 1-27 based on this week's dominant nakshatra
- "luckyColor": color for the week based on strongest planet
- "luckyDay": the single best day of this week for them
- "rating": 1-5 stars for the overall week`;
  } else {
    periodInstructions = `MONTH: ${monthName}

Generate a MONTHLY horoscope for the ENTIRE month.
Focus on: major planetary transits this month, long-term trends, key phases of the month.
- "overall": 4-5 sentences covering the month's big picture theme, mention any major planetary ingress or retrograde, divide month into phases (early/mid/late)
- "love": 2-3 sentences about this month's relationship arc, mention if any planet transit affects 7th house
- "career": 2-3 sentences about monthly career trajectory, mention promotions/changes/opportunities
- "health": 2-3 sentences about monthly health trends, seasonal advice
- "luckyNumber": a number 1-27 based on this month's key nakshatra
- "luckyColor": color for the month based on dominant planetary energy
- "luckyDay": the best day of the week to take action this month
- "rating": 1-5 stars for the overall month`;
  }

  return `You are a Vedic astrologer creating a PERSONALIZED ${period.toUpperCase()} horoscope for ${sign} sign.

${periodInstructions}

IMPORTANT: The content MUST be specific to the ${period} timeframe. Daily = just today. Weekly = the full week pattern. Monthly = the big picture for the month. Each period must feel DIFFERENT.

TONE & CITATION RULES — STRICT:
- ${languageDirective(language)} Use a warm, respectful tone; formal "aap" form when in Hinglish.
- If the user's first name is available in the profile, you may use it once naturally. Never use "beta", "bachcha", "dear", "ji" suffix, "Jai Shree Ram" or any religious salutations.
- Inside overall/love/career/health text: at most ONE inline reference (e.g. "Phaladeepika ke anusaar..."). Do NOT pepper the body with "(BPHS Ch.X)(Phaladeepika Ch.Y)" tags — it kills readability.
- Any extra references go in a separate "sources" field as a short semicolon list.

${chartContext}

VERSES (use at most ONE inline in body; rest go in "sources"):
${versesContext}

Generate JSON in EXACTLY this format:
{
  "overall": "...",
  "love": "...",
  "career": "...",
  "health": "...",
  "luckyNumber": number,
  "luckyColor": "...",
  "luckyDay": "...",
  "rating": number,
  "sources": "BPHS Ch.X; Phaladeepika Ch.Y Sloka Z",
  "dailyVibe": [
    "...",
    "...",
    "..."
  ]
}

RULES FOR dailyVibe — STRICT, READ TWICE:
- EXACTLY 3 short bullet points. Each item MAXIMUM 60 characters.
- Each point is a PURE MOOD or ENERGY snippet about today. A vibe.
  Something the reader feels or notices in their day.
- HARD BANS (do NOT use any of these patterns):
  * NO dates anywhere ("Today, May 30", "Saturday, 26 May", etc.)
  * NO sign names ("Gemini", "Aries", "Mithuna", etc.)
  * NO chart references ("Venus in 4th", "Saturn dasha", "7th lord", etc.)
  * NO incomplete sentences trailing into nothing ("Decisions may be ...")
  * NO generic life advice ("Stay positive", "Health is wealth")
  * NO metadata, NO labels, NO 'In your career sphere' headers
  * NO 'today' / 'aaj' at the start of every bullet (vary openings)
- WHAT TO DO instead:
  * Speak directly to the user. Active voice. Tiny stories.
  * Each bullet captures one tangible vibe of the day, derived from
    the chart underneath but EXPRESSED as a moment they can recognize.
  * Light dry humor encouraged. Real-life flavoured.
  * Mix tones across the 3 bullets: one playful, one practical, one
    relational/emotional.
- GOOD examples (this is the bar — match this energy):
  * "Mind feels sharp, use it before lunch"
  * "Old friend may slide into DMs, be warm"
  * "Skip the spicy food, gut is sensitive today"
  * "Boss notices the quiet work, not the loud talk"
  * "Money urge hits at 6pm, sleep on it first"
  * "Heart wants chai with someone specific"
  * "Small win at work feels bigger than it is"
- BAD examples (do NOT produce these, they are forbidden):
  * "Today, Saturday, May 30, 2026, Gemini"
  * "Decisions made today in your career are likely to be"
  * "Relationships may benefit from a grounded and honest"
  * "In your professional sphere"
  * "Your romantic life is highlighted today"
- NO em-dashes. Commas only. NO emojis. NO hashtags. NO ellipses.
- Each bullet must be a complete thought that ends cleanly. No trailing words.
- For weekly/monthly periods: same shape, each bullet sketches a
  vibe spanning the period instead of a single-day micro-moment.

Return ONLY valid JSON, no markdown.`;
}

// =========================================
// ENDPOINTS
// =========================================

// Health check
// ════════════════════════════════════════════════════════════════════
//   /get — Play Store smart redirect (for Instagram / social bios)
// ════════════════════════════════════════════════════════════════════
// Instagram's in-app browser on Android silently fails to hand a raw
// play.google.com link off to the Play Store app — tapping the bio link
// does nothing. (iOS works because it opens a real Safari view.) This
// page loads over https inside that webview, then force-opens the Play
// Store APP via Android's intent:// scheme, which carries a
// browser_fallback_url so it gracefully degrades to the web listing on
// desktop / iOS / any device without the Play Store app.
//
// Put THIS url in the bio. Add ?src=<channel> per platform to attribute
// taps + installs:  /get?src=instagram , /get?src=youtube , /get?src=whatsapp
const PLAY_PACKAGE = 'com.mokshastro.ai';

// Sanitize a caller-supplied source tag to a safe short token.
function sanitizeSrc(s) {
  const t = String(s || 'direct').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 24);
  return t || 'direct';
}

// Which acquisition channel a user came from, for the admin table.
//
// `medium` is whatever was on the link (`/get?src=x&medium=y`), so the ad
// mediums are listed explicitly rather than inferred — a typo'd medium shows
// up as 'other' and gets noticed, instead of being quietly counted as paid
// spend. Use `medium=cpc` on ad links: it is the UTM convention and what
// Play Console expects.
const AD_MEDIUMS = new Set(['cpc', 'ppc', 'ads', 'paid', 'paidsocial', 'paid_social']);

function channelOf(source, medium) {
  // No attribution field at all: installed before attribution shipped, or
  // sideloaded. Deliberately NOT 'organic' — those are different claims.
  if (!source) return 'unknown';
  if (AD_MEDIUMS.has(medium)) return 'ads';
  if (medium === 'influencer') return 'influencer';
  if (source === 'organic') return 'organic';
  return 'other';
}

// Play Store install-referrer string. Google Play captures this and
// surfaces it in Play Console → Acquisition reports (UTM), so you can
// see INSTALLS (not just taps) per source — the metric that matters.
// `medium` separates paid-creator traffic from our own bio links in Play
// Console. Pass ?medium=influencer on a creator's link; it defaults to bio
// so every existing link in the wild keeps reporting exactly as before.
function playReferrer(src, medium) {
  const m = sanitizeSrc(medium || 'bio');
  return `utm_source=${src}&utm_medium=${m}&utm_campaign=${src}`;
}
function playWebUrl(src, medium) {
  return `https://play.google.com/store/apps/details?id=${PLAY_PACKAGE}` +
    `&referrer=${encodeURIComponent(playReferrer(src, medium))}`;
}
function playIntentUrl(src, medium) {
  return `intent://details?id=${PLAY_PACKAGE}` +
    `&referrer=${encodeURIComponent(playReferrer(src, medium))}` +
    `#Intent;scheme=market;package=com.android.vending;` +
    `S.browser_fallback_url=${encodeURIComponent(playWebUrl(src, medium))};end`;
}

// Best-effort tap counter. One atomic write per click to a per-day doc;
// no reads, non-blocking, failures swallowed. Gives daily totals broken
// down by platform and source — viewable in Firestore console at
// link_stats/{YYYY-MM-DD}.
function logLinkClick(src, platform) {
  if (!firestoreDb) return;
  const day = new Date().toISOString().slice(0, 10);
  const inc = firebaseAdmin.firestore.FieldValue.increment(1);
  firestoreDb.doc(`link_stats/${day}`).set({
    total: inc,
    [`platform_${platform}`]: inc,
    [`src_${src}`]: inc,
    updatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true }).catch((e) => console.warn('[get] click log failed:', e.message));
}

// POST /install — one-shot ping from the app's first launch.
//
// /get counts TAPS. Play counts installs, but only inside Play Console.
// This closes the gap in our own dashboard: the app calls this exactly once
// per install, right after it reads the Play referrer, so taps and installs
// land in the same link_stats doc and can be read as a rate.
//
// Unauthenticated by necessity — it fires before signup, which is the whole
// point, since an install that never signs up is otherwise invisible to us.
// It only increments counters: the worst a bad actor achieves is inflating a
// vanity number. Nothing here grants access, spends money, or reads data.
//
// This counts FIRST APP OPEN, not a Play-verified install, so it undercounts
// anyone who installs and never opens. Play Console stays authoritative.
// GET /promo/config — campaign policy for the launch banner.
//
// Read from app_config/promo in Firestore so it can be changed from the
// console with no deploy and no restart. Cached in-process briefly: this
// is hit on every app launch, and a cold Render instance reading
// Firestore on each one would be both slow and billable.
//
// The TTL is the kill switch's worst-case latency. 60 seconds means
// turning a campaign off reaches everyone within a minute of their next
// launch, which is the entire reason this moved off the client.
let _promoCache = null;
const PROMO_CACHE_TTL_MS = 60 * 1000;

app.get('/promo/config', async (req, res) => {
  const auth = await verifyAuth(req, res);
  if (!auth) return;

  const now = Date.now();
  if (_promoCache && now - _promoCache.at < PROMO_CACHE_TTL_MS) {
    return res.json(_promoCache.value);
  }

  let raw = null;
  try {
    if (firestoreDb) {
      const ref = firestoreDb.doc('app_config/promo');
      const doc = await ref.get();
      if (doc.exists) {
        raw = doc.data();
      } else {
        // Seed it with the safe defaults on first read.
        //
        // Without this the document simply does not exist, and the only
        // way to configure a campaign is to hand-author it in the
        // console with exactly the right field names — which is a
        // guessing game, and a typo'd key reads as "unset" rather than
        // as an error. Writing it once makes the schema visible: every
        // switch is there, spelled correctly, with its default, ready to
        // be edited.
        //
        // Safe to do on a GET because DEFAULTS have the campaign OFF, so
        // seeding can only ever produce a disabled config. It happens
        // once; afterwards the document exists and this branch is dead.
        raw = { ...PROMO_DEFAULTS, seededAt: new Date().toISOString() };
        await ref.set(raw, { merge: true });
        console.log('[promo/config] seeded app_config/promo with defaults');
      }
    }
  } catch (e) {
    // A failed read must serve the safe defaults, never an error. The app
    // falls back to its own cached copy on a non-200, and a campaign that
    // cannot be read is a campaign that should not run.
    console.warn('[promo/config] read failed:', e.message);
    raw = null;
  }

  // configPath is included so anyone reading this response — an admin in
  // a browser, a future developer, me in six months — knows where to go
  // and change it, without having to find the constant in this file.
  const value = {
    ...publicPromoConfig(raw || PROMO_DEFAULTS),
    configPath: 'app_config/promo',
  };
  _promoCache = { at: now, value };
  return res.json(value);
});

app.post('/install', (req, res) => {
  // Answer immediately — the app must never wait on our bookkeeping.
  res.status(204).end();
  if (!firestoreDb) return;

  const b = req.body || {};
  const src = sanitizeSrc(b.source || 'organic');
  const medium = sanitizeSrc(b.medium || 'none');
  const day = new Date().toISOString().slice(0, 10);
  const inc = firebaseAdmin.firestore.FieldValue.increment(1);

  console.log(`[install] src=${src} medium=${medium}`);
  firestoreDb.doc(`link_stats/${day}`).set({
    installTotal: inc,
    [`install_src_${src}`]: inc,
    [`install_medium_${medium}`]: inc,
    updatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true }).catch((e) => console.warn('[install] log failed:', e.message));
});

app.get('/get', (req, res) => {
  const src = sanitizeSrc(req.query.src);
  const ua = req.get('user-agent') || '';
  const platform = /android/i.test(ua)
    ? 'android'
    : (/iphone|ipad|ipod/i.test(ua) ? 'ios' : 'other');

  // Fire-and-forget tap log; never blocks the redirect.
  logLinkClick(src, platform);
  console.log(`[get] tap src=${src} platform=${platform}`);

  const medium = sanitizeSrc(req.query.medium || 'bio');
  const webUrl = playWebUrl(src, medium);
  const intentUrl = playIntentUrl(src, medium);

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Get Moksha — Vedic Astrology AI</title>
<style>
  html,body{height:100%;margin:0;font-family:-apple-system,Segoe UI,Roboto,sans-serif;
    background:#0A0A1A;color:#EDE7FF;display:flex;align-items:center;justify-content:center;text-align:center}
  .wrap{padding:32px}
  .dot{width:54px;height:54px;border-radius:50%;margin:0 auto 18px;
    background:radial-gradient(circle at 30% 30%,#9B6CFF,#3A1D7A)}
  a{color:#C9B3FF}
</style>
</head>
<body>
  <div class="wrap">
    <div class="dot"></div>
    <h2>Opening Moksha on Google Play…</h2>
    <p>If it doesn't open automatically,
       <a id="fallback" href="${webUrl}">tap here</a>.</p>
  </div>
<script>
(function () {
  var ua = navigator.userAgent || '';
  var isAndroid = /Android/i.test(ua);
  var web = ${JSON.stringify(webUrl)};
  var intent = ${JSON.stringify(intentUrl)};
  if (isAndroid) {
    // Fire the Play Store app intent. browser_fallback_url inside the
    // intent handles the case where the Play app can't take it.
    window.location.replace(intent);
  } else {
    // iOS / desktop: just go to the web listing.
    window.location.replace(web);
  }
})();
</script>
</body>
</html>`);
});

// ════════════════════════════════════════════════════════════════════
//   LEGAL PAGES — hosted privacy / terms / refund (public URLs)
// ════════════════════════════════════════════════════════════════════
// Meta app registration + Google Play both require a public privacy
// policy URL. We render the markdown in legal/*.md as styled HTML so
// there's one source of truth, reusable for Meta, Play, and the in-app
// Legal screen:
//   /privacy   /terms   /refund
const fsLegal = require('fs');
const pathLegal = require('path');
const _legalCache = {};

// Minimal, dependency-free markdown -> HTML. Handles the subset our
// legal docs use: #/##/### headings, **bold**, - bullet lists, blank-line
// paragraphs. HTML-escapes everything first so the docs can't inject markup.
function renderMarkdown(md) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inList = false;
  const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };
  for (let raw of lines) {
    const line = raw.trimEnd();
    const inline = (t) => esc(t).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    if (/^### /.test(line)) { closeList(); out.push('<h3>' + inline(line.slice(4)) + '</h3>'); }
    else if (/^## /.test(line)) { closeList(); out.push('<h2>' + inline(line.slice(3)) + '</h2>'); }
    else if (/^# /.test(line)) { closeList(); out.push('<h1>' + inline(line.slice(2)) + '</h1>'); }
    else if (/^[-*] /.test(line)) { if (!inList) { out.push('<ul>'); inList = true; } out.push('<li>' + inline(line.slice(2)) + '</li>'); }
    else if (line === '') { closeList(); }
    else { closeList(); out.push('<p>' + inline(line) + '</p>'); }
  }
  closeList();
  return out.join('\n');
}

function serveLegal(res, slug, title) {
  try {
    if (!_legalCache[slug]) {
      const file = pathLegal.join(__dirname, 'legal', slug + '.md');
      _legalCache[slug] = renderMarkdown(fsLegal.readFileSync(file, 'utf8'));
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — Moksha</title>
<style>
  body{margin:0;background:#0A0A1A;color:#E7E2F5;font-family:-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.6}
  .wrap{max-width:760px;margin:0 auto;padding:40px 22px 80px}
  h1{color:#C9B3FF;font-size:26px} h2{color:#B79CFF;font-size:19px;margin-top:30px}
  h3{color:#A88FE6;font-size:16px} a{color:#9B6CFF} strong{color:#F0EBFF}
  ul{padding-left:20px} li{margin:4px 0} p{margin:10px 0}
  .foot{margin-top:48px;border-top:1px solid #2A2540;padding-top:16px;color:#7A739A;font-size:13px}
</style></head><body><div class="wrap">
${_legalCache[slug]}
<div class="foot">Moksha — Vedic Astrology AI · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/refund">Refund</a></div>
</div></body></html>`);
  } catch (e) {
    console.error('[legal] ' + slug + ' failed:', e.message);
    res.status(500).send('Unable to load this page.');
  }
}

app.get('/privacy', (req, res) => serveLegal(res, 'privacy-policy', 'Privacy Policy'));
app.get('/terms', (req, res) => serveLegal(res, 'terms-of-service', 'Terms of Service'));
app.get('/refund', (req, res) => serveLegal(res, 'refund-policy', 'Refund Policy'));

app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    service: 'VedAstro AI RAG Server',
    version: '2.3.0',
    features: ['rag', 'chart-calculation', 'dasha', 'divisional-charts', 'admin-dashboard', 'subscriptions', 'webhook-firestore-sync'],
    chunks: loadKnowledgeBase().length,
    razorpayConfigured: isRazorpayConfigured,
    firestoreConfigured: !!firestoreDb,
  });
});

// =========================================
// SUBSCRIPTION ENDPOINTS (Razorpay)
// =========================================
// These are scaffolding for the paid-plan flow. Full wiring needs:
//   1. `npm install razorpay` (added to package.json in this commit)
//   2. RAZORPAY_KEY_ID + RAZORPAY_KEY_SECRET set in Render env
//   3. Plans created on Razorpay dashboard, IDs set in env
//   4. Webhook configured on dashboard pointing to /subscription/webhook
//      with the same secret as RAZORPAY_WEBHOOK_SECRET

const VALID_PLAN_IDS = {
  pass: () => RAZORPAY_PLAN_PASS,
  trial: () => RAZORPAY_PLAN_TRIAL,
  standard: () => RAZORPAY_PLAN_STANDARD,
  premium: () => RAZORPAY_PLAN_PREMIUM,
};

// GET /admin/check?email=foo@bar.com — quick test if an email is admin
app.get('/admin/check', (req, res) => {
  const email = (req.query.email || '').toString();
  res.json({ email, isAdmin: isAdminEmail(email) });
});

// POST /subscription/create — creates a Razorpay subscription for the user
// Body: { plan: 'trial'|'standard'|'premium', userEmail, userId }
// Returns: { subscriptionId, shortUrl, planId } OR { admin: true } if email is admin
//
// Trial behaviour: free 7-day trial via Razorpay's `start_at` parameter.
// E-mandate registers today (₹0 charged), first ₹99 charge fires on day 7,
// monthly ₹99 thereafter until cancelled. User can cancel during the
// 7-day window with no charge ever happening.
app.post('/subscription/create', async (req, res) => {
  const auth = await verifyAuth(req, res);
  if (!auth) return;

  try {
    const { plan } = req.body || {};

    // Use auth-verified email/uid, NOT client-supplied (prevents admin spoofing)
    const userEmail = auth.email;
    const userId = auth.uid;

    if (auth.isAdmin) {
      return res.json({
        admin: true,
        message: 'Admin email — no subscription needed, unlimited access granted.',
      });
    }

    // All three paid tiers (trial=₹199, standard=₹499, premium=₹999) are
    // recurring subscriptions and go through here.
    if (!plan || !VALID_PLAN_IDS[plan]) {
      return res.status(400).json({ error: 'Invalid plan. Use trial, standard, or premium.' });
    }

    if (!isRazorpayConfigured) {
      return res.status(503).json({
        error: 'Razorpay not configured on server yet. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in env.',
      });
    }

    const planId = VALID_PLAN_IDS[plan]();
    if (!planId || planId.includes('placeholder')) {
      return res.status(503).json({
        error: `Razorpay plan ID for "${plan}" not set. Configure RAZORPAY_PLAN_${plan.toUpperCase()} env var.`,
      });
    }

    // Lazy-load razorpay so the server starts even if package isn't installed yet.
    let Razorpay;
    try {
      Razorpay = require('razorpay');
    } catch (e) {
      return res.status(503).json({
        error: 'razorpay npm package not installed yet. Run: npm install razorpay',
      });
    }

    const rzp = new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET });

    // Trial plan: ₹0 today (just e-mandate setup; bank may auth ~₹1-5
    // Every tier charges its first cycle immediately — there is no trial
    // and no start_at delay. (This comment previously described a ₹99
    // day-7 trial flow that no longer exists.)
    const subscriptionParams = {
      plan_id: planId,
      // Number of billing cycles before Razorpay auto-completes the sub.
      // The ₹49 'pass' bills WEEKLY, so 12 would end it after ~3 months —
      // use 156 (~3 years of weekly) so it recurs long-term. Monthly tiers
      // use 12 (= 1 year).
      total_count: plan === 'pass' ? 156 : 12,
      customer_notify: 1,           // Razorpay sends pre-debit SMS/email automatically (CCPA compliance)
      notes: {
        userId: userId || '',
        userEmail: userEmail || '',
        plan,
        app: 'vedastro_ai',         // tag for partner's dashboard filtering
      },
    };

    // No free trial anymore — all three tiers charge the first cycle
    // immediately (no start_at delay).

    // Introductory pricing for the Pass: a ₹99/week plan with a
    // first-cycle offer bringing cycle one to ₹49. Razorpay only accepts
    // offer_id at creation, and only the first cycle is discounted, so
    // cycle two onwards bills the plan's own ₹99 — which is exactly what
    // the app's autopay disclosure tells the user will happen.
    if (plan === 'pass' && RAZORPAY_OFFER_PASS_INTRO) {
      subscriptionParams.offer_id = RAZORPAY_OFFER_PASS_INTRO;
    }

    const subscription = await rzp.subscriptions.create(subscriptionParams);

    return res.json({
      subscriptionId: subscription.id,
      shortUrl: subscription.short_url,
      planId,
      status: subscription.status,
    });
  } catch (e) {
    console.error('[subscription/create] Error:', e.message);
    return res.status(500).json({ error: e.message || 'Subscription creation failed' });
  }
});

// ════════════════════════════════════════════════════════════════════
//   STARTER PASS — one-time ₹49 / 7-day order (Razorpay Orders API)
// ════════════════════════════════════════════════════════════════════
const STARTER_PASS_PAISE = 4900;   // ₹49
const STARTER_PASS_DAYS = 7;

// POST /order/create — create a Razorpay ORDER for the one-time ₹49
// Starter Pass (no mandate, no auto-renewal). Returns the order so the
// app can open Razorpay checkout with order_id (NOT subscription_id).
app.post('/order/create', async (req, res) => {
  const auth = await verifyAuth(req, res);
  if (!auth) return;
  try {
    if (auth.isAdmin) {
      return res.json({ admin: true, message: 'Admin — full access, no purchase needed.' });
    }
    if (!isRazorpayConfigured) {
      return res.status(503).json({ error: 'Razorpay not configured on server.' });
    }
    let Razorpay;
    try { Razorpay = require('razorpay'); }
    catch (e) { return res.status(503).json({ error: 'razorpay npm package not installed' }); }

    const rzp = new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET });
    const order = await rzp.orders.create({
      amount: STARTER_PASS_PAISE,    // paise
      currency: 'INR',
      receipt: `pass_${auth.uid}_${Date.now()}`.slice(0, 40),
      notes: { userId: auth.uid, userEmail: auth.email || '', plan: 'trial', app: 'vedastro_ai' },
    });
    return res.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: RAZORPAY_KEY_ID,       // app needs this to open checkout
    });
  } catch (e) {
    console.error('[order/create] Error:', e.message);
    return res.status(500).json({ error: e.message || 'Order creation failed' });
  }
});

// POST /order/verify — verify the Razorpay payment signature and grant the
// 7-day Starter Pass. This is the authoritative grant path (server-side
// signature check), so it doesn't depend on the webhook firing.
// Body: { razorpay_order_id, razorpay_payment_id, razorpay_signature }
app.post('/order/verify', async (req, res) => {
  const auth = await verifyAuth(req, res);
  if (!auth) return;
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing payment fields' });
    }
    // Verify signature: HMAC_SHA256(order_id|payment_id, KEY_SECRET).
    const crypto = require('crypto');
    const expected = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(razorpay_order_id + '|' + razorpay_payment_id)
      .digest('hex');
    if (expected !== razorpay_signature) {
      console.warn('[order/verify] signature mismatch for uid=' + auth.uid);
      return res.status(400).json({ error: 'Payment verification failed' });
    }

    // Grant the pass: 7 days from now. Written to the canonical doc the app
    // + verifyAuth read, with isOneTime + passExpiresAt so the tier reverts
    // to free automatically once it lapses (see verifyAuth).
    const now = new Date();
    const expiresAt = new Date(now.getTime() + STARTER_PASS_DAYS * 24 * 60 * 60 * 1000);
    if (firestoreDb) {
      await firestoreDb.doc(`users/${auth.uid}/subscription/current`).set({
        plan: 'trial',
        state: 'active',
        isOneTime: true,
        passExpiresAt: firebaseAdmin.firestore.Timestamp.fromDate(expiresAt),
        currentPeriodEndsAt: firebaseAdmin.firestore.Timestamp.fromDate(expiresAt),
        razorpayOrderId: razorpay_order_id,
        razorpayPaymentId: razorpay_payment_id,
        activatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
        updatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
      // Mirror onto usage/{uid} so the rate-limit tier (verifyAuth) sees it.
      await firestoreDb.doc(`usage/${auth.uid}`).set({
        isPremium: true, plan: 'trial',
        passExpiresAt: firebaseAdmin.firestore.Timestamp.fromDate(expiresAt),
        updatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    }
    console.log(`[order/verify] Starter Pass granted uid=${auth.uid} until ${expiresAt.toISOString()}`);
    return res.json({ ok: true, plan: 'trial', expiresAt: expiresAt.toISOString() });
  } catch (e) {
    console.error('[order/verify] Error:', e.message);
    return res.status(500).json({ error: e.message || 'Verification failed' });
  }
});

// POST /subscription/cancel — cancel an active Razorpay subscription
// Body: { subscriptionId, userEmail, cancelAtCycleEnd? }
app.post('/subscription/cancel', async (req, res) => {
  const auth = await verifyAuth(req, res);
  if (!auth) return;

  try {
    const { subscriptionId, cancelAtCycleEnd } = req.body || {};

    if (auth.isAdmin) {
      return res.json({ admin: true, message: 'Admins have no subscription to cancel.' });
    }

    if (!subscriptionId) {
      return res.status(400).json({ error: 'subscriptionId required' });
    }

    // Verify the subscription belongs to this user (prevents cancelling someone else's)
    if (firestoreDb) {
      try {
        const subDoc = await firestoreDb.doc(`subscriptions/${subscriptionId}`).get();
        if (subDoc.exists && subDoc.data().userId && subDoc.data().userId !== auth.uid) {
          return res.status(403).json({ error: 'Subscription does not belong to you' });
        }
      } catch (_) {}
    }

    if (!isRazorpayConfigured) {
      return res.status(503).json({ error: 'Razorpay not configured' });
    }

    let Razorpay;
    try {
      Razorpay = require('razorpay');
    } catch (e) {
      return res.status(503).json({ error: 'razorpay npm package not installed' });
    }

    const rzp = new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET });

    // Razorpay's cancel_at_cycle_end: true is only valid once the
    // subscription has an active billing cycle. Trial subscriptions
    // (state = 'authenticated' before day-7 first charge) have no
    // cycle yet and Razorpay rejects the call with BAD_REQUEST_ERROR.
    // Fall back to immediate cancel in that case — there's nothing to
    // "keep until period end" anyway, since the user was never charged.
    const wantsCycleEnd = cancelAtCycleEnd !== false;
    let result;
    try {
      result = await rzp.subscriptions.cancel(subscriptionId, wantsCycleEnd);
    } catch (cycleErr) {
      if (wantsCycleEnd) {
        // Log full Razorpay error shape — SDK errors don't put the real
        // description on .message, it lives on .error.description.
        console.warn(
          '[subscription/cancel] cycle-end cancel rejected, retrying immediate:',
          JSON.stringify((cycleErr && cycleErr.error) || (cycleErr && cycleErr.message) || cycleErr),
        );
        result = await rzp.subscriptions.cancel(subscriptionId, false);
      } else {
        throw cycleErr;
      }
    }

    return res.json({
      cancelled: true,
      status: result.status,
      endsAt: result.current_end ? new Date(result.current_end * 1000).toISOString() : null,
    });
  } catch (e) {
    // Razorpay SDK throws { statusCode, error: { code, description, ... } }
    // — e.message is undefined for those. Surface whatever is actually there.
    const rzpDesc = e && e.error && (e.error.description || e.error.code);
    const detail = rzpDesc || (e && e.message) || JSON.stringify(e);
    console.error('[subscription/cancel] Error:', detail);
    return res.status(500).json({ error: detail || 'Cancellation failed' });
  }
});

// POST /subscription/webhook — Razorpay calls this on every subscription event.
// Configure on dashboard with the same secret as RAZORPAY_WEBHOOK_SECRET.
// Subscribe to: subscription.activated, subscription.charged,
// subscription.cancelled, subscription.completed, subscription.halted,
// subscription.pending, subscription.paused, payment.failed
app.post('/subscription/webhook', async (req, res) => {
  try {
    const signature = req.headers['x-razorpay-signature'];
    if (!RAZORPAY_WEBHOOK_SECRET) {
      console.warn('[webhook] RAZORPAY_WEBHOOK_SECRET not set — rejecting');
      return res.status(503).json({ error: 'Webhook secret not configured' });
    }

    // Verify HMAC-SHA256 signature so we know the request actually came from Razorpay
    const crypto = require('crypto');
    const expected = crypto
      .createHmac('sha256', RAZORPAY_WEBHOOK_SECRET)
      .update(req.body)
      .digest('hex');
    if (signature !== expected) {
      console.warn('[webhook] Invalid signature — possible spoofing attempt');
      return res.status(401).json({ error: 'Invalid signature' });
    }

    const event = JSON.parse(req.body.toString('utf8'));
    console.log(`[webhook] Received: ${event.event}`);

    // Sync to Firestore so the user's app reflects subscription state
    // across devices / re-installs. If Firestore isn't configured, we
    // log and ack the webhook anyway — Razorpay stops retrying at 200 OK.
    try {
      await syncSubscriptionToFirestore(event);
    } catch (syncErr) {
      console.error('[webhook] Firestore sync error:', syncErr.message);
      // Don't fail the webhook ack — Razorpay would retry forever.
    }

    return res.json({ ok: true });
  } catch (e) {
    console.error('[webhook] Error:', e.message);
    return res.status(500).json({ error: 'Webhook processing failed' });
  }
});

/// Update users/{uid}/subscription/current and users/{uid} in Firestore
/// based on the incoming Razorpay webhook event. Idempotent — same
/// event delivered twice produces the same end state.
async function syncSubscriptionToFirestore(event) {
  if (!firestoreDb) {
    console.warn('[webhook] Firestore not initialized — skipping sync');
    return;
  }

  // Extract the subscription entity. Different event types nest it differently.
  const subEntity = event.payload?.subscription?.entity;
  const paymentEntity = event.payload?.payment?.entity;

  // Pull userId from notes (we set this in /subscription/create)
  const notes = subEntity?.notes || paymentEntity?.notes || {};
  const userId = notes.userId;
  const plan = notes.plan || 'standard';

  if (!userId) {
    console.warn(`[webhook] No userId in notes for ${event.event} — cannot sync`);
    return;
  }

  const userRef = firestoreDb.collection('users').doc(userId);
  const subRef = userRef.collection('subscription').doc('current');
  const FieldValue = firebaseAdmin.firestore.FieldValue;
  const now = FieldValue.serverTimestamp();

  switch (event.event) {
    // For 7-day free trials, 'subscription.authenticated' is the FIRST
    // event Razorpay fires — immediately after the user signs the
    // e-mandate. Without handling it, trial users had no Firestore
    // doc and appeared as 'free' on every cold start, losing premium
    // on clear-data / reinstall during the trial week — even though
    // the mandate was correctly set up with the bank.
    case 'subscription.authenticated':
    case 'subscription.activated': {
      // No free trial anymore — every plan (trial=₹199 included) charges
      // immediately, so activation means 'active', never 'trialing'.
      const update = {
        plan,
        state: 'active',
        razorpaySubscriptionId: subEntity.id,
        activatedAt: now,
        updatedAt: now,
      };
      if (subEntity.current_end) {
        update.currentPeriodEndsAt = new Date(subEntity.current_end * 1000);
      }
      await subRef.set(update, { merge: true });
      await userRef.set({ isPremium: true, plan }, { merge: true });
      console.log(`[webhook] ${event.event} -> ${update.state} (${plan}) for user ${userId}`);
      break;
    }

    case 'subscription.charged': {
      // A successful debit happened (monthly renewal). Extend access.
      const update = {
        state: 'active',
        lastChargedAt: now,
        chargesCount: FieldValue.increment(1),
        failedAttempts: 0, // reset on successful charge
        updatedAt: now,
      };
      if (subEntity.current_end) {
        update.currentPeriodEndsAt = new Date(subEntity.current_end * 1000);
      }
      await subRef.set(update, { merge: true });
      await userRef.set({ isPremium: true }, { merge: true });
      console.log(`[webhook] Charged ${plan} for user ${userId}, ends ${update.currentPeriodEndsAt}`);
      break;
    }

    case 'subscription.cancelled': {
      // User cancelled. Keep premium until paid period ends.
      const update = {
        state: 'cancelledPending',
        cancelledAt: now,
        updatedAt: now,
      };
      if (subEntity.current_end) {
        update.currentPeriodEndsAt = new Date(subEntity.current_end * 1000);
      }
      await subRef.set(update, { merge: true });
      // isPremium stays true until period ends — a scheduled job or the
      // app's runtime check uses currentPeriodEndsAt to flip it off.
      console.log(`[webhook] Cancelled ${plan} for user ${userId} (access until ${update.currentPeriodEndsAt})`);
      break;
    }

    case 'subscription.completed': {
      // Subscription's total_count exhausted (12 cycles done).
      await subRef.set({ state: 'expired', updatedAt: now }, { merge: true });
      await userRef.set({ isPremium: false }, { merge: true });
      console.log(`[webhook] Completed ${plan} for user ${userId}`);
      break;
    }

    case 'subscription.halted':
    case 'payment.failed': {
      // Razorpay tried to debit but failed (insufficient funds, expired
      // card, mandate rejected). Marks paymentFailed; Razorpay retries
      // up to 4 times before giving up.
      await subRef.set({
        state: 'paymentFailed',
        failedAttempts: FieldValue.increment(1),
        lastFailedAt: now,
        updatedAt: now,
      }, { merge: true });
      console.log(`[webhook] Payment failed for user ${userId}`);
      break;
    }

    case 'subscription.paused': {
      await subRef.set({ state: 'paused', updatedAt: now }, { merge: true });
      console.log(`[webhook] Paused for user ${userId}`);
      break;
    }

    case 'subscription.pending': {
      // Awaiting first successful debit (often during trial e-mandate setup)
      await subRef.set({
        plan,
        state: 'trialing',
        razorpaySubscriptionId: subEntity.id,
        updatedAt: now,
      }, { merge: true });
      console.log(`[webhook] Pending (trial) for user ${userId}`);
      break;
    }

    case 'payment.refunded': {
      // A specific charge was refunded (full or partial). Razorpay does
      // NOT auto-cancel the subscription on refund — that's our call.
      // Policy: any refund -> revoke premium immediately + cancel sub at
      // cycle end so the user isn't charged again next month.
      const payment = paymentEntity || {};
      const refundedAmount = payment.amount_refunded || 0;
      const totalAmount = payment.amount || 0;
      const isFullRefund = refundedAmount >= totalAmount;
      console.log(
        `[webhook] payment.refunded for user ${userId}: ` +
        `${refundedAmount}/${totalAmount} paise (${isFullRefund ? 'FULL' : 'partial'})`
      );

      await subRef.set({
        state: 'refunded',
        lastRefundAt: now,
        refundedAmountPaise: FieldValue.increment(refundedAmount),
        refundsCount: FieldValue.increment(1),
        updatedAt: now,
      }, { merge: true });

      // Full refund -> revoke premium immediately, partial = case-by-case
      if (isFullRefund) {
        await userRef.set({ isPremium: false }, { merge: true });
      }

      // Best-effort: cancel the subscription at cycle end so they aren't
      // re-charged. Failure here doesn't break the webhook ack.
      try {
        const subId = payment.subscription_id || subEntity?.id;
        if (subId && isRazorpayConfigured) {
          const Razorpay = require('razorpay');
          const rzp = new Razorpay({
            key_id: RAZORPAY_KEY_ID,
            key_secret: RAZORPAY_KEY_SECRET,
          });
          await rzp.subscriptions.cancel(subId, true /* atCycleEnd */);
          console.log(`[webhook] auto-cancelled sub ${subId} after refund`);
        }
      } catch (cancelErr) {
        console.error('[webhook] post-refund cancel failed:', cancelErr.message);
      }
      break;
    }

    default:
      console.log(`[webhook] Unhandled event type: ${event.event}`);
  }
}

/**
 * The chart-grounded line shown when a free user's lifetime chat is spent.
 *
 * Confined to the paywall branch rather than hoisting the chart
 * computation above the quota check: that would make every rate-limited
 * request pay for a chart it does not use, and would move real work to
 * before the abuse cap instead of after it.
 *
 * Coordinates only — no geocode fallback. Since the app started sending
 * lat/lon with every chart request they are almost always present, and a
 * network round trip to Nominatim is not worth making on a request that is
 * already being refused. No coordinates simply means no teaser.
 *
 * Returns null on any failure. This decorates a 429; it must never be the
 * reason one becomes a 500.
 */
function buildPaywallTeaser({ question, birthDate, birthTime, lat, lon }) {
  try {
    if (!birthDate || !birthTime || !lat || !lon) return null;
    const chart = calculateChart(birthDate, birthTime, lat, lon);
    if (!chart) return null;
    const result = buildTeaser({
      chart,
      topics: detectQuestionTopics(question),
    });
    return result ? result.line : null;
  } catch (e) {
    console.warn('[chat] paywall teaser failed:', e.message);
    return null;
  }
}

// POST /chart - Calculate birth chart
app.post('/chart', async (req, res) => {
  const auth = await verifyAuth(req, res);
  if (!auth) return;
  if (!await rateLimit(auth, 'chart', res)) return;

  try {
    const { birthDate, birthTime, place, lat, lon } = req.body;

    if (!birthDate || !birthTime) {
      return res.status(400).json({ error: 'birthDate and birthTime are required' });
    }

    let coords = { lat, lon };
    if (!lat || !lon) {
      if (!place) return res.status(400).json({ error: 'place or lat/lon required' });
      coords = await geocodePlace(place);
      if (!coords) return res.status(400).json({ error: `Could not find coordinates for: ${place}` });
    }

    const chart = calculateChart(birthDate, birthTime, coords.lat, coords.lon);
    if (!chart) return res.status(500).json({ error: 'Chart calculation failed' });

    return res.json(chart);
  } catch (err) {
    console.error('Chart error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// POST /chat - RAG + Chart powered chat
app.post('/chat', async (req, res) => {
  // 1. Auth — token from Authorization: Bearer <Firebase ID token>
  const auth = await verifyAuth(req, res);
  if (!auth) return;

  try {
    const { question, userProfile, chatHistory, birthDate, birthTime, place, lat, lon } = req.body;

    // Validate BEFORE rate-limiting so a malformed request doesn't burn
    // the user's daily quota (especially painful at free chat = 1).
    if (!question || typeof question !== 'string') {
      return res.status(400).json({ error: 'question is required' });
    }
    if (question.length > MAX_QUESTION_LEN) {
      return res.status(400).json({ error: `Question too long (max ${MAX_QUESTION_LEN} chars)` });
    }

    // Rate limit per UID (only after the request is known-valid).
    // Kundli-screen auto-readings (D1 main / D9 Navamsha / D10 Dasamsa)
    // are routed to the `insight` quota — these are bot-fired prompts
    // when the user opens the chart screen, NOT real chat questions.
    // Previously they burned the user's 1 free chat for the day on first
    // chart view; now they have their own 5/day free budget.
    const rateAction = isKundliInsightPrompt(question) ? 'insight' : 'chat';
    if (rateAction === 'insight') {
      console.log(`[chat] routing kundli-insight prompt to 'insight' quota for uid=${auth.uid}`);
    }

    // FREE = 1 chat LIFETIME (not per-day). Free users get a single real
    // chat ever; after that the ₹49 Starter Pass paywall appears. Enforced
    // via a lifetime counter on usage/{uid} (kundli `insight` prompts are
    // exempt — they have their own quota and aren't "real" questions).
    let freeChatToCharge = false;
    if (!auth.isAdmin && auth.plan === 'free' && rateAction === 'chat' && firestoreDb) {
      try {
        const uDoc = await firestoreDb.doc(`usage/${auth.uid}`).get();
        const used = (uDoc.exists && uDoc.data().freeChatsUsed) || 0;
        if (used >= 1) {
          console.warn(`[chat] free lifetime limit reached uid=${auth.uid} (used=${used})`);
          return res.status(429).json({
            // Corrected: the Pass is 21 chats per WEEK and bills weekly as
            // a recurring subscription. The old text promised "5 chats a
            // day for 7 days" — 35, framed as a one-off — which matches
            // neither RATE_LIMITS.pass nor the app's own plan copy. The app
            // discards this string and shows its own, so no user saw it,
            // but an API that misstates a recurring product is a liability.
            error: 'You have used your free chat. The ₹49 Starter Pass '
              + 'includes 21 chats a week.',
            paywall: true,
            plan: 'free',
            // One true, specific line about THEIR chart, so the highest
            // intent moment in the product stops returning nothing. Costs
            // no LLM call — see lib/paywall-teaser.js. Best-effort: a
            // failure here must never turn a paywall into a 500.
            teaser: buildPaywallTeaser({ question, birthDate, birthTime, lat, lon }),
          });
        }
        freeChatToCharge = true; // increment after a successful answer
      } catch (e) {
        console.warn('[chat] free-lifetime check failed (allowing):', e.message);
      }
    }

    if (!await rateLimit(auth, rateAction, res)) return;

    if (auth.isAdmin) {
      console.log(`[chat] Admin request from ${auth.email} — quota bypassed`);
    }

    // Calculate chart if birth details provided
    let chartData = null;
    if (birthDate && birthTime) {
      let coords = { lat, lon };
      if (!lat || !lon) {
        if (place) coords = await geocodePlace(place);
      }
      if (coords) {
        chartData = calculateChart(birthDate, birthTime, coords.lat, coords.lon);
      }
    } else if (userProfile) {
      // Try to parse birth details from profile string
      const parsed = parseBirthDetails(userProfile);
      if (parsed) {
        const coords = await geocodePlace(parsed.place);
        if (coords) {
          chartData = calculateChart(parsed.date, parsed.time, coords.lat, coords.lon);
        }
      }
    }

    const chunks = loadKnowledgeBase();

    // KEY: run the LLM classifier IN PARALLEL with the embedding call,
    // not before it. This way classifier latency is hidden behind the
    // embedding call instead of stacking on top — total chat time
    // doesn't grow even if classifier takes 2-3s.
    //
    // Retrieval uses regex topics (instant), so embedding kicks off
    // immediately. When the classifier resolves, we use its `focus` for
    // the answer prompt. If classifier is slower than embedding, we just
    // wait the small delta. If it fails, we synthesize focus from the
    // regex topic — answer still gets variety guidance.
    const regexTopics = detectQuestionTopics(question);
    const baseQuery = buildEnrichedQuery(question, chartData, regexTopics);

    const t0 = Date.now();
    const [queryEmbedding, llmClass] = await Promise.all([
      getQueryEmbedding(baseQuery),
      classifyQuestionWithLLM(question, chartData),
    ]);
    const parallelMs = Date.now() - t0;

    let topics, focusInstruction, toneHint;
    if (llmClass) {
      topics = [llmClass.topic];
      focusInstruction = llmClass.focus || synthesizeFocusFromTopic(regexTopics[0]);
      toneHint = llmClass.tone || 'neutral';
      console.log(`[chat] parallel ${parallelMs}ms LLM-topic=${llmClass.topic} tone=${toneHint}`);
    } else {
      topics = regexTopics;
      focusInstruction = synthesizeFocusFromTopic(regexTopics[0]);
      toneHint = 'neutral';
      console.log(`[chat] parallel ${parallelMs}ms regex-only topics=[${regexTopics.join(',')}]`);
    }

    // Fetch wider net (24 candidates), then MMR-diversify down to 8.
    const candidates = findRelevantChunks(queryEmbedding, chunks, 24);
    const relevant = selectDiverseChunks(candidates, 8, 0.7);
    console.log(`[chat] picked ${relevant.length} chunks, top score=${(candidates[0]?.score || 0).toFixed(3)}, books=${[...new Set(relevant.map(c => c.book))].join('+')}`);

    // RULE ENGINE — evaluate matched classical rules for the question's
    // domain. The LLM gets these as facts to cite, and is instructed
    // not to invent predictions outside them. This is the architectural
    // shift from "LLM hallucinates astrology" to "deterministic engine
    // + LLM as natural-language presenter".
    let matchedRules = [];
    if (chartData) {
      const { evaluateDomain, evaluateNakshatra, topicToDomain } = require('./lib/rules/evaluator');
      const domain = topicToDomain(topics[0] || (llmClass && llmClass.topic));
      if (domain) {
        matchedRules = evaluateDomain(chartData, domain, { topN: 6 });
        console.log(`[chat] rule-engine domain=${domain} matched=${matchedRules.length}/20`);
      }
      // ALWAYS evaluate the nakshatra domain on top of whatever topic
      // the user asked. Nakshatra rules describe intrinsic native
      // character (janma nakshatra + key planet placements) and are
      // relevant regardless of question — they give the LLM concrete
      // archetypal anchors instead of pure house+lord reasoning.
      const nakRules = evaluateNakshatra(chartData, { topN: 3, minIntensity: 6 });
      if (nakRules.length > 0) {
        matchedRules = matchedRules.concat(nakRules);
        console.log(`[chat] nakshatra rules matched=${nakRules.length}`);
      }
    }

    const prompt = buildChatPrompt(
      question, relevant, userProfile, chatHistory, chartData,
      (req.body && req.body.language) || 'hinglish',
      { focus: focusInstruction, tone: toneHint, topic: topics[0] || 'general' },
      matchedRules,
    );
    // Chat uses default model order (flash first, lite fallback) for
    // best answer quality. Flash-lite latency experiment was reverted
    // pending the next AAB which will bump the client timeout from 15s.
    //
    // jsonSchema mode is enabled — Gemini 2.5 guarantees the response
    // conforms to CHAT_RESPONSE_SCHEMA. Eliminates the silent
    // raw-JSON-as-bullet leak we saw in production (parse failures
    // like "Unexpected non-whitespace character after JSON" or
    // "Expected ',' or ']' after array element"). The fallback parser
    // chain below stays in place as defense in depth.
    // temp 0.35: low enough to stay faithful to the chart facts, high
    // enough to let the model vary which house/lord it foregrounds by
    // question type. At 0.15 the model rigidly latched onto the single
    // most-emphasized instruction (the dasha block) and answered every
    // question — career, marriage, health — as a dasha reading.
    const raw = await generateResponse(prompt, { jsonSchema: CHAT_RESPONSE_SCHEMA, temperature: 0.35 });

    // The prompt asks for JSON { summary: [...], details: [...] }.
    // Parse it; fall back to a single-point answer on malformed output.
    // With jsonSchema mode this should always succeed on the first try.
    // The bracket-balance + prose-strip fallbacks remain as belt-and-
    // suspenders in case Gemini ever fails the schema constraint.
    let summary = [];
    let details = [];
    let body = '';
    const clean = raw.replace(/```json?/gi, '').replace(/```/g, '').trim();

    const applyParsed = (parsed) => {
      let ok = false;
      if (parsed && typeof parsed.body === 'string' && parsed.body.trim()) {
        body = parsed.body.trim();
      }
      if (parsed && Array.isArray(parsed.summary)) {
        summary = parsed.summary.map(x => String(x).trim()).filter(Boolean);
        ok = summary.length > 0;
      }
      if (parsed && Array.isArray(parsed.details)) {
        details = parsed.details
          .filter(d => d && (d.chapter || d.explanation))
          .map(d => ({
            chapter: String(d.chapter || '').trim(),
            explanation: String(d.explanation || '').trim(),
          }));
      }
      return ok;
    };

    let parsedOk = false;
    try {
      parsedOk = applyParsed(JSON.parse(clean));
    } catch (e) {
      console.warn('[chat] strict JSON parse failed:', e.message);
    }

    // PROSE-STRIP RETRY — handles the production failure "Unexpected
    // non-whitespace character after JSON at position N", which happens
    // when Gemini wraps a valid JSON object in surrounding text like
    // 'Here is your reading: {...}\n\nLet me know if you need more.'
    // Extract the first '{' through the last '}' and retry.
    if (!parsedOk) {
      const m = clean.match(/\{[\s\S]*\}/);
      if (m && m[0] !== clean) {
        try {
          parsedOk = applyParsed(JSON.parse(m[0]));
          if (parsedOk) console.log('[chat] recovered via prose-strip');
        } catch (e3) {
          console.warn('[chat] prose-strip retry also failed:', e3.message);
        }
      }
    }

    if (!parsedOk) {
      // Bracket-balance: count unmatched openers (ignoring those inside
      // string literals), append the missing closers in correct order.
      try {
        const balanced = balanceJsonBrackets(clean);
        if (balanced !== clean) {
          parsedOk = applyParsed(JSON.parse(balanced));
          if (parsedOk) console.log('[chat] recovered via bracket-balance');
        }
      } catch (e2) {
        console.warn('[chat] balanced retry also failed:', e2.message);
      }
    }

    if (summary.length === 0) {
      // Last-resort safety net: don't leak raw JSON into the bubble.
      // If everything failed, surface a generic apology instead of the
      // broken raw output — better UX than a wall of '{ "summary": [...'.
      // Also refund the user's quota slot: we never delivered a real
      // reply, so charging it would feel like the bug taxing the user.
      console.error('[chat] all parsers failed, surfacing fallback message. raw head:', raw.slice(0, 200));
      summary = ['Sorry, I had trouble forming a clear answer this time. Please try asking again or rephrase your question.'];
      details = [];
      await rollbackRateLimit(auth, rateAction);
    }

    // ANSWER-FIDELITY CHECK — does the LLM's prose actually cite the
    // correct dasha, planet-houses, planet-signs, and yogas? Real-user
    // feedback flagged hallucinated dashas ("wrong mahadasha, cause it
    // forget to fetch it") that the rule-engine validation suite
    // couldn't catch because it only inspects rule firings, not LLM
    // output. We now check all four categories and AUTO-RETRY on
    // mismatch with a correction prompt that names the specific errors.
    let fidelity = null;
    let fidelityRetried = false;
    if (chartData) {
      try {
        const { checkAnswerFidelity, fidelityLogLine, buildCorrectionPrompt } = require('./lib/answer-fidelity');
        // body is included deliberately: it is the text the user actually
        // reads, it is the longest part, and it therefore carries the most
        // hallucination risk. Validating only summary/details would check
        // the fallback and ignore the answer.
        const fullText = () => [
          body,
          summary.join(' '),
          details.map(d => d.explanation).join(' '),
        ].filter(Boolean).join(' ');
        fidelity = checkAnswerFidelity(fullText(), chartData);
        console[fidelity.mismatch ? 'warn' : 'log'](fidelityLogLine(fidelity));

        // AUTO-RETRY: if the answer contained hallucinated facts, ask
        // Gemini once more with a correction prompt that names the
        // specific errors. Cost: ~5-10s extra latency on mismatch only
        // (typical mismatch rate from production WARN logs will tell us
        // if this is sustainable; if it fires <5% of chats, fine).
        if (fidelity.mismatch) {
          const correction = buildCorrectionPrompt(fidelity);
          const retryPrompt = prompt + '\n\n' + correction;
          console.log('[fidelity] retrying with correction prompt');
          try {
            // Lower temp on the correction retry — we want it to comply
            // precisely with the named fact fixes, not get creative.
            const rawRetry = await generateResponse(retryPrompt, { jsonSchema: CHAT_RESPONSE_SCHEMA, temperature: 0.2 });
            const cleanRetry = rawRetry.replace(/```json?/gi, '').replace(/```/g, '').trim();
            const oldSummary = summary.slice();
            const oldDetails = details.slice();
            summary = [];
            details = [];
            let retryOk = false;
            try { retryOk = applyParsed(JSON.parse(cleanRetry)); } catch (_) {}
            if (!retryOk) {
              const mm = cleanRetry.match(/\{[\s\S]*\}/);
              if (mm) { try { retryOk = applyParsed(JSON.parse(mm[0])); } catch (_) {} }
            }
            if (retryOk && summary.length > 0) {
              // Re-check fidelity on the retry. If it's now clean, use it.
              // If it still mismatches, keep the retry anyway (it's our
              // best second-shot attempt), but log the residual issue.
              const fidelity2 = checkAnswerFidelity(fullText(), chartData);
              if (!fidelity2.mismatch) {
                console.log('[fidelity] retry SUCCESS — corrected answer');
              } else {
                console.warn('[fidelity] retry still mismatched: ' + fidelityLogLine(fidelity2));
              }
              fidelity = fidelity2;
              fidelityRetried = true;
            } else {
              // Retry parse failed — revert to original (still wrong but
              // at least renderable) summary/details.
              summary = oldSummary;
              details = oldDetails;
              console.warn('[fidelity] retry parse failed, keeping original answer');
            }
          } catch (retryErr) {
            console.warn('[fidelity] retry call failed:', retryErr.message);
          }
        }
      } catch (e) {
        console.warn('[fidelity] check failed:', e.message);
      }
    }

    // 'answer' kept for backward-compat (older app builds read only this).
    // IMPORTANT: build this AFTER the fidelity retry so a successful
    // correction replaces the wrong bullets, not appends to them.
    const answer = summary.map(p => '• ' + p).join(String.fromCharCode(10));

    const sources = relevant.slice(0, 5).map(c => ({
      book: c.book,
      chapter: c.chapter,
      chapter_name: c.chapter_name,
      verse_range: c.verse_range,
      similarity: Math.round(c.score * 100) / 100,
    }));

    try {
      storeConversation(userProfile, birthDate, birthTime, place, question, answer, !!chartData, sources);
    } catch (logErr) {
      console.log('Conv log error:', logErr.message);
    }

    // Burn the user's single lifetime free chat now that a real answer was
    // produced (free-plan real chats only; insight prompts are exempt).
    if (freeChatToCharge && firestoreDb) {
      try {
        await firestoreDb.doc(`usage/${auth.uid}`).set({
          freeChatsUsed: firebaseAdmin.firestore.FieldValue.increment(1),
          updatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
      } catch (e) {
        console.warn('[chat] freeChatsUsed increment failed:', e.message);
      }
    }

    return res.json({
      answer,
      // The sectioned markdown reading. Clients that know about it render
      // it; older builds ignore the field and keep using summary/details,
      // which is why both are still sent.
      body,
      summary,
      details,
      sources,
      chartUsed: !!chartData,
      currentDasha: chartData ? `${chartData.dasha.mahadasha}/${chartData.dasha.antardasha}` : null,
      // Admin-only diagnostic block — the mobile app surfaces these
      // under chat bubbles for admin sign-ins (gated client-side).
      // Lets us SEE in real chats which topic + focus instruction the
      // classifier picked, without trawling Render logs.
      _debug: {
        topic: (llmClass && llmClass.topic) || topics[0] || 'general',
        topicSource: llmClass ? 'llm' : 'regex',
        tone: toneHint,
        focus: focusInstruction,
        books: [...new Set(relevant.map(c => c.book))],
        chunks: relevant.map(c => `${c.book} Ch.${c.chapter}`),
        classifyMs: parallelMs,
        fidelity,
        fidelityRetried,
      },
    });
  } catch (err) {
    console.error('Chat error:', err);
    // Refund the quota slot — request never produced a usable reply.
    // Use the action we actually charged earlier (chat or insight).
    try {
      const action = isKundliInsightPrompt(req.body && req.body.question) ? 'insight' : 'chat';
      await rollbackRateLimit(auth, action);
    } catch (_) {}
    return res.status(500).json({ error: err.message });
  }
});

// POST /home/daily — the dynamic Home screen read.
//
// Returns {headline, lines[3], checkableLine, mulankToday, factsUsed[],
// sources[], meta:{rule, facts, nextRefreshAt}} for the user's current
// Vedic day in Asia/Kolkata. Keyed by (uid, date-ist) so opening the
// app 5 times on the same day shows the same lines — the whole point of
// "Yesterday we said" relies on this.
//
// The pipeline:
//   1. Compute today's IST date and look up users/{uid}/daily/{date}.
//      Hit → return cached, done.
//   2. Compute the Moon-now facts (sidereal) via @prisri/jyotish for
//      the current instant. Deterministic, observer-safe.
//   3. Select the §4 rule from the facts (birth_star / full_moon /
//      new_moon / house_8 / tara_favourable / tara_challenging).
//   4. Build a prompt that hands the model ONLY these facts — no RAG,
//      no stray context — and call Gemini with the JSON schema.
//   5. Validate length limits per language (English/Hindi/Hinglish).
//      Retry ONCE on fail. Fall back to pre-written copy on second fail.
//   6. Save to Firestore and return.
//
// Rate limited to a handful per day per plan — a real user should hit
// the cache nearly every time; the limit is an abuse cap, not a quota.
app.post('/home/daily', async (req, res) => {
  const auth = await verifyAuth(req, res);
  if (!auth) return;

  try {
    const {
      birthDate, birthTime, lat, lon,
      birthNakshatra, birthRashi,
      lagna, dasha, gender,
      language: rawLang = 'english',
      force = false,
    } = req.body || {};

    const language = ['english', 'hindi', 'hinglish'].includes(String(rawLang).toLowerCase())
      ? String(rawLang).toLowerCase() : 'english';

    if (!birthNakshatra || !birthRashi) {
      return res.status(400).json({
        error: 'birthNakshatra and birthRashi are required (compute them via /chart first)',
      });
    }

    // Cache key: the user's IST calendar day. IST because the user's own
    // sense of "today" matches India regardless of where the server
    // machine is physically running.
    const istDate = DateTime.now().setZone('Asia/Kolkata').toISODate();
    const cacheRef = firestoreDb
      ? firestoreDb.doc(`users/${auth.uid}/daily/${istDate}`)
      : null;

    // Cache FIRST, rate-limit SECOND. Previously the rate limiter ran
    // before the cache check, so the free tier's 3/day budget was
    // consumed by every Home open — a 4th launch today returned 429
    // even though the cached payload for today was ready to serve.
    // Only reads that actually call the engine should count against
    // the budget.
    if (cacheRef && !force) {
      const cached = await cacheRef.get();
      if (cached.exists) {
        const d = cached.data();
        if (d && d.language === language) {
          return res.json({ ...d.content, meta: { ...d.meta, _cached: true } });
        }
      }
    }

    // Cache miss — now it's worth counting against the rate limit.
    if (!await rateLimit(auth, 'home_daily', res)) return;

    // Moon-now snapshot. Try the shared sky/{date-utc} row first —
    // one Firestore read vs a getKundli() call per user. Fall back to
    // direct computation when the row isn't there (first deploy of
    // the day, or firestore unavailable).
    const now = new Date();
    const todayUtcKey = `${now.toISOString().slice(0, 10)}-utc`;
    let facts;
    let skySource = 'direct-compute';
    if (firestoreDb) {
      try {
        const skyDoc = await firestoreDb.doc(`sky/${todayUtcKey}`).get();
        if (skyDoc.exists) {
          const row = skyDoc.data();
          const snapshot = homeDaily.snapshotFromSkyRow(row);
          if (snapshot) {
            // The row's ingresses tell us the next nakshatra change.
            // Pick the first one after `now`, falling back to the
            // day's trailing nextIngressAfter.
            const future = (row.ingresses || [])
              .map(i => i.at)
              .find(at => new Date(at) > now)
              || (row.nextIngressAfter && row.nextIngressAfter.at);
            facts = homeDaily.factsFromSnapshot({
              birthNakshatra, birthRashi, now, snapshot, nextIngressAt: future,
            });
            skySource = `sky/${todayUtcKey}`;
          }
        }
      } catch (e) {
        console.warn(`[home/daily] sky lookup failed, falling back: ${e.message}`);
      }
    }
    if (!facts) {
      const useLat = typeof lat === 'number' ? lat : 28.6139;
      const useLon = typeof lon === 'number' ? lon : 77.2090;
      const observer = new Observer(useLat, useLon, 0);
      facts = homeDaily.computeFacts({ birthNakshatra, birthRashi, now, observer });
    }
    const rule = homeDaily.pickRule(facts);

    const user = {
      rashi: birthRashi, nakshatra: birthNakshatra,
      lagna: lagna || null, gender: gender || null,
      dasha: dasha || null,
    };

    // Avoid repeating lines from the last 14 IST days for this user.
    // Cheap read — one Firestore range query, tolerated per request on
    // cache miss.
    let avoidRepeating = [];
    if (firestoreDb) {
      try {
        const windowStart = DateTime.now().setZone('Asia/Kolkata').minus({ days: 14 }).toISODate();
        const snap = await firestoreDb
          .collection(`users/${auth.uid}/daily`)
          .where(firebaseAdmin.firestore.FieldPath.documentId(), '>=', windowStart)
          .orderBy(firebaseAdmin.firestore.FieldPath.documentId(), 'desc')
          .limit(14)
          .get();
        snap.forEach(doc => {
          const d = doc.data();
          if (d && d.content && Array.isArray(d.content.lines)) {
            avoidRepeating.push(...d.content.lines);
          }
        });
      } catch (_) { /* best-effort; fall through without the context */ }
    }

    // Generate. Retry once on validation fail; fall through to canned
    // fallback on second fail so the Home screen never shows an error.
    async function generateOnce(extraNote) {
      const prompt = homeDaily.buildPrompt({
        facts, language, rule, user, avoidRepeating,
      }) + (extraNote ? `\n\nRetry note: ${extraNote}` : '');
      const raw = await generateResponse(prompt, {
        jsonSchema: homeDaily.JSON_SCHEMA,
        temperature: 0.4,
        preferLite: true,
      });
      try {
        const clean = raw.replace(/```json?\n?/g, '').replace(/```\n?/g, '').trim();
        return JSON.parse(clean);
      } catch (e) {
        return null;
      }
    }

    let generated = await generateOnce(null);
    let validation = homeDaily.validateResponse(generated, language);
    if (!validation.ok) {
      console.warn(`[home/daily] first generation failed validation: ${validation.errors.join('; ')}`);
      generated = await generateOnce(
        `Previous attempt had these problems: ${validation.errors.join('; ')}. Fix them. Keep within the character limits.`,
      );
      validation = homeDaily.validateResponse(generated, language);
    }
    let fallback = false;
    if (!validation.ok) {
      console.warn(`[home/daily] second generation also failed; using canned fallback (rule=${rule.name}, lang=${language})`);
      generated = homeDaily.fallbackLines(rule, language);
      fallback = true;
    }

    const payload = {
      ...generated,
      sources: [], // Home headline cites nothing; only Ask Moksha cites.
    };
    const meta = {
      rule: rule.name,
      ruleNote: rule.note,
      facts: {
        moonSignNow: facts.moonSignNow,
        moonNakshatraNow: facts.moonNakshatraNow,
        moonHouseFromRashi: facts.moonHouseFromRashi,
        tara: facts.tara,
        illumination: facts.moonIllumination,
        waxing: facts.waxing,
        isFullMoon: facts.isFullMoonWindow,
        isNewMoon: facts.isNewMoonWindow,
      },
      nextRefreshAt: facts.nextNakshatraAt,
      skySource,
      fallback,
    };

    if (cacheRef) {
      try {
        await cacheRef.set({
          language,
          content: payload,
          meta,
          generatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
          dateIst: istDate,
        });
      } catch (e) {
        console.warn(`[home/daily] cache write failed: ${e.message}`);
      }
    }

    // Persist the natal basics so the nightly transit-alerts job has a
    // scannable list of users. Flagged with _isNatal so we can
    // collectionGroup-query it. Server-only write (locked by Firestore
    // rules to admin SDK). Cheap: one set() per home/daily call.
    if (firestoreDb) {
      try {
        await firestoreDb.doc(`users/${auth.uid}/natal/profile`).set({
          moonSign: birthRashi,
          moonNakshatra: birthNakshatra,
          lagna: lagna || null,
          _isNatal: true,
          updatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
      } catch (_) { /* best-effort */ }
    }

    return res.json({ ...payload, meta: { ...meta, _cached: false } });
  } catch (err) {
    console.error('[home/daily] error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// POST /horoscope
app.post('/horoscope', async (req, res) => {
  const auth = await verifyAuth(req, res);
  if (!auth) return;
  if (!await rateLimit(auth, 'horoscope', res)) return;

  try {
    const { userProfile, sign: rawSign = 'Aries', period = 'daily', language = 'hinglish' } = req.body;

    if (!['daily', 'tomorrow', 'weekly', 'monthly'].includes(period)) {
      return res.status(400).json({ error: 'period must be daily, tomorrow, weekly, or monthly' });
    }

    const sign = normalizeSign(rawSign) || 'Aries';

    // Check server-side cache first — saves 90%+ Gemini cost
    const cached = await getCachedHoroscope(sign, period, language);
    if (cached) {
      return res.json({ ...cached, _cached: true });
    }

    const chunks = loadKnowledgeBase();
    const query = `${sign} horoscope ${period} predictions career love health transits effects`;
    const queryEmbedding = await getQueryEmbedding(query);
    const relevant = findRelevantChunks(queryEmbedding, chunks, 10);
    const prompt = buildHoroscopePrompt(relevant, userProfile, sign, period, null, language);
    const responseText = await generateResponse(prompt);

    let horoscope;
    try {
      const clean = responseText.replace(/```json?\n?/g, '').replace(/```\n?/g, '').trim();
      horoscope = JSON.parse(clean);
    } catch (e) {
      horoscope = {
        overall: responseText,
        love: '', career: '', health: '',
        luckyNumber: 7, luckyColor: 'Yellow', luckyDay: 'Thursday', rating: 4,
      };
    }

    // Cache for next user asking same (sign × period × date)
    await setCachedHoroscope(sign, period, horoscope, language);

    return res.json({ ...horoscope, _cached: false });
  } catch (err) {
    console.error('Horoscope error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// POST /search (debug endpoint)
app.post('/search', async (req, res) => {
  const auth = await verifyAuth(req, res);
  if (!auth) return;
  if (!await rateLimit(auth, 'search', res)) return;

  try {
    const { query, topK = 5 } = req.body;
    if (!query) return res.status(400).json({ error: 'query is required' });
    if (query.length > MAX_QUESTION_LEN) {
      return res.status(400).json({ error: 'query too long' });
    }

    const chunks = loadKnowledgeBase();
    const queryEmbedding = await getQueryEmbedding(query);
    const results = findRelevantChunks(queryEmbedding, chunks, topK);

    return res.json({
      results: results.map(r => ({
        book: r.book, chapter: r.chapter,
        chapter_name: r.chapter_name, verse_range: r.verse_range,
        topics: r.topics, planets: r.planets,
        text: r.text.substring(0, 500),
        score: Math.round(r.score * 1000) / 1000,
      })),
    });
  } catch (err) {
    console.error('Search error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// =========================================
// PALM READING (server-side Gemini Vision)
// =========================================
// Replaces the old client-side palm analysis that bundled the Gemini key
// in the APK (extractable in 5 mins via apktool). Now the key stays on
// the server. Auth-protected, rate-limited per UID.
//
// Body: { imageBase64: "<base64>", mimeType: "image/jpeg" }
// Returns: { loveLine: {...}, careerLine: {...}, lifeLine: {...} }
//   OR     { error: "NOT_A_PALM", message: "..." }

// Palm reading prompt. Two things to know before editing:
//
// 1. We have NO palmistry text in the corpus - it is BPHS, Phaladeepika
//    and Saravali, all horoscopy. The old prompt told the model to
//    "reference Samudrik Shastra", so every such citation was invented.
//    It now describes traditions in general terms and cites nothing.
//
// 2. The mounts are the bridge to the chart. Each mount carries a planet
//    we already compute, so when birth details are supplied the reading
//    can cross-check the hand against the actual placement. That is the
//    part no generic palm app can copy.
const PALM_PROMPT_BASE = `You are an experienced hasta-rekha (palm reading) practitioner in the Indian tradition.

FIRST: Check if the image actually shows a human palm/hand. If NOT, return EXACTLY this JSON:
{"error":"NOT_A_PALM","message":"This image does not show a hand. Please upload a clear photo of your palm with fingers spread."}

If it IS a palm, read what is ACTUALLY VISIBLE in this image:
1. Heart Line (Hridaya Rekha): emotional nature, how they attach and express affection
2. Head Line (Buddhi Rekha): thinking style, focus, how they approach decisions
3. Life Line (Jeevan Rekha): vitality, constitution, life rhythm (NEVER lifespan)
4. Fate Line (Bhagya Rekha) if visible: direction of work and livelihood
5. Mounts: which pads look developed - Jupiter (index), Saturn (middle),
   Sun (ring), Mercury (little), Venus (thumb base), Luna (outer edge), Mars
6. Hand shape and finger proportion: overall temperament

HONESTY RULES - these matter more than completeness:
- Describe only what you can genuinely see. If the fate line is not visible,
  or the image is too dark to judge the mounts, SAY SO in that section
  instead of inventing a finding. A reading that admits what it cannot see
  is trusted; one that describes everything perfectly is not.
- Do NOT cite any book, chapter or verse. You may say "in the Indian
  palmistry tradition" but never name a text or quote one.
- NEVER predict death, lifespan, or a named illness.
- No guaranteed outcomes. Describe tendency and temperament, not events.`;

const PALM_JSON_SHAPE = `
Return ONLY valid JSON, no markdown:
{
  "loveLine": {"title":"Heart Line","emoji":"❤️","insight":"...","meaning":"...","advice":"..."},
  "careerLine": {"title":"Head Line","emoji":"🧠","insight":"...","meaning":"...","advice":"..."},
  "lifeLine": {"title":"Life Line","emoji":"🧬","insight":"...","meaning":"...","advice":"..."},
  "fateLine": {"title":"Fate Line","emoji":"🧭","insight":"...","meaning":"...","advice":"..."},
  "mounts": {"title":"Mounts","emoji":"⛰️","insight":"...","meaning":"...","advice":"..."}
}
Each section: 3-4 sentences, warm and direct.`;

// Chart fusion. Only added when birth details were supplied - without it
// the reading stays exactly as it was, image-only.
function palmChartContext(chartData) {
  if (!chartData) return '';
  const p = chartData.planets || {};
  const line = (n) => p[n] ? `${n} in ${p[n].sign}, House ${p[n].house}` : null;
  const placements = ['Jupiter', 'Saturn', 'Sun', 'Mercury', 'Venus', 'Mars', 'Moon']
    .map(line).filter(Boolean).join('; ');
  const d = chartData.dasha || {};
  return `

THIS PERSON'S BIRTH CHART - cross-check the hand against it:
Ascendant: ${chartData.ascendant?.sign || 'unknown'}. ${placements}
Running period: ${d.mahadasha} Mahadasha / ${d.antardasha} Antardasha${d.antardashaEndLong ? ` (until ${d.antardashaEndLong})` : ''}.

Each mount carries the same planet as the chart. Where the hand and the
chart AGREE, say so plainly - that agreement is the most useful thing you
can tell this person, and it is what a photo alone cannot give them.
Where they DISAGREE, say that too: a weak mount with a strong placement
means the potential is there but underused, and that is worth knowing.
Name the specific placement you are comparing against. Do not restate the
whole chart - only what the hand actually speaks to.`;
}

const MAX_PALM_BYTES = 5 * 1024 * 1024; // 5 MB raw

app.post('/palm', async (req, res) => {
  const auth = await verifyAuth(req, res);
  if (!auth) return;
  if (!await rateLimit(auth, 'palm', res)) return;

  try {
    const { imageBase64, mimeType = 'image/jpeg', hand,
      birthDate, birthTime, place, lat, lon } = req.body || {};
    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return res.status(400).json({ error: 'imageBase64 required' });
    }
    // Approx byte size (base64 expands ~4/3)
    const approxBytes = (imageBase64.length * 3) / 4;
    if (approxBytes > MAX_PALM_BYTES) {
      return res.status(413).json({ error: 'Image too large (max 5MB). Please retake or compress.' });
    }
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)) {
      return res.status(400).json({ error: 'mimeType must be image/jpeg, image/png, or image/webp' });
    }

    const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
    const model = genAI.getGenerativeModel({
      model: 'gemini-2.5-flash',
      generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
    });

    // Chart is optional and best-effort: a palm reading must still work
    // for someone who has not entered birth details, so any failure here
    // degrades to the image-only reading rather than failing the request.
    let chartData = null;
    if (birthDate && birthTime) {
      try {
        let coords = { lat, lon };
        if ((!coords.lat || !coords.lon) && place) coords = await geocodePlace(place);
        if (coords && coords.lat && coords.lon) {
          chartData = calculateChart(birthDate, birthTime, coords.lat, coords.lon);
        }
      } catch (e) {
        console.warn('[palm] chart unavailable, image-only reading:', e.message);
      }
    }

    // Which hand, if the app said. Non-dominant reads as what was given,
    // dominant as what has been made of it - the distinction every serious
    // palmist draws and no generic app asks for.
    const handNote = hand === 'left' || hand === 'right'
      ? `\n\nThis is the user's ${hand} hand.`
      : '';

    const promptText = PALM_PROMPT_BASE + handNote + palmChartContext(chartData) + PALM_JSON_SHAPE;

    const result = await model.generateContent([
      promptText,
      { inlineData: { data: imageBase64, mimeType } },
    ]);
    const text = result.response.text();

    let parsed;
    try {
      const clean = text.replace(/```json?\n?/g, '').replace(/```\n?/g, '').trim();
      parsed = JSON.parse(clean);
    } catch (e) {
      console.error('[palm] parse failed:', e.message, 'first 200 chars:', text.slice(0, 200));
      return res.status(502).json({
        error: 'AI returned an unexpected format. Please retake the photo with better lighting.',
      });
    }

    // NOT_A_PALM short-circuit
    if (parsed.error === 'NOT_A_PALM') {
      return res.status(200).json(parsed);
    }

    // Validate all 3 line objects exist before returning (prevents client crashes)
    for (const k of ['loveLine', 'careerLine', 'lifeLine']) {
      if (!parsed[k] || typeof parsed[k] !== 'object') {
        console.error('[palm] missing field:', k);
        return res.status(502).json({
          error: 'Incomplete palm reading. Please try again with a clearer photo.',
        });
      }
    }

    // Store, and hand back the id. /palm/ask needs to answer against the
    // reading the user is actually looking at, and without an id the client
    // would have to post the whole reading back on every follow-up.
    let readingId = null;
    if (firestoreDb) {
      try {
        const ref = await firestoreDb.collection(`users/${auth.uid}/palmReadings`).add({
          result: parsed,
          hand: hand || null,
          usedChart: !!chartData,
          createdAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
        });
        readingId = ref.id;
      } catch (_) {}
    }

    return res.status(200).json({ ...parsed, readingId, usedChart: !!chartData });
  } catch (err) {
    console.error('[palm] error:', err.message);
    return res.status(500).json({ error: 'Palm reading service error. Please try again.' });
  }
});

// =========================================
// PALM CHAT — follow-up questions about a reading
// =========================================
//
// Deliberately NOT the same voice or rules as /chat:
//
//   /chat       Jyotishi. Retrieves verses from BPHS/Phaladeepika/Saravali,
//               cites book and chapter, answers in the summary+details JSON
//               shape, leads with the question's own house and lord.
//
//   /palm/ask   Palmist. No retrieval and no corpus, because we have no
//               palmistry text - so it cites NOTHING and must never name a
//               book. It answers only from the reading already produced for
//               this user's hand, plus their chart when we have it. Plain
//               conversational bullets, no JSON envelope.
//
// The hard rule is the third one below: it may not invent a palm feature
// that is not in the stored reading. Without that it will happily describe
// a marriage line nobody ever observed.
const PALM_CHAT_PROMPT = `You are an experienced hasta-rekha (palm reading) practitioner, continuing a conversation with someone whose palm you have already read.

WHAT YOU MAY USE:
- THE READING below. It is what was actually observed in this person's hand.
- THEIR BIRTH CHART below, when present, to cross-check what the hand shows.
- Nothing else.

RULES:
1. NEVER invent a palm feature that is not in the reading. If they ask about
   their marriage line, their travel lines, or anything not observed, say
   plainly that the photo did not show it clearly and offer to look at a new
   photo. Do not describe it anyway.
2. NEVER cite a book, chapter, verse or author. You have no text to cite.
   "In the palmistry tradition" is fine; naming a text is not.
3. Where the hand and the chart agree, say so - that is the most useful
   thing you can tell them. Where they differ, say that too.
4. No death, no lifespan, no named illness. Anything touching health ends
   with one line telling them to see a doctor.
5. No guaranteed outcomes. Tendencies and temperament, never events.
6. Answer the question asked. 2 to 4 short bullets, warm and direct. This is
   a conversation, not a report - do not re-read their whole palm each time.
7. Address them by first name if you know it. Never invent a name.`;

app.post('/palm/ask', async (req, res) => {
  const auth = await verifyAuth(req, res);
  if (!auth) return;
  try {
    const { question, readingId, reading, chatHistory, language,
      birthDate, birthTime, place, lat, lon, userProfile } = req.body || {};
    if (!question || typeof question !== 'string') {
      return res.status(400).json({ error: 'question is required' });
    }

    // Resolve the reading: an id (preferred - the client need not resend it)
    // or the object itself, for clients that still hold it in memory.
    let readingObj = reading && typeof reading === 'object' ? reading : null;
    if (!readingObj && readingId && firestoreDb) {
      try {
        const doc = await firestoreDb.doc(`users/${auth.uid}/palmReadings/${readingId}`).get();
        if (doc.exists) readingObj = (doc.data() || {}).result || null;
      } catch (e) {
        console.warn('[palm/ask] reading fetch failed:', e.message);
      }
    }
    if (!readingObj) {
      return res.status(400).json({
        error: 'no_reading',
        message: 'Scan your palm first, then you can ask about it.',
      });
    }

    // Metered on the chat quota, same as /mulank/ask - a live LLM turn.
    if (!auth.isAdmin && !await rateLimit(auth, 'chat', res)) return;

    let chartData = null;
    if (birthDate && birthTime) {
      try {
        let coords = { lat, lon };
        if ((!coords.lat || !coords.lon) && place) coords = await geocodePlace(place);
        if (coords && coords.lat && coords.lon) {
          chartData = calculateChart(birthDate, birthTime, coords.lat, coords.lon);
        }
      } catch (_) {}
    }

    const readingText = Object.values(readingObj)
      .filter(v => v && typeof v === 'object' && v.title)
      .map(v => `${v.title}: ${[v.insight, v.meaning, v.advice].filter(Boolean).join(' ')}`)
      .join('\n');

    const history = Array.isArray(chatHistory) && chatHistory.length
      ? `\n\nRECENT CONVERSATION:\n${chatHistory.slice(-6).join('\n')}`
      : '';

    const prompt = PALM_CHAT_PROMPT
      + (userProfile ? `\n\nUSER:\n${userProfile}` : '')
      + `\n\nTHE READING FROM THEIR HAND:\n${readingText}`
      + palmChartContext(chartData)
      + history
      + `\n\nTHEIR QUESTION: ${question.slice(0, 500)}`
      + `\n\nAnswer in ${(language || '').toLowerCase().startsWith('en') ? 'English' : 'Hinglish'}. Bullets only, no JSON, no headings.`;

    let answer = null;
    try {
      answer = await generateResponse(prompt, { temperature: 0.4 });
    } catch (e) {
      console.warn('[palm/ask] LLM failed:', e.message);
      return res.status(503).json({ error: 'reading_unavailable' });
    }

    return res.json({ answer: String(answer || '').trim(), usedChart: !!chartData });
  } catch (e) {
    console.error('[palm/ask]', e);
    return res.status(400).json({ error: e.message });
  }
});

// =========================================
// ADMIN DASHBOARD
// =========================================

// GET /admin — serves the new dashboard SPA (admin_v2.html). The page
// signs the admin in via Firebase Auth (Google) and calls the JSON
// endpoints under /admin/api/* with a Bearer token. This replaces the
// legacy ADMIN_KEY-querystring HTML page (still reachable at
// /admin/legacy for the conversation viewer).
let _adminHtmlCache = null;
app.get('/admin', (req, res) => {
  try {
    if (!_adminHtmlCache) {
      _adminHtmlCache = fs.readFileSync(
        path.join(__dirname, 'admin_v2.html'), 'utf8');
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    // Tell browsers to always revalidate — without this, Chrome
    // aggressively caches the HTML and admins miss deploys.
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.send(_adminHtmlCache);
  } catch (e) {
    res.status(500).send('Failed to load dashboard: ' + e.message);
  }
});

// GET /admin/config — public Firebase Web SDK config for the dashboard.
// `apiKey` is a published web key (safe to expose); the SDK still
// requires a valid Google sign-in + our server still re-verifies the
// resulting ID token via requireAdmin() before returning any data.
app.get('/admin/config', (req, res) => {
  const projectId = process.env.FIREBASE_PROJECT_ID || '';
  res.json({
    apiKey: process.env.FIREBASE_WEB_API_KEY || '',
    projectId,
    authDomain: projectId ? projectId + '.firebaseapp.com' : '',
  });
});

// ─── /admin/api/* JSON endpoints (Firebase Auth + isAdmin gated) ──

// GET /admin/api/billing-config — which Razorpay ids this instance is
// actually running with.
//
// These live in Render's environment, not in the repository, so there is
// otherwise no way to see them: not from the code, not from a deploy log,
// and not from the app. A wrong or stale id fails silently — a test-mode
// plan in a live service, or a plan id left pointing at the old ₹49 plan
// after the ₹99 one was created — and the first evidence is a user who
// cannot subscribe, or one charged the wrong amount.
//
// Ids are not secrets; they identify a plan, they do not authorise
// anything. Admin-gated anyway, and no key or secret is reported here.
app.get('/admin/api/billing-config', async (req, res) => {
  if (!await requireAdmin(req, res)) return;

  const keyId = process.env.RAZORPAY_KEY_ID || '';
  res.json({
    // rzp_test_* vs rzp_live_* is the single most consequential thing to
    // be able to see, because the two dashboards look identical and ids
    // from one are silently rejected by the other.
    mode: keyId.startsWith('rzp_live') ? 'live'
      : keyId.startsWith('rzp_test') ? 'test'
      : keyId ? 'unknown' : 'not configured',
    keyIdPrefix: keyId ? `${keyId.slice(0, 12)}…` : null,
    plans: {
      pass: RAZORPAY_PLAN_PASS,
      trial: RAZORPAY_PLAN_TRIAL,
      standard: RAZORPAY_PLAN_STANDARD,
      premium: RAZORPAY_PLAN_PREMIUM,
    },
    offers: {
      // Empty means new Pass subscriptions bill the plan's own rate on
      // cycle one — no introductory discount is being applied.
      passIntro: RAZORPAY_OFFER_PASS_INTRO || null,
    },
    introPricingActive: !!RAZORPAY_OFFER_PASS_INTRO,
    secretConfigured: !!process.env.RAZORPAY_KEY_SECRET,
    webhookSecretConfigured: !!process.env.RAZORPAY_WEBHOOK_SECRET,
  });
});

// GET /admin/api/overview — counts, signups, subscription breakdown.
//
// Data-location notes (real Firestore paths used by the mobile app):
//   - Users:         users/{uid}                              (saveProfile)
//   - Feedback:      feedback/{auto}                          (top-level)
//   - AI reports:    ai_reports/{auto}                        (top-level)
//   - Subscriptions: users/{uid}/subscription/current         (SUBCOLLECTION,
//                    written by Razorpay webhook). There is no top-level
//                    `subscriptions` collection — must use collectionGroup.
//   - Signup time:   Firebase Auth metadata.creationTime — user docs
//                    don't have a stable `createdAt` field.
app.get('/admin/api/overview', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  if (!firestoreDb) return res.status(503).json({ error: 'firestore not configured' });
  // Heaviest endpoint on the dashboard: three count() aggregations plus
  // full collection-group scans of subscriptions and payments. Served
  // from memory for ADMIN_CACHE_TTL_MS so a page reload costs nothing.
  const _cachedOverview = await adminCacheGet(req, 'overview');
  if (_cachedOverview) return res.json(withCacheMeta(_cachedOverview.value, true, _cachedOverview));
  try {
    const [usersAgg, feedbackAgg, reportsAgg] = await Promise.all([
      firestoreDb.collection('users').count().get(),
      firestoreDb.collection('feedback').count().get(),
      firestoreDb.collection('ai_reports').count().get(),
    ]);

    // Total chat activity across all users (collection-group aggregate —
    // cheap, doesn't read the docs). `chatMessages` is user + AI bubbles;
    // `questionsAsked` is just the user-role messages (the real "how many
    // questions" number). The role-filtered count may need a one-time
    // collection-group index — if it errors we leave questionsAsked null
    // and surface the index hint, while chatMessages still works.
    let chatMessages = null, questionsAsked = null, chatIndexUrl = null;
    try {
      const msgAgg = await firestoreDb.collectionGroup('chats').count().get();
      chatMessages = msgAgg.data().count;
    } catch (e) {
      console.warn('[admin/overview] chat messages count failed:', e.message);
    }
    try {
      const qAgg = await firestoreDb.collectionGroup('chats')
        .where('role', '==', 'user').count().get();
      questionsAsked = qAgg.data().count;
    } catch (e) {
      const m = (e.message || '').match(/https:\/\/console\.firebase\.google\.com\S+/);
      if (m) chatIndexUrl = m[0];
      console.warn('[admin/overview] questions count failed:', e.message);
    }

    // Signups in last 7 / 30 days — page through Firebase Auth.
    // listUsers is cheap at this scale (51 users) and gives us the real
    // account creation time, not the profile-update timestamp.
    const now = Date.now();
    const SEVEN  = 7  * 24 * 60 * 60 * 1000;
    const THIRTY = 30 * 24 * 60 * 60 * 1000;
    let signups7 = 0, signups30 = 0;
    if (firebaseAdmin) {
      try {
        let nextPageToken = undefined;
        do {
          const page = await firebaseAdmin.auth().listUsers(1000, nextPageToken);
          for (const u of page.users) {
            const created = u.metadata && u.metadata.creationTime
              ? Date.parse(u.metadata.creationTime) : NaN;
            if (!isFinite(created)) continue;
            const age = now - created;
            if (age <= SEVEN)  signups7++;
            if (age <= THIRTY) signups30++;
          }
          nextPageToken = page.pageToken;
        } while (nextPageToken);
      } catch (e) {
        console.warn('[admin/overview] listUsers failed:', e.message);
        signups7 = null;
        signups30 = null;
      }
    }

    // Subscriptions breakdown — they live at users/{uid}/subscription/current,
    // so we use a collectionGroup query. Filter to docId == 'current' to
    // avoid grabbing any historical revisions.
    // 'trial' plan id is shared by TWO things: the legacy ₹99 free-trial
    // subscribers (recurring) and the new ₹49 one-time Starter Pass. They
    // are distinguished by d.isOneTime === true (only the pass has it).
    const byPlan = { weeklyPass: 0, starterPass: 0, trial: 0, standard: 0, premium: 0 };
    const byState = {
      trialing: 0, active: 0, cancelledPending: 0,
      paymentFailed: 0, expired: 0, paused: 0, other: 0,
    };
    // MRR (monthly recurring revenue) from ACTIVE subscriptions per tier.
    // Tiers: trial=₹199, standard=₹499, premium=₹999. (Legacy ₹49 one-time
    // passes are excluded — they're not recurring.)
    const mrr = { t199: 0, t499: 0, t999: 0 };
    const activeSubStates = new Set(['active', 'trialing', 'cancelledPending']);
    let subTotal = 0;
    try {
      // Shared with /admin/api/subscriptions — see loadSubscriptionRows.
      const subRows = await loadSubscriptionRows(req);
      subRows.forEach(({ data: d }) => {
        subTotal++;
        const planRaw = String(d.plan || d.planId || '').toLowerCase();
        const isPremium  = planRaw.includes('premium');
        const isStandard = planRaw.includes('standard');
        const isTrial    = planRaw.includes('trial');
        // ₹49 one-time Starter Pass vs legacy ₹99 recurring trial.
        const isPass     = isTrial && d.isOneTime === true;
        const isWeeklyPass = planRaw === 'pass';   // ₹49/week front-door
        if (isWeeklyPass) byPlan.weeklyPass++;
        else if (isPremium) byPlan.premium++;
        else if (isStandard) byPlan.standard++;
        else if (isPass) byPlan.starterPass++;
        else if (isTrial) byPlan.trial++;   // legacy ₹99 trial
        else if (byPlan[planRaw] !== undefined) byPlan[planRaw]++;

        // Webhook (syncSubscriptionToFirestore) writes `state` not `status`.
        // Old code looked for d.status which never matched -> empty stats.
        const state = String(d.state || d.status || 'other');
        if (byState[state] !== undefined) byState[state]++;
        else byState.other++;

        // MRR — count active recurring subs per tier (skip one-time passes).
        if (activeSubStates.has(state) && !isPass) {
          if (isPremium) mrr.t999++;        // premium plan = ₹999
          else if (isStandard) mrr.t499++;  // standard plan = ₹499
          else if (isTrial) mrr.t199++;     // trial plan = ₹199
        }
      });
    } catch (e) {
      console.warn('[admin/overview] subscriptions query failed:', e.message);
    }

    // ── Retention / upsell from REAL Razorpay payment history ──
    // Payments live at users/{uid}/payments/{paymentId} with { plan, status }.
    // These are genuine charges — independent of any SDK/ad events, so they
    // can't be polluted by test/ad events.
    //   • entryBuyers   = bought the ₹199 entry tier
    //   • resubscribed  = bought the ₹199 tier 2+ times
    //   • upgradedTo499 = ₹199 buyer who also bought ₹499
    //   • upgradedTo999 = ₹199 buyer who also bought ₹999
    const retention = {
      entryBuyers: 0, resubscribed: 0, upgradedTo499: 0, upgradedTo999: 0,
    };

    // EARNINGS — real money in, summed from the same payments snapshot.
    //
    // Day boundaries are IST, not the container's clock: Render runs UTC, so
    // a naive "today" would start at 05:30 IST and silently drop the first
    // five and a half hours of every day's takings. IST is a fixed +05:30
    // with no DST, so the offset can be pinned literally.
    //
    // SCOPE — read this before trusting the number: payment docs are written
    // client-side by the app on successful checkout (FirestoreService
    // .savePaymentRecord). Recurring RENEWALS are charged by Razorpay and
    // synced by the server webhook, which does not write a payment doc. So
    // this is NEW purchases, not total revenue. Renewals are invisible here
    // for the same reason they are invisible to Google and Meta bidding.
    const istDayStartMs = (daysAgo) => {
      const istToday = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
      return Date.parse(istToday + 'T00:00:00+05:30') - daysAgo * 86400000;
    };
    const todayStart = istDayStartMs(0);
    const week7Start = istDayStartMs(6); // today + the 6 days before it
    const earnings = {
      todayInr: 0, todayCount: 0,
      last7Inr: 0, last7Count: 0,
      currency: 'INR',
      note: 'New purchases only — renewals are not recorded client-side.',
    };

    try {
      const paySnap = await firestoreDb.collectionGroup('payments').get();
      const byUser = new Map(); // uid -> { trial, standard, premium }
      paySnap.forEach(doc => {
        const d = doc.data() || {};
        if (d.status && d.status !== 'success') return;

        // Earnings roll-up. amountPaise is the authoritative figure — it is
        // what Razorpay actually charged, so it stays correct across every
        // past price change (₹79 → ₹49, and the Apr/Jul tier revisions)
        // without this code needing to know any prices at all.
        const paise = Number(d.amountPaise);
        const ts = d.timestamp && typeof d.timestamp.toDate === 'function'
          ? d.timestamp.toDate().getTime() : null;
        if (Number.isFinite(paise) && paise > 0 && ts !== null) {
          if (ts >= week7Start) { earnings.last7Inr += paise; earnings.last7Count++; }
          if (ts >= todayStart) { earnings.todayInr += paise; earnings.todayCount++; }
        }
        const uid = doc.ref.parent && doc.ref.parent.parent
          ? doc.ref.parent.parent.id : null;
        if (!uid) return;
        const plan = String(d.plan || '').toLowerCase();
        if (!byUser.has(uid)) byUser.set(uid, { trial: 0, standard: 0, premium: 0 });
        const u = byUser.get(uid);
        if (plan.includes('premium')) u.premium++;
        else if (plan.includes('standard')) u.standard++;
        else if (plan.includes('trial')) u.trial++;
      });
      byUser.forEach(u => {
        if (u.trial >= 1) retention.entryBuyers++;
        if (u.trial >= 2) retention.resubscribed++;
        if (u.trial >= 1 && u.standard >= 1) retention.upgradedTo499++;
        if (u.trial >= 1 && u.premium >= 1) retention.upgradedTo999++;
      });
      // paise → rupees, once, at the end (avoids float drift while summing).
      earnings.todayInr = Math.round(earnings.todayInr / 100);
      earnings.last7Inr = Math.round(earnings.last7Inr / 100);
    } catch (e) {
      console.warn('[admin/overview] payments query failed:', e.message);
    }

    res.json(withCacheMeta(await adminCacheSet('overview', {
      counts: {
        users: usersAgg.data().count,
        feedback: feedbackAgg.data().count,
        aiReports: reportsAgg.data().count,
        signups7Days: signups7,
        signups30Days: signups30,
        chatMessages,
        questionsAsked,
        chatIndexUrl,
      },
      subscriptions: {
        total: subTotal,
        byPlan,
        byState,
        mrr: {
          ...mrr,
          monthlyInr: mrr.t199 * 199 + mrr.t499 * 499 + mrr.t999 * 999,
        },
        retention,
        earnings,
      },
    }), false));
  } catch (e) {
    console.error('[admin/overview]', e);
    // Same index-link recovery as /admin/api/chats/{recent,top-users}.
    // Without it a missing collection-group index surfaces here as a bare
    // message with no way to act on it, which is what made the dashboard's
    // 500 look unexplainable rather than one-click fixable.
    const urlMatch = (e.message || '').match(/https:\/\/console\.firebase\.google\.com\S+/);
    res.status(500).json({
      error: e.message,
      indexUrl: urlMatch ? urlMatch[0] : null,
      hint: urlMatch
        ? 'Firestore needs a one-time collection-group index. Click "Create index" then retry in ~1 min.'
        : undefined,
    });
  }
});

// GET /admin/api/link-stats — bio/social link tap analytics.
// Reads the per-day link_stats/{YYYY-MM-DD} docs written by /get and
// returns daily rows + grand totals broken down by platform and source.
app.get('/admin/api/link-stats', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  if (!firestoreDb) return res.status(503).json({ error: 'firestore not configured' });
  // One document per day, so this scan grows forever. Cached by window.
  const _linkDays = Math.min(parseInt(req.query.days, 10) || 30, 365);
  const _cached = await adminCacheGet(req, `link-stats:${_linkDays}`);
  if (_cached) return res.json(withCacheMeta(_cached.value, true, _cached));
  try {
    const days = _linkDays;
    const snap = await firestoreDb.collection('link_stats').get();

    const rows = [];
    const totals = {
      total: 0, installs: 0,
      platforms: {}, sources: {},
      installSources: {}, installMediums: {},
    };
    snap.forEach((doc) => {
      const d = doc.data() || {};
      const row = {
        date: doc.id,
        total: d.total || 0,
        installs: d.installTotal || 0,
        platforms: {},
        sources: {},
        installSources: {},
      };
      for (const [k, v] of Object.entries(d)) {
        if (typeof v !== 'number') continue;
        // Checked before 'src_' would be reached anyway (these keys start
        // with 'install_'), but kept first so the intent is obvious.
        if (k.startsWith('install_src_')) {
          const s2 = k.slice('install_src_'.length);
          row.installSources[s2] = v;
          totals.installSources[s2] = (totals.installSources[s2] || 0) + v;
        } else if (k.startsWith('install_medium_')) {
          const m = k.slice('install_medium_'.length);
          totals.installMediums[m] = (totals.installMediums[m] || 0) + v;
        } else if (k.startsWith('platform_')) {
          const p = k.slice('platform_'.length);
          row.platforms[p] = v;
          totals.platforms[p] = (totals.platforms[p] || 0) + v;
        } else if (k.startsWith('src_')) {
          const s = k.slice('src_'.length);
          row.sources[s] = v;
          totals.sources[s] = (totals.sources[s] || 0) + v;
        }
      }
      totals.total += row.total;
      totals.installs += row.installs;
      rows.push(row);
    });

    // Newest first, capped to the requested window.
    rows.sort((a, b) => (a.date < b.date ? 1 : -1));
    res.json(withCacheMeta(await adminCacheSet(`link-stats:${_linkDays}`,
      { days: rows.slice(0, days), totals }), false));
  } catch (e) {
    console.error('[admin/link-stats]', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /admin/api/reports?limit=100 — recent AI reports (newest first).
app.get('/admin/api/reports', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  if (!firestoreDb) return res.json({ items: [] });
  const limit = Math.min(parseInt(req.query.limit || '50', 10), 200);
  try {
    const snap = await firestoreDb.collection('ai_reports')
      .orderBy('timestamp', 'desc').limit(limit).get();
    const items = snap.docs.map(d => {
      const v = d.data();
      return {
        id: d.id,
        ...v,
        timestamp: v.timestamp && v.timestamp.toDate
          ? v.timestamp.toDate().toISOString() : null,
        reviewedAt: v.reviewedAt && v.reviewedAt.toDate
          ? v.reviewedAt.toDate().toISOString() : null,
      };
    });
    res.json({ items });
  } catch (e) {
    console.error('[admin/reports]', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /admin/api/reports/:id/reviewed — mark a report as reviewed.
app.post('/admin/api/reports/:id/reviewed', async (req, res) => {
  const auth = await requireAdmin(req, res);
  if (!auth) return;
  if (!firestoreDb) return res.status(503).json({ error: 'firestore not configured' });
  try {
    await firestoreDb.collection('ai_reports').doc(req.params.id).set({
      reviewed: true,
      reviewedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
      reviewedBy: auth.email,
    }, { merge: true });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /admin/api/reports/:id — permanently delete a report.
app.delete('/admin/api/reports/:id', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  if (!firestoreDb) return res.status(503).json({ error: 'firestore not configured' });
  try {
    await firestoreDb.collection('ai_reports').doc(req.params.id).delete();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /admin/api/feedback?limit=100 — recent feedback (newest first).
app.get('/admin/api/feedback', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  if (!firestoreDb) return res.json({ items: [] });
  const limit = Math.min(parseInt(req.query.limit || '50', 10), 200);
  try {
    const snap = await firestoreDb.collection('feedback')
      .orderBy('timestamp', 'desc').limit(limit).get();
    const items = snap.docs.map(d => {
      const v = d.data();
      return {
        id: d.id,
        ...v,
        timestamp: v.timestamp && v.timestamp.toDate
          ? v.timestamp.toDate().toISOString() : null,
      };
    });
    res.json({ items });
  } catch (e) {
    console.error('[admin/feedback]', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /admin/api/chats/recent?limit=200 — global feed of most recent
// chat messages across all users. Uses collectionGroup('chats') to
// span every users/{uid}/chats subcollection. First call will fail with
// a Firestore index URL — click it once, wait ~1 min, retry.
//
// Also opportunistically scans legacy top-level collections
// ('conversations', 'messages') for older chat data written before the
// users/{uid}/chats layout existed. Anything found is merged in by
// timestamp. Missing collections are silently skipped.
app.get('/admin/api/chats/recent', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  if (!firestoreDb) return res.json({ items: [] });
  if (!firebaseAdmin) return res.status(503).json({ error: 'firebase-admin not configured' });
  const limit = Math.min(parseInt(req.query.limit || '200', 10), 500);
  // Up to `limit` docs plus the same again for each legacy collection —
  // ~2000 reads on a default load. Cached per limit.
  const _cached = await adminCacheGet(req, `chats-recent:${limit}`);
  if (_cached) return res.json(withCacheMeta(_cached.value, true, _cached));
  try {
    const snap = await firestoreDb.collectionGroup('chats')
      .orderBy('timestamp', 'desc').limit(limit).get();
    const rows = snap.docs.map((d) => {
      const data = d.data() || {};
      const ts = data.timestamp;
      // parent of doc = chats collection, parent of that = users/{uid}
      const uid = d.ref.parent.parent ? d.ref.parent.parent.id : null;
      return {
        id: d.id,
        uid,
        source: 'firestore',
        text: data.text || data.message || data.question || data.answer || '',
        role: data.role || 'user',
        timestamp: ts && typeof ts.toDate === 'function'
          ? ts.toDate().toISOString() : (typeof ts === 'string' ? ts : null),
      };
    });

    // Probe legacy top-level collections. Each is wrapped in try/catch so
    // a non-existent collection or missing index just yields nothing.
    for (const legacyName of ['conversations', 'messages', 'chatHistory']) {
      try {
        const ls = await firestoreDb.collection(legacyName)
          .orderBy('timestamp', 'desc').limit(limit).get();
        for (const d of ls.docs) {
          const data = d.data() || {};
          const ts = data.timestamp || data.createdAt;
          rows.push({
            id: legacyName + '/' + d.id,
            uid: data.uid || null,
            source: 'legacy:' + legacyName,
            text: data.text || data.message || data.question || data.answer || JSON.stringify(data).slice(0, 500),
            role: data.role || 'user',
            timestamp: ts && typeof ts.toDate === 'function'
              ? ts.toDate().toISOString() : (typeof ts === 'string' ? ts : null),
          });
        }
      } catch (_) { /* collection or index doesn't exist — skip */ }
    }

    // Sort merged set newest-first, cap at limit.
    rows.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
    rows.splice(limit);

    // Batch-resolve emails for the distinct uids (max 100 per call).
    const uids = [...new Set(rows.map(r => r.uid).filter(Boolean))];
    const emailMap = {};
    for (let i = 0; i < uids.length; i += 100) {
      const chunk = uids.slice(i, i + 100).map(uid => ({ uid }));
      try {
        const result = await firebaseAdmin.auth().getUsers(chunk);
        for (const u of result.users) {
          emailMap[u.uid] = u.email || u.phoneNumber || null;
        }
      } catch (_) { /* ignore individual chunk failures */ }
    }
    for (const r of rows) r.email = emailMap[r.uid] || null;

    res.json(withCacheMeta(await adminCacheSet(`chats-recent:${limit}`, { items: rows }), false));
  } catch (e) {
    console.error('[admin/chats/recent]', e);
    const urlMatch = (e.message || '').match(/https:\/\/console\.firebase\.google\.com\S+/);
    res.status(500).json({
      error: e.message,
      indexUrl: urlMatch ? urlMatch[0] : null,
      hint: urlMatch
        ? 'Firestore needs a one-time collection-group index. Click "Create index" then retry in ~1 min.'
        : undefined,
    });
  }
});

// GET /admin/api/chats/top-users?days=7&limit=20 — most active chatters
// in the last N days. Counts messages per uid via collectionGroup query.
app.get('/admin/api/chats/top-users', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  if (!firestoreDb) return res.json({ items: [] });
  if (!firebaseAdmin) return res.status(503).json({ error: 'firebase-admin not configured' });
  const days = Math.min(Math.max(parseInt(req.query.days || '7', 10), 1), 90);
  const limit = Math.min(parseInt(req.query.limit || '20', 10), 100);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  // The single most expensive query on the dashboard — it pulls up to
  // 5000 chat documents to aggregate per-user counts. Cached hard.
  const _cached = await adminCacheGet(req, `top-users:${days}:${limit}`);
  if (_cached) return res.json(withCacheMeta(_cached.value, true, _cached));
  try {
    // Pull up to 5000 recent chats and aggregate. For larger scale we'd
    // switch to a daily-rollup doc; for now this is plenty.
    const snap = await firestoreDb.collectionGroup('chats')
      .where('timestamp', '>=', since)
      .orderBy('timestamp', 'desc')
      .limit(5000)
      .get();

    const counts = new Map(); // uid -> { total, user, ai, last }
    for (const d of snap.docs) {
      const uid = d.ref.parent.parent ? d.ref.parent.parent.id : null;
      if (!uid) continue;
      const data = d.data() || {};
      const role = data.role || 'user';
      const ts = data.timestamp && data.timestamp.toDate
        ? data.timestamp.toDate() : null;
      const c = counts.get(uid) || { uid, total: 0, user: 0, ai: 0, last: null };
      c.total += 1;
      if (role === 'user') c.user += 1; else c.ai += 1;
      if (ts && (!c.last || ts > c.last)) c.last = ts;
      counts.set(uid, c);
    }

    const ranked = [...counts.values()]
      .sort((a, b) => b.total - a.total)
      .slice(0, limit);

    // Resolve emails for these uids.
    const emailMap = {};
    for (let i = 0; i < ranked.length; i += 100) {
      const chunk = ranked.slice(i, i + 100).map(r => ({ uid: r.uid }));
      try {
        const result = await firebaseAdmin.auth().getUsers(chunk);
        for (const u of result.users) {
          emailMap[u.uid] = {
            email: u.email || null,
            displayName: u.displayName || null,
            phoneNumber: u.phoneNumber || null,
          };
        }
      } catch (_) {}
    }

    const items = ranked.map(r => ({
      uid: r.uid,
      total: r.total,
      user: r.user,
      ai: r.ai,
      lastAt: r.last ? r.last.toISOString() : null,
      email: emailMap[r.uid] ? emailMap[r.uid].email : null,
      displayName: emailMap[r.uid] ? emailMap[r.uid].displayName : null,
      phoneNumber: emailMap[r.uid] ? emailMap[r.uid].phoneNumber : null,
    }));

    res.json(withCacheMeta(await adminCacheSet(`top-users:${days}:${limit}`, { days, items }), false));
  } catch (e) {
    console.error('[admin/chats/top-users]', e);
    const urlMatch = (e.message || '').match(/https:\/\/console\.firebase\.google\.com\S+/);
    res.status(500).json({
      error: e.message,
      indexUrl: urlMatch ? urlMatch[0] : null,
      hint: urlMatch
        ? 'Firestore needs a one-time collection-group index. Click "Create index" then retry in ~1 min.'
        : undefined,
    });
  }
});

// GET /admin/api/signups?limit=500 — full list of every signed-up user
// from Firebase Auth, newest first. Includes email, provider, creation
// time. Page-walks listUsers; fine at current scale (<5k users).
app.get('/admin/api/signups', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  if (!firebaseAdmin) return res.status(503).json({ error: 'firebase-admin not configured' });
  const limit = Math.min(parseInt(req.query.limit || '500', 10), 2000);
  try {
    const all = [];
    let nextPageToken = undefined;
    do {
      const page = await firebaseAdmin.auth().listUsers(1000, nextPageToken);
      for (const u of page.users) {
        const providers = (u.providerData || []).map(p => p.providerId);
        all.push({
          uid: u.uid,
          email: u.email || null,
          displayName: u.displayName || null,
          phoneNumber: u.phoneNumber || null,
          provider: providers.includes('google.com') ? 'google'
            : providers.includes('phone') || u.phoneNumber ? 'phone'
            : providers.includes('password') ? 'email'
            : (providers[0] || 'anonymous'),
          createdAt: u.metadata && u.metadata.creationTime ? new Date(u.metadata.creationTime).toISOString() : null,
          lastSignInAt: u.metadata && u.metadata.lastSignInTime ? new Date(u.metadata.lastSignInTime).toISOString() : null,
          disabled: !!u.disabled,
        });
      }
      nextPageToken = page.pageToken;
    } while (nextPageToken && all.length < limit);

    all.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    res.json({ total: all.length, items: all.slice(0, limit) });
  } catch (e) {
    console.error('[admin/signups]', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /admin/api/subscriptions?limit=500 — every subscription doc the
// Razorpay webhook has written, regardless of current status. Reads
// users/{uid}/subscription/current via collectionGroup. Includes
// cancelled / expired / paused so the full lifecycle is visible.
app.get('/admin/api/subscriptions', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  if (!firestoreDb) return res.status(503).json({ error: 'firestore not configured' });
  if (!firebaseAdmin) return res.status(503).json({ error: 'firebase-admin not configured' });
  const limit = Math.min(parseInt(req.query.limit || '500', 10), 2000);
  // Full collection-group scan of every subscription doc — and overview
  // scans the same collection again, so an uncached dashboard session
  // pays for it twice.
  const _cached = await adminCacheGet(req, `subscriptions:${limit}`);
  if (_cached) return res.json(withCacheMeta(_cached.value, true, _cached));
  try {
    // Shared with /admin/api/overview — see loadSubscriptionRows. Rows
    // arrive with timestamps already flattened to ISO strings, which toIso
    // passes through unchanged.
    const subRows = await loadSubscriptionRows(req);
    const rows = [];
    const toIso = (v) => v && typeof v.toDate === 'function'
      ? v.toDate().toISOString() : (typeof v === 'string' ? v : null);

    for (const { uid, data: d } of subRows) {
      rows.push({
        uid,
        plan: d.plan || d.planId || null,
        // True only for the ₹49 one-time Starter Pass (distinguishes it from
        // legacy ₹99 'trial' subscribers, which share the same plan id).
        isOneTime: d.isOneTime === true,
        // The webhook writes the canonical lifecycle field `state`
        // (trialing/active/cancelledPending/expired). Older docs may
        // have `status`. Prefer state, fall back to status.
        status: d.state || d.status || 'unknown',
        razorpaySubscriptionId: d.razorpaySubscriptionId || null,
        trialEndsAt: toIso(d.trialEndsAt),
        currentPeriodEndsAt: toIso(d.currentPeriodEndsAt),
        // When they subscribed: activatedAt (written on
        // subscription.authenticated/activated), falling back to createdAt.
        subscribedAt: toIso(d.activatedAt) || toIso(d.createdAt),
        cancelledAt: toIso(d.cancelledAt),
        updatedAt: toIso(d.updatedAt),
        createdAt: toIso(d.createdAt),
      });
    }

    // Resolve emails for these uids — single getUsers call per 100.
    const uids = [...new Set(rows.map(r => r.uid))];
    const emailMap = {};
    for (let i = 0; i < uids.length; i += 100) {
      const chunk = uids.slice(i, i + 100).map(uid => ({ uid }));
      try {
        const result = await firebaseAdmin.auth().getUsers(chunk);
        for (const u of result.users) {
          emailMap[u.uid] = u.email || u.phoneNumber || null;
        }
      } catch (_) {}
    }
    for (const r of rows) r.email = emailMap[r.uid] || null;

    // Order: most recently subscribed first (newest sign-ups on top).
    rows.sort((a, b) => {
      const ta = a.subscribedAt || a.updatedAt || '';
      const tb = b.subscribedAt || b.updatedAt || '';
      return tb.localeCompare(ta);
    });

    const summary = {
      total: rows.length,
      active: 0, trialing: 0, cancelledPending: 0, expired: 0,
      paused: 0, halted: 0, paymentFailed: 0, other: 0,
    };
    for (const r of rows) {
      if (summary[r.status] !== undefined) summary[r.status]++;
      else summary.other++;
    }

    // ── PER-SOURCE FUNNEL ─────────────────────────────────
    // The point of install attribution: what a creator is actually worth.
    // Taps and installs are already visible (link_stats and Play Console);
    // this is the half that was missing - how many of a source's signups
    // became paying subscribers.
    //
    // `attribution.source` is stamped on the user doc at signup by the app,
    // for organic users too, so the rate has a denominator. Users predating
    // that build have no field and fall into 'unknown' rather than being
    // silently counted as organic - those are two different things and
    // merging them would flatter every creator.
    const bySource = {};
    try {
      // Cached full scan — see loadUserAttribution for why it stays a full
      // scan rather than a limited one.
      const attrMap = await loadUserAttribution(req);
      const sourceOf = new Map();
      const attrOf = new Map();   // uid -> { source, medium } for the row badge
      for (const uid of Object.keys(attrMap)) {
        const a = attrMap[uid] || {};
        attrOf.set(uid, { source: a.source || null, medium: a.medium || null });
        sourceOf.set(uid, a.source ? a.source : 'unknown');
        const s = sourceOf.get(uid);
        bySource[s] = bySource[s] || { signups: 0, subscribers: 0, active: 0 };
        bySource[s].signups++;
      }
      const alive = new Set(['active', 'trialing', 'paused']);
      for (const r of rows) {
        const s = sourceOf.get(r.uid) || 'unknown';
        bySource[s] = bySource[s] || { signups: 0, subscribers: 0, active: 0 };
        bySource[s].subscribers++;
        if (alive.has(r.status)) bySource[s].active++;

        // Per-row attribution, so one subscriber can be read as paid or not
        // without cross-referencing the funnel table above.
        const at = attrOf.get(r.uid) || {};
        r.source = at.source || null;
        r.medium = at.medium || null;
        r.channel = channelOf(at.source, at.medium);
      }
      for (const s of Object.keys(bySource)) {
        const b = bySource[s];
        b.conversionPct = b.signups
          ? Math.round((b.subscribers / b.signups) * 1000) / 10
          : 0;
      }
    } catch (e) {
      console.warn('[admin/subscriptions] bySource failed:', e.message);
    }

    res.json(withCacheMeta(await adminCacheSet(`subscriptions:${limit}`,
      { summary, bySource, items: rows.slice(0, limit) }), false));
  } catch (e) {
    console.error('[admin/subscriptions]', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /admin/api/chats/legacy-memory — surface the in-memory
// conversationStore (the old /admin/legacy data). This is RAM-only on
// Render — it resets on every deploy and is capped at MAX_CONVERSATION_USERS.
// Useful for spotting recent anonymous chatters who don't have a Firestore uid.
app.get('/admin/api/chats/legacy-memory', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  try {
    const sessions = Array.from(conversationStore.entries())
      .map(([key, data]) => ({
        key,
        userName: data.userName || 'Anonymous',
        place: data.place || '',
        birthDate: data.birthDate || '',
        birthTime: data.birthTime || '',
        totalQuestions: data.totalQuestions || 0,
        messageCount: (data.messages || []).length,
        firstSeen: data.firstSeen ? data.firstSeen.toISOString() : null,
        lastSeen: data.lastSeen ? data.lastSeen.toISOString() : null,
        messages: (data.messages || []).map((m) => ({
          role: m.role,
          text: m.text,
          timestamp: m.timestamp ? m.timestamp.toISOString() : null,
        })),
      }))
      .sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || ''));

    res.json({
      capacity: MAX_CONVERSATION_USERS,
      sessions,
      note: 'In-memory only — resets on every Render deploy.',
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /admin/api/user/lookup?email= OR ?uid= — fetch a user with their
// subscription + usage stats. Falls through Firebase Auth so accounts
// that haven't created a Firestore profile yet are still findable.
app.get('/admin/api/user/lookup', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  if (!firestoreDb) return res.status(503).json({ error: 'firestore not configured' });
  if (!firebaseAdmin) return res.status(503).json({ error: 'firebase-admin not configured' });
  try {
    let user = null;
    if (req.query.uid) {
      const uid = String(req.query.uid).trim();
      const doc = await firestoreDb.collection('users').doc(uid).get();
      let authUser = null;
      try { authUser = await firebaseAdmin.auth().getUser(uid); } catch (_) {}
      if (doc.exists || authUser) {
        user = {
          uid,
          email: authUser ? authUser.email : (doc.data() || {}).email,
          displayName: authUser ? authUser.displayName : null,
          phoneNumber: authUser ? authUser.phoneNumber : null,
          ...(doc.exists ? doc.data() : {}),
        };
      }
    } else if (req.query.email) {
      const email = String(req.query.email).trim().toLowerCase();
      try {
        const authUser = await firebaseAdmin.auth().getUserByEmail(email);
        const doc = await firestoreDb.collection('users').doc(authUser.uid).get();
        user = {
          uid: authUser.uid,
          email: authUser.email,
          displayName: authUser.displayName,
          phoneNumber: authUser.phoneNumber,
          ...(doc.exists ? doc.data() : {}),
        };
      } catch (_) { /* not found */ }
    }
    if (!user) return res.status(404).json({ error: 'not found' });

    // Enrich with subscription + usage (best-effort).
    const [subDoc, usageDoc] = await Promise.all([
      firestoreDb.doc('users/' + user.uid + '/subscription/current')
        .get().catch(() => null),
      firestoreDb.doc('usage/' + user.uid).get().catch(() => null),
    ]);
    user.subscription = subDoc && subDoc.exists ? subDoc.data() : null;
    user.usage = usageDoc && usageDoc.exists ? usageDoc.data() : null;

    // Convert any Firestore Timestamps in subscription so the JSON is
    // serialisable on the wire.
    if (user.subscription) {
      for (const k of Object.keys(user.subscription)) {
        const v = user.subscription[k];
        if (v && typeof v === 'object' && typeof v.toDate === 'function') {
          user.subscription[k] = v.toDate().toISOString();
        }
      }
    }

    res.json(user);
  } catch (e) {
    console.error('[admin/user/lookup]', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /admin/api/user/:uid/chats?limit=200 — recent chat messages for a
// given user, newest first. Chats are stored at users/{uid}/chats by the
// mobile app (FirestoreService.saveChatMessage).
app.get('/admin/api/user/:uid/chats', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  if (!firestoreDb) return res.status(503).json({ error: 'firestore not configured' });
  const limit = Math.min(parseInt(req.query.limit, 10) || 200, 500);
  try {
    const snap = await firestoreDb
      .collection('users')
      .doc(req.params.uid)
      .collection('chats')
      .orderBy('timestamp', 'desc')
      .limit(limit)
      .get();
    const items = snap.docs.map((d) => {
      const data = d.data() || {};
      const ts = data.timestamp;
      return {
        id: d.id,
        text: data.text || '',
        role: data.role || 'user',
        timestamp: ts && typeof ts.toDate === 'function'
          ? ts.toDate().toISOString()
          : (typeof ts === 'string' ? ts : null),
      };
    });
    res.json({ items });
  } catch (e) {
    console.error('[admin/user/chats]', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /admin/api/user/:uid/premium  body: { isPremium: bool, plan?: 'standard'|'premium' }
// Grants or revokes premium for a user. Writes to TWO places:
//
//   1. users/{uid}                                   (admin audit trail)
//        - isPremium, premiumGrantedBy/At, premiumRevokedBy/At
//
//   2. users/{uid}/subscription/current              (what the APP reads)
//        - state, plan, source, currentPeriodEndsAt, updatedAt
//        - This is the doc the Razorpay webhook writes to and the
//          mobile app reads via FirestoreService.loadCurrentSubscription
//          and subscriptionStream. Without writing here, the app would
//          stay on free tier even after the admin granted premium.
//
// On grant: state='active', plan=req.body.plan ?? 'premium', source=
// 'admin-grant', currentPeriodEndsAt = 1 year from now (a sensible
// far-future expiry so the app's isActive check passes indefinitely
// without being literally "forever").
//
// On revoke: writes state='cancelled', cancelledAt=now to the
// subscription doc so the app's gating flips immediately.
app.post('/admin/api/user/:uid/premium', async (req, res) => {
  const auth = await requireAdmin(req, res);
  if (!auth) return;
  if (!firestoreDb) return res.status(503).json({ error: 'firestore not configured' });
  const isPremium = !!(req.body && req.body.isPremium);
  const requestedPlan = (req.body && req.body.plan) || 'premium';
  const now = firebaseAdmin.firestore.FieldValue.serverTimestamp();
  try {
    // 1. User doc — audit trail
    await firestoreDb.collection('users').doc(req.params.uid).set({
      isPremium,
      premiumGrantedBy: isPremium ? auth.email : null,
      premiumGrantedAt: isPremium ? now : null,
      premiumRevokedBy: isPremium ? null : auth.email,
      premiumRevokedAt: isPremium ? null : now,
    }, { merge: true });

    // 2. Subscription doc — what the app actually reads
    const subRef = firestoreDb
      .doc(`users/${req.params.uid}/subscription/current`);
    if (isPremium) {
      // Far-future expiry (1 year). The app treats this as 'active'
      // for the whole period. Admin can revoke at any time.
      const expiresAt = new Date();
      expiresAt.setFullYear(expiresAt.getFullYear() + 1);
      await subRef.set({
        plan: requestedPlan,
        state: 'active',
        source: 'admin-grant',
        grantedBy: auth.email,
        currentPeriodEndsAt:
          firebaseAdmin.firestore.Timestamp.fromDate(expiresAt),
        updatedAt: now,
      }, { merge: true });
    } else {
      // Revoke — flip to cancelled + zero out the period end so the
      // app's isActive check stops returning true on next stream tick.
      await subRef.set({
        state: 'cancelled',
        cancelledAt: now,
        cancelledBy: auth.email,
        currentPeriodEndsAt:
          firebaseAdmin.firestore.Timestamp.fromDate(new Date(0)),
        updatedAt: now,
      }, { merge: true });
    }

    res.json({ ok: true, isPremium, plan: isPremium ? requestedPlan : null });
  } catch (e) {
    console.error('[admin/user/premium]', e);
    res.status(500).json({ error: e.message });
  }
});

// =========================================
// BOOK INGESTION (in-process, admin-triggered)
// =========================================
//
// POST /admin/api/ingest-book   body: { book, txtPath, mapPath }
// GET  /admin/api/ingest-status
// GET  /admin/api/download/knowledge-base
//
// Designed to be safe on a live Render service:
//   - background job (HTTP returns 202 immediately)
//   - serial embed requests (no parallel fan-out)
//   - setImmediate yields between batches so /chat stays responsive
//   - 100ms inter-request delay = 10 req/sec (well under text-
//     embedding-004's 1500 req/min free-tier limit)
//   - in-memory KB reloaded on completion (no Render restart needed)
//   - Render's ephemeral disk resets on next deploy — admin downloads
//     the resulting knowledge_base.json via /download endpoint and
//     commits it to git for permanence.

app.post('/admin/api/ingest-book', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const { book, txtPath, mapPath } = req.body || {};
  if (!book || !txtPath || !mapPath) {
    return res.status(400).json({ error: 'Missing book / txtPath / mapPath' });
  }
  // Allow paths relative to the project root for safety.
  const fs = require('fs');
  const path = require('path');
  const txt = path.resolve(__dirname, txtPath);
  const map = path.resolve(__dirname, mapPath);
  if (!txt.startsWith(__dirname) || !map.startsWith(__dirname)) {
    return res.status(400).json({ error: 'Paths must be inside the project root' });
  }
  if (!fs.existsSync(txt) || !fs.existsSync(map)) {
    return res.status(404).json({ error: 'Text or map file not found in repo' });
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return res.status(503).json({ error: 'GEMINI_API_KEY not configured on server' });

  try {
    const { startIngestion } = require('./lib/ingest-runner');
    const job = await startIngestion({
      book, txtPath: txt, mapPath: map, apiKey,
      reloadKB: () => reloadKnowledgeBase(),
    });
    res.status(202).json({
      message: 'Ingestion started in background',
      job,
      poll: '/admin/api/ingest-status',
    });
  } catch (e) {
    res.status(409).json({ error: e.message });
  }
});

app.get('/admin/api/ingest-status', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const { getCurrentJob, loadState } = require('./lib/ingest-runner');
  const live = getCurrentJob();
  if (live) return res.json(live);
  const persisted = loadState();
  if (persisted) return res.json(persisted);
  return res.json({ status: 'idle' });
});

// Download the current knowledge_base.json so admin can commit the
// updated corpus to git (Render disk is ephemeral; without committing
// the ingested chunks vanish on next deploy).
// =========================================
// VALIDATION (admin) — Phase 4
// =========================================
// Runs the rule engine against the celebrity validation set and
// returns the accuracy report. Sync (returns in ~2 sec on full set).

app.get('/admin/api/validation/run', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  try {
    const { runValidation } = require('./lib/validation/runner');
    const report = runValidation();
    res.json(report);
  } catch (e) {
    console.error('[validation]', e);
    res.status(500).json({ error: e.message, stack: e.stack });
  }
});

app.get('/admin/api/download/knowledge-base', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const fs = require('fs');
  const path = require('path');
  const file = path.join(__dirname, 'knowledge_base.json');
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'KB not found' });
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition',
    `attachment; filename="knowledge_base_${new Date().toISOString().slice(0, 10)}.json"`);
  fs.createReadStream(file).pipe(res);
});

// ─── Legacy HTML conversation viewer (ADMIN_KEY) ────────────────────
// Old conversation viewer, kept available at /admin/legacy?key=... so
// the in-memory chat browser is still reachable while we migrate. The
// new dashboard owns /admin now.

// GET /admin/legacy?key=SECRET — view all conversations (legacy)
app.get('/admin/legacy', (req, res) => {
  if (req.query.key !== ADMIN_KEY || ADMIN_KEY === 'vedastro2024') {
    return res.status(403).send('<h1 style="color:#fff;background:#1a1a2e;margin:0;padding:40vh 0;text-align:center;height:100vh;font-family:sans-serif">Access Denied — set ADMIN_KEY env var to a strong value</h1>');
  }

  // Build user list sorted by last active
  const users = Array.from(conversationStore.entries())
    .map(([key, data]) => ({ key, ...data }))
    .sort((a, b) => b.lastSeen - a.lastSeen);

  const totalMessages = users.reduce((sum, u) => sum + u.messages.length, 0);
  const totalUsers = users.length;

  // Selected user
  const selectedKey = req.query.user || null;
  const selectedUser = selectedKey ? conversationStore.get(selectedKey) : null;

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function timeAgo(date) {
    const diff = Date.now() - new Date(date).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    return `${days}d ago`;
  }

  // Build conversation HTML for selected user
  let conversationHtml = '';
  if (selectedUser) {
    conversationHtml = selectedUser.messages.map(msg => {
      const isUser = msg.role === 'user';
      const bgColor = isUser ? '#2d1b69' : '#1a2744';
      const borderColor = isUser ? '#7c3aed' : '#3b82f6';
      const label = isUser ? 'User' : 'AI';
      const labelColor = isUser ? '#a78bfa' : '#60a5fa';
      const time = new Date(msg.timestamp).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
      const chartBadge = msg.chartUsed ? ' <span style="background:#065f46;color:#6ee7b7;padding:2px 8px;border-radius:10px;font-size:11px">Chart Used</span>' : '';
      const sourcesBadge = msg.sourcesCount ? ` <span style="background:#713f12;color:#fbbf24;padding:2px 8px;border-radius:10px;font-size:11px">${msg.sourcesCount} sources</span>` : '';

      return `<div style="margin:12px 0;padding:16px;background:${bgColor};border-left:3px solid ${borderColor};border-radius:0 12px 12px 0">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
          <span style="color:${labelColor};font-weight:600;font-size:13px">${label}${chartBadge}${sourcesBadge}</span>
          <span style="color:#6b7280;font-size:11px">${time}</span>
        </div>
        <div style="color:#e5e7eb;font-size:14px;line-height:1.6;white-space:pre-wrap">${escapeHtml(msg.text)}</div>
      </div>`;
    }).join('');
  }

  // Build user list HTML
  const userListHtml = users.map(u => {
    const isSelected = u.key === selectedKey;
    const bg = isSelected ? '#2d1b69' : '#16213e';
    const border = isSelected ? 'border:1px solid #7c3aed' : 'border:1px solid #1e3a5f';
    const initial = (u.userName || '?')[0].toUpperCase();

    return `<a href="/admin/legacy?key=${ADMIN_KEY}&user=${encodeURIComponent(u.key)}" style="text-decoration:none;display:block;padding:14px;margin:8px 0;background:${bg};${border};border-radius:12px;transition:all 0.2s">
      <div style="display:flex;align-items:center;gap:12px">
        <div style="width:40px;height:40px;border-radius:50%;background:linear-gradient(135deg,#7c3aed,#3b82f6);display:flex;align-items:center;justify-content:center;font-weight:700;color:#fff;font-size:16px;flex-shrink:0">${initial}</div>
        <div style="flex:1;min-width:0">
          <div style="color:#e5e7eb;font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(u.userName)}</div>
          <div style="color:#6b7280;font-size:12px">${escapeHtml(u.place)} | ${u.totalQuestions} questions</div>
        </div>
        <div style="color:#6b7280;font-size:11px;flex-shrink:0">${timeAgo(u.lastSeen)}</div>
      </div>
    </a>`;
  }).join('');

  const noUsersHtml = totalUsers === 0
    ? '<div style="text-align:center;padding:60px 20px;color:#6b7280"><div style="font-size:48px;margin-bottom:16px">📭</div><div style="font-size:16px">No conversations yet</div><div style="font-size:13px;margin-top:8px">Conversations will appear here as users chat with the bot</div></div>'
    : '';

  const selectedUserHeader = selectedUser
    ? `<div style="padding:20px;background:#16213e;border-radius:12px;margin-bottom:16px">
        <div style="font-size:18px;font-weight:700;color:#e5e7eb">${escapeHtml(selectedUser.userName)}</div>
        <div style="color:#6b7280;font-size:13px;margin-top:4px">
          ${escapeHtml(selectedUser.place)} | DOB: ${escapeHtml(selectedUser.birthDate)} | Time: ${escapeHtml(selectedUser.birthTime)}
        </div>
        <div style="color:#6b7280;font-size:12px;margin-top:4px">
          ${selectedUser.totalQuestions} questions | First seen: ${new Date(selectedUser.firstSeen).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} | Last: ${timeAgo(selectedUser.lastSeen)}
        </div>
      </div>`
    : '<div style="text-align:center;padding:80px 20px;color:#4b5563"><div style="font-size:40px;margin-bottom:12px">👈</div><div style="font-size:15px">Select a user to view their conversation</div></div>';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>VedAstro Admin</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { background: #0f0f23; color: #e5e7eb; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
    a:hover div { opacity: 0.9; }
    ::-webkit-scrollbar { width: 6px; }
    ::-webkit-scrollbar-track { background: #1a1a2e; }
    ::-webkit-scrollbar-thumb { background: #374151; border-radius: 3px; }
  </style>
</head>
<body>
  <!-- Header -->
  <div style="background:linear-gradient(135deg,#1a1a2e,#16213e);padding:20px 24px;border-bottom:1px solid #1e3a5f;display:flex;justify-content:space-between;align-items:center">
    <div>
      <div style="font-size:22px;font-weight:800;background:linear-gradient(135deg,#a78bfa,#60a5fa);-webkit-background-clip:text;-webkit-text-fill-color:transparent">VedAstro Admin</div>
      <div style="color:#6b7280;font-size:13px;margin-top:2px">Conversation Dashboard</div>
    </div>
    <div style="display:flex;gap:20px">
      <div style="text-align:center">
        <div style="font-size:24px;font-weight:700;color:#a78bfa">${totalUsers}</div>
        <div style="font-size:11px;color:#6b7280">Users</div>
      </div>
      <div style="text-align:center">
        <div style="font-size:24px;font-weight:700;color:#60a5fa">${totalMessages}</div>
        <div style="font-size:11px;color:#6b7280">Messages</div>
      </div>
    </div>
  </div>

  <!-- Main Layout -->
  <div style="display:flex;height:calc(100vh - 73px)">
    <!-- User List (sidebar) -->
    <div style="width:340px;border-right:1px solid #1e3a5f;overflow-y:auto;padding:12px;background:#0f0f23;flex-shrink:0">
      <div style="padding:8px 6px;color:#9ca3af;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:1px">Users (${totalUsers})</div>
      ${noUsersHtml}
      ${userListHtml}
    </div>

    <!-- Conversation Panel -->
    <div style="flex:1;overflow-y:auto;padding:20px;background:#0a0a1a">
      ${selectedUserHeader}
      ${conversationHtml}
    </div>
  </div>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html');
  return res.send(html);
});

// GET /admin/api — JSON API. Requires Firebase admin token.
app.get('/admin/api', async (req, res) => {
  if (!await requireAdmin(req, res)) return;

  const users = Array.from(conversationStore.entries()).map(([key, data]) => ({
    key,
    userName: data.userName,
    place: data.place,
    birthDate: data.birthDate,
    totalQuestions: data.totalQuestions,
    messageCount: data.messages.length,
    firstSeen: data.firstSeen,
    lastSeen: data.lastSeen,
    messages: data.messages,
  }));

  return res.json({
    totalUsers: users.length,
    totalMessages: users.reduce((sum, u) => sum + u.messages.length, 0),
    users,
  });
});

// GET /admin/export — Export all conversations as downloadable JSON
app.get('/admin/export', async (req, res) => {
  if (!await requireAdmin(req, res)) return;

  const data = Array.from(conversationStore.entries()).map(([key, d]) => ({
    userName: d.userName,
    place: d.place,
    birthDate: d.birthDate,
    birthTime: d.birthTime,
    totalQuestions: d.totalQuestions,
    firstSeen: d.firstSeen,
    lastSeen: d.lastSeen,
    messages: d.messages,
  }));

  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename=vedastro-conversations-${new Date().toISOString().split('T')[0]}.json`);
  return res.send(JSON.stringify(data, null, 2));
});

// =========================================
// PRE-GENERATED HOROSCOPE SYSTEM
// =========================================

function getHoroscopeCacheKey(sign, period, language) {
  const now = new Date();
  const dateStr = now.toISOString().split('T')[0]; // 2026-04-15
  const langTag = String(language || 'hinglish').toLowerCase();
  // Weekly/monthly only change once per week/month
  if (period === 'weekly') {
    const weekStart = new Date(now);
    weekStart.setDate(now.getDate() - now.getDay());
    return `${sign.toLowerCase()}_${period}_${langTag}_${weekStart.toISOString().split('T')[0]}`;
  }
  if (period === 'monthly') {
    return `${sign.toLowerCase()}_${period}_${langTag}_${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }
  if (period === 'tomorrow') {
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    return `${sign.toLowerCase()}_${period}_${langTag}_${tomorrow.toISOString().split('T')[0]}`;
  }
  return `${sign.toLowerCase()}_${period}_${langTag}_${dateStr}`;
}

// Languages we pre-generate horoscopes for. Keep in sync with what the
// Flutter app sends in the request body's `language` field.
const HOROSCOPE_LANGUAGES = ['hinglish', 'english'];

async function generateSingleHoroscope(sign, period, language) {
  try {
    const chunks = loadKnowledgeBase();
    const query = `${sign} horoscope ${period} predictions career love health transits`;
    const queryEmbedding = await getQueryEmbedding(query);
    const relevant = findRelevantChunks(queryEmbedding, chunks, 6);
    const prompt = buildHoroscopePrompt(relevant, null, sign, period, null, language);
    const responseText = await generateResponse(prompt);

    let horoscope;
    try {
      const clean = responseText.replace(/```json?\n?/g, '').replace(/```\n?/g, '').trim();
      horoscope = JSON.parse(clean);
    } catch (e) {
      horoscope = {
        overall: responseText,
        love: '', career: '', health: '',
        luckyNumber: 7, luckyColor: 'Yellow', luckyDay: 'Thursday', rating: 4,
      };
    }
    return horoscope;
  } catch (err) {
    console.error(`Failed to generate ${sign} ${period} ${language}:`, err.message);
    return null;
  }
}

// Pre-generate horoscopes for the specified periods, across every sign
// × every language. Called by three IST-midnight cron jobs:
//   daily 00:00 IST every day -> ['daily', 'tomorrow']  (48 items, ~2 min)
//   weekly 00:00 IST Sundays  -> ['weekly']             (24 items, ~1 min)
//   monthly 00:00 IST on 1st  -> ['monthly']            (24 items, ~1 min)
//
// 2.5s spacing stays under Gemini's free-tier RPM cap. Already-cached
// entries are skipped so a mid-day restart resumes cheaply instead of
// burning quota re-doing yesterday's work.
async function preGenerateHoroscopes(periods) {
  const targetPeriods = Array.isArray(periods) && periods.length > 0
    ? periods
    : HOROSCOPE_PERIODS;
  const label = `[CRON ${targetPeriods.join('+')}]`;
  const total = ZODIAC_SIGNS.length * targetPeriods.length * HOROSCOPE_LANGUAGES.length;
  console.log(`${label} Starting pre-generation: signs=${ZODIAC_SIGNS.length} periods=${targetPeriods.length} langs=${HOROSCOPE_LANGUAGES.length} total=${total}`);
  const startTime = Date.now();
  let generated = 0, failed = 0, skipped = 0;

  for (const sign of ZODIAC_SIGNS) {
    for (const period of targetPeriods) {
      for (const language of HOROSCOPE_LANGUAGES) {
        const cacheKey = getHoroscopeCacheKey(sign, period, language);

        if (horoscopeCache.has(cacheKey)) {
          skipped++;
          continue;
        }

        const horoscope = await generateSingleHoroscope(sign, period, language);
        if (horoscope) {
          horoscopeCache.set(cacheKey, {
            data: horoscope,
            sign, period, language,
            generatedAt: new Date().toISOString(),
          });
          generated++;
          console.log(`${label} ✓ ${sign} ${period} ${language}`);
        } else {
          failed++;
        }

        await new Promise(r => setTimeout(r, 2500));
      }
    }
  }

  const elapsed = Math.round((Date.now() - startTime) / 1000);
  console.log(`${label} Done. generated=${generated} failed=${failed} skipped=${skipped} elapsed=${elapsed}s cache.size=${horoscopeCache.size}`);
}

// Back-compat: existing admin /horoscope/generate endpoint calls this.
async function preGenerateAllHoroscopes() {
  return preGenerateHoroscopes(HOROSCOPE_PERIODS);
}

// Clean expired cache entries daily
function cleanExpiredCache() {
  const now = new Date();
  const todayStr = now.toISOString().split('T')[0];
  let removed = 0;

  for (const [key, value] of horoscopeCache) {
    // Remove entries older than 2 days
    const genDate = new Date(value.generatedAt);
    const ageHours = (now - genDate) / (1000 * 60 * 60);
    if (ageHours > 48) {
      horoscopeCache.delete(key);
      removed++;
    }
  }
  if (removed > 0) console.log(`[CACHE] Cleaned ${removed} expired entries`);
}

// GET /horoscope/cached — serve pre-generated horoscopes (ZERO AI cost)
app.get('/horoscope/cached', (req, res) => {
  const { sign: rawSign = 'Aries', period = 'daily' } = req.query;
  const language = String(req.query.language || 'hinglish').toLowerCase();

  // Accept both English ("Aries") and Sanskrit ("Mesha (Aries)") forms
  const sign = normalizeSign(rawSign);
  if (!sign) {
    return res.status(400).json({ error: `Invalid zodiac sign: "${rawSign}"` });
  }
  if (!HOROSCOPE_PERIODS.includes(period)) {
    return res.status(400).json({ error: 'period must be daily, tomorrow, weekly, or monthly' });
  }
  if (!HOROSCOPE_LANGUAGES.includes(language)) {
    return res.status(400).json({ error: `language must be one of ${HOROSCOPE_LANGUAGES.join(', ')}` });
  }

  const cacheKey = getHoroscopeCacheKey(sign, period, language);
  const cached = horoscopeCache.get(cacheKey);

  if (cached) {
    return res.json({
      ...cached.data,
      _cached: true,
      _generatedAt: cached.generatedAt,
    });
  }

  // Cache miss — return a holding response, don't call AI
  return res.status(202).json({
    overall: 'Aapka horoscope abhi generate ho raha hai. Kuch der mein try karein.',
    love: '', career: '', health: '',
    luckyNumber: 7, luckyColor: 'Yellow', luckyDay: 'Thursday', rating: 4,
    _cached: false,
    _message: 'Horoscope is being generated. Please retry in a few minutes.',
  });
});

// GET /horoscope/status — check cache stats
app.get('/horoscope/status', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const entries = Array.from(horoscopeCache.entries()).map(([key, val]) => ({
    key,
    sign: val.sign,
    period: val.period,
    language: val.language || null,
    generatedAt: val.generatedAt,
  }));
  return res.json({
    totalCached: horoscopeCache.size,
    maxPossible: ZODIAC_SIGNS.length * HOROSCOPE_PERIODS.length * HOROSCOPE_LANGUAGES.length,
    languages: HOROSCOPE_LANGUAGES,
    entries,
  });
});

// POST /horoscope/generate — manually trigger pre-generation (admin).
// ?force=true clears the cache first so existing (stale-shape) entries
// are regenerated under the current prompt. Without ?force, the call
// only fills MISSING entries — safe for incremental warmup.
app.post('/horoscope/generate', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const force = req.query.force === 'true' || req.query.force === '1';
  const sizeBefore = horoscopeCache.size;
  if (force) horoscopeCache.clear();
  res.json({
    message: force
      ? `Cache flushed (${sizeBefore} entries) — full regeneration started`
      : 'Pre-generation started (filling missing entries only)',
    flushed: force,
    cacheSizeBefore: sizeBefore,
    cacheSizeAfter: horoscopeCache.size,
  });
  preGenerateAllHoroscopes().catch(err => console.error('[CRON] Error:', err));
});

// ───────────────────────────────────────────────────────────────────
// SHARED SKY — one row per UTC day in sky/{yyyy-mm-dd-utc}
//
// The Home-daily endpoint reads this instead of calling getKundli()
// for every user's cache miss. Moon's sidereal longitude is
// observer-agnostic to the precision this app cares about, so a single
// global row answers all users' "where is the Moon now?" question.
//
// Written by the cron at 00:00 UTC for the day ahead, and by an
// initial boot fill so a fresh deploy mid-day isn't missing today.
// ───────────────────────────────────────────────────────────────────

async function writeSkyForDate(dateIsoUtc, { force = false } = {}) {
  if (!firestoreDb) return { skipped: 'no firestore' };
  const key = `${dateIsoUtc}-utc`;
  const ref = firestoreDb.doc(`sky/${key}`);
  if (!force) {
    const existing = await ref.get();
    if (existing.exists) return { skipped: 'already present', key };
  }
  const row = skyDaily.computeSkyForDay(dateIsoUtc);
  await ref.set({ ...row, _writtenAt: firebaseAdmin.firestore.FieldValue.serverTimestamp() });
  return { written: true, key, ingresses: row.ingresses.length };
}

async function warmSkyTodayAndTomorrow() {
  if (!firestoreDb) return;
  const todayUtc = new Date().toISOString().slice(0, 10);
  const tomorrowUtc = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
  for (const d of [todayUtc, tomorrowUtc]) {
    try {
      const r = await writeSkyForDate(d);
      console.log(`[sky] warm ${d}: ${JSON.stringify(r)}`);
    } catch (e) {
      console.warn(`[sky] warm ${d} failed: ${e.message}`);
    }
  }
}

// GET /sky/today — read-mostly diagnostic endpoint for the shared sky.
// Admin-only; the Home/daily endpoint uses it server-side via
// firestoreDb directly, not via this HTTP route.
app.get('/sky/today', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  if (!firestoreDb) return res.status(503).json({ error: 'firestore not configured' });
  const todayUtc = new Date().toISOString().slice(0, 10);
  const doc = await firestoreDb.doc(`sky/${todayUtc}-utc`).get();
  if (!doc.exists) return res.status(404).json({ error: 'not computed yet', key: `${todayUtc}-utc` });
  return res.json(doc.data());
});

// POST /sky/warm — admin trigger; recompute a specific date or
// today+tomorrow if no date given. Pass ?force=true to overwrite.
app.post('/sky/warm', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const { date } = req.body || {};
  const force = req.query.force === 'true' || req.query.force === '1';
  try {
    if (date) {
      const r = await writeSkyForDate(date, { force });
      return res.json(r);
    }
    const todayUtc = new Date().toISOString().slice(0, 10);
    const tomorrowUtc = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
    const results = [];
    for (const d of [todayUtc, tomorrowUtc]) {
      results.push({ date: d, ...(await writeSkyForDate(d, { force })) });
    }
    return res.json({ results });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ───────────────────────────────────────────────────────────────────
// TRANSIT ALERTS — nightly job + list endpoint
//
// For each paid user who has used /home/daily (so we have their
// natal basics in users/{uid}/natal/profile), diff yesterday's sky
// row against today's and detect classical transit events worth
// flagging — Jupiter entering a Kendra/Kona from natal Moon, Saturn
// entering Sade Sati / Dhaiya houses, Full/New Moon in native rashi.
// Caps at 2 alerts per user per rolling 7 days so premium doesn't
// turn into a buzz-every-day experience.
//
// Not a real-time thing — writes land in users/{uid}/alerts/{date-ist}
// once per night and the client reads them via /alerts/list.
// ───────────────────────────────────────────────────────────────────

async function readSkyRow(dateUtc) {
  if (!firestoreDb) return null;
  const doc = await firestoreDb.doc(`sky/${dateUtc}-utc`).get();
  return doc.exists ? doc.data() : null;
}

async function runTransitAlertsJob({ dryRun = false } = {}) {
  if (!firestoreDb) { console.log('[alerts] no firestore; skipping'); return { skipped: true }; }
  const todayUtc = new Date().toISOString().slice(0, 10);
  const yUtc = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);
  const [skyToday, skyYesterday] = await Promise.all([
    readSkyRow(todayUtc), readSkyRow(yUtc),
  ]);
  if (!skyToday || !skyYesterday) {
    console.warn(`[alerts] missing sky rows (today=${!!skyToday}, yesterday=${!!skyYesterday}); skipping run`);
    return { skipped: true, reason: 'missing sky row' };
  }

  // Natal snapshots for every user who has used /home/daily. Each
  // doc lives at users/{uid}/natal/profile with {_isNatal: true}.
  const natalSnap = await firestoreDb.collectionGroup('natal')
    .where('_isNatal', '==', true)
    .get();

  const istDate = DateTime.now().setZone('Asia/Kolkata').toISODate();
  const sevenDaysAgoIso = DateTime.now().setZone('Asia/Kolkata').minus({ days: 7 }).toISODate();

  const stats = { scanned: 0, premiumUsers: 0, wrote: 0, capped: 0 };

  for (const natalDoc of natalSnap.docs) {
    stats.scanned++;
    const natal = natalDoc.data();
    if (!natal || !natal.moonSign) continue;

    // uid is the natal doc's grandparent id: users/{uid}/natal/profile.
    const uid = natalDoc.ref.parent.parent.id;

    // Plan gate: skip if the user isn't on a paid plan. One read per
    // natal doc; acceptable at this scale.
    let plan = 'free';
    try {
      const sub = await firestoreDb.doc(`users/${uid}/subscription/current`).get();
      if (sub.exists) {
        const s = sub.data() || {};
        const active = new Set(['active', 'trialing', 'cancelledPending']);
        if (s.plan && active.has(s.state)) plan = s.plan;
      }
    } catch (_) {}
    if (plan === 'free' || plan === 'anonymous') continue;
    stats.premiumUsers++;

    const candidates = transitAlerts.detectAlertsForUser({
      natal, skyYesterday, skyToday,
    });
    if (candidates.length === 0) continue;

    // Cooldown lookup — count alerts in the last 7 ist-days.
    const recentSnap = await firestoreDb
      .collection(`users/${uid}/alerts`)
      .where(firebaseAdmin.firestore.FieldPath.documentId(), '>=', sevenDaysAgoIso)
      .get();
    let recentCount = 0;
    recentSnap.forEach(d => {
      const data = d.data();
      if (Array.isArray(data.alerts)) recentCount += data.alerts.length;
    });
    const kept = transitAlerts.capForWeek(candidates, Array(recentCount).fill({}));
    if (kept.length === 0) { stats.capped++; continue; }

    if (!dryRun) {
      await firestoreDb.doc(`users/${uid}/alerts/${istDate}`).set({
        alerts: kept,
        detectedForDate: istDate,
        skyToday: todayUtc,
        skyYesterday: yUtc,
        writtenAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
      });
    }
    stats.wrote++;
  }
  console.log(`[alerts] run complete: ${JSON.stringify(stats)}`);
  return stats;
}

// POST /alerts/run — admin trigger for the alert job (also used to
// backfill after a bad night).
app.post('/alerts/run', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const dryRun = req.query.dryRun === 'true' || req.query.dryRun === '1';
  try {
    const stats = await runTransitAlertsJob({ dryRun });
    return res.json({ ok: true, dryRun, stats });
  } catch (err) {
    console.error('[alerts] run failed:', err);
    return res.status(500).json({ error: err.message });
  }
});

// GET /alerts/list — user-facing read. Returns the current user's
// last 30 days of alerts, newest first.
app.get('/alerts/list', async (req, res) => {
  const auth = await verifyAuth(req, res);
  if (!auth) return;
  if (!firestoreDb) return res.json({ alerts: [] });
  try {
    const cutoff = DateTime.now().setZone('Asia/Kolkata').minus({ days: 30 }).toISODate();
    const snap = await firestoreDb
      .collection(`users/${auth.uid}/alerts`)
      .where(firebaseAdmin.firestore.FieldPath.documentId(), '>=', cutoff)
      .orderBy(firebaseAdmin.firestore.FieldPath.documentId(), 'desc')
      .limit(30)
      .get();
    const rows = [];
    snap.forEach(d => {
      const data = d.data();
      if (Array.isArray(data.alerts)) {
        data.alerts.forEach(a => rows.push({ ...a, _date: data.detectedForDate }));
      }
    });
    return res.json({ alerts: rows });
  } catch (err) {
    console.error('[alerts/list] error:', err);
    return res.status(500).json({ error: err.message });
  }
});

function startAlertsCron() {
  const cron = require('node-cron');
  // 00:30 UTC daily — half an hour after the sky cron so the latest
  // row is in place before the diff runs. Not IST because the diff
  // is anchored to UTC day boundaries, matching the sky collection.
  cron.schedule('30 0 * * *', () => {
    console.log('[alerts] 00:30 UTC — running transit-alerts job');
    runTransitAlertsJob().catch(err =>
      console.error('[alerts] cron run failed:', err.message));
  }, { timezone: 'UTC' });
  console.log('[alerts] transit-alerts cron scheduled (00:30 UTC daily)');
}

function startSkyCron() {
  const cron = require('node-cron');
  // Initial warmup: 15s after boot, fill today and tomorrow if missing.
  setTimeout(() => {
    console.log('[sky] initial post-boot warm (today + tomorrow)');
    warmSkyTodayAndTomorrow().catch(err => console.warn('[sky] warm error:', err.message));
  }, 15000);

  // 00:00 UTC every day: compute the row for TOMORROW UTC, so the
  // moment the UTC day rolls over, the new row is already there.
  cron.schedule('0 0 * * *', async () => {
    const tomorrowUtc = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
    console.log(`[sky] 00:00 UTC — computing ${tomorrowUtc}`);
    try {
      const r = await writeSkyForDate(tomorrowUtc);
      console.log(`[sky] wrote ${tomorrowUtc}: ${JSON.stringify(r)}`);
    } catch (e) {
      console.warn(`[sky] cron write failed: ${e.message}`);
    }
  }, { timezone: 'UTC' });

  console.log('[sky] shared-sky cron scheduled (00:00 UTC daily)');
}

// Schedule: pre-generate horoscopes at 00:00 IST per period type.
//
// node-cron 'timezone' option pins everything to Asia/Kolkata so the
// jobs fire at midnight IST regardless of where the Render container
// is physically running.
//
// Schedule layout:
//   0 0 * * *   -> 00:00 every day      -> daily + tomorrow (48 items)
//   0 0 * * 0   -> 00:00 every Sunday   -> weekly           (24 items)
//   0 0 1 * *   -> 00:00 on the 1st     -> monthly          (24 items)
//
// On server boot we also kick off a one-time fill so a fresh deploy
// during the day doesn't leave users staring at empty cache until the
// next midnight tick. The initial fill skips anything already cached.
function startHoroscopeCron() {
  const cron = require('node-cron');
  const tz = 'Asia/Kolkata';

  // Initial warmup: 30s after boot, generate whatever's missing.
  setTimeout(() => {
    console.log('[CRON] Initial post-boot fill — generating missing entries');
    preGenerateAllHoroscopes().catch(err =>
      console.error('[CRON] Initial generation error:', err));
  }, 30000);

  // Daily 00:00 IST — refresh daily + tomorrow for all 12 signs × 2 langs.
  cron.schedule('0 0 * * *', () => {
    console.log('[CRON] 00:00 IST — daily + tomorrow refresh');
    cleanExpiredCache();
    preGenerateHoroscopes(['daily', 'tomorrow']).catch(err =>
      console.error('[CRON] daily error:', err));
  }, { timezone: tz });

  // Sunday 00:00 IST — refresh weekly horoscopes.
  cron.schedule('0 0 * * 0', () => {
    console.log('[CRON] Sunday 00:00 IST — weekly refresh');
    preGenerateHoroscopes(['weekly']).catch(err =>
      console.error('[CRON] weekly error:', err));
  }, { timezone: tz });

  // 1st of month 00:00 IST — refresh monthly horoscopes.
  cron.schedule('0 0 1 * *', () => {
    console.log('[CRON] 1st-of-month 00:00 IST — monthly refresh');
    preGenerateHoroscopes(['monthly']).catch(err =>
      console.error('[CRON] monthly error:', err));
  }, { timezone: tz });

  console.log('[CRON] Horoscope pre-generation scheduled (IST midnight)');
}

// --- KEEP ALIVE (prevents Render free tier from sleeping) ---
function keepAlive() {
  const url = process.env.RENDER_EXTERNAL_URL || 'https://vedastro-rag-server.onrender.com';
  const https = require('https');
  const http = require('http');
  const client = url.startsWith('https') ? https : http;

  setInterval(() => {
    client.get(`${url}/`, (res) => {
      console.log(`Keep-alive ping: ${res.statusCode}`);
    }).on('error', (err) => {
      console.log('Keep-alive ping failed:', err.message);
    });
  }, 14 * 60 * 1000);
}

// --- MULANK (Ank Jyotish) feature: profile / reading / ask routes ---
// Deterministic engine + daily-cached LLM readings. Cost ceiling ≈ 9
// generations per period per language regardless of user count.
const mulankRoutes = require('./lib/mulank-routes');
mulankRoutes.registerMulankRoutes(app, {
  verifyAuth, rateLimit, firestoreDb, firebaseAdmin, generateResponse,
});

// --- COMPATIBILITY (Ashtakoot Guna Milan) ---
// Deterministic 36-point engine + cached prose. Cache is keyed on the two
// (nakshatra, rashi) pairs, not on the users, so couples with the same Moon
// placements share one generation.
const compatRoutes = require('./lib/compat-routes');
compatRoutes.registerCompatRoutes(app, {
  verifyAuth, rateLimit, firestoreDb, firebaseAdmin, generateResponse,
  calculateChart, geocodePlace,
});

// Pre-warm the 9 mulank readings each morning so the first user never
// waits and the cache is always fresh. Languages via MULANK_LANGS env
// (comma-separated), default 'en,hinglish'. Cost ≤ 9 × langs per period.
const MULANK_LANGS = (process.env.MULANK_LANGS || 'en,hinglish')
  .split(',').map(s => s.trim()).filter(Boolean);
function startMulankCron() {
  const cron = require('node-cron');
  const tz = 'Asia/Kolkata';
  const deps = { firestoreDb, firebaseAdmin, generateResponse };
  const run = (periods) => mulankRoutes
    .preGenerateMulank(deps, { periods, languages: MULANK_LANGS })
    .catch(err => console.error('[MULANK CRON] error:', err.message));

  // Post-boot warmup (staggered 60s after horoscope's 30s fill).
  setTimeout(() => {
    console.log('[MULANK CRON] post-boot fill (daily+weekly+monthly)');
    run(['daily', 'weekly', 'monthly']);
  }, 60000);

  cron.schedule('10 0 * * *', () => run(['daily']), { timezone: tz });   // 00:10 IST daily
  cron.schedule('10 0 * * 1', () => run(['weekly']), { timezone: tz });  // Mon 00:10 IST
  cron.schedule('10 0 1 * *', () => run(['monthly']), { timezone: tz }); // 1st 00:10 IST
  console.log(`[MULANK CRON] scheduled (IST) langs=${MULANK_LANGS.join(',')}`);
}

// --- START ---
app.listen(PORT, () => {
  console.log(`VedAstro AI server v3.0 running on port ${PORT}`);
  loadKnowledgeBase();
  keepAlive();
  startHoroscopeCron(); // Pre-generate horoscopes for all 12 signs
  startSkyCron();       // Shared sky/{yyyy-mm-dd-utc} row per UTC day
  startAlertsCron();    // Nightly transit-alerts fan-out to paid users
  console.log('[CRON] Horoscope pre-generation cron started (every 6 hours)');
  startMulankCron(); // Pre-warm the 9 mulank readings each morning
});
