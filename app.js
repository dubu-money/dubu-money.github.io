'use strict';
/* 내역은 먼저 이 폰(IndexedDB)에 저장하고, 인터넷이 있을 때 구글 시트와 맞춘다. */

/* ---------- 폰 저장소 ---------- */
const docs = new Map(); // id → { doc, dirty }
const PLAIN = { color: '#8977ad', match: 'comp' };
const local = { conn: null, since: 0, sheet: '', last: 0, theme: PLAIN, lang: '', rates: {}, at: '', later: false, partner: 0, joined: 0, seen: null, daily: false, solo: false, mine: 0, backup: null, lock: '', lockUser: '' };
Theme.apply(PLAIN.color, PLAIN.match);
let idb;

const openDb = () => new Promise((ok, no) => {
  const r = indexedDB.open('budget', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('docs', { keyPath: 'doc.id' }); r.result.createObjectStore('local'); };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
const DEMO = self.BUDGET_DEMO; // 미리보기 파일에서만 있다. test/preview.py 참고
const write = (store, run) => (DEMO ? Promise.resolve() : new Promise((ok, no) => {
  const t = idb.transaction(store, 'readwrite');
  run(t.objectStore(store));
  t.oncomplete = ok;
  t.onerror = t.onabort = () => no(t.error);
}));
const readAll = (store) => new Promise((ok, no) => {
  const r = idb.transaction(store).objectStore(store).getAll();
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
const keep = (recs) => write('docs', (s) => recs.forEach((r) => s.put(r)));
const keepLocal = () => write('local', (s) => s.put({ ...local }, 'state'));

/** 폰에서 바꾼 내용. 시계가 느린 폰에서도 방금 고친 것이 이기도록 시각을 늘 앞으로 보낸다. */
async function put(...list) {
  const recs = list.map((d) => {
    const old = docs.get(d.id);
    return { doc: { ...d, updated: Math.max(Date.now(), old ? old.doc.updated + 1 : 0) }, dirty: 1 };
  });
  recs.forEach((r) => docs.set(r.doc.id, r));
  draw();
  try { await keep(recs); } catch (e) { toast(T`저장 실패, 폰 저장 공간 부족`); }
  syncSoon();
}

/* ---------- 환율 ---------- */
let rateError = false;
const main = () => cfg('cur_main') || homeCur();
const curs = () => [...new Set([main(), ...cfg('cur_more').split(',')])].filter((c) => CURS.includes(c));
/** 단위 없이 저장된 내역은 캐나다달러다. */
const norm = (t) => (t.cur ? t : { ...t, amt: t.cents, cur: 'CAD', base: 'CAD' });
/** 그날 환율을 아직 못 받았으면 마지막으로 받은 환율로 어림한다. base가 비어 있으면 어림한 값이다. */
const view = (d) => {
  const t = norm(d), m = main();
  return t.base === m ? t : { ...t, base: '', cents: Math.round(t.amt * (t.cur === m ? 1 : cross(local.rates, t.cur, m, today()))) };
};
const unset = () => txs().filter((t) => !t.base && t.date <= today());

/** 메인 단위로 바꾸지 못한 내역에 그날 환율을 넣는다. 두 폰이 함께 해도 같은 값이 나온다. */
async function convert() {
  const list = unset(), m = main();
  rateError = false;
  if (!list.length || !navigator.onLine) return;
  let table = {};
  const far = list.filter((t) => t.cur !== m);
  if (far.length) {
    const days = far.map((t) => t.date).sort();
    try {
      table = await (DEMO ? DEMO.rates() : loadRates([...new Set([m, ...far.map((t) => t.cur)])], days[0], days.at(-1)));
      if (days.at(-1) >= addMonths(today().slice(0, 7), -1)) remember(table);
    } catch (e) { rateError = true; }
  }
  if (m !== main()) return;
  const recs = [];
  list.forEach((old) => {
    const now = docs.get(old.id), rate = old.cur === m ? 1 : cross(table, old.cur, m, old.date);
    if (!rate || norm(now.doc).amt !== old.amt || norm(now.doc).cur !== old.cur || now.doc.date !== old.date) return;
    // 상대가 그사이 고친 내용을 덮지 않도록 시각은 하나만 올린다.
    recs.push({ doc: { ...norm(now.doc), cents: Math.max(1, Math.round(old.amt * rate)), base: m, updated: now.doc.updated + 1 }, dirty: 1 });
  });
  recs.forEach((x) => docs.set(x.doc.id, x));
  await keep(recs);
  if (unset().length) rateError = true;
}
function remember(table) {
  Object.entries(table).forEach(([c, a]) => { local.rates[c] = a.slice(-1); });
  keepLocal().catch(() => {});
}
/** 추가 단위의 최근 환율을 미리 받아 두어 인터넷이 없어도 어림할 수 있게 한다. */
async function freshRates() {
  const need = curs().filter((c) => c !== 'EUR');
  if (need.length + curs().includes('EUR') < 2 || !navigator.onLine || need.every((c) => local.rates[c]?.[0][0] >= ymd(new Date(Date.now() - 86400000)))) return;
  try { remember(await (DEMO ? DEMO.rates() : loadRates(need, today(), today()))); draw(); } catch (e) { /* 다음에 다시 받는다 */ }
}

/* ---------- 구글 시트와 맞추기 ---------- */
const SERVER = 11; // 이 앱이 기대하는 Code.gs의 VERSION
let syncing = false, again = false, timer, syncError = '', oldServer = false, noRules = null, cutOff = false;

async function call(op, more = {}, conn = local.conn) {
  if (DEMO) return DEMO.call(op, more);
  const stop = new AbortController();
  const t = setTimeout(() => stop.abort(), 60000);
  try {
    // text/plain이어야 Apps Script가 브라우저 요청을 그대로 받아 준다.
    const r = await fetch(conn.u, { method: 'POST', body: JSON.stringify({ key: conn.k, op, ...more }), signal: stop.signal });
    const j = await r.json();
    if (!j.ok) throw Object.assign(new Error(j.text || j.error), { code: j.error });
    oldServer = (j.v || 0) < SERVER;
    noRules = (j.v || 0) < 6;
    return j;
  } finally { clearTimeout(t); }
}

function syncSoon() { clearTimeout(timer); timer = setTimeout(sync, 600); }

async function sync() {
  monthly();
  if (!DEMO || !syncing) await convert().catch(() => { rateError = true; });
  if (DEMO) docs.forEach((r) => { r.dirty = 0; });
  if (DEMO || !local.conn || !navigator.onLine) return draw();
  if (syncing) { again = true; return; }
  syncing = true;
  const conn = local.conn;
  try {
    let more = true;
    while (more) {
      // 옛 서버 코드는 고정 지출을 모르고 버린다. 새 코드인 것을 볼 때까지 폰에 둔다.
      const held = noRules !== false;
      const sent = [...docs.values()].filter((r) => r.dirty && !(held && r.doc.kind === 'rule')).slice(0, 300);
      const j = await call('sync', { since: local.since, changes: sent.map((r) => r.doc) });
      if (local.conn !== conn) return;
      const touched = [];
      sent.forEach((r) => {
        const now = docs.get(r.doc.id);
        if (now === r) { const rec = { doc: r.doc, dirty: 0 }; docs.set(r.doc.id, rec); touched.push(rec); }
      });
      j.docs.forEach((d) => {
        const mine = docs.get(d.id);
        if (mine && mine.dirty && mine.doc.updated >= d.updated) return;
        const rec = { doc: d, dirty: 0 };
        docs.set(d.id, rec);
        touched.push(rec);
      });
      await keep(touched);
      Object.assign(local, { since: j.rev, sheet: j.sheet, last: Date.now(), partner: j.partner, joined: j.joined, seen: j.seen, daily: j.daily, backup: j.backup || null });
      // 시트의 원본이 망가지거나 지워졌으면 이 폰에 있는 내역을 모두 다시 올린다.
      const healed = local.epoch && local.epoch !== j.epoch;
      local.epoch = j.epoch;
      if (healed) {
        local.since = 0;
        docs.forEach((r) => { r.dirty = 1; });
        await keep([...docs.values()]);
        toast(T`시트 복구`);
      }
      if (invite && invite.was !== (invite.mine ? j.joined : j.partner)) invite = null; // 새 폰이 들어왔다
      await keepLocal();
      takeMine();
      if (j.rejected.length) toast(T`저장 안 된 내역 ${j.rejected.length}건`);
      more = healed || sent.length === 300 || (held && !noRules && [...docs.values()].some((r) => r.dirty && r.doc.kind === 'rule'));
    }
    if (!rateError && unset().length) again = true;
    syncError = '';
    cutOff = false;
  } catch (e) {
    cutOff = e.code === 'bad_key';
    syncError = cutOff ? T`연결 끊김, 설정에서 재연결` : T`시트 연결 안 됨`;
  } finally {
    syncing = false;
    draw();
    if (again) { again = false; syncSoon(); }
  }
}

/* ---------- 언어 ---------- */
/* 한국어 문장이 곧 열쇠다. 다른 언어는 lang.js나 설정에서 붙여 넣은 번역에서 찾고, 없으면 영어, 한국어 차례로 쓴다. */
const KO = { code: 'ko', name: '한국어', t: {} };
const added = new Map(); // 추가한 언어는 내역과 함께 시트에 저장한다. 읽은 결과만 여기에 둔다
const langs = () => {
  const all = { ko: KO, ...LANGS };
  docs.forEach(({ doc }) => {
    if (!doc.id.startsWith('lang_') || doc.deleted) return;
    if (added.get(doc.id)?.from !== doc) added.set(doc.id, { from: doc, l: readLang(doc.value) });
    const { l } = added.get(doc.id);
    if (l) all[l.code] = l;
  });
  return all;
};
const lang = () => langs()[local.lang || (navigator.language.startsWith('ko') ? 'ko' : 'en')] || KO;
const tr = (key, ...args) => {
  const l = lang(), text = (l.t[key] || (l !== KO && LANGS.en.t[key]) || key);
  return text.replace(/\{(\d)\}/g, (all, i) => (i in args ? args[i] : all));
};
const T = (parts, ...args) => tr(parts.reduce((a, b, i) => a + '{' + (i - 1) + '}' + b), ...args);
/** HTML에 바로 넣는 글. 번역도 바깥에서 온 글이라 늘 이스케이프한다. */
const H = (parts, ...args) => esc(T(parts, ...args));
const when = (d, opt) => new Intl.DateTimeFormat(lang().code, opt).format(d);
const slots = (v) => [...new Set(v.match(/\{\d\}/g) || [])].sort().join();

/** 붙여 넣은 번역을 읽는다. 채울 자리({0})가 어긋난 문장은 버리고 영어로 보여 준다. */
function readLang(text) {
  let j;
  try { j = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch (e) { return null; }
  let code;
  try { code = Intl.getCanonicalLocales(String(j._code))[0]; } catch (e) { return null; }
  const t = {};
  Object.keys(LANGS.en.t).forEach((k) => { if (typeof j[k] === 'string' && j[k].trim() && slots(j[k]) === slots(k)) t[k] = j[k].slice(0, 400); });
  return code && Object.keys(t).length ? { code, name: String(j._name || code).slice(0, 40), t } : null;
}

/* ---------- 값 다루기 ---------- */
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
/** 메인 단위는 짧은 기호로, 다른 단위는 US$처럼 구별되게 쓴다. */
const styles = {}; // 숫자 모양을 만드는 일은 느려서 한 번만 한다
const money = (c, cur = main()) => {
  const show = cur === main() ? 'narrowSymbol' : 'symbol';
  return (styles[cur + show] ||= new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, currencyDisplay: show })).format(c / 100);
};
const noCents = (cur) => !new Intl.NumberFormat('en-US', { style: 'currency', currency: cur }).resolvedOptions().maximumFractionDigits;
/** 달력 칸처럼 좁은 곳에 쓰는 짧은 금액 */
const brief = (c) => new Intl.NumberFormat(Math.abs(c) < 1e7 ? 'en-US' : lang().code, Math.abs(c) < 1e7 ? { maximumFractionDigits: 0 } : { notation: 'compact', maximumFractionDigits: 1 }).format(c / 100);
const curName = (c) => { try { return new Intl.DisplayNames(lang().code, { type: 'currency' }).of(c); } catch (e) { return c; } };
const two = (n) => String(n).padStart(2, '0');
const ymd = (d) => d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate());
const today = () => ymd(new Date());
const uid = () => 'm' + crypto.randomUUID();
/** 합계에 넣을 금액. 중복 의심은 고를 때까지 나중 것을 뺀다. */
const worth = (t) => (t.pend && twin(t) ? 0 : t.cents);
const total = (a) => a.reduce((s, t) => s + worth(t), 0);
/** 긴 금액은 칸에 맞게 글자를 줄인다. */
const fit = (text, max, wide) => `style="font-size:${Math.min(max, Math.floor(wide / (text.length * .6)))}px"`;
const addMonths = (m, n) => { const [y, k] = m.split('-').map(Number); return ymd(new Date(y, k - 1 + n, 1)).slice(0, 7); };
const monthName = (m) => when(new Date(m + '-15T12:00'), { year: 'numeric', month: 'long' });
const shortMonth = (m) => when(new Date(m + '-15T12:00'), { month: 'short' });
const dayName = (d) => when(new Date(d + 'T12:00'), { month: 'long', day: 'numeric', weekday: 'long' });
const live = (kind) => [...docs.values()].map((r) => r.doc).filter((d) => d.kind === kind && !d.deleted);
const txs = () => live('tx').map(view);
/** 쓴 돈과 번 돈은 카테고리를 따로 둔다. */
const cats = (dir = 'out') => live('cat').filter((c) => (c.dir === 'in' ? 'in' : 'out') === dir).sort((a, b) => a.order - b.order);
const me = () => (local.conn ? local.conn.w : 'a');
const other = () => (me() === 'a' ? 'b' : 'a');
const cfg = (id) => docs.get(id)?.doc.value || '';
/** 이름을 적기 전에는 데이터에서와 같이 User 1, User 2로 부른다. */
const USER = { a: 'User 1', b: 'User 2' };
const whoName = (w) => (w === 'both' ? T`함께` : w === me() ? T`나` : cfg('name_' + w) || USER[w]);
/** 처음에는 혼자 쓴다. 상대가 들어왔거나 둘의 내역이 있으면 함께/따로를 나눈다. */
let pair = null; // 내역 하나마다 전체를 다시 훑지 않게 한 번 그리는 동안 기억한다
const duo = () => {
  if (pair === null) { pair = me() === 'b' || !!local.partner || live('tx').some((t) => t.who !== 'a'); queueMicrotask(() => { pair = null; }); }
  return pair;
};
const whos = () => ['both', me(), other()].map((w) => [w, whoName(w)]);
const BASIC = { food: '장보기', out: '외식', shop: '쇼핑', car: '교통', home: '집', life: '생활', inpay: '월급', inside: '부수입', ingift: '용돈', inback: '환급' };
/** 이름을 바꾸지 않은 기본 카테고리는 고른 언어로 보여 준다. */
const catLabel = (c) => (BASIC[c.id] === c.name ? tr(c.name) : c.name);
const catName = (t) => (docs.has(t.cat) ? catLabel(docs.get(t.cat).doc) : t.type === 'in' ? T`수입` : T`미분류`);
/** 결제인지 애매해서 서버가 묻는 글. 받은 폰에서만 보인다. */
const asks = () => live('ask').filter((d) => !d.say && d.by === me());
const newest = (a, b) => (a.date + (a.time || '') < b.date + (b.time || '') ? 1 : -1);

const HINTS = {
  food: /마트|장보기|한남|한아름|h-?mart|hannam|costco|코스트코|save.?on|safeway|superstore|walmart|월마트|t&t/i,
  out: /점심|저녁|아침|브런치|외식|커피|카페|식당|치킨|피자|스시|라멘|starbucks|스타벅스|tim hortons|팀홀튼|배달|uber ?eats|doordash/i,
  car: /주유|기름|주차|버스|택시|우버|esso|shell|petro|chevron|parking|compass/i,
  shop: /옷|신발|선물|아마존|amazon|이케아|ikea|유니클로|uniqlo|winners/i,
  home: /월세|렌트|모기지|전기|수도|가스|인터넷|통신|보험|hydro|fortis|telus|rogers|shaw/i,
  life: /약국|약|병원|치과|미용|샤퍼스|shoppers|london drugs|런던드럭/i,
  inpay: /월급|급여|급료|payroll|salary|paycheck/i,
  inback: /환급|환불|캐시백|refund|cash ?back|tax/i,
  inside: /부업|부수입|알바|중고|판매|freelance|marketplace/i,
  ingift: /용돈|선물|축의|gift/i,
};
const sameCat = (name, dir, but) => cats(dir).some((c) => c.id !== but && catLabel(c).toLowerCase() === name.toLowerCase());
const liveCat = (id) => { const d = docs.get(id)?.doc; return d?.kind === 'cat' && !d.deleted; };
/** 가게 자리에 카드나 은행, 지갑 이름이 온 것. 가게를 기억하는 데 쓰지 않는다. */
const cardish = (v) => /^(cibc|td|rbc|bmo|scotia(bank)?|tangerine|simplii|amex|wallet|지갑|apple pay)( |$)|(visa|mastercard|amex|american express|debit|카드|은행|banking)$/i.test((v || '').replace(/[^\p{L}]+/gu, ' ').trim());
/** 낱자로 푼다. '샤ㅍ'이나 '샾'까지만 쳐도 '샤퍼스'를 찾는다. */
const TAIL = 'ᄀ ᄁ ᄀᄉ ᄂ ᄂᄌ ᄂᄒ ᄃ ᄅ ᄅᄀ ᄅᄆ ᄅᄇ ᄅᄉ ᄅᄐ ᄅᄑ ᄅᄒ ᄆ ᄇ ᄇᄉ ᄉ ᄊ ᄋ ᄌ ᄎ ᄏ ᄐ ᄑ ᄒ'.split(' ');
const jamo = (v) => v.toLowerCase().normalize('NFKD').replace(/[\u11a8-\u11c2]/g, (c) => TAIL[c.charCodeAt(0) - 0x11a8]).replace(/\s+/g, '');
/** 전에 적은 이름을 자주 쓴 순서로 모은다. 요즘 쓴 것은 세 배로 친다. */
function usedNames(type) {
  const all = new Map(), since = addMonths(today().slice(0, 7), -6);
  for (const t of txs()) {
    if (t.type !== type || t.pend || !t.memo) continue;
    const x = all.get(t.memo) || { memo: t.memo, n: 0, keys: new Set([jamo(t.memo)]) };
    x.n += t.date >= since ? 3 : 1;
    if (t.raw && !cardish(t.raw)) x.keys.add(jamo(t.raw));
    all.set(t.memo, x);
  }
  return [...all.values()].sort((a, b) => b.n - a.n);
}
/** 전에 적은 비슷한 내역을 먼저 보고, 없으면 낱말로 카테고리를 추천한다. */
function suggest(memo, type = 'out') {
  const q = memo.trim().toLowerCase();
  if (q.length < 2) return '';
  const past = txs().filter((t) => t.type === type && !t.pend && liveCat(t.cat)).sort((a, b) => b.updated - a.updated);
  const names = (t) => [t.memo, cardish(t.raw) ? '' : t.raw].filter(Boolean).map((v) => v.toLowerCase());
  const same = past.find((t) => names(t).includes(q)) || past.find((t) => names(t).some((n) => n.length > 1 && (n.includes(q) || q.includes(n))));
  return same ? same.cat : Object.keys(HINTS).find((k) => cats(type).some((c) => c.id === k) && HINTS[k].test(q)) || '';
}

/** 확인할 결제에 미리 골라 둘 카테고리 */
const likely = (t) => [t.cat, t.hint, suggest(t.memo, t.type)].find((id) => id && liveCat(id)) || '';

const phone = (t) => (t.by === me() ? T`내 폰` : T`${whoName(t.by)} 폰`);
/** 고정 지출은 주말이나 은행 때문에 실제 결제일이 밀리니 앞뒤 사흘까지 같은 결제로 의심한다. */
const near = (a, b) => a.date === b.date || (!a.rule !== !b.rule && Math.abs(Date.parse(a.date) - Date.parse(b.date)) <= 3 * 86400000);
/** 두 폰에 함께 뜬 결제처럼 같은 날 같은 금액이 또 있으면 그 내역을 준다. 짝마다 나중 것 하나만 물어본다. */
function twin(t) {
  const order = (d) => (d.time || '') + d.id, said = (a, b) => (a.apart || '').split(',').includes(b.id);
  return txs().find((u) => u.id !== t.id && near(u, t) && u.amt === t.amt && u.cur === t.cur && u.type === t.type && (!u.pend || order(u) < order(t)) && !said(t, u) && !said(u, t));
}

/* ---------- 고정 지출 ---------- */
// 규칙(kind: rule) 하나가 달마다 내역 하나를 만든다. id가 '규칙-달'이라 두 폰과 서버가 함께 만들어도 하나고, 지운 달은 다시 생기지 않는다.
const dayIn = (m, day) => { const [y, k] = m.split('-').map(Number); return m + '-' + two(Math.min(day, new Date(y, k, 0).getDate())); };
/** 이 내역을 만드는, 아직 켜져 있는 규칙 */
const ruleOf = (t) => { const d = docs.get(t.rule || t.id.slice(0, -8))?.doc; return d?.kind === 'rule' && !d.deleted ? d : null; };
/** 다음에 저절로 들어갈 날 */
function upcoming(r) {
  let m = r.from;
  while (docs.has(r.id + '-' + m)) m = addMonths(m, 1);
  return dayIn(m, r.day);
}
/** 지난 달은 건드리지 않고 after 다음에 처음 오는 달부터 시작한다. */
const firstMonth = (day, after) => { const m = after.slice(0, 7); return dayIn(m, day) > after ? m : addMonths(m, 1); };
/** 그날이 된 고정 지출을 넣는다. 앱을 한동안 열지 않았으면 빠진 달도 채운다. 시각은 규칙의 것이라 사람이 고치거나 지운 쪽이 늘 이긴다. */
function monthly() {
  const recs = [], m0 = main(), paid = live('tx').filter((t) => !t.rule);
  live('rule').forEach((r) => {
    for (let m = r.from; dayIn(m, r.day) <= today(); m = addMonths(m, 1)) {
      const id = r.id + '-' + m, same = r.cur === m0;
      const date = dayIn(m, r.day);
      // 이미 확인한 결제와 겹치면 확인 전으로 넣어 중복인지 묻는다.
      const pend = paid.some((t) => !t.pend && t.amt === r.amt && t.cur === r.cur && t.type === r.type && near(t, { date, rule: r.id }));
      if (!docs.has(id)) recs.push({ doc: { id, kind: 'tx', updated: r.updated, rule: r.id, date, time: '', type: r.type, amt: r.amt, cur: r.cur, cents: same ? r.amt : 0, base: same ? m0 : '', cat: r.cat, memo: r.memo, who: r.who, by: r.by, pend, src: '매달' }, dirty: 1 });
    }
  });
  if (!recs.length) return;
  recs.forEach((x) => docs.set(x.doc.id, x));
  keep(recs).catch(() => {});
  draw();
}

const BASE_ICON = { food: 'shopping-cart', out: 'utensils', shop: 'shopping-bag', car: 'car', home: 'house', life: 'heart-pulse', inpay: 'wallet', inside: 'store', ingift: 'gift', inback: 'undo-2', in: 'circle-arrow-down', left: 'chevron-left', right: 'chevron-right' };
// 아이콘을 고르지 않은 카테고리는 이름으로 짐작한다.
const NAME_ICON = [
  [/여행|항공|travel|trip|flight/i, 'plane'], [/커피|카페|coffee|cafe/i, 'coffee'], [/술|맥주|beer|bar\b/i, 'beer'], [/간식|디저트|dessert|snack/i, 'cake'], [/옷|의류|패션|cloth/i, 'shirt'], [/미용|머리|hair/i, 'scissors'], [/화장|뷰티|beauty/i, 'sparkles'],
  [/주유|기름|gas\b|fuel/i, 'fuel'], [/버스|지하철|대중교통|transit/i, 'bus'], [/통신|휴대폰|핸드폰|phone|mobile/i, 'smartphone'], [/공과금|전기|수도|utilit/i, 'lightbulb'], [/보험|insurance/i, 'shield'], [/세금|tax/i, 'landmark'], [/병원|의료|약|medical|health/i, 'pill'],
  [/운동|헬스|gym|fitness|sport/i, 'dumbbell'], [/아이|육아|아기|baby|kids?/i, 'baby'], [/강아지|반려|펫|pet|dog/i, 'dog'], [/고양이|cat\b/i, 'cat'], [/교육|학원|학교|school|education/i, 'graduation-cap'], [/책|도서|book/i, 'book-open'], [/영화|문화|movie/i, 'film'], [/취미|게임|hobby|game/i, 'gamepad-2'],
  [/선물|경조사|gift/i, 'gift'], [/데이트|date/i, 'heart'], [/헌금|교회|church|donat/i, 'church'], [/저축|적금|saving/i, 'piggy-bank'], [/투자|주식|invest|stock/i, 'trending-up'], [/가구|furniture/i, 'sofa'], [/마트|식료|grocer/i, 'shopping-basket'],
];
/** 카테고리 id나 아이콘 이름으로 그림을 준다. 상대 폰에서 온 이름은 목록에 있을 때만 쓴다. */
const iconOf = (k) => {
  const c = docs.get(k)?.doc, own = (n) => (Object.hasOwn(ICONS, n || '') ? n : '');
  return own(c?.icon) || own(BASE_ICON[k]) || own(k) || (c?.kind === 'cat' && NAME_ICON.find(([re]) => re.test(c.name))?.[1]) || 'tag';
};
const icon = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[iconOf(k)]}</svg>`;

/* ---------- 화면 ---------- */
const ui = { colors: false, dir: 'out', catdir: 'out', naming: '', picked: '', askAddr: false, step: '', auto: false, sub: '', room: 0, how: 'tap', tab: 'home', month: today().slice(0, 7), day: today(), find: '', scope: 'month', kind: 'any', by: 'all', shop: '', who: 'all', span: 'month', open: null, list: false, pie: false };

/** 두 사람을 두 동그라미로 나타낸다. 함께 쓴 돈은 겹친 동그라미, 따로 쓴 돈은 그 사람 색 하나다. */
const side = (w) => (w === 'both' ? w : w === me() ? 'a' : 'b'); // 내 색은 늘 고른 색, 배우자는 짝이 되는 색
const mark = (w) => (['both', 'a', 'b'].includes(w) ? `<span class="who ${side(w)}" aria-hidden="true"><i></i><i></i></span>` : '');
const seg = (act, now, opts, more = '') => `<div class="seg">${opts.map(([v, n]) => `<button data-act="${act}" ${more} data-v="${esc(v)}" aria-pressed="${v === now}">${mark(v)}${esc(n)}</button>`).join('')}</div>`;
/** 메인 단위로 바꾼 금액. 환율을 한 번도 못 받았으면 낸 그대로 보여 준다. */
const price = (t) => (t.cents ? (t.base ? '' : '≈') + money(t.cents) : money(t.amt, t.cur));
const foreign = (t) => (t.cur === main() ? '' : t.cents ? money(t.amt, t.cur) : T`환율 대기`);
/** 저절로 확인된 결제. 이레 동안만 표시하고, 고치면 바로 없어진다. */
const fresh = (t) => t.auto && Date.parse(today()) - Date.parse(t.date) < 7 * 86400000;
const item = (t, showDate) => `<button class="item" data-act="edit" data-v="${esc(t.id)}"><span class="disc">${icon(t.cat || (t.type === 'in' ? 'in' : ''))}</span>
  <span class="grow"><strong>${esc(t.memo || catName(t))}</strong><span class="soft sub">${duo() ? mark(t.who) : ''}${esc([showDate ? t.date.slice(showDate === 'year' ? 5 : 0).replaceAll('-', '/') : '', t.memo ? catName(t) : '', duo() ? whoName(t.who) : '', foreign(t), ruleOf(t) ? T`매달` : '', docs.get(t.id).dirty && local.conn ? T`동기화 대기` : ''].filter(Boolean).join(', '))}${t.pend ? `<em>${H`확인 전`}</em>` : fresh(t) ? `<em>${H`자동`}</em>` : ''}</span></span>
  <span class="num amount ${t.type === 'in' ? 'in' : ''}">${t.type === 'in' ? '+' : ''}${price(t)}</span></button>`;

const backupLine = () => T`백업 ${when(new Date(local.backup.at), { year: 'numeric', month: 'long', day: 'numeric' })}`;

const yearName = (y) => when(new Date(y + '-06-15T12:00'), { year: 'numeric' });
const stepper = (year) => `<div class="step" style="margin-top:18px"><button data-act="month" data-v="${year ? -12 : -1}" aria-label="${H`이전`}">${icon('left')}</button><button class="name" data-act="month" data-v="0">${esc(year ? yearName(ui.month.slice(0, 4)) : monthName(ui.month))}</button><button data-act="month" data-v="${year ? 12 : 1}" aria-label="${H`다음`}">${icon('right')}</button></div>`;
/** 한 카테고리의 내역을 가게별로 묶는다. 한 번뿐인 가게는 내역 그대로 보인다. */
function byShop(rows) {
  const all = new Map();
  rows.forEach((t) => { const k = (t.memo || '').trim().toLowerCase(); all.set(k, [...(all.get(k) || []), t]); });
  return [...all].map(([k, l]) => [k, l, total(l)]).sort((a, b) => b[2] - a[2]).map(([k, l, sum]) => (l.length === 1 ? item(l[0], 'year') : `<button class="item shop" data-act="shop" data-v="${esc(k || '-')}" aria-expanded="${ui.shop === (k || '-')}"><span class="disc">${icon(l[0].cat)}</span>
    <span class="grow"><strong>${esc(l[0].memo.trim() || T`이름?`)}</strong><span class="soft sub">${H`${l.length}건`}</span></span><span class="num amount">${money(sum)}</span>${icon('right')}</button>${ui.shop === (k || '-') ? `<div class="drill">${l.map((t) => item(t, 'year')).join('')}</div>` : ''}`)).join('');
}
/** 통계의 검색 결과. 한 달과 일 년은 화살표로 옮겨 가며 찾는다. */
function finds() {
  const plain = (v) => v.toLowerCase().replace(/[,$₩]/g, ''), words = plain(ui.find).trim().split(/\s+/);
  const at = { month: ui.month, year: ui.month.slice(0, 4), all: '' }[ui.scope];
  const every = txs().filter((t) => { if ((ui.kind !== 'any' && t.type !== ui.kind) || (duo() && ui.by !== 'all' && t.who !== ui.by)) return false; const text = plain([t.type === 'in' ? T`번 돈` : T`쓴 돈`, t.memo, t.raw, catName(t), whoName(t.who), t.date, (t.cents / 100).toFixed(2), t.amt / 100, t.cur].join(' ')); return words.every((w) => text.includes(w)); }).sort(newest), hits = every.filter((t) => t.date.startsWith(at));
  return `<div class="filters">${seg('scope', ui.scope, [['all', T`전체`], ['year', T`일 년`], ['month', T`한 달`]])}${seg('kind', ui.kind, [['any', T`전체`], ['out', T`쓴 돈`], ['in', T`번 돈`]])}${duo() ? seg('by', ui.by, [['all', T`전체`], ...['a', 'b'].map((w) => [w, whoName(w)])]) : ''}${at ? stepper(ui.scope === 'year') : ''}</div>${hits.length || !every.length ? found(hits) : `<p class="soft">${esc(at.length === 4 ? yearName(at) : monthName(at))}: ${H`${0}건`}</p><h2 class="wider">${H`전체`}</h2>${found(every)}`}`;
}
const spend = (list) => { const s = {}; list.forEach((t) => { (s[t.date] = s[t.date] || { in: 0, out: 0 })[t.type] += worth(t); }); return s; };
const dayCell = (date, s = { in: 0, out: 0 }) => `<button data-act="day" data-v="${date}" aria-pressed="${date === ui.day}" class="${new Date(date + 'T12:00').getDay() ? '' : 'sun'} ${date === today() ? 'now' : ''}" aria-label="${esc(dayName(date))}"><b>${Number(date.slice(8))}</b>${s.out ? `<small class="num">${brief(s.out)}</small>` : ''}${s.in ? `<small class="num in">+${brief(s.in)}</small>` : ''}</button>`;
const VIEWS = {
  home() {
    const all = txs(), mo = all.filter((t) => t.date.startsWith(ui.month));
    const out = total(mo.filter((t) => t.type === 'out')), inc = total(mo.filter((t) => t.type === 'in'));
    const pend = all.filter((t) => t.pend).length + asks().length;
    const [y, m] = ui.month.split('-').map(Number);
    const sums = spend(mo);
    let cells = [1, 2, 3, 4, 5, 6, 7].map((d) => `<span>${esc(when(new Date(2026, 1, d), { weekday: 'narrow' }))}</span>`).join('') + '<span></span>'.repeat(new Date(y, m - 1, 1).getDay());
    for (let d = 1; d <= new Date(y, m, 0).getDate(); d++) {
      const date = ui.month + '-' + two(d);
      cells += dayCell(date, sums[date]);
    }
    const day = all.filter((t) => t.date === ui.day).sort(newest);
    const byDay = {};
    [...mo].sort(newest).forEach((t) => { (byDay[t.date] = byDay[t.date] || []).push(t); });
    const monthList = Object.entries(byDay).map(([d, a]) => `<div class="row date"><strong>${esc(dayName(d))}</strong><span class="num soft">${money(total(a.filter((t) => t.type === 'out')))}</span></div>${a.map((t) => item(t)).join('')}`).join('') || `<p class="soft">${H`내역 없음`}</p>`;
    const part = whos().map(([w, n]) => [w, n, total(mo.filter((t) => t.type === 'out' && t.who === w))]);
    return `<div class="head"><h1 class="step"><button data-act="month" data-v="-1" aria-label="${H`지난달`}">${icon('left')}</button><button class="name" data-act="month" data-v="0">${esc(monthName(ui.month))}</button><button data-act="month" data-v="1" aria-label="${H`다음 달`}">${icon('right')}</button></h1>
      <div class="soft" style="margin-top:6px">${H`쓴 돈`}</div>
      <div class="big num"><span ${fit(money(out), 44, 330)}>${money(out)}</span></div>
      <p class="soft num">${H`번 돈`} <b class="in">${money(inc)}</b> &nbsp; ${H`남은 돈`} <b>${money(inc - out)}</b></p>
      ${duo() ? `<div class="shares">${part.map(([w, n, v]) => `<button data-act="share" data-v="${w}"><span class="soft sub">${mark(w)}${esc(n)}</span><b class="num" ${fit(money(v), 16, 102)}>${money(v)}</b></button>`).join('')}</div>` : ''}</div>
      ${local.later || setUp() ? '' : `<button class="due" data-act="start"><span class="grow">${H`처음 설정`}</span><span class="soft">${done().length}/${STEPS.length}</span>${icon('right')}</button>`}
      ${pend ? `<button class="due" data-act="tab" data-v="review"><b>${pend}</b><span class="grow">${H`확인할 결제`}</span>${icon('right')}</button>` : ''}
      <div style="padding:0 20px">${seg('list', ui.list ? '1' : '', [['', T`달력`], ['1', T`한 달 내역`]])}</div>
      ${ui.list ? '' : `<div class="cal">${cells}</div>`}
      <div class="list" ${ui.room && !ui.list ? `style="min-height:${ui.room}px"` : ''}>${ui.list ? monthList : `<div class="row date"><strong>${esc(dayName(ui.day))}</strong><span class="num soft">${money(total(day.filter((t) => t.type === 'out')))}</span></div>${day.map((t) => item(t)).join('') || `<p class="soft">${H`내역 없음`}</p>`}`}</div>`;
  },

  review() {
    const pend = txs().filter((t) => t.pend).sort(newest);
    const spent = txs().filter((t) => t.type === 'out' && t.date === today() && !(t.pend && twin(t)));
    const since = ymd(new Date(Date.now() - 86400000)), autos = txs().filter((t) => t.auto && t.date >= since).sort(newest); // 오늘과 어제
    const ready = pend.filter((t) => likely(t) && !twin(t));
    return `<div class="page"><h1>${H`확인`}</h1><p class="soft">${H`오늘 쓴 돈 ${money(total(spent))}, ${spent.length}건`}</p>
      ${ready.length > 1 ? `<button class="btn wide all" data-act="okall">${H`${ready.length}건 모두 확인`}</button>` : ''}
      ${asks().sort(newest).map((d) => `<div class="card ask"><strong>${H`결제?`}</strong>
        <div class="price num ${d.type === 'in' ? 'in' : ''}">${d.type === 'in' ? '+' : ''}${price(d)}</div>
        <div class="soft">${esc([d.date.slice(5).replace('-', '/') + ' ' + (d.time || ''), d.app].join(', '))}</div><p class="said">${esc(d.text)}</p>
        <div class="btns"><button class="btn line grow" data-act="notpay" data-v="${esc(d.id)}">${H`아님`}</button><button class="btn grow" data-act="ispay" data-v="${esc(d.id)}">${H`맞음`}</button></div></div>`).join('')}
      ${pend.map((t) => { const ok = ready.includes(t), same = twin(t); return `<div class="card"><div class="row top">${t.memo ? `<strong>${esc(t.memo)}</strong>` : `<button class="noname" data-act="edit" data-v="${esc(t.id)}">${H`이름?`}</button>`}${same ? '' : `<button class="soft" data-act="drop" data-v="${esc(t.id)}">${H`삭제`}</button>`}</div>
        <div class="price num ${t.type === 'in' ? 'in' : ''}">${t.type === 'in' ? '+' : ''}${price(t)}</div>
        <div class="soft">${esc([t.date.slice(5).replace('-', '/') + ' ' + (t.time || ''), duo() ? phone(t) : '', t.src, foreign(t)].filter(Boolean).join(', '))}</div>
        ${same ? `<div class="same"><strong>${H`중복 의심`}</strong><div class="soft">${esc([same.memo, same.time, same.rule ? T`매달` : same.src ? phone(same) : T`직접 입력`].filter(Boolean).join(', '))}</div>
          <div class="btns"><button class="btn grow" data-act="merge" data-v="${esc(t.id)}">${H`삭제`}</button><button class="btn line grow" data-act="apart" data-v="${esc(t.id)}">${H`유지`}</button></div></div></div>` : `
        <div class="chips" data-key="${esc(t.id)}">${cats(t.type).map((c) => `<button data-act="cat" data-id="${esc(t.id)}" data-v="${esc(c.id)}" aria-pressed="${c.id === likely(t)}">${icon(c.id)}${esc(catLabel(c))}${c.id === (t.hint || suggest(t.memo, t.type)) ? `<em>${H`추천`}</em>` : ''}</button>`).join('')}</div>
        ${duo() ? seg('who', t.who, whos(), `data-id="${esc(t.id)}"`) : ''}
        <div class="btns"><button class="btn line" data-act="edit" data-v="${esc(t.id)}">${H`수정`}</button><button class="btn grow" data-act="ok" data-v="${esc(t.id)}" ${ok ? '' : 'disabled'}>${ok ? H`완료` : H`카테고리 선택`}</button></div></div>`}`; }).join('')
        || (asks().length ? '' : `<div class="done">${mark('both')}<strong>${H`완료`}</strong></div>`)}
      ${autos.length ? `<h2>${H`자동 확인`}</h2><p class="soft">${H`${autos.length}건`}, ${money(total(autos))}</p>${autos.map((t) => item(t, 'year')).join('')}` : ''}
</div>`;
  },

  stats() {
    const top = `<div class="page"><h1 class="sr">${H`통계`}</h1><div class="findbar"><input id="find" class="field" type="search" placeholder="${H`검색`}" aria-label="${H`내역 검색`}" value="${esc(ui.find)}"></div><div id="found">`;
    if (ui.find.trim()) return `${top}${finds()}</div></div>`;
    const year = ui.span === 'year', at = year ? ui.month.slice(0, 4) : ui.month;
    const prev = year ? String(at - 1) : addMonths(at, -1);
    const all = txs().filter((t) => !duo() || ui.who === 'all' || t.who === ui.who), IN = ui.dir === 'in', out = all.filter((t) => t.type === ui.dir);
    const cur = out.filter((t) => t.date.startsWith(at)), sum = total(cur);
    // 아직 안 끝난 달과 해는 지난번 같은 날짜까지와 비교한다.
    const partly = today().startsWith(at), before = total(out.filter((t) => t.date.startsWith(prev) && (!partly || t.date.slice(prev.length) <= today().slice(at.length))));
    const groups = {};
    cur.forEach((t) => { (groups[catName(t)] = groups[catName(t)] || []).push(t); });
    const bars = Object.entries(groups).map(([n, a]) => [n, total(a), a.sort(newest)]).sort((a, b) => b[1] - a[1]);
    // 처음 적은 때부터 지금까지를 모두 그리고 옆으로 밀어서 본다. 적은 것이 없어도 여섯 칸은 채운다.
    const cut = (d) => d.slice(0, at.length), step = (p, n) => (year ? String(p - -n) : addMonths(p, n));
    const kept = all.map((t) => cut(t.date)).sort(), now = cut(today()), last = [at, now, kept.at(-1) || now].sort().pop();
    const first = [at, step(last, -5), kept[0] || at].sort()[0], sums = {};
    all.filter((t) => !ui.open || (t.type === ui.dir && catName(t) === ui.open)).forEach((t) => { const p = sums[cut(t.date)] = sums[cut(t.date)] || { in: 0, out: 0 }; p[t.type] += worth(t); });
    const months = [];
    for (let p = first; p <= last; p = step(p, 1)) if (!year || sums[p] || p === at || p === now) months.push([p, sums[p]?.in || 0, sums[p]?.out || 0]);
    const spanName = (p) => (year ? yearName(p) : monthName(p));
    // 색은 순위가 아니라 카테고리에 붙어서, 달을 옮겨도 같은 카테고리는 같은 색이다.
    const slot = (n) => { const i = cats(ui.dir).findIndex((c) => catLabel(c) === n); return i >= 0 && i < Theme.COLORS ? i + 1 : 0; };
    const color = (n) => (slot(n) ? `var(--c${slot(n)})` : 'var(--c0)');
    let turn = 0;
    const pie = bars.length === 1 ? `<circle cx="100" cy="100" r="98" fill="${color(bars[0][0])}" data-act="open" data-v="${esc(bars[0][0])}"/>`
      : [...bars].sort((x, y) => (slot(x[0]) || 99) - (slot(y[0]) || 99)).map(([n, v]) => {
        const at2 = (f) => { const r = f * 2 * Math.PI, R = ui.open === n ? 99 : 92; return (100 + R * Math.sin(r)).toFixed(2) + ' ' + (100 - R * Math.cos(r)).toFixed(2); };
        const R = ui.open === n ? 99 : 92, from = turn;
        turn += v / sum;
        return `<path d="M100 100L${at2(from)}A${R} ${R} 0 ${v / sum > .5 ? 1 : 0} 1 ${at2(turn)}Z" fill="${color(n)}" data-act="open" data-v="${esc(n)}"/>`;
      }).join('');
    const peak = Math.max(1, ...months.flatMap((m) => [m[1], m[2]]));
    return `${top}<div class="pair">${seg('dir', ui.dir, [['out', T`쓴 돈`], ['in', T`번 돈`]])}${seg('span', ui.span, [['month', T`한 달`], ['year', T`일 년`]])}</div>${duo() ? seg('filter', ui.who, [['all', T`전체`], ...whos()]) : ''}
      ${stepper(year)}
      <div class="big num"><span ${fit(money(sum), 44, 330)}>${money(sum)}</span></div>
      <p class="soft">${before ? compare(year, sum - before, partly) + ' ' : ''}${bars.length ? '' : H`내역 없음`}</p>
      ${bars.length ? seg('chart', ui.pie ? '1' : '', [['', T`막대`], ['1', T`파이`]]) : ''}
      ${ui.pie && bars.length ? `<svg class="pie" viewBox="0 0 200 200" role="img" aria-label="${H`카테고리별 비율`}">${pie}<circle class="hole" cx="100" cy="100" r="54"/><text x="100" y="94">${esc(ui.open && groups[ui.open] ? ui.open : T`1위`)}</text><text class="pct" x="100" y="117">${esc(ui.open && groups[ui.open] ? Math.round(total(groups[ui.open]) / sum * 100) + '%' : bars[0][0])}</text></svg>` : ''}
      ${bars.map(([n, v, rows]) => `<button class="catbar" data-act="open" data-v="${esc(n)}" aria-expanded="${ui.open === n}"><span class="row"><span><i class="key" style="background:${color(n)}"></i>${esc(n)}</span><span class="num">${money(v)} <span class="soft">${Math.round(v / sum * 100)}%</span></span></span>${ui.pie ? '' : `<i style="width:${Math.max(2, v / bars[0][1] * 100)}%;background:${color(n)}"></i>`}</button>
        ${ui.open === n ? `<div class="drill">${byShop(rows)}</div>` : ''}`).join('')}
      <h2>${ui.open ? esc(ui.open) + ', ' : ''}${year ? H`연도별` : H`월별`}</h2>
      <p class="soft">${ui.open && !IN ? '' : `<i class="key" style="background:var(--in)"></i>${H`번 돈`} &nbsp; `}${ui.open && IN ? '' : `<i class="key" style="background:var(--edge)"></i>${H`쓴 돈`} &nbsp; `}</p>
      <div class="months" data-key="${ui.span}">${months.map(([m, a, b], i) => `<button data-act="goto" data-v="${m}" aria-pressed="${m === at}" aria-label="${H`${spanName(m)}, 번 돈 ${money(a)}, 쓴 돈 ${money(b)}`}"><span class="cols">${ui.open && !IN ? '' : `<i style="height:${a / peak * 100}%;background:var(--in)"></i>`}${ui.open && IN ? '' : `<i style="height:${b / peak * 100}%;background:var(--edge)"></i>`}</span>${year ? m : `<small>${!i || m.endsWith('-01') ? m.slice(0, 4) : ''}</small>${esc(shortMonth(m))}`}<br><span class="soft num" style="font-size:12px">${brief(ui.open ? (IN ? a : b) : a - b)}</span></button>`).join('')}</div>
      <p class="soft">${ui.open ? H`아래 숫자: 합계` : H`아래 숫자: 남은 돈`}</p></div></div>`;
  },

  /** 첫 화면에는 이름과 지금 값만 한 줄씩 두고, 바꾸는 것은 눌러서 들어간 화면(SETS)에 둔다. */
  set() {
    const on = local.conn && !cutOff, fixed = live('rule').length, sub = SETS[ui.sub];
    if (sub && sub.when()) return `<div class="page"><div class="step back"><button data-act="sub" data-v="" aria-label="${H`설정`}">${icon('left')}</button><h1>${esc(sub.name())}</h1></div>${sub.html()}</div>`;
    const row = (act, v, name, now = '') => `<button class="row wide" data-act="${act}" data-v="${v}"><span class="grow">${name}</span>${now && `<span class="soft now">${now}</span>`}${icon('right')}</button>`;
    const to = (k, now) => (SETS[k].when() ? row('sub', k, esc(SETS[k].name()), now) : '');
    const card = (...l) => (l.some(Boolean) ? `<div class="card rows">${l.join('')}</div>` : '');
    return `<div class="page"><h1>${H`설정`}</h1>
      ${on ? '' : `<div class="card"><p class="soft">${cutOff ? H`연결 끊김` : H`연결 전, 이 폰에만 저장`}</p>${joinForm()}</div>`}
      ${card(setUp() ? '' : row('start', '', H`처음 설정`, `${done().length}/${STEPS.length}`), to('drive', oldServer ? `<span style="color:var(--warn)">${H`서버 코드 업데이트 필요`}</span>` : esc(syncLine())), to('phones'), NATIVE ? row('alerts', '', H`알림 연결`) : setUp() && !ANDROID ? row('auto', '', H`결제 자동 입력`) : '')}
      ${card(to('cats'), to('fixed', H`${fixed}건`), to('money', esc(curs().join(', '))), to('names', esc([me(), other()].map(whoName).join(', '))))}
      ${card(to('look', esc(lang().name)), canLock && (local.conn || local.lock) ? `<label class="row switch"><span class="grow">${H`앱 잠금`}<span class="soft sub">${H`Face ID나 폰 암호, 이 폰에만`}</span></span><input type="checkbox" role="switch" id="applock" ${local.lock ? 'checked' : ''}></label>` : '', row('importnew', '', H`파일 가져오기`))}
      ${local.conn && !on ? leaveBtn() : ''}</div>`;
  },
};

/* ---------- 설정 안쪽 화면 ---------- */
const linked = () => !!local.conn && !cutOff;
const syncLine = () => { const n = [...docs.values()].filter((r) => r.dirty).length; return syncError || (n ? T`동기화 대기 ${n}건` : local.last ? T`동기화 ${when(new Date(local.last), { hour: 'numeric', minute: '2-digit' })}` : ''); };
const leaveBtn = () => `<button class="soft leave" data-act="leave">${H`연결 끊기`}</button>`;
const SETS = {
  drive: { name: () => T`구글 드라이브`, when: linked, html: () => `<div class="card"><strong>${esc(syncLine())}</strong>${oldServer ? `<p style="color:var(--warn)">${H`서버 코드 업데이트 필요`}</p>` : ''}${local.backup ? `<p class="soft">${me() === 'a' && /^https:\/\/docs\.google\.com\//.test(local.backup.url) ? `<a href="${esc(local.backup.url)}" target="_blank" rel="noopener">${esc(backupLine())}</a>` : esc(backupLine())}</p>` : ''}<div class="btns"><button class="btn line grow" data-act="sync">${H`동기화`}</button>${/^https:\/\/docs\.google\.com\//.test(local.sheet) && me() === 'a' ? `<a class="btn grow" href="${esc(local.sheet)}" target="_blank" rel="noopener">${H`시트 열기`}</a>` : ''}</div></div>` },
  phones: { name: () => T`폰 연결`, when: linked, html: () => `<div class="card">${invite ? `<strong>${invite.mine ? H`내 새 폰` : duo() ? H`상대 폰` : H`사용자 추가`}</strong>${inviteCard()}` : `<div class="btns" style="margin-top:0"><button class="btn line grow" data-act="invite">${duo() ? H`상대 폰` : H`사용자 추가`}</button><button class="btn line grow" data-act="invite" data-v="mine">${H`내 새 폰`}</button></div>${local.partner ? `<p class="soft" style="margin-top:10px">${H`상대 폰을 다시 연결하면 이전 폰은 끊김`}</p>` : ''}`}</div>${leaveBtn()}` },
  cats: { name: () => T`카테고리`, when: () => true, html: () => `${seg('catdir', ui.catdir, [['out', T`쓴 돈`], ['in', T`번 돈`]])}<div class="card rows">${cats(ui.catdir).map((c) => `<div class="row cat" data-row="${esc(c.id)}"><button class="disc" data-act="pickicon" data-v="${esc(c.id)}" aria-label="${H`${catLabel(c)} 아이콘`}">${icon(c.id)}</button>${ui.naming === c.id ? `<input class="plain" data-cat="${esc(c.id)}" value="${esc(catLabel(c))}" maxlength="30" aria-label="${H`카테고리 이름`}">` : `<button class="plain" data-act="catname" data-v="${esc(c.id)}">${esc(catLabel(c))}</button>`}<button class="sq grip" data-grip="${esc(c.id)}" aria-label="${H`${catLabel(c)} 순서`}">${icon('grip-vertical')}</button><button class="sq" data-act="catdel" data-v="${esc(c.id)}" aria-label="${H`${catLabel(c)} 삭제`}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg></button></div>`).join('')}
      <div class="btns"><input id="newcat" class="field" placeholder="${H`새 카테고리`}" aria-label="${H`새 카테고리`}" maxlength="30"><button class="btn" data-act="catadd">${H`추가`}</button></div></div>` },
  fixed: { name: () => T`고정`, when: () => live('rule').length > 0, html: () => { const fixed = live('rule').sort((a, b) => a.day - b.day); return `<div class="card rows">${fixed.map((r) => `<button class="row wide" data-act="rule" data-v="${esc(r.id)}"><span class="grow">${esc(r.memo || catName(r))}<span class="soft sub">${esc([T`매달 ${r.day}일`, duo() ? whoName(r.who) : ''].filter(Boolean).join(', '))}</span></span><span class="num ${r.type === 'in' ? 'in' : ''}">${r.type === 'in' ? '+' : ''}${money(r.amt, r.cur)}</span>${icon('right')}</button>`).join('')}</div>`; } },
  money: { name: () => T`돈 단위`, when: () => true, html: () => `<div class="card rows"><label class="row"><span class="grow">${H`메인`}</span><select id="curmain">${CURS.map((c) => `<option value="${c}" ${c === main() ? 'selected' : ''}>${esc(c + ' ' + curName(c))}</option>`).join('')}</select></label>
      ${curs().slice(1).map((c) => `<div class="row"><span class="grow">${esc(c + ' ' + curName(c))}</span><button class="sq" data-act="curdel" data-v="${c}" aria-label="${H`${curName(c)} 삭제`}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg></button></div>`).join('')}
      <label class="row"><span class="grow">${H`추가`}</span><select id="curadd"><option value="">${H`선택`}</option>${CURS.filter((c) => !curs().includes(c)).map((c) => `<option value="${c}">${esc(c + ' ' + curName(c))}</option>`).join('')}</select></label>
      <p class="soft" style="padding:10px 0">${H`그날 환율로 자동 변환`}</p></div>` },
  names: { name: () => T`두 사람`, when: duo, html: () => `<div class="card rows">${[me(), other()].map((w) => `<label class="row">${mark(w)}<span class="soft">${w === me() ? H`나` : H`상대`}</span><input class="plain" id="name_${w}" data-name="${w}" maxlength="20" placeholder="${USER[w]}" aria-label="${H`이름`}" value="${esc(cfg('name_' + w))}"></label>`).join('')}</div>` },
  look: { name: () => T`화면`, when: () => true, html: () => { const { color, match } = local.theme; return `<div class="card rows"><label class="row"><span class="grow">${H`언어`}</span><select id="lang">${Object.entries(langs()).map(([k, l]) => `<option value="${esc(k)}" ${l === lang() ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></label><button class="row wide" data-act="addlang"><span>${H`언어 추가`}</span>${icon('right')}</button>
      <button class="row wide" data-act="colors" aria-expanded="${ui.colors}"><span class="grow">${H`색`}</span>${mark('both')}${icon('right')}</button>${ui.colors ? `<div class="colors"><div class="row"><input class="color" type="color" id="pickcolor" value="${color}" aria-label="${H`색 고르기`}"><input class="field" id="hex" value="${color.toUpperCase()}" maxlength="7" autocapitalize="characters" autocorrect="off" spellcheck="false" aria-label="${H`색 코드`}"></div>
      <div class="dots">${['#8977ad', '#5b84c4', '#3f9a94', '#7f9a5b', '#d29a4a', '#d5786a', '#c76f97'].map((c) => `<button data-act="color" data-v="${c}" aria-pressed="${c === color}" aria-label="${H`색 ${c}`}" style="background:${c}"></button>`).join('')}</div>
      <div class="seg">${[['comp', H`보색`], ['split', H`은은하게`], ['near', H`비슷하게`]].map(([m, n]) => { const [a, b] = Theme.pair(color, m); return `<button data-act="match" data-v="${m}" aria-pressed="${m === match}"><span class="who both" aria-hidden="true"><i style="background:${a}"></i><i style="background:${b}"></i></span>${n}</button>`; }).join('')}</div>
      <p class="soft" style="margin-top:12px">${H`이 폰에만 적용`}</p></div>` : ''}</div>`; } },
};

/* ---------- 처음 설정 ---------- */
/** 앱의 지금 주소. 주소를 옮기면 여기와 server/Code.gs의 APP을 고친다. 옛 주소로 설치한 폰도 초대에는 이 주소를 적는다. */
const HOME = 'https://dubu-money.github.io/';
const SITE = location.host.endsWith('.netlify.app') ? HOME : location.origin + location.pathname;
const ANDROID = /Android/.test(navigator.userAgent);
/** 안드로이드는 크롬과 홈 화면 앱이 저장소를 같이 써서 연결부터 한다. 단축어로 하는 두 단계는 아이폰에만 있다. */
/** 안드로이드 앱(android/)은 이 화면을 띄우고 알림을 직접 읽는다. window.DubuApp은 앱이 넣어 준다. */
const NATIVE = /DubuApp\//.test(navigator.userAgent) && window.DubuApp;
const alertBtn = () => `<button class="btn wide" data-act="alerts">${H`알림 연결`}</button>`;
const STEPS = NATIVE ? ['sheet', 'partner', 'pay', 'daily'] : ANDROID ? ['sheet', 'partner', 'app'] : ['app', 'sheet', 'partner', 'pay', 'daily'];
/** 사파리로 연 아이폰만 false다. 홈 화면에서 열었거나 컴퓨터면 할 일이 없다. */
const inSafari = () => navigator.standalone === false;
const done = () => STEPS.filter((k) => ({ app: ANDROID ? matchMedia('(display-mode: standalone)').matches : !inSafari(), sheet: local.conn && !cutOff, partner: local.partner || local.solo || me() === 'b', pay: NATIVE ? NATIVE.reading() : local.seen?.ok, daily: NATIVE ? NATIVE.daily() : local.daily })[k]);
/** 하루 정리 말고 다 끝냈거나 '나중에'를 눌렀으면 설정에서 치운다. 사람 추가는 폰 연결에, 단축어는 결제 자동 입력에 따로 있다. */
const setUp = () => !!local.conn && !cutOff && (!!local.later || STEPS.every((k) => k === 'daily' || done().includes(k)));
const lines = (...l) => `<ol class="how">${l.filter(Boolean).map((x) => `<li>${x}</li>`).join('')}</ol>`;
const table = (...l) => `<table class="pairs">${l.map(([k, v]) => `<tr><td><code>${k}</code></td><td>${v}</td></tr>`).join('')}</table>`;
const copyBtn = (v, name) => `<button class="btn line mini" data-act="copy" data-v="${v}">${name}</button>`;
/** 만들어 둔 단축어가 있으면 받기만 하면 된다. 받은 자동화는 꺼진 채로 와서 켜는 단계가 있다. */
const getShortcut = (k) => (links[k] ? lines(copyBtn(k === 'daily' ? 'daily' : 'pay', H`주소 복사`), `<a class="btn line mini" href="${esc(links[k])}">${H`단축어 받기`}</a>`, H`물으면 주소 붙여넣기`, H`단축어를 열고 자동화 켜기`) : '');
const byHand = (k, html) => (links[k] ? `<details><summary>${H`직접 만들기`}</summary>${html}</details>` : html);
VIEWS.start = () => {
  const steps = ui.auto ? ['pay', 'daily'] : STEPS, ok = done(), next = steps.find((k) => !ok.includes(k)), open = ui.step || next;
  const need = `<p class="soft">${H`시트 연결 먼저`}</p>`;
  const body = {
    app: () => ANDROID ? lines(H`브라우저 메뉴 ⋮`, H`홈 화면에 추가`, H`홈 화면의 두부 열기`) : lines(readInvite(location.hash).words && copyBtn('link', H`초대 복사`), H`공유 버튼`, H`홈 화면에 추가`, H`홈 화면의 두부 열기`),
    sheet: () => (local.conn && !cutOff ? `<p class="soft">${H`연결됨`}</p>` : `${joinForm()}${ANDROID && !NATIVE && readInvite(location.hash).words ? copyBtn('link', H`초대 복사`) : ''}
      <details><summary>${H`시트 처음 만들기 (컴퓨터, 1회)`}</summary>${links.sheet ? lines(`${H`컴퓨터에서 열기`}<br><a href="install.html" target="_blank">${esc(SITE.replace('https://', ''))}install.html</a>`, H`나온 QR을 폰으로 찍기`) : lines(`<a href="https://sheets.new" target="_blank" rel="noopener">${H`새 시트 만들기`}</a>`, H`확장 프로그램 → Apps Script`, `${H`코드 전체 바꾸고 저장`} <button class="btn line mini" data-act="copycode">${H`코드 복사`}</button>`, H`배포 → 새 배포 → 웹 앱, 액세스: 모든 사용자`, H`권한 허용, 웹 앱 URL 복사`, H`시트 새로고침 → 메뉴 두부 → 시작하기`, H`나온 초대 글을 폰에서 위 칸에 붙여넣기`)}</details>`),
    partner: () => (local.partner || me() === 'b' ? `<p class="soft">${H`연결됨`}</p>`
      : `${local.conn ? inviteCard() || `<button class="btn wide" data-act="invite">${H`초대 단어 만들기`}</button>` : need}${local.solo ? '' : `<button class="btn line wide" style="margin-top:10px" data-act="solo">${H`혼자 쓰기`}</button>`}`),
    pay: () => (!local.conn ? need : NATIVE ? alertBtn() : `${seg('how', ui.how, [['tap', 'Apple Pay'], ['alert', T`알림 (iOS 27)`]])}${getShortcut(ui.how === 'tap' ? 'pay' : 'alert')}${byHand(ui.how === 'tap' ? 'pay' : 'alert', `${lines(
      `${H`단축어 → + → 자동화`} <a class="btn line mini" href="shortcuts://">${H`열기`}</a>`, ui.how === 'tap' ? H`지갑, 카드 전부` : H`알림: 지갑, 은행, 메일, 메시지`,
      `${H`동작: URL 콘텐츠 가져오기`} ${copyBtn('pay', H`주소 복사`)}`, H`방법 POST, 본문 JSON, 텍스트 항목`)}
      ${ui.how === 'tap' ? table(['merchant', H`판매자`], ['amount', H`금액`]) : table(['title', H`제목`], ['subtitle', H`부제목`], ['body', H`본문`], ['app', H`앱`])}`)}
      <div class="wait ${local.seen?.ok ? 'ok' : ''}" role="status">${local.seen ? `${local.seen.ok ? H`들어옴` : H`받았지만 제외`}, ${esc(when(new Date(local.seen.at), { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}<br><span class="soft">${esc(local.seen.text)}</span>` : H`결제 한 번 해 보기, 기다리는 중`}</div><p class="soft">${H`주소는 비공개`}</p>`),
    daily: () => (!local.conn ? need : NATIVE ? alertBtn() : `${getShortcut('daily')}${byHand('daily', lines(`${H`단축어 → + → 자동화 → 특정 시간, 매일 21:00`} <a class="btn line mini" href="shortcuts://">${H`열기`}</a>`, `${H`동작: URL 콘텐츠 가져오기`} ${copyBtn('daily', H`주소 복사`)}`, H`동작: 알림 보기, 내용은 URL 콘텐츠`))}<div class="wait ${local.daily ? 'ok' : ''}" role="status">${local.daily ? H`연결됨` : H`재생 버튼으로 시험, 기다리는 중`}</div>`),
  };
  const names = { app: T`홈 화면에 추가`, sheet: T`구글 시트 연결`, partner: T`사용자 추가`, pay: T`결제 자동 입력`, daily: T`하루 정리 알림` };
  return `<div class="page"><h1>${ui.auto ? H`결제 자동 입력` : H`처음 설정`}</h1>${steps.map((k, i) => `<div class="card step1 ${ok.includes(k) ? 'ok' : ''}"><button class="row wide" data-act="step" data-v="${k}" aria-expanded="${open === k}"><b class="no">${ok.includes(k) ? '✓' : i + 1}</b><span class="grow">${esc(names[k])}</span>${icon('right')}</button>${open === k ? `<div class="body">${body[k]()}</div>` : ''}</div>`).join('')}
    <button class="btn ${next ? 'line' : ''} wide" style="margin-top:16px" data-act="${ui.auto ? 'autoend' : 'later'}">${next && !ui.auto ? H`나중에` : H`완료`}</button></div>`;
};

/** 말의 차례가 언어마다 달라서 문장을 통째로 둔다. */
const compare = (year, gap, partly) => { const m = (gap > 0 ? '+' : '-') + money(Math.abs(gap)); return partly ? (year ? H`지난해 이맘때보다 ${m}` : H`지난달 이맘때보다 ${m}`) : year ? H`지난해보다 ${m}` : H`지난달보다 ${m}`; };
const found = (hits) => `<p class="soft">${[H`${hits.length}건`, ...[['out', H`쓴 돈`], ['in', H`번 돈`]].map(([k, n]) => [n, hits.filter((t) => t.type === k)]).filter(([, l]) => l.length).map(([n, l]) => `${n} ${money(total(l))}`)].join(', ')}</p>${hits.slice(0, 200).map((t) => item(t, 'full')).join('')}${hits.length > 200 ? `<p class="soft">${H`최근 200건`}</p>` : ''}`;

/** 글자를 치는 중에는 화면을 다시 그리지 않아서 쓰던 글이 사라지지 않는다. */
const typing = () => $('#view').contains(document.activeElement) && /INPUT|TEXTAREA/.test(document.activeElement.tagName);
let stale = false;
let dragging = null, dropped = false, press = null; // 카테고리 줄을 끄는 상태

function draw(force) {
  pair = null;
  if (invite && invite.until < Date.now()) invite = null;
  const waiting = [...docs.values()].filter((r) => r.dirty).length;
  $('#bar').innerHTML = !navigator.onLine ? `<span>${waiting && local.conn ? H`오프라인, 대기 ${waiting}건` : H`오프라인`}</span>` : syncError ? `<span>${esc(syncError)}${waiting ? `. ${H`대기 ${waiting}건`}` : ''}</span>` : '';
  const n = txs().filter((t) => t.pend).length + asks().length;
  const tab = ([k, name, d]) => `<button data-act="tab" data-v="${k}" ${ui.tab === k ? 'aria-current="page"' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg><span>${esc(name)}</span>${k === 'review' && n ? `<b aria-label="${H`${n}건`}">${n}</b>` : ''}</button>`;
  $('#tabs').innerHTML = tab(['home', T`가계부`, 'M5 6h14v14H5zM5 10h14M9 3v4M15 3v4']) + tab(['review', T`확인`, 'M4 12l5 5L20 6'])
    + `<button class="plus" data-act="add" aria-label="${H`내역 추가`}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>`
    + tab(['stats', T`통계`, 'M5 20V11M12 20V4M19 20v-6']) + tab(['set', T`설정`, 'M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4']);
  if (dragging || (!force && typing())) { stale = true; return; }
  stale = false;
  const v = $('#view'), top = v.scrollTop, slid = {};
  v.querySelectorAll('.chips, .months').forEach((c) => { slid[c.dataset.key] = c.scrollLeft; });
  v.innerHTML = VIEWS[ui.tab]();
  v.scrollTop = top;
  if (Date.now() < gliding) toDay(); // 내려가는 중에 다시 그려도 멈추지 않는다
  v.querySelectorAll('.chips, .months').forEach((c) => {
    const now = c.querySelector('[aria-pressed=true]');
    if (c.dataset.key in slid) c.scrollLeft = slid[c.dataset.key];
    // 화살표로 옮긴 달이 그래프 밖에 있으면 따라간다.
    if (!(c.dataset.key in slid) || (c.matches('.months') && now && (now.offsetLeft < c.scrollLeft || now.offsetLeft + now.offsetWidth > c.scrollLeft + c.clientWidth))) slideTo(c, now);
  });
}
/* 날을 누르면 요일 줄이 맨 위에 오는 만큼만 내려가서 달력과 그날 내역이 함께 보인다. */
let gliding = 0;
function toDay() {
  const v = $('#view'), c = $('.cal');
  if (!c) return;
  const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  gliding = smooth ? Date.now() + 600 : 0;
  v.scrollTo({ top: v.scrollTop + c.getBoundingClientRect().top - v.getBoundingClientRect().top, behavior: smooth ? 'smooth' : 'instant' });
}
$('#view').addEventListener('touchstart', () => { gliding = 0; }, { passive: true });
/** 고른 카테고리가 옆에 숨어 있으면 보이는 곳까지 밀어 준다. */
function slideTo(row, el) { if (el) row.scrollLeft = el.offsetLeft - (row.clientWidth - el.offsetWidth) / 2; }

/* ---------- 알림줄과 되돌리기 ---------- */
let undo = null, toastTimer;
function toast(text, back, label = T`취소`) {
  undo = back || null;
  const t = $('#toast');
  t.innerHTML = `<span>${esc(text)}</span>${back ? `<button data-act="undo">${esc(label)}</button>` : ''}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, back ? 5000 : 3000);
}
const change = (t, patch, text) => { const old = { ...t }; put({ ...t, ...patch }); if (text) toast(text, () => put(old)); };

/** 메인 단위와 추가 단위는 둘이 함께 쓴다. */
function setCurs(m, all) {
  put({ id: 'cur_main', kind: 'cfg', value: m }, { id: 'cur_more', kind: 'cfg', value: all.filter((c) => c !== m).join(',') });
  draw(true);
  freshRates();
}

/* ---------- 내역 적기 ---------- */
let draft = null;
function form(t) {
  const radio = (name, now, opts) => opts.map(([v, n]) => `<label class="pick"><input type="radio" name="${name}" value="${esc(v)}" ${v === now ? 'checked' : ''}><span>${name === 'cat' ? icon(v) : mark(v)}${esc(n)}</span></label>`).join('');
  const isNew = !docs.has(t.id), d = $('#sheet'), fixed = t.kind === 'rule', own = fixed ? null : ruleOf(t);
  const chips = (type, now) => radio('cat', now, [...cats(type), ...(now && !liveCat(now) && docs.has(now) ? [docs.get(now).doc] : [])].map((c) => [c.id, catLabel(c)]));
  // 새 내역은 지금 있는 나라 돈으로 시작한다. 여행을 가면 바뀌고, 돌아오면 돌아온다.
  const unit = t.cur || (curs().includes(homeCur()) ? homeCur() : main()), units = [...new Set([...curs(), unit])];
  d.innerHTML = `<form method="dialog" novalidate><div class="row formhead"><button type="button" class="soft" data-act="close">${H`닫기`}</button><h2>${fixed ? H`고정` : isNew ? H`내역 추가` : H`내역 수정`}</h2><button class="top">${H`저장`}</button></div>
    <div class="seg">${radio('type', t.type, [['out', T`쓴 돈`], ['in', T`번 돈`]])}</div>
    <label class="top" for="amt">${H`금액`}</label><div class="row amt">${units.length > 1 ? `<select id="cur" name="cur" aria-label="${H`돈 단위`}">${units.map((c) => `<option ${c === unit ? 'selected' : ''}>${c}</option>`).join('')}</select>` : `<span class="soft">${unit}</span>`}<input id="amt" name="amt" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${t.amt ? (t.amt / 100).toFixed(t.amt % 100 ? 2 : 0) : ''}"></div><p class="soft" id="fx" role="status"></p>
    <label class="top" for="memo">${H`내용`}</label><input id="memo" name="memo" class="field" maxlength="200" autocomplete="off" placeholder="${H`예: 점심`}" value="${esc(t.memo)}">
    <div class="chips names" id="fnames" role="group" aria-label="${H`전에 쓴 이름`}" hidden></div>
    <div class="chips" id="fcats">${chips(t.type, t.cat)}</div>
    <p class="soft" id="fhint" role="status"></p>
    ${duo() ? `<div class="seg">${radio('who', t.who, whos())}</div>` : `<input type="hidden" name="who" value="${t.who}">`}
    ${fixed ? `<label class="top" for="day">${H`매달`}</label><select id="day" name="day" class="field">${[...Array(31).keys()].map((i) => `<option value="${i + 1}" ${i + 1 === t.day ? 'selected' : ''}>${H`${i + 1}일`}</option>`).join('')}</select><p class="soft" id="next" role="status"></p>`
    : `<label class="top" for="date">${H`날짜`}</label><input id="date" name="date" type="date" class="field" value="${esc(t.date)}">
    <label class="row switch"><span>${H`매달`}</span><span class="soft grow" id="next" role="status"></span><input type="checkbox" role="switch" name="mon" ${own ? 'checked' : ''}></label>`}
    <p id="ferr" role="alert" style="color:var(--warn)"></p>
    <div class="btns">${isNew ? '' : `<button type="button" class="btn line" ${own ? 'id="fdrop"' : `data-act="drop" data-v="${esc(t.id)}"`}>${fixed ? H`중지` : H`삭제`}</button>`}<button class="btn grow">${H`저장`}</button></div></form>`;
  const f = d.querySelector('form');
  // 직접 고르기 전까지만 추천이 카테고리를 바꾼다.
  let chosen = !!t.cat;
  const hint = (text) => { $('#fhint').textContent = text; };
  const guess = () => {
    if (chosen) return;
    const id = suggest(f.memo.value, f.type.value);
    f.querySelectorAll('[name=cat]').forEach((x) => { x.checked = x.value === id; if (x.checked) slideTo($('#fcats'), x.parentElement); });
    hint(id ? T`추천: ${catLabel(docs.get(id).doc)}` : '');
  };
  // 전에 쓴 이름을 몇 글자만 쳐도 고른다. 고르면 카테고리도 따라온다.
  const known = {}, namesBox = $('#fnames');
  const offer = () => {
    const q = jamo(f.memo.value), all = q ? (known[f.type.value] ??= usedNames(f.type.value)) : [];
    const at = (x) => Math.min(...[...x.keys].map((k) => k.indexOf(q)).map((i) => (i < 0 ? 2 : i ? 1 : 0)));
    const hits = all.map((x) => [at(x), x.memo]).filter(([i, memo]) => i < 2 && memo !== f.memo.value.trim()).sort((a, b) => a[0] - b[0]).slice(0, 8);
    namesBox.innerHTML = hits.map(([, memo]) => `<button type="button">${esc(memo)}</button>`).join('');
    namesBox.hidden = !hits.length;
    namesBox.scrollLeft = 0;
  };
  namesBox.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    f.memo.blur(); // 한글을 조합하던 중이면 먼저 끝낸다
    f.memo.value = b.textContent;
    namesBox.hidden = true;
    guess();
  });
  const cents100 = () => { return readAmount(f.amt.value) || 0; };
  // 저장하기 전에 메인 단위로 얼마쯤인지 보여 준다.
  const about = () => {
    const cur = f.cur?.value || unit, got = cents100() * cross(local.rates, cur, main(), today());
    $('#fx').textContent = cur === main() ? '' : got ? T`약 ${money(got)}` : T`그날 환율로 변환`;
  };
  // 매달을 켜면 다음에 들어갈 날을 보여 준다.
  const dayNow = () => (fixed ? Number(f.day.value) : own && f.date.value === t.date ? own.day : Number(f.date.value.slice(8)));
  const startOf = () => firstMonth(dayNow(), f.date.value > today() ? f.date.value : today());
  const next = () => {
    const on = fixed || (f.mon.checked && f.date.value);
    $('#next').textContent = on ? T`다음 ${when(new Date((fixed || own ? upcoming({ ...(own || t), day: dayNow() }) : dayIn(startOf(), dayNow())) + 'T12:00'), { month: 'long', day: 'numeric' })}` : '';
  };
  /** 고정 지출의 한 달을 고치거나 지울 때 이번만인지 묻는다. */
  const ask = (title, go) => {
    const box = document.createElement('div');
    box.innerHTML = `<div class="row formhead"><button type="button" class="soft">${H`닫기`}</button><h2>${title}</h2><span class="top"></span></div><div class="btns"><button type="button" class="btn line grow">${H`이번만`}</button><button type="button" class="btn line grow">${H`앞으로도`}</button></div>`;
    const [back, once, on] = box.querySelectorAll('button');
    back.onclick = () => { box.remove(); f.hidden = false; };
    once.onclick = () => go(false);
    on.onclick = () => go(true);
    f.hidden = true;
    d.append(box);
    once.focus();
  };
  if (own) $('#fdrop').onclick = () => ask(H`삭제`, (all) => {
    const old = docs.get(t.id).doc;
    d.close();
    put({ ...old, deleted: true }, ...(all ? [{ ...own, deleted: true }] : []));
    toast(T`${t.memo || catName(t)} 삭제됨`, () => put(old, ...(all ? [own] : [])));
  });
  f.addEventListener('change', (e) => {
    if (['mon', 'date', 'day'].includes(e.target.name)) next();
    if (e.target.name === 'cat') { chosen = true; hint(''); }
    if (e.target.name === 'type') { chosen = false; $('#fcats').innerHTML = chips(f.type.value, ''); hint(''); guess(); offer(); }
    if (e.target.name === 'cur') about();
  });
  f.amt.addEventListener('input', about);
  f.memo.addEventListener('input', () => { guess(); offer(); });
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    const cents = readAmount(f.amt.value);
    // 원, 엔처럼 소수점이 없는 돈에 12.50을 적으면 단위를 잘못 고른 것이다.
    const err = !(cents > 0) || (cents % 100 && noCents(f.cur?.value || unit)) ? T`금액 확인` : !f.cat?.value ? T`카테고리 선택` : !fixed && !f.date.value ? T`날짜 선택` : '';
    if (err) { $('#ferr').textContent = err; return; }
    const cur = f.cur?.value || unit;
    const got = { type: f.type.value, amt: cents, cur, memo: f.memo.value.trim(), cat: f.cat.value, who: f.who.value };
    const changed = Object.keys(got).some((k) => got[k] !== t[k]) || (!fixed && f.date.value !== t.date);
    if (own && f.mon.checked && changed) ask(H`저장`, (all) => finish(got, all)); else finish(got, false);
  });
  const finish = (got, all) => {
    const base = docs.has(t.id) ? norm(docs.get(t.id).doc) : t, { cur, amt } = got, day = dayNow(), from = fixed ? '' : startOf();
    saving = true;
    d.close();
    if (fixed) {
      const saved = { ...base, ...got, day };
      delete saved.deleted;
      put(saved);
      return toast(T`저장됨`, () => put(base));
    }
    const date = f.date.value, same = base.cur === cur && base.amt === amt && base.date === date && base.base === main();
    const saved = { ...base, ...got, ...(same ? {} : cur === main() ? { cents: amt, base: cur } : { cents: 0, base: '' }), date, pend: false, auto: false };
    delete saved.deleted; // 그사이 상대가 지웠어도 저장한 쪽을 살린다
    let rule = null, before = null; // 함께 바뀌는 규칙과, 되돌릴 때 쓸 이전 모습
    if (own) {
      before = own;
      rule = !f.mon.checked ? { ...own, deleted: true } : all ? { ...own, ...got, day } : null;
    } else if (f.mon.checked) {
      rule = { id: uid(), kind: 'rule', ...got, by: base.by, day, from };
      before = { ...rule, deleted: true };
      saved.rule = rule.id;
      if (isNew) saved.id = rule.id + '-' + date.slice(0, 7);
    }
    put(saved, ...(rule ? [rule] : []));
    toast(date !== today() ? T`${when(new Date(date + 'T12:00'), { month: 'long', day: 'numeric' })} 저장됨` : !navigator.onLine ? T`저장됨, 동기화 대기` : T`저장됨`, () => put(isNew ? { ...saved, deleted: true } : base, ...(rule ? [before] : [])));
  };
  // 새 내역을 적다가 닫으면 다시 열 때 그대로 있다.
  let saving = false;
  d.onclose = () => {
    d.onclose = null;
    if (isNew) draft = !saving && (f.amt.value || f.memo.value.trim()) ? { was: t.date, amount: f.amt.value, type: f.type.value, cur: f.cur?.value || unit, memo: f.memo.value, cat: f.cat?.value || '', who: f.who.value, date: f.date.value, mon: f.mon.checked } : null;
  };
  if (isNew && draft) { f.amt.value = draft.amount; f.mon.checked = draft.mon; }
  next();
  d.showModal();
  slideTo($('#fcats'), f.querySelector('[name=cat]:checked')?.parentElement);
  about();
  if (isNew) $('#amt').focus();
}

/* ---------- 색 ---------- */
/** 색, 언어 같은 내 설정도 시트에 남겨서 새 폰에서 그대로 쓴다. */
function keepMine() {
  local.mine = Date.now();
  keepLocal().catch(() => {});
  if (local.conn) put({ id: 'set_' + me(), kind: 'cfg', value: JSON.stringify({ theme: local.theme, lang: local.lang, solo: local.solo }) });
}
function takeMine() {
  const d = docs.get('set_' + me())?.doc;
  if (!d) return keepMine();
  if (d.updated <= local.mine) return;
  local.mine = d.updated;
  try {
    const v = JSON.parse(d.value);
    Object.assign(local, { lang: String(v.lang || ''), solo: v.solo === true });
    if (hexOf(v.theme.color) && ['comp', 'split', 'near'].includes(v.theme.match)) paint(v.theme, false);
  } catch (e) { return; }
  keepLocal().catch(() => {});
  document.documentElement.lang = lang().code;
}
function paint(patch, save = true) {
  local.theme = { ...local.theme, ...patch };
  Theme.apply(local.theme.color, local.theme.match);
  if (save) keepMine();
}
const hexOf = (v) => { const h = v.trim().replace(/^#?/, '#').toLowerCase(); return /^#[0-9a-f]{6}$/.test(h) ? h : /^#[0-9a-f]{3}$/.test(h) ? '#' + [...h.slice(1)].map((x) => x + x).join('') : ''; };

/* ---------- 연결과 언어 창 ---------- */
const ADDRESS = /^https:\/\/script\.google\.com\/[\w/.-]+\/exec$/;
let links = {}; // 앱과 함께 올린 links.txt의 시트 사본과 단축어 링크. 비어 있으면 손으로 만드는 안내가 나온다
const LINK = { sheet: /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]+\/copy$/, pay: /^https:\/\/www\.icloud\.com\/shortcuts\/\w+$/, alert: /^https:\/\/www\.icloud\.com\/shortcuts\/\w+$/, daily: /^https:\/\/www\.icloud\.com\/shortcuts\/\w+$/ };
const readLinks = (text) => Object.fromEntries(text.split('\n').map((l) => l.match(/^\s*(\w+)\s*=\s*(\S+)/)).filter((m) => m && Object.hasOwn(LINK, m[1]) && LINK[m[1]].test(m[2])).map((m) => [m[1], m[2]]));
let server = '', invite = null; // server는 앱과 함께 올린 server.txt에서 읽는다
/** 서버 주소. 앱에 들어 있거나, 초대 링크로 받았거나, 전에 연결했던 것을 쓴다. */
const address = () => [server, local.at, local.conn?.u].find((u) => ADDRESS.test(u || '')) || '';
/** 초대 글을 통째로 붙여 넣어도 주소와 단어를 알아서 나눈다. */
function readInvite(text) {
  let u = text.match(/https:\/\/script\.google\.com\/[\w/.-]+\/exec/)?.[0] || '';
  const s = text.match(/#s=([\w+/=]+)/)?.[1];
  if (s) { try { u = atob(s); } catch (e) { /* 잘린 링크 */ } }
  const w = text.match(/[#&]w=([^&\s]+)/)?.[1];
  if (w) { try { return { u: ADDRESS.test(u) ? u : '', words: decodeURIComponent(w) }; } catch (e) { /* 잘린 링크 */ } }
  const words = text.split('\n').map((l) => l.split(':').pop().trim()).find((l) => /^\p{L}+(\s+\p{L}+){3}$/u.test(l)) || '';
  return { u: ADDRESS.test(u) ? u : '', words };
}
const joinForm = () => `${address() || !ui.askAddr ? '' : `<label class="top" for="addr">${H`서버 주소`}</label><input id="addr" class="field" type="url" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="https://script.google.com/…/exec">`}<label class="top" for="words">${H`초대 단어`}</label><input id="words" class="field" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off" placeholder="${H`예: 사과 구름 기차 고래`}" value="${esc(readInvite(location.hash).words)}"><button class="btn wide" style="margin-top:10px" data-act="join">${H`연결`}</button><p class="soft" style="margin-top:10px">${H`폰 바꿨을 때: 구글 시트 → 폰 연결 탭`}</p>`;
const inviteCard = () => (invite ? `<div class="words">${esc(invite.words)}</div><p class="soft">${H`1회용, ${when(new Date(invite.until), { hour: 'numeric', minute: '2-digit' })}까지`}</p><div class="btns"><button class="btn line" data-act="invite" data-v="${invite.mine ? 'mine' : ''}">${H`새로 만들기`}</button><button class="btn grow" data-act="share2">${H`보내기`}</button></div>` : '');
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast(T`복사됨`); } catch (e) { toast(T`복사 실패`); }
}
/** 고른 언어로 화면 전체를 다시 그린다. */
function speak() {
  const { code } = lang();
  document.documentElement.lang = code;
  document.documentElement.dir = /^(ar|he|fa|ur)\b/.test(code) ? 'rtl' : 'ltr';
  if (!DEMO) document.title = $('meta[name=apple-mobile-web-app-title]').content = T`두부`; // 홈 화면에 추가할 때 뜨는 이름
  draw(true);
}
function langForm() {
  const d = $('#sheet');
  d.innerHTML = `<div class="row"><h2>${H`언어 추가`}</h2><button type="button" class="soft" data-act="close">${H`닫기`}</button></div>
    <p class="soft">${H`복사 → AI 채팅에서 번역 → 붙여넣기`}</p>
    <label class="top" for="lname">${H`언어 이름`}</label><input id="lname" class="field" placeholder="Français" autocomplete="off">
    <button class="btn line wide" style="margin-top:10px" data-act="copylang">${H`번역용 텍스트 복사`}</button>
    <label class="top" for="ltext">${H`번역 결과`}</label><textarea id="ltext" class="field" rows="5" spellcheck="false"></textarea>
    <p id="lerr" role="alert" style="color:var(--warn)"></p><button class="btn wide" data-act="savelang">${H`추가`}</button>`;
  d.showModal();
}

/* ---------- 누르기 ---------- */
const ACT = {
  tab(v) { ui.tab = v; ui.sub = ui.find = ''; ui.scope = 'month'; ui.kind = 'any'; ui.by = 'all'; ui.room = 0; $('#toast').hidden = true; $('#view').scrollTop = 0; draw(true); $('#view').scrollTop = 0; },
  month(v) { ui.picked = ''; ui.room = 0; ui.month = Number(v) ? addMonths(ui.month, Number(v)) : today().slice(0, 7); ui.day = ui.month === today().slice(0, 7) ? today() : ui.month + '-01'; draw(true); },
  list(v) { ui.list = !!v; draw(true); },
  chart(v) { ui.pie = !!v; draw(true); },
  goto(v) { ui.picked = ''; ui.room = 0; ui.month = v.length === 4 ? v + ui.month.slice(4) : v; ui.day = ui.month + '-01'; draw(true); },
  day(v) { ui.day = ui.picked = v; ui.room = $('#view').clientHeight - $('.cal').offsetHeight; draw(true); toDay(); },
  add() {
    // 달력에서 직접 누른 날이 보일 때만 그 날로, 아니면 오늘로 적는다.
    let date = ui.tab === 'home' && !ui.list && ui.picked === ui.day ? ui.day : today();
    const { was, date: kept, amount, mon, ...rest } = draft || {};
    if (was === date) date = kept || date;
    form({ id: uid(), kind: 'tx', type: 'out', amt: 0, cents: 0, cat: '', memo: '', who: duo() ? 'both' : me(), by: me(), ...rest, date, time: date === today() ? new Date().toTimeString().slice(0, 5) : '', pend: false });
  },
  edit(v) { form(norm(docs.get(v).doc)); },
  rule(v) { form(docs.get(v).doc); },
  close() { $('#sheet').close(); },
  cat(v, b) { change(docs.get(b.dataset.id).doc, { cat: v }); },
  who(v, b) { change(docs.get(b.dataset.id).doc, { who: v }); },
  ok(v) { const t = docs.get(v).doc; change(t, { pend: false, cat: likely(t) }, T`${t.memo || catName(t)} 확인됨`); },
  merge(v) {
    const t = norm(docs.get(v).doc), u = twin(t);
    if (!u) return draw(true);
    const old = [{ ...t }, { ...u }];
    // 남기는 쪽에 카테고리가 없으면 지우는 쪽 것을 물려준다.
    put({ ...t, deleted: true }, ...(!u.cat && t.cat ? [{ ...u, cat: t.cat, hint: t.hint || '' }] : []));
    toast(T`중복 삭제됨`, () => put(...old));
  },
  apart(v) { const t = norm(docs.get(v).doc), u = twin(t); if (u) change(t, { apart: [t.apart, u.id].filter(Boolean).join(',') }); },
  // 답은 남아서 같은 곳에서 온 비슷한 글은 다시 묻지 않는다.
  notpay(v) { change(docs.get(v).doc, { say: 'no', text: '' }, T`제외됨`); },
  ispay(v) {
    const { id, amt, cur, type, shop, by, date, time, app, ...d } = docs.get(v).doc, same = cur === main(), past = !cardish(shop) && shop && txs().filter((x) => !x.pend && x.type === type && x.raw === shop).sort((x, y) => y.updated - x.updated)[0], t = { id: 'y' + id, kind: 'tx', type, amt, cur, cents: same ? amt : 0, base: same ? cur : '', cat: past ? past.cat : '', memo: past ? past.memo : cardish(shop) ? '' : shop, raw: cardish(shop) ? '' : shop, who: duo() ? 'both' : 'a', by, date, time, pend: true, src: app };
    put({ ...docs.get(v).doc, say: 'yes', text: '' }, t);
    toast(T`추가됨`, () => put({ ...docs.get(v).doc, say: '', text: d.text }, { ...t, deleted: true }));
  },
  drop(v) { $('#sheet').close(); const t = docs.get(v).doc; change(t, { deleted: true }, t.kind === 'rule' ? T`${t.memo || catName(t)} 중지됨` : T`${t.memo || catName(t)} 삭제됨`); },
  undo() { const u = undo; undo = null; $('#toast').hidden = true; u?.(); },
  okall() {
    const list = txs().filter((t) => t.pend && likely(t) && !twin(t)).map((t) => docs.get(t.id).doc);
    put(...list.map((t) => ({ ...t, pend: false, cat: likely(t) })));
    toast(T`${list.length}건 확인됨`, () => put(...list));
  },
  share(v) { ui.who = v; ui.dir = 'out'; ui.span = 'month'; ui.open = null; ACT.tab('stats'); },
  color(v) { paint({ color: v }); draw(true); },
  match(v) { paint({ match: v }); draw(true); },
  dir(v) { ui.dir = v; ui.open = null; draw(true); },
  catdir(v) { ui.catdir = v; draw(true); },
  curdel(v) { setCurs(main(), curs().filter((c) => c !== v)); },
  span(v) { ui.span = v; draw(true); },
  scope(v) { ui.scope = v; $('#view').scrollTop = 0; draw(true); },
  kind(v) { ui.kind = v; $('#view').scrollTop = 0; draw(true); },
  by(v) { ui.by = v; $('#view').scrollTop = 0; draw(true); },
  filter(v) { ui.who = v; draw(true); },
  open(v) { ui.open = ui.open === v ? null : v; ui.shop = ''; draw(true); },
  shop(v) { ui.shop = ui.shop === v ? '' : v; draw(true); },
  sync() { sync(); },
  async join(v, b) {
    const words = $('#words').value.trim(), u = address() || $('#addr')?.value.trim() || '';
    if (!words) return toast(T`초대 단어 입력`);
    if (!ADDRESS.test(u)) { // 초대 글이나 링크 없이 단어만 넣은 경우에만 주소를 묻는다
      if (!ui.askAddr) { ui.askAddr = true; draw(true); $('#words').value = words; $('#addr').focus(); }
      return toast(T`서버 주소 확인`);
    }
    if (!navigator.onLine) return toast(T`인터넷 필요`);
    b.disabled = true;
    let c;
    try { const j = await call('join', { words, tz: Intl.DateTimeFormat().resolvedOptions().timeZone }, { u }); c = { u, k: j.key, w: j.who }; } catch (e) {
      b.disabled = false;
      return toast(e.code === 'bad_words' ? T`틀렸거나 끝난 단어` : T`시트 연결 안 됨`);
    }
    // 연결 전에 폰에 적어 둔 내역의 "나"는 연결 뒤에도 나로 남아야 한다.
    if (c.w !== me()) {
      const flip = { a: 'b', b: 'a', both: 'both' };
      docs.forEach((r) => { if (['tx', 'rule', 'ask'].includes(r.doc.kind)) r.doc = { ...r.doc, who: flip[r.doc.who], by: flip[r.doc.by] }; });
      const [a, b] = ['name_a', 'name_b'].map((k) => docs.get(k)?.doc);
      if (a || b) ['name_a', 'name_b'].forEach((id, i) => { const from = i ? a : b; docs.set(id, { doc: { id, kind: 'cfg', value: from?.value || '', updated: from?.updated || 0 }, dirty: 1 }); });
    }
    docs.forEach((r) => { r.dirty = 1; });
    Object.assign(local, { conn: c, since: 0, epoch: '', mine: 0, at: '' });
    invite = null;
    await keep([...docs.values()]);
    await keepLocal();
    $('#words').blur();
    await sync();
    toast(syncError || T`연결됨`);
  },
  async invite(v) {
    if (!navigator.onLine) return toast(T`인터넷 필요`);
    try { invite = { ...await call('invite', { lang: lang().code, mine: v === 'mine' }), mine: v === 'mine', was: v === 'mine' ? local.joined : local.partner };
    setTimeout(() => draw(), invite.until - Date.now() + 1000); } catch (e) { toast(T`시트 연결 안 됨`); }
    draw(true);
  },
  async share2() {
    const link = SITE + (server ? '' : '#s=' + btoa(local.conn.u));
    const text = [T`두부 초대: 링크 → 홈 화면에 추가 → 단어 입력`, link, T`초대 단어: ${invite.words}`].join('\n');
    if (navigator.share) { try { return await navigator.share({ text }); } catch (e) { if (e.name === 'AbortError') return; } }
    copy(text);
  },
  copy(v) { copy(v === 'link' ? location.href : v === 'site' ? SITE : local.conn.u + '?k=' + local.conn.k + (v === 'daily' ? '&op=today' : '')); },
  async copycode() { copy(await fetch('server-code.txt').then((x) => x.text())); },
  sub(v) { ui.sub = v; $('#view').scrollTop = 0; draw(true); $('#view').scrollTop = 0; },
  start() { ui.step = ''; ui.auto = false; ACT.tab('start'); },
  auto() { ui.step = 'pay'; ui.auto = true; ACT.tab('start'); },
  autoend() { ACT.tab('set'); },
  alerts() { NATIVE.open(); },
  step(v) { ui.step = ui.step === v ? 'none' : v; draw(true); },
  how(v) { ui.how = v; draw(true); },
  solo() { local.solo = true; ui.step = ''; invite = null; keepMine(); draw(true); },
  later() { local.later = true; keepLocal().catch(() => {}); ACT.tab('home'); },
  importnew() { job = null; importForm(); },
  importgo() { runImport(); },
  importask() { copy(askAi()); },
  template() { giveTemplate(); },
  importtext() { const text = tableText($('#itext').value); takeSheets(async () => [readCsv(text)]); },
  addlang() { langForm(); },
  colors() { ui.colors = !ui.colors; draw(true); },
  async copylang() {
    copy('Translate the values of this JSON into: ' + ($('#lname').value.trim() || '(write the language here)') + '. It is the text of a budget app shared by a couple. Keep every key exactly as it is, keep {0} {1} {2} in each value, and keep the tone short and friendly. Set _name to the name of the language in that language and _code to its BCP 47 code. Reply with the JSON only.\n\n' + JSON.stringify({ _name: '', _code: '', ...LANGS.en.t }, null, 1));
  },
  async savelang() {
    const l = readLang($('#ltext').value);
    if (!l) { $('#lerr').textContent = T`읽기 실패, 답 전체 붙여넣기`; return; }
    const missing = Object.keys(LANGS.en.t).length - Object.keys(l.t).length;
    put({ id: 'lang_' + l.code, kind: 'cfg', value: JSON.stringify({ _code: l.code, _name: l.name, ...l.t }) });
    local.lang = l.code;
    keepMine();
    $('#sheet').close();
    speak();
    toast(missing ? T`${l.name} 추가됨, 빠진 ${missing}개는 영어` : T`${l.name} 추가됨`);
  },
  async leave(v, b) {
    if (!b.dataset.sure) { b.dataset.sure = 1; b.textContent = T`한 번 더 누르면 끊김`; return; }
    if ([...docs.values()].some((r) => r.dirty)) return toast(T`동기화 먼저 필요`);
    docs.clear();
    await write('docs', (s) => s.clear());
    Object.assign(local, { conn: null, since: 0, sheet: '', last: 0, partner: 0, joined: 0, seen: null, daily: false });
    invite = null;
    await keepLocal();
    await seed();
    draw(true);
  },
  catadd() {
    const name = $('#newcat').value.trim();
    if (!name) return;
    if (sameCat(name, ui.catdir)) return toast(T`같은 이름 있음`);
    $('#newcat').blur();
    // 지웠던 이름을 다시 만들면 옛 내역과 함께 되살린다.
    const gone = [...docs.values()].map((r) => r.doc).find((d) => d.kind === 'cat' && d.deleted && (d.dir === 'in' ? 'in' : 'out') === ui.catdir && catLabel(d).toLowerCase() === name.toLowerCase());
    put(gone ? { ...gone, deleted: false } : { id: 'c' + crypto.randomUUID(), kind: 'cat', name, dir: ui.catdir, order: Math.max(0, ...cats(ui.catdir).map((c) => c.order)) + 1 });
    draw(true);
  },
  catname(v) { ui.naming = v; draw(true); const f = $('#view [data-cat]'); f.focus(); f.setSelectionRange(f.value.length, f.value.length); },
  pickicon(v) {
    const c = docs.get(v).doc, now = iconOf(v), d = $('#sheet');
    d.innerHTML = `<div class="row"><h2>${esc(catLabel(c))}</h2><button type="button" class="soft" data-act="close">${H`닫기`}</button></div>
      <div class="icons">${PICKS.map((n) => `<button data-act="seticon" data-id="${esc(v)}" data-v="${n}" aria-pressed="${n === now}" aria-label="${n}">${icon(n)}</button>`).join('')}</div>`;
    d.showModal();
  },
  seticon(v, b) { $('#sheet').close(); change(docs.get(b.dataset.id).doc, { icon: v }); },
  catdel(v) {
    const c = docs.get(v).doc; // 옛 내역은 지운 카테고리의 이름을 그대로 쓴다
    if (cats(ui.catdir).length < 2) return toast(T`하나는 필요`);
    change(c, { deleted: true }, T`${catLabel(c)} 삭제됨`);
  },
};

/* ---------- 카테고리 끌어서 옮기기 ---------- */
function setOrder(ids) {
  const moved = ids.map((id, i) => ({ ...docs.get(id).doc, order: i + 1 })).filter((c) => c.order !== docs.get(c.id).doc.order);
  if (moved.length) put(...moved);
}
function lift() {
  const { row, y } = press;
  clearTimeout(press.wait);
  dragging = { row, y, at: y, grab: y - row.getBoundingClientRect().top };
  row.classList.add('lift');
  const step = () => {
    if (!dragging) return;
    const v = $('#view'), box = v.getBoundingClientRect(), near = dragging.at < box.top + 60 ? -7 : dragging.at > box.bottom - 60 ? 7 : 0;
    if (near) { v.scrollTop += near; follow(); }
    requestAnimationFrame(step);
  };
  step();
}
/** 손가락을 따라 줄을 옮기고, 옆줄의 가운데를 넘으면 자리를 바꾼다. */
function follow() {
  const { row, at, grab } = dragging, top = at - grab;
  const spot = () => row.getBoundingClientRect().top;
  row.style.transform = '';
  for (let next; (next = row.previousElementSibling)?.dataset.row && top < next.getBoundingClientRect().top + next.offsetHeight / 2;) next.before(row);
  for (let next; (next = row.nextElementSibling)?.dataset.row && top + row.offsetHeight > next.getBoundingClientRect().top + next.offsetHeight / 2 && top > spot();) next.after(row);
  row.style.transform = `translateY(${top - spot()}px)`;
}
function drop(save) {
  clearTimeout(press?.wait);
  press = null;
  if (!dragging) return;
  const { row } = dragging, ids = [...row.parentElement.querySelectorAll('[data-row]')].map((r) => r.dataset.row);
  dragging = null;
  dropped = true; // 놓는 순간 단추가 눌리지 않게 한다
  setTimeout(() => { dropped = false; }, 50);
  if (save) setOrder(ids);
  draw(true);
}
document.addEventListener('pointerdown', (e) => {
  const row = e.target.closest('[data-row]');
  if (!row || !e.isPrimary || e.button || e.target.matches('input')) return;
  press = { row, x: e.clientX, y: e.clientY };
  if (e.target.closest('.grip')) lift(); else press.wait = setTimeout(() => { if (row.isConnected) lift(); }, 350);
});
document.addEventListener('pointermove', (e) => {
  if (dragging) { dragging.at = e.clientY; follow(); } else if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 8) { clearTimeout(press.wait); press = null; }
});
document.addEventListener('pointerup', () => drop(true));
document.addEventListener('pointercancel', () => drop(false));
// 한 번 확대되면 되돌리기 어려워서 두 손가락 확대를 막는다. 아이폰은 viewport 설정만으로는 막히지 않는다.
['gesturestart', 'gesturechange'].forEach((n) => document.addEventListener(n, (e) => e.preventDefault(), { passive: false }));
document.addEventListener('touchmove', (e) => { if (dragging) e.preventDefault(); }, { passive: false });
// 달력을 옆으로 밀면 달이 바뀐다.
let swipe = null;
document.addEventListener('pointerdown', (e) => { swipe = e.isPrimary && e.target.closest('.cal') ? { x: e.clientX, y: e.clientY } : null; });
document.addEventListener('pointerup', (e) => {
  const dx = swipe && e.clientX - swipe.x, far = swipe && Math.abs(dx) > 50 && Math.abs(dx) > 2 * Math.abs(e.clientY - swipe.y);
  swipe = null;
  if (!far) return;
  dropped = true;
  setTimeout(() => { dropped = false; }, 50);
  ACT.month(dx < 0 ? 1 : -1);
});
// 어두운 바깥을 누르면 닫힌다. 붙여 넣은 글이 있는 창은 그대로 둔다.
$('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet' && e.clientY < e.target.getBoundingClientRect().top && $('#sheet #amt, #sheet .icons')) ACT.close(); });
document.addEventListener('contextmenu', (e) => { if (e.target.closest('[data-row]')) e.preventDefault(); });
// 끌 수 없을 때는 손잡이를 고르고 위아래 화살표로 옮긴다.
document.addEventListener('keydown', (e) => {
  const id = e.target.dataset?.grip, by = { ArrowUp: -1, ArrowDown: 1 }[e.key];
  if (e.key === 'Enter' && e.target.dataset?.cat) e.target.blur();
  if (!id || !by) return;
  e.preventDefault();
  const ids = cats(ui.catdir).map((c) => c.id), i = ids.indexOf(id);
  if (!ids[i + by]) return;
  [ids[i], ids[i + by]] = [ids[i + by], ids[i]];
  setOrder(ids);
  $(`[data-grip="${id}"]`).focus();
});

document.addEventListener('click', (e) => { if (dropped) return; const b = e.target.closest('[data-act]'); if (b && !b.disabled) ACT[b.dataset.act](b.dataset.v, b); });
document.addEventListener('input', (e) => {
  if (e.target.id === 'pickcolor') { paint({ color: e.target.value }, false); $('#hex').value = e.target.value.toUpperCase(); }
  if (e.target.id !== 'find') return;
  const was = ui.find.trim();
  ui.find = e.target.value;
  if (was === ui.find.trim()) return;
  const tmp = document.createElement('div');
  tmp.innerHTML = VIEWS.stats();
  $('#found').replaceWith(tmp.querySelector('#found'));
  const months = $('#found .months');
  if (months) slideTo(months, months.querySelector('[aria-pressed=true]'));
});
document.addEventListener('change', (e) => {
  const { cat, name, col, person } = e.target.dataset, v = e.target.value.trim();
  if (e.target.id === 'pickcolor') { paint({ color: e.target.value }); draw(true); }
  if (e.target.id === 'hex') { const h = hexOf(v); if (h) paint({ color: h }); else toast(T`여섯 자리 색 코드, 예: 8977AD`); draw(true); }
  if (e.target.id === 'applock') setLock(e.target.checked);
  if (e.target.id === 'lang') { local.lang = v; keepMine(); e.target.blur(); speak(); }
  if (e.target.id === 'file' && e.target.files[0]) takeSheets(() => readFile(e.target.files[0]));
  if (e.target.id === 'jobcur') { job.cur = v; importForm(); }
  if (col) { job.map[col] = Number(v); importForm(); }
  if (person != null) job.who[person] = v;
  if (e.target.id === 'curmain') { e.target.blur(); setCurs(v, curs()); }
  if (e.target.id === 'curadd' && v) { e.target.blur(); setCurs(main(), [...curs(), v]); }
  if (cat) ui.naming = '';
  if (cat && v && v !== catLabel(docs.get(cat).doc)) if (sameCat(v, docs.get(cat).doc.dir, cat)) toast(T`같은 이름 있음`); else put({ ...docs.get(cat).doc, name: v });
  if (name) put({ id: 'name_' + name, kind: 'cfg', value: v });
});
document.addEventListener('paste', (e) => {
  if (e.target.id !== 'words') return;
  const got = readInvite(e.clipboardData.getData('text'));
  if (!got.u && !got.words) return;
  e.preventDefault();
  if (got.u) { local.at = got.u; if ($('#addr')) $('#addr').value = got.u; }
  if (got.words) e.target.value = got.words;
});
document.addEventListener('focusout', (e) => { if (e.target.dataset.cat) { ui.naming = ''; stale = true; } setTimeout(() => { if (stale && !typing()) draw(); }, 150); });
addEventListener('online', sync);
if (NATIVE) document.addEventListener('visibilitychange', () => { if (!document.hidden) draw(); }); // 알림 연결 화면에서 돌아왔을 때
addEventListener('offline', () => draw());
let shown = today();
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (shown !== today()) { shown = today(); ui.day = shown; ui.month = shown.slice(0, 7); }
  sync();
  freshRates();
});
setInterval(() => { if (!document.hidden) sync(); }, 60000);
// 처음 설정을 보고 있을 때는 결제가 들어왔는지 자주 본다.
setInterval(() => { if (!document.hidden && local.conn && ui.tab === 'start' && done().length < STEPS.length) sync(); }, 5000);

/* ---------- 시작 ---------- */
async function seed() {
  const list = Object.entries(BASIC).map(([id, name], i) => ({ id, kind: 'cat', name, dir: id.startsWith('in') ? 'in' : 'out', order: i + 1, updated: 0 }))
    .concat({ id: 'cur_main', kind: 'cfg', value: homeCur(), updated: 0 }).filter((d) => !docs.has(d.id)).map((doc) => ({ doc, dirty: 1 }));
  list.forEach((r) => docs.set(r.doc.id, r));
  await keep(list);
}

(async () => {
  if (DEMO) { DEMO(docs, local); startLock(); speak(); freshRates(); return sync(); }
  try {
    idb = await openDb();
    (await readAll('docs')).forEach((r) => docs.set(r.doc.id, r));
    Object.assign(local, (await readAll('local'))[0]);
    paint({}, false);
    startLock();
    lockNow();
    await seed();
    server = await fetch('server.txt').then((r) => (r.ok ? r.text() : '')).then((v) => (ADDRESS.test(v.trim()) ? v.trim() : '')).catch(() => '');
    links = await fetch('links.txt').then((r) => (r.ok ? r.text() : '')).then(readLinks).catch(() => ({}));
    const got = readInvite(location.hash); // 초대 링크에 든 서버 주소와 단어
    local.at = got.u || local.at;
    if (got.words && !local.conn) ui.tab = 'start';
    navigator.storage?.persist?.();
  } catch (e) {
    $('#view').innerHTML = `<div class="page"><h1>${H`폰 저장소 열기 실패`}</h1><p>${H`비공개 브라우징 끄고 다시 열기`}</p></div>`;
    return;
  }
  speak();
  sync();
  freshRates();
  if (!('serviceWorker' in navigator)) return;
  // 새 버전은 뒤에서 받아 두고, 다음에 열 때 저절로 바뀐다. 바로 바꾸고 싶으면 누르면 된다.
  const had = navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (had) toast(T`새 버전`, () => location.reload(), T`적용`); });
  const reg = await navigator.serviceWorker.register('sw.js').catch(() => null);
  document.addEventListener('visibilitychange', () => { if (reg && !document.hidden) reg.update().catch(() => {}); });
})();
