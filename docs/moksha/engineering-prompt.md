# Moksha — make the content dynamic (v2)

You are working on **Moksha**, a Vedic astrology app (Flutter front end, Firestore back end, Razorpay subscriptions, Node.js RAG server). The new UI design is final. Every value in it is currently sample data for one person, "Priya". Your job is to replace that sample data with real values that change by user, moment, day, week, month and year, **without changing the layout, fonts, colours or spacing**.

Before you write code, read the repo and tell me: which of these values already exist, where they are calculated, and what is missing. Reuse what is there. Then follow the build order in section 11.

## 1. The one rule that matters most

Every piece of content is one of three kinds. Never mix them.

| Kind | Where it comes from | Example |
|---|---|---|
| **Calculated** | Astronomy code. Never the AI model | Moon in Rohini, 80% lit, Lagna Aquarius, 29.5 / 36 |
| **Written** | AI model, given only calculated facts | "Someone close needs you to listen, not fix." |
| **Fixed** | App strings, translated into English and Hindi | "Yesterday we said", "Did it happen?" |

The AI model must never calculate or guess a planet position, date, degree, house, score or price. If a fact is not in the input it receives, it must not appear in the text.

Calculation settings: sidereal zodiac, Lahiri ayanamsa, whole-sign houses, Vimshottari dasha. Use the same settings on every screen.

**Ephemeris choice** (pick one and record in §13): **Swiss Ephemeris** needs a paid commercial licence (~€750) to ship in a paid app — do not use the GPL version. Free alternatives: **Skyfield** (MIT, Python only — needs a server), **astronomy-engine** (MIT, has a Dart port — runs in Flutter), or an API such as **ProKerala** or **VedicRishiAstro** (subscription, no local deps, rate-limited). Default recommendation unless a decision is made: **astronomy-engine Dart** for client-side calc + a cached server fallback via a Cloud Function.

## 2. Everything that changes, by how often

### A. Set once per user (changes only if they edit birth details)

| Variable | Used on |
|---|---|
| `name`, `initials` | Home, Kundli, Guna Milan |
| `language` (en / hi) | Every screen |
| `gender` or preferred form (optional; see §13) | Hindi verbs: रखती / रखते हैं |
| `birthDate`, `birthTime`, `birthPlace`, `lat`, `lng`, `birthTimezone` | Kundli header, all calculations |
| `birthTimeAccuracy` (exact / rough / unknown) | Hides or marks Lagna and houses |
| `rashi` (Moon sign), `nakshatra`, `pada` | Home header, matching |
| `lagna` | Kundli |
| `d1`, `d9`, `d10` charts: sign, house and degree for 9 grahas | Kundli tabs: Rashi, Marriage, Career |
| `strongestArea` and its reason, one per chart | Kundli headline and sub-line |
| `grahaNotes`: 9 short meanings per chart | Kundli detail card |
| `firstInsight`: headline, reason, and the grahas to show | First insight |
| `dashaTimeline`: all start and end dates | Kundli mahadasha ring |
| `mulank`, its working ("2 + 5 = 7"), ruling graha, headline, "watch for" | Home, Mulank |

### B. Changes with the moment the app is opened

| Variable | Rule |
|---|---|
| `greeting` | Good morning 5 to 12, afternoon 12 to 17, evening from 17 |
| `dayLabel` | "Tonight" from 18:00 to 05:00, otherwise "Today" |
| `moonNakshatra`, `moonSign` now | Calculate for this exact minute, not for the date |
| `moonNextChangeAt` | Time the Moon leaves this nakshatra. Refresh the headline then |
| `moonIllumination`, `isWaxing` | Drives the Moon image on Home and Horoscope |
| `mahadashaProgress` | `(now - mahaStart) / (mahaEnd - mahaStart)`. Recompute daily |
| Internet, loading and error states | All screens |

**Important:** the Moon stays in a nakshatra for about a day but changes at any hour. Example, India time: it enters Rohini at 21:09 on 18 January 2027 and leaves at 18:54 on 19 January. A headline tied to the calendar date would be wrong for part of both days.

### C. Changes every day

| Variable | Used on |
|---|---|
| `todayDate` in the user's current timezone | Home, Horoscope |
| `homeHeadline` (see section 4) | Home |
| `threeLines` | Home |
| `yesterdayLine` and `yesterdayAnswer` | Home |
| `freeQuestionsLeft` | Home card, Ask Moksha, Question used |
| `dailyHoroscope`: headline, paragraph, main symbol | Horoscope, Today |
| `scores`: love, work, money, 0 to 5 | Horoscope |
| `luckyNumber`, `direction`, `colour` | Horoscope |
| `mulankToday`: short line and longer tip | Home, Mulank |
| Suggested questions | Ask Moksha |

### D. Changes every week, month or year

| Variable | How often |
|---|---|
| Horoscope, Week tab | Every Monday |
| Horoscope, Month tab | First of the month |
| Horoscope, Year tab | 1 January, or the user's birthday (**decision needed**) |
| Highlighted month on the Premium lotus ring | Monthly |
| Sun changes sign | About monthly |
| Mercury, Venus, Mars change sign | Every few weeks |
| Jupiter changes sign | About yearly |
| Rahu and Ketu change sign | About every 18 months |
| Saturn changes sign | About every 2.5 years |
| Antardasha changes | Months to a few years |
| Mahadasha changes | Recalculate on change, show `timeLeft` as "14 years 7 months" |
| **Transit alerts** (push notifications) | When a graha enters a sign that aspects a natal house; cap 2/week; Premium only |

Mercury, Venus, Mars, Jupiter and Saturn also turn retrograde. Calculate it; never assume it.

### E. Changes when the user does something

| Action | What changes |
|---|---|
| Asks a question | Chat history, answer, sources, follow-ups, questions left |
| Answers "Did it happen?" | Stored answer, shown state, future tone and topics |
| Answers "Does this sound like you?" | Stored answer, future topics |
| Takes a palm photo | `palmPhoto`, quality check, 4 line paths, 4 descriptions, 4 meanings, headline |
| Adds a partner | Partner chart, 8 koota scores, total, verdict, doshas |
| Taps a graha or chart tab | Selected graha, lit house, detail card |
| Pays, cancels, fails, renews | Plan, limits, paywall and Home states |

### F. Changes when the business decides (never hardcode)

`plans`, `prices`, `billingPeriod`, `trialAmount`, `trialDays`, `renewalDate`, `savingPercent` (calculate it from the real prices), benefits list, free-question limit. Read them from the server.

## 3. Screen by screen

| Screen | Variables | States to build |
|---|---|---|
| Welcome | `language` | English, Hindi |
| Birth details | All birth fields | Empty, filled, invalid date, place not found |
| Birth time unknown | `birthTimeAccuracy` | Each option |
| First insight | `firstInsight`, answer | Before and after answering |
| Home | Sections B and C | First day, normal, question used, premium, offline |
| Kundli | Three charts, headline, 9 grahas, dasha | Each tab, each graha, birth time unknown |
| Ask Moksha | Messages, sources, limit | Empty, thinking, answered, failed |
| Question used | Saved question, next reset time | Free user only |
| Horoscope | Section C, plus week, month, year | Each tab, Moon phase |
| Palm camera, blurred | Quality result | Good, blurred, too dark, no hand, no permission |
| Palm reading | Lines and meanings | Which hand, unclear line |
| Partner details | Partner birth fields | Birth time unknown |
| Guna Milan | 8 scores, total, verdict | Score bands, dosha present or not |
| Mulank | Number, working, graha, today | Numbers 1 to 9 |
| Premium | Section F, current month | Free, trial, active, expired |
| Payment failed | `failureReason` | Low balance, not approved, bank error, unknown |

### Image assets, by screen

- **Moon image** (Home + Horoscope): follows real phase. 8 variants in `assets/moon/{new|waxing-crescent|first-quarter|waxing-gibbous|full|waning-gibbous|last-quarter|waning-crescent}.webp`.
- **Mulank image**: follows the ruling graha. Reuses `assets/grahas/{planet}.webp`.
- **First insight picture**: shows the grahas named in the sentence (overlapping real photos, as in `RealFirstInsight.dc.html`).
- **Horoscope picture**: follows the symbol of the current nakshatra. 27 needed: `assets/nakshatra/{name-slug}.webp`. Fallback: `assets/nakshatra/_neutral.webp` if the specific asset is missing from the build.
- **Premium screen lotus + month wheel**: fixed lotus; month wheel highlights the current calendar month.

## 4. The Home headline

"The Moon is in Rohini, your birth star" is true for only about one day in 27. Every other day needs its own headline. Pick the first rule that matches.

Let `birth` and `now` be nakshatra numbers from 0 to 26:

- `tara = ((now - birth + 27) % 27) % 9 + 1`
- `moonHouse = ((moonSignNow - moonSignBirth + 12) % 12) + 1`

| Order | Condition | Headline direction |
|---|---|---|
| 1 | `now == birth` | The Moon is in {nakshatra}, your birth star |
| 2 | Full Moon or new Moon within 12 hours | Lead with the full or new Moon |
| 3 | `moonHouse == 8` | A day to go slowly. Never frightening |
| 4 | `tara` is 2, 4, 6, 8 or 9 (Sampat/Kshema/Sadhaka/Mitra/Ati-Mitra) | A supportive day: name what it helps |
| 5 | `tara` is 1, 3, 5 or 7 (Janma/Vipat/Pratyak/Naidhana) | A quieter day: name what to go easy on |

Keep it to 60 characters or fewer in English and 45 in Hindi, so it fits two lines beside the Moon.

## 5. "Yesterday we said"

1. Choose one of yesterday's three lines and save which one.
2. It must be something the user can check. "A talk you were avoiding gets easier" works. "The universe is with you" does not.
3. Buttons: Yes, Partly, No. After a tap: when the gap is 1 day, "Noted. Three new lines tomorrow." — when the gap is >1 day (see rule 5), just "Noted."
4. Hide the card on the user's first day.
5. If they did not open the app yesterday, use the last day they did: "On Tuesday we said". Hide it after 7 days.
6. Never change a past line. Never show a success rate unless it is calculated from real answers.

## 6. Rules for AI-written text

Send the model only the facts it needs, for example:

```json
{
  "task": "home_daily",
  "language": "en",
  "date": "2027-01-18",
  "user": { "rashi": "Taurus", "nakshatra": "Rohini", "lagna": "Aquarius", "gender": "female" },
  "today": { "moonSign": "Taurus", "moonNakshatra": "Rohini", "moonHouseFromRashi": 1, "tara": 1, "illumination": 80, "waxing": true },
  "dasha": { "maha": "Jupiter", "endsOn": "2041-09-03" },
  "avoidRepeating": ["lines from the last 14 days"]
}
```

It must return only this, checked before saving:

```json
{
  "headline": "string, max 60 characters",
  "lines": ["max 45 characters", "max 45 characters", "max 45 characters"],
  "checkableLine": 0,
  "mulankToday": "string, max 28 characters",
  "factsUsed": ["moonNakshatra", "tara"],
  "sources": []
}
```

- Plain, warm and specific. Guidance, not a verdict.
- Never predict death, illness, pregnancy, divorce, accidents or court results.
- Never promise money or tell someone to take a loan, invest, leave a job or stop medicine.
- If a user writes about self-harm, abuse or an emergency, stop the reading and show support options.
- **Sources must come from the RAG server.** For the "Ask Moksha" flow and any text that cites "Brihat Parashara" / "Phaladeepika", call the existing `vedastro-rag-server` via `/retrieve?query=…` and set `sources[]` to document ids it returned. Never display a citation that was not retrieved.
- Write Hindi directly in Hindi. Do not translate the English line. If gender is unknown, use wording that works for everyone.
- If the result fails a check, retry once, then use a pre-written line that matches the same rule in section 4.

**Model config (locked for reproducibility):** `model: claude-haiku-5-5`, `temperature: 0.4`, `seed: hash(uid + date + task)`. The same input on the same day must produce the same output; this is what makes "Yesterday we said" work across devices.

## 7. Storing and refreshing

Suggested structure. Adapt it to what already exists:

```
users/{uid}/profile/current        name, language, birth details, accuracy
users/{uid}/chart/current          d1, d9, d10, dasha, mulank, calcVersion
users/{uid}/daily/{yyyy-mm-dd}     headline, lines, horoscope, scores, yesterdayAnswer
users/{uid}/periods/{week|month|year key}
users/{uid}/chats/{chatId}/messages/{messageId}
users/{uid}/palms/{palmId}
users/{uid}/matches/{matchId}
users/{uid}/subscription/current   plan, status, renewalDate (webhook-written)
sky/{yyyy-mm-dd-utc}               positions and change times, UTC-keyed, shared across users
```

- Create a user's daily content once and save it. Opening the app five times must show the same lines.
- **`sky/*` is keyed by UTC date.** Moon ingress is a global moment. Client resolves local display date on read.
- If birth details change, recalculate the chart, bump `calcVersion`, delete today's and future `daily/*` and `periods/*`, clear partner match cache. Keep past days as they were.
- `users/{uid}/subscription/current`, updated by verified Razorpay webhooks, decides who is premium. Never trust the app's own payment callback.
- Use the existing `rate_limits` records for question limits, checked on the server.

## 8. Dates, times and places

- Calculate the birth chart with the timezone in force **at the birth place on that date** — includes historical DST where applicable (IANA tzdata). India never had DST so Varanasi is UTC+5:30 always; London 1996 did observe BST.
- Show daily content in the timezone **where the user is now**.
- Store times in UTC with the timezone name beside them.
- Format dates, numbers and ₹ amounts for the chosen language.
- Refresh Home when the app returns to the front on a new day, or after `moonNextChangeAt`.

## 9. Situations to handle

1. Birth time unknown: no Lagna, houses, D9 or D10. Show Rashi, nakshatra and Mulank.
2. Birth time unknown and the Moon changed sign or nakshatra that day: say it is uncertain and show both.
3. Several grahas in one house: the chart must fit up to 7.
4. An empty house, or a graha exactly on a sign boundary.
5. Long names, one-word names, and names in Hindi script.
6. No connection: show the last saved day with its date.
7. Subscription ends in the middle of a chat.
8. The user travels to another timezone.
9. Two devices open on the same account.
10. A partner's details are deleted on request.
11. **29 Feb birthdays** in non-leap years: rule for Year tab reset — pick 28 Feb (default) or 1 Mar; store the chosen date.
12. **Anti-meridian / IDL** birth places: use IANA tz, not longitude.

## 10. What must stay fixed

Layout, fonts, colours, spacing, images' style and opacity, section order on Home, navigation, button labels, and these headings: "Ask Moksha anything", "Yesterday we said", "Did it happen?", "Does this sound like you?". Put every fixed string in the English and Hindi language files.

## 11. Build order

1. Report what already exists in the repo and what is missing.
2. **Birth chart calculation**, with the tests in §12. (Gate: tests pass within 0.1°.)
3. Shared daily sky (Cloud Function), Moon phase and change times.
4. Move all fixed text into language files.
5. Home: headline rules, three lines, yesterday card, question limit.
6. Kundli with three charts and dasha.
7. Horoscope: day, then week, month, year.
8. Mulank, palm, matching.
9. Plans, prices and payment states.
10. Empty, loading, offline and error states everywhere.

After each step, show me what changed and wait for my go-ahead.

## 12. Tests: sample user "Priya"

Birth: 25 March 1996, 04:17, Varanasi (25.3176 N, 82.9739 E), UTC+5:30. Allow a difference of 0.1 degree.

**NOTE:** These values match the mockups. Before locking them as a TDD gate, recompute them from the chosen ephemeris. If the ephemeris differs by more than 0.1°, update this table AND the Priya data in the mocks — not the ephemeris.

| Check | Expected (from mocks, verify before locking) |
|---|---|
| Lagna, D1 / D9 / D10 | Aquarius / Scorpio / Pisces |
| Moon | Taurus 17.4°, Rohini, 4th house |
| Jupiter | Sagittarius 21.4°, 11th house |
| Venus | Aries 26.5°, 3rd house |
| Rahu / Ketu | Virgo 24.2°, 8th house / Pisces 24.2°, 2nd house |
| Grahas in the 2nd house | Sun, Mars, Mercury, Saturn, Ketu |
| Jupiter mahadasha | September 2025 to September 2041 |
| Mulank | 7, because 2 + 5 = 7 |
| 18 January 2027, 22:00 India time | Moon in Rohini, about 80% lit, waxing |
| 19 January 2027, 20:00 India time | Moon in Mrigashira, so the birth-star headline must **not** show |

Also test one user born near midnight, one born outside India with DST applicable, one with no birth time, and one in Hindi.

## 13. Decisions I still need to make. Ask me, do not guess

1. **Ephemeris** — Swiss Ephemeris (commercial, ~€750), astronomy-engine Dart (free, MIT), or a paid API (ProKerala)?
2. Final plans and prices. The design shows ₹99 a month, ₹688 a year and ₹1 for 7 days, but these are placeholders.
3. How many free questions, and whether they reset daily at midnight.
4. Whether Year tab starts on 1 January or the user's birthday.
5. Whether to ask for gender, or write Hindi that avoids it.
6. How lucky number, direction and colour are chosen. Use one written rule, not random values.
7. Which matching table to use for Guna Milan. Traditions differ on some scores, so an astrologer must approve it.
8. **Mangalik (Mars dosha)** handling in Guna Milan — show-only, score penalty, or verdict override?
9. **Palm reading backend** — on-device TFLite model, server API (which?), or rule-based stub for v1?
10. How long palm photos are kept.
11. 29 Feb birthday → Year tab date: 28 Feb or 1 Mar?
