# Moksha — dynamic-content audit

Step 1 of the build order, run against the current repos.

## Verdict

**Not greenfield.** About 70% of what the dynamic-content prompt asks for already ships. The real work is wiring new UI in the Flutter screens to existing server data, plus a short list of gaps (headline engine, "Yesterday we said", First Insight, sky collection, model-config lock).

## Scope

- `sarvesh973/vedastro-ai` — Flutter app, Riverpod state, Firebase Auth/Firestore, Razorpay. Pubspec names `google_generative_ai` (Gemini client).
- `sarvesh973/vedastro-rag-server` — Node.js/Express, 5700 lines of `index.js`, 38 MB `knowledge_base.json` of BPHS + Phaladeepika chunks, cron-driven horoscope pre-generation, Razorpay webhook with signature verification.
- Chart engine: `@prisri/jyotish` with a hand-written Lahiri ayanamsa correction in `lib/ayanamsa-correction.js` (pending upstream fix `prisriorg/jyotish#1`).

## What already exists

### Calculation layer (RAG server)

| Dynamic-content spec | Status | Location |
|---|---|---|
| Birth chart D1 + D9 (Navamsha) + D10 (Dasamsa) | **Built** | `index.js:1194` `calculateChart()`; output has `d9Navamsha`, `d10Dasamsa` |
| Lahiri ayanamsa, whole-sign houses, sidereal | **Built** | `lib/ayanamsa-correction.js` patches the upstream library before any chart runs |
| Mahadasha + antardasha timelines | **Built** | `chart.dasha.mahadashas[]` with full start/end |
| Mahadasha end date, formatted | **Built** | `chart.dasha.mahadashaEnd`, `mahadashaEndLong` |
| Nakshatra + pada per planet | **Built** | `chart.data[planet].nakshatra` |
| Retrograde flag | **Built** | `isRetrograde` on each planet |
| Combust flag | **Built** | `combustTag` in formatted output |
| Lagna sign + degree + nakshatra + lord | **Built** | `chart.ascendant.{sign,degree,nakshatra,lord}` |
| Mulank (number + working + ruling graha) | **Built** | `lib/mulank.js` + `/mulank/*` routes + tests |
| Ashtakoot (8 kootas + total) | **Built** | `lib/ashtakoot.js` + tests |
| Yogas, karakas, shadbala, ashtakavarga | **Built** | separate lib modules |
| Rules engine (10 topics) | **Built** | `lib/rules/{health,career,marriage,…}.js` + `evaluator.js` |
| Transits | **Built** | `lib/transits.js` |
| Celebrity-chart validation suite | **Built** | `lib/validation/{runner,celebrity-charts}.js` |

### Daily content pipeline

| Spec | Status | Location |
|---|---|---|
| Server-cached horoscope per (sign × period × language) | **Built** | `/horoscope/cached` + in-memory `horoscopeCache` Map |
| Languages: English, Hindi, Hinglish | **Built** | `HOROSCOPE_LANGUAGES` — note: **three**, not two |
| Cron pre-generation at 00:00 IST | **Built** | daily/tomorrow nightly, weekly Sun, monthly 1st |
| Kundli auto-readings (D1 main / D9 / D10) | **Built** | separate `insight` quota (5/day) so they don't burn the user's 1 free chat |
| RAG retrieval + MMR diversity | **Built** | `findRelevantChunks` + `selectDiverseChunks` (MMR lambda 0.7) |
| Response caching with TTL | **Built** | horoscope cache + admin cache (`lib/admin-cache.js`) |

### Business layer

| Spec | Status | Notes |
|---|---|---|
| Razorpay orders + verification + webhooks | **Built** | `/order/create`, `/order/verify`, `/subscription/webhook` with HMAC signature check |
| Rate-limit per UID per action | **Built** | `rateLimit(auth, 'chat' \| 'chart' \| 'insight' \| 'horoscope' \| 'search')` |
| Free = 1 chat LIFETIME | **Built** | contradicts spec §2C "freeQuestionsLeft" daily assumption — see gaps |
| Install attribution (Play Store referrer) | **Built** | `/install`, `/get?src=…` |
| Admin dashboard + overview APIs | **Built** | `admin_v2.html` + `/admin/api/*` |
| Firestore server-only writes for `usage`, `subscriptions`, `horoscope_cache`, `vedic_texts` | **Built** | `firestore.rules` |
| Partner/family profiles | **Built** | `users/{uid}/family/{profileId}` in rules; model `user_profile.dart` reused |

### Flutter screens (every design mock has a current screen)

| Design mock | Current Flutter screen |
|---|---|
| `RealWelcome` | `onboarding_screen.dart` + `language_selection_screen.dart` |
| `RealBirthDetails`, `HiBirthDetails` | `user_details_screen.dart` |
| `RealBirthTime` (unknown-time) | Partially in `user_details_screen.dart` — see gaps |
| `RealFirstInsight` | **Missing** |
| `RealHomeTaurus` | `home_screen.dart` |
| `RealKundliChart` (D1/D9/D10 tabs) | `kundli_screen.dart` + `widgets/kundli_chart.dart` |
| `RealAskMoksha` | `chat_screen.dart` |
| `RealQuestionUsed` | handled inline in `chat_screen.dart` |
| `RealHoroscopeToday` | `horoscope_screen.dart` |
| `RealPalmCamera` | `palm_upload_screen.dart` |
| `RealPalmBlurry` | partial — see gaps |
| `RealPalmReading` | `palm_result_screen.dart` + `palm_chat_screen.dart` |
| `RealPartner` | `edit_profile_screen.dart` (uses `family` subcollection) |
| `RealGunaMilan` | `compat_screen.dart` |
| Mulank | `mulank_screen.dart` + `widgets/mulank_card.dart` |
| `RealPremium` | `paywall_screen.dart` + `subscription_screen.dart` |
| `RealPaymentFailed` | handled in payment service |

## Gaps (what to build)

### Server (vedastro-rag-server)

1. **Home headline engine (§4 of prompt).** No endpoint today picks a headline by the tara / moonHouse ruleset. Horoscope is per-sign only; nothing ties to the user's natal nakshatra. **Build:** `POST /home/daily` → returns `{headline, lines[3], checkableLine, mulankToday, factsUsed[], sources[]}` per user. Reuses the cron infrastructure; keyed by `uid + yyyy-mm-dd-ist`.
2. **Shared sky collection.** Moon nakshatra/ingress is recomputed per request. **Build:** Firestore `sky/{yyyy-mm-dd-utc}` populated by a new cron job at 00:00 UTC so every user's Home draws from one row. Collapses hundreds of per-user computations into one.
3. **"Yesterday we said" wiring.** The server writes `lines[3]` and `checkableLine` per day, but no endpoint stores the user's `yesterdayAnswer` nor fetches the right previous day on a gap (>1 day → "On Tuesday we said"). **Build:** store with the daily doc; on read, scan back up to 7 days.
4. **Model config lock for reproducibility.** `generateResponse()` currently varies by request (though temperature is fixed at 0.2 for safety text). Daily content needs `seed: hash(uid + date + task)` so the same day produces the same text on re-generation. Gemini's `generationConfig` doesn't expose a seed — switch daily-content generation to a seeded wrapper, or cache more aggressively so regeneration never happens inside a day.
5. **Transit alerts.** `lib/transits.js` computes positions; no push-notification trigger exists. **Build:** nightly job that compares today's transits to each premium user's natal houses, enqueues FCM when a graha changes a relevant sign. Cap 2/week per user.

### Flutter (vedastro-ai)

1. **First Insight screen.** New. Picks the house with the most grahas from the user's chart, composes a natural-language headline ("You look after money and family before yourself"), and renders the overlapping planet photos per `RealFirstInsight.dc.html`. Reads from `/home/daily` (new endpoint above).
2. **New Home layout.** Current `home_screen.dart` shows "Daily Vibe" (3 points) + rotating astro-facts. Design wants: serif headline, 3 serif lines with Devanagari numerals १२३, yesterday card, Mulank footer. Layout rewrite, data unchanged.
3. **"Yesterday we said" card.** New widget; 3-button check (Yes/Partly/No) with the gap-aware copy ("Noted. Three new lines tomorrow." vs just "Noted." when gap > 1 day).
4. **Mahadasha progress ring.** Design shows 9% ring on selected graha when Jupiter is the mahadasha. Current `kundli_screen.dart` has the data (`mahadasha`, `mahadashaEnd`); need the ring widget.
5. **Palm camera quality check (blurry/dark/no-hand states).** `palm_upload_screen.dart` has a tip-row and image picker but no on-device Laplacian-blur check. **Build:** TFLite model or a 30-line Dart Laplacian variance filter → route to `RealPalmBlurry` on fail.
6. **Birth time unknown branch.** `user_details_screen.dart` collects a time; design has a dedicated "Not sure?" screen with 5 rough options and a tactful "what still works / what doesn't" note. **Build:** add screen, store `birthTimeAccuracy`, mark Lagna + house readings uncertain where applicable.
7. **Hindi first-run polish.** `language_selection_screen.dart` exists; need to confirm the `HiWelcome.dc.html` Tiro Devanagari Hindi serif treatment is reflected and all Hindi strings are in the locale file.
8. **Multi-profile switcher.** Design's "PR" avatar on Home; `family` subcollection exists on the server but there's no top-right switcher in `home_screen.dart`.
9. **Nakshatra image assets (27).** Horoscope mock swaps the symbol by current nakshatra. Current `assets/` has `icon`, `images`, `legal` — no nakshatra pack. **Build:** ship 27 WebP + one neutral fallback.
10. **Moon-phase image switch.** Design's Moon image on Home/Horoscope follows real phase. Current uses one widget (`starfield_background.dart`); swap to 8 variants.

### Spec corrections (so the prompt matches reality)

The v1 prompt I wrote assumed things the code contradicts. Fixing in v2:

- **Model is Gemini, not Claude.** Daily content generation goes through `@google/generative-ai` with temperature 0.2. Gemini has no seed parameter; reproducibility is enforced by caching, not by seeding.
- **Three languages.** `HOROSCOPE_LANGUAGES = ['english', 'hindi', 'hinglish']`. Hinglish is the default; the design mocks only cover English and Hindi — decision needed on whether to surface a Hinglish toggle in the new UI or treat it as a server-side default.
- **Free tier is 1 chat LIFETIME, not daily.** `rateLimit(auth, 'chat')` enforces lifetime cap. The "freeQuestionsLeft" display on Home and Ask Moksha should say "1 free question" with no "resets at midnight" subtext. Kundli chart D1/D9/D10 auto-readings have their own `insight` quota (5/day) and do NOT count against the chat limit.
- **Ephemeris is settled.** `@prisri/jyotish` + the Lahiri correction is the engine. §13 decision 1 can be removed.

## Open decisions (§13 of the prompt — what the human still has to pick)

Carrying forward, minus the ephemeris question (resolved):

1. Final plans and prices (design shows ₹99/mo, ₹688/yr, ₹1 for 7 days — are these real?).
2. Whether to add a daily-reset tier of free questions above the 1-lifetime baseline, or keep lifetime-only.
3. Year-tab reset: 1 January or user's birthday?
4. Collect gender, or write Hindi that avoids gendered verbs?
5. Lucky number / direction / colour — what rule? (Currently defaults 7 / unused / Yellow.)
6. Mangalik (Mars dosha) in Guna Milan: show-only, score penalty, or verdict override?
7. Palm backend: on-device TFLite, server API, or rule-based stub for v1?
8. Palm photo retention window.
9. Nakshatra imagery — commission 27 illustrations, or AI-generate from the §12 prompt and curate?
10. 29 Feb birthday → Year-tab reset date: 28 Feb or 1 Mar?
11. Surface Hinglish as a user-facing language, or keep it as server-side default behind "English"?

## Next build steps (per §11, revised against the audit)

1. ~~Report what exists and what is missing~~ **(this doc).**
2. **Confirm Priya test values against `@prisri/jyotish` + corrected ayanamsa** before locking the mocks. One script in `scripts/` that runs the ephemeris for 25 Mar 1996 04:17 Varanasi and prints the chart; if it differs from the mocks by >0.1°, update `RealKundliChart.dc.html`, not the ephemeris.
3. Build `POST /home/daily` endpoint on the RAG server (headline engine + three lines + checkable flag).
4. Build the `sky/{yyyy-mm-dd-utc}` collection + its cron job.
5. Flutter: rewrite `home_screen.dart` layout to match `RealHomeTaurus.dc.html`, wire to `/home/daily`.
6. Flutter: build `first_insight_screen.dart`, wire to chart data.
7. Flutter: build the "Yesterday we said" card as a widget.
8. Flutter: build the Mahadasha progress ring, drop into `kundli_screen.dart`.
9. Flutter: build the birth-time-unknown branch.
10. Flutter: palm quality check (start with Laplacian variance, upgrade later).
11. Everything else from the design mocks maps onto existing screens — layout/copy work only.

Each step ships on `claude/fix-astro-sync-issue-yEEvk`. No main pushes.
