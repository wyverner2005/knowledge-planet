// 行動羅盤 Action Compass v2 — 前端主程式
//
// 流程：載入 Firebase → 監聽登入狀態 →
//   未登入：只顯示封面與 Google 登入按鈕，不讀任何私人資料。
//   已登入：先向 Firestore 讀 meta/migration 驗證權限（Security Rules 只放行指定 UID）。
//     ‧ permission-denied → 顯示「此帳號無權限」與 UID、可登出。
//     ‧ 通過 → 才載入網站連結、行動工具、AI 額度、待辦，並開始即時同步。
//   登出：取消所有監聽、清掉畫面上的私人內容。
//
// 所有使用者資料都以 textContent 寫入 DOM（不使用 innerHTML 插入資料），避免 XSS。
// Firestore 使用預設記憶體快取，不在裝置上持久化私人資料。

import { firebaseConfig, LEGACY } from './firebase-config.js';

const SDK = 'https://www.gstatic.com/firebasejs/13.4.0';
const params = new URLSearchParams(location.search);
const IS_LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
// 本機開發專用：?emulator 連到 Firebase Emulator（正式網址不會啟用）
const EMULATOR = IS_LOCAL && params.has('emulator');
const CONFIG = EMULATOR
  ? { apiKey: 'demo-key', authDomain: 'localhost', projectId: params.get('project') || 'demo-action-compass', appId: 'demo-app' }
  : firebaseConfig;

const MIGRATION_VERSION = 2;
const STALE_MS = 48 * 60 * 60 * 1000;

// ---------- 小工具 ----------
const $ = (id) => document.getElementById(id);
function h(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'html') node.innerHTML = v; // 只用於本檔內建的 SVG 圖示
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k in node && typeof v !== 'string') node[k] = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null) node.append(kid);
  return node;
}
const fmtTime = (ms) => new Date(ms).toLocaleString('zh-TW', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const normText = (s) => String(s || '').replace(/\s+/g, ' ').trim();
function hash(str) { // FNV-1a，產生穩定的舊資料 ID
  let x = 0x811c9dc5;
  for (const ch of str) { x ^= ch.codePointAt(0); x = Math.imul(x, 0x01000193) >>> 0; }
  return x.toString(36);
}
function download(name, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const errText = (e) => (e && (e.code || e.message)) || '未知錯誤';

// ---------- 圖示（內建、可信任的 SVG） ----------
const P = {
  chart: '<path d="M4 20V11M10 20V6M16 20v-8M21 20H3"/><rect x="2.5" y="11" width="3" height="9" rx=".6"/><rect x="8.5" y="6" width="3" height="14" rx=".6"/><rect x="14.5" y="12" width="3" height="8" rx=".6"/>',
  mountain: '<path d="M2 19 9 7l4 6 2.5-3.5L22 19Z"/><path d="m7.3 10 1.7 1.6L10.6 10"/>',
  planet: '<circle cx="12" cy="12" r="6"/><path d="M4.2 15.6C1.8 17.6 1.2 19.3 2.2 20c1.7 1.2 7.2-1.3 12.3-5.6s8.1-9.1 6.5-10.3c-.8-.6-2.6-.1-4.8 1.2"/>',
  telescope: '<path d="m4 14 13-6.5 1.6 3.2L5.6 17.2Z"/><path d="m17 7.5 2.6-1.3 1.6 3.2-2.6 1.3M10.5 15l-2.5 6M10.5 15l2.5 6M10 13.2l1.2 2.4"/>',
  trees: '<path d="M8 21v-4M8 17c-3 0-4.5-1.6-4.5-3.6 0-1.6 1-2.6 2-3C5.3 7.6 6.5 5 8 3c1.5 2 2.7 4.6 2.5 7.4 1 .4 2 1.4 2 3 0 2-1.5 3.6-4.5 3.6ZM16.5 21v-3.5M16.5 17.5c2.4 0 3.8-1.3 3.8-3 0-1.2-.7-2-1.5-2.4.2-2.2-.8-4.3-2.3-6-1.5 1.7-2.5 3.8-2.3 6"/>',
  arrow: '<path d="M7 17 17 7M8 7h9v9"/>',
  tools: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.1L3 17.7 6.3 21l6.3-6.3a4 4 0 0 0 5.1-5.4l-2.5 2.5-2.4-.6-.6-2.4Z"/><path d="m15 15 5.5 5.5M13 17l2-2"/>',
  scan: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><rect x="8" y="8" width="8" height="8" rx="1"/><path d="M10 11h4M10 13.5h4"/>',
  chev: '<path d="m9 6 6 6-6 6"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5Z"/><path d="m3 12.5 9 5 9-5M3 16.5l9 5 9-5"/>',
  clipboard: '<rect x="5" y="4.5" width="14" height="17" rx="2"/><path d="M9 4.5V3h6v1.5M9 3.5h6v2.5H9Z"/><path d="m8.5 12 1.5 1.5 3-3M8.5 17l1.5 1.5 3-3M15 12.5h1.5M15 17.5h1.5"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  pencil: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16Z"/><path d="m13.5 6.5 4 4"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  logout: '<path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 16l-4-4 4-4M6 12h10"/>',
  check: '<path d="m5 12.5 4.2 4L19 7"/>',
};
const icon = (name, cls = 'icon') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${P[name] || ''}</svg>`;
const iconEl = (name, cls) => { const s = h('span', { html: icon(name, cls) }); return s.firstElementChild; };
const GOOGLE_G = '<svg class="google-g" viewBox="0 0 24 24" aria-hidden="true"><path fill="#EA4335" d="M12 10.2v3.9h5.4c-.2 1.3-1.6 3.8-5.4 3.8-3.2 0-5.9-2.7-5.9-6s2.7-6 5.9-6c1.9 0 3.1.8 3.8 1.5l2.6-2.5C16.8 3.4 14.6 2.4 12 2.4 6.7 2.4 2.4 6.7 2.4 12s4.3 9.6 9.6 9.6c5.5 0 9.2-3.9 9.2-9.4 0-.6-.1-1.1-.2-1.6H12Z"/></svg>';

// ---------- 狀態 ----------
let fb = null;            // { auth, db, A (auth 模組), F (firestore 模組) }
let uid = null;
let unsubs = [];
let tasks = [];
let quotaMode = null;     // 'firestore' | 'legacy'
let legacyTimer = null;
let pendingWrites = 0;
let toastTimer = null;
let migrationShown = false;

function setState(state) {
  document.body.dataset.state = state;
  $('app').hidden = state !== 'ready';
  $('gate').hidden = state === 'ready';
}

// ---------- 帳號控制與閘門 ----------
function renderAccount(user) {
  const box = $('account');
  box.replaceChildren();
  if (!user) return;
  const avatar = h('span', { class: 'avatar', 'aria-hidden': 'true' });
  if (user.photoURL) avatar.append(h('img', { src: user.photoURL, alt: '', referrerpolicy: 'no-referrer' }));
  else avatar.textContent = (user.displayName || user.email || '?').slice(0, 1).toUpperCase();
  box.append(
    h('span', { class: 'account-who', title: user.email || '' }, avatar, h('span', { class: 'account-label', text: '已登入 Google' })),
    h('span', { class: 'account-sep', 'aria-hidden': 'true' }),
    h('button', { class: 'btn-ghost', type: 'button', id: 'logoutBtn', onclick: logout },
      iconEl('logout'), h('span', { text: '登出' })),
  );
}

function renderGate(kind, info = {}) {
  const g = $('gate');
  g.replaceChildren();
  if (kind === 'signed-out') {
    g.append(
      h('button', { class: 'btn btn-gold btn-lg', type: 'button', id: 'loginBtn', onclick: login, html: `${GOOGLE_G}<span>以 Google 帳號登入</span>` }),
      h('p', { text: '私人工作台，僅限授權帳號使用。' }),
    );
    if (info.error) g.append(h('p', { class: 'stale', role: 'alert', text: info.error }));
    if (info.offerRedirect) {
      g.append(h('button', { class: 'btn', type: 'button', onclick: loginRedirect, text: '改用同分頁登入（部分瀏覽器可能不支援）' }));
    }
  } else if (kind === 'checking') {
    g.append(h('p', { class: 'skeleton', text: '正在確認帳號權限…' }));
  } else if (kind === 'denied') {
    g.append(
      h('p', { class: 'gate-title', text: '此 Google 帳號沒有存取權限' }),
      h('p', { text: `目前登入：${info.email || '（無 Email）'}。行動羅盤只開放給指定帳號，私人資料不會載入。` }),
      h('p', { text: '如果這是你本人的帳號，請把下面的 UID 填入 Firestore Security Rules（見設定教學第 7 步）。' }),
      h('code', { id: 'deniedUid', text: info.uid || '' }),
      h('div', { class: 'row' },
        h('button', { class: 'btn', type: 'button', onclick: () => navigator.clipboard?.writeText(info.uid || '').then(() => toast('已複製 UID')) , text: '複製 UID' }),
        h('button', { class: 'btn', type: 'button', onclick: logout, html: `${icon('logout')}<span>登出</span>` }),
      ),
    );
  } else if (kind === 'unconfigured') {
    g.append(
      h('p', { class: 'gate-title', text: 'Firebase 尚未設定' }),
      h('p', { text: '請依 action-compass/docs/firebase-console-setup.md 建立專案，並把 Web 設定貼到 action-compass/firebase-config.js。完成前不會顯示任何私人資料。' }),
    );
  } else if (kind === 'error') {
    g.append(
      h('p', { class: 'gate-title', text: '暫時無法連線' }),
      h('p', { text: info.message || '請檢查網路後重試。' }),
      h('button', { class: 'btn', type: 'button', onclick: () => location.reload(), text: '重新載入' }),
    );
  }
}

function makeProvider() {
  const provider = new fb.A.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  return provider;
}

async function login() {
  const btn = $('loginBtn');
  if (btn) btn.disabled = true;
  const { A, auth } = fb;
  try {
    if (EMULATOR && params.get('as')) {
      // 模擬器專用：以假身分登入，方便本機測試「本人／其他帳號」兩種情境
      const who = params.get('as');
      const cred = A.GoogleAuthProvider.credential(JSON.stringify({ sub: who, email: `${who}@example.test`, email_verified: true, name: who }));
      await A.signInWithCredential(auth, cred);
      return;
    }
    // GitHub Pages 與 Firebase authDomain 不同源；Safari 等瀏覽器會限制 redirect 的第三方儲存空間。
    // 由使用者點擊直接啟動 popup，避免跨網站重導向遺失登入狀態。
    await A.signInWithPopup(auth, makeProvider());
  } catch (e) {
    const map = {
      'auth/popup-blocked': '瀏覽器擋下了登入視窗。請使用 Safari 或 Chrome 的一般分頁直接開啟本站，允許彈出視窗後再試。',
      'auth/operation-not-supported-in-this-environment': '目前的瀏覽器不支援 Google 登入。請從 Safari 或 Chrome 的一般分頁開啟本站，勿使用 App 內建瀏覽器。',
      'auth/web-storage-unsupported': '瀏覽器無法使用登入所需的儲存空間。請在一般分頁開啟本站後重試。',
      'auth/unauthorized-domain': '此網域尚未加入 Firebase「授權網域」，請依設定教學第 4 步加入。',
      'auth/network-request-failed': '網路連線失敗，請稍後再試。',
      'auth/operation-not-allowed': 'Firebase 尚未啟用 Google 登入（設定教學第 4 步）。',
    };
    if (e.code !== 'auth/popup-closed-by-user' && e.code !== 'auth/cancelled-popup-request') {
      renderGate('signed-out', {
        error: map[e.code] || `登入失敗：${errText(e)}`,
        offerRedirect: e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment',
      });
    }
  } finally {
    const b = $('loginBtn');
    if (b) b.disabled = false;
  }
}

async function loginRedirect() {
  try {
    await fb.A.signInWithRedirect(fb.auth, makeProvider());
  } catch (e) {
    renderGate('signed-out', { error: `重導向登入失敗：${errText(e)}` });
  }
}

async function logout() {
  teardown();
  try { await fb.A.signOut(fb.auth); } catch (e) { toast(`登出失敗：${errText(e)}`); }
}

// ---------- 啟動 ----------
async function boot() {
  if (!CONFIG) { setState('gate'); renderGate('unconfigured'); return; }
  try {
    const [appMod, A, F] = await Promise.all([
      import(`${SDK}/firebase-app.js`),
      import(`${SDK}/firebase-auth.js`),
      import(`${SDK}/firebase-firestore.js`),
    ]);
    const app = appMod.initializeApp(CONFIG, 'action-compass');
    const auth = A.getAuth(app);
    auth.languageCode = 'zh-TW';
    const db = F.getFirestore(app); // 預設記憶體快取，不寫入 IndexedDB
    if (EMULATOR) {
      A.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
      F.connectFirestoreEmulator(db, '127.0.0.1', 8080);
    }
    fb = { auth, db, A, F };
    A.getRedirectResult(auth).catch((e) => {
      if (e?.code && e.code !== 'auth/no-auth-event') toast(`登入回傳錯誤：${errText(e)}`);
    });
    A.onAuthStateChanged(auth, onUser);
  } catch (e) {
    setState('gate');
    renderGate('error', { message: `Firebase 載入失敗（${errText(e)}）。` });
  }
}

async function onUser(user) {
  teardown();
  renderAccount(user);
  if (!user) { setState('gate'); renderGate('signed-out'); return; }
  setState('gate');
  renderGate('checking');
  const { F, db } = fb;
  let meta;
  try {
    meta = await F.getDoc(F.doc(db, 'users', user.uid, 'meta', 'migration'));
  } catch (e) {
    if (fb.auth.currentUser?.uid !== user.uid) return; // 期間已登出
    if (e.code === 'permission-denied') { renderGate('denied', { uid: user.uid, email: user.email }); return; }
    renderGate('error', { message: `無法讀取資料（${errText(e)}）。` });
    return;
  }
  if (fb.auth.currentUser?.uid !== user.uid) return;
  uid = user.uid;
  setState('ready');
  startPrivate(meta.exists() ? meta.data() : {});
}

function teardown() {
  unsubs.forEach((u) => { try { u(); } catch { /* 已取消 */ } });
  unsubs = [];
  clearInterval(legacyTimer); legacyTimer = null;
  uid = null; tasks = []; quotaMode = null; pendingWrites = 0; migrationShown = false;
  // 清掉畫面上所有私人內容
  ['siteLinks', 'toolList', 'quotaGrid', 'todoList', 'migrateBox'].forEach((id) => $(id)?.replaceChildren());
  $('migrateBox').hidden = true;
  $('quotaUpdated').textContent = '';
  $('quotaSource').replaceChildren();
  $('saveState').textContent = '';
  $('saveState').className = 'save-state';
  hideToast();
}

// ---------- 授權後：即時資料 ----------
function col(name) { return fb.F.collection(fb.db, 'users', uid, name); }
function ref(name, id) { return fb.F.doc(fb.db, 'users', uid, name, id); }

function startPrivate(meta) {
  const { F } = fb;
  $('siteLinks').append(h('span', { class: 'skeleton', text: '載入網站…' }));
  $('toolList').append(h('span', { class: 'skeleton', text: '載入工具…' }));
  $('todoList').append(h('li', { class: 'skeleton', text: '載入待辦…' }));
  $('quotaGrid').append(h('p', { class: 'skeleton', text: '載入額度…' }));

  const onErr = (what) => (e) => toast(`${what}同步中斷：${errText(e)}`);
  unsubs.push(F.onSnapshot(F.query(col('links'), F.orderBy('order')), (s) => renderLinks(s.docs), onErr('網站連結')));
  unsubs.push(F.onSnapshot(F.query(col('tools'), F.orderBy('order')), (s) => renderTools(s.docs), onErr('行動工具')));
  unsubs.push(F.onSnapshot(F.query(col('tasks'), F.orderBy('order')), { includeMetadataChanges: true }, onTasks, onErr('待辦')));
  unsubs.push(F.onSnapshot(ref('quotas', 'latest'), onQuotaDoc, (e) => { toast(`額度讀取失敗：${errText(e)}`); loadLegacyQuota(); }));

  seedIfNeeded(meta).catch((e) => toast(`初始化連結失敗：${errText(e)}`));
  if (!meta.todosImportedAt) prepareMigration().catch((e) => toast(`檢查舊待辦失敗：${errText(e)}`));
}

async function seedIfNeeded(meta) {
  const { F, db } = fb;
  const needLinks = !meta.linksSeededAt;
  const needTools = !meta.toolsSeededAt;
  if (!needLinks && !needTools) return;
  let seed;
  try { seed = await import('./seed-data.js'); } catch { return; } // 種子檔已刪除 → 略過
  const myUid = uid;
  const [links, tools] = await Promise.all([F.getDocs(col('links')), F.getDocs(col('tools'))]);
  if (myUid !== uid) return;
  const batch = F.writeBatch(db);
  const now = F.serverTimestamp();
  const metaPatch = { version: MIGRATION_VERSION, updatedAt: now };
  if (needLinks) {
    if (links.empty) seed.DEFAULT_LINKS.forEach(({ id, ...l }) => batch.set(ref('links', id), { ...l, updatedAt: now }));
    metaPatch.linksSeededAt = now;
  }
  if (needTools) {
    if (tools.empty) seed.DEFAULT_TOOLS.forEach(({ id, ...t }) => batch.set(ref('tools', id), { ...t, updatedAt: now }));
    metaPatch.toolsSeededAt = now;
  }
  batch.set(ref('meta', 'migration'), metaPatch, { merge: true });
  await batch.commit();
}

// ---------- 我的網站 ----------
function renderLinks(docs) {
  const box = $('siteLinks');
  box.replaceChildren();
  for (const d of docs) {
    const l = d.data();
    if (typeof l.url !== 'string' || !l.url.startsWith('https://')) continue;
    box.append(h('a', {
      class: `pill tone-${/^[a-z]+$/.test(l.tone || '') ? l.tone : 'gold'}`,
      href: l.url, target: '_blank', rel: 'noopener noreferrer', id: `site-${d.id}`,
    }, iconEl(l.icon in P ? l.icon : 'planet'), h('span', { text: l.label }), iconEl('arrow', 'icon arrow')));
  }
  if (!docs.length) box.append(h('span', { class: 'skeleton', text: '尚無網站連結' }));
}

// ---------- 行動工具 ----------
function renderTools(docs) {
  const box = $('toolList');
  box.replaceChildren();
  let hasRsScan = false;
  for (const d of docs) {
    const t = d.data();
    if (typeof t.url !== 'string' || !/^(https:\/\/|\.{1,2}\/)/.test(t.url)) continue;
    // RS Scanner v2 formal switch: Firestore tool docs seeded earlier may still
    // point at the preview/legacy page; always send RS 掃圖 to the v2 formal URL.
    const isRsScan = d.id === 'rs-scan' || /rs_30m_4h_1d\.html|rs_scanner_v2_preview\.html|rs_scanner_v1_legacy\.html/.test(t.url);
    if (isRsScan && hasRsScan) continue;
    if (isRsScan) hasRsScan = true;
    const url = isRsScan ? './trading-in-the-zone/rs_30m_4h_1d.html' : t.url;
    const a = h('a', { class: 'tool-chip', href: url, id: `tool-${d.id}` },
      iconEl('scan'), h('span', { text: t.label }), iconEl('chev', 'icon chev'));
    // RS 掃圖同分頁開啟 v2 正式版（RS 頁有 📊 羅盤返回按鈕）
    if (t.newTab && !isRsScan) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
    box.append(h('div', { class: 'tool' }, a, t.description ? h('span', { class: 'tool-desc', text: t.description }) : null));
  }
  // Keep the RS return route available even if the cloud tool list omits it.
  if (!hasRsScan) {
    const rsLink = h('a', { class: 'tool-chip', href: './trading-in-the-zone/rs_30m_4h_1d.html', id: 'tool-rs-scan' },
      iconEl('scan'), h('span', { text: 'RS 掃圖' }), iconEl('chev', 'icon chev'));
    box.prepend(h('div', { class: 'tool' }, rsLink, h('span', { class: 'tool-desc', text: 'RS Scanner · 行情雷達' })));
  }
  const hero = h('a', { class: 'tool-chip', href: 'https://wyverner2005.github.io/web-game/hero-civ/' },
    iconEl('scan'), h('span', { text: 'Butterfly × Civilization' }), iconEl('chev', 'icon chev'));
  box.append(h('div', { class: 'tool' }, hero, h('span', { class: 'tool-desc', text: 'Butterfly Hero Kingdom／CHAD\'s Civilization 切換' })));
}

// ---------- AI 資源監控 ----------
function onQuotaDoc(snap) {
  if (snap.exists()) {
    quotaMode = 'firestore';
    clearInterval(legacyTimer); legacyTimer = null;
    renderQuota(snap.data(), 'firestore');
  } else {
    loadLegacyQuota();
  }
}

async function loadLegacyQuota() {
  // 過渡期：Muse 尚未寫入 Firestore 前，沿用舊 Worker（僅授權後才讀取）
  quotaMode = 'legacy';
  if (!legacyTimer) legacyTimer = setInterval(() => quotaMode === 'legacy' && loadLegacyQuota(), 5 * 60 * 1000);
  const myUid = uid;
  try {
    const resp = await fetch(`${LEGACY.quotaUrl}?t=${Date.now()}`, { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (myUid === uid && quotaMode === 'legacy') renderQuota(data, 'legacy');
  } catch (e) {
    if (myUid === uid) { $('quotaUpdated').textContent = `讀取失敗，請稍後再試（${errText(e)}）`; }
  }
}

async function refreshQuota() {
  const btn = $('refreshBtn');
  btn.classList.add('spinning'); btn.disabled = true;
  try {
    if (quotaMode === 'firestore') {
      const snap = await fb.F.getDocFromServer(ref('quotas', 'latest'));
      onQuotaDoc(snap);
    } else {
      await loadLegacyQuota();
    }
  } catch (e) {
    toast(`重新整理失敗：${errText(e)}`);
  } finally {
    btn.classList.remove('spinning'); btn.disabled = false;
  }
}

const MONO = [
  ['muse', 'var(--lavender)'],
  ['antigravity · claude', 'var(--gold)'],
  ['antigravity', 'var(--sage)'],
  ['gemini', 'var(--blue)'],
  ['gpt', 'var(--sage)'],
  ['claude', 'var(--copper)'],
];
function fmtReset(s) {
  const at = Number(s?.resetAt);
  const extra = String(s?.resetText || '').split('·').slice(1).join('·').trim();
  if (!Number.isFinite(at) || at <= 0) return String(s?.resetText || '');
  const diff = Math.max(0, at - Date.now());
  const d = Math.floor(diff / 86400000), hh = Math.floor(diff % 86400000 / 3600000);
  const dt = new Date(at);
  const date = `${dt.getMonth() + 1}/${dt.getDate()} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
  return `${d}天${hh}小時後重置（${date}）${extra ? ' · ' + extra : ''}`;
}
function renderQuota(data, source) {
  const grid = $('quotaGrid');
  grid.replaceChildren();
  const services = Array.isArray(data?.services) ? data.services : [];
  for (const s of services) {
    const pct = Number.isFinite(s?.leftPct) ? Math.max(0, Math.min(100, s.leftPct)) : null; // 無資料不當 0
    const level = pct === null ? 'empty' : pct <= 10 ? 'danger' : pct <= 30 ? 'warn' : 'ok';
    const name = String(s?.name ?? '');
    const lower = name.toLowerCase();
    const mono = (MONO.find(([k]) => lower.startsWith(k)) || MONO.find(([k]) => lower.includes(k)) || [null, 'var(--blue)'])[1];
    const monoEl = h('span', { class: 'q-mono', 'aria-hidden': 'true', text: name.slice(0, 1).toUpperCase() });
    const fill = h('i');
    const card = h('article', { class: `q-card ${level}` },
      h('div', { class: 'q-top' }, monoEl, h('h3', { class: 'q-name', text: name }),
        s?.label ? h('span', { class: 'q-label', text: String(s.label) }) : null),
      h('div', { class: 'q-meter' },
        h('div', { class: 'q-bar', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': pct ?? '', 'aria-label': `${name} 剩餘額度` }, fill),
        h('span', { class: 'q-pct' }, h('small', { text: pct === null ? '' : '剩餘' }), pct === null ? '—' : `${pct}%`)),
      h('p', { class: 'q-reset', text: pct === null ? `無資料${fmtReset(s) ? ' · ' + fmtReset(s) : ''}` : fmtReset(s) }),
    );
    card.style.setProperty('--mono', mono);
    grid.append(card);
    requestAnimationFrame(() => { fill.style.width = `${pct ?? 0}%`; });
  }
  if (!services.length) grid.append(h('p', { class: 'skeleton', text: '目前沒有額度資料。' }));

  const at = Number(data?.updatedAt);
  const upd = $('quotaUpdated');
  upd.replaceChildren();
  if (Number.isFinite(at) && at > 0) {
    upd.append(`最後更新：${fmtTime(at)}`);
    if (Date.now() - at > STALE_MS) upd.append(h('span', { class: 'stale', text: ' · 已超過 2 天未更新' }));
  } else {
    upd.textContent = '更新時間不明';
  }
  $('quotaSource').replaceChildren(source === 'firestore'
    ? h('span', { class: 'source-tag', title: 'Muse 定期寫入 Firestore', text: '來源：Firestore' })
    : h('span', { class: 'source-tag legacy', title: 'Muse 尚未改寫入 Firestore，暫時讀取舊同步服務', text: '來源：舊同步服務（過渡）' }));
}

// ---------- 待辦計畫 ----------
function onTasks(snap) {
  tasks = snap.docs.map((d) => ({ id: d.id, ...d.data(), pending: d.metadata.hasPendingWrites }));
  renderTasks();
  if (!pendingWrites) setSave(snap.metadata.hasPendingWrites ? 'busy' : 'ok');
  if (migrationShown) refreshMigrationDupes();
}

function renderTasks() {
  const list = $('todoList');
  const editing = list.querySelector('.todo-edit');
  if (editing) return; // 編輯中不打斷，存檔後會再重繪
  list.replaceChildren();
  if (!tasks.length) { list.append(h('li', { class: 'todo-empty', text: '目前沒有待辦計畫。' })); return; }
  for (const t of tasks) {
    const cb = h('input', { type: 'checkbox', 'aria-label': `完成：${t.text}` });
    cb.checked = !!t.done;
    cb.addEventListener('change', () => persist(fb.F.updateDoc(ref('tasks', t.id), { done: cb.checked, updatedAt: fb.F.serverTimestamp() })));
    const text = h('span', { class: 'todo-text', text: t.text });
    const li = h('li', { class: `todo${t.done ? ' done' : ''}${t.pending ? ' pending' : ''}`, 'data-id': t.id },
      h('label', { class: 'check' }, cb, h('span', { html: `<svg viewBox="0 0 24 24">${P.check}</svg>` })),
      text,
      h('button', { class: 'icon-btn', type: 'button', title: '編輯', 'aria-label': `編輯：${t.text}`, html: icon('pencil'), onclick: () => startEdit(li, t) }),
      h('button', { class: 'icon-btn danger', type: 'button', title: '刪除', 'aria-label': `刪除：${t.text}`, html: icon('trash'), onclick: () => removeTask(t) }),
    );
    list.append(li);
  }
}

function startEdit(li, t) {
  const input = h('input', { class: 'field todo-edit', value: t.text, maxlength: '500', 'aria-label': '編輯待辦內容' });
  const textEl = li.querySelector('.todo-text');
  textEl.replaceWith(input);
  input.focus(); input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    const v = normText(input.value);
    input.replaceWith(textEl);
    if (save && v && v !== t.text) {
      textEl.textContent = v;
      await persist(fb.F.updateDoc(ref('tasks', t.id), { text: v, updatedAt: fb.F.serverTimestamp() }));
    }
    renderTasks();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

async function addTask(e) {
  e?.preventDefault();
  const input = $('todoInput');
  const text = normText(input.value);
  if (!text) { input.focus(); return; }
  const order = tasks.reduce((m, t) => Math.max(m, Number(t.order) || 0), 0) + 1;
  const docRef = fb.F.doc(col('tasks'));
  input.value = '';
  const ok = await persist(fb.F.setDoc(docRef, {
    text, done: false, order, createdAt: fb.F.serverTimestamp(), updatedAt: fb.F.serverTimestamp(),
  }));
  if (!ok) input.value = text; // 失敗時把文字還回去，不假裝已儲存
}

async function removeTask(t) {
  const { id, pending, ...data } = t;
  const ok = await persist(fb.F.deleteDoc(ref('tasks', id)));
  if (!ok) return;
  toast(`已刪除「${t.text.length > 18 ? t.text.slice(0, 18) + '…' : t.text}」`, {
    label: '復原',
    run: () => persist(fb.F.setDoc(ref('tasks', id), {
      ...data,
      createdAt: data.createdAt || fb.F.serverTimestamp(),
      updatedAt: fb.F.serverTimestamp(),
    })),
  });
}

async function persist(promise) {
  pendingWrites++;
  setSave('busy');
  try {
    await promise;
    pendingWrites--;
    if (!pendingWrites) setSave('ok');
    return true;
  } catch (e) {
    pendingWrites--;
    setSave('error', `儲存失敗（${errText(e)}），變更未寫入雲端`);
    return false;
  }
}

function setSave(kind, msg) {
  const el = $('saveState');
  el.className = `save-state${kind === 'busy' ? ' busy' : kind === 'error' ? ' error' : ''}`;
  el.textContent = msg || (kind === 'busy' ? (navigator.onLine ? '儲存中…' : '離線，等待網路後儲存…') : '已同步到雲端');
}

// ---------- 舊待辦遷移 ----------
let migration = null; // { items, source, raw, fetchedAt }

async function prepareMigration() {
  if (sessionStorage.getItem('ac-migrate-later') === '1' || localStorage.getItem('ac-migrate-dismissed') === '1') return;
  const myUid = uid;
  let raw = null, data = null;
  try {
    const resp = await fetch(`${LEGACY.todoUrl}?t=${Date.now()}`, { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    raw = await resp.text();
    data = JSON.parse(raw);
  } catch (e) {
    if (myUid !== uid) return;
    // 讀不到舊資料時不提供匯入，避免用預設清單蓋過真實資料
    showMigrateBox(h('h3', { text: '暫時讀不到舊版待辦' }),
      h('p', { text: `舊同步服務連線失敗（${errText(e)}）。舊資料仍保留在原處，稍後重新整理頁面會再檢查。` }));
    return;
  }
  if (myUid !== uid) return;
  let items, source;
  if (Array.isArray(data?.items) && data.items.length) {
    items = data.items.map((it) => ({ text: normText(it?.text), done: !!it?.done })).filter((it) => it.text);
    source = 'legacy-worker';
  } else {
    // 舊頁在雲端清單為空時顯示內建的 7 筆預設清單，畫面上看到的就是它
    const seed = await import('./seed-data.js').catch(() => null);
    if (!seed) return;
    items = seed.LEGACY_DEFAULT_TODOS.map((text) => ({ text, done: false }));
    source = 'legacy-default';
  }
  migration = { items, source, raw, fetchedAt: Date.now() };
  migrationShown = true;
  refreshMigrationDupes();
}

function refreshMigrationDupes() {
  if (!migration) return;
  const existing = new Set(tasks.map((t) => normText(t.text)));
  const fresh = migration.items.filter((it) => !existing.has(it.text));
  const list = h('ol', {}, migration.items.map((it) => {
    const dup = existing.has(it.text);
    return h('li', { class: dup ? 'dup' : '' }, it.text,
      it.done ? h('span', { class: 'tag', text: '已完成' }) : null,
      dup ? h('span', { class: 'tag', text: '已存在，略過' }) : null);
  }));
  const srcText = migration.source === 'legacy-worker' ? '舊同步服務' : '舊版頁面內建清單（舊同步服務目前是空的）';
  showMigrateBox(
    h('h3', { text: `匯入舊版待辦：${migration.items.length} 筆` }),
    h('p', { text: `來源：${srcText}。匯入時會先在 Firestore 存一份原始備份，並保留順序與完成狀態；舊資料不會被刪除或修改。` }),
    list,
    h('div', { class: 'row' },
      h('button', { class: 'btn btn-gold', type: 'button', id: 'migrateBtn', disabled: false, onclick: runMigration, text: fresh.length ? `匯入 ${fresh.length} 筆` : '標記為已完成遷移' }),
      h('button', { class: 'btn', type: 'button', onclick: () => download(`action-compass-legacy-todo-${new Date().toISOString().slice(0, 10)}.json`, { source: migration.source, fetchedAt: new Date(migration.fetchedAt).toISOString(), url: LEGACY.todoUrl, raw: migration.raw, items: migration.items }), text: '下載原始備份' }),
      h('button', { class: 'btn', type: 'button', onclick: () => { sessionStorage.setItem('ac-migrate-later', '1'); hideMigrate(); }, text: '稍後再說' }),
      h('button', { class: 'btn', type: 'button', onclick: () => { localStorage.setItem('ac-migrate-dismissed', '1'); hideMigrate(); }, text: '刪除舊待辦（不再顯示）' }),
    ),
  );
}

function showMigrateBox(...kids) {
  const box = $('migrateBox');
  box.replaceChildren(...kids);
  box.hidden = false;
}
function hideMigrate() { migrationShown = false; migration = null; $('migrateBox').hidden = true; $('migrateBox').replaceChildren(); }

async function runMigration() {
  const btn = $('migrateBtn');
  btn.disabled = true;
  const { F, db } = fb;
  const existing = new Set(tasks.map((t) => normText(t.text)));
  const existingIds = new Set(tasks.map((t) => t.id));
  const base = tasks.reduce((m, t) => Math.min(m, Number(t.order) || 0), 0) - migration.items.length - 1; // 舊資料排在最前面，維持原順序
  const now = F.serverTimestamp();
  const batch = F.writeBatch(db);
  batch.set(ref('backups', `legacy-todo-${migration.fetchedAt}`), {
    kind: migration.source, createdAt: now,
    payload: JSON.stringify({ url: LEGACY.todoUrl, fetchedAt: new Date(migration.fetchedAt).toISOString(), raw: migration.raw, items: migration.items }),
  });
  let count = 0, skipped = 0;
  migration.items.forEach((it, i) => {
    if (existing.has(it.text)) { skipped++; return; }
    const id = `legacy-${String(i).padStart(2, '0')}-${hash(it.text)}`;
    if (existingIds.has(id)) { skipped++; return; }
    batch.set(ref('tasks', id), {
      text: it.text.slice(0, 500), done: it.done, order: base + i,
      createdAt: now, updatedAt: now, legacySource: migration.source, legacyIndex: i,
    });
    count++;
  });
  batch.set(ref('meta', 'migration'), {
    version: MIGRATION_VERSION, updatedAt: now, todosImportedAt: now,
    todosSource: migration.source, todosCount: count, todosSkipped: skipped,
  }, { merge: true });
  const ok = await persist(batch.commit());
  if (ok) { hideMigrate(); toast(`已匯入 ${count} 筆舊待辦${skipped ? `（略過重複 ${skipped} 筆）` : ''}`); }
  else btn.disabled = false;
}

// ---------- 匯出／還原 ----------
function exportTasks() {
  download(`action-compass-tasks-${new Date().toISOString().slice(0, 10)}.json`, {
    exportedAt: new Date().toISOString(),
    format: 'action-compass/tasks@1',
    items: tasks.map(({ id, text, done, order, legacySource, legacyIndex }) => ({ id, text, done, order, legacySource, legacyIndex })),
  });
}

async function importTasks(file) {
  try {
    const data = JSON.parse(await file.text());
    const items = Array.isArray(data?.items) ? data.items : [];
    const ids = new Set(tasks.map((t) => t.id));
    const texts = new Set(tasks.map((t) => normText(t.text)));
    const { F, db } = fb;
    const batch = F.writeBatch(db);
    const now = F.serverTimestamp();
    let n = 0;
    let order = tasks.reduce((m, t) => Math.max(m, Number(t.order) || 0), 0);
    for (const it of items) {
      const text = normText(it?.text).slice(0, 500);
      if (!text || texts.has(text)) continue;
      const id = typeof it.id === 'string' && /^[\w-]{1,80}$/.test(it.id) && !ids.has(it.id) ? it.id : F.doc(col('tasks')).id;
      batch.set(ref('tasks', id), { text, done: !!it.done, order: Number.isFinite(it.order) ? it.order : ++order, createdAt: now, updatedAt: now });
      texts.add(text); n++;
    }
    if (!n) { toast('沒有需要還原的新項目'); return; }
    if (await persist(batch.commit())) toast(`已還原 ${n} 筆待辦`);
  } catch (e) {
    toast(`還原失敗：${errText(e)}`);
  }
}

// ---------- Toast ----------
function toast(msg, action) {
  const t = $('toast');
  clearTimeout(toastTimer);
  t.replaceChildren(h('span', { text: msg }));
  if (action) t.append(h('button', { class: 'btn btn-gold', type: 'button', onclick: () => { hideToast(); action.run(); }, text: action.label }));
  t.hidden = false;
  toastTimer = setTimeout(hideToast, action ? 7000 : 3500);
}
function hideToast() { clearTimeout(toastTimer); $('toast').hidden = true; }

// ---------- 事件 ----------
$('todoForm').addEventListener('submit', addTask);
$('newTaskBtn').addEventListener('click', () => { $('todoInput').focus(); $('todoInput').scrollIntoView({ block: 'center', behavior: 'smooth' }); });
$('refreshBtn').addEventListener('click', refreshQuota);
$('exportBtn').addEventListener('click', exportTasks);
$('importBtn').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) importTasks(f); });
// 沿用舊頁：手機返回或切回分頁時重新抓額度
window.addEventListener('pageshow', (e) => { if (e.persisted && uid) refreshQuota(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && uid && quotaMode === 'legacy') loadLegacyQuota(); });
window.addEventListener('online', () => pendingWrites && setSave('busy'));
window.addEventListener('offline', () => pendingWrites && setSave('busy'));

boot();
