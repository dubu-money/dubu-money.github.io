/* 다른 가계부 앱에서 내보낸 파일(CSV, 엑셀)을 읽어 내역으로 바꾼다. 어느 칸이 무엇인지는 머리글로 짐작하고 사람이 고칠 수 있다. */

/* ---------- 파일 읽기 ---------- */
function readCsv(text) {
  const first = text.slice(0, 2000), sep = ['\t', ';', ','].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c; else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === sep) { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.map((r) => r.map((v) => v.trim())).filter((r) => r.some(Boolean));
}

/** 엑셀 파일은 XML을 묶은 zip이다. 필요한 글과 숫자만 꺼낸다. */
async function readXlsx(buffer) {
  const v = new DataView(buffer), u8 = new Uint8Array(buffer), files = {};
  let end = buffer.byteLength - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('zip');
  for (let n = v.getUint16(end + 10, true), at = v.getUint32(end + 16, true); n > 0; n--) {
    const len = v.getUint16(at + 28, true), name = new TextDecoder().decode(u8.subarray(at + 46, at + 46 + len));
    files[name] = { how: v.getUint16(at + 10, true), size: v.getUint32(at + 20, true), at: v.getUint32(at + 42, true) };
    at += 46 + len + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
  }
  const xml = async (name) => {
    const f = files[name];
    if (!f) return null;
    const from = f.at + 30 + v.getUint16(f.at + 26, true) + v.getUint16(f.at + 28, true), raw = u8.subarray(from, from + f.size);
    const text = f.how ? await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text() : new TextDecoder().decode(raw);
    return new DOMParser().parseFromString(text, 'text/xml');
  };
  const all = (node, tag) => [...node.getElementsByTagNameNS('*', tag)];
  const words = (node) => all(node, 't').filter((t) => t.parentNode.localName !== 'rPh').map((t) => t.textContent).join('');
  const shared = await xml('xl/sharedStrings.xml'), pool = shared ? all(shared, 'si').map(words) : [];
  const sheets = [];
  for (const name of Object.keys(files).filter((n) => /^xl\/worksheets\/[^/]+\.xml$/.test(n)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
    sheets.push(all(await xml(name), 'row').map((r) => {
      const row = [];
      all(r, 'c').forEach((c, i) => {
        const ref = (c.getAttribute('r') || '').replace(/\d/g, ''), col = ref ? [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : i;
        const type = c.getAttribute('t'), value = all(c, 'v')[0]?.textContent ?? '';
        row[col] = (type === 's' ? pool[value] || '' : type === 'inlineStr' ? words(c) : value).trim();
      });
      return Array.from(row, (x) => x || '');
    }).filter((r) => r.some(Boolean)));
  }
  return sheets;
}

async function readFile(file) {
  const buffer = await file.arrayBuffer(), head = new Uint8Array(buffer.slice(0, 4));
  if (head[0] === 0x50 && head[1] === 0x4b) return readXlsx(buffer);
  if (head[0] === 0xd0 || head[0] === 0x25) throw new Error('old'); // 옛 엑셀(.xls)과 PDF
  let text;
  try { text = new TextDecoder(head[0] === 0xff ? 'utf-16le' : 'utf-8', { fatal: true }).decode(buffer); } catch (e) { text = new TextDecoder('euc-kr').decode(buffer); }
  return [readCsv(text)];
}

/* ---------- 칸 짐작하기 ---------- */
const COLS = {
  date: /^(날짜|일자|일시|거래일|사용일|기간|date|day|time ?stamp)/i,
  income: /^(수입|입금|번 ?돈|income|credit|deposit)/i,
  amount: /^(금액|지출|출금|쓴 ?돈|비용|가격|amount|price|cost|total|expense|debit|withdrawal|spent|value)/i,
  type: /^(구분|유형|종류|타입|수입.?지출|지출.?수입|type|kind|transaction type|income.?expense)/i,
  cat: /(카테고리|분류|항목|category)/i,
  memo: /^(내용|메모|설명|상세|제목|적요|사용처|가게|가맹점|이름|memo|note|description|detail|title|merchant|payee|name)/i,
  who: /(누가|작성자|사용자|멤버|소유|결제자|주체|^who|paid by|user|member|person|owner|spender)/i,
  cur: /(통화|화폐|단위|currency)/i,
};
/** 시트들에서 머리글이 있는 표를 찾는다. 달마다 시트가 나뉘어 있어도 머리글이 같으면 이어 붙인다. */
function findTable(sheets) {
  const score = (row) => Object.values(COLS).filter((re) => row.some((c) => re.test(c))).length;
  const tables = sheets.map((rows) => {
    const top = rows.slice(0, 20), at = top.reduce((best, r, i) => (score(r) > (best < 0 ? 1 : score(top[best])) ? i : best), -1);
    return { head: at < 0 ? [] : rows[at], rows: rows.slice(at + 1) };
  }).filter((t) => t.rows.length);
  if (!tables.length) return null;
  const best = tables.reduce((a, b) => (score(b.head) > score(a.head) || (score(b.head) === score(a.head) && b.rows.length > a.rows.length) ? b : a));
  const rows = tables.filter((t) => t.head.join('|') === best.head.join('|')).flatMap((t) => t.rows);
  const width = Math.max(best.head.length, ...rows.slice(0, 200).map((r) => r.length));
  return { head: Array.from({ length: width }, (_, i) => best.head[i] || ''), rows };
}
function guessCols({ head, rows }) {
  const used = new Set(), map = {};
  const take = (k, i) => { map[k] = i; if (i >= 0) used.add(i); };
  ['date', 'type', 'cat', 'who', 'cur', 'income', 'amount', 'memo'].forEach((k) => take(k, head.findIndex((h, i) => !used.has(i) && COLS[k].test(h))));
  const like = (test) => head.findIndex((h, i) => !used.has(i) && rows.slice(0, 50).filter((r) => test(r[i] || '')).length > Math.min(rows.length, 50) * .8);
  if (map.date < 0) take('date', like((v) => /\d[-./년]\s?\d/.test(v) && !!readDate(v)));
  if (map.amount < 0 && map.income < 0) take('amount', like((v) => !!readMoney(v)));
  if (map.memo < 0) take('memo', like((v) => !!v && !readMoney(v)));
  return map;
}
const two2 = (n) => String(n).padStart(2, '0');
/** 여러 모양의 날짜를 읽는다. dayFirst면 3/12를 12월 3일로 본다. */
function readDate(v, dayFirst) {
  let m, y, mo, d;
  if (/^\d{5}(\.\d+)?$/.test(v)) { // 엑셀은 날짜를 1900년부터 센 날수로 담는다
    const t = new Date(Math.round((Number(v) - 25569) * 86400) * 1000).toISOString();
    return { date: t.slice(0, 10), time: /\./.test(v) ? t.slice(11, 16) : '' };
  }
  if ((m = v.match(/(\d{4})\s?[-./년]\s?(\d{1,2})\s?[-./월]\s?(\d{1,2})/)) || (m = v.match(/^(20\d\d)(\d\d)(\d\d)$/))) [, y, mo, d] = m;
  else if ((m = v.match(/^(\d{1,2})[-./](\d{1,2})[-./](\d{4}|\d{2})\b/))) [y, mo, d] = [m[3].length === 2 ? '20' + m[3] : m[3], m[dayFirst ? 2 : 1], m[dayFirst ? 1 : 2]];
  else if (/[a-z]{3}/i.test(v) && !Number.isNaN(Date.parse(v))) { const t = new Date(v); [y, mo, d] = [t.getFullYear(), t.getMonth() + 1, t.getDate()]; } else return null;
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== Number(d)) return null;
  const t = v.match(/(오전|오후|AM|PM)?\s?(\d{1,2}):(\d{2})(?::\d{2})?\s?(AM|PM)?/i), half = t && (t[1] || t[4] || '');
  const hour = t && (/오후|pm/i.test(half) ? Number(t[2]) % 12 + 12 : /오전|am/i.test(half) ? Number(t[2]) % 12 : Number(t[2]));
  return { date: `${y}-${two2(mo)}-${two2(d)}`, time: t && hour < 24 ? two2(hour) + ':' + t[3] : '' };
}
/** 1,234.50 / (12.00) / -₩5,000 같은 글을 100을 곱한 정수로 읽는다. 숫자가 아니면 0. */
function readMoney(v) {
  // 12,50이나 1.234,56처럼 쉼표가 소수점인 나라의 숫자
  if (/,\d{1,2}(?![\d,.])/.test(v)) v = v.replace(/\./g, '').replace(/,(?=\d{1,2}(?!\d))/, '.');
  const s = v.replace(/[\s,]/g, '').replace(/^([-+(]*)(?:[A-Z]{2,3})?[$₩￦€£¥]?/i, '$1').replace(/(원|円|[$₩￦€£¥]|[A-Z]{3})(\)?)$/i, '$2');
  const m = s.match(/^(\(|[-+]?)[$₩￦€£¥]?(\d+(?:\.\d+)?)\)?$/);
  return m ? Math.round(Number(m[2]) * 100) * (m[1] === '-' || m[1] === '(' ? -1 : 1) : 0;
}
function hash(text) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (const ch of text) { const c = ch.codePointAt(0); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (b >>> 0).toString(36) + (a >>> 0).toString(36);
}

/** 표를 내역으로 바꾼다. 같은 파일을 다시 넣어도 id가 같아서 두 번 들어가지 않는다. */
function toEntries({ rows }, map, cur) {
  const at = (r, k) => (map[k] >= 0 ? r[map[k]] || '' : '');
  const dayFirst = rows.some((r) => Number(at(r, 'date').match(/^(\d{1,2})[-./]\d{1,2}[-./]\d{2,4}\b/)?.[1]) > 12);
  const signed = map.type < 0 && map.income < 0 && rows.some((r) => readMoney(at(r, 'amount')) < 0);
  const seen = {}, list = [];
  let bad = 0;
  rows.forEach((r) => {
    const day = readDate(at(r, 'date'), dayFirst), inc = map.income >= 0 ? readMoney(at(r, 'income')) : 0, spent = readMoney(at(r, 'amount'));
    const kind = at(r, 'type'), amt = Math.abs(inc || spent);
    if (!day || !amt || /이체|transfer/i.test(kind)) { bad++; return; }
    const type = inc || /수입|입금|번 ?돈|income|credit|deposit/i.test(kind) || (signed && spent > 0) ? 'in' : 'out';
    const code = at(r, 'cur').toUpperCase();
    const e = { ...day, type, amt, cur: CURS.includes(code) ? code : cur, cat: at(r, 'cat').slice(0, 30), memo: at(r, 'memo').slice(0, 200), who: at(r, 'who') };
    const key = [e.date, e.time, type, amt, e.cat, e.memo, e.who].join('|');
    seen[key] = (seen[key] || 0) + 1;
    list.push({ ...e, id: 'i' + hash(key + '|' + seen[key]) });
  });
  return { list, bad };
}

/* ---------- 불러오기 창 ---------- */
let job = null; // { table, map, cur, who }
const sharedWho = (v) => (!v && !duo() ? me() : /함께|같이|공동|공용|우리|both|shared|joint|together/i.test(v) || !v ? 'both' : v === cfg('name_' + me()) ? me() : v === cfg('name_' + other()) ? other() : 'both');
function importForm() {
  const d = $('#sheet'), head = `<div class="row"><h2>${H`파일 가져오기`}</h2><button type="button" class="soft" data-act="close">${H`닫기`}</button></div>`;
  if (!job) {
    d.innerHTML = `${head}<p class="soft">${H`엑셀(xlsx), CSV`}</p>
      <label class="btn wide file">${H`파일 선택`}<input type="file" id="file" accept=".csv,.tsv,.txt,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"></label><p id="lerr" role="alert" style="color:var(--warn)"></p>
      <h2 style="margin-top:20px">${H`AI로 변환`}</h2><p class="soft">${H`프롬프트 + 파일을 AI 채팅에 → 답 붙여넣기. 파일 내용이 AI에 전달됨`}</p>
      <div class="btns"><button class="btn line grow" data-act="importask">${H`프롬프트 복사`}</button><button class="btn line grow" data-act="template">${H`템플릿`}</button></div>
      <label class="top" for="itext">${H`AI 답`}</label><textarea id="itext" class="field" rows="4" spellcheck="false"></textarea>
      <button class="btn wide" style="margin-top:10px" data-act="importtext">${H`읽기`}</button>`;
  } else {
    const { table, map } = job, { list, bad } = toEntries(table, map, job.cur);
    const pick = (k, name) => `<label class="row"><span class="grow">${name}</span><select data-col="${k}"><option value="-1">${H`없음`}</option>${table.head.map((h, i) => `<option value="${i}" ${map[k] === i ? 'selected' : ''}>${esc(h || T`${i + 1}번째 칸`)}</option>`).join('')}</select></label>`;
    const people = [...new Set(list.map((e) => e.who))].filter(Boolean).slice(0, 12), days = list.map((e) => e.date).sort();
    d.innerHTML = `${head}<strong>${list.length ? H`${list.length}건, ${days[0]} ~ ${days.at(-1)}` : H`날짜, 금액 칸 선택`}</strong>${bad ? `<p class="soft">${H`제외 ${bad}줄 (날짜나 금액 없음)`}</p>` : ''}
      ${list.slice(0, 3).map((e) => `<div class="row sample"><span class="grow">${esc(e.memo || e.cat)}<br><span class="soft">${esc([e.date, e.cat, e.who].filter(Boolean).join(', '))}</span></span><b class="num ${e.type === 'in' ? 'in' : ''}">${e.type === 'in' ? '+' : ''}${money(e.amt, e.cur)}</b></div>`).join('')}
      <h2 style="margin-top:20px">${H`칸 맞추기`}</h2><div class="card rows">${pick('date', H`날짜`)}${pick('amount', H`금액`)}${pick('income', H`번 돈 (별도 칸)`)}${pick('type', H`번 돈, 쓴 돈 구분`)}${pick('cat', H`카테고리`)}${pick('memo', H`내용`)}${pick('who', H`누가`)}
        <label class="row"><span class="grow">${H`돈 단위`}</span><select id="jobcur">${CURS.map((c) => `<option ${c === job.cur ? 'selected' : ''}>${c}</option>`).join('')}</select></label></div>
      ${people.length ? `<h2 style="margin-top:20px">${H`사람`}</h2><div class="card rows">${people.map((p) => `<label class="row"><span class="grow">${esc(p)}</span><select data-person="${esc(p)}">${whos().map(([w, n]) => `<option value="${w}" ${(job.who[p] || sharedWho(p)) === w ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></label>`).join('')}</div>` : ''}
      <div class="btns"><button class="btn line" data-act="importnew">${H`다른 파일`}</button><button class="btn grow" data-act="importgo" ${list.length ? '' : 'disabled'}>${H`${list.length}건 가져오기`}</button></div>`;
  }
  if (!d.open) d.showModal();
}
async function takeSheets(get) {
  try {
    const table = findTable(await get());
    if (!table?.rows.some((r) => r.some((v) => readDate(v) || readDate(v, true)))) throw new Error('no dates');
    job = { table, map: guessCols(table), cur: main(), who: {} };
    importForm();
  } catch (e) { $('#lerr').textContent = T`읽기 실패, 아래 AI 변환 이용`; }
}
function runImport() {
  const { list } = toEntries(job.table, job.map, job.cur), made = {}, m = main();
  const catOf = (e) => {
    if (!e.cat) return '';
    const key = e.type + e.cat, same = cats(e.type).find((c) => catLabel(c) === e.cat || c.name === e.cat);
    if (same) return same.id;
    made[key] = made[key] || { id: 'c' + hash(key), kind: 'cat', name: e.cat, dir: e.type, order: Math.max(0, ...cats(e.type).map((c) => c.order)) + Object.keys(made).length + 1 };
    return made[key].id;
  };
  const recs = list.map(({ who, ...e }) => ({ ...e, kind: 'tx', cat: catOf(e), who: job.who[who] || sharedWho(who), by: me(), pend: false, ...(e.cur === m ? { cents: e.amt, base: m } : { cents: 0, base: '' }) }));
  put(...Object.values(made), ...recs);
  job = null;
  $('#sheet').close();
  toast(T`${recs.length}건 가져옴`, () => put(...[...recs, ...Object.values(made)].map((r) => ({ ...r, deleted: true }))));
}

/* ---------- AI에게 맡기기 ---------- */
const TEMPLATE = '날짜,구분,금액,단위,카테고리,내용,누가\n2026-01-31,쓴 돈,84.20,CAD,장보기,한남마트,함께\n2026-01-31,번 돈,2150.00,CAD,월급,1월 월급,User 1\n';
/** 어떤 AI에게나 줄 수 있게 영어로 쓴다. */
const askAi = () => `Convert the attached budget export into CSV using exactly this template:

${TEMPLATE}
Rules:
- Keep the header row exactly as it is. One row per entry. Do not skip, merge or add up any entries, and leave out total rows.
- 날짜: YYYY-MM-DD, with HH:MM after it if the time is known.
- 구분: 번 돈 for income, 쓴 돈 for spending. Leave out transfers between own accounts.
- 금액: a positive number with no symbol and no thousands separator.
- 단위: the three-letter currency code. Use ${main()} if the file does not say.
- 카테고리: keep the original category name. If there is none, pick the closest of: ${[...cats(), ...cats('in')].map(catLabel).join(', ')}.
- 누가: the person's name as written in the file, or 함께 if shared or unknown.
- Put double quotes around any text that contains a comma.
Reply with the CSV only, and if it is too long for one reply, make a CSV file I can download.`;
async function giveTemplate() {
  const file = new File(['\ufeff' + TEMPLATE], 'budget-template.csv', { type: 'text/csv' });
  if (navigator.canShare?.({ files: [file] })) { navigator.share({ files: [file] }).catch(() => {}); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
/** AI의 답에서 설명과 코드 표시를 걷어 내고 표만 남긴다. */
const tableText = (text) => (text.match(/```[^\n]*\n([\s\S]*?)```/)?.[1] || text).trim();
