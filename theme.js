'use strict';
/* 고른 색 하나에서 앱 전체 색을 만든다. 밝기와 색감을 따로 다루려고 OKLCH로 계산한다. */
const Theme = (() => {
  const toLin = (v) => (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  const toGam = (v) => (v <= .0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - .055);
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  function lch(hex) {
    const [r, g, b] = rgb(hex).map(toLin);
    const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b), m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b), s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
    const A = 1.9779984951 * l - 2.428592205 * m + .4505937099 * s, B = .0259040371 * l + .7827717662 * m - .808675766 * s;
    return { L: .2104542553 * l + .793617785 * m - .0040720468 * s, C: Math.hypot(A, B), H: (Math.atan2(B, A) * 180 / Math.PI + 360) % 360 };
  }
  /** 화면이 낼 수 없는 색이면 낼 수 있을 때까지 채도를 낮춘다. */
  function hex(L, C, H) {
    for (let c = C; ; c = Math.max(0, c - .004)) {
      const a = c * Math.cos(H * Math.PI / 180), b = c * Math.sin(H * Math.PI / 180);
      const l = (L + .3963377774 * a + .2158037573 * b) ** 3, m = (L - .1055613458 * a - .0638541728 * b) ** 3, s = (L - .0894841775 * a - 1.291485548 * b) ** 3;
      const v = [4.0767416621 * l - 3.3077115913 * m + .2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - .3413193965 * s, -.0041960863 * l - .7034186147 * m + 1.707614701 * s];
      if (c === 0 || v.every((x) => x > -.0005 && x < 1.0005)) return '#' + v.map((x) => Math.round(clamp(toGam(clamp(x, 0, 1)), 0, 1) * 255).toString(16).padStart(2, '0')).join('');
    }
  }
  const lum = (h) => { const [r, g, b] = rgb(h).map(toLin); return .2126 * r + .7152 * g + .0722 * b; };
  const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
  /** 바탕과 대비가 충분해질 때까지 밝기만 옮긴다. */
  function readable(c, on, step, need = 4.5) {
    let L = c.L, out = hex(L, c.C, c.H);
    while (contrast(out, on) < need && L > .05 && L < .98) { L += step; out = hex(L, c.C, c.H); }
    return out;
  }

  const COLORS = 16; // 카테고리 색의 수
  const TURN = { comp: 180, split: 150, near: 60 };
  /** 짝이 되는 색. 색을 구별하기 어려운 사람도 알아보게 밝기도 조금 다르게 한다. */
  function partner(c, match) {
    const gray = c.C < .03;
    const L = clamp(c.L, .5, .74);
    return { L: L > .64 ? L - .13 : L + .15, C: gray ? .1 : clamp(c.C, .09, .16), H: gray ? 40 : (c.H + (TURN[match] || 180)) % 360 };
  }

  function make(color, match) {
    const c = lch(color), p = partner(c, match), H = c.H, k = Math.min(1, c.C / .08);
    const n = (L, C) => hex(L, C * k, H), both = (a, b) => `light-dark(${a}, ${b})`;
    const main = readable({ ...c, L: Math.min(c.L, .62) }, '#ffffff', -.01), night = readable({ ...c, L: Math.max(c.L, .74) }, n(.2, .02), .01);
    const v = {
      bg: both('#ffffff', n(.18, .014)), card: both('#ffffff', n(.235, .018)), ink: both(n(.24, .03), n(.96, .008)), soft: both(n(.5, .03), n(.74, .025)),
      tint: both(n(.965, .011), n(.255, .022)), raise: both('#ffffff', n(.37, .035)), line: both(n(.925, .014), n(.31, .022)), edge: both(n(.83, .028), n(.44, .035)),
      main: both(main, night), 'on-main': both('#ffffff', n(.2, .02)), pa: hex(clamp(c.L, .5, .74), c.C, H), pb: hex(p.L, p.C, p.H),
      hush: both(hex(.94, Math.min(p.C, .045), p.H), hex(.32, Math.min(p.C, .05), p.H)),
    };
    v['on-pb'] = contrast(v.pb, '#17181c') > contrast(v.pb, '#ffffff') ? '#17181c' : '#ffffff';
    // 통계의 카테고리 색. 옆 색과 색감도 밝기도 다르게 번갈아 놓는다.
    [0, 180, 60, 240, 120, 300, 30, 210].forEach((t, i) => {
      const C = clamp(c.C * 1.25, .1, .15);
      let h = (H + t) % 360;
      if (i % 2 === 0 && h > 38 && h < 115) h = 38; // 어두운 노랑은 탁한 갈색이 되므로 벽돌색으로 옮긴다
      v['c' + (i + 1)] = both(hex(i % 2 ? .76 : .6, C, h), hex(i % 2 ? .69 : .52, C, h));
    });
    // 앞 색과 너무 비슷한 것과 아홉째부터는, 이미 쓴 색과 가장 멀리 떨어진 색으로 고른다.
    const lab = (h) => { const x = lch(h), r = x.H * Math.PI / 180; return [x.L, x.C * Math.cos(r), x.C * Math.sin(r)]; };
    const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]), C = clamp(c.C * 1.25, .1, .15), spare = [];
    for (const L of [.45, .6, .74, .84]) for (let h = 0; h < 360; h += 15) if (L > .65 || h < 38 || h > 115) spare.push({ L, h, at: lab(hex(L, C, h)), near: 9 });
    const use = (at) => { for (const x of spare) x.near = Math.min(x.near, far(x.at, at)); };
    use(lab('#8f8f98'));
    const old = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => lab(v['c' + n].match(/#\w{6}/)[0])), keep = old.map((a, n) => old.slice(0, n).every((b) => far(a, b) >= .07));
    old.forEach((a, n) => { if (keep[n]) use(a); });
    for (let n = 1; n <= COLORS; n++) {
      if (keep[n - 1]) continue;
      const best = spare.reduce((a, b) => (b.near > a.near ? b : a));
      v['c' + n] = both(hex(best.L, C, best.h), hex(Math.max(.42, best.L - .06), C, best.h));
      use(best.at);
    }
    return v;
  }
  const apply = (color, match) => Object.entries(make(color, match)).forEach(([k, x]) => document.documentElement.style.setProperty('--' + k, x));
  const pair = (color, match) => { const v = make(color, match); return [v.pa, v.pb]; };
  return { make, apply, pair, contrast, lch, COLORS };
})();
if (typeof module !== 'undefined') module.exports = Theme;
