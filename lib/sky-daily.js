// sky-daily: one row per UTC day of "where the sky is today".
//
// Why this exists: the Home-daily endpoint previously called getKundli()
// once per cache miss per user. Two million users = two million calls.
// The Moon's sidereal longitude at a given instant is the same for all
// of them — observer parallax moves it by less than 1°, and never
// enough to shift a nakshatra for the use cases we care about. So we
// compute the sky ONCE globally per UTC day, write it to
// sky/{yyyy-mm-dd-utc}, and let every user's Home read it.
//
// Keyed by UTC so the collection stays stable regardless of where the
// Render container is physically running. The /home/daily endpoint
// resolves local calendar date for cache keys; this one doesn't.

const { getKundli, Observer } = require('@prisri/jyotish');
const { NAKSHATRAS, SIGNS, NAK_SPAN_DEG, nakshatraIndex, signIndex } = require('./home-daily');

// Fixed anchor observer for the shared sky. Delhi (28.61, 77.21) —
// anywhere on Earth would give nearly the same Moon longitude; picking
// one fixed point keeps the written doc byte-identical across server
// restarts, which matters for 'did the cron already run?' checks.
const ANCHOR = new Observer(28.6139, 77.2090, 0);
const NAK_BOUNDARY_TOL_SEC = 60;         // bisect until ±1 minute
const MOON_DEG_PER_DAY_FAST = 15.4;      // Moon's fastest daily motion
const MOON_DEG_PER_DAY_SLOW = 11.8;      // Moon's slowest daily motion

function moonLongitudeAt(date, observer = ANCHOR) {
  const chart = getKundli(date, observer);
  return chart.planets.Moon.longitude;
}

function skySnapshotAt(date, observer = ANCHOR) {
  const chart = getKundli(date, observer);
  const moon = chart.planets.Moon;
  const sun = chart.planets.Sun;
  const elongation = ((moon.longitude - sun.longitude) % 360 + 360) % 360;
  return {
    at: date.toISOString(),
    moon: {
      longitude: moon.longitude,
      sign: moon.rashiName,
      signIndex: signIndex(moon.rashiName),
      nakshatra: moon.nakshatra,
      nakshatraIndex: nakshatraIndex(moon.nakshatra),
      degreeInSign: moon.longitude % 30,
    },
    sun: {
      longitude: sun.longitude,
      sign: sun.rashiName,
    },
    moonPhase: {
      elongation,
      waxing: elongation < 180,
      illumination: Math.round((1 - Math.cos((elongation * Math.PI) / 180)) * 50),
      isFullMoonWindow: Math.abs(elongation - 180) < 8,
      isNewMoonWindow: elongation < 8 || elongation > 352,
    },
    // Slow-planet signs for future transit-alert work. Cheap to
    // include now — same getKundli call.
    slow: {
      Saturn: chart.planets.Saturn ? chart.planets.Saturn.rashiName : null,
      Jupiter: chart.planets.Jupiter ? chart.planets.Jupiter.rashiName : null,
      Rahu: chart.planets.Rahu ? chart.planets.Rahu.rashiName : null,
      Ketu: chart.planets.Ketu ? chart.planets.Ketu.rashiName : null,
    },
  };
}

// Bisect within a 48-hour window to find when the Moon crosses the
// next nakshatra boundary after `fromDate`. Called at most a few times
// per day (one per ingress) so being thorough — ±1 minute — is fine.
function findNextNakshatraIngress(fromDate, observer = ANCHOR) {
  const startLong = moonLongitudeAt(fromDate, observer);
  const currentIdx = Math.floor(startLong / NAK_SPAN_DEG);
  const nextBoundaryDeg = ((currentIdx + 1) % 27) * NAK_SPAN_DEG;

  // Rate-based initial bracket. Moon takes ~1 day per nakshatra;
  // bracket by its slow and fast motion extremes with margin.
  const degToGo = ((nextBoundaryDeg - startLong) + 360) % 360;
  const fastHours = Math.max(1, (degToGo / MOON_DEG_PER_DAY_FAST) * 24 * 0.9);
  const slowHours = Math.min(48, (degToGo / MOON_DEG_PER_DAY_SLOW) * 24 * 1.1);

  let lo = new Date(fromDate.getTime() + fastHours * 3600 * 1000);
  let hi = new Date(fromDate.getTime() + slowHours * 3600 * 1000);

  // Make sure the bracket actually straddles the boundary. If
  // Moon-at-lo is already past the boundary, pull lo earlier; if
  // Moon-at-hi hasn't reached it, push hi further.
  const inNextNakshatra = (d) => {
    const L = moonLongitudeAt(d, observer);
    const idx = Math.floor(L / NAK_SPAN_DEG);
    return idx !== currentIdx;
  };
  let attempts = 0;
  while (!inNextNakshatra(hi) && attempts < 6) {
    hi = new Date(hi.getTime() + 6 * 3600 * 1000);
    attempts++;
  }
  attempts = 0;
  while (inNextNakshatra(lo) && lo > fromDate && attempts < 6) {
    lo = new Date(lo.getTime() - 3600 * 1000);
    attempts++;
  }

  // Bisect to ±1 minute.
  while (hi.getTime() - lo.getTime() > NAK_BOUNDARY_TOL_SEC * 1000) {
    const mid = new Date((lo.getTime() + hi.getTime()) / 2);
    if (inNextNakshatra(mid)) hi = mid;
    else lo = mid;
  }
  return {
    at: hi.toISOString(),
    nakshatraFrom: NAKSHATRAS[currentIdx],
    nakshatraTo: NAKSHATRAS[(currentIdx + 1) % 27],
  };
}

// The written sky document. One row per UTC day.
// Fields:
//   dateUtc            yyyy-mm-dd of the day this row describes
//   atMidnightUtc      sky snapshot at 00:00 UTC
//   ingresses          Moon's nakshatra crossings during the UTC day;
//                      each with ISO time, from/to nakshatra
//   nextIngressAfter   the ingress that follows the LAST one of the day,
//                      so clients can show "next change at ..." even
//                      near end-of-day
//   computedAt         when this row was computed
function computeSkyForDay(dateUtc, observer = ANCHOR) {
  // dateUtc: yyyy-mm-dd string, or a Date within that UTC day.
  const dayStart = typeof dateUtc === 'string'
    ? new Date(dateUtc + 'T00:00:00.000Z')
    : new Date(Date.UTC(dateUtc.getUTCFullYear(), dateUtc.getUTCMonth(), dateUtc.getUTCDate()));
  const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000);

  const snapshot = skySnapshotAt(dayStart, observer);

  // Walk ingresses within the UTC day. Moon takes about a day per
  // nakshatra, so expect 0 to 2 ingresses per day. Loop guard at 4.
  const ingresses = [];
  let cursor = dayStart;
  let guard = 0;
  while (guard < 4) {
    const next = findNextNakshatraIngress(cursor, observer);
    const nextAt = new Date(next.at);
    if (nextAt >= dayEnd) break;
    ingresses.push(next);
    cursor = new Date(nextAt.getTime() + 60 * 1000); // step past boundary
    guard++;
  }

  // The ingress just AFTER the day ends, so a client in the hour
  // before midnight still has something to render.
  const nextAfterDay = findNextNakshatraIngress(cursor, observer);

  return {
    dateUtc: dayStart.toISOString().slice(0, 10),
    atMidnightUtc: snapshot,
    ingresses,
    nextIngressAfter: nextAfterDay,
    computedAt: new Date().toISOString(),
  };
}

function dateKeyUtc(date) {
  const d = date || new Date();
  return d.toISOString().slice(0, 10) + '-utc';
}

module.exports = {
  ANCHOR,
  skySnapshotAt,
  moonLongitudeAt,
  findNextNakshatraIngress,
  computeSkyForDay,
  dateKeyUtc,
};
