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
    commissionCar: 0.10,         // 10%
    commissionRickshaw: 0.0,     // 0% for first 3 months, then set 0.05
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
  try { fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true }); } catch (e) { /* ignore */ }
  try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) { /* fresh */ }
  db.settings = Object.assign(defaultSettings(), db.settings || {});
  if (!db.users) db.users = [];
  if (!db.rides) db.rides = [];
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
    fs.renameSync(tmp, DATA_FILE);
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
function rideView(r) { return r; }

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (req.method === 'OPTIONS') return send(res, 204, {});
  try {
    // health + public config
    if (p === '/' || p === '/api/health') return send(res, 200, { ok: true, app: 'nile-go', time: now() });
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
        return send(res, 200, {
          users: db.users.length,
          riders: db.users.filter(u => u.role === 'rider').length,
          drivers: db.users.filter(u => u.role === 'driver').length,
          driversOnline: db.users.filter(u => u.role === 'driver' && u.online).length,
          rides: db.rides.length,
          ridesCompleted: done.length,
          ridesOpen: db.rides.filter(r => r.status === 'open').length,
          grossFares: done.reduce((a, r) => a + (r.finalPrice || 0), 0),
          commissionEarned: done.reduce((a, r) => a + (r.commission || 0), 0),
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
      return send(res, 201, { ride });
    }

    if (p === '/api/my/rides') {
      const mine = db.rides.filter(r => r.riderId === me.id || r.driverId === me.id);
      return send(res, 200, { rides: mine.slice(-100).reverse() });
    }

    const m = p.match(/^\/api\/rides\/([a-f0-9]+)(\/(offers|accept|status|rate|cancel))?$/);
    if (m) {
      const ride = db.rides.find(r => r.id === m[1]);
      if (!ride) return send(res, 404, { error: 'ride not found' });
      const action = m[3];

      if (!action && req.method === 'GET') return send(res, 200, { ride });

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
        return send(res, 200, { ride });
      }

      // trip status transitions (driver: arrived/started/completed; either: cancelled)
      if (action === 'status' && req.method === 'POST') {
        const b = await readBody(req);
        const flow = ['accepted', 'arrived', 'started', 'completed'];
        if (b.status === 'cancelled') {
          if (ride.riderId !== me.id && ride.driverId !== me.id) return send(res, 403, { error: 'not your ride' });
          if (['completed', 'cancelled'].includes(ride.status)) return send(res, 409, { error: 'already finished' });
          ride.status = 'cancelled'; ride.cancelledBy = me.role; save();
          return send(res, 200, { ride });
        }
        if (ride.driverId !== me.id) return send(res, 403, { error: 'assigned driver only' });
        if (flow.indexOf(b.status) !== flow.indexOf(ride.status) + 1)
          return send(res, 409, { error: 'invalid transition from ' + ride.status });
        ride.status = b.status;
        if (b.status === 'completed') ride.completedAt = now();
        save();
        return send(res, 200, { ride });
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
        return send(res, 200, { ride });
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
<style>body{font-family:system-ui,Tahoma,sans-serif;background:#eef5fd;margin:0;padding:18px;color:#0f2b4c}
h1{color:#073b7a}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.card{background:#fff;border:1px solid #d7e6f5;border-radius:14px;padding:14px}.card b{font-size:24px;display:block}
table{width:100%;border-collapse:collapse;background:#fff;margin-top:16px}td,th{border:1px solid #d7e6f5;padding:8px;font-size:13px;text-align:right}
input,button{padding:9px;border-radius:9px;border:1px solid #bcd8f5}button{background:#0b6fd6;color:#fff;border:0;cursor:pointer}</style></head>
<body><h1>🚗 نيل قو — لوحة الإدارة</h1>
<p>مفتاح الإدارة: <input id="k" type="password" placeholder="ADMIN_KEY"> <button onclick="load()">عرض</button></p>
<div class="grid" id="stats"></div>
<h3>إعدادات الأسعار (تتغير في أي وقت)</h3>
<div class="card" id="fareForm">
<label>سعر لتر البنزين (جنيه) <input id="f_petrolPrice" type="number"></label>
<label>سيارة: حد أدنى <input id="f_economyMinFare" type="number"></label>
<label>ركشة: حد أدنى <input id="f_rickshawMinFare" type="number"></label>
<label>عمولة السيارة (0.10 = 10%) <input id="f_commissionCar" type="number" step="0.01"></label>
<label>عمولة الركشة (0 = مجانًا) <input id="f_commissionRickshaw" type="number" step="0.01"></label>
<button onclick="saveFare()">حفظ الأسعار</button> <span id="fareMsg"></span>
<p>هاشم يقدر يطلب من ياسمين تغيير الأسعار في أي وقت، أو يعدّلها من هنا مباشرة.</p></div>
<h3>أحدث الرحلات</h3><div id="rides"></div>
<script>
async function load(){const k=document.getElementById('k').value;localStorage.ngk=k;
const h={'X-Admin-Key':k};
const s=await(await fetch('/api/admin/stats',{headers:h})).json();
if(s.error){alert('مفتاح غير صحيح');return}
const fmt=n=>Number(n||0).toLocaleString('en');
document.getElementById('stats').innerHTML=
[['المستخدمون',s.users],['السائقون',s.drivers],['سائقون متصلون الآن',s.driversOnline],
['الرحلات',s.rides],['رحلات مكتملة',s.ridesCompleted],['طلبات مفتوحة',s.ridesOpen],
['إجمالي الأجور (جنيه)',fmt(s.grossFares)],['العمولة المكتسبة (جنيه)',fmt(s.commissionEarned)]]
.map(x=>'<div class="card"><b>'+x[1]+'</b>'+x[0]+'</div>').join('');
const r=await(await fetch('/api/admin/rides',{headers:h})).json();
document.getElementById('rides').innerHTML='<table><tr><th>المدينة</th><th>من</th><th>إلى</th><th>الفئة</th><th>عرض الراكب</th><th>السعر النهائي</th><th>الحالة</th><th>التاريخ</th></tr>'+
r.rides.map(x=>'<tr><td>'+x.city+'</td><td>'+x.from+'</td><td>'+x.to+'</td><td>'+x.vehicleClass+'</td><td>'+fmt(x.offerPrice)+'</td><td>'+fmt(x.finalPrice)+'</td><td>'+x.status+'</td><td>'+(x.createdAt||'').slice(0,16).replace('T',' ')+'</td></tr>').join('')+'</table>';
['petrolPrice','economyMinFare','rickshawMinFare','commissionCar','commissionRickshaw'].forEach(f=>{if(s.settings)document.getElementById('f_'+f).value=s.settings[f]});}
async function saveFare(){const k=document.getElementById('k').value;const b={};
['petrolPrice','economyMinFare','rickshawMinFare','commissionCar','commissionRickshaw'].forEach(f=>b[f]=Number(document.getElementById('f_'+f).value));
const r=await fetch('/api/admin/settings',{method:'POST',headers:{'Content-Type':'application/json','X-Admin-Key':k},body:JSON.stringify(b)});
document.getElementById('fareMsg').textContent=r.ok?'اتحفظت الأسعار ✓':'تعذر الحفظ، راجع المفتاح';}
document.getElementById('k').value=localStorage.ngk||'';if(localStorage.ngk)load();
</script></body></html>`;
}

server.listen(PORT, () => console.log('Nile Go backend listening on :' + PORT));
