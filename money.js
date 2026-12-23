/* 돈 단위와 환율. 내역에는 낸 그대로의 금액(amt)과 단위(cur)를 늘 남기고, 메인 단위로 바꾼 값(cents, base)을 따로 둔다.
   그래서 메인 단위를 나중에 바꿔도 처음 금액에서 다시 계산할 수 있다. 금액은 모두 100을 곱한 정수다. */
const CURS = 'CAD KRW USD EUR JPY GBP AUD NZD CNY HKD TWD SGD THB VND PHP IDR MYR INR MXN BRL ARS CLP COP PEN CHF SEK NOK DKK ISK PLN CZK HUF RON TRY ILS AED SAR QAR EGP ZAR KES NGN MAD PKR BDT LKR KZT UAH'.split(' ');

/** 이 폰이 있는 곳의 돈. 폰 언어보다 시간대가 사는 나라를 잘 알려 준다. */
function homeCur(zone = Intl.DateTimeFormat().resolvedOptions().timeZone || '') {
  const city = zone.split('/').pop();
  const byCity = {
    KRW: 'Seoul', JPY: 'Tokyo', GBP: 'London', CNY: 'Shanghai Urumqi', HKD: 'Hong_Kong', TWD: 'Taipei', SGD: 'Singapore', THB: 'Bangkok', VND: 'Ho_Chi_Minh Saigon', PHP: 'Manila', IDR: 'Jakarta Makassar', MYR: 'Kuala_Lumpur', INR: 'Kolkata Calcutta',
    CAD: 'Vancouver Toronto Edmonton Winnipeg Halifax Montreal Regina St_Johns Moncton Whitehorse Yellowknife Iqaluit Glace_Bay Goose_Bay Swift_Current Dawson Dawson_Creek Fort_Nelson Creston Cambridge_Bay Inuvik Rankin_Inlet Resolute Thunder_Bay Atikokan Rainy_River Nipigon Pangnirtung Blanc-Sablon',
    MXN: 'Mexico_City Cancun Monterrey Tijuana', BRL: 'Sao_Paulo Bahia Fortaleza Manaus', CLP: 'Santiago', COP: 'Bogota', PEN: 'Lima', ARS: 'Buenos_Aires', CHF: 'Zurich', SEK: 'Stockholm', NOK: 'Oslo', DKK: 'Copenhagen', ISK: 'Reykjavik', PLN: 'Warsaw', CZK: 'Prague', HUF: 'Budapest', RON: 'Bucharest', TRY: 'Istanbul', UAH: 'Kyiv Kiev',
    ILS: 'Jerusalem', AED: 'Dubai', SAR: 'Riyadh', QAR: 'Qatar', EGP: 'Cairo', ZAR: 'Johannesburg', KES: 'Nairobi', NGN: 'Lagos', MAD: 'Casablanca', PKR: 'Karachi', BDT: 'Dhaka', LKR: 'Colombo', KZT: 'Almaty', NZD: 'Auckland Chatham',
  };
  return Object.keys(byCity).find((c) => byCity[c].split(' ').includes(city)) || (/^Australia\//.test(zone) ? 'AUD' : /^Europe\//.test(zone) ? 'EUR' : 'USD');
}

/** 날짜마다의 환율을 1유로 기준으로 받는다. 원화처럼 단위가 작은 돈도 자릿수를 잃지 않고 서로 바꿀 수 있다. */
async function loadRates(curs, from, to) {
  const start = new Date(from + 'T12:00Z');
  start.setUTCDate(start.getUTCDate() - 10); // 휴일에는 바로 앞 날의 환율을 쓴다
  const r = await fetch(`https://api.frankfurter.dev/v2/rates?base=EUR&quotes=${curs.join(',')}&from=${start.toISOString().slice(0, 10)}&to=${to}`);
  if (!r.ok) throw new Error('rates ' + r.status);
  const table = { EUR: [['0000', 1]] };
  (await r.json()).forEach((x) => { if (x.quote !== 'EUR' && x.rate > 0) (table[x.quote] = table[x.quote] || []).push([x.date, x.rate]); });
  Object.values(table).forEach((a) => a.sort((x, y) => (x[0] < y[0] ? -1 : 1)));
  return table;
}
/** 적은 금액을 읽는다. 쉼표나 점 뒤가 한두 자리면 소수, 세 자리면 천 단위다. 숫자가 아니면 NaN. */
function readAmount(text) {
  const m = text.replace(/[\s$₩€£¥]/g, '').match(/^((?:\d+|\d{1,3}(?:[.,]\d{3})+)?)(?:[.,](\d{0,2}))?$/);
  return m && (m[1] || m[2]) ? Math.round(Number(m[1].replace(/[.,]/g, '') + '.' + (m[2] || 0)) * 100) : NaN;
}
const rateOn = (table, cur, date) => (table[cur] || []).filter(([d]) => d <= date).pop()?.[1] || 0;
/** from 돈 1이 to 돈으로 얼마인지. 모르면 0. */
const cross = (table, from, to, date) => { const a = rateOn(table, from, date), b = rateOn(table, to, date); return a && b ? b / a : 0; };
