/* 앱 잠금. 폰의 Face ID나 암호로 여니 따로 외울 비밀번호가 없다. 화면을 가리는 것이고, 폰에 저장된 내역을 암호로 바꾸지는 않는다.
   폰을 바꾸거나 패스키를 지워도 '다시 등록'이 폰 암호를 다시 물으니 주인은 늘 열 수 있다. */
const LOCK_AFTER = 60000; // 단축어나 은행 앱에 잠깐 다녀오는 동안은 묻지 않는다
/** 앱 아이콘과 같은 그림 */
const TOFU = '<svg viewBox="0 0 512 512" aria-hidden="true"><rect width="512" height="512" rx="114" fill="#8977AD"/><g stroke-linejoin="round" stroke-width="26"><path d="M83 226L141 172H235V392H83Z" fill="#E6D9C4" stroke="#E6D9C4"/><path d="M83 236H235V392H83Z" fill="#FFF8EC" stroke="#FFF8EC"/><path d="M277 226L335 172H429V392H277Z" fill="#8E9F60" stroke="#8E9F60"/><path d="M277 236H429V392H277Z" fill="#A9B978" stroke="#A9B978"/></g>'
  + [159, 353].map((x) => `<g transform="translate(${x} 304) scale(1.15)" fill="none" stroke="#3F3256" stroke-width="9" stroke-linecap="round"><circle cx="-26" r="8.5" fill="#3F3256" stroke="none"/><circle cx="26" r="8.5" fill="#3F3256" stroke="none"/><path d="M-11 12Q0 24 11 12"/></g>`).join('')
  + '<path d="M256 142C222 116 216 100 216 88C216 64 245 60 256 81C267 60 296 64 296 88C296 100 290 116 256 142Z" fill="#FFF8EC"/></svg>';
let locked = false, awayAt = 0, canLock = false, proving = false;

const bytes = (n) => crypto.getRandomValues(new Uint8Array(n));
const toText = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const toBytes = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** 폰 주인인지 폰이 확인한다. 등록하거나(fresh) 등록한 것으로 열고, 성공하면 등록한 것의 id를 준다. */
async function prove(fresh) {
  if (DEMO) return 'demo';
  if (proving) return '';
  proving = true;
  try {
    const user = local.lockUser ||= toText(bytes(16));
    const c = await (fresh
      ? navigator.credentials.create({ publicKey: { challenge: bytes(32), rp: { name: T`두부` }, user: { id: toBytes(user), name: T`두부`, displayName: T`두부` }, pubKeyCredParams: [-7, -257].map((alg) => ({ type: 'public-key', alg })), authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' } } })
      : navigator.credentials.get({ publicKey: { challenge: bytes(32), allowCredentials: [{ type: 'public-key', id: toBytes(local.lock), transports: ['internal'] }], userVerification: 'required' } }));
    // 33번째 바이트의 4는 얼굴이나 암호를 정말 확인했다는 표시다.
    const data = c.response.authenticatorData || c.response.getAuthenticatorData?.();
    return data && !(new Uint8Array(data)[32] & 4) ? '' : toText(c.rawId);
  } catch (e) { return ''; } finally { proving = false; }
}

/** 화면을 가린다. 잠갔을 때만 여는 단추가 나온다. */
function cover() {
  const d = $('#lock');
  d.innerHTML = `<div>${TOFU}<h1>${H`두부`}</h1>${locked ? `<button class="btn" id="unlock">${H`열기`}</button><button class="soft" id="relock" hidden>${H`다시 등록`}</button>` : ''}</div>`;
  if (!d.open) d.showModal();
  if (!locked) return;
  const open = async (fresh) => {
    const id = await prove(fresh);
    if (!id) { $('#relock').hidden = false; return; }
    if (fresh) { local.lock = id; keepLocal().catch(() => {}); }
    locked = false;
    d.close();
  };
  $('#unlock').onclick = () => open(false);
  $('#relock').onclick = () => open(true);
}

function lockNow() { if (local.lock) { locked = true; cover(); } }

async function setLock(on) {
  const id = await prove(on);
  if (id) { local.lock = on ? id : ''; await keepLocal().catch(() => {}); }
  toast(!id ? T`확인 실패` : on ? T`잠금 켜짐` : T`잠금 꺼짐`);
  draw(true);
}

function startLock() {
  const d = $('#lock');
  d.addEventListener('cancel', (e) => e.preventDefault());
  d.addEventListener('close', () => { if (locked) cover(); });
  // 다른 앱으로 가는 순간 가려서 앱 전환 화면에도 내역이 보이지 않게 한다.
  document.addEventListener('visibilitychange', () => {
    if (!local.lock) return;
    if (document.hidden) { awayAt = Date.now(); if (!proving) cover(); return; }
    if (!locked && Date.now() - awayAt >= LOCK_AFTER) lockNow();
    else if (!locked && d.open) d.close();
  });
  if (DEMO) canLock = true;
  else self.PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable?.().then((ok) => { canLock = ok; if (ok) draw(); }).catch(() => {});
}
