// Home-daily engine: deterministic facts + headline rule + prompt.
//
// This module does NOT call Gemini and does NOT write to Firestore.
// index.js wires those in — the engine stays pure so lib tests can run
// without the server, Firebase or a model key.
//
// The split the prompt-spec insists on (docs/moksha/engineering-prompt.md
// §1): calculated facts come from here, written text comes from the AI,
// fixed strings come from the Flutter locale files. Never mix.

const { getKundli, Observer } = require('@prisri/jyotish');

// Sidereal nakshatra names in order. Index 0 = Ashwini, 26 = Revati.
const NAKSHATRAS = [
  'Ashwini', 'Bharani', 'Krittika', 'Rohini', 'Mrigashira', 'Ardra',
  'Punarvasu', 'Pushya', 'Ashlesha', 'Magha', 'Purva Phalguni', 'Uttara Phalguni',
  'Hasta', 'Chitra', 'Swati', 'Vishakha', 'Anuradha', 'Jyeshtha',
  'Mula', 'Purva Ashadha', 'Uttara Ashadha', 'Shravana', 'Dhanishta',
  'Shatabhisha', 'Purva Bhadrapada', 'Uttara Bhadrapada', 'Revati',
];

// Rashi (sign) order. Index 0 = Aries, 11 = Pisces.
const SIGNS = [
  'Aries', 'Taurus', 'Gemini', 'Cancer', 'Leo', 'Virgo',
  'Libra', 'Scorpio', 'Sagittarius', 'Capricorn', 'Aquarius', 'Pisces',
];

const NAK_SPAN_DEG = 360 / 27;  // 13.333...°
// Approximate mean Moon motion in degrees/day. Used for cheap time
// estimates when a minute-accurate value doesn't justify a bisection.
// Real motion wobbles between ~11.8 and ~15.4°/day; this 13.2 figure is
// close enough for a "next nakshatra at ~..." headline refresh hint.
const MOON_DEG_PER_DAY = 13.2;

function nakshatraIndex(name) {
  const i = NAKSHATRAS.indexOf(name);
  return i >= 0 ? i : null;
}
function signIndex(name) {
  const i = SIGNS.indexOf(name);
  return i >= 0 ? i : null;
}

// Tara 1..9. Classical: 1=Janma, 2=Sampat, 3=Vipat, 4=Kshema,
// 5=Pratyak, 6=Sadhaka, 7=Naidhana (vadha), 8=Mitra, 9=Ati-Mitra.
// §4 groups 2/4/6/8/9 as supportive and 1/3/5/7 as challenging.
function computeTara(birthNakIdx, nowNakIdx) {
  if (birthNakIdx == null || nowNakIdx == null) return null;
  return ((((nowNakIdx - birthNakIdx) % 27) + 27) % 27) % 9 + 1;
}

// Moon house from Rashi (natal Moon sign).
// 1..12, counted anti-clockwise so Moon in own Rashi = house 1.
function moonHouseFromRashi(birthSignIdx, nowSignIdx) {
  if (birthSignIdx == null || nowSignIdx == null) return null;
  return (((nowSignIdx - birthSignIdx) % 12) + 12) % 12 + 1;
}

// A thin wrapper over getKundli for the specific slice of data the Home
// headline uses. Observer barely matters for the Moon's sidereal
// longitude (geocentric) but the library insists on one; if we were
// given the user's birth coords, we pass those, otherwise we default to
// a fixed anchor so cache keys stay stable per-user-per-day.
function moonSnapshotAt(date, observer) {
  const chart = getKundli(date, observer);
  const moon = chart.planets.Moon;
  const sunLong = chart.planets.Sun.longitude;
  const moonLong = moon.longitude;
  // Elongation east of Sun in 0..360. Full = 180, New = 0 or 360.
  const elongation = ((moonLong - sunLong) % 360 + 360) % 360;
  return {
    longitude: moonLong,
    signName: moon.rashiName,
    signIndex: signIndex(moon.rashiName),
    nakshatraName: moon.nakshatra,
    nakshatraIndex: nakshatraIndex(moon.nakshatra),
    degreeInSign: moonLong % 30,
    waxing: elongation < 180,
    illumination: Math.round((1 - Math.cos((elongation * Math.PI) / 180)) * 50),
    elongation,
  };
}

// When will the Moon cross into the next nakshatra after `fromDate`?
// Cheap rate-based estimate — good to ~15 minutes, which is the
// precision a "refresh at..." hint needs. Exact-time code can live
// elsewhere when a bisection is justified.
function estimateNextNakshatraChange(moonLong, fromDate) {
  const currentIdx = Math.floor(moonLong / NAK_SPAN_DEG);
  const nextBoundaryDeg = (currentIdx + 1) * NAK_SPAN_DEG;
  const degToGo = nextBoundaryDeg - moonLong;
  const daysToGo = degToGo / MOON_DEG_PER_DAY;
  return new Date(fromDate.getTime() + daysToGo * 86400 * 1000);
}

// Compute the full fact packet the headline rule and the prompt need.
// Observer is required because the library demands one; use the user's
// birth coords or a fixed anchor.
function computeFacts({ birthNakshatra, birthRashi, now, observer }) {
  const snapshot = moonSnapshotAt(now, observer);
  return factsFromSnapshot({ birthNakshatra, birthRashi, now, snapshot });
}

// Same shape as computeFacts but takes an already-computed Moon
// snapshot (from the shared sky row) instead of calling getKundli.
// The snapshot must match moonSnapshotAt()'s return shape — the
// sky/{date}-utc rows carry it as atMidnightUtc.moon + moonPhase.
function factsFromSnapshot({ birthNakshatra, birthRashi, now, snapshot, nextIngressAt }) {
  const birthNakIdx = nakshatraIndex(birthNakshatra);
  const birthSignIdx = signIndex(birthRashi);
  const tara = computeTara(birthNakIdx, snapshot.nakshatraIndex);
  const moonHouse = moonHouseFromRashi(birthSignIdx, snapshot.signIndex);
  return {
    date: now.toISOString(),
    moonSignNow: snapshot.signName,
    moonNakshatraNow: snapshot.nakshatraName,
    moonLongitude: snapshot.longitude,
    moonIllumination: snapshot.illumination,
    waxing: snapshot.waxing,
    nextNakshatraAt: nextIngressAt
      || estimateNextNakshatraChange(snapshot.longitude, now).toISOString(),
    birthNakshatra,
    birthRashi,
    tara,
    moonHouseFromRashi: moonHouse,
    isFullMoonWindow: typeof snapshot.isFullMoonWindow === 'boolean'
      ? snapshot.isFullMoonWindow
      : Math.abs(snapshot.elongation - 180) < 8,
    isNewMoonWindow: typeof snapshot.isNewMoonWindow === 'boolean'
      ? snapshot.isNewMoonWindow
      : snapshot.elongation < 8 || snapshot.elongation > 352,
  };
}

// Normalize a sky row's Moon block into the moonSnapshotAt() shape so
// factsFromSnapshot can consume either. Fields are renamed from the
// written row's (moon.sign, moon.nakshatra) to the live snapshot's
// (signName, nakshatraName), keeping the engine symmetric.
function snapshotFromSkyRow(skyRow) {
  if (!skyRow || !skyRow.atMidnightUtc || !skyRow.atMidnightUtc.moon) return null;
  const m = skyRow.atMidnightUtc.moon;
  const p = skyRow.atMidnightUtc.moonPhase || {};
  return {
    longitude: m.longitude,
    signName: m.sign,
    signIndex: typeof m.signIndex === 'number' ? m.signIndex : signIndex(m.sign),
    nakshatraName: m.nakshatra,
    nakshatraIndex: typeof m.nakshatraIndex === 'number' ? m.nakshatraIndex : nakshatraIndex(m.nakshatra),
    degreeInSign: m.degreeInSign,
    waxing: p.waxing,
    illumination: p.illumination,
    elongation: p.elongation,
    isFullMoonWindow: p.isFullMoonWindow,
    isNewMoonWindow: p.isNewMoonWindow,
  };
}

// Pick the first §4 rule that matches. Returns a rule descriptor the
// prompt builder uses verbatim — no re-interpretation on the AI side.
function pickRule(facts) {
  if (facts.birthNakshatra && facts.moonNakshatraNow === facts.birthNakshatra) {
    return { name: 'birth_star', note: `Moon returns to your birth star ${facts.birthNakshatra}` };
  }
  if (facts.isFullMoonWindow) {
    return { name: 'full_moon', note: `Full Moon within ~12h${facts.moonNakshatraNow ? ` in ${facts.moonNakshatraNow}` : ''}` };
  }
  if (facts.isNewMoonWindow) {
    return { name: 'new_moon', note: 'New Moon within ~12h — a fresh start' };
  }
  if (facts.moonHouseFromRashi === 8) {
    return { name: 'house_8', note: 'Moon in 8th from Rashi — a day to go slowly, not frightening' };
  }
  if ([2, 4, 6, 8, 9].includes(facts.tara)) {
    return { name: 'tara_favourable', note: `Favourable tara ${facts.tara} — supportive day` };
  }
  if ([1, 3, 5, 7].includes(facts.tara)) {
    return { name: 'tara_challenging', note: `Challenging tara ${facts.tara} — quieter day` };
  }
  // Only reachable when birth-chart data is missing.
  return { name: 'generic', note: 'General guidance' };
}

// Maximum output lengths. English and Hindi diverge because Devanagari
// renders wider per-character and the Home header's two-line budget is
// the same physical width.
const LIMITS = {
  english: { headline: 60, line: 45, mulank: 28 },
  hindi:   { headline: 45, line: 38, mulank: 22 },
  hinglish:{ headline: 55, line: 42, mulank: 26 },
};

const JSON_SCHEMA = {
  type: 'object',
  properties: {
    headline: { type: 'string' },
    lines: { type: 'array', items: { type: 'string' }, minItems: 3, maxItems: 3 },
    checkableLine: { type: 'integer', minimum: 0, maximum: 2 },
    mulankToday: { type: 'string' },
    factsUsed: { type: 'array', items: { type: 'string' } },
  },
  required: ['headline', 'lines', 'checkableLine', 'mulankToday', 'factsUsed'],
};

function buildPrompt({ facts, language, rule, user, avoidRepeating }) {
  const limits = LIMITS[language] || LIMITS.english;
  const langNote = language === 'hindi'
    ? 'Write in Hindi (Devanagari). Do not transliterate. If gender is unknown, use wording that does not require a gendered verb.'
    : language === 'hinglish'
    ? 'Write in Hinglish (Hindi mixed with English, Roman script).'
    : 'Write in plain English.';

  return [
    'You are Moksha, writing a short Vedic-astrology home-screen read for one user on one day.',
    '',
    'Strict rules:',
    '- Use ONLY the facts below. Do not invent any planet position, degree, house, date or dasha.',
    '- Plain, warm and specific. Guidance, not a verdict.',
    '- Never predict death, illness, pregnancy, divorce, accidents or legal results.',
    '- Never promise money or tell the user to take a loan, invest, leave a job, or stop medicine.',
    `- ${langNote}`,
    `- Headline max ${limits.headline} characters.`,
    `- Each of the 3 lines max ${limits.line} characters.`,
    `- One of the 3 lines MUST be something the user can check by evening (a conversation that happens, a message that arrives, a decision that settles). Set checkableLine to its 0-based index.`,
    `- Mulank line max ${limits.mulank} characters.`,
    '- factsUsed: list the keys from the facts packet below that you drew on.',
    '',
    `Rule for today: ${rule.name} — ${rule.note}`,
    '',
    'Facts:',
    JSON.stringify({
      date: facts.date.slice(0, 10),
      moonSign: facts.moonSignNow,
      moonNakshatra: facts.moonNakshatraNow,
      moonHouseFromRashi: facts.moonHouseFromRashi,
      tara: facts.tara,
      illumination: facts.moonIllumination,
      waxing: facts.waxing,
      isFullMoon: facts.isFullMoonWindow,
      isNewMoon: facts.isNewMoonWindow,
      user: {
        rashi: user.rashi,
        nakshatra: user.nakshatra,
        lagna: user.lagna,
        gender: user.gender || null,
      },
      dasha: user.dasha ? { maha: user.dasha.mahadasha, endsOn: user.dasha.mahadashaEndLong } : null,
    }, null, 2),
    '',
    avoidRepeating && avoidRepeating.length
      ? `Do not repeat these recent lines verbatim or near-verbatim:\n${avoidRepeating.slice(0, 20).map(l => '- ' + l).join('\n')}`
      : '',
    '',
    'Respond with JSON matching the schema.',
  ].filter(Boolean).join('\n');
}

// Character length validator. Uses Array.from so surrogate pairs and
// Devanagari conjuncts aren't double-counted as two characters.
function charLen(s) { return Array.from(String(s || '')).length; }

function validateResponse(obj, language) {
  const limits = LIMITS[language] || LIMITS.english;
  const errors = [];
  if (!obj || typeof obj !== 'object') return { ok: false, errors: ['not an object'] };
  if (!obj.headline) errors.push('missing headline');
  else if (charLen(obj.headline) > limits.headline) errors.push(`headline too long (${charLen(obj.headline)} > ${limits.headline})`);
  if (!Array.isArray(obj.lines) || obj.lines.length !== 3) errors.push('lines must be exactly 3');
  else obj.lines.forEach((l, i) => {
    if (!l) errors.push(`lines[${i}] empty`);
    else if (charLen(l) > limits.line) errors.push(`lines[${i}] too long (${charLen(l)} > ${limits.line})`);
  });
  if (!Number.isInteger(obj.checkableLine) || obj.checkableLine < 0 || obj.checkableLine > 2) {
    errors.push('checkableLine must be 0, 1 or 2');
  }
  if (!obj.mulankToday) errors.push('missing mulankToday');
  else if (charLen(obj.mulankToday) > limits.mulank) errors.push(`mulankToday too long (${charLen(obj.mulankToday)} > ${limits.mulank})`);
  if (!Array.isArray(obj.factsUsed)) errors.push('factsUsed must be an array');
  return { ok: errors.length === 0, errors };
}

// Pre-written fallbacks per rule × language. Used when the AI fails
// twice. They cite nothing — they only soothe the empty state.
const FALLBACKS = {
  english: {
    birth_star: {
      headline: 'The Moon is in your birth star today',
      lines: ['Finish something you care about.', 'An old thread may come back.', 'Rest early tonight.'],
      checkableLine: 1,
      mulankToday: 'A good day to begin.',
    },
    full_moon: {
      headline: 'Full Moon — feelings run high',
      lines: ['Let a feeling pass before you act.', 'Someone needs you to listen.', 'Avoid big decisions tonight.'],
      checkableLine: 1,
      mulankToday: 'Steady, then move.',
    },
    new_moon: {
      headline: 'New Moon — a quiet beginning',
      lines: ['Plant a small intention today.', 'One task done is enough.', 'A soft day, not a loud one.'],
      checkableLine: 1,
      mulankToday: 'Start small.',
    },
    house_8: {
      headline: 'A day to go slowly',
      lines: ['Nothing urgent is truly urgent today.', 'A delay is a kindness.', 'Rest before you plan.'],
      checkableLine: 1,
      mulankToday: 'Slow and kind.',
    },
    tara_favourable: {
      headline: 'A supportive day for your plans',
      lines: ['One real step forward is enough.', 'Help arrives through someone known.', 'Say yes to what feels light.'],
      checkableLine: 1,
      mulankToday: 'Momentum, gently.',
    },
    tara_challenging: {
      headline: 'A quieter day — go easy',
      lines: ['Postpone what can wait a day.', 'A small no protects a big yes.', 'Guard your evening.'],
      checkableLine: 0,
      mulankToday: 'Less, done well.',
    },
    generic: {
      headline: 'A steady day for you',
      lines: ['Do one thing that matters.', 'Reach out to one person.', 'Protect your rest.'],
      checkableLine: 1,
      mulankToday: 'One thing at a time.',
    },
  },
  // Keeps Hindi minimal — Hindi content should be authored by a human
  // translator; these are placeholders so the empty state still reads.
  hindi: {
    birth_star:      { headline: 'आज चंद्रमा आपके नक्षत्र में है', lines: ['कुछ अधूरा पूरा करें।', 'पुराना रिश्ता लौट सकता है।', 'जल्दी विश्राम करें।'], checkableLine: 1, mulankToday: 'शुरुआत का दिन।' },
    full_moon:       { headline: 'पूर्णिमा — मन भरा हुआ', lines: ['प्रतिक्रिया से पहले रुकें।', 'किसी को सुनना है।', 'आज बड़े निर्णय नहीं।'], checkableLine: 1, mulankToday: 'ठहर कर चलें।' },
    new_moon:        { headline: 'अमावस्या — नरम शुरुआत', lines: ['एक छोटा संकल्प लें।', 'एक काम पूरा हो तो काफ़ी है।', 'आज शांत दिन।'], checkableLine: 1, mulankToday: 'छोटे से शुरू।' },
    house_8:         { headline: 'धीमे चलने का दिन', lines: ['कुछ भी इतना ज़रूरी नहीं।', 'थोड़ा रुकना ठीक है।', 'योजना बाद में।'], checkableLine: 1, mulankToday: 'धीरे, सहजता से।' },
    tara_favourable: { headline: 'अनुकूल दिन — बढ़ें', lines: ['एक सच्चा कदम बहुत है।', 'परिचित से मदद मिलेगी।', 'जो हल्का लगे, स्वीकारें।'], checkableLine: 1, mulankToday: 'धीमी गति।' },
    tara_challenging:{ headline: 'शांत दिन — संभलें', lines: ['रुक सकने वाला टाल दें।', 'छोटा ना, बड़ा हाँ बचाता है।', 'शाम बचाएँ।'], checkableLine: 0, mulankToday: 'कम, पर अच्छा।' },
    generic:         { headline: 'स्थिर दिन', lines: ['एक सार्थक काम करें।', 'एक व्यक्ति से मिलें।', 'आराम रखें।'], checkableLine: 1, mulankToday: 'एक बार में एक।' },
  },
  hinglish: {
    birth_star:      { headline: 'Aaj Moon aapke birth star mein hai', lines: ['Kuch adhoora poora karein.', 'Purani baat lot sakti hai.', 'Jaldi so jaana.'], checkableLine: 1, mulankToday: 'Shuru karne ka din.' },
    full_moon:       { headline: 'Full Moon — feelings tez', lines: ['React karne se pehle rukein.', 'Koi aapki sunna chahta hai.', 'Aaj bade decisions nahi.'], checkableLine: 1, mulankToday: 'Ruk kar chalein.' },
    new_moon:        { headline: 'New Moon — nayi shuruat', lines: ['Ek chhota sankalp lein.', 'Ek kaam bhi kafi hai.', 'Aaj shaant din.'], checkableLine: 1, mulankToday: 'Chhote se shuru.' },
    house_8:         { headline: 'Dheere chalne ka din', lines: ['Kuch bhi itna urgent nahi.', 'Thodi deri bhi theek.', 'Plan baad mein.'], checkableLine: 1, mulankToday: 'Dheere, nazuk.' },
    tara_favourable: { headline: 'Supportive din — aage badhein', lines: ['Ek sachcha kadam bahut.', 'Jaan-pehchaan se madad.', 'Jo halka lage, karein.'], checkableLine: 1, mulankToday: 'Dheere momentum.' },
    tara_challenging:{ headline: 'Shaant din — sambhal ke', lines: ['Ruk sakne wala taal dein.', 'Chhota naa, bada haan bachaata hai.', 'Shaam bachayein.'], checkableLine: 0, mulankToday: 'Kam, par achcha.' },
    generic:         { headline: 'Steady din', lines: ['Ek meaningful kaam karein.', 'Ek person se milein.', 'Rest zaroori.'], checkableLine: 1, mulankToday: 'Ek-ek karke.' },
  },
};

function fallbackLines(rule, language) {
  const pack = FALLBACKS[language] || FALLBACKS.english;
  const picked = pack[rule.name] || pack.generic;
  return {
    headline: picked.headline,
    lines: picked.lines.slice(),
    checkableLine: picked.checkableLine,
    mulankToday: picked.mulankToday,
    factsUsed: ['fallback', rule.name],
    _fallback: true,
  };
}

module.exports = {
  NAKSHATRAS, SIGNS, NAK_SPAN_DEG,
  nakshatraIndex, signIndex,
  computeTara, moonHouseFromRashi,
  moonSnapshotAt, estimateNextNakshatraChange,
  computeFacts, factsFromSnapshot, snapshotFromSkyRow,
  pickRule, buildPrompt, validateResponse,
  JSON_SCHEMA, LIMITS, fallbackLines,
  _FALLBACKS: FALLBACKS,
};
