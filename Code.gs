/**
 * SAN Rental Calculator — backend (Google Apps Script)
 * Solusi Audio Nusantara
 *
 * This script lives INSIDE the Google Sheet that is the database
 * (Extensions > Apps Script). The Sheet itself is shared with nobody but the owner;
 * every read and write goes through this script, which checks the Google sign-in
 * and the Users tab, and hides cost data from Sales users.
 *
 * First time: set CLIENT_ID below, run setup() once from the editor, then
 * Deploy > New deployment > Web app (Execute as: Me, Who has access: Anyone).
 */

const CLIENT_ID = '726251860471-99131cjfnrcblmbvssms4jtb4kdf8o5u.apps.googleusercontent.com';

const TABLES = {
  Users: ['email', 'name', 'role', 'active'],
  Settings: ['key', 'value'],
  Categories: ['id', 'name', 'default_rate_pct', 'default_rounding'],
  Equipment: ['id', 'category', 'brand', 'type', 'description', 'buying_price', 'watt', 'rate_pct', 'rounding',
    'rate_override', 'lease_day_override', 'subcon_cost_day', 'active', 'notes'],
  Units: ['id', 'equipment_id', 'serial', 'owner', 'condition', 'status', 'notes'],
  Services: ['id', 'name', 'name_id', 'basis', 'client_rate', 'cost_rate', 'active'],
  Vendors: ['id', 'name', 'contact', 'phone', 'notes'],
  VendorServices: ['id', 'vendor_id', 'name', 'name_id', 'unit', 'cost', 'client_price', 'active'],
  Clients: ['id', 'name', 'contact', 'phone', 'email', 'segment_id', 'notes'],
  Segments: ['id', 'name', 'discount_pct', 'margin_pct', 'note'],
  Quotes: ['id', 'number', 'date', 'client_id', 'client_name', 'event_name', 'venue', 'start_date', 'end_date',
    'event_days', 'crew_days', 'segment_id', 'margin_pct', 'discount_pct', 'discount_approved', 'lang', 'status',
    'notes', 'created_by', 'updated_by', 'updated_at', 'subtotal_client', 'discount_amount', 'client_price',
    'total_cost', 'profit', 'total_watt', 'lot_equipment', 'lot_services', 'sections', 'ppn_on', 'ppn_rate', 'ppn_dpp',
    'ppn_amount', 'grand_total', 'eff_discount'],
  QuoteLines: ['id', 'quote_id', 'sort', 'kind', 'ref_id', 'description', 'description_id', 'basis', 'qty', 'rate',
    'cost', 'own_qty', 'subcon_qty', 'vendor_id', 'subcon_cost', 'lease_day', 'watt', 'allowance_pct', 'section_id', 'hide_on_quote'],
  DeliveryOrders: ['id', 'quote_id', 'number', 'date', 'loadin', 'return_due', 'status', 'notes', 'updated_at'],
  DOLines: ['id', 'do_id', 'equipment_id', 'description', 'unit_id', 'serial', 'source', 'vendor_id', 'out_ok',
    'back_ok', 'condition_back', 'sort']
};
const KEY = { Users: 'email', Settings: 'key' };
const ID_PREFIX = { Categories: 'CAT', Equipment: 'EQ', Units: 'U', Services: 'SV', Vendors: 'VD',
  VendorServices: 'VS', Clients: 'CL', Segments: 'SG' };
const ADMIN_TABLES = ['Users', 'Settings', 'Categories', 'Equipment', 'Units', 'Services', 'Vendors',
  'VendorServices', 'Segments'];
const SHARED_TABLES = ['Clients'];
const STATUSES = ['Draft', 'Sent', 'Won', 'Lost', 'Cancelled'];
const QUOTE_COST_KEYS = ['total_cost', 'profit'];
const LINE_COST_KEYS = ['cost', 'subcon_cost', 'lease_day', 'allowance_pct'];
const SALES_HIDDEN_SETTINGS = ['lease_pct', 'allowance_pct'];
const DEFAULT_ALLOWANCE = 0.1;
function defAllow_(set) { return (set.allowance_pct === undefined || set.allowance_pct === '') ? DEFAULT_ALLOWANCE : Math.min(0.9, Math.max(0, num_(set.allowance_pct))); }
function parseRatio_(v) {
  const s = String(v === null || v === undefined ? '' : v).trim();
  const m = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(s);
  return m ? (Number(m[2]) ? Number(m[1]) / Number(m[2]) : 0) : num_(s);
}
function withAllow_(rate, a) { return Math.round(num_(rate) / (1 - Math.min(0.9, Math.max(0, num_(a))))); }

/* ---------------- HTTP entry points ---------------- */

function doGet() {
  return ContentService.createTextOutput('SAN Rental API is running.');
}

function doPost(e) {
  let out;
  try {
    const req = JSON.parse(e.postData.contents);
    const user = auth_(req.token);
    out = { ok: true, data: route_(req.action, req.payload || {}, user) };
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err), auth: !!(err && err.auth) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function route_(action, p, user) {
  switch (action) {
    case 'bootstrap': return bootstrap_(user);
    case 'getQuote': return getQuote_(p.id, user);
    case 'saveQuote': return withLock_(() => saveQuote_(p, user));
    case 'deleteQuote': needAdmin_(user); return withLock_(() => deleteQuote_(p.id));
    case 'availability': return availability_(p.start, p.end, p.excludeId);
    case 'saveTable': return withLock_(() => saveTable_(p, user));
    case 'addUnits': needAdmin_(user); return withLock_(() => addUnits_(p));
    case 'getDO': return getDO_(p.quote_id);
    case 'createDO': return withLock_(() => createDO_(p.quote_id));
    case 'saveDO': return withLock_(() => saveDO_(p));
    default: throw new Error('Unknown action: ' + action);
  }
}

/* ---------------- Auth ---------------- */

function authErr_(msg) { const e = new Error(msg); e.auth = true; return e; }

function auth_(token) {
  if (!token) throw authErr_('Please sign in.');
  const cache = CacheService.getScriptCache();
  const key = 't_' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token)).slice(0, 40);
  let email = cache.get(key);
  if (!email) {
    const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(token),
      { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) throw authErr_('Your session expired. Please sign in again.');
    const info = JSON.parse(res.getContentText());
    if (info.aud !== CLIENT_ID) throw authErr_('This sign-in is not for this app (client ID mismatch).');
    if (String(info.email_verified) !== 'true') throw authErr_('Your Google email is not verified.');
    const secsLeft = Math.floor(Number(info.exp) - Date.now() / 1000);
    if (!(secsLeft > 0)) throw authErr_('Your session expired. Please sign in again.');
    email = String(info.email).toLowerCase();
    cache.put(key, email, Math.max(1, Math.min(300, secsLeft)));
  }
  const u = read_('Users').find(r => String(r.email).toLowerCase().trim() === email && truthy_(r.active));
  if (!u) throw authErr_(email + ' is not on the access list. Ask the admin to add you.');
  return { email: email, name: u.name || email, role: u.role === 'Admin' ? 'Admin' : 'Sales' };
}

function needAdmin_(user) { if (user.role !== 'Admin') throw new Error('Only an Admin can do this.'); }

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}

/* ---------------- Sheet helpers ---------------- */

function sheet_(name) {
  const sh = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sh) throw new Error('Tab "' + name + '" is missing. Run setup() in the Apps Script editor.');
  return sh;
}

function header_(sh) {
  if (sh.getLastColumn() === 0) return [];
  return sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String).filter(h => h !== '');
}

function read_(name) {
  const sh = sheet_(name);
  const vals = sh.getDataRange().getValues();
  if (vals.length < 2) return [];
  const head = vals[0].map(String);
  const tz = Session.getScriptTimeZone();
  return vals.slice(1).filter(r => r.some(c => c !== '' && c !== null)).map(r => {
    const o = {};
    head.forEach((h, i) => {
      if (!h) return;
      let v = r[i];
      if (v instanceof Date) v = Utilities.formatDate(v, tz, h.slice(-3) === '_at' ? "yyyy-MM-dd'T'HH:mm:ss" : 'yyyy-MM-dd');
      o[h] = (v === null || v === undefined) ? '' : v;
    });
    return o;
  });
}

/** Rewrites a whole tab. Keeps any extra columns you added by hand. Everything is stored as plain text. */
function writeAll_(name, rows) {
  const sh = sheet_(name);
  const head = header_(sh);
  TABLES[name].forEach(h => { if (head.indexOf(h) < 0) head.push(h); });
  const data = [head].concat(rows.map(r => head.map(h => (r[h] === undefined || r[h] === null) ? '' : String(r[h]))));
  sh.clearContents();
  sh.getRange(1, 1, data.length, head.length).setNumberFormat('@').setValues(data);
  sh.getRange(1, 1, 1, head.length).setFontWeight('bold');
  if (sh.getFrozenRows() !== 1) sh.setFrozenRows(1);
}

let idCounter_ = 0;
function newId_(prefix) {
  idCounter_++;
  return prefix + '-' + Date.now().toString(36).toUpperCase() + idCounter_.toString(36).toUpperCase() +
    Math.floor(Math.random() * 1296).toString(36).toUpperCase();
}

function num_(v) { const x = Number(String(v === null || v === undefined ? '' : v).replace(/,/g, '')); return isFinite(x) ? x : 0; }
function truthy_(v) { return v === true || String(v).toUpperCase() === 'TRUE'; }
function byId_(rows) { const m = {}; rows.forEach(r => { m[r.id] = r; }); return m; }
function omit_(o, keys) { const c = Object.assign({}, o); keys.forEach(k => delete c[k]); return c; }
function today_() { return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd'); }
function nowIso_() { return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd'T'HH:mm:ss"); }

function settings_() {
  const s = {};
  read_('Settings').forEach(r => { s[r.key] = r.value; });
  return s;
}

function catMap_(cats) { const m = {}; (cats || read_('Categories')).forEach(c => { m[c.name] = c; }); return m; }

/** Client rate per day: fixed rate, else buying price × rate % rounded UP to the rounding step. */
function eqRate_(e, cm) {
  if (num_(e.rate_override) > 0) return num_(e.rate_override);
  const c = cm[e.category] || {};
  const pct = (e.rate_pct !== '' && e.rate_pct !== null && e.rate_pct !== undefined) ? num_(e.rate_pct) : num_(c.default_rate_pct);
  const rnd = num_(e.rounding) || num_(c.default_rounding) || 25000;
  const raw = num_(e.buying_price) * pct;
  return raw > 0 ? Math.ceil(raw / rnd - 1e-9) * rnd : 0;
}

/** Internal lease cost per unit per day: fixed amount, else buying price × lease %. */
function eqLease_(e, set) {
  return num_(e.lease_day_override) > 0 ? num_(e.lease_day_override) : Math.round(num_(e.buying_price) * num_(set.lease_pct));
}

function nextNumber_(rows, prefix) {
  const base = prefix + '-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyMM') + '-';
  let max = 0;
  rows.forEach(r => {
    const s = String(r.number || '');
    if (s.indexOf(base) === 0) max = Math.max(max, parseInt(s.slice(base.length), 10) || 0);
  });
  return base + ('00' + (max + 1)).slice(-3);
}

function overlap_(a1, a2, b1, b2) {
  if (!a1 || !b1) return false;
  a2 = a2 || a1; b2 = b2 || b1;
  return String(a1) <= String(b2) && String(b1) <= String(a2);
}

/* ---------------- Pricing (keep identical to calcQuote in index.html) ---------------- */

function calcQuote(q, lines) {
  const n = x => { const v = Number(String(x === null || x === undefined ? '' : x).replace(/,/g, '')); return isFinite(v) ? v : 0; };
  const ed = Math.max(1, n(q.event_days) || 1);
  const cd = (q.crew_days === '' || q.crew_days === null || q.crew_days === undefined) ? ed : Math.max(0, n(q.crew_days));
  const m = Math.min(0.9, Math.max(0, n(q.margin_pct)));
  const d = Math.min(1, Math.max(0, n(q.discount_pct)));
  const r = { equipBase: 0, manBase: 0, evBase: 0, subtotalBase: 0, subtotalClient: 0, discount: 0, price: 0,
    costMan: 0, costEvent: 0, costSubcon: 0, costLease: 0, costAllow: 0, totalCost: 0, profit: 0, profitPct: 0, watt: 0,
    lines: [], eventDays: ed, crewDays: cd, margin: m, discountPct: d };
  (lines || []).forEach(l => {
    const qty = n(l.qty), rate = n(l.rate);
    // Allowance (tax & incidentals): margin-style uplift on crew/service/vendor/custom lines, counted as cost.
    // On equipment it only buffers the subcon rent cost; the client rate stays the catalog rate.
    const a = Math.min(0.9, Math.max(0, n(l.allowance_pct)));
    const days = l.kind === 'equipment' ? ed : (l.basis === 'day' ? cd : 1);
    const ra = l.kind === 'equipment' ? rate : Math.round(rate / (1 - a));
    const unit = Math.round(ra / (1 - m));
    const total = qty * unit * days;
    r.subtotalClient += total;
    if (l.kind === 'equipment') {
      const subRent = n(l.subcon_qty) * n(l.subcon_cost) * ed;
      r.equipBase += qty * rate * days;
      r.costLease += n(l.own_qty) * n(l.lease_day) * ed;
      r.costSubcon += subRent;
      r.costAllow += Math.round(subRent * a / (1 - a));
      r.watt += qty * n(l.watt);
    } else if (l.basis === 'day') {
      r.manBase += qty * ra * days;
      r.costMan += qty * n(l.cost) * days;
      r.costAllow += qty * (ra - rate) * days;
    } else {
      r.evBase += qty * ra;
      r.costEvent += qty * n(l.cost);
      r.costAllow += qty * (ra - rate);
    }
    r.lines.push({ days: days, unit: unit, total: total, ra: ra });
  });
  r.subtotalBase = r.equipBase + r.manBase + r.evBase;
  // Section discounts (% or fixed Rp) come off each section's client total first; the overall discount follows.
  let secList = [];
  try { secList = typeof q.sections === 'string' ? JSON.parse(q.sections || '[]') : (q.sections || []); } catch (e) { secList = []; }
  const secById = {};
  (Array.isArray(secList) ? secList : []).forEach(s => { if (s && s.id !== undefined && s.id !== null) secById[s.id] = s; });
  r.sections = {}; r.grossClient = r.subtotalClient; r.secDisc = 0;
  (lines || []).forEach((l, i) => {
    const k = l.section_id || '';
    const o = r.sections[k] || (r.sections[k] = { gross: 0, disc: 0, net: 0 });
    o.gross += r.lines[i].total;
  });
  Object.keys(r.sections).forEach(k => {
    const o = r.sections[k], s = secById[k];
    let dsc = 0;
    if (s && n(s.disc) > 0) dsc = s.disc_type === 'amt' ? Math.min(o.gross, Math.round(n(s.disc))) : Math.round(o.gross * Math.min(1, n(s.disc)));
    o.disc = dsc; o.net = o.gross - dsc; r.secDisc += dsc;
  });
  r.subtotalClient = r.grossClient - r.secDisc;
  r.discount = Math.round(r.subtotalClient * d);
  r.price = r.subtotalClient - r.discount;
  r.totalCost = r.costMan + r.costEvent + r.costSubcon + r.costLease + r.costAllow;
  r.profit = r.price - r.totalCost;
  r.profitPct = r.price ? r.profit / r.price : 0;
  r.effDisc = r.grossClient ? 1 - r.price / r.grossClient : 0;
  // PPN goes on top of the client price (pass-through tax, so profit is unaffected).
  r.ppnOn = q.ppn_on === true || String(q.ppn_on).toUpperCase() === 'TRUE';
  // One effective rate (11% today). Older quotes stored "12% × DPP 11/12": that pair is read as 11%.
  const pd = n(q.ppn_dpp), pr = n(q.ppn_rate);
  r.ppnRate = (pd > 0 && pd < 1 && pr > 0.115) ? Math.round(pr * pd * 10000) / 10000 : pr;
  r.ppn = r.ppnOn ? Math.round(r.price * r.ppnRate) : 0;
  r.grand = r.price + r.ppn;
  return r;
}

/* ---------------- Actions ---------------- */

function bootstrap_(user) {
  const admin = user.role === 'Admin';
  const set = settings_();
  const cats = read_('Categories');
  const cm = catMap_(cats);
  const equipment = read_('Equipment').map(e => {
    const rate = eqRate_(e, cm);
    if (admin) return Object.assign({}, e, { rate: rate, lease_day: eqLease_(e, set) });
    return { id: e.id, category: e.category, brand: e.brand, type: e.type, description: e.description,
      watt: e.watt, active: e.active, rate: rate };
  });
  const out = {
    user: user,
    settings: admin ? set : omit_(set, SALES_HIDDEN_SETTINGS),
    categories: cats,
    segments: read_('Segments'),
    equipment: equipment,
    services: read_('Services').map(s => admin ? s : Object.assign(omit_(s, ['cost_rate']), { client_rate: withAllow_(s.client_rate, defAllow_(set)) })),
    vendors: read_('Vendors').map(v => admin ? v : { id: v.id, name: v.name }),
    vendorServices: read_('VendorServices').map(v => admin ? v : Object.assign(omit_(v, ['cost']), { client_price: withAllow_(v.client_price, defAllow_(set)) })),
    clients: read_('Clients'),
    quotes: read_('Quotes').map(q => admin ? q : omit_(q, QUOTE_COST_KEYS)),
    deliveryOrders: (function () {
      const qn = {};
      read_('Quotes').forEach(x => { qn[x.id] = x.number; });
      return read_('DeliveryOrders').map(d => ({ id: d.id, quote_id: d.quote_id, number: qn[d.quote_id] || d.number, status: d.status }));
    })()
  };
  if (admin) {
    out.users = read_('Users');
    out.units = read_('Units');
  } else {
    // Sales only needs the unit count per model (for the stock check), not serials or owners.
    out.units = [];
  }
  return out;
}

function strip_(q, lines, user) {
  if (user.role === 'Admin') return { quote: q, lines: lines };
  return { quote: omit_(q, QUOTE_COST_KEYS), lines: lines.map(l => {
    const o = omit_(l, LINE_COST_KEYS);
    if (l.kind !== 'equipment') o.rate = withAllow_(l.rate, l.allowance_pct);
    return o;
  }) };
}

function getQuote_(id, user) {
  const q = read_('Quotes').find(x => x.id === id);
  if (!q) throw new Error('Quote not found.');
  const lines = read_('QuoteLines').filter(l => l.quote_id === id).sort((a, b) => num_(a.sort) - num_(b.sort));
  return strip_(q, lines, user);
}

function saveQuote_(p, user) {
  const admin = user.role === 'Admin';
  const set = settings_();
  const cm = catMap_();
  const eqMap = byId_(read_('Equipment'));
  const svMap = byId_(read_('Services'));
  const vsMap = byId_(read_('VendorServices'));
  const segMap = byId_(read_('Segments'));
  const clMap = byId_(read_('Clients'));
  const quotes = read_('Quotes');
  const allLines = read_('QuoteLines');
  const inQ = Object.assign({}, p.quote || {});
  const old = inQ.id ? quotes.find(x => x.id === inQ.id) : null;
  if (inQ.id && !old) throw new Error('This quote no longer exists. It may have been deleted.');

  const q = {};
  TABLES.Quotes.forEach(k => { q[k] = inQ[k] === undefined ? '' : inQ[k]; });
  if (old) {
    q.id = old.id; q.number = old.number; q.created_by = old.created_by; q.date = old.date || today_();
    // Admin can change the quote number (e.g. to match the parent company's app). It must stay unique.
    const want = String(inQ.number === undefined ? '' : inQ.number).trim();
    if (admin && want && want !== String(old.number)) {
      if (want.length > 60) throw new Error('The quote number is too long (60 characters at most).');
      const clash = quotes.find(x => x.id !== old.id && String(x.number).trim().toLowerCase() === want.toLowerCase());
      if (clash) throw new Error('Quote number ' + want + ' is already used by ' + (clash.client_name || 'another quote') + (clash.event_name ? ' · ' + clash.event_name : '') + '.');
      q.number = want;
    }
  } else {
    q.id = newId_('Q'); q.number = nextNumber_(quotes, set.quote_prefix || 'SAN-Q');
    q.created_by = user.email; q.date = today_();
  }
  const cl = clMap[q.client_id];
  if (cl) q.client_name = cl.name;
  if (!q.client_name) throw new Error('Choose a client first.');
  q.status = STATUSES.indexOf(q.status) >= 0 ? q.status : 'Draft';
  q.lang = q.lang === 'id' ? 'id' : 'en';
  q.event_days = Math.max(1, Math.round(num_(q.event_days)) || 1);
  q.crew_days = Math.max(0, Math.round(num_(q.crew_days)));
  q.margin_pct = Math.min(0.9, Math.max(0, num_(q.margin_pct)));
  q.discount_pct = Math.min(1, Math.max(0, num_(q.discount_pct)));
  if (q.end_date && q.start_date && String(q.end_date) < String(q.start_date)) q.end_date = q.start_date;
  // Sections: [{id, name, lot}] as JSON. Quotes from before sections get Equipment + Crew & other.
  let secs = [];
  try { secs = JSON.parse(q.sections || '[]'); } catch (e) { secs = []; }
  if (!Array.isArray(secs) || !secs.length) secs = [
    { id: 'S1', name: 'Equipment', lot: truthy_(q.lot_equipment) },
    { id: 'S2', name: 'Crew, transport & other', lot: q.lot_services === '' || q.lot_services === undefined || truthy_(q.lot_services) }];
  const seen = {};
  secs = secs.slice(0, 40).map((s, i) => {
    let id = String(s && s.id || 'S' + (i + 1)).slice(0, 24);
    if (seen[id]) id = id + '-' + i;
    seen[id] = 1;
    const dt = s && s.disc_type === 'amt' ? 'amt' : 'pct';
    const dv = Math.max(0, num_(s && s.disc));
    return { id: id, name: String(s && s.name !== undefined ? s.name : 'Section ' + (i + 1)).slice(0, 100), lot: !!(s && (s.lot === true || truthy_(s.lot))),
      disc_type: dt, disc: dt === 'pct' ? Math.min(1, dv) : Math.round(dv) };
  });
  q.sections = JSON.stringify(secs);
  // PPN: on/off per quote; the rate and tax base are fixed on the quote when PPN is first switched on.
  q.ppn_on = truthy_(q.ppn_on) ? 'TRUE' : 'FALSE';
  // PPN: one effective rate per quote (default 11%). Admin may refresh it from Settings; Sales keeps the saved one.
  const effRate = (rate, dpp) => { const r = num_(rate), d = parseRatio_(dpp); return (d > 0 && d < 1 && r > 0.115) ? Math.round(r * d * 10000) / 10000 : r; };
  const setRate = (set.ppn_rate === undefined || set.ppn_rate === '') ? 0.11 : effRate(set.ppn_rate, set.ppn_dpp);
  const oldRate = old ? effRate(old.ppn_rate, old.ppn_dpp) : 0;
  if (q.ppn_on === 'TRUE') q.ppn_rate = (admin && num_(inQ.ppn_rate) > 0) ? Math.min(0.5, num_(inQ.ppn_rate)) : (oldRate || setRate);
  else q.ppn_rate = oldRate || '';
  q.ppn_dpp = '';
  // Quotation layout: show a section as one "1 lot" price. Crew & other defaults to lot, equipment to itemized.
  q.lot_equipment = truthy_(q.lot_equipment) ? 'TRUE' : 'FALSE';
  q.lot_services = (q.lot_services === '' || q.lot_services === undefined || q.lot_services === null || truthy_(q.lot_services)) ? 'TRUE' : 'FALSE';

  const segDisc = num_((segMap[q.segment_id] || {}).discount_pct);

  const oldLines = byId_(allLines.filter(l => old && l.quote_id === old.id));
  const has = v => v !== '' && v !== null && v !== undefined;
  const lines = (p.lines || []).map((l, i) => {
    const o = oldLines[l.id] || null;
    const keepOld = o && o.kind === l.kind && o.ref_id === (l.ref_id || '');
    const x = { id: o ? o.id : newId_('L'), quote_id: q.id, sort: i, kind: l.kind, ref_id: l.ref_id || '',
      description: l.description || '', description_id: l.description_id || '', basis: l.basis === 'day' ? 'day' : 'event',
      qty: Math.max(0, num_(l.qty)), rate: 0, cost: '', own_qty: '', subcon_qty: '', vendor_id: l.vendor_id || '',
      subcon_cost: '', lease_day: '', watt: '', allowance_pct: 0 };
    // Sales keeps the rate already on the line; new lines take the catalog rate. Admin can type any rate.
    const pickRate = catalogRate => admin && has(l.rate) ? num_(l.rate) : (keepOld ? num_(o.rate) : catalogRate);
    // Allowance: Admin sets it per line; Sales keeps the line's saved value, new lines get the Settings default.
    const da = defAllow_(set);
    const pickAllow = () => admin && has(l.allowance_pct) ? Math.min(0.9, Math.max(0, num_(l.allowance_pct)))
      : (keepOld ? num_(o.allowance_pct) : da);
    const pickCost = catalogCost => admin && has(l.cost) ? num_(l.cost) : (keepOld && has(o.cost) ? num_(o.cost) : catalogCost);
    if (l.kind === 'equipment') {
      const e = eqMap[l.ref_id];
      if (!e) throw new Error('Equipment ' + l.ref_id + ' is not in the catalog any more.');
      x.basis = 'day';
      x.description = [e.brand, e.type].filter(s => String(s).trim()).join(' ') || e.description;
      x.description_id = x.description;
      x.rate = pickRate(eqRate_(e, cm));
      x.own_qty = Math.min(x.qty, Math.max(0, Math.round(num_(l.own_qty))));
      x.subcon_qty = x.qty - x.own_qty;
      x.subcon_cost = admin && has(l.subcon_cost) ? num_(l.subcon_cost)
        : (keepOld && has(o.subcon_cost) ? num_(o.subcon_cost) : num_(e.subcon_cost_day));
      x.lease_day = eqLease_(e, set);
      x.allowance_pct = pickAllow();
      x.watt = num_(e.watt);
    } else if (l.kind === 'service') {
      const s = svMap[l.ref_id];
      if (!s) throw new Error('Service ' + l.ref_id + ' is not in the list any more.');
      x.basis = s.basis === 'day' ? 'day' : 'event';
      x.description = s.name; x.description_id = s.name_id || s.name;
      x.rate = pickRate(num_(s.client_rate));
      x.cost = pickCost(num_(s.cost_rate));
      x.allowance_pct = pickAllow();
    } else if (l.kind === 'vendor') {
      const v = vsMap[l.ref_id];
      if (!v) throw new Error('Vendor service ' + l.ref_id + ' is not in the list any more.');
      x.basis = 'event';
      x.description = v.name; x.description_id = v.name_id || v.name;
      x.vendor_id = v.vendor_id;
      x.rate = pickRate(num_(v.client_price));
      x.cost = pickCost(num_(v.cost));
      x.allowance_pct = pickAllow();
    } else {
      x.kind = 'custom'; x.ref_id = '';
      x.description_id = l.description_id || x.description;
      x.cost = admin ? num_(l.cost) : (o && has(o.cost) ? num_(o.cost) : 0);
      if (admin) { x.rate = num_(l.rate); x.allowance_pct = has(l.allowance_pct) ? Math.min(0.9, Math.max(0, num_(l.allowance_pct))) : 0; }
      else if (keepOld && num_(l.rate) === withAllow_(o.rate, o.allowance_pct)) { x.rate = num_(o.rate); x.allowance_pct = num_(o.allowance_pct); }
      else { x.rate = num_(l.rate); x.allowance_pct = 0; } // Sales typed a client price: no allowance on top
    }
    // Lines in a lot section can be left off the quotation's item list; they still count in every total.
    x.hide_on_quote = truthy_(l.hide_on_quote) ? 'TRUE' : '';
    const secIds = secs.map(s => s.id);
    x.section_id = secIds.indexOf(l.section_id) >= 0 ? l.section_id : (x.kind === 'equipment' ? secIds[0] : (secIds[1] || secIds[0]));
    return x;
  });
  // Keep lines grouped by section (in section order), then in the order they were sent.
  const secPos = {};
  secs.forEach((s, i) => { secPos[s.id] = i; });
  lines.forEach((x, i) => { x._i = i; });
  lines.sort((a, b) => (secPos[a.section_id] - secPos[b.section_id]) || (a._i - b._i));
  lines.forEach((x, i) => { x.sort = i; delete x._i; });

  const c = calcQuote(q, lines);
  q.subtotal_client = c.subtotalClient;
  q.discount_amount = c.discount;
  q.client_price = c.price;
  q.total_cost = c.totalCost;
  q.profit = c.profit;
  q.total_watt = c.watt;
  q.ppn_amount = c.ppn;
  // Discount approval: Admin saves are approved. For Sales, all discounts together (sections + overall, as a share
  // of the undiscounted total) above the segment default need an Admin.
  const eff = Math.round(c.effDisc * 10000) / 10000;
  q.eff_discount = eff;
  const oldEff = old ? (old.eff_discount === '' || old.eff_discount === undefined ? num_(old.discount_pct) : num_(old.eff_discount)) : -1;
  if (admin) q.discount_approved = 'TRUE';
  else if (eff <= segDisc + 1e-4) q.discount_approved = 'TRUE';
  else if (old && truthy_(old.discount_approved) && Math.abs(oldEff - eff) < 1e-4) q.discount_approved = 'TRUE';
  else q.discount_approved = 'FALSE';
  q.grand_total = c.ppnOn ? c.grand : c.price;
  q.updated_by = user.email;
  q.updated_at = nowIso_();

  if (old) quotes[quotes.indexOf(old)] = q; else quotes.push(q);
  // The delivery order always carries its quotation's number.
  if (old && old.number !== q.number) {
    const dos = read_('DeliveryOrders');
    if (dos.some(d => d.quote_id === q.id)) writeAll_('DeliveryOrders', dos.map(d => d.quote_id === q.id ? Object.assign(d, { number: q.number }) : d));
  }
  writeAll_('Quotes', quotes);
  writeAll_('QuoteLines', allLines.filter(l => l.quote_id !== q.id).concat(lines));
  return strip_(q, lines, user);
}

function deleteQuote_(id) {
  writeAll_('Quotes', read_('Quotes').filter(q => q.id !== id));
  writeAll_('QuoteLines', read_('QuoteLines').filter(l => l.quote_id !== id));
  const dos = read_('DeliveryOrders');
  const gone = dos.filter(d => d.quote_id === id).map(d => d.id);
  if (gone.length) {
    writeAll_('DeliveryOrders', dos.filter(d => d.quote_id !== id));
    writeAll_('DOLines', read_('DOLines').filter(l => gone.indexOf(l.do_id) < 0));
  }
  return { deleted: id };
}

/** Units owned (status Available) and units already taken by Won / Sent quotes on overlapping dates. */
function availability_(start, end, excludeId) {
  // Models with no units registered at all are "not tracked": no stock warning until serials are added.
  const owned = {}, booked = {}, tentative = {}, tracked = {};
  read_('Units').forEach(u => {
    tracked[u.equipment_id] = 1;
    if (String(u.status || 'Available') === 'Available') owned[u.equipment_id] = (owned[u.equipment_id] || 0) + 1;
  });
  if (!start) return { owned: owned, booked: booked, tentative: tentative, tracked: tracked };
  const won = {}, sent = {};
  read_('Quotes').forEach(q => {
    if (q.id === excludeId || !overlap_(q.start_date, q.end_date, start, end || start)) return;
    if (q.status === 'Won') won[q.id] = 1;
    else if (q.status === 'Sent') sent[q.id] = 1;
  });
  read_('QuoteLines').forEach(l => {
    if (l.kind !== 'equipment') return;
    if (won[l.quote_id]) booked[l.ref_id] = (booked[l.ref_id] || 0) + num_(l.own_qty);
    else if (sent[l.quote_id]) tentative[l.ref_id] = (tentative[l.ref_id] || 0) + num_(l.own_qty);
  });
  return { owned: owned, booked: booked, tentative: tentative, tracked: tracked };
}

function saveTable_(p, user) {
  const t = p.table;
  if (ADMIN_TABLES.indexOf(t) >= 0) needAdmin_(user);
  else if (SHARED_TABLES.indexOf(t) < 0) throw new Error('This table cannot be edited here.');
  const admin = user.role === 'Admin';
  if (!admin && (p.deleteIds || []).length) throw new Error('Only an Admin can delete rows.');
  const k = KEY[t] || 'id';
  const all = read_(t);
  const idx = {};
  all.forEach((r, i) => { idx[String(r[k])] = i; });
  const del = {};
  (p.deleteIds || []).forEach(id => { del[String(id)] = 1; });
  (p.rows || []).forEach(r => {
    let key = String(r[k] === undefined ? '' : r[k]).trim();
    if (t === 'Users') key = key.toLowerCase();
    if (!key) {
      if (k !== 'id') return;
      key = newId_(ID_PREFIX[t] || 'X');
    }
    const clean = {};
    TABLES[t].forEach(h => { if (r[h] !== undefined) clean[h] = r[h]; });
    clean[k] = key;
    if (idx[key] !== undefined) Object.assign(all[idx[key]], clean);
    else { idx[key] = all.length; all.push(clean); }
  });
  const rows = all.filter(r => !del[String(r[k])]);
  if (t === 'Users' && !rows.some(r => r.role === 'Admin' && truthy_(r.active))) {
    throw new Error('Keep at least one active Admin.');
  }
  writeAll_(t, rows);
  return { rows: read_(t) };
}

function addUnits_(p) {
  const eq = byId_(read_('Equipment'))[p.equipment_id];
  if (!eq) throw new Error('Choose a model.');
  const count = Math.min(200, Math.max(1, Math.round(num_(p.count))));
  const prefix = String(p.prefix || 'SAN').trim();
  let no = Math.max(1, Math.round(num_(p.start)) || 1);
  const units = read_('Units');
  const ids = {};
  units.forEach(u => { ids[u.id] = 1; });
  let added = 0;
  while (added < count) {
    const id = prefix + '-' + ('00' + no).slice(-3);
    no++;
    if (ids[id]) continue;
    ids[id] = 1;
    units.push({ id: id, equipment_id: eq.id, serial: '', owner: p.owner || '', condition: 'Good', status: 'Available', notes: '' });
    added++;
  }
  writeAll_('Units', units);
  return { rows: read_('Units') };
}

/* ---------------- Delivery orders ---------------- */

function quoteInfo_(q) {
  return { id: q.id, number: q.number, client_name: q.client_name, event_name: q.event_name, venue: q.venue,
    start_date: q.start_date, end_date: q.end_date, status: q.status, lang: q.lang };
}

/** Units already put on other delivery orders whose job dates overlap this quote. */
function busyUnits_(q, excludeDoId) {
  const quotes = byId_(read_('Quotes'));
  const doIds = {};
  read_('DeliveryOrders').forEach(d => {
    const oq = quotes[d.quote_id];
    if (d.id === excludeDoId || !oq || oq.id === q.id || d.status === 'Returned') return;
    if (overlap_(oq.start_date, oq.end_date, q.start_date, q.end_date)) doIds[d.id] = d.number;
  });
  const busy = {};
  read_('DOLines').forEach(l => { if (doIds[l.do_id] && l.unit_id) busy[l.unit_id] = doIds[l.do_id]; });
  return busy;
}

function getDO_(quoteId) {
  const q = read_('Quotes').find(x => x.id === quoteId);
  if (!q) throw new Error('Quote not found.');
  const d = read_('DeliveryOrders').find(x => x.quote_id === quoteId);
  if (!d) return { quote: quoteInfo_(q), do: null, lines: [], units: [], busy: {} };
  d.number = q.number; // DO number = quotation number (older DOs had their own number)
  const lines = read_('DOLines').filter(l => l.do_id === d.id).sort((a, b) => num_(a.sort) - num_(b.sort));
  const models = {};
  lines.forEach(l => { models[l.equipment_id] = 1; });
  const units = read_('Units').filter(u => models[u.equipment_id]).map(u => ({
    id: u.id, equipment_id: u.equipment_id, serial: u.serial, status: u.status, condition: u.condition }));
  return { quote: quoteInfo_(q), do: d, lines: lines, units: units, busy: busyUnits_(q, d.id),
    vendors: read_('Vendors').map(v => ({ id: v.id, name: v.name })) };
}

function createDO_(quoteId) {
  const q = read_('Quotes').find(x => x.id === quoteId);
  if (!q) throw new Error('Quote not found.');
  if (q.status !== 'Won') throw new Error('Mark the quote as Won before making a delivery order.');
  const dos = read_('DeliveryOrders');
  if (dos.some(d => d.quote_id === quoteId)) return getDO_(quoteId);
  const set = settings_();
  const units = read_('Units').filter(u => String(u.status || 'Available') === 'Available');
  const busy = busyUnits_(q, null);
  const used = {};
  const d = { id: newId_('D'), quote_id: q.id, number: q.number, date: today_(),
    loadin: q.start_date ? q.start_date + 'T07:00' : '', return_due: q.end_date || q.start_date || '',
    status: 'Prepared', notes: '', updated_at: nowIso_() };
  const lines = [];
  let sort = 0;
  read_('QuoteLines').filter(l => l.quote_id === q.id && l.kind === 'equipment')
    .sort((a, b) => num_(a.sort) - num_(b.sort)).forEach(l => {
      for (let i = 0; i < num_(l.own_qty); i++) {
        const u = units.find(x => x.equipment_id === l.ref_id && !busy[x.id] && !used[x.id]);
        if (u) used[u.id] = 1;
        lines.push({ id: newId_('DL'), do_id: d.id, equipment_id: l.ref_id, description: l.description,
          unit_id: u ? u.id : '', serial: u ? u.serial : '', source: 'Own', vendor_id: '',
          out_ok: 'FALSE', back_ok: 'FALSE', condition_back: '', sort: sort++ });
      }
      for (let i = 0; i < num_(l.subcon_qty); i++) {
        lines.push({ id: newId_('DL'), do_id: d.id, equipment_id: l.ref_id, description: l.description,
          unit_id: '', serial: '', source: 'Subcon', vendor_id: l.vendor_id || '',
          out_ok: 'FALSE', back_ok: 'FALSE', condition_back: '', sort: sort++ });
      }
    });
  dos.push(d);
  writeAll_('DeliveryOrders', dos);
  writeAll_('DOLines', read_('DOLines').concat(lines));
  return getDO_(quoteId);
}

function saveDO_(p) {
  const dos = read_('DeliveryOrders');
  const d = dos.find(x => x.id === (p.do || {}).id);
  if (!d) throw new Error('Delivery order not found.');
  ['loadin', 'return_due', 'notes'].forEach(k => { if (p.do[k] !== undefined) d[k] = p.do[k]; });
  if (['Prepared', 'Out', 'Returned'].indexOf(p.do.status) >= 0) d.status = p.do.status;
  d.updated_at = nowIso_();
  const units = read_('Units');
  const uMap = byId_(units);
  const incoming = byId_(p.lines || []);
  let unitsChanged = false;
  const all = read_('DOLines').map(l => {
    if (l.do_id !== d.id || !incoming[l.id]) return l;
    const x = incoming[l.id];
    const out = Object.assign({}, l);
    if (l.source === 'Own') {
      const u = x.unit_id ? uMap[x.unit_id] : null;
      if (x.unit_id && (!u || u.equipment_id !== l.equipment_id)) throw new Error('Unit ' + x.unit_id + ' is not a ' + l.description + '.');
      out.unit_id = u ? u.id : '';
      out.serial = u ? u.serial : '';
    } else {
      out.serial = String(x.serial || '');
      out.vendor_id = x.vendor_id || '';
    }
    out.out_ok = truthy_(x.out_ok) ? 'TRUE' : 'FALSE';
    out.back_ok = truthy_(x.back_ok) ? 'TRUE' : 'FALSE';
    out.condition_back = String(x.condition_back || '');
    // A unit checked back in with a condition note updates the register.
    if (out.unit_id && out.back_ok === 'TRUE' && out.condition_back && uMap[out.unit_id] &&
        uMap[out.unit_id].condition !== out.condition_back) {
      uMap[out.unit_id].condition = out.condition_back;
      unitsChanged = true;
    }
    return out;
  });
  writeAll_('DeliveryOrders', dos);
  writeAll_('DOLines', all);
  if (unitsChanged) writeAll_('Units', units);
  return getDO_(d.quote_id);
}

/* ---------------- One-time setup with data from Kalkulator_rental.xlsx ---------------- */

function setup() {
  if (CLIENT_ID.indexOf('PASTE_') === 0) {
    Logger.log('Reminder: set CLIENT_ID at the top of this file before deploying.');
  }
  const ss = SpreadsheetApp.getActive();
  Object.keys(TABLES).forEach(name => {
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    if (sh.getLastRow() === 0) writeAll_(name, []);
  });
  const me = String(Session.getActiveUser().getEmail() || Session.getEffectiveUser().getEmail()).toLowerCase();
  seed_('Users', [{ email: me, name: 'Owner', role: 'Admin', active: 'TRUE' }]);
  seed_('Settings', SEED_SETTINGS_());
  seed_('Categories', SEED_CATEGORIES_());
  seed_('Equipment', SEED_EQUIPMENT_());
  seed_('Services', SEED_SERVICES_());
  seed_('Vendors', [
    { id: 'VD-01', name: 'Sound Jakarta', contact: '', phone: '', notes: 'Rigging, subcon rent' },
    { id: 'VD-02', name: 'Arthur Genset', contact: '', phone: '', notes: 'Genset' }]);
  seed_('VendorServices', [
    { id: 'VS-01', vendor_id: 'VD-01', name: 'Rigging 8 meter', name_id: 'Rigging 8 meter', unit: 'set', cost: 7000000, client_price: 12179487, active: 'TRUE' },
    { id: 'VS-02', vendor_id: 'VD-02', name: 'Genset 80 kVA (12 hours)', name_id: 'Genset 80 kVA (12 jam)', unit: 'unit', cost: 7000000, client_price: 7865169, active: 'TRUE' },
    { id: 'VS-03', vendor_id: 'VD-02', name: 'Genset 60 kVA', name_id: 'Genset 60 kVA', unit: 'unit', cost: 6300000, client_price: 7078652, active: 'TRUE' },
    { id: 'VS-04', vendor_id: '', name: 'Subcon rent DL32', name_id: 'Sewa subcon DL32', unit: 'unit', cost: '', client_price: 500000, active: 'TRUE' },
    { id: 'VS-05', vendor_id: '', name: 'Subcon rent X32', name_id: 'Sewa subcon X32', unit: 'unit', cost: '', client_price: 700000, active: 'TRUE' }]);
  seed_('Segments', [
    { id: 'SG-01', name: 'Wedding', discount_pct: 0.1, margin_pct: 0, note: '' },
    { id: 'SG-02', name: 'House of Worship', discount_pct: 0.3, margin_pct: 0, note: '' },
    { id: 'SG-03', name: 'Outdoor', discount_pct: 0, margin_pct: 0, note: 'Outdoor jobs usually need margin up (old sheet: 20%). Set it per job.' },
    { id: 'SG-04', name: 'Corporate', discount_pct: 0, margin_pct: 0, note: '' }]);
  Logger.log('Setup done. Admin: ' + me);
}

function seed_(name, rows) {
  if (read_(name).length === 0 && rows.length) writeAll_(name, rows);
}

function SEED_SETTINGS_() {
  return [
    ['company_name', 'Solusi Audio Nusantara'], ['company_address', ''], ['company_phone', ''], ['company_email', ''],
    ['logo_url', ''], ['lease_pct', '0.008'], ['quote_prefix', 'SAN-Q'], ['do_prefix', 'SAN-DO'],
    ['quote_validity_days', '14'], ['default_lang', 'en'], ['allowance_pct', '0.1'], ['ppn_rate', '0.11'],
    ['terms_en', '1. Prices are in Rupiah.\n2. [Tax note]\n3. [Payment terms, e.g. down payment to lock the date]\n4. The client provides stable power at the stage area unless a genset is quoted.'],
    ['terms_id', '1. Harga dalam Rupiah.\n2. [Catatan pajak]\n3. [Ketentuan pembayaran, mis. DP untuk mengunci tanggal]\n4. Klien menyediakan listrik yang stabil di area panggung, kecuali genset termasuk dalam penawaran.']
  ].map(r => ({ key: r[0], value: r[1] }));
}

function SEED_CATEGORIES_() {
  return [
    ['Digital Mixer', 0.025], ['Analog Mixer', 0.025], ['Line Array', 0.025], ['Subwoofer', 0.025],
    ['Floor Monitor', 0.025], ['Point Source', 0.045], ['Passive Point Source', 0.045], ['Passive Floor', 0.045],
    ['Column', 0.045], ['DLMS', 0.045], ['Microphone', 0.075], ['Direct Box', 0.05], ['Wireless', 0.025],
    ['Backline', 0.025], ['Accessories', 0.025]
  ].map((r, i) => ({ id: 'CAT-' + ('0' + (i + 1)).slice(-2), name: r[0], default_rate_pct: r[1], default_rounding: 25000 }));
}

function SEED_EQUIPMENT_() {
  // category, brand, type, description, buying price, watt, rate %, rounding, fixed rate
  const A = 0.025, K = 0.045, M = 0.075, D = 0.05;
  const rows = [
    ['Digital Mixer', 'Midas', 'M32R', '16 channel compact', 59990000, '', A],
    ['Digital Mixer', 'Midas', 'DL32', '32 channel stagebox', 23000000, '', A],
    ['Digital Mixer', 'Behringer', 'X32', '32 channel full size', 35500000, '', A],
    ['Digital Mixer', 'Behringer', 'XR18', '', 12267500, '', A],
    ['Digital Mixer', 'Yamaha', 'DM5', '', 163836000, '', A],
    ['Digital Mixer', 'Yamaha', 'RUio1608SB-D', '16 in 8 out', 36030800, '', A],
    ['Analog Mixer', 'Behringer', 'QX2442USB', '10 mic channel', 4715000, '', A],
    ['Analog Mixer', 'Yamaha', 'MG16XU', '10 mic channel', 4600000, '', A],
    ['Line Array', 'Admark', 'A3M', '1 x 12"', 29990000, 1700, A],
    ['Line Array', 'Admark', 'L6A', '2 x 12" 3-way', 79990000, 3600, A],
    ['Subwoofer', 'Admark', 'A518A', '1 x 18" bandpass', 38990000, 2400, A],
    ['Line Array', 'Admark', 'A2W', '1 x 10"', 19990000, 850, A],
    ['Subwoofer', 'Admark', 'A2W-SUB', '1 x 18" front loaded', 29990000, 2400, A],
    ['Subwoofer', 'Admark', 'PSH218A', '2 x 18" front loaded', 42990000, 4000, A],
    ['Subwoofer', 'Admark', 'AD728F', '2 x 18" bandpass', 71990000, 5000, A],
    ['Floor Monitor', 'Admark', 'AD-15M', '1 x 15" coax', 24990000, 2000, A],
    ['Passive Point Source', 'KREZT PRO', 'Kleve X212', '2 x 12"', 10990000, 2000, K],
    ['Passive Floor', 'KREZT PRO', 'Kleve M12', '1 x 12" coax', 5990000, 450, K],
    ['Point Source', 'KREZT PRO', 'Munich M12X', '1 x 12"', 9490000, 2000, K],
    ['Point Source', 'KREZT PRO', 'Munich M15X', '1 x 15"', 9990000, 2000, K],
    ['Point Source', 'KREZT PRO', 'Munich M15', '1 x 15"', 5999500, 1000, K],
    ['Point Source', 'KREZT PRO', 'Munich M12', '1 x 12"', 5399500, 1000, K],
    ['Point Source', 'KREZT PRO', 'Munich M10', '1 x 10"', 4299500, 600, K],
    ['Point Source', 'KREZT PRO', 'Munich M8', '1 x 8"', 3699950, 600, K],
    ['Column', 'KREZT PRO', 'Munich Live 12', '1 x 12" sub', 10490000, 1200, K],
    ['Point Source', 'Yamaha', 'DZR15', 'Buying price missing', '', 2000, K],
    ['Subwoofer', 'KREZT PRO', 'Munich M118', '1 x 18"', 8599000, 1600, K],
    ['Subwoofer', 'KREZT PRO', 'Munich M115', '1 x 15"', 8599000, 1600, K],
    ['DLMS', 'KREZT PRO', 'LMX48', 'Loudspeaker processor 4 in 8 out', 10560000, '', K],
    ['Point Source', 'Mackie', 'Thump15A', '1 x 15"', 5250000, 1000, K],
    ['Point Source', 'Mackie', 'Thump12A', '1 x 12"', 4375000, 1000, K],
    ['Point Source', 'Mackie', 'Thump18A', '1 x 18"', 11800000, 1000, K],
    ['Passive Point Source', 'Peavey', 'DPE-215', '2 x 15"', 4850000, '', K],
    ['Subwoofer', 'Yamaha', 'DXS18XLF', 'Buying price missing', '', 1600, K],
    ['Subwoofer', 'SPL Audio', 'Sub 218-DN', '2 x 18"', 8500000, '', K],
    ['Microphone', 'Shure', 'SM58', 'Dynamic vocal', 1990000, '', M, 5000],
    ['Microphone', 'Shure', 'SM57', 'Dynamic instrument', 1990000, '', M],
    ['Microphone', 'KREZT PRO', 'EVO5A', 'Dynamic vocal', 899000, '', M],
    ['Microphone', 'KREZT PRO', 'KM-121', 'Condenser instrument', 1090000, '', M],
    ['Microphone', 'KREZT PRO', 'KM-301P', 'Condenser vibration pickup', 1099000, '', M],
    ['Microphone', 'KREZT PRO', 'KM-302P', 'Condenser instrument clip-on', 1399000, '', M],
    ['Microphone', 'Rode', 'M5', 'Condenser pencil', 1100000, '', M],
    ['Direct Box', 'Radial', 'SB1', '', 1050000, '', D],
    ['Direct Box', 'Radial', 'SB2', '', 1050000, '', D],
    ['Direct Box', 'Behringer', 'GI100', '', 675000, '', D],
    ['Direct Box', 'KREZT PRO', 'DI10A', 'Active direct box', 799000, '', D],
    ['Direct Box', 'KREZT PRO', 'DI10P', 'Passive direct box', 799000, '', D],
    ['Direct Box', 'KREZT PRO', 'DI10U', 'USB direct box', 1149000, '', D],
    ['Wireless', 'Shure', 'SLX-4D', 'Beta 58 wireless, 2 mics', 25600000, '', A, 5000],
    ['Wireless', 'KREZT PRO', 'WMS-5000', 'Wireless, 1 mic', 7990000, '', A],
    ['Wireless', 'KREZT PRO', 'WMS-3200', 'Wireless, 2 mics', 4499000, '', A],
    ['Wireless', 'KREZT PRO', 'AX-01', 'Antenna distributor', 6899000, '', A],
    ['Wireless', 'KREZT PRO', 'IMS-3000', 'Wireless personal IEM', 3490000, '', A],
    ['Backline', 'Roland', 'RD700', 'Keyboard', '', '', A, '', 750000],
    ['Backline', '', 'Drum 6 pcs + mic', 'Drum set with mics', '', '', A, '', 1250000],
    ['Backline', 'Roland', 'KC550', 'Keyboard amplifier, buying price missing', '', '', A],
    ['Backline', 'Roland', 'JC120', 'Guitar amplifier, buying price missing', '', '', A],
    ['Backline', 'Marshall', 'VBA', 'Bass amplifier, buying price missing', '', '', A],
    ['Backline', '', 'VMB Tower Lift', '1 set (2 pcs), buying price missing', '', '', A],
    ['Accessories', '', 'Stand mic', 'Buying price missing', '', '', A],
    ['Accessories', '', 'Wired IEM PM10', '', 649000, '', A]
  ];
  return rows.map((r, i) => ({
    id: 'EQ-' + ('00' + (i + 1)).slice(-3), category: r[0], brand: r[1], type: r[2], description: r[3],
    buying_price: r[4], watt: r[5], rate_pct: r[6], rounding: r[7] || '', rate_override: r[8] || '',
    lease_day_override: '', subcon_cost_day: '', active: 'TRUE', notes: ''
  }));
}

function SEED_SERVICES_() {
  return [
    ['Installation & de-install', 'Instalasi & bongkar', 'event', 250000, 250000],
    ['Crew (external)', 'Kru (eksternal)', 'day', 350000, 350000],
    ['Crew (internal)', 'Kru (internal)', 'day', 100000, 100000],
    ['Assistant mix', 'Asisten mix', 'day', 500000, 500000],
    ['Head mix', 'Head mix', 'day', 750000, 750000],
    ['Crew artist / engineer', 'Kru artis / engineer', 'day', 1500000, 1500000],
    ['Electrical', 'Kelistrikan', 'day', 500000, 500000],
    ['Transport charge', 'Biaya transportasi', 'event', 400000, 400000],
    ['Transport per km', 'Transportasi per km', 'event', 10000, 10000],
    ['Transport out of town (per person)', 'Transportasi luar kota (per orang)', 'event', 2500000, 2500000],
    ['Maintenance', 'Perawatan', 'event', 0, 0]
  ].map((r, i) => ({ id: 'SV-' + ('0' + (i + 1)).slice(-2), name: r[0], name_id: r[1], basis: r[2],
    client_rate: r[3], cost_rate: r[4], active: 'TRUE' }));
}
