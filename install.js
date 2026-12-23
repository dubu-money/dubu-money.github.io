/* 설치 안내. 폰 연결 정보는 주소의 # 뒤에만 있어서 어느 서버에도 보내지 않는다. */
const root = document.documentElement, el = (id) => document.getElementById(id);
root.lang = /^ko/i.test(navigator.language) ? 'ko' : 'en';
const title = () => { document.title = root.lang === 'ko' ? '두부 설치' : 'Install Dubu'; };
title();
el('lang').onclick = () => { root.lang = root.lang === 'ko' ? 'en' : 'ko'; title(); };

const onPhone = /iPhone|iPod|Android/.test(navigator.userAgent);
el('onphone').hidden = !onPhone;
const pick = (v) => { root.dataset.phone = v; document.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.phone === v)); };
document.querySelectorAll('.seg button').forEach((b) => { b.onclick = () => pick(b.dataset.phone); });
for (const id of ['first', 'first-en']) el(id).onclick = (e) => { e.preventDefault(); pick('android'); document.querySelector('.seg').scrollIntoView({ behavior: 'smooth' }); };
pick(/Android/.test(navigator.userAgent) ? 'android' : 'iphone');
el('send').onclick = async () => {
  const url = location.origin + location.pathname;
  try { await (navigator.share ? navigator.share({ url }) : navigator.clipboard.writeText(url)); } catch (e) { /* 보내지 않고 닫음 */ }
};

function draw(text) {
  const code = qrcode(0, 'L');
  code.addData(text);
  code.make();
  return code.createSvgTag({ cellSize: 4, margin: 8, scalable: true, title: 'QR', alt: 'QR' });
}
el('apkscan').hidden = onPhone;
el('apkqr').innerHTML = draw(new URL('dubu.apk', location.href).href.split('#')[0]);

function show() {
  const ready = /^#s=[\w+/=]+&w=[^&\s]+$/.test(location.hash);
  el('phone').hidden = !ready;
  el('computer').hidden = ready;
  if (!ready) return;
  const link = new URL('./', location.href).href + location.hash;
  el('open').href = link;
  el('open').hidden = !onPhone;
  el('scan').hidden = onPhone;
  el('qr').innerHTML = draw(link);
}
show();
addEventListener('hashchange', show);
