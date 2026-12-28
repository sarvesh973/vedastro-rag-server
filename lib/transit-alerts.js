// transit-alerts: detect "something changed in the sky for you" events
// by diffing two sky/{yyyy-mm-dd}-utc rows against a user's natal chart.
//
// Called by the nightly job, not by request. Pure functions — the
// scheduler (in index.js) wraps these to read from Firestore and
// write back the chosen alerts.
//
// What counts as an alert here is NARROW on purpose:
//   - A slow planet changed SIGN compared to yesterday, AND that
//     sign's position relative to the user's natal Moon matches one
//     of the classically-significant houses (Jupiter 5/9/11, Saturn
//     12/1/2 Sade-Sati or 4/8 Dhaiya, Rahu 3/6/10/11).
//   - A full moon or new moon lands IN the user's rashi.
// This makes alerts rare, fairly rate-limited by astronomy itself,
// and anchored in a classical reading the LLM can later elaborate on.
//
// Users receive at most 2 alerts per 7-day window — configurable via
// MAX_ALERTS_PER_WEEK. The cap is enforced in the write step, not here.

const { SIGNS, signIndex } = require('./home-daily');

const MAX_ALERTS_PER_WEEK = 2;

// Classical favourability of a planet's TRANSIT house from natal Moon.
// Values are {severity, kind}: severity drives pick-order in the cap;
// kind is for UI tinting ('supportive' / 'challenging' / 'neutral').
const JUPITER_BY_HOUSE = {
  1: { severity: 2, kind: 'neutral', note: 'Jupiter transits over your natal Moon — a year of recalibration.' },
  5: { severity: 3, kind: 'supportive', note: 'Jupiter transits the 5th from your Moon — a year of children, learning, creative projects.' },
  7: { severity: 2, kind: 'supportive', note: 'Jupiter transits the 7th from your Moon — a year for partnerships and agreements.' },
  9: { severity: 3, kind: 'supportive', note: 'Jupiter transits the 9th from your Moon — a year of fortune, teachers, long journeys.' },
  11: { severity: 4, kind: 'supportive', note: 'Jupiter transits the 11th from your Moon — a year of gains, friends, fulfilled wishes.' },
  // Classically unfavourable Jupiter positions (3/5/7 from Moon not,
  // actually 3/5/7 ARE auspicious; 4/8/12 are less auspicious).
  4: { severity: 2, kind: 'challenging', note: 'Jupiter in the 4th from your Moon — a year of internal review over external expansion.' },
  8: { severity: 2, kind: 'challenging', note: 'Jupiter in the 8th from your Moon — a year of hidden lessons, go slow.' },
  12: { severity: 2, kind: 'challenging', note: 'Jupiter in the 12th from your Moon — a year of retreat, spiritual depth.' },
};

const SATURN_BY_HOUSE = {
  12: { severity: 5, kind: 'challenging', note: 'Sade Sati begins — Saturn enters the 12th from your Moon. ~2.5 years of preparation.' },
  1: { severity: 5, kind: 'challenging', note: 'Sade Sati peak — Saturn enters your Moon sign. ~2.5 years of maximum pressure and discipline.' },
  2: { severity: 4, kind: 'challenging', note: 'Sade Sati ending phase — Saturn enters the 2nd from your Moon. Financial consolidation ahead.' },
  4: { severity: 3, kind: 'challenging', note: 'Ardha Ashtami Shani — Saturn enters the 4th from your Moon. ~2.5 years focused on home and foundations.' },
  8: { severity: 3, kind: 'challenging', note: 'Ashtami Shani — Saturn enters the 8th from your Moon. ~2.5 years of transformation, go slow.' },
};

const RAHU_BY_HOUSE = {
  3: { severity: 2, kind: 'supportive', note: 'Rahu in the 3rd from your Moon — a phase of bold initiatives.' },
  6: { severity: 3, kind: 'supportive', note: 'Rahu in the 6th from your Moon — competitive edge, enemies subdued.' },
  10: { severity: 3, kind: 'supportive', note: 'Rahu in the 10th from your Moon — career ambition, visibility.' },
  11: { severity: 3, kind: 'supportive', note: 'Rahu in the 11th from your Moon — gains, networks, unexpected returns.' },
};

function houseFrom(fromSignIdx, toSignIdx) {
  if (fromSignIdx == null || toSignIdx == null) return null;
  return (((toSignIdx - fromSignIdx) % 12) + 12) % 12 + 1;
}

// Given yesterday's and today's sky rows, return which slow planets
// (if any) changed sign overnight. Each entry is {planet, from, to}.
function slowPlanetIngresses(skyYesterday, skyToday) {
  if (!skyYesterday || !skyToday) return [];
  const yd = skyYesterday.atMidnightUtc && skyYesterday.atMidnightUtc.slow;
  const td = skyToday.atMidnightUtc && skyToday.atMidnightUtc.slow;
  if (!yd || !td) return [];
  const out = [];
  for (const planet of ['Saturn', 'Jupiter', 'Rahu', 'Ketu']) {
    if (yd[planet] && td[planet] && yd[planet] !== td[planet]) {
      out.push({ planet, from: yd[planet], to: td[planet] });
    }
  }
  return out;
}

// Build zero or more alerts for ONE user, given today's and
// yesterday's sky rows. Returns an array; empty when nothing interesting.
function detectAlertsForUser({ natal, skyYesterday, skyToday }) {
  if (!natal || !natal.moonSign || !skyToday) return [];
  const alerts = [];
  const natalMoonIdx = signIndex(natal.moonSign);
  const ingresses = slowPlanetIngresses(skyYesterday, skyToday);

  for (const ing of ingresses) {
    const toIdx = signIndex(ing.to);
    const house = houseFrom(natalMoonIdx, toIdx);
    const rules = ing.planet === 'Jupiter' ? JUPITER_BY_HOUSE
                : ing.planet === 'Saturn'  ? SATURN_BY_HOUSE
                : ing.planet === 'Rahu'    ? RAHU_BY_HOUSE
                : null;
    if (!rules) continue;
    const match = rules[house];
    if (!match) continue;
    alerts.push({
      type: `${ing.planet.toLowerCase()}_ingress`,
      severity: match.severity,
      kind: match.kind,
      title: `${ing.planet} enters ${ing.to}`,
      body: match.note,
      planet: ing.planet,
      fromSign: ing.from,
      toSign: ing.to,
      houseFromMoon: house,
      detectedAt: skyToday.dateUtc,
    });
  }

  // Full-moon / new-moon IN native's rashi: check today's moonPhase
  // AND whether today's Moon sign matches the natal Moon sign.
  const phase = skyToday.atMidnightUtc && skyToday.atMidnightUtc.moonPhase;
  const moonSignToday = skyToday.atMidnightUtc && skyToday.atMidnightUtc.moon && skyToday.atMidnightUtc.moon.sign;
  if (phase && moonSignToday === natal.moonSign) {
    if (phase.isFullMoonWindow) {
      alerts.push({
        type: 'full_moon_in_rashi',
        severity: 3,
        kind: 'neutral',
        title: `Full Moon in your rashi (${natal.moonSign})`,
        body: 'A high-feelings day — let strong emotions pass before you act. Postpone big decisions tonight.',
        detectedAt: skyToday.dateUtc,
      });
    }
    if (phase.isNewMoonWindow) {
      alerts.push({
        type: 'new_moon_in_rashi',
        severity: 2,
        kind: 'supportive',
        title: `New Moon in your rashi (${natal.moonSign})`,
        body: 'A fresh-start window — plant a quiet intention today; it carries further than a loud one.',
        detectedAt: skyToday.dateUtc,
      });
    }
  }

  // Sort by severity descending so the cap picks the biggest first.
  return alerts.sort((a, b) => b.severity - a.severity);
}

// Apply the 2-per-7-days cap given the user's recent alert history.
// `recentAlerts` is an array of {detectedAt, ...} within the last 7
// days; `candidates` are today's new alerts. Returns how many may be
// kept today (up to the remaining headroom).
function capForWeek(candidates, recentAlerts, max = MAX_ALERTS_PER_WEEK) {
  const used = Array.isArray(recentAlerts) ? recentAlerts.length : 0;
  const headroom = Math.max(0, max - used);
  if (headroom === 0) return [];
  return candidates.slice(0, headroom);
}

module.exports = {
  MAX_ALERTS_PER_WEEK,
  JUPITER_BY_HOUSE, SATURN_BY_HOUSE, RAHU_BY_HOUSE,
  houseFrom, slowPlanetIngresses,
  detectAlertsForUser, capForWeek,
};
