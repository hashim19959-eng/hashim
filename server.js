// نيل قو — Nile Go backend (pilot)
// Node.js >= 18, zero dependencies. Storage: JSON file (DATA_FILE).
// Pilot-grade: fine for a small Madani trial. For scale, move storage to
// PostgreSQL/PostGIS + Redis (see README) — the API shape stays the same.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const ADMIN_KEY = process.env.ADMIN_KEY || 'change-me-admin-key';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

// ---------- storage ----------
let db = { users: [], rides: [], transactions: [], verifications: [], topupRequests: [], complaints: [], settings: null };
function defaultSettings() {
  return {
    petrolPrice: 13280,          // SDG/litre, Wad Madani 2026-12-18 — update weekly
    economyPerKmFactor: 0.35,    // fare/km = petrolPrice * factor  (~4,650 SDG)
    economyMinFare: 19000,
    rickshawPerKmFactor: 0.18,   // ~2,390 SDG/km
    rickshawMinFare: 10000,
    // Flagfall + per-km fare (2026-12-24, هاشم: 1.7km and 2km showed the
    // same price because minFare dominated). Fare = flagfall + km x perKm,
    // so EVERY distance prices differently. 0 = derive: flagfall =
    // 0.68 x minFare (rickshaw 6,800 / economy 12,920), perKm =
    // petrolPrice x perKmFactor (rickshaw ~2,390 / economy ~4,648).
    // Hashim still tunes the level via petrol/min-fare in admin, or can
    // set these explicitly via /api/admin/settings.
    rickshawFlagfall: 0, economyFlagfall: 0,
    rickshawPerKm: 0, economyPerKm: 0,
    // Fare calibration vs Tirhal (2026-12-24, هاشم: «فرق بسيط عشان
    // الكابتن يقبل المشوار بنفس»). Khartoum Airport->Madani 218.4km:
    // Tirhal gross 1,575,104, captain net ~1.10M after ~30% commission.
    // Nile Go floor was 1,037,100 (net ~1.006M at 3%). x1.10 on the base
    // fare -> floor ~1,140,800 (net ~1,106,600, matches Tirhal net) and
    // opening ~1,597,100 (only ~1.4% above Tirhal gross). Admin-editable.
    fareCalibration: 1.10,
    commissionCar: 0.03,         // 3% — هاشم's profit from every trip (2026-12-22)
    commissionRickshaw: 0.03,    // 3% — same for rickshaw and economy car
    riderOfferMinFactor: 0.60,   // absolute safety: rider offer >= 60% of opening fare
    riderOfferMaxFactor: 1.30,   // absolute safety: rider offer <= 130% of opening fare
    driverCounterMaxFactor: 1.50,// absolute safety: driver counter <= 150% of opening fare
    openingFactor: 1.4,          // opening shown ≈ floor x1.4; هاشم 2026-12-24: rider decrements EXACTLY 4 times, 4th press = floor (الحد الأدنى), never below
    fareDownSteps: 4,            // exactly four decrements opening -> floor
    fareUpSteps: 4,              // rider may increment up to 4 steps above opening
    driverCounterSteps: 4,       // driver counter cap = opening + 4 steps
    currency: 'SDG',
    // Dynamic pricing (2026-12-22, هاشم's request): fare multiplier by
    // Sudan time of day x live demand/supply. One documented place —
    // admin can tune these via /api/admin/settings.
    surgePeak: 1.25,        // morning 7-9 + evening 17-20 rush
    surgeNormal: 1.0,       // ordinary hours
    surgeQuiet: 0.9,        // midday + dawn, streets quiet
    surgeLateNight: 1.15,   // 23-5, few drivers out
    surgeDemandMax: 1.5,    // cap for the demand/supply factor alone
    // Prepaid driver wallet (هاشم 2026-12-22): driver tops up first,
    // 3% commission is deducted automatically per completed trip, and a
    // driver with too little balance cannot go online or take a trip.
    minDriverBalance: 500,  // SDG minimum balance to go online
    // Waiting timer (هاشم 2026-12-23): captain arrives -> 4 free minutes,
    // then the counter charges per started minute, added to the fare.
    // Commission 3% is on the TOTAL (fare + waiting). Admin-tunable.
    waitingFreeMinutes: 4,
    waitingFeePerMinute: 500, // SDG per started minute after the free time
    // Rider cancellation fee (هاشم 2026-12-23): cancelling soon after a
    // captain accepts is free; cancelling after cancelFeeAfterMinutes
    // charges cancelFeeAmount. NOT shown at cancel time — it surfaces
    // only when the rider next requests a ride, added on top of that fare.
    cancelFeeAfterMinutes: 3,
    cancelFeeAmount: 1000, // SDG
    // WhatsApp verification (هاشم 2026-12-22): هاشم types his dedicated
    // نيل قو WhatsApp number himself in the admin app (never sent in chat).
    // Empty = verification not activated yet. Once set (and toggle on),
    // every NEW rider/driver registration must send a code from their own
    // WhatsApp to that number and هاشم confirms it in the admin app.
    whatsappNumber: '',        // international digits only, e.g. 2499xxxxxxxx
    verificationEnabled: true, // emergency toggle; auto-on when configured
    // PRIMARY flow (هاشم 2026-12-22: «عايز automatic»): official WhatsApp
    // Business Cloud API (Meta Graph API) sends the OTP template message to
    // the user's WhatsApp automatically — works while هاشم is asleep/offline.
    // هاشم enters these himself in the admin app, never in chat. The token
    // is stored server-side only and is NEVER returned to any app (masked).
    waPhoneNumberId: '',       // Meta "Phone number ID" (not the phone number)
    waAccessToken: '',         // permanent/system-user token — secret
    waTemplateName: 'nile_go_code', // approved authentication template name
    waTemplateLang: 'ar',      // template language code
    topupInstructions: 'حوّل مبلغ الشحن بنكك أو كاش لإدارة نيل قو، وابعت صورة التحويل، والإدارة هتضيف الرصيد لحسابك على طول.',
    // Bankak top-up (هاشم 2026-12-22): driver transfers from his phone to
    // هاشم's Bankak account, uploads the transfer screenshot in-app, and
    // هاشم approves in admin to credit the balance. There is no public
    // Bankak API for automatic crediting, so approval is one tap by هاشم.
    // هاشم types these himself in admin settings (never in chat); shown to
    // drivers only so they can transfer.
    bankakAccountNumber: '',
    bankakAccountName: ''
  };
}
function load() {
  try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) { /* fresh */ }
  db.settings = Object.assign(defaultSettings(), db.settings || {});
  // One-time migration (2026-12-22): commission is 3% for both classes.
  // Saved settings from before would otherwise keep the old 10%/0%.
  if (db.settings._commissionV !== 2) {
    db.settings.commissionCar = 0.03;
    db.settings.commissionRickshaw = 0.03;
    db.settings._commissionV = 2;
  }
  if (!db.users) db.users = [];
  if (!db.rides) db.rides = [];
  if (!db.transactions) db.transactions = [];
  if (!db.verifications) db.verifications = [];
  if (!db.topupRequests) db.topupRequests = [];
  if (!db.complaints) db.complaints = [];
  db.users.forEach(u => { if (u.role === 'driver' && !Number.isFinite(u.balance)) u.balance = 0; });
}
let saveTimer = null;
function saveNow() {
  try {
    // /data may not exist until a Railway Volume is attached; create it
    // instead of crashing the whole server on the first save (which
    // wiped every login token and caused 'login required' for everyone).
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
    fs.renameSync(tmp, DATA_FILE);
    return true;
  } catch (e) { console.error('save failed:', e.message); return false; }
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 50);
}
load();

const id = () => crypto.randomBytes(8).toString('hex');
const now = () => new Date().toISOString();
function fareParts(cls, s) {
  s = s || db.settings;
  const pos = v => (Number.isFinite(Number(v)) && Number(v) > 0) ? Number(v) : 0;
  if (cls === 'rickshaw') return {
    flagfall: pos(s.rickshawFlagfall) || 0.68 * s.rickshawMinFare,
    perKm: pos(s.rickshawPerKm) || s.petrolPrice * s.rickshawPerKmFactor };
  return {
    flagfall: pos(s.economyFlagfall) || 0.68 * s.economyMinFare,
    perKm: pos(s.economyPerKm) || s.petrolPrice * s.economyPerKmFactor };
}
function fareCalibration(s) {
  s = s || db.settings;
  const v = Number(s && s.fareCalibration);
  return (Number.isFinite(v) && v >= 0.5 && v <= 2) ? v : 1.10;
}
function suggestedFare(cls, km, multiplier) {
  // Flagfall + per-km (no min-fare plateau): distance always moves price.
  // km here is road km (haversine x1.3, min 1) — identical formula in the
  // rider app, so the floor the rider sees is the floor the server accepts.
  // fareCalibration (default 1.10) lifts the whole base fare so the
  // captain's net at the floor matches Tirhal's net (see defaultSettings).
  const f = fareParts(cls);
  const base = (f.flagfall + Math.max(0, Number(km) || 0) * f.perKm) * fareCalibration();
  return Math.round(base * (multiplier || 1) / 100) * 100;
}

// ---------- dynamic pricing v2 (2026-12-24, هاشم: «السعر ثابت») ----------
// Like inDrive/Yango feel, honest inputs only (no fake traffic feed):
//  1) Smooth Sudan time curve — anchor points interpolated minute-by-minute,
//     so 07:10 ≠ 08:00 ≠ 13:00 ≠ 15:30 ≠ 18:30. Friday has its own curve
//     (quiet morning/prayer, busier evening).
//  2) Live supply/demand AROUND THE PICKUP (~3km): online approved captains
//     with fresh GPS vs open requests near that spot (city-wide fallback).
//  3) Small zone factor by distance from the city centre (busy core costs a
//     touch more, far edge a touch less).
// Admin settings still steer it: surgePeak = rush anchor, surgeNormal =
// ordinary anchor, surgeQuiet = quiet anchor, surgeLateNight = late anchor,
// surgeDemandMax caps the demand factor. Total multiplier clamped 0.90–1.60.
const CITY_CENTERS = {
  madani: [14.401, 33.519], portsudan: [19.617, 37.216],
  khartoum: [15.603, 32.534], bahri: [15.621, 32.535], omdurman: [15.644, 32.478]
};
function khartoumParts(date) {
  const d = date || new Date();
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Khartoum',
      weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(d);
    const get = t => (parts.find(x => x.type === t) || {}).value;
    const hour = Number(get('hour')) % 24, minute = Number(get('minute')) || 0;
    return { hourFloat: hour + minute / 60, hour, minute, isFriday: get('weekday') === 'Fri' };
  } catch (e) { // Sudan = UTC+2 fallback
    const h = (d.getUTCHours() + 2) % 24;
    return { hourFloat: h + d.getUTCMinutes() / 60, hour: h, minute: d.getUTCMinutes(), isFriday: d.getUTCDay() === 5 };
  }
}
function khartoumHour(date) { return khartoumParts(date).hour; }
function pricingAnchors(s, isFriday) {
  const N = s.surgeNormal || 1, P = s.surgePeak || 1.25,
        Q = s.surgeQuiet || 0.9, L = s.surgeLateNight || 1.15;
  const mix = (a, b, t) => a + (b - a) * t;
  if (isFriday) return [ // [hour, factor] — جمعة: صباح هادي، عشا زحمة
    [0, L], [4, L], [5, Q], [7, mix(Q, N, 0.25)], [9, mix(Q, N, 0.55)],
    [11, Q], [13, Q], [14.5, mix(Q, N, 0.5)], [16, N], [17.5, mix(N, P, 0.8)],
    [19, P], [20.5, mix(N, P, 0.55)], [22, mix(N, L, 0.5)], [23.5, L], [24, L]
  ];
  return [
    [0, L], [3.5, L], [5, Q], [6, mix(Q, N, 0.4)], [7, mix(N, P, 0.65)],
    [7.75, P], [9, mix(N, P, 0.85)], [10, mix(N, P, 0.35)], [11.5, N],
    [13, mix(Q, N, 0.3)], [14, mix(Q, N, 0.5)], [15.5, mix(N, P, 0.45)],
    [16.5, mix(N, P, 0.7)], [17.5, P], [19.5, mix(N, P, 0.9)],
    [20.5, mix(N, P, 0.4)], [21.5, mix(N, P, 0.15)], [22.5, mix(N, L, 0.5)],
    [23.5, L], [24, L]
  ];
}
function timeCurveFactor(hourFloat, s, isFriday) {
  const a = pricingAnchors(s, isFriday);
  const h = ((hourFloat % 24) + 24) % 24;
  for (let i = 1; i < a.length; i++) {
    if (h <= a[i][0]) {
      const [h0, f0] = a[i - 1], [h1, f1] = a[i];
      return Math.round((f0 + (f1 - f0) * ((h - h0) / Math.max(0.01, h1 - h0))) * 1000) / 1000;
    }
  }
  return a[a.length - 1][1];
}
function periodLabel(hourFloat, isFriday) {
  const h = hourFloat;
  if (isFriday && h >= 10.5 && h < 14) return { period: 'friday-prayer', label: 'وقت صلاة الجمعة 🕌 الدنيا هادية والأسعار أخف' };
  if (h >= 6.75 && h < 9.5) return { period: 'morning-peak', label: 'زحمة الصباح 🔥' };
  if (h >= 9.5 && h < 12) return { period: 'late-morning', label: 'الصباح ماشي 🌤️' };
  if (h >= 12 && h < 14.5) return { period: 'midday', label: 'الظهر هادي 🌤️ الأسعار أخف' };
  if (h >= 14.5 && h < 17) return { period: 'afternoon', label: 'رجعة العصر 🚸 الحركة بتزيد' };
  if (h >= 17 && h < 20.5) return { period: 'evening-peak', label: 'زحمة العشا 🔥' };
  if (h >= 20.5 && h < 23) return { period: 'evening', label: 'العشا هادي 🌙' };
  if (h >= 5 && h < 6.75) return { period: 'dawn', label: 'الفجر هادي 🌅 الأسعار أخف' };
  return { period: 'late-night', label: 'آخر الليل 🌙 كباتن أقل' };
}
function timePricing(hour, s, isFriday) {
  s = s || db.settings;
  const factor = timeCurveFactor(hour, s, !!isFriday);
  const pl = periodLabel(hour, !!isFriday);
  return { factor, period: pl.period, label: pl.label };
}
function demandFactor(openRequests, onlineDrivers, s) {
  s = s || db.settings;
  const cap = s.surgeDemandMax || 1.5;
  let df;
  if (!openRequests) df = onlineDrivers >= 3 ? 0.95 : onlineDrivers >= 1 ? 0.98 : 1;
  else if (!onlineDrivers) df = 1.25;
  else df = 0.94 + 0.22 * Math.log(1 + openRequests / onlineDrivers);
  return Math.round(Math.min(cap, Math.max(0.92, df)) * 1000) / 1000;
}
function havKmCoords(lat1, lng1, lat2, lng2) {
  const R = 6371, dLa = (lat2 - lat1) * Math.PI / 180, dLo = (lng2 - lng1) * Math.PI / 180;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function zoneFactor(city, lat, lng) {
  const c = CITY_CENTERS[normCity(city)];
  if (!c || !Number.isFinite(lat) || !Number.isFinite(lng))
    return { factor: 1, zone: 'city', zoneLabel: '' };
  const d = havKmCoords(lat, lng, c[0], c[1]);
  if (d <= 1.5) return { factor: 1.05, zone: 'centre', zoneLabel: 'وسط المدينة' };
  if (d <= 3) return { factor: 1.02, zone: 'inner', zoneLabel: 'قريب من الوسط' };
  if (d <= 6) return { factor: 1, zone: 'outer', zoneLabel: '' };
  return { factor: 0.98, zone: 'edge', zoneLabel: 'طرف المدينة' };
}
function pricingFor(city, opts) {
  opts = opts || {};
  const s = db.settings;
  city = normCity(city);
  const parts = opts.date || opts.hour == null ? khartoumParts(opts.date) : null;
  const hourFloat = opts.hour != null ? opts.hour : parts.hourFloat;
  const isFriday = opts.isFriday != null ? !!opts.isFriday : !!(parts && parts.isFriday);
  const tp = timePricing(hourFloat, s, isFriday);
  const lat = Number(opts.lat), lng = Number(opts.lng);
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  const cls = opts.cls === 'rickshaw' || opts.cls === 'economy' ? opts.cls : null;
  // Supply: online + approved + not suspended, same city (+class if asked).
  const pool = db.users.filter(u => isWorkingFresh(u)
    && approvalStatus(u) === 'approved' && !isSuspended(u)
    && normCity(u.city) === city && (!cls || (u.vehicleClass === 'rickshaw' ? 'rickshaw' : 'economy') === cls));
  const cutoff = Date.now() - 90 * 1000;
  const fresh = pool.filter(u => u.location && Number.isFinite(u.location.lat)
    && Date.parse(u.location.updatedAt || '') >= cutoff);
  const driversNearby = hasCoords
    ? fresh.filter(u => havKmCoords(lat, lng, u.location.lat, u.location.lng) <= 3).length : null;
  const openPool = db.rides.filter(r => r.status === 'open' && normCity(r.city) === city
    && (!cls || r.vehicleClass === cls));
  const openNearby = hasCoords
    ? openPool.filter(r => Number.isFinite(r.fromLat) && Number.isFinite(r.fromLng)
        && havKmCoords(lat, lng, r.fromLat, r.fromLng) <= 3).length : null;
  // Prefer the 3km picture when we have any local signal; else city-wide.
  const local = hasCoords && (driversNearby > 0 || openNearby > 0);
  const openRequests = opts.openRequests != null ? opts.openRequests : (local ? openNearby : openPool.length);
  const onlineDrivers = opts.onlineDrivers != null ? opts.onlineDrivers : (local ? driversNearby : pool.length);
  const df = demandFactor(openRequests, onlineDrivers, s);
  const zf = zoneFactor(city, hasCoords ? lat : null, hasCoords ? lng : null);
  const multiplier = Math.round(Math.min(1.6, Math.max(0.9, tp.factor * df * zf.factor)) * 1000) / 1000;
  let label = tp.label;
  if (df >= 1.08) label += ' — طلبات كتير حوالينك دلوقتي 🔥';
  else if (driversNearby >= 3) label += ' — في كباتن قريبين منك 🟢';
  return {
    city, hour: Math.floor(hourFloat), hourFloat: Math.round(hourFloat * 100) / 100,
    isFriday, period: tp.period, label,
    timeFactor: tp.factor, demandFactor: df, zoneFactor: zf.factor,
    zone: zf.zone, zoneLabel: zf.zoneLabel, multiplier,
    openRequests, onlineDrivers,
    driversNearby: driversNearby == null ? pool.length : driversNearby,
    openNearby: openNearby == null ? openPool.length : openNearby,
    local,
    petrolPrice: s.petrolPrice,
    economyPerKmFactor: s.economyPerKmFactor, economyMinFare: s.economyMinFare,
    rickshawPerKmFactor: s.rickshawPerKmFactor, rickshawMinFare: s.rickshawMinFare,
    // computed flagfall/per-km so rider fare matches server exactly
    rickshawFlagfall: fareParts('rickshaw', s).flagfall,
    rickshawPerKm: fareParts('rickshaw', s).perKm,
    economyFlagfall: fareParts('economy', s).flagfall,
    economyPerKm: fareParts('economy', s).perKm,
    fareCalibration: fareCalibration(s)
    // NOTE: commission deliberately NOT exposed here — customers never see it.
  };
}

// Pricing factors are ADMIN-ONLY detail; the rider sees only the period
// label + nearby-captain count (هاشم 2026-12-24 wants the price to visibly
// move with time/place like inDrive — the label explains why, honestly).
const PRICING_CITIES = ['madani', 'portsudan', 'khartoum', 'bahri', 'omdurman'];
// City isolation (هاشم 2026-12-22): each city's requests go only to that city's drivers.
const CITIES = PRICING_CITIES;
const CITY_AR = { madani:'ود مدني', portsudan:'بورتسودان', khartoum:'الخرطوم', bahri:'بحري', omdurman:'أم درمان' };
function normCity(c){ return CITIES.includes(c) ? c : 'madani'; }
function adminPricingState() {
  const s = db.settings;
  const cities = {};
  PRICING_CITIES.forEach(c => { cities[c] = pricingFor(c); });
  const main = cities.madani;
  return {
    hour: main.hour, hourFloat: main.hourFloat, isFriday: main.isFriday,
    period: main.period, label: main.label,
    timeFactor: main.timeFactor, demandFactor: main.demandFactor,
    zoneFactor: main.zoneFactor, multiplier: main.multiplier,
    openRequests: main.openRequests, onlineDrivers: main.onlineDrivers,
    driversNearby: main.driversNearby, cities,
    curve: pricingAnchors(s, main.isFriday).map(([h, f]) => ({ hour: h, factor: Math.round(f * 1000) / 1000 })),
    config: {
      surgePeak: s.surgePeak, surgeNormal: s.surgeNormal,
      surgeQuiet: s.surgeQuiet, surgeLateNight: s.surgeLateNight,
      surgeDemandMax: s.surgeDemandMax, fareCalibration: fareCalibration(s)
    }
  };
}
// What rider/driver apps receive: multiplier + fare inputs + period label +
// nearby captain count. No factors/percentages/commission.
function publicPricing(city, opts) {
  const p = pricingFor(city, opts || {});
  return {
    city: p.city, multiplier: p.multiplier, period: p.period, label: p.label,
    driversNearby: p.driversNearby, zoneLabel: p.zoneLabel,
    petrolPrice: p.petrolPrice,
    economyPerKmFactor: p.economyPerKmFactor, economyMinFare: p.economyMinFare,
    rickshawPerKmFactor: p.rickshawPerKmFactor, rickshawMinFare: p.rickshawMinFare,
    rickshawFlagfall: p.rickshawFlagfall, rickshawPerKm: p.rickshawPerKm,
    economyFlagfall: p.economyFlagfall, economyPerKm: p.economyPerKm,
    fareCalibration: p.fareCalibration,
    waitingFreeMinutes: db.settings.waitingFreeMinutes,
    waitingFeePerMinute: db.settings.waitingFeePerMinute
  };
}

// ---------- waiting timer ----------
// Captain taps «وصلت عند الراكب» -> arrivedAt stamped + policy snapshot.
// First waitingFreeMinutes are free; after that every STARTED minute is
// charged waitingFeePerMinute. Fee is finalised when the trip starts,
// added to the fare (finalPrice = agreedPrice + waitingFee), and the 3%
// commission is computed on that total.
function waitingInfo(r, atMs) {
  const freeMin = Number.isFinite(r.waitingFreeMinutes) ? r.waitingFreeMinutes : db.settings.waitingFreeMinutes;
  const perMin = Number.isFinite(r.waitingFeePerMinute) ? r.waitingFeePerMinute : db.settings.waitingFeePerMinute;
  const arrivedMs = r.arrivedAtMs || (r.arrivedAt ? Date.parse(r.arrivedAt) : null);
  if (!arrivedMs) return { freeMinutes: freeMin, feePerMinute: perMin, arrivedAt: null,
    elapsedSec: 0, freeLeftSec: freeMin * 60, billableMinutes: 0, fee: 0, charging: false };
  const endMs = r.startedAtMs || (r.startedAt ? Date.parse(r.startedAt) : null) || atMs || Date.now();
  const elapsedSec = Math.max(0, Math.floor((endMs - arrivedMs) / 1000));
  const overSec = Math.max(0, elapsedSec - freeMin * 60);
  const billableMinutes = overSec > 0 ? Math.ceil(overSec / 60) : 0;
  return { freeMinutes: freeMin, feePerMinute: perMin, arrivedAt: r.arrivedAt || new Date(arrivedMs).toISOString(),
    elapsedSec, freeLeftSec: Math.max(0, freeMin * 60 - elapsedSec),
    billableMinutes, fee: billableMinutes * perMin, charging: overSec > 0 && !r.startedAtMs };
}
function finaliseWaiting(r) {
  const w = waitingInfo(r);
  r.waitingMinutes = w.billableMinutes;
  r.waitingFee = w.fee;
  const agreed = Number.isFinite(r.agreedPrice) ? r.agreedPrice : (r.finalPrice || 0);
  r.agreedPrice = agreed;
  r.finalPrice = agreed + w.fee;
  r.commission = Math.round(r.finalPrice * commissionFor(r.vehicleClass));
  return w;
}

function commissionFor(cls) { return cls === 'rickshaw' ? db.settings.commissionRickshaw : db.settings.commissionCar; }

// ---------- prepaid driver wallet ----------
// هاشم holds the commission BEFORE the trip: driver tops up (Bankak/cash to
// هاشم, he credits it in admin), 3% is deducted automatically on completion,
// and insufficient balance blocks going online / accepting / countering.
function driverBalance(u) { return u && Number.isFinite(u.balance) ? u.balance : 0; }
// Balance safety (هاشم 2026-12-25): he typed 5 billion+ in the manual box
// and the balance went astronomically negative with no way back. Cap any
// single manual add/deduct, and give admin a set-exact-balance correction.
const MAX_MANUAL_ADJUSTMENT = 10000000;      // 10 million SDG per manual move
const SET_BALANCE_MIN = -1000000;
const SET_BALANCE_MAX = 100000000;            // 100 million SDG ceiling
function validateManualAdjustment(amount) {
  if (!Number.isFinite(amount) || amount === 0)
    return 'اكتب مبلغ الشحن أو الخصم بالجنيه';
  if (Math.abs(amount) > MAX_MANUAL_ADJUSTMENT)
    return 'المبلغ كبير شديد يا هاشم — أكبر إضافة أو خصم مرة واحدة 10,000,000 جنيه. لو عايز تصحح الرصيد كله استعمل «تصحيح الرصيد».';
  return null;
}
function validateSetBalance(balance) {
  if (!Number.isFinite(balance))
    return 'اكتب الرصيد الصحيح بالجنيه يا هاشم';
  if (balance < SET_BALANCE_MIN || balance > SET_BALANCE_MAX)
    return 'الرصيد لازم يكون بين ‎-1,000,000 و 100,000,000 جنيه يا هاشم';
  return null;
}
function addTransaction(driver, type, amount, note, rideId, topupRequestId) {
  driver.balance = driverBalance(driver) + amount;
  const tx = { id: id(), driverId: driver.id, driverName: driver.name || '', driverPhone: driver.phone || '',
    type, amount, balanceAfter: driver.balance, rideId: rideId || null,
    topupRequestId: topupRequestId || null,
    note: note || '', createdAt: now() };
  db.transactions.push(tx);
  return tx;
}
function walletView(driver) {
  return {
    balance: driverBalance(driver),
    minDriverBalance: db.settings.minDriverBalance,
    topupInstructions: db.settings.topupInstructions,
    bankakAccountNumber: db.settings.bankakAccountNumber || '',
    bankakAccountName: db.settings.bankakAccountName || '',
    pendingTopupRequests: db.topupRequests.filter(r => r.driverId === driver.id && r.status === 'pending').length,
    commissionRate: commissionFor(driver.vehicleClass),
    transactions: db.transactions.filter(t => t.driverId === driver.id).slice(-50).reverse()
  };
}
function insufficient(res, driver, required, what) {
  return send(res, 403, {
    error: 'رصيدك خلص يا كابتن، اشحن عشان تستقبل طلبات. ' + (what || '') +
      ' رصيدك دلوقتي ' + driverBalance(driver) + ' جنيه والمطلوب على الأقل ' + required + ' جنيه. ' +
      (db.settings.topupInstructions || ''),
    code: 'insufficient_balance', balance: driverBalance(driver), required,
    minDriverBalance: db.settings.minDriverBalance,
    topupInstructions: db.settings.topupInstructions
  });
}
// ---------- Bankak top-up requests (هاشم 2026-12-22) ----------
// Driver transfers to هاشم's Bankak account from his phone, uploads the
// transfer screenshot, هاشم approves in admin and the balance is credited.
// No public Bankak API exists for automatic crediting — approval is the
// confirmation step. Screenshot: admin + the driver himself only.
function topupRequestView(r, includeScreenshot) {
  const view = {
    id: r.id, driverId: r.driverId, driverName: r.driverName || '',
    driverPhone: r.driverPhone || '', amount: r.amount,
    senderName: r.senderName || '',
    reference: r.reference || '', status: r.status,
    adminNote: r.adminNote || '', createdAt: r.createdAt,
    decidedAt: r.decidedAt || null, transactionId: r.transactionId || null,
    hasScreenshot: !!r.screenshot
  };
  if (includeScreenshot) view.screenshot = r.screenshot || '';
  return view;
}
// ---------- driver photo approval (هاشم 2026-12-22) ----------
// Driver photographs himself + his rickshaw/car; photos show ONLY in the
// admin app; هاشم approves/rejects. Not approved = cannot go online or
// accept/counter a request. Photos are compressed client-side (~800px JPEG)
// and stored as data URLs in the data file, capped per photo.
const PHOTO_MAX_CHARS = 700000; // ~525KB binary per photo
function approvalStatus(u) {
  return u && ['pending','approved','rejected'].includes(u.approvalStatus)
    ? u.approvalStatus : 'pending';
}
function approvalView(u) {
  return {
    status: approvalStatus(u),
    note: u.approvalNote || '',
    photoSelf: u.photoSelf || '',
    photoVehicle: u.photoVehicle || '',
    photoLicense: u.photoLicense || '',
    hasSelfPhoto: !!u.photoSelf,
    hasVehiclePhoto: !!u.photoVehicle,
    hasLicensePhoto: !!u.photoLicense,
    submittedAt: u.applicationSubmittedAt || u.photosSubmittedAt || null,
    decidedAt: u.approvalDecidedAt || null
  };
}
// Full driver application (هاشم 2026-12-22): age, address, license number,
// vehicle details. Sensitive fields: admin + the driver himself only —
// never in public/rider payloads (see publicUser).
function applicationView(u) {
  return {
    age: u.age || null,
    address: u.address || '',
    licenseNumber: u.licenseNumber || '',
    vehicle: u.vehicle || '',
    plate: u.plate || '',
    vehicleModel: u.vehicleModel || '',
    vehicleYear: u.vehicleYear || '',
    vehicleClass: u.vehicleClass || '',
    city: u.city || 'madani',
    submittedAt: u.applicationSubmittedAt || u.photosSubmittedAt || null
  };
}
function cleanApplication(b, required) {
  // Returns {fields} or {error} with a clear Arabic message.
  const age = b.age == null || b.age === '' ? null : Math.round(Number(b.age));
  const address = String(b.address || '').trim().slice(0, 300);
  const licenseNumber = String(b.licenseNumber || '').trim().slice(0, 60);
  const plate = String(b.plate || '').trim().slice(0, 40);
  const vehicle = String(b.vehicle || '').trim().slice(0, 120);
  const vehicleModel = String(b.vehicleModel || '').trim().slice(0, 80);
  const vehicleYear = String(b.vehicleYear || '').trim().slice(0, 10);
  if (age !== null && (!Number.isFinite(age) || age < 18 || age > 70))
    return { error: 'العمر لازم يكون بين 18 و70 سنة يا كابتن' };
  if (required) {
    if (age === null) return { error: 'اكتب عمرك يا كابتن (بين 18 و70 سنة)' };
    if (address.length < 5) return { error: 'اكتب عنوانك بالتفصيل يا كابتن: المدينة والحي' };
    if (!licenseNumber) return { error: 'اكتب رقم رخصتك يا كابتن' };
    if (!plate) return { error: 'اكتب رقم لوحة الركشة أو العربية يا كابتن' };
  }
  return { fields: { age, address, licenseNumber, plate, vehicle, vehicleModel, vehicleYear } };
}
function notApproved(res, driver) {
  const st = approvalStatus(driver);
  return send(res, 403, {
    error: st === 'rejected'
      ? 'طلب انضمامك اترفض يا كابتن' + (driver.approvalNote ? ': ' + driver.approvalNote : '') + '. صوّر نفسك ومركبتك من جديد من «بياناتي» وابعت الصور تاني.'
      : 'لسه مستني موافقة إدارة نيل قو يا كابتن. صوّر نفسك وصوّر الركشة أو العربية من «بياناتي»، والإدارة هتراجع الصور وتوافق عليك قبل ما تبدأ الشغل.',
    code: 'not_approved', approvalStatus: st, approvalNote: driver.approvalNote || ''
  });
}

// ---------- complaints / safety (هاشم 2026-12-23) ----------
// Rider can report a captain who bothered him (during or after the trip),
// captain can report a rider. Complaint reaches admin with trip + both
// parties; هاشم can warn the target, suspend him (driver cannot work /
// rider cannot request), unsuspend, dismiss, or mark resolved.
const COMPLAINT_REASONS = {
  rider: ['الكابتن ضايقني أو كلمني بطريقة وحشة','سواقة خطرة أو سرعة زيادة','طلب فلوس زيادة عن المتفق عليه','اتأخر كتير أو ما جاش','العربية أو الركشة ما نضيفة / حالتها وحشة','حاجة تانية'],
  driver: ['الراكب ضايقني أو كلمني بطريقة وحشة','الراكب ما دفعش أو دفع أقل','الراكب اتأخر كتير عند نقطة الانطلاق','الراكب طلب حاجة مخالفة أو خطرة','حاجة تانية']
};
function isSuspended(u){ return !!(u && u.suspended); }
function suspendedResponse(res, u){
  return send(res, 403, { code:'suspended',
    error: u.role === 'driver'
      ? 'حسابك موقوف من إدارة نيل قو يا كابتن' + (u.suspensionNote ? ': ' + u.suspensionNote : '') + '. كلّم الإدارة عشان ترجع تشتغل.'
      : 'حسابك موقوف من إدارة نيل قو' + (u.suspensionNote ? ': ' + u.suspensionNote : '') + '. كلّم الإدارة عشان ترجع تطلب مشاوير.' });
}
function complaintView(c){
  const ride = db.rides.find(r => r.id === c.rideId) || {};
  return Object.assign({}, c, { ride: {
    id: ride.id || c.rideId, from: ride.from || c.from || '', to: ride.to || c.to || '',
    city: ride.city || c.city || 'madani', status: ride.status || c.rideStatus || '',
    vehicleClass: ride.vehicleClass || '', vehicle: ride.vehicle || '', plate: ride.plate || '',
    finalPrice: ride.finalPrice != null ? ride.finalPrice : null,
    offerPrice: ride.offerPrice != null ? ride.offerPrice : null,
    createdAt: ride.createdAt || null, completedAt: ride.completedAt || null } });
}

// ---------- admin events feed (هاشم 2026-12-25) ----------
// «لما الشخص سجل في تطبيق الراكب ما جاني إشعار إلا لما خشيت الإدارة»
// Derived from timestamps already stored (no new storage): the admin app
// (open) and its foreground service (closed) poll GET /api/admin/events
// ?since=<ms> and notify on anything newer. Name/city/type only — no
// phone/email/photos in the feed.
const EVENT_CITY_AR = { madani: 'ود مدني', portsudan: 'بورتسودان', khartoum: 'الخرطوم', bahri: 'بحري', omdurman: 'أم درمان' };
function eventTsMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const t = Date.parse(v || '');
  return Number.isFinite(t) ? t : 0;
}
function adminEventsSince(data, sinceMs, limit) {
  const cap = Math.max(1, Math.min(200, limit || 100));
  const cityAr = c => EVENT_CITY_AR[c] || c || 'ود مدني';
  const events = [];
  const push = (type, refId, tsMs, name, city, title, body, extra) => {
    if (!tsMs || tsMs <= sinceMs) return;
    events.push(Object.assign({ id: type + ':' + refId + ':' + tsMs, type, refId: refId || '',
      tsMs, ts: new Date(tsMs).toISOString(), name: name || '', city: city || 'madani',
      cityAr: cityAr(city), title, body }, extra || {}));
  };
  (data.users || []).forEach(u => {
    if (!u) return;
    if (u.role === 'rider') {
      push('new_rider', u.id, eventTsMs(u.createdAt), u.name, u.city,
        'راكب جديد سجل 🎉', 'راكب جديد سجل: ' + (u.name || 'راكب') + ' (' + cityAr(u.city) + ')');
    } else if (u.role === 'driver') {
      const ts = eventTsMs(u.applicationSubmittedAt || u.photosSubmittedAt || u.createdAt);
      push('new_driver_application', u.id, ts, u.name, u.city,
        'طلب انضمام كابتن جديد 📸', 'كابتن جديد قدم طلب انضمام: ' + (u.name || 'كابتن') + ' (' + cityAr(u.city) + ')');
    }
  });
  (data.rides || []).forEach(r => {
    if (!r) return;
    push('new_ride', r.id, eventTsMs(r.createdAt), r.riderName, r.city,
      'مشوار جديد 🔔', 'مشوار جديد: ' + (r.riderName || 'راكب') + ' — ' + (r.from || '') + ' ← ' + (r.to || '') +
        (r.offerPrice ? ' بسعر ' + r.offerPrice + ' جنيه' : ''),
      { from: r.from || '', to: r.to || '', offerPrice: r.offerPrice || null, status: r.status || '' });
  });
  (data.topupRequests || []).forEach(r => {
    if (!r) return;
    push('topup_request', r.id, eventTsMs(r.createdAt), r.driverName, r.city,
      'طلب شحن رصيد 💳', 'طلب شحن رصيد جديد: ' + (r.driverName || 'كابتن') + ' — ' + (r.amount || 0) + ' جنيه',
      { amount: r.amount || 0, status: r.status || '' });
  });
  (data.complaints || []).forEach(c => {
    if (!c) return;
    push('complaint', c.id, eventTsMs(c.createdAt), c.reporterName, c.city,
      'شكوى جديدة 📩', 'شكوى جديدة من ' + (c.reporterName || '') + ' على ' + (c.targetName || '') + ': ' + (c.reason || ''),
      { reason: c.reason || '', status: c.status || '' });
  });
  (data.verifications || []).forEach(v => {
    if (!v) return;
    push('verification', v.id, eventTsMs(v.createdAtMs || v.createdAt), v.name, v.city,
      'تأكيد واتساب جديد 💬', 'تأكيد واتساب جديد من ' + (v.name || 'عميل') + (v.role === 'driver' ? ' (كابتن 🛺)' : ' (راكب 🚗)'),
      { role: v.role || '' });
  });
  events.sort((a, b) => a.tsMs - b.tsMs);
  return events.length > cap ? events.slice(events.length - cap) : events;
}

const round100 = n => Math.round(n / 100) * 100;
function fareModel(base) {
  const s = db.settings;
  // هاشم 2026-12-24: exactly FOUR decrements. step=(opening-floor)/4 rounded
  // to 100, opening rebuilt as floor+4*step so minus x4 = floor exactly.
  // Must match rider/driver fareModel bit-for-bit.
  const floor = round100(base);
  const step = Math.max(100, round100(floor * ((s.openingFactor || 1.4) - 1) / 4));
  const opening = floor + 4 * step;
  return {
    floor, opening, step,
    downSteps: 4, upSteps: s.fareUpSteps || 4,
    min: floor,
    max: opening + Math.min(4, s.fareUpSteps || 4) * step,
    counterMax: opening + Math.min(4, s.driverCounterSteps || 4) * step,
    absMin: round100(opening * (s.riderOfferMinFactor || 0.60)),
    absMax: round100(opening * (s.riderOfferMaxFactor || 1.30)),
    absCounterMax: round100(opening * (s.driverCounterMaxFactor || 1.50))
  };
}
function fareBounds(suggested) { return fareModel(suggested); }
// driver counter cap = opening+4 steps, same grid (هاشم 2026-12-24)
function counterCap(ride, model) {
  return model.counterMax;
}
function onStepGrid(price, model) {
  return price >= model.floor && (price - model.floor) % model.step === 0;
}

// ---------- http helpers ----------
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Key',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(body);
}
function readBody(req, limit) {
  const max = limit || 2.5e6;
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > max) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); } });
  });
}
// PRESENCE-START (pure functions; extracted by work/test_presence.js)
// Online presence (هاشم 2026-12-25): a connected RIDER showed ⚪ in admin
// because «online» only meant a captain's work toggle. Presence is now
// lastSeenAt, refreshed by any authenticated request + a 30s app heartbeat
// (POST /api/presence/ping). Writes are throttled to one per 20s per user
// (JSON-file storage). A captain also counts present while his live GPS
// is fresh. The captain work toggle stays u.online internally and is
// exposed to admin as workingOnline — pricing/live-map are untouched.
const PRESENCE_WINDOW_MS = 120 * 1000;
const PRESENCE_WRITE_MS = 20 * 1000;
function touchPresence(u, nowMs) {
  if (!u) return false;
  const t = Number.isFinite(nowMs) ? nowMs : Date.now();
  const prev = Date.parse(u.lastSeenAt || '');
  if (Number.isFinite(prev) && t - prev < PRESENCE_WRITE_MS) return false;
  u.lastSeenAt = new Date(t).toISOString();
  return true;
}
function isPresent(u, nowMs) {
  if (!u) return false;
  const t = Number.isFinite(nowMs) ? nowMs : Date.now();
  const seen = Date.parse(u.lastSeenAt || '');
  if (Number.isFinite(seen) && t - seen <= PRESENCE_WINDOW_MS) return true;
  if (u.role === 'driver' && u.online && u.location) {
    const loc = Date.parse(u.location.updatedAt || '');
    if (Number.isFinite(loc) && t - loc <= PRESENCE_WINDOW_MS) return true;
  }
  return false;
}
// A captain is WORKING only while his work heartbeat is fresh (<120s):
// workSeenAt is refreshed by starting work, polling requests, sending GPS
// and the app heartbeat *while already working*. Closing the app used to
// leave u.online=true forever (هاشم 2026-12-25: «الكابتن هاشم ما قام
// اتصل فجايب انه اتصل كيف») — now stale work expires and a presence ping
// or reopening the app can never revive it; he must press start again.
// Legacy captains with no workSeenAt yet count only on fresh GPS.
function isWorkingFresh(u, nowMs) {
  if (!u || u.role !== 'driver' || !u.online) return false;
  const t = Number.isFinite(nowMs) ? nowMs : Date.now();
  const work = Date.parse(u.workSeenAt || '');
  if (Number.isFinite(work)) return t - work <= PRESENCE_WINDOW_MS;
  const loc = u.location ? Date.parse(u.location.updatedAt || '') : NaN;
  return Number.isFinite(loc) && t - loc <= PRESENCE_WINDOW_MS;
}
function touchWork(u, nowMs) {
  if (!u || u.role !== 'driver' || !u.online) return false;
  const t = Number.isFinite(nowMs) ? nowMs : Date.now();
  const prev = Date.parse(u.workSeenAt || '');
  if (Number.isFinite(prev) && t - prev < PRESENCE_WRITE_MS) return false;
  u.workSeenAt = new Date(t).toISOString();
  return true;
}
function expireStaleDrivers(users, nowMs) {
  let changed = false;
  (users || []).forEach(u => {
    if (u.role === 'driver' && u.online && !isWorkingFresh(u, nowMs)) {
      u.online = false; changed = true;
    }
  });
  return changed;
}
function presenceFields(u, nowMs) {
  const present = isPresent(u, nowMs);
  return { online: present, presenceOnline: present,
    workingOnline: isWorkingFresh(u, nowMs),
    lastSeenAt: u.lastSeenAt || null };
}
// PRESENCE-END
function authUser(req) {
  const h = req.headers['authorization'] || '';
  const token = h.replace(/^Bearer\s+/i, '');
  const u = db.users.find(x => x.token && x.token === token) || null;
  if (u && touchPresence(u)) save();
  return u;
}

// «فريق نيل قو» counts (هاشم 2026-12-22: «عارف كم موظف عندي شغال في
// التطبيق»). Counts only — no photos or private fields. «Today» is Sudan
// time (Africa/Khartoum); «week» = last 7 days. Staff/admin roles can be
// added to this object later; for now the team = approved drivers.
function khartoumDay(d) {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Khartoum',
    year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); }
  catch (e) { return d.toISOString().slice(0, 10); }
}
function teamCounts() {
  const drivers = db.users.filter(u => u.role === 'driver');
  const riders = db.users.filter(u => u.role === 'rider');
  const today = khartoumDay(new Date());
  const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
  const isToday = u => u.createdAt && khartoumDay(new Date(u.createdAt)) === today;
  const isWeek = u => u.createdAt && new Date(u.createdAt).getTime() >= weekAgo;
  const onTrip = new Set(), activeRiders = new Set();
  db.rides.forEach(r => {
    if (['accepted','arrived','started'].includes(r.status) && r.driverId) onTrip.add(r.driverId);
    if (['open','accepted','arrived','started'].includes(r.status) && r.riderId) activeRiders.add(r.riderId);
  });
  return {
    driversTotal: drivers.length,
    driversApproved: drivers.filter(u => approvalStatus(u) === 'approved').length,
    driversPending: drivers.filter(u => approvalStatus(u) === 'pending').length,
    driversRejected: drivers.filter(u => approvalStatus(u) === 'rejected').length,
    driversOnline: drivers.filter(u => isWorkingFresh(u)).length,
    driversPresent: drivers.filter(u => isPresent(u)).length,
    ridersOnline: riders.filter(u => isPresent(u)).length,
    driversOnTrip: onTrip.size,
    driversNewToday: drivers.filter(isToday).length,
    driversNewWeek: drivers.filter(isWeek).length,
    ridersTotal: riders.length,
    ridersActiveNow: activeRiders.size,
    ridersNewToday: riders.filter(isToday).length,
    ridersNewWeek: riders.filter(isWeek).length
  };
}
function publicUser(u) {
  if (!u) return null;
  // One phone = one person = one name (هاشم 2026-12-24): returning a user
  // unifies rider+driver accounts on that phone to the canonical (fullest)
  // name; persisted on the next save().
  if (u.phone) unifyCanonicalName(db.users, u.phone);
  // Photos + application details are admin-only (and the driver's own):
  // never in public/rider views or the admin users list.
  const { token, photoSelf, photoVehicle, photoLicense, email, lastSeenAt,
          age, address, licenseNumber, vehicleModel, vehicleYear, ...rest } = u;
  return rest;
}
// Own view: the user himself may see his email; other riders/drivers never do.
function riderSelfView(u) {
  return Object.assign(publicUser(u), { email: u.email || '', verified: !!u.verified });
}
function driverSelfView(u) {
  return Object.assign(publicUser(u), { email: u.email || '', verified: !!u.verified,
    application: applicationView(u), approval: approvalView(u) },
    presenceFields(u), { online: isWorkingFresh(u) });
}
function adminUser(u) {
  return Object.assign(publicUser(u), { email: u.email || '', balance: driverBalance(u),
    approval: approvalView(u), application: applicationView(u),
    approvalStatus: u.role === 'driver' ? approvalStatus(u) : null,
    verified: !!u.verified, suspended: isSuspended(u),
    city: u.city || 'madani' }, presenceFields(u));
}
// Live captains on the map (هاشم 2026-12-24): online + approved +
// non-suspended drivers whose GPS location is fresh (<90s).
function liveDrivers(city) {
  const cutoff = Date.now() - 90 * 1000;
  return db.users.filter(u => isWorkingFresh(u)
    && approvalStatus(u) === 'approved' && !isSuspended(u)
    && u.location && Number.isFinite(u.location.lat) && Number.isFinite(u.location.lng)
    && Date.parse(u.location.updatedAt || '') >= cutoff
    && (!city || normCity(u.city) === normCity(city)));
}
function liveDriverView(u, admin) {
  const v = { id: u.id, lat: u.location.lat, lng: u.location.lng,
    vehicleClass: u.vehicleClass === 'rickshaw' ? 'rickshaw' : 'economy',
    city: u.city || 'madani', updatedAt: u.location.updatedAt };
  if (admin) Object.assign(v, { name: u.name || '', phone: u.phone || '',
    plate: u.plate || '', vehicle: u.vehicle || '' });
  return v;
}
function rideView(r) {
  // Attach the assigned driver's live location (if shared recently) so the
  // rider map can show the driver coming. Extra fields only — old app
  // versions ignore them, so this stays backward compatible.
  const view = Object.assign({}, r);
  delete view.pricingMultiplier; // factor detail admin-only; pricingLabel is public
  delete view.cancelFee; // hidden from rider at cancel time (هاشم)
  view.waiting = waitingInfo(r);
  if (!Number.isFinite(view.agreedPrice) && view.finalPrice != null)
    view.agreedPrice = view.finalPrice - (view.waitingFee || 0);
  const drv = r.driverId ? db.users.find(u => u.id === r.driverId) : null;
  if (drv && drv.location) view.driverLocation = drv.location;
  // Captain photo for the rider (هاشم 2026-12-23): once a captain is
  // chosen/accepted, the rider sees his personal + vehicle photos so he
  // knows who is coming. Never in open requests/offers, and the licence
  // photo stays admin-only always.
  if (drv && ['accepted','arrived','started','completed'].includes(r.status)) {
    if (drv.photoSelf) view.driverPhotoSelf = drv.photoSelf;
    if (drv.photoVehicle) view.driverPhotoVehicle = drv.photoVehicle;
    if (drv.vehicleModel) view.driverVehicleModel = drv.vehicleModel;
  }
  view.offers = (r.offers || []).map(o => {
    const od = db.users.find(u => u.id === o.driverId);
    return od && od.location ? Object.assign({}, o, { driverLocation: od.location }) : o;
  });
  return view;
}


// ---------- WhatsApp verification (reverse flow, manual confirmation) ----------
// User sends the code FROM his own WhatsApp to هاشم's dedicated نيل قو
// number; that proves he owns the number. هاشم taps «تأكيد ✓» in the admin
// app when the message arrives. Later phase: WhatsApp Business API webhook
// can auto-confirm by matching sender + code.
function normalizePhone(p) {
  let d = String(p || '').replace(/[^0-9]/g, '');
  if (d.startsWith('00249')) d = '0' + d.slice(5);
  else if (d.startsWith('249') && d.length >= 12) d = '0' + d.slice(3);
  else if (d.length === 9 && (d.startsWith('9') || d.startsWith('1'))) d = '0' + d;
  return d;
}
// Sudanese mobile numbers only (هاشم 2026-12-24, corrected 2026-12-25):
// 10 digits starting 09 (Zain/MTN) OR 01 (Sudani 011/012; 01x allowed
// generally so a new Sudani range is never locked out). +2499…/+2491…
// and 00249… normalize to 09…/01…. 05xxxxxxxx is Saudi and must be
// rejected for NEW registrations.
// Existing accounts with a bad-format number are grandfathered for LOGIN
// only (exact name+phone match) so nobody already registered is locked out.
const BAD_PHONE_MSG = 'اكتب رقم سوداني صحيح بيبدأ بـ 09 أو 01';
function validSudanesePhone(p) { return /^0[19]\d{8}$/.test(normalizePhone(p)); }
// Per-person ride outcome for admin «الناس المسجلة» (هاشم 2026-12-24):
// summary only — counts + last ride, never the full rides list per user.
const RIDE_STATUS_AR = { completed: 'تم', cancelled: 'اتلغى', open: 'مستني كابتن',
  accepted: 'الكابتن في الطريق', arrived: 'الكابتن وصل', started: 'المشوار شغال' };
function rideSummaryForUser(u, rides) {
  const mine = (rides || []).filter(r => r && (r.riderId === u.id || r.driverId === u.id));
  const active = ['open', 'accepted', 'arrived', 'started'];
  const last = mine.slice().sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] || null;
  const priceOf = r => [r.finalPrice, r.agreedPrice, r.offerPrice, r.suggestedPrice]
    .map(Number).find(v => Number.isFinite(v) && v > 0) || null;
  return {
    total: mine.length,
    completed: mine.filter(r => r.status === 'completed').length,
    cancelled: mine.filter(r => r.status === 'cancelled').length,
    active: mine.filter(r => active.includes(r.status)).length,
    lastRide: last ? {
      status: last.status || '', statusAr: RIDE_STATUS_AR[last.status] || last.status || '',
      from: last.from || '', to: last.to || '', createdAt: last.createdAt || '',
      completedAt: last.completedAt || null, price: priceOf(last),
      finalPrice: Number.isFinite(Number(last.finalPrice)) && last.finalPrice != null ? Number(last.finalPrice) : null,
      agreedPrice: Number.isFinite(Number(last.agreedPrice)) && last.agreedPrice != null ? Number(last.agreedPrice) : null,
      roleInRide: last.driverId === u.id ? 'driver' : 'rider'
    } : null
  };
}
// AUTH-HELPERS-START (pure functions; extracted by work/test_auth.js)
// Name+phone login (هاشم 2026-12-24): a returning, already-accepted user
// enters with his name and phone only — no code every time. The name check
// is tolerant: spaces collapsed, Arabic letter variants folded
// (ي/ى, ة/ه, إ/أ/آ/ا, ؤ/و, ئ/ي), diacritics/tatweel dropped, case-insensitive.
function normalizeName(n) {
  return String(n || '').toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[إأآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/[^\p{L}\p{N} ]/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}
function namesMatch(a, b) {
  const x = normalizeName(a), y = normalizeName(b);
  return !!x && x === y;
}
// One phone = one person = one name (هاشم 2026-12-24). The phone is the
// verified identity; the FIRST registered name is canonical, and when the
// same phone already carries two spellings (rider «هاشم» + captain
// «هاشم عمر هاشم علي») the fullest/longest one wins everywhere. Logging in
// or re-registering with a shorter form never renames the person.
function nameWords(n) { const x = normalizeName(n); return x ? x.split(' ') : []; }
// Entered name is acceptable for login when it equals the canonical name or
// is a word-subset of it in order («هاشم» / «هاشم عمر» / «هاشم علي» for
// «هاشم عمر هاشم علي»). A totally different name is rejected.
function nameMatchesCanonical(entered, canonical) {
  const e = nameWords(entered), c = nameWords(canonical);
  if (!e.length || !c.length || e.length > c.length) return false;
  let i = 0;
  for (const w of c) if (w === e[i]) i++;
  return i === e.length;
}
function pickCanonicalName(names) {
  const clean = (names || []).map(n => String(n || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!clean.length) return '';
  return clean.slice().sort((a, b) =>
    nameWords(b).length - nameWords(a).length || b.length - a.length)[0];
}
// Sets every account on this phone (both roles) to the canonical name.
// extraName joins the candidates only when it is the same person written
// fuller/shorter (subset relation), so a stranger's name never renames.
// Returns { name, changed, accounts }.
function unifyCanonicalName(users, phone, extraName) {
  const accounts = (users || []).filter(u => u && u.phone === phone);
  const existing = pickCanonicalName(accounts.map(u => u.name));
  let name = existing;
  if (extraName && (!existing || nameMatchesCanonical(extraName, existing)
      || nameMatchesCanonical(existing, extraName)))
    name = pickCanonicalName([existing, extraName]);
  let changed = false;
  if (name) accounts.forEach(u => { if (u.name !== name) { u.name = name; changed = true; } });
  return { name, changed, accounts };
}
function normalizeEmail(e) { return String(e || '').trim().toLowerCase(); }
function validEmail(e) {
  return /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(normalizeEmail(e));
}
// Grandfather rule: accounts accepted before WhatsApp verification existed
// (or while it was off) must never be locked out of name+phone login.
// New accounts created from now on get verificationStatus 'verified'
// (code confirmed) or 'pending' (created while verification was on but the
// code was never confirmed — only possible via restore/manual data).
// Anything without a 'pending' status — old records with a token, users
// with rides, 'grandfathered' — counts as already accepted by هاشم/system.
function isGrandfathered(u, rides) {
  if (!u) return false;
  if (u.verified || u.verificationStatus === 'verified') return true;
  if (u.verificationStatus === 'pending') return false;
  if (u.verificationStatus === 'grandfathered') return true;
  if (u.token) return true;
  return (rides || []).some(r => r.riderId === u.id || r.driverId === u.id);
}
// AUTH-HELPERS-END
function cloudConfigured() {
  const s = db.settings;
  return !!(s.waPhoneNumberId && s.waAccessToken && s.waTemplateName);
}
// Mode: 'cloud' = automatic OTP via official Meta Cloud API (primary).
// 'manual' = interim reverse-WhatsApp + هاشم confirms in admin app.
// 'off' = not activated yet (apps say so honestly, register as before).
function verificationMode() {
  if (db.settings.verificationEnabled === false) return 'off';
  if (cloudConfigured()) return 'cloud';
  if (db.settings.whatsappNumber) return 'manual';
  return 'off';
}
function verificationOn() { return verificationMode() !== 'off'; }
function verificationPublic() {
  const mode = verificationMode();
  return { enabled: mode !== 'off', mode,
    whatsappNumber: mode === 'manual' ? db.settings.whatsappNumber : '' };
}
// Settings as returned to the admin app: token masked, never the real value.
function maskedSettings() {
  const s = Object.assign({}, db.settings);
  s.waAccessTokenSet = !!s.waAccessToken;
  s.waAccessToken = s.waAccessToken ? '••••••••' : '';
  return s;
}
const codeHash = (phone, code) =>
  crypto.createHash('sha256').update(phone + ':' + code).digest('hex');
// Send OTP via official WhatsApp Cloud API. Template must be an approved
// AUTHENTICATION template; payload = body parameter (the code) + copy-code
// button parameter. If هاشم's approved template has no button, set
// WA_TEMPLATE_BUTTON=0 in Railway variables. WA_GRAPH_BASE overrides the
// Graph base URL (used only for local mock testing, never in production).
async function sendWhatsAppOtp(phone, code) {
  const s = db.settings;
  const base = process.env.WA_GRAPH_BASE || 'https://graph.facebook.com/v21.0';
  const to = '249' + phone.slice(1); // 09xxxxxxxx -> 2499xxxxxxxx
  const components = [{ type: 'body', parameters: [{ type: 'text', text: code }] }];
  if (process.env.WA_TEMPLATE_BUTTON !== '0')
    components.push({ type: 'button', sub_type: 'url', index: '0',
      parameters: [{ type: 'text', text: code }] });
  const r = await fetch(base + '/' + encodeURIComponent(s.waPhoneNumberId) + '/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.waAccessToken },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'template',
      template: { name: s.waTemplateName, language: { code: s.waTemplateLang || 'ar' }, components } })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('whatsapp_send_failed: ' + JSON.stringify(j.error || j).slice(0, 300));
  return j;
}
function expireVerifications() {
  const t = Date.now();
  db.verifications.forEach(v => {
    if (v.status === 'pending' && v.expiresAt < t) v.status = 'expired';
  });
}


const PRIVACY_HTML = "<!DOCTYPE html><html lang=\"ar\" dir=\"rtl\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>\u0633\u064a\u0627\u0633\u0629 \u0627\u0644\u062e\u0635\u0648\u0635\u064a\u0629 \u2014 \u0646\u064a\u0644 \u0642\u0648</title>\n<style>body{font-family:sans-serif;max-width:760px;margin:24px auto;padding:0 16px;line-height:1.9;color:#123}</style>\n</head><body>\n<h1>\u0633\u064a\u0627\u0633\u0629 \u0627\u0644\u062e\u0635\u0648\u0635\u064a\u0629 \u2014 \u0646\u064a\u0644 \u0642\u0648 (Nile Go)</h1>\n<p>\u0622\u062e\u0631 \u062a\u062d\u062f\u064a\u062b: 24 \u062f\u064a\u0633\u0645\u0628\u0631 2026</p>\n<h2>\u0627\u0644\u0628\u064a\u0627\u0646\u0627\u062a \u0627\u0644\u0628\u0646\u062c\u0645\u0639\u0647\u0627</h2>\n<ul><li>\u0627\u0644\u0627\u0633\u0645 \u0648\u0631\u0642\u0645 \u0627\u0644\u062a\u0644\u0641\u0648\u0646 \u0648\u0627\u0644\u0625\u064a\u0645\u064a\u0644 \u0648\u0627\u0644\u0645\u062f\u064a\u0646\u0629 \u0639\u0646\u062f \u0625\u0646\u0634\u0627\u0621 \u0627\u0644\u062d\u0633\u0627\u0628.</li>\n<li>\u0627\u0644\u0645\u0648\u0642\u0639 \u0627\u0644\u062c\u063a\u0631\u0627\u0641\u064a \u0623\u062b\u0646\u0627\u0621 \u0637\u0644\u0628 \u0627\u0644\u0645\u0634\u0648\u0627\u0631 \u0648\u0644\u0644\u0643\u0627\u0628\u062a\u0646 \u0623\u062b\u0646\u0627\u0621 \u0645\u0627 \u0647\u0648 \u0645\u062a\u0627\u062d/\u0641\u064a \u0645\u0634\u0648\u0627\u0631\u060c \u0639\u0634\u0627\u0646 \u0646\u0648\u0631\u064a \u0627\u0644\u0639\u0631\u0628\u0627\u062a \u0627\u0644\u0642\u0631\u064a\u0628\u0629 \u0648\u0646\u0648\u0635\u0644 \u0627\u0644\u0637\u0631\u0641\u064a\u0646.</li>\n<li>\u0644\u0644\u0643\u0628\u0627\u062a\u0646: \u0635\u0648\u0631 \u0634\u062e\u0635\u064a\u0629 \u0648\u0635\u0648\u0631\u0629 \u0627\u0644\u0639\u0631\u0628\u064a\u0629 \u0648\u0627\u0644\u0631\u062e\u0635\u0629 \u0648\u0628\u064a\u0627\u0646\u0627\u062a \u0627\u0644\u0639\u0631\u0628\u064a\u0629 \u0648\u0627\u0644\u0644\u0648\u062d\u0629\u060c \u0644\u0645\u0631\u0627\u062c\u0639\u0629 \u0627\u0644\u0627\u0646\u0636\u0645\u0627\u0645.</li>\n<li>\u0633\u062c\u0644 \u0627\u0644\u0645\u0634\u0627\u0648\u064a\u0631 \u0648\u0627\u0644\u0623\u0633\u0639\u0627\u0631 \u0648\u0627\u0644\u062a\u0642\u064a\u064a\u0645\u0627\u062a \u0648\u0627\u0644\u0634\u0643\u0627\u0648\u0649.</li>\n<li>\u0628\u064a\u0627\u0646\u0627\u062a \u0627\u0644\u0645\u062d\u0641\u0638\u0629 \u0648\u0634\u062d\u0646 \u0628\u0646\u0643\u0643 (\u0627\u0644\u0645\u0628\u0644\u063a \u0648\u0635\u0648\u0631\u0629 \u0627\u0644\u062a\u062d\u0648\u064a\u0644) \u0644\u062a\u0623\u0643\u064a\u062f \u0627\u0644\u0634\u062d\u0646.</li></ul>\n<h2>\u0644\u064a\u0647 \u0628\u0646\u0633\u062a\u062e\u062f\u0645\u0647\u0627</h2>\n<p>\u062a\u0634\u063a\u064a\u0644 \u062e\u062f\u0645\u0629 \u0627\u0644\u0645\u0634\u0627\u0648\u064a\u0631\u060c \u0645\u0637\u0627\u0628\u0642\u0629 \u0627\u0644\u0631\u0627\u0643\u0628 \u0648\u0627\u0644\u0643\u0627\u0628\u062a\u0646\u060c \u062d\u0633\u0627\u0628 \u0627\u0644\u0633\u0639\u0631\u060c \u0627\u0644\u0623\u0645\u0627\u0646 \u0648\u0645\u0646\u0639 \u0627\u0644\u0627\u062d\u062a\u064a\u0627\u0644\u060c \u062f\u0639\u0645 \u0627\u0644\u0645\u0633\u062a\u062e\u062f\u0645\u060c \u0648\u062a\u062d\u0633\u064a\u0646 \u0627\u0644\u062e\u062f\u0645\u0629.</p>\n<h2>\u0627\u0644\u0645\u0634\u0627\u0631\u0643\u0629</h2>\n<p>\u0645\u0627 \u0628\u0646\u0628\u064a\u0639 \u0628\u064a\u0627\u0646\u0627\u062a\u0643. \u0628\u0646\u0634\u0627\u0631\u0643 \u0628\u0633 \u0627\u0644\u0644\u0627\u0632\u0645 \u0644\u0644\u0645\u0634\u0648\u0627\u0631: \u0627\u0644\u0631\u0627\u0643\u0628 \u0628\u064a\u0634\u0648\u0641 \u0627\u0633\u0645 \u0627\u0644\u0643\u0627\u0628\u062a\u0646 \u0648\u0639\u0631\u0628\u064a\u062a\u0647 \u0648\u0644\u0648\u062d\u062a\u0647 \u0648\u0645\u0648\u0642\u0639\u0647 \u0623\u062b\u0646\u0627\u0621 \u0627\u0644\u0645\u0634\u0648\u0627\u0631\u060c \u0648\u0627\u0644\u0643\u0627\u0628\u062a\u0646 \u0628\u064a\u0634\u0648\u0641 \u0627\u0633\u0645 \u0627\u0644\u0631\u0627\u0643\u0628 \u0648\u0646\u0642\u0637\u062a\u064a \u0627\u0644\u0627\u0646\u0637\u0644\u0627\u0642 \u0648\u0627\u0644\u0648\u0635\u0648\u0644. \u0645\u0645\u0643\u0646 \u0646\u0634\u0627\u0631\u0643 \u0645\u0639 \u0645\u0632\u0648\u062f\u064a \u0627\u0633\u062a\u0636\u0627\u0641\u0629 \u0648\u062e\u062f\u0645\u0627\u062a \u0631\u0633\u0627\u0626\u0644/\u0648\u0627\u062a\u0633\u0627\u0628 \u0644\u062a\u0634\u063a\u064a\u0644 \u0627\u0644\u062e\u062f\u0645\u0629\u060c \u0623\u0648 \u0644\u0648 \u0627\u0644\u0642\u0627\u0646\u0648\u0646 \u0637\u0644\u0628.</p>\n<h2>\u0627\u0644\u062d\u0641\u0638 \u0648\u0627\u0644\u062d\u0630\u0641</h2>\n<p>\u0628\u0646\u062d\u062a\u0641\u0638 \u0628\u0627\u0644\u0628\u064a\u0627\u0646\u0627\u062a \u0637\u0648\u0644 \u0645\u0627 \u062d\u0633\u0627\u0628\u0643 \u0634\u063a\u0627\u0644 \u0648\u0644\u0644\u0623\u063a\u0631\u0627\u0636 \u0627\u0644\u0642\u0627\u0646\u0648\u0646\u064a\u0629 \u0648\u0627\u0644\u0645\u062d\u0627\u0633\u0628\u064a\u0629. \u0644\u062d\u0630\u0641 \u062d\u0633\u0627\u0628\u0643 \u0648\u0628\u064a\u0627\u0646\u0627\u062a\u0643 \u062a\u0648\u0627\u0635\u0644 \u0645\u0639\u0627\u0646\u0627 \u0639\u0644\u0649: [CONTACT_EMAIL] \u0623\u0648 \u0648\u0627\u062a\u0633\u0627\u0628 [CONTACT_WHATSAPP] \u0648\u062d\u0646\u062d\u0630\u0641\u0647\u0627 \u062e\u0644\u0627\u0644 30 \u064a\u0648\u0645 \u0645\u0627 \u0639\u062f\u0627 \u0645\u0627 \u064a\u0644\u0632\u0645 \u0642\u0627\u0646\u0648\u0646\u064a\u064b\u0627.</p>\n<h2>\u0627\u0644\u0623\u0645\u0627\u0646</h2>\n<p>\u0627\u0644\u0627\u062a\u0635\u0627\u0644 \u0645\u0634\u0641\u0631 (HTTPS)\u060c \u0648\u0627\u0644\u0648\u0635\u0648\u0644 \u0644\u0628\u064a\u0627\u0646\u0627\u062a \u0627\u0644\u0625\u062f\u0627\u0631\u0629 \u0628\u0645\u0641\u062a\u0627\u062d \u062e\u0627\u0635.</p>\n<h2>\u0627\u0644\u0623\u0637\u0641\u0627\u0644</h2><p>\u0627\u0644\u062e\u062f\u0645\u0629 \u0645\u0627 \u0645\u0648\u062c\u0647\u0629 \u0644\u0645\u0646 \u0647\u0645 \u062f\u0648\u0646 18 \u0633\u0646\u0629.</p>\n<h2>\u0627\u0644\u062a\u0648\u0627\u0635\u0644</h2><p>[CONTACT_EMAIL] \u2014 [CONTACT_WHATSAPP]</p>\n<hr dir=\"ltr\">\n<div dir=\"ltr\" style=\"text-align:left\">\n<h1>Privacy Policy \u2014 Nile Go</h1><p>Last updated: 24 December 2026</p>\n<h2>Data we collect</h2><ul>\n<li>Name, phone number, email and city when you create an account.</li>\n<li>Location while requesting a ride, and for captains while available/on a trip, to show nearby vehicles and connect rider and captain.</li>\n<li>For captains: profile, vehicle and licence photos, vehicle and plate details, for join-request review.</li>\n<li>Ride history, fares, ratings and complaints.</li>\n<li>Wallet and Bankak top-up data (amount and transfer screenshot) to confirm top-ups.</li></ul>\n<h2>Why</h2><p>To operate rides, match riders and captains, calculate fares, safety and fraud prevention, support, and improve the service.</p>\n<h2>Sharing</h2><p>We do not sell your data. We share only what a ride needs: the rider sees the captain's name, vehicle, plate and live location during the ride; the captain sees the rider's name and pickup/drop-off points. We may use hosting and messaging/WhatsApp providers to run the service, or disclose if legally required.</p>\n<h2>Retention &amp; deletion</h2><p>We keep data while your account is active and for legal/accounting needs. To delete your account and data contact [CONTACT_EMAIL] or WhatsApp [CONTACT_WHATSAPP]; we delete within 30 days except legally required records.</p>\n<h2>Security</h2><p>Encrypted connection (HTTPS); admin data protected by a private key.</p>\n<h2>Children</h2><p>The service is not directed at under-18s.</p>\n<h2>Contact</h2><p>[CONTACT_EMAIL] \u2014 [CONTACT_WHATSAPP]</p></div>\n</body></html>";
const TERMS_HTML = "<!DOCTYPE html><html lang=\"ar\" dir=\"rtl\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>\u0634\u0631\u0648\u0637 \u0627\u0644\u0627\u0633\u062a\u062e\u062f\u0627\u0645 \u2014 \u0646\u064a\u0644 \u0642\u0648</title>\n<style>body{font-family:sans-serif;max-width:760px;margin:24px auto;padding:0 16px;line-height:1.9;color:#123}</style></head><body>\n<h1>\u0634\u0631\u0648\u0637 \u0627\u0644\u0627\u0633\u062a\u062e\u062f\u0627\u0645 \u2014 \u0646\u064a\u0644 \u0642\u0648</h1><p>\u0622\u062e\u0631 \u062a\u062d\u062f\u064a\u062b: 24 \u062f\u064a\u0633\u0645\u0628\u0631 2026</p>\n<ul><li>\u0646\u064a\u0644 \u0642\u0648 \u0645\u0646\u0635\u0629 \u0628\u062a\u0631\u0628\u0637 \u0627\u0644\u0631\u0627\u0643\u0628 \u0628\u0627\u0644\u0643\u0627\u0628\u062a\u0646\u061b \u0639\u0642\u062f \u0627\u0644\u0645\u0634\u0648\u0627\u0631 \u0628\u064a\u0646 \u0627\u0644\u0631\u0627\u0643\u0628 \u0648\u0627\u0644\u0643\u0627\u0628\u062a\u0646.</li>\n<li>\u0627\u0644\u0633\u0639\u0631 \u0627\u0644\u0628\u064a\u062a\u0641\u0642 \u0639\u0644\u064a\u0647 \u0641\u064a \u0627\u0644\u062a\u0637\u0628\u064a\u0642 \u0647\u0648 \u0633\u0639\u0631 \u0627\u0644\u0645\u0634\u0648\u0627\u0631\u060c \u0648\u0631\u0633\u0648\u0645 \u0627\u0644\u0627\u0646\u062a\u0638\u0627\u0631 \u0628\u0639\u062f \u0627\u0644\u062f\u0642\u0627\u0626\u0642 \u0627\u0644\u0645\u062c\u0627\u0646\u064a\u0629 \u0628\u062a\u062a\u0636\u0627\u0641 \u062d\u0633\u0628 \u0627\u0644\u0645\u0639\u0644\u0646.</li>\n<li>\u0627\u0644\u0643\u0627\u0628\u062a\u0646 \u0645\u0633\u0624\u0648\u0644 \u0639\u0646 \u0631\u062e\u0635\u062a\u0647 \u0648\u0639\u0631\u0628\u064a\u062a\u0647 \u0648\u0633\u0644\u0627\u0645\u0629 \u0627\u0644\u0645\u0634\u0648\u0627\u0631\u060c \u0648\u0627\u0644\u0631\u0627\u0643\u0628 \u0645\u0633\u0624\u0648\u0644 \u0639\u0646 \u0635\u062d\u0629 \u0646\u0642\u0637\u0629 \u0627\u0644\u0627\u0646\u0637\u0644\u0627\u0642.</li>\n<li>\u0627\u0644\u0625\u0644\u063a\u0627\u0621 \u0627\u0644\u0645\u062a\u0643\u0631\u0631 \u0623\u0648 \u0627\u0644\u0633\u0644\u0648\u0643 \u0627\u0644\u0645\u0633\u064a\u0621 \u0645\u0645\u0643\u0646 \u064a\u0624\u062f\u064a \u0644\u0625\u064a\u0642\u0627\u0641 \u0627\u0644\u062d\u0633\u0627\u0628 \u0628\u0639\u062f \u0645\u0631\u0627\u062c\u0639\u0629 \u0627\u0644\u0634\u0643\u0627\u0648\u0649.</li>\n<li>\u0639\u0645\u0648\u0644\u0629 \u0627\u0644\u0645\u0646\u0635\u0629 \u0639\u0644\u0649 \u0627\u0644\u0643\u0627\u0628\u062a\u0646 3% \u0645\u0646 \u0627\u0644\u0645\u0634\u0648\u0627\u0631 \u0627\u0644\u062a\u0645.</li>\n<li>\u0644\u0644\u062a\u0648\u0627\u0635\u0644: [CONTACT_EMAIL] \u2014 [CONTACT_WHATSAPP]</li></ul>\n<hr dir=\"ltr\"><div dir=\"ltr\" style=\"text-align:left\"><h1>Terms of Use \u2014 Nile Go</h1>\n<ul><li>Nile Go connects riders and captains; the ride contract is between them.</li>\n<li>The fare agreed in the app is the ride fare; waiting fees after the free minutes are added as shown.</li>\n<li>Captains are responsible for their licence, vehicle and ride safety; riders for a correct pickup point.</li>\n<li>Repeated cancellations or abusive behaviour may lead to suspension after complaint review.</li>\n<li>Platform commission is 3% of completed rides, charged to the captain.</li>\n<li>Contact: [CONTACT_EMAIL] \u2014 [CONTACT_WHATSAPP]</li></ul></div></body></html>";

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (req.method === 'OPTIONS') return send(res, 204, {});
  try {
    // health + public config
    if (p === '/privacy' || p === '/terms') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(p === '/privacy' ? PRIVACY_HTML : TERMS_HTML);
    }
    // Rider wallet: coming soon (هاشم 2026-12-25) — no test top-up.
    if ((p === '/api/wallet/topup' || p === '/api/wallet') && req.method === 'POST') {
      return send(res, 410, { error: 'wallet_coming_soon', message: 'المحفظة جاية في الطريق 👜✨ قريبًا تقدر تشحن وتدفع من جوّه التطبيق، هسي الدفع كاش أو بنكك للكابتن' });
    }
    if (p === '/api/health') return send(res, 200, { ok: true, app: 'nile-go', time: now() });
    if (p === '/api/pricing') return send(res, 200, { pricing: publicPricing(url.searchParams.get('city') || 'madani', { lat: url.searchParams.get('lat'), lng: url.searchParams.get('lng'), cls: url.searchParams.get('cls') }) });
    if (p === '/api/config') return send(res, 200, { pricing: publicPricing(url.searchParams.get('city') || 'madani', { lat: url.searchParams.get('lat'), lng: url.searchParams.get('lng'), cls: url.searchParams.get('cls') }), verification: verificationPublic(), waiting: { freeMinutes: db.settings.waitingFreeMinutes, feePerMinute: db.settings.waitingFeePerMinute } });


    // WhatsApp verification: start + status (public, code is the proof)
    if (p === '/api/verify/start' && req.method === 'POST') {
      if (!verificationOn())
        return send(res, 200, { enabled: false, error: 'تأكيد الواتساب لسه ما اتفعّلش' });
      const b = await readBody(req);
      const phone = normalizePhone(b.phone);
      const existingUser = ['rider', 'driver'].includes(b.role)
        ? db.users.find(x => x.phone === phone && x.role === b.role) : null;
      // Bad-format number: no code is ever sent to it. An already-accepted
      // legacy account needs no code anyway (handled just below).
      if (!['rider', 'driver'].includes(b.role)
          || (!validSudanesePhone(phone)
              && !(existingUser && (existingUser.verified || isGrandfathered(existingUser, db.rides)))))
        return send(res, 400, { error: BAD_PHONE_MSG, code: 'bad_phone', message: BAD_PHONE_MSG });
      // Driver login («عندي حساب»): unknown phone is told plainly and
      // offered a new application; a known driver still gets a code.
      if (b.purpose === 'login' && b.role === 'driver' && !existingUser)
        return send(res, 404, { code: 'not_found',
          error: 'الرقم ده ما مسجل عندنا يا كابتن. لو أول مرة، اعمل حساب جديد وابعث طلب انضمام.' });
      // Registration of an already-registered, already-accepted user: no code.
      // An account still pending verification DOES get a code, so the
      // register tab can finish confirming it instead of bypassing the gate.
      if (existingUser && b.purpose !== 'login'
          && (existingUser.verified || isGrandfathered(existingUser, db.rides)))
        return send(res, 200, { enabled: true, existing: true });
      expireVerifications();
      const recent = db.verifications.filter(v => v.phone === phone && v.role === b.role
        && Date.now() - v.createdAtMs < 10 * 60 * 1000);
      if (recent.length >= 3)
        return send(res, 429, { error: 'طلبت أكواد كتير. استنى عشر دقايق وحاول تاني.' });
      // a fresh code replaces any older pending one for this phone+role
      db.verifications.forEach(v => {
        if (v.phone === phone && v.role === b.role && v.status === 'pending') v.status = 'replaced';
      });
      const code = String(crypto.randomInt(100000, 1000000));
      const mode = verificationMode();
      const v = { id: id(), phone, role: b.role, name: String(b.name || '').slice(0, 80),
        // cloud mode: only the hash is stored; the code goes to the user's
        // WhatsApp and is never returned to the app. manual mode keeps the
        // code visible so هاشم can match it against the incoming message.
        code: mode === 'cloud' ? '' : code, codeHash: codeHash(phone, code), mode,
        status: 'pending', attempts: 0,
        createdAt: now(), createdAtMs: Date.now(), expiresAt: Date.now() + 10 * 60 * 1000 };
      db.verifications.push(v); save();
      if (mode === 'cloud') {
        try { await sendWhatsAppOtp(phone, code); }
        catch (e) {
          v.status = 'send_failed'; save();
          console.error(e.message);
          return send(res, 502, { error: 'ما قدرناش نبعت كود الواتساب دلوقتي. اتأكد إن رقمك عليه واتساب وحاول تاني.' });
        }
        return send(res, 200, { enabled: true, mode: 'cloud', expiresInSec: 600, verificationId: v.id });
      }
      return send(res, 200, { enabled: true, mode: 'manual', code, whatsappNumber: db.settings.whatsappNumber,
        expiresInSec: 600, verificationId: v.id });
    }
    if (p === '/api/verify/status' && req.method === 'GET') {
      expireVerifications();
      const phone = normalizePhone(url.searchParams.get('phone'));
      const role = url.searchParams.get('role') || '';
      const code = String(url.searchParams.get('code') || '');
      const v = db.verifications.slice().reverse().find(x => x.phone === phone && x.role === role && (x.code === code || x.codeHash === codeHash(phone, code)));
      if (!v) {
        const pend = db.verifications.slice().reverse().find(x => x.phone === phone && x.role === role && x.status === 'pending');
        if (pend) { pend.attempts++; if (pend.attempts >= 5) pend.status = 'rejected'; save(); }
        return send(res, 404, { status: 'not_found', error: 'الكود ما صحيح' });
      }
      return send(res, 200, { status: v.status, expiresInSec: Math.max(0, Math.round((v.expiresAt - Date.now()) / 1000)) });
    }

    // Cloud mode: user types the code he received on WhatsApp.
    if (p === '/api/verify/check' && req.method === 'POST') {
      const b = await readBody(req);
      const phone = normalizePhone(b.phone);
      const code = String(b.code || '').trim();
      expireVerifications();
      const v = db.verifications.slice().reverse().find(x =>
        x.phone === phone && x.role === b.role && x.mode === 'cloud' && x.status === 'pending');
      if (!v) return send(res, 404, { status: 'not_found', error: 'ما في كود مستني للرقم ده. اطلب كود جديد.' });
      if (v.codeHash !== codeHash(phone, code)) {
        v.attempts++;
        if (v.attempts >= 5) v.status = 'rejected';
        save();
        return send(res, 400, { status: v.status, error: v.status === 'rejected'
          ? 'حاولت كتير بالغلط، اطلب كود جديد.' : 'الكود ما صحيح، اتأكد منه وحاول تاني.' });
      }
      v.status = 'confirmed'; v.decidedAt = now(); v.decidedAtMs = Date.now(); save();
      return send(res, 200, { status: 'confirmed' });
    }

    // admin dashboard (HTML) + admin API
    if (p === '/admin') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(adminHtml());
    }
    if (p.startsWith('/api/admin/')) {
      if ((req.headers['x-admin-key'] || url.searchParams.get('key')) !== ADMIN_KEY)
        return send(res, 401, { error: 'unauthorized' });
      if (p === '/api/admin/stats') {
        const done = db.rides.filter(r => r.status === 'completed');
        // Owner profit is 3% of every completed ride (2026-12-22). Compute
        // from finalPrice so rides completed before the 3% change count too.
        const commOf = r => Math.round((r.finalPrice || 0) * 0.03);
        const day = d => (d || '').slice(0, 10), mon = d => (d || '').slice(0, 7);
        const today = now().slice(0, 10), month = now().slice(0, 7);
        const dueByDriver = {};
        done.forEach(r => {
          const k = r.driverId || r.driverName || '?';
          if (!dueByDriver[k]) dueByDriver[k] = { driverId: r.driverId, driverName: r.driverName || '', driverPhone: r.driverPhone || '', trips: 0, commissionDue: 0 };
          dueByDriver[k].trips++; dueByDriver[k].commissionDue += commOf(r);
        });
        return send(res, 200, {
          users: db.users.length,
          riders: db.users.filter(u => u.role === 'rider').length,
          drivers: db.users.filter(u => u.role === 'driver').length,
          driversOnline: db.users.filter(u => isWorkingFresh(u)).length,
          ridersOnline: db.users.filter(u => u.role === 'rider' && isPresent(u)).length,
          rides: db.rides.length,
          ridesCompleted: done.length,
          ridesCancelled: db.rides.filter(r => r.status === 'cancelled').length,
          ridesOpen: db.rides.filter(r => r.status === 'open').length,
          ridesActive: db.rides.filter(r => ['open','accepted','arrived','started'].includes(r.status)).length,
          grossFares: done.reduce((a, r) => a + (r.finalPrice || 0), 0),
          commissionRate: 0.03,
          commissionEarned: done.reduce((a, r) => a + commOf(r), 0),
          commissionToday: done.filter(r => day(r.completedAt || r.createdAt) === today).reduce((a, r) => a + commOf(r), 0),
          commissionMonth: done.filter(r => mon(r.completedAt || r.createdAt) === month).reduce((a, r) => a + commOf(r), 0),
          dueByDriver: Object.values(dueByDriver).sort((a, b) => b.commissionDue - a.commissionDue),
          wallet: {
            totalDriverBalances: db.users.filter(u => u.role === 'driver').reduce((a, u) => a + driverBalance(u), 0),
            driversLowBalance: db.users.filter(u => u.role === 'driver' && driverBalance(u) < db.settings.minDriverBalance).length,
            minDriverBalance: db.settings.minDriverBalance,
            topupInstructions: db.settings.topupInstructions,
            bankakAccountNumber: db.settings.bankakAccountNumber || '',
            bankakAccountName: db.settings.bankakAccountName || ''
          },
          pendingTopupRequests: db.topupRequests.filter(r => r.status === 'pending').length,
          pendingComplaints: (db.complaints || []).filter(c => c.status === 'open').length,
          pricing: adminPricingState(),
          team: teamCounts(),
          pendingDriverApprovals: db.users.filter(u => u.role === 'driver' && approvalStatus(u) === 'pending').length,
          pendingVerifications: db.verifications.filter(v => v.status === 'pending' && v.expiresAt > Date.now()).length,
          verification: verificationPublic(),
          settings: maskedSettings()
        });
      }
      if (p === '/api/admin/pricing') return send(res, 200, { pricing: adminPricingState() });
      if (p === '/api/admin/events' && req.method === 'GET') {
        const raw = url.searchParams.get('since');
        let sinceMs = Date.now() - 24 * 3600 * 1000;
        if (raw != null && raw !== '') {
          sinceMs = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
          if (!Number.isFinite(sinceMs)) return send(res, 400, { error: 'since لازم تكون وقت صحيح' });
        }
        const events = adminEventsSince(db, sinceMs, Number(url.searchParams.get('limit')) || 100);
        return send(res, 200, { events, since: sinceMs, serverTime: Date.now(),
          nextSince: events.length ? events[events.length - 1].tsMs : sinceMs });
      }
      if (p === '/api/admin/verifications' && req.method === 'GET') {
        expireVerifications();
        const list = db.verifications.filter(v => url.searchParams.get('all') === '1' || (v.status === 'pending' && v.expiresAt > Date.now())).slice(-100).reverse()
          .map(v => ({ id: v.id, name: v.name, phone: v.phone, role: v.role, code: v.code,
            status: v.status, createdAt: v.createdAt,
            expiresInSec: Math.max(0, Math.round((v.expiresAt - Date.now()) / 1000)) }));
        return send(res, 200, { verifications: list, verification: verificationPublic(),
          whatsappNumber: db.settings.whatsappNumber || '', verificationEnabled: db.settings.verificationEnabled !== false,
          cloud: { configured: cloudConfigured(), phoneNumberId: db.settings.waPhoneNumberId || '',
            tokenSet: !!db.settings.waAccessToken, templateName: db.settings.waTemplateName || '',
            templateLang: db.settings.waTemplateLang || 'ar' } });
      }
      const verMatch = p.match(/^\/api\/admin\/verifications\/([a-f0-9]+)\/(confirm|reject)$/);
      if (verMatch && req.method === 'POST') {
        expireVerifications();
        const v = db.verifications.find(x => x.id === verMatch[1]);
        if (!v) return send(res, 404, { error: 'طلب التأكيد ده ما موجود' });
        if (v.status !== 'pending')
          return send(res, 400, { error: 'طلب التأكيد ده حالته: ' + v.status });
        v.status = verMatch[2] === 'confirm' ? 'confirmed' : 'rejected';
        v.decidedAt = now(); v.decidedAtMs = Date.now(); save();
        return send(res, 200, { ok: true, status: v.status });
      }
      if (p === '/api/admin/rides') return send(res, 200, { rides: db.rides.slice(-200).reverse() });
      if (p === '/api/admin/users') {
        if (expireStaleDrivers(db.users)) save();
        return send(res, 200, { users: db.users.map(u => Object.assign(
        u.role === 'driver' ? adminUser(u)
          : Object.assign(publicUser(u), { email: u.email || '', verified: !!u.verified, suspended: isSuspended(u), city: u.city || 'madani' }),
        Object.assign(presenceFields(u), { phoneValid: validSudanesePhone(u.phone), rideSummary: rideSummaryForUser(u, db.rides),
          rolesForPhone: db.users.filter(x => x.phone === u.phone).map(x => x.role),
          bothRoles: db.users.some(x => x.phone === u.phone && x.role !== u.role) }))) });
      }
      if (p === '/api/admin/drivers/live' && req.method === 'GET') {
        return send(res, 200, { drivers: liveDrivers(url.searchParams.get('city') || '')
          .map(u => liveDriverView(u, true)) });
      }
      if (p === '/api/admin/drivers' && req.method === 'GET') {
        return send(res, 200, { drivers: db.users.filter(u => u.role === 'driver').map(adminUser),
          minDriverBalance: db.settings.minDriverBalance, topupInstructions: db.settings.topupInstructions });
      }
      // driver join requests with photos — admin only
      if (p === '/api/admin/driver-approvals' && req.method === 'GET') {
        const rank = { pending: 0, rejected: 1, approved: 2 };
        const list = db.users.filter(u => u.role === 'driver').map(adminUser)
          .sort((a, b) => (rank[a.approval.status] - rank[b.approval.status])
            || String(b.approval.submittedAt || b.createdAt || '').localeCompare(String(a.approval.submittedAt || a.createdAt || '')));
        return send(res, 200, { drivers: list,
          pending: list.filter(d => d.approval.status === 'pending').length });
      }
      const apprMatch = p.match(/^\/api\/admin\/drivers\/([a-f0-9]+)\/approval$/);
      if (apprMatch && req.method === 'POST') {
        const drv = db.users.find(u => u.id === apprMatch[1] && u.role === 'driver');
        if (!drv) return send(res, 404, { error: 'السائق ده ما موجود' });
        const b = await readBody(req);
        if (!['approve', 'reject'].includes(b.action))
          return send(res, 400, { error: 'action لازم تكون approve أو reject' });
        drv.approvalStatus = b.action === 'approve' ? 'approved' : 'rejected';
        drv.approvalNote = String(b.note || '').slice(0, 300);
        drv.approvalDecidedAt = now();
        if (drv.approvalStatus !== 'approved') drv.online = false;
        save();
        return send(res, 200, { ok: true, driver: adminUser(drv) });
      }

      // Complaints — rider about captain / captain about rider.
      if (p === '/api/admin/complaints' && req.method === 'GET') {
        const rank = { open: 0, warned: 1, suspended: 2, resolved: 3, dismissed: 4 };
        const list = (db.complaints || []).filter(c => url.searchParams.get('all') === '1' || !['dismissed', 'resolved'].includes(c.status)).slice()
          .sort((a, b) => ((rank[a.status] ?? 9) - (rank[b.status] ?? 9))
            || String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
          .slice(0, 200).map(c => {
            const v = complaintView(c);
            const target = db.users.find(u => u.id === c.targetId);
            v.targetSuspended = isSuspended(target);
            v.targetWarnings = target && Array.isArray(target.warnings) ? target.warnings.length : 0;
            return v;
          });
        return send(res, 200, { complaints: list,
          pending: list.filter(c => c.status === 'open').length });
      }
      const compMatch = p.match(/^\/api\/admin\/complaints\/([a-f0-9]+)\/action$/);
      if (compMatch && req.method === 'POST') {
        const c = (db.complaints || []).find(x => x.id === compMatch[1]);
        if (!c) return send(res, 404, { error: 'الشكوى دي ما موجودة' });
        const b = await readBody(req);
        const action = String(b.action || '');
        if (!['warn','suspend','unsuspend','dismiss','resolve'].includes(action))
          return send(res, 400, { error: 'action لازم تكون warn أو suspend أو unsuspend أو dismiss أو resolve' });
        const note = String(b.note || '').trim().slice(0, 500);
        const target = db.users.find(u => u.id === c.targetId);
        if (!target && action !== 'dismiss' && action !== 'resolve')
          return send(res, 404, { error: 'صاحب الشكوى ما موجود في النظام' });
        if (action === 'warn') {
          if (!Array.isArray(target.warnings)) target.warnings = [];
          target.warnings.push({ id: id(), note: note || 'تنبيه من إدارة نيل قو بسبب شكوى في مشوار. خليك محترم مع الناس عشان حسابك ما يتوقفش.',
            complaintId: c.id, createdAt: now() });
          c.status = 'warned';
        } else if (action === 'suspend') {
          target.suspended = true; target.suspendedAt = now();
          target.suspensionNote = note || 'اتوقف الحساب بعد مراجعة شكوى.';
          target.online = false;
          c.status = 'suspended';
        } else if (action === 'unsuspend') {
          target.suspended = false; target.suspendedAt = null; target.suspensionNote = '';
          c.status = 'resolved';
        } else if (action === 'dismiss') c.status = 'dismissed';
        else c.status = 'resolved';
        c.adminNote = note; c.decidedAt = now(); c.lastAction = action;
        if (!Array.isArray(c.history)) c.history = [];
        c.history.push({ action, note, at: now() });
        save();
        return send(res, 200, { ok: true, complaint: complaintView(c),
          targetSuspended: isSuspended(target),
          targetWarnings: target && Array.isArray(target.warnings) ? target.warnings.length : 0 });
      }
      // Bankak top-up requests — screenshot + one-tap approval credits balance
      if (p === '/api/admin/topup-requests' && req.method === 'GET') {
        const rank = { pending: 0, rejected: 1, approved: 2 };
        const list = db.topupRequests.slice()
          .sort((a, b) => (rank[a.status] - rank[b.status])
            || String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
          .slice(0, 100).map(r => topupRequestView(r, true));
        return send(res, 200, { requests: list,
          pending: list.filter(r => r.status === 'pending').length,
          bankakAccountNumber: db.settings.bankakAccountNumber || '',
          bankakAccountName: db.settings.bankakAccountName || '' });
      }
      const topupMatch = p.match(/^\/api\/admin\/topup-requests\/([a-f0-9]+)\/(approve|reject)$/);
      if (topupMatch && req.method === 'POST') {
        const r = db.topupRequests.find(x => x.id === topupMatch[1]);
        if (!r) return send(res, 404, { error: 'طلب الشحن ده ما موجود' });
        const b = await readBody(req);
        const note = String(b.note || '').trim().slice(0, 300);
        if (topupMatch[2] === 'approve') {
          // Idempotent: approving twice must never credit twice.
          if (r.status === 'approved')
            return send(res, 200, { ok: true, alreadyApproved: true, request: topupRequestView(r, true) });
          if (r.status === 'rejected')
            return send(res, 409, { error: 'طلب الشحن ده اترفض قبل كده، خلي السائق يبعت طلب جديد.' });
          const drv = db.users.find(u => u.id === r.driverId && u.role === 'driver');
          if (!drv) return send(res, 404, { error: 'السائق صاحب طلب الشحن ما موجود' });
          const tx = addTransaction(drv, 'topup', r.amount,
            note || ('شحن بنكك — من ' + (r.senderName || r.driverName || 'السائق') +
              (r.reference ? ' — رقم العملية: ' + r.reference : '') + ' — طلب ' + r.id),
            null, r.id);
          r.status = 'approved'; r.adminNote = note; r.decidedAt = now();
          r.transactionId = tx.id;
          save();
          return send(res, 200, { ok: true, request: topupRequestView(r, true),
            transaction: tx, wallet: walletView(drv) });
        }
        if (r.status === 'approved')
          return send(res, 409, { error: 'طلب الشحن ده اتأكد واتضاف رصيده خلاص، ما ينفعش يترفض.' });
        if (r.status === 'rejected')
          return send(res, 200, { ok: true, alreadyRejected: true, request: topupRequestView(r, true) });
        r.status = 'rejected'; r.adminNote = note; r.decidedAt = now();
        save();
        return send(res, 200, { ok: true, request: topupRequestView(r, true) });
      }
      if (p === '/api/admin/transactions' && req.method === 'GET') {
        const did = url.searchParams.get('driverId');
        const list = db.transactions.filter(t => !did || t.driverId === did);
        return send(res, 200, { transactions: list.slice(-200).reverse() });
      }
      const balSetMatch = p.match(/^\/api\/admin\/drivers\/([a-f0-9]+)\/balance\/set$/);
      if (balSetMatch && req.method === 'POST') {
        // «تصحيح الرصيد»: set the exact balance (audit-logged). This is how
        // هاشم undoes a mistyped huge adjustment himself.
        const drv = db.users.find(u => u.id === balSetMatch[1] && u.role === 'driver');
        if (!drv) return send(res, 404, { error: 'السائق ده ما موجود' });
        const b = await readBody(req);
        const target = Math.round(Number(b.balance));
        const bad = validateSetBalance(target);
        if (bad) return send(res, 400, { error: bad });
        const previous = driverBalance(drv);
        const note = String(b.note || 'تصحيح الرصيد من الإدارة').slice(0, 300);
        const tx = addTransaction(drv, 'correction', target - previous,
          note + ' (كان ' + previous + ' وبقى ' + target + ')');
        tx.previousBalance = previous; tx.newBalance = target;
        save();
        return send(res, 200, { driver: Object.assign(publicUser(drv), { balance: driverBalance(drv) }),
          transaction: tx, wallet: walletView(drv), previousBalance: previous });
      }
      const balMatch = p.match(/^\/api\/admin\/drivers\/([a-f0-9]+)\/balance$/);
      if (balMatch && req.method === 'POST') {
        const drv = db.users.find(u => u.id === balMatch[1] && u.role === 'driver');
        if (!drv) return send(res, 404, { error: 'السائق ده ما موجود' });
        const b = await readBody(req);
        const amount = Math.round(Number(b.amount));
        const bad = validateManualAdjustment(amount);
        if (bad) return send(res, 400, { error: bad });
        const tx = addTransaction(drv, amount > 0 ? 'topup' : 'adjustment', amount,
          String(b.note || (amount > 0 ? 'شحن رصيد من الإدارة' : 'خصم من الإدارة')).slice(0, 300));
        save();
        return send(res, 200, { driver: Object.assign(publicUser(drv), { balance: driverBalance(drv) }), transaction: tx, wallet: walletView(drv) });
      }
      // Backup / restore (هاشم 2026-12-22): data protection from the admin
      // app itself, so balances/photos/settings survive even without a
      // Railway Volume. Admin-key only (checked above for all /api/admin/).
      // The backup contains EVERYTHING (users, balances, photos, settings
      // incl. secrets) — هاشم must keep the file private and never share it.
      if (p === '/api/admin/backup' && req.method === 'GET') {
        const payload = JSON.stringify({ app: 'nile-go', kind: 'backup', version: 1,
          exportedAt: now(), data: db });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="nile-go-backup.json"',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Key',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
        });
        return res.end(payload);
      }
      if (p === '/api/admin/restore' && req.method === 'POST') {
        const b = await readBody(req, 30e6); // photos make backups big
        const data = (b && b.data && typeof b.data === 'object') ? b.data : b;
        const bad = msg => send(res, 400, { error: msg });
        if (!data || typeof data !== 'object' || Array.isArray(data))
          return bad('الملف ده ما نسخة احتياطية من نيل قو. اختر ملف النسخة اللي نزّلته من الإدارة.');
        if (!Array.isArray(data.users) || !Array.isArray(data.rides))
          return bad('النسخة دي ناقصة أو تالفة (ما فيها مستخدمين ومشاوير). ما اتغيّر أي حاجة.');
        for (const k of ['transactions', 'verifications', 'topupRequests', 'complaints'])
          if (data[k] != null && !Array.isArray(data[k]))
            return bad('النسخة دي تالفة. ما اتغيّر أي حاجة.');
        if (data.settings != null && (typeof data.settings !== 'object' || Array.isArray(data.settings)))
          return bad('إعدادات النسخة دي تالفة. ما اتغيّر أي حاجة.');
        if (!data.users.every(u => u && typeof u === 'object' && u.id && u.phone &&
            ['rider', 'driver'].includes(u.role)))
          return bad('في مستخدمين تالفين في النسخة دي. ما اتغيّر أي حاجة.');
        const settings = Object.assign(defaultSettings(), data.settings || {});
        delete settings.__proto__; delete settings.constructor; delete settings.prototype;
        if (settings._commissionV !== 2) {
          settings.commissionCar = 0.03; settings.commissionRickshaw = 0.03;
          settings._commissionV = 2;
        }
        db = {
          users: data.users, rides: data.rides,
          transactions: data.transactions || [],
          verifications: data.verifications || [],
          topupRequests: data.topupRequests || [],
          complaints: data.complaints || [],
          settings
        };
        db.users.forEach(u => { if (u.role === 'driver' && !Number.isFinite(u.balance)) u.balance = 0; });
        clearTimeout(saveTimer);
        if (!saveNow())
          return send(res, 500, { error: 'الاسترجاع وصل بس الحفظ على الخادم فشل. حاول تاني.' });
        return send(res, 200, { ok: true,
          users: db.users.length,
          drivers: db.users.filter(u => u.role === 'driver').length,
          riders: db.users.filter(u => u.role === 'rider').length,
          rides: db.rides.length,
          totalDriverBalances: db.users.filter(u => u.role === 'driver')
            .reduce((a, u) => a + (Number(u.balance) || 0), 0) });
      }
      if (p === '/api/admin/settings' && req.method === 'POST') {
        const b = await readBody(req);
        // Surge factors: admin-tunable, kept in sane bounds.
        ['surgePeak','surgeNormal','surgeQuiet','surgeLateNight'].forEach(k => {
          if (b[k] != null) { const v = Number(b[k]); if (Number.isFinite(v)) b[k] = Math.min(2, Math.max(0.5, v)); else delete b[k]; }
        });
        if (b.surgeDemandMax != null) { const v = Number(b.surgeDemandMax); if (Number.isFinite(v)) b.surgeDemandMax = Math.min(2, Math.max(1, v)); else delete b.surgeDemandMax; }
        if (b.fareCalibration != null) { const v = Number(b.fareCalibration); if (Number.isFinite(v)) b.fareCalibration = Math.min(2, Math.max(0.5, v)); else delete b.fareCalibration; }
        if (b.minDriverBalance != null) { const v = Math.round(Number(b.minDriverBalance)); if (Number.isFinite(v) && v >= 0) b.minDriverBalance = v; else delete b.minDriverBalance; }
        if (b.waitingFreeMinutes != null) { const v = Math.round(Number(b.waitingFreeMinutes)); if (Number.isFinite(v)) b.waitingFreeMinutes = Math.min(15, Math.max(0, v)); else delete b.waitingFreeMinutes; }
        if (b.waitingFeePerMinute != null) { const v = Math.round(Number(b.waitingFeePerMinute)); if (Number.isFinite(v)) b.waitingFeePerMinute = Math.min(5000, Math.max(0, v)); else delete b.waitingFeePerMinute; }
        if (b.cancelFeeAfterMinutes != null) { const v = Math.round(Number(b.cancelFeeAfterMinutes)); if (Number.isFinite(v)) b.cancelFeeAfterMinutes = Math.min(30, Math.max(0, v)); else delete b.cancelFeeAfterMinutes; }
        if (b.cancelFeeAmount != null) { const v = Math.round(Number(b.cancelFeeAmount)); if (Number.isFinite(v)) b.cancelFeeAmount = Math.min(50000, Math.max(0, v)); else delete b.cancelFeeAmount; }
        if (b.topupInstructions != null) b.topupInstructions = String(b.topupInstructions).slice(0, 1000);
        if (b.bankakAccountNumber != null) {
          const digits = String(b.bankakAccountNumber).replace(/[\s-]/g, '');
          if (digits && !/^\d{5,25}$/.test(digits))
            return send(res, 400, { error: 'رقم حساب بنكك لازم يكون أرقام بس، اتأكد منه واكتبه تاني.' });
          b.bankakAccountNumber = digits;
        }
        if (b.bankakAccountName != null) b.bankakAccountName = String(b.bankakAccountName).trim().slice(0, 80);
        if (b.whatsappNumber != null) {
          const digits = String(b.whatsappNumber).replace(/[^0-9]/g, '');
          if (digits && !/^\d{10,15}$/.test(digits))
            return send(res, 400, { error: 'رقم واتساب نيل قو لازم يكون بصيغة دولية، مثال: 2499xxxxxxxx' });
          b.whatsappNumber = digits;
        }
        if (b.verificationEnabled != null) b.verificationEnabled = !!b.verificationEnabled;
        if (b.waPhoneNumberId != null) b.waPhoneNumberId = String(b.waPhoneNumberId).replace(/[^0-9]/g, '').slice(0, 30);
        // token: only overwrite when a real new value is sent (masked
        // placeholder / empty from the admin UI keeps the stored token)
        if (b.waAccessToken != null) {
          const tok = String(b.waAccessToken).trim();
          if (!tok || tok.startsWith('••')) delete b.waAccessToken;
          else b.waAccessToken = tok.slice(0, 500);
        }
        if (b.waTemplateName != null) b.waTemplateName = String(b.waTemplateName).trim().slice(0, 80) || 'nile_go_code';
        if (b.waTemplateLang != null) b.waTemplateLang = String(b.waTemplateLang).trim().slice(0, 10) || 'ar';
        Object.assign(db.settings, b); save();
        return send(res, 200, { settings: maskedSettings() });
      }
      return send(res, 404, { error: 'not found' });
    }

      // Name+phone login (هاشم 2026-12-24): a returning user who already
    // registered and was accepted (code confirmed once, or grandfathered)
    // enters with name + phone only — NO code. Phone is normalized and the
    // name must match the account (tolerant Arabic comparison).
    if (p === '/api/auth/login' && req.method === 'POST') {
      const b = await readBody(req);
      if (!['rider', 'driver'].includes(b.role))
        return send(res, 400, { error: 'role_required', message: 'اختار نوع الحساب الأول.' });
      const phone = normalizePhone(b.phone);
      const u = db.users.find(x => x.phone === phone && x.role === b.role);
      // Canonical name for this phone across both roles; a shorter entered
      // form («هاشم») logs in but never renames («هاشم عمر هاشم علي»).
      const canonical = unifyCanonicalName(db.users, phone).name;
      // Legacy bad-format number (e.g. 05...): login still works when the
      // exact account + name match — grandfathered, never locked out.
      if (!validSudanesePhone(phone) && !(u && nameMatchesCanonical(b.name, canonical)))
        return send(res, 400, { error: 'bad_phone', code: 'bad_phone', message: BAD_PHONE_MSG });
      if (!u)
        return send(res, 404, { error: 'not_registered', code: 'not_registered',
          message: 'الرقم ده ما مسجل عندنا، اعمل حساب جديد الأول' });
      if (!nameMatchesCanonical(b.name, canonical))
        return send(res, 403, { error: 'name_mismatch', code: 'name_mismatch',
          message: 'الاسم ما مطابق للرقم المسجل عندنا. اتأكد من الاسم ورقم الهاتف زي ما سجلتهم أول مرة.' });
      if (verificationOn() && !u.verified && !isGrandfathered(u, db.rides))
        return send(res, 403, { error: 'verification_required', code: 'verification_required',
          message: 'حسابك لسه ما اتأكدش بواتساب. كمّل تأكيد رقمك مرة واحدة من «إنشاء حساب» وبعدها هتدخل باسمك ورقمك بس.' });
      if (u.role === 'driver') {
        if (!Number.isFinite(u.balance)) u.balance = 0;
        if (!['pending','approved','rejected'].includes(u.approvalStatus)) u.approvalStatus = 'pending';
      }
      // Keep the existing token so logging in again does not kick the
      // user's other session; only mint one when there is none.
      if (!u.token) u.token = crypto.randomBytes(24).toString('hex');
      touchPresence(u); save();
      const nameLocked = normalizeName(b.name) !== normalizeName(canonical);
      return send(res, 200, { token: u.token, alreadyRegistered: true,
        nameLocked, canonicalName: canonical,
        message: nameLocked
          ? 'الرقم ده مسجل عندنا باسم ' + canonical + '، دخّلناك بنفس الاسم' : '',
        user: u.role === 'driver' ? driverSelfView(u) : riderSelfView(u) });
    }

    // Legacy driver login («عندي حساب» in old app builds): phone + WhatsApp
    // code when verification is on. New builds use /api/auth/login above.
    if (p === '/api/driver/login' && req.method === 'POST') {
      const b = await readBody(req);
      const phone = normalizePhone(b.phone);
      const u = db.users.find(x => x.phone === phone && x.role === 'driver');
      if (!validSudanesePhone(phone) && !u)
        return send(res, 400, { error: BAD_PHONE_MSG, code: 'bad_phone', message: BAD_PHONE_MSG });
      if (!u)
        return send(res, 404, { code: 'not_found',
          error: 'الرقم ده ما مسجل عندنا يا كابتن. لو أول مرة، اعمل حساب جديد وابعث طلب انضمام.' });
      if (verificationOn() && !isGrandfathered(u, db.rides)) {
        expireVerifications();
        const code = String(b.verificationCode || '');
        const used = db.verifications.slice().reverse().find(v =>
          v.phone === phone && v.role === 'driver'
          && (v.code === code || v.codeHash === codeHash(phone, code))
          && v.status === 'confirmed' && !v.usedAt
          && Date.now() - (v.decidedAtMs || v.createdAtMs) < 30 * 60 * 1000);
        if (!used)
          return send(res, 403, { error: 'verification_required',
            message: 'لازم تأكد رقمك بواتساب الأول عشان تدخل حسابك' });
        used.usedAt = now();
        u.verified = true; u.verificationStatus = 'verified'; u.verifiedAt = now();
      }
      if (!Number.isFinite(u.balance)) u.balance = 0;
      if (!['pending','approved','rejected'].includes(u.approvalStatus)) u.approvalStatus = 'pending';
      const canonical = unifyCanonicalName(db.users, phone).name;
      if (!u.token) u.token = crypto.randomBytes(24).toString('hex');
      touchPresence(u); save();
      return send(res, 200, { token: u.token, alreadyRegistered: true,
        nameLocked: normalizeName(b.name || canonical) !== normalizeName(canonical),
        canonicalName: canonical, user: driverSelfView(u) });
    }

    // register (rider or driver) — official account creation (هاشم 2026-12-24):
    // full name + email + phone + city; a NEW account confirms WhatsApp once
    // when verification is on, after that name+phone login needs no code.
    // Email is required for a NEW rider account and a NEW driver application;
    // silent re-register of an existing account never breaks on email.
    // A new driver application (application:true) must also carry age,
    // address, license number and plate; photos follow via /api/driver/photos.
    if (p === '/api/auth/register' && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.name || !b.phone || !['rider', 'driver'].includes(b.role))
        return send(res, 400, { error: 'name, phone, role (rider|driver) required' });
      b.phone = normalizePhone(b.phone);
      let u = db.users.find(x => x.phone === b.phone && x.role === b.role);
      // NEW registrations must be Sudanese 09...; silent re-register of an
      // existing legacy account is untouched.
      if (!validSudanesePhone(b.phone) && !u)
        return send(res, 400, { error: 'bad_phone', code: 'bad_phone', message: BAD_PHONE_MSG });
      const email = normalizeEmail(b.email);
      const emailRequired = !u && (b.role === 'rider' || !!b.application);
      if (emailRequired && !email)
        return send(res, 400, { error: 'email_required', code: 'email_required',
          message: 'اكتب بريدك الإلكتروني عشان نكمل إنشاء حسابك.' });
      if (email && !validEmail(email))
        return send(res, 400, { error: 'bad_email', code: 'bad_email',
          message: 'البريد الإلكتروني ما صحيح، اكتبه بالشكل ده: name@example.com' });
      if (email && db.users.some(x => x.role === b.role && x !== u
          && normalizeEmail(x.email) === email))
        return send(res, 409, { error: 'email_taken', code: 'email_taken',
          message: 'البريد ده مسجل عندنا بحساب تاني. ادخل باسمك ورقمك، أو استخدم بريد تاني.' });
      let appFields = null;
      if (b.role === 'driver' && (b.application || b.age != null || b.address || b.licenseNumber)) {
        const cleaned = cleanApplication(b, !!b.application && !u);
        if (cleaned.error) return send(res, 400, { error: cleaned.error });
        appFields = cleaned.fields;
      }
      // Verification gate: new accounts, and existing accounts still pending
      // verification, must present a confirmed unused code when it is on.
      // Already-accepted (verified/grandfathered) accounts are untouched.
      // One phone = one person: an account in the OTHER role with this
      // phone means the person (and his verified number) already exists.
      const phoneAccounts = db.users.filter(x => x.phone === b.phone);
      const phoneVerified = phoneAccounts.some(x => x.verified || isGrandfathered(x, db.rides));
      let usedVerification = null;
      const needsVerification = verificationOn() && !phoneVerified
        && (!u || (!u.verified && !isGrandfathered(u, db.rides)));
      if (needsVerification) {
        expireVerifications();
        const code = String(b.verificationCode || '');
        usedVerification = db.verifications.slice().reverse().find(v =>
          v.phone === b.phone && v.role === b.role
          && (v.code === code || v.codeHash === codeHash(b.phone, code))
          && v.status === 'confirmed' && !v.usedAt
          && Date.now() - (v.decidedAtMs || v.createdAtMs) < 30 * 60 * 1000);
        if (!usedVerification)
          return send(res, 403, { error: 'verification_required', code: 'verification_required',
            message: 'لازم تأكد رقمك بواتساب الأول عشان تكمل التسجيل' });
      }
      const alreadyRegistered = phoneAccounts.length > 0;
      if (!u) {
        u = { id: id(), role: b.role, name: b.name, phone: b.phone, createdAt: now(),
              lastSeenAt: now(),
              rating: 5.0, ratingCount: 0, online: false,
              city: normCity(b.city),
              // Accepted without a code only because verification was off:
              // grandfathered forever, name+phone login must keep working.
              verificationStatus: usedVerification ? 'verified' : 'grandfathered' };
        db.users.push(u);
      }
      if (email) u.email = email;
      if (b.city) u.city = normCity(b.city);
      if (b.role === 'driver') {
        if (!Number.isFinite(u.balance)) u.balance = 0;
        if (!['pending','approved','rejected'].includes(u.approvalStatus)) {
          u.approvalStatus = 'pending'; u.approvalNote = u.approvalNote || '';
        }
        // Only overwrite with values actually sent, so the app's silent
        // re-register after a server reset cannot blank stored details.
        if (b.vehicleClass) u.vehicleClass = b.vehicleClass === 'rickshaw' ? 'rickshaw' : 'economy';
        if (b.vehicle) u.vehicle = b.vehicle;
        if (b.plate) u.plate = b.plate;
        if (appFields) {
          ['age','address','licenseNumber','plate','vehicle','vehicleModel','vehicleYear']
            .forEach(k => { if (appFields[k] !== null && appFields[k] !== '') u[k] = appFields[k]; });
          if (b.application) {
            u.applicationSubmittedAt = now();
            u.approvalStatus = 'pending'; u.approvalNote = ''; u.online = false;
          }
        }
      }
      // Name is locked to the phone: re-register/login never overwrites it.
      // A fuller writing of the SAME name may complete it («هاشم» ->
      // «هاشم عمر هاشم علي»); a different name is ignored, canonical shown.
      const unified = unifyCanonicalName(db.users, b.phone, b.name);
      if (phoneVerified && !u.verified) {
        u.verified = true; u.verificationStatus = 'verified'; u.verifiedAt = u.verifiedAt || now();
      }
      if (usedVerification) {
        usedVerification.usedAt = now();
        u.verified = true; u.verificationStatus = 'verified'; u.verifiedAt = now();
      }
      if (!u.token) u.token = crypto.randomBytes(24).toString('hex');
      touchPresence(u); save();
      const nameLocked = normalizeName(b.name) !== normalizeName(unified.name);
      return send(res, 200, { token: u.token, alreadyRegistered,
        nameLocked, canonicalName: unified.name,
        message: alreadyRegistered && nameLocked
          ? 'الرقم ده مسجل عندنا باسم ' + unified.name + '، دخّلناك بنفس الاسم' : '',
        user: b.role === 'driver' ? driverSelfView(u) : riderSelfView(u) });
    }

    const me = authUser(req);
    if (!me) return send(res, 401, { error: 'login required' });
    // Presence heartbeat (rider+driver apps, every 30s while open).
    // authUser() above already refreshed lastSeenAt (throttled write).
    if (p === '/api/presence/ping' && req.method === 'POST') {
      const b = await readBody(req).catch(() => ({}));
      // Heartbeat keeps a working captain working; it never revives
      // expired work (stale captain must press «ابدأ الشغل» again).
      if (b && b.working && isWorkingFresh(me) && touchWork(me)) save();
      else if (me.role === 'driver' && me.online && !isWorkingFresh(me)) {
        me.online = false; save();
      }
      return send(res, 200, { ok: true, online: true,
        workingOnline: isWorkingFresh(me), lastSeenAt: me.lastSeenAt || null });
    }
    if (p === '/api/me') {
      unifyCanonicalName(db.users, me.phone);
      return send(res, 200, { user: me.role === 'driver' ? driverSelfView(me) : riderSelfView(me) });
    }
    // Official name edit from profile settings (either app): updates the
    // canonical name on BOTH role accounts for this phone. Casual
    // login/register never renames — only this deliberate edit does.
    if (p === '/api/profile' && req.method === 'POST') {
      const b = await readBody(req);
      const name = String(b.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (name.length < 2)
        return send(res, 400, { error: 'bad_name', message: 'اكتب اسمك الكامل من فضلك.' });
      db.users.filter(x => x.phone === me.phone).forEach(x => { x.name = name; });
      save();
      return send(res, 200, { ok: true, canonicalName: name,
        user: me.role === 'driver' ? driverSelfView(me) : riderSelfView(me) });
    }
    // Live captains for rider/driver maps: anonymized, fresh GPS only.
    if (p === '/api/drivers/live' && req.method === 'GET') {
      const city = url.searchParams.get('city') || '';
      return send(res, 200, { drivers: liveDrivers(city)
        .filter(u => u.id !== me.id)
        .map(u => liveDriverView(u, false)) });
    }
    if (p === '/api/my/complaints' && req.method === 'GET') {
      return send(res, 200, {
        complaints: (db.complaints || []).filter(c => c.reporterId === me.id)
          .slice(-50).reverse().map(complaintView),
        warnings: Array.isArray(me.warnings) ? me.warnings.slice(-20).reverse() : [],
        suspended: isSuspended(me), suspensionNote: me.suspensionNote || '' });
    }

    // driver photo approval: own status/photos + upload (one photo per call)
    if (p === '/api/driver/approval' && req.method === 'GET') {
      if (me.role !== 'driver') return send(res, 403, { error: 'drivers only' });
      return send(res, 200, { approval: approvalView(me), application: applicationView(me) });
    }
    // driver profile edit: name/age/address save directly; changing license
    // or vehicle details sends him back to pending for هاشم's re-approval.
    if (p === '/api/driver/profile' && req.method === 'POST') {
      if (me.role !== 'driver') return send(res, 403, { error: 'drivers only' });
      const b = await readBody(req);
      const cleaned = cleanApplication(b, false);
      if (cleaned.error) return send(res, 400, { error: cleaned.error });
      const f = cleaned.fields;
      const reviewKeys = ['licenseNumber','plate','vehicle','vehicleModel','vehicleYear'];
      const needsReview = reviewKeys.some(k =>
        f[k] !== null && f[k] !== '' && String(me[k] || '') !== String(f[k]))
        || (b.vehicleClass && b.vehicleClass !== me.vehicleClass);
      if (b.name && String(b.name).trim().length >= 2) {
        // Official edit: canonical name updates on both role accounts.
        const newName = String(b.name).trim().replace(/\s+/g, ' ').slice(0, 80);
        db.users.filter(x => x.phone === me.phone).forEach(x => { x.name = newName; });
      }
      ['age','address','licenseNumber','plate','vehicle','vehicleModel','vehicleYear']
        .forEach(k => { if (f[k] !== null && f[k] !== '') me[k] = f[k]; });
      if (b.vehicleClass) me.vehicleClass = b.vehicleClass === 'rickshaw' ? 'rickshaw' : 'economy';
      if (b.city) me.city = normCity(b.city);
      if (needsReview) {
        me.approvalStatus = 'pending'; me.approvalNote = '';
        me.applicationSubmittedAt = now(); me.online = false;
      }
      save();
      return send(res, 200, { ok: true, needsReview,
        user: driverSelfView(me), approval: approvalView(me), application: applicationView(me) });
    }
    if (p === '/api/driver/photos' && req.method === 'POST') {
      if (me.role !== 'driver') return send(res, 403, { error: 'drivers only' });
      const b = await readBody(req);
      if (!['self', 'vehicle', 'license'].includes(b.kind))
        return send(res, 400, { error: 'kind لازم تكون self أو vehicle أو license' });
      const photo = String(b.photo || '');
      if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photo))
        return send(res, 400, { error: 'الصورة دي ما صالحة يا كابتن، صوّرها من جديد' });
      if (photo.length > PHOTO_MAX_CHARS)
        return send(res, 413, { error: 'الصورة كبيرة شديد يا كابتن، صوّرها من جديد وهي هتتصغّر لوحدها' });
      if (b.kind === 'self') me.photoSelf = photo;
      else if (b.kind === 'license') me.photoLicense = photo;
      else me.photoVehicle = photo;
      // (Re-)uploading sends the driver back to pending for هاشم's review.
      me.approvalStatus = 'pending'; me.approvalNote = '';
      me.photosSubmittedAt = now(); me.online = false;
      save();
      return send(res, 200, { ok: true, approval: approvalView(me) });
    }

    // driver wallet: balance + ledger + how to top up
    if (p === '/api/driver/wallet' && req.method === 'GET') {
      if (me.role !== 'driver') return send(res, 403, { error: 'drivers only' });
      return send(res, 200, { wallet: walletView(me) });
    }

    // Bankak top-up: driver submits amount + transfer screenshot, waits for
    // هاشم's confirmation in admin, then the balance is credited.
    if (p === '/api/driver/topup-requests' && req.method === 'GET') {
      if (me.role !== 'driver') return send(res, 403, { error: 'drivers only' });
      const list = db.topupRequests.filter(r => r.driverId === me.id)
        .slice(-30).reverse().map(r => topupRequestView(r, true));
      return send(res, 200, { requests: list, wallet: walletView(me),
        bankakAccountNumber: db.settings.bankakAccountNumber || '',
        bankakAccountName: db.settings.bankakAccountName || '' });
    }
    if (p === '/api/driver/topup-requests' && req.method === 'POST') {
      if (me.role !== 'driver') return send(res, 403, { error: 'drivers only' });
      const b = await readBody(req);
      const amount = Math.round(Number(b.amount));
      if (!Number.isFinite(amount) || amount < 100 || amount > 1000000)
        return send(res, 400, { error: 'اكتب مبلغ الشحن بالجنيه يا كابتن، من 100 لحد 1,000,000.' });
      if (!db.settings.bankakAccountNumber)
        return send(res, 409, { code: 'bankak_not_configured',
          error: 'الإدارة لسه ما كتبت رقم حساب بنكك. استنى شوية وحاول تاني يا كابتن.' });
      const senderName = String(b.senderName || '').trim().slice(0, 80);
      if (senderName.length < 2)
        return send(res, 400, { error: 'اكتب اسمك زي ما هو في بنكك يا كابتن، عشان الإدارة تطابق التحويل.' });
      const reference = String(b.reference || '').trim().slice(0, 120);
      if (reference && db.topupRequests.some(r => r.reference === reference && r.status !== 'rejected'))
        return send(res, 409, { code: 'duplicate_reference',
          error: 'رقم العملية ده اتبعت قبل كده يا كابتن، ما تبعت نفس التحويل مرتين. لو دي عملية جديدة اتأكد من الرقم.' });
      const screenshot = String(b.screenshot || '');
      if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(screenshot))
        return send(res, 400, { error: 'ارفع صورة التحويل من بنكك الأول يا كابتن عشان الإدارة تأكد الشحن.' });
      if (screenshot.length > PHOTO_MAX_CHARS)
        return send(res, 413, { error: 'صورة التحويل كبيرة شديد يا كابتن، ارفعها من جديد وهي هتتصغّر لوحدها.' });
      const r = { id: id(), driverId: me.id, driverName: me.name || '',
        driverPhone: me.phone || '', amount, screenshot, senderName, reference,
        status: 'pending', adminNote: '', createdAt: now(),
        decidedAt: null, transactionId: null };
      db.topupRequests.push(r);
      save();
      return send(res, 200, { ok: true, request: topupRequestView(r, true), wallet: walletView(me) });
    }

    // driver online toggle — prepaid balance must cover the minimum first
    if (p === '/api/driver/online' && req.method === 'POST') {
      if (me.role !== 'driver') return send(res, 403, { error: 'drivers only' });
      const b = await readBody(req);
      if (b.online && isSuspended(me)) return suspendedResponse(res, me);
      if (b.online && approvalStatus(me) !== 'approved') return notApproved(res, me);
      if (b.online && driverBalance(me) < db.settings.minDriverBalance)
        return insufficient(res, me, db.settings.minDriverBalance, 'اشحن رصيدك الأول عشان تبدأ الشغل.');
      me.online = !!b.online; if (b.city) me.city = normCity(b.city);
      if (me.online) { me.workSeenAt = now(); touchPresence(me); }
      save();
      return send(res, 200, { online: me.online, workingOnline: isWorkingFresh(me),
        wallet: walletView(me) });
    }

    // driver live location (GPS): sent every ~5s while online / on a trip.
    // Rider polls ride/offer responses and sees driverLocation on the map.
    if (p === '/api/driver/location' && req.method === 'POST') {
      if (me.role !== 'driver') return send(res, 403, { error: 'drivers only' });
      const b = await readBody(req);
      const lat = Number(b.lat), lng = Number(b.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180)
        return send(res, 400, { error: 'lat/lng required' });
      const wasWorking = isWorkingFresh(me);
      me.location = { lat, lng, updatedAt: now() };
      if (wasWorking) touchWork(me);
      save();
      return send(res, 200, { ok: true, location: me.location });
    }

    // driver: open requests matching class (+city when set)
    if (p === '/api/driver/requests' && req.method === 'GET') {
      if (me.role !== 'driver') return send(res, 403, { error: 'drivers only' });
      if (!isWorkingFresh(me)) {
        if (me.online) { me.online = false; save(); }
        return send(res, 200, { requests: [], workingOnline: false });
      }
      if (touchWork(me)) save();
      const list = db.rides.filter(r => r.status === 'open'
        && r.vehicleClass === me.vehicleClass
        && normCity(r.city) === normCity(me.city)
        && !r.offers.some(o => o.driverId === me.id && o.status === 'declined'));
      return send(res, 200, { requests: list.map(rideView) });
    }

    // driver earnings
    if (p === '/api/driver/earnings') {
      const mine = db.rides.filter(r => r.driverId === me.id && r.status === 'completed');
      const today = new Date().toISOString().slice(0, 10);
      const sum = arr => arr.reduce((a, r) => a + (r.finalPrice || 0) - (r.commission || 0) + (r.tip || 0), 0);
      return send(res, 200, {
        tripsTotal: mine.length, netTotal: sum(mine),
        tripsToday: mine.filter(r => (r.completedAt || '').slice(0, 10) === today).length,
        netToday: sum(mine.filter(r => (r.completedAt || '').slice(0, 10) === today)),
        commissionRate: commissionFor(me.vehicleClass),
        wallet: me.role === 'driver' ? walletView(me) : undefined
      });
    }

    // rider creates a ride request with their offer price (inDrive-style)
    if (p === '/api/rides' && req.method === 'POST') {
      if (me.role !== 'rider') return send(res, 403, { error: 'riders only' });
      if (isSuspended(me)) return suspendedResponse(res, me);
      const b = await readBody(req);
      if (!b.from || !b.to || !b.offerPrice) return send(res, 400, { error: 'from, to, offerPrice required' });
      // Cancellation fee from an earlier late cancel surfaces HERE, at the
      // next request (هاشم): rider must acknowledge it; it rides on top of
      // this trip's fare and clears once a captain is chosen.
      const cancelDue = Math.max(0, Math.round(Number(me.cancellationDue) || 0));
      if (cancelDue > 0 && !b.ackCancellationDue)
        return send(res, 409, { code: 'cancellation_due', amount: cancelDue,
          error: 'عليك مخالفة إلغاء ' + cancelDue + ' جنيه من مشوار فات لغيته بعد ما الكابتن قبل واتحرك ليك. هتتضاف على أجرة مشوارك ده.' });
      const cls = b.vehicleClass === 'rickshaw' ? 'rickshaw' : 'economy';
      // Exact places (هاشم 2026-12-23): rider searches/types the exact spot
      // (مايو 40، مارنجان…) and pins it on the map. Store names + coordinates
      // so driver/admin see the exact place, and recompute distance here
      // from the coordinates (same 1.3 road factor as the app) so the fare
      // follows the real pinned distance, not a neighbourhood guess.
      const coord = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
      const fromLat = coord(b.fromLat), fromLng = coord(b.fromLng);
      const toLat = coord(b.toLat), toLng = coord(b.toLng);
      const hasCoords = [fromLat, fromLng, toLat, toLng].every(v => v !== null)
        && Math.abs(fromLat) <= 90 && Math.abs(toLat) <= 90
        && Math.abs(fromLng) <= 180 && Math.abs(toLng) <= 180;
      let km = Number(b.distanceKm) || 0;
      if (hasCoords) {
        const R = 6371, dLa = (toLat - fromLat) * Math.PI / 180, dLo = (toLng - fromLng) * Math.PI / 180;
        const h = Math.sin(dLa / 2) ** 2 + Math.cos(fromLat * Math.PI / 180) * Math.cos(toLat * Math.PI / 180) * Math.sin(dLo / 2) ** 2;
        km = Math.max(1, 2 * R * Math.asin(Math.sqrt(h)) * 1.3);
      }
      if (!(km > 0)) return send(res, 400, { error: 'distanceKm must be positive' });
      const rideCity = normCity(b.city);
      const pricing = pricingFor(rideCity, { lat: hasCoords ? fromLat : null, lng: hasCoords ? fromLng : null, cls });
      let base = suggestedFare(cls, km, pricing.multiplier);
      let model = fareModel(base);
      const offer = Math.round(Number(b.offerPrice));
      const validUnder = m => Number.isFinite(offer) && offer >= m.floor && offer <= m.max && offer >= m.absMin && offer <= m.absMax && onStepGrid(offer, m);
      if (!validUnder(model)) {
        // Multiplier may have ticked between the rider seeing the fare and
        // sending it; accept the fare they actually saw (bounded sanity).
        const cm = Number(b.pricingMultiplier);
        if (Number.isFinite(cm) && cm >= 0.85 && cm <= 1.65) {
          const altBase = suggestedFare(cls, km, cm);
          const altModel = fareModel(altBase);
          if (validUnder(altModel)) { base = altBase; model = altModel; }
        }
      }
      const suggested = model.opening;
      const bounds = model;
      if (!validUnder(model))
        return send(res, 400, { error: 'عرضك لازم يكون بخطوات ' + model.step + ' جنيه بين أقل سعر ' + model.floor + ' وأعلى سعر ' + model.max + ' جنيه للمشوار ده. السعر الافتتاحي ' + model.opening + ' جنيه، وما تقدرش تنقص عن الحد الأدنى.', suggestedPrice: suggested, basePrice: model.floor, floorPrice: model.floor, step: model.step, bounds });
      const ride = {
        id: id(), riderId: me.id, riderName: me.name, riderPhone: me.phone,
        city: rideCity,
        from: String(b.from).slice(0, 120), to: String(b.to).slice(0, 120),
        fromLat: hasCoords ? +fromLat.toFixed(6) : null, fromLng: hasCoords ? +fromLng.toFixed(6) : null,
        toLat: hasCoords ? +toLat.toFixed(6) : null, toLng: hasCoords ? +toLng.toFixed(6) : null,
        fromDetail: String(b.fromDetail || '').slice(0, 220), toDetail: String(b.toDetail || '').slice(0, 220),
        vehicleClass: cls, distanceKm: +km.toFixed(2),
        suggestedPrice: suggested,
        basePrice: model.floor, floorPrice: model.floor, step: model.step,
        offerPrice: offer, pricingMultiplier: pricing.multiplier, pricingLabel: pricing.label,
        payment: ['cash', 'bankak', 'wallet'].includes(b.payment) ? b.payment : 'cash',
        status: 'open', offers: [], driverId: null, finalPrice: null,
        commission: null, agreedPrice: null, waitingFee: 0, waitingMinutes: 0, tip: 0, rating: null,
        cancellationFeeDue: cancelDue > 0 ? cancelDue : 0, createdAt: now()
      };
      db.rides.push(ride); save();
      return send(res, 201, { ride: rideView(ride) });
    }

    if (p === '/api/my/rides') {
      const mine = db.rides.filter(r => r.riderId === me.id || r.driverId === me.id);
      return send(res, 200, { rides: mine.slice(-100).reverse().map(rideView) });
    }

    const m = p.match(/^\/api\/rides\/([a-f0-9]+)(\/(offers|accept|status|rate|cancel|complaint))?$/);
    if (m) {
      const ride = db.rides.find(r => r.id === m[1]);
      if (!ride) return send(res, 404, { error: 'ride not found' });
      const action = m[3];

      if (!action && req.method === 'GET') return send(res, 200, { ride: rideView(ride) });

      // driver accepts rider price or counter-offers
      if (action === 'offers' && req.method === 'POST') {
        if (me.role !== 'driver') return send(res, 403, { error: 'drivers only' });
        if (ride.status !== 'open') return send(res, 409, { error: 'ride no longer open' });
        if (normCity(me.city) !== normCity(ride.city)) return send(res, 403, { error: 'الطلب ده في ' + CITY_AR[normCity(ride.city)] + ' وإنت شغال في ' + CITY_AR[normCity(me.city)] + '، كل مدينة طلباتها لسائقينها بس يا كابتن.', code:'wrong_city' });
        const b = await readBody(req);
        if (b.decline) {
          ride.offers.push({ id: id(), driverId: me.id, status: 'declined', createdAt: now() });
          save(); return send(res, 200, { ok: true });
        }
        if (isSuspended(me)) return suspendedResponse(res, me);
        if (approvalStatus(me) !== 'approved') return notApproved(res, me);
        if (!isWorkingFresh(me)) {
          if (me.online) { me.online = false; save(); }
          return send(res, 409, { code: 'driver_offline',
            error: 'إنت ما شغال هسي يا كابتن. دوس «ابدأ الشغل» الأول وبعدها اقبل المشوار.' });
        }
        if (touchWork(me)) save();
        const price = Math.round(Number(b.price) || ride.offerPrice);
        const model = fareModel(ride.basePrice || ride.floorPrice || Math.round(ride.suggestedPrice / (db.settings.openingFactor || 1.4) / (ride.step || 500)) * (ride.step || 500));
        const bounds = model;
        if (!Number.isFinite(price) || price < ride.offerPrice || price > counterCap(ride, model) || !onStepGrid(price, model))
          return send(res, 400, { error: 'عرضك المقابل لازم يكون بخطوات ' + model.step + ' جنيه، ما ينقصش عن سعر الراكب ' + ride.offerPrice + ' وما يزيدش عن ' + counterCap(ride, model) + ' جنيه للمشوار ده.', suggestedPrice: ride.suggestedPrice, basePrice: model.floor, floorPrice: model.floor, step: model.step, bounds });
        const commNeeded = Math.round(price * commissionFor(ride.vehicleClass));
        if (driverBalance(me) < commNeeded)
          return insufficient(res, me, commNeeded, 'عمولة المشوار ده ' + commNeeded + ' جنيه.');
        const offer = {
          id: id(), driverId: me.id, driverName: me.name, driverPhone: me.phone,
          vehicle: me.vehicle || '', plate: me.plate || '', vehicleClass: me.vehicleClass,
          rating: me.rating, etaMin: Number(b.etaMin) || 5,
          price, kind: price === ride.offerPrice ? 'accept' : 'counter',
          status: 'pending', createdAt: now()
        };
        ride.offers = ride.offers.filter(o => !(o.driverId === me.id && o.status === 'pending'));
        ride.offers.push(offer); save();
        return send(res, 201, { offer });
      }

      // rider picks an offer
      if (action === 'accept' && req.method === 'POST') {
        if (ride.riderId !== me.id) return send(res, 403, { error: 'not your ride' });
        if (ride.status !== 'open') return send(res, 409, { error: 'ride no longer open' });
        const b = await readBody(req);
        const offer = ride.offers.find(o => o.id === b.offerId && o.status === 'pending');
        if (!offer) return send(res, 404, { error: 'offer not found' });
        if (offer.price > counterCap(ride, fareModel(ride.basePrice || ride.floorPrice || Math.round(ride.suggestedPrice / (db.settings.openingFactor || 1.4) / (ride.step || 500)) * (ride.step || 500))))
          return send(res, 400, { error: 'العرض ده أعلى من الحد الأقصى المسموح للمشوار ده' });
        const chosenDriver = db.users.find(u => u.id === offer.driverId);
        if (chosenDriver && normCity(chosenDriver.city) !== normCity(ride.city))
          return send(res, 409, { error: 'السائق ده شغال في مدينة تانية، اختر عرض سائق من مدينتك من فضلك.', code: 'wrong_city' });
        if (chosenDriver && isSuspended(chosenDriver))
          return send(res, 409, { error: 'السائق ده حسابه موقوف من الإدارة دلوقتي، اختر عرض سائق تاني من فضلك.', code: 'suspended' });
        if (!chosenDriver || approvalStatus(chosenDriver) !== 'approved')
          return send(res, 409, { error: 'السائق ده لسه ما اتوافقش عليه من الإدارة، اختر عرض سائق تاني من فضلك.', code: 'not_approved' });
        if (!isWorkingFresh(chosenDriver)) {
          chosenDriver.online = false; offer.status = 'expired'; save();
          return send(res, 409, { code: 'driver_offline',
            error: 'الكابتن ده ما متصل هسي، اختر عرض كابتن تاني من فضلك.' });
        }
        const commNeeded = Math.round(offer.price * commissionFor(ride.vehicleClass));
        if (!chosenDriver || driverBalance(chosenDriver) < commNeeded)
          return send(res, 409, { error: 'السائق ده رصيده ما يكفيش عمولة المشوار دلوقتي، اختر عرض سائق تاني من فضلك.', code: 'insufficient_balance' });
        offer.status = 'accepted';
        ride.offers.forEach(o => { if (o.id !== offer.id && o.status === 'pending') o.status = 'rejected'; });
        ride.driverId = offer.driverId;
        ride.driverName = offer.driverName; ride.driverPhone = offer.driverPhone;
        ride.vehicle = offer.vehicle; ride.plate = offer.plate;
        ride.driverRating = offer.rating; ride.etaMin = offer.etaMin;
        ride.agreedPrice = offer.price;
        ride.waitingFee = 0; ride.waitingMinutes = 0;
        ride.finalPrice = offer.price;
        ride.commission = Math.round(offer.price * commissionFor(ride.vehicleClass));
        ride.status = 'accepted'; ride.acceptedAt = now(); ride.acceptedAtMs = Date.now();
        // Acknowledged cancellation fee now attached to this trip: clear due.
        if (ride.cancellationFeeDue) {
          const riderU = db.users.find(u => u.id === ride.riderId);
          if (riderU) riderU.cancellationDue = Math.max(0, (Number(riderU.cancellationDue) || 0) - ride.cancellationFeeDue);
        }
        save();
        return send(res, 200, { ride: rideView(ride) });
      }

      // trip status transitions (driver: arrived/started/completed; either: cancelled)
      if (action === 'status' && req.method === 'POST') {
        const b = await readBody(req);
        const flow = ['accepted', 'arrived', 'started', 'completed'];
        if (b.status === 'cancelled') {
          if (ride.riderId !== me.id && ride.driverId !== me.id) return send(res, 403, { error: 'not your ride' });
          if (['completed', 'cancelled'].includes(ride.status)) return send(res, 409, { error: 'already finished' });
          // Late rider cancel (هاشم): free within the first minutes after
          // acceptance; after cancelFeeAfterMinutes a fee is recorded on
          // the rider silently — NOT in this response — and surfaces at
          // his next request. Driver cancels never charge the rider.
          if (me.role === 'rider' && ['accepted','arrived'].includes(ride.status)) {
            const accMs = ride.acceptedAtMs || Date.parse(ride.acceptedAt || '') || 0;
            const afterMin = Number.isFinite(db.settings.cancelFeeAfterMinutes) ? db.settings.cancelFeeAfterMinutes : 3;
            const fee = Math.max(0, Math.round(Number(db.settings.cancelFeeAmount) || 0));
            if (accMs && fee > 0 && Date.now() - accMs > afterMin * 60000) {
              ride.cancelFee = fee;
              me.cancellationDue = (Number(me.cancellationDue) || 0) + fee;
              me.cancellationDueRideId = ride.id; me.cancellationDueAt = now();
            }
          }
          ride.status = 'cancelled'; ride.cancelledBy = me.role; ride.cancelledAt = now(); save();
          return send(res, 200, { ride: rideView(ride) });
        }
        if (ride.driverId !== me.id) return send(res, 403, { error: 'assigned driver only' });
        if (flow.indexOf(b.status) !== flow.indexOf(ride.status) + 1)
          return send(res, 409, { error: 'invalid transition from ' + ride.status });
        ride.status = b.status;
        if (b.status === 'arrived') {
          ride.arrivedAt = now(); ride.arrivedAtMs = Date.now();
          ride.waitingFreeMinutes = db.settings.waitingFreeMinutes;
          ride.waitingFeePerMinute = db.settings.waitingFeePerMinute;
        }
        if (b.status === 'started') {
          ride.startedAt = now(); ride.startedAtMs = Date.now();
          finaliseWaiting(ride); // waiting fee joins fare; 3% on total
        }
        if (b.status === 'completed') {
          finaliseWaiting(ride); // idempotent: same startedAt -> same fee
          ride.completedAt = now();
          // Deduct the 3% from the driver's prepaid balance, once per ride.
          if (!ride.commissionDeducted && !db.transactions.some(t => t.rideId === ride.id && t.type === 'commission')) {
            const comm = ride.commission != null ? ride.commission
              : Math.round((ride.finalPrice || 0) * commissionFor(ride.vehicleClass));
            ride.commission = comm;
            addTransaction(me, 'commission', -comm,
              'عمولة نيل قو 3% من الإجمالي ' + ride.finalPrice + ' جنيه' + (ride.waitingFee ? ' (فيه انتظار ' + ride.waitingFee + ')' : '') + ' — مشوار ' + ride.from + ' ← ' + ride.to, ride.id);
            ride.commissionDeducted = true;
          }
        }
        save();
        return send(res, 200, { ride: rideView(ride) });
      }


      // complaint about the other party (during or after the trip)
      if (action === 'complaint' && req.method === 'POST') {
        const isRider = ride.riderId === me.id;
        const isDriver = ride.driverId === me.id;
        if (!isRider && !isDriver) return send(res, 403, { error: 'المشوار ده ما مشوارك، ما تقدر تشتكي عليه' });
        if (!ride.driverId) return send(res, 409, { error: 'لسه ما في كابتن للمشوار ده. أول ما كابتن يقبل تقدر تشتكي لو ضايقك.' });
        if (!['accepted','arrived','started','completed','cancelled'].includes(ride.status))
          return send(res, 409, { error: 'الشكوى بتتبعت أثناء المشوار أو بعده.' });
        const b = await readBody(req);
        const reasons = COMPLAINT_REASONS[isRider ? 'rider' : 'driver'];
        const reason = String(b.reason || '').trim().slice(0, 200);
        if (!reasons.includes(reason))
          return send(res, 400, { error: 'اختر سبب الشكوى من القايمة الأول.', reasons });
        const details = String(b.details || '').trim().slice(0, 1000);
        if (reason === 'حاجة تانية' && details.length < 3)
          return send(res, 400, { error: 'اكتب اللي حصل بكلمتين عشان الإدارة تفهم الشكوى.' });
        if (!db.complaints) db.complaints = [];
        const existing = db.complaints.find(c => c.rideId === ride.id && c.reporterId === me.id);
        if (existing) return send(res, 409, { code:'already_reported',
          error: 'إنت بعت شكوى على المشوار ده قبل كده، وهي عند الإدارة دلوقتي. شكرًا إنك بلّغتنا 🌸',
          complaint: complaintView(existing) });
        const targetId = isRider ? ride.driverId : ride.riderId;
        const target = db.users.find(u => u.id === targetId) || {};
        const c = { id: id(), rideId: ride.id,
          reporterId: me.id, reporterRole: me.role, reporterName: me.name || '', reporterPhone: me.phone || '',
          targetId, targetRole: isRider ? 'driver' : 'rider',
          targetName: target.name || (isRider ? ride.driverName : ride.riderName) || '',
          targetPhone: target.phone || (isRider ? ride.driverPhone : ride.riderPhone) || '',
          reason, details, status: 'open', adminNote: '', history: [],
          from: ride.from, to: ride.to, city: ride.city, rideStatus: ride.status,
          createdAt: now(), decidedAt: null };
        db.complaints.push(c); save();
        return send(res, 201, { ok: true, complaint: complaintView(c),
          message: isRider ? 'وصلت شكواك لإدارة نيل قو 🌸 هنشوفها ونتعامل مع الكابتن. إنت في أمان، وكمل مشوارك عادي.' : 'وصلت شكواك لإدارة نيل قو يا كابتن 🌸 هنشوفها ونتعامل مع الراكب.' });
      }

      // rider rating + tip
      if (action === 'rate' && req.method === 'POST') {
        if (ride.riderId !== me.id) return send(res, 403, { error: 'not your ride' });
        const b = await readBody(req);
        ride.rating = Math.min(5, Math.max(1, Number(b.stars) || 5));
        ride.tip = Math.max(0, Math.round(Number(b.tip) || 0));
        const drv = db.users.find(u => u.id === ride.driverId);
        if (drv) {
          drv.rating = Math.round(((drv.rating * drv.ratingCount) + ride.rating) / (drv.ratingCount + 1) * 10) / 10;
          drv.ratingCount++;
        }
        save();
        return send(res, 200, { ride: rideView(ride) });
      }
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: 'server error' });
  }
});

function adminHtml() {
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>نيل قو — لوحة الإدارة</title>
<style>body{font-family:system-ui,Tahoma,sans-serif;background:linear-gradient(180deg,#eaf4ff,#eef5fd 220px);margin:0;padding:18px;color:#0f2b4c}
.wrap{max-width:860px;margin:auto}h1{color:#073b7a;margin:4px 0}h3{color:#073b7a}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.card{background:#fff;border:1px solid #d7e6f5;border-radius:16px;padding:14px;box-shadow:0 6px 20px rgba(7,59,122,.08)}
.card b{font-size:23px;display:block;color:#073b7a}.gold{background:linear-gradient(135deg,#fff7e0,#ffedb8);border-color:#f0d48a}
.gold b{color:#8a6100}small{color:#5b7290}
table{width:100%;border-collapse:collapse;background:#fff;margin-top:10px;border-radius:12px;overflow:hidden}
td,th{border:1px solid #d7e6f5;padding:8px;font-size:13px;text-align:right}
input,button{padding:9px;border-radius:9px;border:1px solid #bcd8f5;font-size:14px}
button{background:linear-gradient(135deg,#0b6fd6,#1287e8);color:#fff;border:0;cursor:pointer;font-weight:700}
label{display:block;margin:8px 0;font-size:13px;color:#5b7290;font-weight:700}
.note{background:#e2f6ec;border:1px solid #9fd8b8;color:#0d5c33;border-radius:12px;padding:10px 13px;font-size:13px;line-height:1.7;margin-top:11px}
.tag{font-size:11px;font-weight:800;padding:3px 9px;border-radius:999px;background:#eaf4ff;color:#0b6fd6}
.tag.green{background:#e2f6ec;color:#0d5c33}.tag.red{background:#fdecec;color:#a11d21}.tag.amber{background:#fff1d6;color:#8a6100}
.landmarks{border-radius:16px;overflow:hidden;line-height:0;margin:10px 0 16px;box-shadow:0 10px 26px rgba(4,32,68,.25)}
.landmarks svg{width:100%;height:auto;display:block}.mut{color:#5b7290;font-size:13px;line-height:1.7}</style></head>
<body><div class="wrap"><h1>👑 نيل قو — لوحة الإدارة</h1>
<div class="mut">أهلًا بيك يا هاشم 🌸 دي لوحة صاحب المشروع: أرباحك والطلبات الحية والسائقين.</div>
<div class="landmarks" aria-label="معالم سودانية: أهرامات مروي وملتقى النيلين ومركب شراعي"><svg viewBox="0 0 400 112" role="img">
<defs><linearGradient id="skyG" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7ec3f2"/><stop offset="1" stop-color="#dff1ff"/></linearGradient>
<linearGradient id="nileG" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#0b6fd6"/><stop offset=".55" stop-color="#1287e8"/><stop offset="1" stop-color="#0a4f9e"/></linearGradient></defs>
<rect width="400" height="112" fill="url(#skyG)"/>
<circle cx="352" cy="24" r="14" fill="#ffd166"/><circle cx="352" cy="24" r="20" fill="#ffd166" opacity=".25"/>
<path d="M0 78 L400 78 L400 112 L0 112 Z" fill="#e8cf9e"/>
<path d="M238 78 L272 30 L306 78 Z" fill="#d9a960"/><path d="M272 30 L306 78 L272 78 Z" fill="#c08c3e"/>
<path d="M292 78 L318 42 L344 78 Z" fill="#e2b96f"/><path d="M318 42 L344 78 L318 78 Z" fill="#c99747"/>
<path d="M206 78 L228 50 L250 78 Z" fill="#e8c37c"/>
<path d="M262 52 h18 M268 63 h24" stroke="#a97a33" stroke-width="2"/>
<g stroke="#0d7a43" stroke-width="3" fill="none" stroke-linecap="round">
<path d="M52 80 C50 62 50 50 56 38" stroke="#8a5a2b"/>
<path d="M56 38 C44 28 32 28 24 34 M56 38 C50 25 40 20 30 21 M56 38 C62 25 73 20 84 22 M56 38 C68 29 80 29 89 35 M56 38 C56 26 60 18 68 13"/></g>
<circle cx="52" cy="42" r="3.5" fill="#d62828"/><circle cx="60" cy="43" r="3.5" fill="#d62828"/>
<path d="M96 84 C150 70 196 92 252 82 C310 72 352 88 400 80 L400 112 L0 112 L0 90 C34 84 62 90 96 84 Z" fill="url(#nileG)"/>
<path d="M0 96 C70 88 130 102 205 94 C285 86 340 100 400 92" stroke="#bfe3ff" stroke-width="3" fill="none" opacity=".8"/>
<path d="M118 112 C150 96 176 90 214 84" stroke="#eaf7ff" stroke-width="5" fill="none" opacity=".55"/>
<g><path d="M150 92 L196 92 L186 101 L160 101 Z" fill="#7a4a21"/>
<path d="M173 92 L173 52 L199 90 Z" fill="#ffffff"/><path d="M170 92 L170 60 L150 90 Z" fill="#f2f7fb"/>
<path d="M173 52 L173 92" stroke="#5b3a17" stroke-width="2.5"/>
<path d="M173 52 l13 4 l-13 4 Z" fill="#d62828"/></g>
<path d="M8 74 C60 58 118 58 168 74" stroke="#073b7a" stroke-width="4" fill="none"/>
<path d="M30 68 v12 M62 63 v15 M94 62 v16 M126 64 v14 M152 70 v10" stroke="#073b7a" stroke-width="3"/>
<path d="M0 108 h400" stroke="#0d7a43" stroke-width="4"/>
</svg></div>
<p>مفتاح الإدارة: <input id="k" type="password" placeholder="ADMIN_KEY">
<button onclick="load(true)">دخول</button> <span class="mut" id="upd"></span></p>
<div id="dash" style="display:none">
<h3>💰 أرباحي — 3% من كل مشوار مكتمل</h3>
<div class="grid" id="earn"></div>
<div class="note">ربحك بيتحسب <b>3%</b> من كل مشوار مكتمل وبيتجمع هنا. الراكب بيدفع للسائق كاش أو بنكك، والسائق بيوصّل لك الـ3% — المستحق على كل سائق تحت.</div>
<h3>📈 حالة التسعير الآن — للإدارة بس</h3>
<div class="note" style="margin:0 0 11px">دي عندك إنت بس يا هاشم: الراكب والسائق ما بيشوفوش الزحمة ولا النسب، السعر المقترح بس هو اللي بيتأثر في صمت.</div>
<div class="grid" id="pricing"></div><div id="pricingCities"></div>
<h3>🔴 طلبات حية الآن</h3><div id="live"></div>
<h3>🧾 المستحق على كل سائق (3%)</h3><div id="due"></div>
<h3>🛺 السائقون الشغالون الآن</h3><div id="online"></div>
<h3>🕘 آخر المشاوير</h3><div id="rides"></div>
<h3>⚙️ إعدادات الأسعار</h3>
<div class="card">
<label>سعر لتر البنزين (جنيه) <input id="f_petrolPrice" type="number"></label>
<label>عربية اقتصادية: أساس السعر — رسم الفتح 68% منه + سعر الكيلو (جنيه) <input id="f_economyMinFare" type="number"></label>
<label>ركشة: أساس السعر — رسم الفتح 68% منه + سعر الكيلو (جنيه) <input id="f_rickshawMinFare" type="number"></label>
<label>معامل زحمة الصباح والعشا (مثال 1.25 = أعلى 25%) <input id="f_surgePeak" type="number" step="0.05" min="0.5" max="2"></label>
<label>معامل الوقت العادي (مثال 1 = بدون تغيير) <input id="f_surgeNormal" type="number" step="0.05" min="0.5" max="2"></label>
<label>معامل الظهر والفجر الهادي (مثال 0.9 = أخف 10%) <input id="f_surgeQuiet" type="number" step="0.05" min="0.5" max="2"></label>
<label>معامل آخر الليل (مثال 1.15 = أعلى 15%) <input id="f_surgeLateNight" type="number" step="0.05" min="0.5" max="2"></label>
<label>⏱️ انتظار مجاني بعد وصول الكابتن (دقائق) <input id="f_waitingFreeMinutes" type="number" min="0" max="15"></label>
<label>⏱️ رسم الانتظار بعد المجاني (جنيه لكل دقيقة) <input id="f_waitingFeePerMinute" type="number" min="0" max="5000"></label>
<label>أقصى معامل لزحمة الطلبات (مثال 1.5) <input id="f_surgeDemandMax" type="number" step="0.05" min="1" max="2"></label>
<label>معايرة السعر مقابل ترحال (1.10 = أعلى 10% عشان صافي الكابتن يقرب من ترحال) <input id="f_fareCalibration" type="number" step="0.01" min="0.5" max="2"></label>
<div class="note">عمولتك ثابتة <b>3%</b> من كل مشوار، ركشة أو عربية.</div>
<button onclick="saveFare()">حفظ الأسعار</button> <span id="fareMsg"></span></div>
</div></div>
<script>
var timer=null, settingsLoaded=false;
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function fmt(n){return Number(n||0).toLocaleString('en')}
var ST={open:'بيدور على سائق',accepted:'السائق قبل وجاي',arrived:'السائق وصل',started:'المشوار شغال',completed:'مكتمل',cancelled:'ملغي'};
var CITY={madani:'ود مدني',portsudan:'بورتسودان',khartoum:'الخرطوم',bahri:'بحري',omdurman:'أم درمان'};
function cls(c){return c==='rickshaw'?'🛺 ركشة':'🚗 عربية'}
function comm(r){return Math.round((r.finalPrice||0)*0.03)}
async function load(manual){
  var k=document.getElementById('k').value.trim(); if(!k)return;
  var h={'X-Admin-Key':k};
  try{
    var s=await(await fetch('/api/admin/stats',{headers:h})).json();
    if(s.error){alert('المفتاح ده ما صح يا هاشم. اتأكد منه واكتبه زي ما حطيته في Railway.');return}
    localStorage.ngk=k;
    var rides=(await(await fetch('/api/admin/rides',{headers:h})).json()).rides||[];
    var users=(await(await fetch('/api/admin/users',{headers:h})).json()).users||[];
    document.getElementById('dash').style.display='block';
    document.getElementById('upd').textContent='آخر تحديث '+new Date().toLocaleTimeString('ar-EG')+' — بتتحدث لوحدها كل ٥ ثواني';
    document.getElementById('earn').innerHTML=
      [['ربح اليوم (جنيه)',fmt(s.commissionToday),'gold'],['ربح الشهر (جنيه)',fmt(s.commissionMonth),'gold'],
       ['إجمالي أرباحي (جنيه)',fmt(s.commissionEarned),'gold'],['مشاوير مكتملة',s.ridesCompleted,''],
       ['إجمالي قيمة المشاوير',fmt(s.grossFares),''],['مشاوير ملغية',s.ridesCancelled||0,''],
       ['سائقون شغالون الآن',s.driversOnline,''],['إجمالي السائقين',s.drivers,''],['الركاب المسجلون',s.riders,'']]
      .map(function(x){return '<div class="card '+x[2]+'"><b>'+x[1]+'</b><small>'+x[0]+'</small></div>'}).join('');
    var pr=s.pricing;
    if(pr){
      var pct=function(f){var x=Math.round((f-1)*100);return (x>0?'+':'')+x+'%'};
      document.getElementById('pricing').innerHTML=
        [['الفترة دلوقتي (ساعة السودان '+pr.hour+')',esc(pr.label),'gold'],
         ['معامل الوقت','×'+pr.timeFactor+' ('+pct(pr.timeFactor)+')',''],
         ['معامل الطلبات','×'+pr.demandFactor+' ('+pct(pr.demandFactor)+')',''],
         ['المعامل الكلي على السعر المقترح','×'+pr.multiplier+' ('+pct(pr.multiplier)+')','gold'],
         ['طلبات مفتوحة في مدني',pr.openRequests,''],
         ['سائقون شغالون في مدني',pr.onlineDrivers,'']]
        .map(function(x){return '<div class="card '+x[2]+'"><b>'+x[1]+'</b><small>'+x[0]+'</small></div>'}).join('');
      var pc=pr.cities||{};
      document.getElementById('pricingCities').innerHTML='<table><tr><th>المدينة</th><th>المعامل الكلي</th><th>طلبات مفتوحة</th><th>سائقون شغالون</th></tr>'+
        Object.keys(pc).map(function(c){return '<tr><td>'+esc(CITY[c]||c)+'</td><td>×'+pc[c].multiplier+'</td><td>'+pc[c].openRequests+'</td><td>'+pc[c].onlineDrivers+'</td></tr>'}).join('')+'</table>';
    }
    var active=rides.filter(function(r){return ['open','accepted','arrived','started'].indexOf(r.status)>=0});
    document.getElementById('live').innerHTML=active.length?'<table><tr><th>المشوار</th><th>الحالة</th><th>الراكب</th><th>السائق</th><th>السعر</th></tr>'+
      active.map(function(r){var pend=(r.offers||[]).filter(function(o){return o.status==='pending'}).length;
        var st=r.status==='open'&&pend>0?'وصلته عروض ('+pend+')':(ST[r.status]||r.status);
        return '<tr><td>'+esc(r.from)+' ← '+esc(r.to)+'<br><small>'+cls(r.vehicleClass)+' · '+esc(CITY[r.city]||r.city||'')+'</small></td>'+
        '<td><span class="tag amber">'+esc(st)+'</span></td><td>'+esc(r.riderName||'—')+'<br><small dir="ltr">'+esc(r.riderPhone||'')+'</small></td>'+
        '<td>'+esc(r.driverName||'—')+'</td><td>'+fmt(r.finalPrice||r.offerPrice)+'</td></tr>'}).join('')+'</table>'
      :'<div class="card">مافي طلبات شغالة دلوقتي 🌸</div>';
    var due=s.dueByDriver||[];
    document.getElementById('due').innerHTML=due.length?'<table><tr><th>السائق</th><th>مشاوير مكتملة</th><th>المستحق عليك 3% (جنيه)</th></tr>'+
      due.map(function(d){return '<tr><td>'+esc(d.driverName)+'<br><small dir="ltr">'+esc(d.driverPhone||'')+'</small></td><td>'+d.trips+'</td><td><b>'+fmt(d.commissionDue)+'</b></td></tr>'}).join('')+'</table>'
      :'<div class="card">لسه مافي مشاوير مكتملة.</div>';
    var online=users.filter(function(u){return u.role==='driver'&&(u.workingOnline!=null?u.workingOnline:u.online)});
    document.getElementById('online').innerHTML=online.length?'<table><tr><th>السائق</th><th>المركبة</th><th>المدينة</th><th>التلفون</th></tr>'+
      online.map(function(u){return '<tr><td>🟢 '+esc(u.name)+'</td><td>'+cls(u.vehicleClass)+' '+esc(u.vehicle||'')+' '+esc(u.plate||'')+'</td><td>'+esc(CITY[u.city]||u.city||'')+'</td><td dir="ltr">'+esc(u.phone||'')+'</td></tr>'}).join('')+'</table>'
      :'<div class="card">مافي سائق شغال دلوقتي.</div>';
    var hist=rides.filter(function(r){return r.status==='completed'||r.status==='cancelled'}).slice(0,30);
    document.getElementById('rides').innerHTML=hist.length?'<table><tr><th>المشوار</th><th>الحالة</th><th>الراكب / السائق</th><th>السعر</th><th>ربحك 3%</th><th>صافي السائق</th><th>التاريخ</th></tr>'+
      hist.map(function(r){var c=r.status==='completed'?comm(r):0;
        return '<tr><td>'+esc(r.from)+' ← '+esc(r.to)+'</td><td><span class="tag '+(r.status==='completed'?'green':'red')+'">'+(ST[r.status]||r.status)+'</span></td>'+
        '<td>'+esc(r.riderName||'—')+(r.driverName?' / '+esc(r.driverName):'')+'</td><td>'+fmt(r.finalPrice)+'</td><td>'+fmt(c)+'</td>'+
        '<td>'+fmt(r.status==='completed'?(r.finalPrice||0)-c:0)+'</td><td>'+esc((r.completedAt||r.createdAt||'').slice(0,16).replace('T',' '))+'</td></tr>'}).join('')+'</table>'
      :'<div class="card">لسه مافي مشاوير خلصت.</div>';
    if(!settingsLoaded&&s.settings){['petrolPrice','economyMinFare','rickshawMinFare','surgePeak','surgeNormal','surgeQuiet','surgeLateNight','surgeDemandMax','fareCalibration','waitingFreeMinutes','waitingFeePerMinute'].forEach(function(f){
      if(s.settings[f]!=null)document.getElementById('f_'+f).value=s.settings[f]});settingsLoaded=true}
    if(!timer)timer=setInterval(function(){load(false)},5000);
  }catch(e){ if(manual)alert('ما قدرناش نوصّل للخادم، حاول تاني.'); }
}
async function saveFare(){var k=document.getElementById('k').value.trim();var b={};
  ['petrolPrice','economyMinFare','rickshawMinFare','surgePeak','surgeNormal','surgeQuiet','surgeLateNight','surgeDemandMax','fareCalibration','waitingFreeMinutes','waitingFeePerMinute'].forEach(function(f){b[f]=Number(document.getElementById('f_'+f).value)});
  var r=await fetch('/api/admin/settings',{method:'POST',headers:{'Content-Type':'application/json','X-Admin-Key':k},body:JSON.stringify(b)});
  document.getElementById('fareMsg').textContent=r.ok?'اتحفظت الأسعار ✓':'تعذر الحفظ، راجع المفتاح';}
document.getElementById('k').value=localStorage.ngk||'';if(localStorage.ngk)load(false);
</script></body></html>`;
}

if (require.main === module) server.listen(PORT, () => console.log('Nile Go backend listening on :' + PORT));
module.exports = { fareParts, fareCalibration, pricingFor, timePricing, timeCurveFactor, pricingAnchors, demandFactor, zoneFactor, khartoumHour, khartoumParts, suggestedFare, fareModel };
