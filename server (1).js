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
let db = { users: [], rides: [], settings: null };
function defaultSettings() {
  return {
    petrolPrice: 13280,          // SDG/litre, Wad Madani 2026-12-18 — update weekly
    economyPerKmFactor: 0.35,    // fare/km = petrolPrice * factor  (~4,650 SDG)
    economyMinFare: 19000,
    rickshawPerKmFactor: 0.18,   // ~2,390 SDG/km
    rickshawMinFare: 10000,
    commissionCar: 0.03,         // 3% — هاشم's profit from every trip (2026-12-22)
    commissionRickshaw: 0.03,    // 3% — same for rickshaw and economy car
    riderOfferMinFactor: 0.60,   // absolute safety: rider offer >= 60% of opening fare
    riderOfferMaxFactor: 1.30,   // absolute safety: rider offer <= 130% of opening fare
    driverCounterMaxFactor: 1.50,// absolute safety: driver counter <= 150% of opening fare
    fareDownSteps: 6,            // opening fare = floor + 6 steps (rider decrements to floor)
    fareUpSteps: 4,              // rider may increment up to 4 steps above opening
    driverCounterSteps: 6,       // driver counter cap = opening + 6 steps
    currency: 'SDG'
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
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      // /data may not exist until a Railway Volume is attached; create it
      // instead of crashing the whole server on the first save (which
      // wiped every login token and caused 'login required' for everyone).
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
      fs.renameSync(tmp, DATA_FILE);
    } catch (e) { console.error('save failed:', e.message); }
  }, 50);
}
load();

const id = () => crypto.randomBytes(8).toString('hex');
const now = () => new Date().toISOString();
function suggestedFare(cls, km) {
  const s = db.settings;
  if (cls === 'rickshaw') return Math.max(s.rickshawMinFare, Math.round(km * s.petrolPrice * s.rickshawPerKmFactor / 100) * 100);
  return Math.max(s.economyMinFare, Math.round(km * s.petrolPrice * s.economyPerKmFactor / 100) * 100);
}
function commissionFor(cls) { return cls === 'rickshaw' ? db.settings.commissionRickshaw : db.settings.commissionCar; }
const round100 = n => Math.round(n / 100) * 100;
function fareModel(base) {
  const s = db.settings;
  const step = base <= 15000 ? 500 : base <= 40000 ? 1000 : 2000;
  const floor = Math.round(base / step) * step;
  const opening = floor + (s.fareDownSteps || 6) * step;
  return {
    floor, opening, step,
    downSteps: s.fareDownSteps || 6, upSteps: s.fareUpSteps || 4,
    min: floor,
    max: opening + (s.fareUpSteps || 4) * step,
    counterMax: opening + (s.driverCounterSteps || 6) * step,
    absMin: round100(opening * (s.riderOfferMinFactor || 0.60)),
    absMax: round100(opening * (s.riderOfferMaxFactor || 1.30)),
    absCounterMax: round100(opening * (s.driverCounterMaxFactor || 1.50))
  };
}
function fareBounds(suggested) { return fareModel(suggested); }
// driver may counter up to ~30% above the rider's offer (step grid), e.g. 15,000 -> 17,000+
function counterCap(ride, model) {
  const grid = Math.ceil(ride.offerPrice * 1.30 / model.step) * model.step;
  return Math.max(model.counterMax, grid);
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
function readBody(req) {
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); } });
  });
}
function authUser(req) {
  const h = req.headers['authorization'] || '';
  const token = h.replace(/^Bearer\s+/i, '');
  return db.users.find(u => u.token && u.token === token) || null;
}
function publicUser(u) {
  if (!u) return null;
  const { token, ...rest } = u; return rest;
}
function rideView(r) {
  // Attach the assigned driver's live location (if shared recently) so the
  // rider map can show the driver coming. Extra fields only — old app
  // versions ignore them, so this stays backward compatible.
  const view = Object.assign({}, r);
  const drv = r.driverId ? db.users.find(u => u.id === r.driverId) : null;
  if (drv && drv.location) view.driverLocation = drv.location;
  view.offers = (r.offers || []).map(o => {
    const od = db.users.find(u => u.id === o.driverId);
    return od && od.location ? Object.assign({}, o, { driverLocation: od.location }) : o;
  });
  return view;
}

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (req.method === 'OPTIONS') return send(res, 204, {});
  try {
    // health + public config
    if (p === '/api/health') return send(res, 200, { ok: true, app: 'nile-go', time: now() });
    if (p === '/api/config') return send(res, 200, { settings: db.settings });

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
          driversOnline: db.users.filter(u => u.role === 'driver' && u.online).length,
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
          settings: db.settings
        });
      }
      if (p === '/api/admin/rides') return send(res, 200, { rides: db.rides.slice(-200).reverse() });
      if (p === '/api/admin/users') return send(res, 200, { users: db.users.map(publicUser) });
      if (p === '/api/admin/settings' && req.method === 'POST') {
        const b = await readBody(req);
        Object.assign(db.settings, b); save();
        return send(res, 200, { settings: db.settings });
      }
      return send(res, 404, { error: 'not found' });
    }

    // register (rider or driver). Pilot: phone is the identity, token returned once.
    // Production: verify phone by OTP (once at signup) before issuing the token.
    if (p === '/api/auth/register' && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.name || !b.phone || !['rider', 'driver'].includes(b.role))
        return send(res, 400, { error: 'name, phone, role (rider|driver) required' });
      let u = db.users.find(x => x.phone === b.phone && x.role === b.role);
      if (!u) {
        u = { id: id(), role: b.role, name: b.name, phone: b.phone, createdAt: now(),
              rating: 5.0, ratingCount: 0, online: false };
        db.users.push(u);
      }
      if (b.role === 'driver') {
        u.vehicleClass = b.vehicleClass === 'rickshaw' ? 'rickshaw' : 'economy';
        u.vehicle = b.vehicle || ''; u.plate = b.plate || ''; u.city = b.city || 'madani';
      }
      u.name = b.name;
      if (b.whatsappCode) { u.whatsappCode = String(b.whatsappCode); u.verificationStatus = b.verificationStatus || 'pending'; }
      if (!u.token) u.token = crypto.randomBytes(24).toString('hex');
      save();
      return send(res, 200, { token: u.token, user: publicUser(u) });
    }

    const me = authUser(req);
    if (!me) return send(res, 401, { error: 'login required' });
    if (p === '/api/me') return send(res, 200, { user: publicUser(me) });

    // driver online toggle
    if (p === '/api/driver/online' && req.method === 'POST') {
      if (me.role !== 'driver') return send(res, 403, { error: 'drivers only' });
      const b = await readBody(req);
      me.online = !!b.online; if (b.city) me.city = b.city; save();
      return send(res, 200, { online: me.online });
    }

    // driver live location (GPS): sent every ~5s while online / on a trip.
    // Rider polls ride/offer responses and sees driverLocation on the map.
    if (p === '/api/driver/location' && req.method === 'POST') {
      if (me.role !== 'driver') return send(res, 403, { error: 'drivers only' });
      const b = await readBody(req);
      const lat = Number(b.lat), lng = Number(b.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180)
        return send(res, 400, { error: 'lat/lng required' });
      me.location = { lat, lng, updatedAt: now() };
      save();
      return send(res, 200, { ok: true, location: me.location });
    }

    // driver: open requests matching class (+city when set)
    if (p === '/api/driver/requests' && req.method === 'GET') {
      if (me.role !== 'driver') return send(res, 403, { error: 'drivers only' });
      const list = db.rides.filter(r => r.status === 'open'
        && r.vehicleClass === me.vehicleClass
        && (!me.city || r.city === me.city)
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
        commissionRate: commissionFor(me.vehicleClass)
      });
    }

    // rider creates a ride request with their offer price (inDrive-style)
    if (p === '/api/rides' && req.method === 'POST') {
      if (me.role !== 'rider') return send(res, 403, { error: 'riders only' });
      const b = await readBody(req);
      if (!b.from || !b.to || !b.offerPrice) return send(res, 400, { error: 'from, to, offerPrice required' });
      const cls = b.vehicleClass === 'rickshaw' ? 'rickshaw' : 'economy';
      const km = Number(b.distanceKm) || 0;
      if (!(km > 0)) return send(res, 400, { error: 'distanceKm must be positive' });
      const base = suggestedFare(cls, km);
      const model = fareModel(base);
      const suggested = model.opening;
      const bounds = model;
      const offer = Math.round(Number(b.offerPrice));
      if (!Number.isFinite(offer) || offer < model.floor || offer > model.max || offer < model.absMin || offer > model.absMax || !onStepGrid(offer, model))
        return send(res, 400, { error: 'عرضك لازم يكون بخطوات ' + model.step + ' جنيه بين أقل سعر ' + model.floor + ' وأعلى سعر ' + model.max + ' جنيه للمشوار ده. السعر الافتتاحي ' + model.opening + ' جنيه، وما تقدرش تنقص عن الحد الأدنى.', suggestedPrice: suggested, basePrice: model.floor, floorPrice: model.floor, step: model.step, bounds });
      const ride = {
        id: id(), riderId: me.id, riderName: me.name, riderPhone: me.phone,
        city: b.city || 'madani', from: b.from, to: b.to,
        vehicleClass: cls, distanceKm: km,
        suggestedPrice: suggested,
        basePrice: model.floor, floorPrice: model.floor, step: model.step,
        offerPrice: offer,
        payment: ['cash', 'bankak', 'wallet'].includes(b.payment) ? b.payment : 'cash',
        status: 'open', offers: [], driverId: null, finalPrice: null,
        commission: null, tip: 0, rating: null, createdAt: now()
      };
      db.rides.push(ride); save();
      return send(res, 201, { ride: rideView(ride) });
    }

    if (p === '/api/my/rides') {
      const mine = db.rides.filter(r => r.riderId === me.id || r.driverId === me.id);
      return send(res, 200, { rides: mine.slice(-100).reverse().map(rideView) });
    }

    const m = p.match(/^\/api\/rides\/([a-f0-9]+)(\/(offers|accept|status|rate|cancel))?$/);
    if (m) {
      const ride = db.rides.find(r => r.id === m[1]);
      if (!ride) return send(res, 404, { error: 'ride not found' });
      const action = m[3];

      if (!action && req.method === 'GET') return send(res, 200, { ride: rideView(ride) });

      // driver accepts rider price or counter-offers
      if (action === 'offers' && req.method === 'POST') {
        if (me.role !== 'driver') return send(res, 403, { error: 'drivers only' });
        if (ride.status !== 'open') return send(res, 409, { error: 'ride no longer open' });
        const b = await readBody(req);
        if (b.decline) {
          ride.offers.push({ id: id(), driverId: me.id, status: 'declined', createdAt: now() });
          save(); return send(res, 200, { ok: true });
        }
        const price = Math.round(Number(b.price) || ride.offerPrice);
        const model = fareModel(ride.basePrice || ride.floorPrice || (ride.suggestedPrice - 6 * (ride.step || 500)));
        const bounds = model;
        if (!Number.isFinite(price) || price < ride.offerPrice || price > counterCap(ride, model) || !onStepGrid(price, model))
          return send(res, 400, { error: 'عرضك المقابل لازم يكون بخطوات ' + model.step + ' جنيه، ما ينقصش عن سعر الراكب ' + ride.offerPrice + ' وما يزيدش عن ' + counterCap(ride, model) + ' جنيه للمشوار ده.', suggestedPrice: ride.suggestedPrice, basePrice: model.floor, floorPrice: model.floor, step: model.step, bounds });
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
        if (offer.price > counterCap(ride, fareModel(ride.basePrice || ride.floorPrice || ride.suggestedPrice)))
          return send(res, 400, { error: 'العرض ده أعلى من الحد الأقصى المسموح للمشوار ده' });
        offer.status = 'accepted';
        ride.offers.forEach(o => { if (o.id !== offer.id && o.status === 'pending') o.status = 'rejected'; });
        ride.driverId = offer.driverId;
        ride.driverName = offer.driverName; ride.driverPhone = offer.driverPhone;
        ride.vehicle = offer.vehicle; ride.plate = offer.plate;
        ride.driverRating = offer.rating; ride.etaMin = offer.etaMin;
        ride.finalPrice = offer.price;
        ride.commission = Math.round(offer.price * commissionFor(ride.vehicleClass));
        ride.status = 'accepted'; ride.acceptedAt = now(); save();
        return send(res, 200, { ride: rideView(ride) });
      }

      // trip status transitions (driver: arrived/started/completed; either: cancelled)
      if (action === 'status' && req.method === 'POST') {
        const b = await readBody(req);
        const flow = ['accepted', 'arrived', 'started', 'completed'];
        if (b.status === 'cancelled') {
          if (ride.riderId !== me.id && ride.driverId !== me.id) return send(res, 403, { error: 'not your ride' });
          if (['completed', 'cancelled'].includes(ride.status)) return send(res, 409, { error: 'already finished' });
          ride.status = 'cancelled'; ride.cancelledBy = me.role; save();
          return send(res, 200, { ride: rideView(ride) });
        }
        if (ride.driverId !== me.id) return send(res, 403, { error: 'assigned driver only' });
        if (flow.indexOf(b.status) !== flow.indexOf(ride.status) + 1)
          return send(res, 409, { error: 'invalid transition from ' + ride.status });
        ride.status = b.status;
        if (b.status === 'completed') ride.completedAt = now();
        save();
        return send(res, 200, { ride: rideView(ride) });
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
<h3>🔴 طلبات حية الآن</h3><div id="live"></div>
<h3>🧾 المستحق على كل سائق (3%)</h3><div id="due"></div>
<h3>🛺 السائقون الشغالون الآن</h3><div id="online"></div>
<h3>🕘 آخر المشاوير</h3><div id="rides"></div>
<h3>⚙️ إعدادات الأسعار</h3>
<div class="card">
<label>سعر لتر البنزين (جنيه) <input id="f_petrolPrice" type="number"></label>
<label>عربية اقتصادية: أقل سعر (جنيه) <input id="f_economyMinFare" type="number"></label>
<label>ركشة: أقل سعر (جنيه) <input id="f_rickshawMinFare" type="number"></label>
<div class="note">عمولتك ثابتة <b>3%</b> من كل مشوار، ركشة أو عربية.</div>
<button onclick="saveFare()">حفظ الأسعار</button> <span id="fareMsg"></span></div>
</div></div>
<script>
var timer=null, settingsLoaded=false;
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function fmt(n){return Number(n||0).toLocaleString('en')}
var ST={open:'بيدور على سائق',accepted:'السائق قبل وجاي',arrived:'السائق وصل',started:'المشوار شغال',completed:'مكتمل',cancelled:'ملغي'};
var CITY={madani:'ود مدني',portsudan:'بورتسودان',khartoum:'الخرطوم',omdurman:'أم درمان'};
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
    var online=users.filter(function(u){return u.role==='driver'&&u.online});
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
    if(!settingsLoaded&&s.settings){['petrolPrice','economyMinFare','rickshawMinFare'].forEach(function(f){
      if(s.settings[f]!=null)document.getElementById('f_'+f).value=s.settings[f]});settingsLoaded=true}
    if(!timer)timer=setInterval(function(){load(false)},5000);
  }catch(e){ if(manual)alert('ما قدرناش نوصّل للخادم، حاول تاني.'); }
}
async function saveFare(){var k=document.getElementById('k').value.trim();var b={};
  ['petrolPrice','economyMinFare','rickshawMinFare'].forEach(function(f){b[f]=Number(document.getElementById('f_'+f).value)});
  var r=await fetch('/api/admin/settings',{method:'POST',headers:{'Content-Type':'application/json','X-Admin-Key':k},body:JSON.stringify(b)});
  document.getElementById('fareMsg').textContent=r.ok?'اتحفظت الأسعار ✓':'تعذر الحفظ، راجع المفتاح';}
document.getElementById('k').value=localStorage.ngk||'';if(localStorage.ngk)load(false);
</script></body></html>`;
}

server.listen(PORT, () => console.log('Nile Go backend listening on :' + PORT));
