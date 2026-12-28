// transit-alerts tests — detection logic only. No sky-math, no
// Firestore. These catch rule-table typos and the cap arithmetic.

const test = require('node:test');
const assert = require('node:assert/strict');

const _origLog = console.log;
console.log = () => {};
const {
  houseFrom, slowPlanetIngresses,
  detectAlertsForUser, capForWeek,
  JUPITER_BY_HOUSE, SATURN_BY_HOUSE,
  MAX_ALERTS_PER_WEEK,
} = require('./transit-alerts');
console.log = _origLog;

function skyRow({ date = '2026-12-28', moonSign = 'Taurus', slow, phase }) {
  return {
    dateUtc: date,
    atMidnightUtc: {
      moon: { sign: moonSign, longitude: 45, signIndex: 1, nakshatra: 'Rohini', nakshatraIndex: 3 },
      moonPhase: phase || { elongation: 90, waxing: true, illumination: 50, isFullMoonWindow: false, isNewMoonWindow: false },
      slow: slow || { Saturn: 'Pisces', Jupiter: 'Gemini', Rahu: 'Aquarius', Ketu: 'Leo' },
    },
  };
}

test('houseFrom: Moon own sign → house 1', () => {
  assert.equal(houseFrom(1, 1), 1);
});

test('houseFrom: wraps backward correctly', () => {
  // natal Taurus (1), transit Aries (0) → 12th from Moon
  assert.equal(houseFrom(1, 0), 12);
});

test('slowPlanetIngresses: detects a Jupiter sign change', () => {
  const y = skyRow({ slow: { Saturn: 'Pisces', Jupiter: 'Gemini', Rahu: 'Aquarius', Ketu: 'Leo' } });
  const t = skyRow({ slow: { Saturn: 'Pisces', Jupiter: 'Cancer', Rahu: 'Aquarius', Ketu: 'Leo' } });
  const ings = slowPlanetIngresses(y, t);
  assert.equal(ings.length, 1);
  assert.equal(ings[0].planet, 'Jupiter');
  assert.equal(ings[0].from, 'Gemini');
  assert.equal(ings[0].to, 'Cancer');
});

test('slowPlanetIngresses: no change → empty', () => {
  const y = skyRow({});
  const t = skyRow({});
  assert.deepEqual(slowPlanetIngresses(y, t), []);
});

test('detectAlertsForUser: Jupiter ingress to 11th from natal Moon fires a severity-4 alert', () => {
  // Natal Moon Taurus (1). Jupiter moves into Pisces (11)
  //  → 11th sign from Taurus: (11-1+1) = 11. ✓
  const y = skyRow({ slow: { Saturn: 'Pisces', Jupiter: 'Aquarius', Rahu: 'Aquarius', Ketu: 'Leo' } });
  const t = skyRow({ slow: { Saturn: 'Pisces', Jupiter: 'Pisces', Rahu: 'Aquarius', Ketu: 'Leo' } });
  const alerts = detectAlertsForUser({
    natal: { moonSign: 'Taurus' }, skyYesterday: y, skyToday: t,
  });
  const jup = alerts.find(a => a.type === 'jupiter_ingress');
  assert.ok(jup, `no jupiter_ingress in: ${JSON.stringify(alerts)}`);
  assert.equal(jup.houseFromMoon, 11);
  assert.equal(jup.severity, 4);
  assert.equal(jup.kind, 'supportive');
});

test('detectAlertsForUser: Saturn ingress to native Moon sign fires Sade Sati peak', () => {
  // Natal Moon Pisces (11). Saturn moves into Pisces (11) → house 1.
  const y = skyRow({ moonSign: 'Pisces', slow: { Saturn: 'Aquarius', Jupiter: 'Gemini', Rahu: 'Aquarius', Ketu: 'Leo' } });
  const t = skyRow({ moonSign: 'Pisces', slow: { Saturn: 'Pisces',   Jupiter: 'Gemini', Rahu: 'Aquarius', Ketu: 'Leo' } });
  const alerts = detectAlertsForUser({
    natal: { moonSign: 'Pisces' }, skyYesterday: y, skyToday: t,
  });
  const sat = alerts.find(a => a.type === 'saturn_ingress');
  assert.ok(sat, `no saturn_ingress in: ${JSON.stringify(alerts)}`);
  assert.equal(sat.houseFromMoon, 1);
  assert.equal(sat.severity, 5);
  assert.ok(sat.body.toLowerCase().includes('sade sati'));
});

test('detectAlertsForUser: ingress to a non-classical house fires nothing', () => {
  // Natal Moon Taurus (1). Jupiter moves into Leo (4) → house 4.
  // 4 IS in the Jupiter table (challenging), so pick a non-listed one:
  // Natal Moon Taurus (1), Jupiter → Taurus+1=Gemini(2) → house 2 (not in table).
  const y = skyRow({ slow: { Saturn: 'Pisces', Jupiter: 'Taurus', Rahu: 'Aquarius', Ketu: 'Leo' } });
  const t = skyRow({ slow: { Saturn: 'Pisces', Jupiter: 'Gemini', Rahu: 'Aquarius', Ketu: 'Leo' } });
  const alerts = detectAlertsForUser({
    natal: { moonSign: 'Taurus' }, skyYesterday: y, skyToday: t,
  });
  assert.equal(alerts.find(a => a.type === 'jupiter_ingress'), undefined);
});

test('detectAlertsForUser: full moon in native rashi fires', () => {
  const t = skyRow({
    moonSign: 'Taurus',
    phase: { elongation: 180, waxing: false, illumination: 100, isFullMoonWindow: true, isNewMoonWindow: false },
  });
  const alerts = detectAlertsForUser({
    natal: { moonSign: 'Taurus' }, skyYesterday: skyRow({}), skyToday: t,
  });
  const fm = alerts.find(a => a.type === 'full_moon_in_rashi');
  assert.ok(fm, `no full_moon_in_rashi: ${JSON.stringify(alerts)}`);
  assert.ok(fm.title.includes('Taurus'));
});

test('detectAlertsForUser: full moon NOT in native rashi does not fire', () => {
  const t = skyRow({
    moonSign: 'Scorpio',
    phase: { elongation: 180, waxing: false, illumination: 100, isFullMoonWindow: true, isNewMoonWindow: false },
  });
  const alerts = detectAlertsForUser({
    natal: { moonSign: 'Taurus' }, skyYesterday: skyRow({ moonSign: 'Libra' }), skyToday: t,
  });
  assert.equal(alerts.find(a => a.type === 'full_moon_in_rashi'), undefined);
});

test('detectAlertsForUser: sorts by severity descending', () => {
  // Trigger two: Jupiter 11th (sev 4) + full moon in rashi (sev 3).
  // Natal Moon Taurus (1); Jupiter to Pisces (11-th), Moon today also Taurus with full-moon phase.
  const y = skyRow({ slow: { Saturn: 'Pisces', Jupiter: 'Aquarius', Rahu: 'Aquarius', Ketu: 'Leo' } });
  const t = skyRow({
    moonSign: 'Taurus',
    slow: { Saturn: 'Pisces', Jupiter: 'Pisces', Rahu: 'Aquarius', Ketu: 'Leo' },
    phase: { elongation: 180, waxing: false, illumination: 100, isFullMoonWindow: true, isNewMoonWindow: false },
  });
  const alerts = detectAlertsForUser({
    natal: { moonSign: 'Taurus' }, skyYesterday: y, skyToday: t,
  });
  assert.ok(alerts.length >= 2);
  assert.ok(alerts[0].severity >= alerts[1].severity, `not sorted: ${JSON.stringify(alerts.map(a => a.severity))}`);
});

test('capForWeek: no history → both candidates kept', () => {
  const c = [{severity:4}, {severity:3}, {severity:2}];
  assert.equal(capForWeek(c, []).length, 2);
});

test('capForWeek: already at cap → empty', () => {
  const c = [{severity:4}];
  assert.equal(capForWeek(c, [{}, {}]).length, 0);
});

test('capForWeek: one-slot headroom returns one', () => {
  const c = [{severity:4}, {severity:3}];
  const kept = capForWeek(c, [{}]);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].severity, 4);
});

test('MAX_ALERTS_PER_WEEK is 2', () => {
  assert.equal(MAX_ALERTS_PER_WEEK, 2);
});
