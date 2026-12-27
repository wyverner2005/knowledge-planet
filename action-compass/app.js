// 行動羅盤 Action Compass × AI Command Center V5 — 統一前端主程式
//
// 完整保留行動羅盤原有：
// - Firebase Authentication（Google 登入）與 Firestore Security Rules 權限驗證
// - 既有 5 個（含自訂）網站捷徑（users/{uid}/links）與行動工具（RS 掃圖 v2、Butterfly × Civilization）
// - 既有 AI 資源監控（users/{uid}/quotas/latest + Legacy Muse 過渡）並擴充手動更新與歷史紀錄
// - 既有待辦資料完全保留不刪除，提供三步驟安全備份與冪等遷移至 ACC 統一任務中心
// - 透過 Firebase ID Token 安全存取獨立 ACC Cloudflare Worker（零金鑰外露於公開前端）

import { firebaseConfig, LEGACY } from './firebase-config.js';
import { createAccClient } from './acc-client.js';
import { createTaskCenter } from './v5-tasks.js?v=20261227v55';
import { createRoundtableUI } from './v5-roundtable.js?v=20261227mt';
import { createCollabAndSettings } from './v5-collab.js?v=20261227v55';

const SDK = 'https://www.gstatic.com/firebasejs/13.4.0';
const params = new URLSearchParams(location.search);
const IS_LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
const EMULATOR = IS_LOCAL && params.has('emulator');
// 僅本機開發測試專用：?localtest=1&acc=http://127.0.0.1:8788 可跳過 Google OAuth 驗證本機沙盒介面（正式網域絕不生效）
const LOCAL_TEST = IS_LOCAL && params.get('localtest') === '1';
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
    else if (k === 'html') node.innerHTML = v; // 僅用於內建靜態 SVG 圖示，絕不插入使用者/API 資料
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k in node && typeof v !== 'string') node[k] = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null) node.append(kid);
  return node;
}
const fmtTime = (ms) => {
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString('zh-TW', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
};
const normText = (s) => String(s || '').replace(/\s+/g, ' ').trim();
function hash(str) {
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

// ---------- 內建安全 SVG 圖示 ----------
const P = {
  chart: '<path d="M4 20V11M10 20V6M16 20v-8M21 20H3"/><rect x="2.5" y="11" width="3" height="9" rx=".6"/><rect x="8.5" y="6" width="3" height="14" rx=".6"/><rect x="14.5" y="12" width="3" height="8" rx=".6"/>',
  mountain: '<path d="M2 19 9 7l4 6 2.5-3.5L22 19Z"/><path d="m7.3 10 1.7 1.6L10.6 10"/>',
  planet: '<circle cx="12" cy="12" r="6"/><path d="M4.2 15.6C1.8 17.6 1.2 19.3 2.2 20c1.7 1.2 7.2-1.3 12.3-5.6s8.1-9.1 6.5-10.3c-.8-.6-2.6-.1-4.8 1.2"/>',
  telescope: '<path d="m4 14 13-6.5 1.6 3.2L5.6 17.2Z"/><path d="m17 7.5 2.6-1.3 1.6 3.2-2.6 1.3M10.5 15l-2.5 6M10.5 15l2.5 6M10 13.2l1.2 2.4"/>',
  trees: '<path d="M8 21v-4M8 17c-3 0-4.5-1.6-4.5-3.6 0-1.6 1-2.6 2-3C5.3 7.6 6.5 5 8 3c1.5 2 2.7 4.6 2.5 7.4 1 .4 2 1.4 2 3 0 2-1.5 3.6-4.5 3.6ZM16.5 21v-3.5M16.5 17.5c2.4 0 3.8-1.3 3.8-3 0-1.2-.7-2-1.5-2.4.2-2.2-.8-4.3-2.3-6-1.5 1.7-2.5 3.8-2.3 6"/>',
  arrow: '<path d="M7 17 17 7M8 7h9v9"/>',
  scan: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><rect x="8" y="8" width="8" height="8" rx="1"/><path d="M10 11h4M10 13.5h4"/>',
  chev: '<path d="m9 6 6 6-6 6"/>',
  pencil: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16Z"/><path d="m13.5 6.5 4 4"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  logout: '<path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 16l-4-4 4-4M6 12h10"/>',
  check: '<path d="m5 12.5 4.2 4L19 7"/>',
};
const icon = (name, cls = 'icon') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${P[name] || ''}</svg>`;
const iconEl = (name, cls) => { const s = h('span', { html: icon(name, cls) }); return s.firstElementChild; };
const GOOGLE_G = '<svg class="google-g" viewBox="0 0 24 24" aria-hidden="true"><path fill="#EA4335" d="M12 10.2v3.9h5.4c-.2 1.3-1.6 3.8-5.4 3.8-3.2 0-5.9-2.7-5.9-6s2.7-6 5.9-6c1.9 0 3.1.8 3.8 1.5l2.6-2.5C16.8 3.4 14.6 2.4 12 2.4 6.7 2.4 2.4 6.7 2.4 12s4.3 9.6 9.6 9.6c5.5 0 9.2-3.9 9.2-9.4 0-.6-.1-1.1-.2-1.6H12Z"/></svg>';

// ---------- 狀態 ----------
let fb = null;
let uid = null;
let unsubs = [];
let linksCache = [];
let tasks = [];
let quotaMode = null;
let quotaData = null;
let quotaHistory = [];
let legacyTimer = null;
let pendingWrites = 0;
let toastTimer = null;
let migrationShown = false;
let currentTab = 'overview';
let latestOverview = null;
let deepLinkHandled = false;

function setState(state) {
  document.body.dataset.state = state;
  $('app').hidden = state !== 'ready';
  $('gate').hidden = state === 'ready';
}

// ---------- 彈窗 ----------
function closeModal() {
  const b = $('modalBackdrop');
  if (!b) return;
  b.hidden = true;
  $('modalSheet')?.replaceChildren();
}
function openModal(title, bodyEl, footEl) {
  const b = $('modalBackdrop');
  const s = $('modalSheet');
  if (!b || !s) return;
  s.replaceChildren(
    h('div', { class: 'modal-head' },
      h('h3', { text: title }),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': '關閉', text: '✕', onclick: closeModal }),
    ),
    bodyEl,
    footEl || null,
  );
  b.hidden = false;
}
$('modalBackdrop')?.addEventListener('click', (e) => { if (e.target === $('modalBackdrop')) closeModal(); });

// ---------- 分頁切換 ----------
function switchTab(tabId) {
  currentTab = tabId;
  document.querySelectorAll('#compassTabs .tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabId));
  document.querySelectorAll('.tab-view').forEach((v) => { v.hidden = v.id !== `view-${tabId}`; });
  if (tabId === 'tasks') taskCenter.loadTasks();
  if (tabId === 'roundtable') roundtableUI.loadMeetings();
  if (tabId === 'collab') collabUI.renderCollab();
  if (tabId === 'quota') collabUI.renderQuotaAndSettings();
}
document.querySelectorAll('#compassTabs .tab-btn').forEach((b) => {
  b.addEventListener('click', () => switchTab(b.dataset.tab));
});

// ---------- ACC Client 與 V5 模組初始化 ----------
const acc = createAccClient({
  getIdToken: async (forceRefresh) => {
    if (LOCAL_TEST) return params.get('accToken') || '';
    if (!fb?.auth?.currentUser) return null;
    return fb.auth.currentUser.getIdToken(forceRefresh);
  },
  onStateChange: ({ state, lastError, health }) => {
    const lbl = $('accConnLabel');
    if (!lbl) return;
    if (state === 'connected') lbl.textContent = `ACC V${health?.version || '5'} 已連線（Firebase 驗證通過）`;
    else if (state === 'checking') lbl.textContent = '正在連線至 AI Command Center…';
    else if (state === 'unauthorized') lbl.textContent = `ACC 身分未授權（${lastError || '請檢查 UID 白名單'}）`;
    else lbl.textContent = `ACC 暫時離線（既有行動羅盤連結、額度與個人待辦維持正常）`;
  },
});

async function refreshAccOverviewAndViews() {
  const conn = await acc.checkConnection();
  if (conn.ok && conn.overview) {
    latestOverview = conn.overview;
    renderOverviewPanel(conn.overview);
    const activeTasks = (conn.overview.kpi?.personal_pending || 0) + (conn.overview.kpi?.running || 0) + (conn.overview.kpi?.awaiting_handoff || 0);
    const bt = $('badgeTasks');
    if (bt) { bt.textContent = String(activeTasks); bt.hidden = activeTasks === 0; }
    const bm = $('badgeMeetings');
    const am = conn.overview.kpi?.active_meetings || 0;
    if (bm) { bm.textContent = String(am); bm.hidden = am === 0; }
  } else {
    renderOverviewOffline();
  }
  await Promise.all([
    taskCenter.loadTasks(),
    currentTab === 'roundtable' ? roundtableUI.loadMeetings() : Promise.resolve(),
    currentTab === 'collab' ? collabUI.renderCollab() : Promise.resolve(),
    currentTab === 'quota' ? collabUI.renderQuotaAndSettings() : Promise.resolve(),
  ]);
  if (!deepLinkHandled && conn.ok) {
    deepLinkHandled = true;
    const hashTask = (location.hash.match(/^#task=([A-Za-z0-9_-]+)$/) || [])[1];
    const targetTask = params.get('task') || hashTask;
    const targetTab = params.get('tab');
    if (targetTask) {
      switchTab('tasks');
      taskCenter.openTaskDetailModal(targetTask);
    } else if (targetTab && ['overview', 'tasks', 'roundtable', 'collab', 'quota'].includes(targetTab)) {
      switchTab(targetTab);
    }
  }
}

const taskCenter = createTaskCenter({
  h, $, acc, toast, openModal, closeModal, fmtTime, download,
  getFirestoreTasks: () => tasks,
  onRefreshAll: refreshAccOverviewAndViews,
  switchTab,
});

const roundtableUI = createRoundtableUI({
  h, $, acc, toast, openModal, closeModal, fmtTime,
  onRefreshAll: refreshAccOverviewAndViews,
});

const collabUI = createCollabAndSettings({
  h, $, acc, toast, openModal, closeModal, fmtTime,
  onRefreshAll: refreshAccOverviewAndViews,
  getFirestoreLinks: () => linksCache,
  saveFirestoreLink: async (id, data) => {
    if (!fb || !uid) return;
    await persist(fb.F.setDoc(ref('links', id), { ...data, updatedAt: fb.F.serverTimestamp() }, { merge: true }));
    toast('已更新網站捷徑');
  },
  deleteFirestoreLink: async (id) => {
    if (!fb || !uid) return;
    await persist(fb.F.deleteDoc(ref('links', id)));
    toast('已移除網站捷徑');
  },
  getQuotaState: () => ({ data: quotaData, mode: quotaMode, history: quotaHistory }),
  saveManualQuota: async ({ name, leftPct, resetText, source }) => {
    const nowMs = Date.now();
    const curServices = Array.isArray(quotaData?.services) ? [...quotaData.services] : [];
    const idx = curServices.findIndex((s) => s.name === name);
    const entry = { ...(idx >= 0 ? curServices[idx] : {}), name, leftPct, resetText, label: source, source };
    if (idx >= 0) curServices[idx] = entry;
    else curServices.push(entry);
    const nextHist = [{ name, leftPct, resetText, source, at: nowMs }, ...quotaHistory].slice(0, 60);
    quotaHistory = nextHist;
    const payload = { services: curServices, updatedAt: nowMs, source, history: nextHist };
    quotaData = payload;
    renderQuota(payload, 'firestore');
    if (fb && uid) {
      await persist(fb.F.setDoc(ref('quotas', 'latest'), payload, { merge: true }));
    }
    toast(`已手動更新 ${name} 額度並保存歷史`);
  },
});

// ---------- 首頁總覽渲染 ----------
function renderOverviewOffline() {
  const kpis = $('overviewKpis');
  const openPersonal = tasks.filter((t) => !t.done).length;
  if (kpis) {
    kpis.replaceChildren(
      kpiTile('個人待辦', openPersonal, 'gold', () => switchTab('tasks')),
      kpiTile('執行中 AI', '—', 'blue', () => switchTab('tasks')),
      kpiTile('等待回覆', '—', '', () => switchTab('tasks')),
      kpiTile('待確認', '—', 'lav', () => switchTab('tasks')),
      kpiTile('圓桌會議', '—', 'sage', () => switchTab('roundtable')),
      kpiTile('異常提醒', '—', 'rust', () => switchTab('collab')),
    );
  }
}

function kpiTile(label, value, tone, onclick) {
  return h('div', { class: 'kpi-tile', onclick },
    h('span', { class: 'kpi-label', text: label }),
    h('strong', { class: `kpi-num${tone ? ' ' + tone : ''}`, text: String(value) }),
  );
}

function renderOverviewPanel(ov) {
  const kpis = $('overviewKpis');
  const k = ov.kpi || {};
  const lowQuotas = (quotaData?.services || []).filter((s) => Number.isFinite(s?.leftPct) && s.leftPct <= 15);
  const alertCount = (k.anomalies || 0) + lowQuotas.length + (ov.emergency_stop ? 1 : 0);

  if (kpis) {
    kpis.replaceChildren(
      kpiTile('待處理事項', k.personal_pending ?? 0, 'gold', () => { switchTab('tasks'); taskCenter.setFilterTab('personal'); }),
      kpiTile('執行中任務', k.running ?? 0, 'blue', () => { switchTab('tasks'); taskCenter.setFilterTab('ai'); }),
      kpiTile('等待 AI 回覆', k.awaiting_handoff ?? 0, '', () => { switchTab('tasks'); taskCenter.setFilterTab('all'); }),
      kpiTile('待本人確認', k.pending_confirmation ?? 0, 'lav', () => { switchTab('tasks'); taskCenter.setFilterTab('confirm'); }),
      kpiTile('圓桌進行中', k.active_meetings ?? 0, 'sage', () => switchTab('roundtable')),
      kpiTile('異常／額度', alertCount, alertCount ? 'rust' : '', () => switchTab(lowQuotas.length ? 'quota' : 'collab')),
    );
  }

  const alertsEl = $('overviewAlerts');
  if (alertsEl) {
    alertsEl.replaceChildren();
    if (ov.emergency_stop) {
      alertsEl.append(h('div', { class: 'alert-banner', text: '全域緊急停止啟動中：AI 自動派工已暫停（可於「額度與設定」解除）。' }));
    }
    for (const lq of lowQuotas) {
      alertsEl.append(h('div', { class: 'alert-banner warn', text: `額度提醒：${lq.name} 剩餘 ${lq.leftPct}%` }));
    }
    for (const a of (ov.recent_anomalies || []).slice(0, 3)) {
      alertsEl.append(h('div', { class: 'alert-banner' },
        h('span', { text: `異常任務：${a.task_id} ${a.title}（${a.status}）` }),
        h('button', { type: 'button', class: 'btn btn-xs', text: '檢視', onclick: () => { switchTab('tasks'); taskCenter.openTaskDetailModal(a.task_id); } }),
      ));
    }
    alertsEl.hidden = !alertsEl.childElementCount;
  }

  const focus = $('overviewFocus');
  if (focus) {
    focus.replaceChildren();
    // 卡片 1：待確認與近期交班
    const c1 = h('div', { class: 'mini-card' },
      h('div', { class: 'mini-card-head' },
        h('h3', { class: 'mini-card-title', text: '待確認與近期任務' }),
        h('button', { type: 'button', class: 'link-btn', text: '前往任務中心 →', onclick: () => switchTab('tasks') }),
      ),
    );
    const pendingAprs = ov.pending_approvals || [];
    for (const ap of pendingAprs.slice(0, 3)) {
      c1.append(h('div', { class: 'mini-row' },
        h('span', { text: `[核准] ${ap.task_id} ${ap.title}` }),
        h('button', {
          type: 'button', class: 'btn btn-xs btn-sage', text: '核准',
          onclick: async () => {
            await acc.post(`/v1/admin/tasks/${encodeURIComponent(ap.task_id)}/approve`, { decision: 'approve' });
            toast(`已核准 ${ap.task_id}`);
            await refreshAccOverviewAndViews();
          },
        }),
      ));
    }
    const activeRecent = (ov.recent_handoffs || []).filter(t => !t.done && !['COMPLETED', 'CANCELLED', 'FAILED', 'EXPIRED'].includes(t.status));
    for (const t of activeRecent.slice(0, 4)) {
      c1.append(h('div', { class: 'mini-row' },
        h('span', { text: `${t.title}` }),
        h('span', { class: 'chip', text: `${t.owner || t.recipients?.[0] || '—'} · ${t.status}` }),
      ));
    }
    if (!pendingAprs.length && !activeRecent.length) {
      c1.append(h('p', { class: 'muted', text: '尚無進行中任務。' }));
    }

    // 卡片 2：圓桌會議進度
    const c2 = h('div', { class: 'mini-card' },
      h('div', { class: 'mini-card-head' },
        h('h3', { class: 'mini-card-title', text: 'AI 圓桌會議進度' }),
        h('button', { type: 'button', class: 'link-btn', text: '開啟圓桌會議 →', onclick: () => switchTab('roundtable') }),
      ),
    );
    const rts = ov.recent_meetings || [];
    if (!rts.length) {
      c2.append(h('p', { class: 'muted', text: '尚無圓桌會議，可點擊「+ 建立圓桌會議」或輸入 /mt（/meeting）。' }));
    } else {
      for (const m of rts.slice(0, 4)) {
        c2.append(h('div', { class: 'mini-row', style: 'cursor:pointer;', onclick: () => { switchTab('roundtable'); roundtableUI.openMeeting(m.meeting_id); } },
          h('span', { text: m.topic }),
          h('span', { class: 'chip lav', text: `R${m.current_round}/${m.max_rounds} · ${m.status}` }),
        ));
      }
    }
    focus.append(c1, c2);
  }
}

// ---------- 帳號控制與閘門（完整保留既有安全邏輯） ----------
function renderAccount(user) {
  const box = $('account');
  box.replaceChildren();
  if (!user) return;
  const avatar = h('span', { class: 'avatar', 'aria-hidden': 'true' });
  if (user.photoURL) avatar.append(h('img', { src: user.photoURL, alt: '', referrerpolicy: 'no-referrer' }));
  else avatar.textContent = (user.displayName || user.email || '?').slice(0, 1).toUpperCase();
  box.append(
    h('span', { class: 'account-who', title: user.email || '' }, avatar, h('span', { class: 'account-label', text: LOCAL_TEST ? '本機沙盒' : '已登入 Google' })),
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
      h('code', { id: 'deniedUid', text: info.uid || '' }),
      h('div', { class: 'row' },
        h('button', { class: 'btn', type: 'button', onclick: () => navigator.clipboard?.writeText(info.uid || '').then(() => toast('已複製 UID')), text: '複製 UID' }),
        h('button', { class: 'btn', type: 'button', onclick: logout, html: `${icon('logout')}<span>登出</span>` }),
      ),
    );
  } else if (kind === 'unconfigured') {
    g.append(h('p', { class: 'gate-title', text: 'Firebase 尚未設定' }));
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
      const who = params.get('as');
      const cred = A.GoogleAuthProvider.credential(JSON.stringify({ sub: who, email: `${who}@example.test`, email_verified: true, name: who }));
      await A.signInWithCredential(auth, cred);
      return;
    }
    await A.signInWithPopup(auth, makeProvider());
  } catch (e) {
    if (e.code !== 'auth/popup-closed-by-user' && e.code !== 'auth/cancelled-popup-request') {
      renderGate('signed-out', { error: `登入失敗：${errText(e)}`, offerRedirect: e.code === 'auth/popup-blocked' });
    }
  } finally {
    const b = $('loginBtn');
    if (b) b.disabled = false;
  }
}

async function loginRedirect() {
  try { await fb.A.signInWithRedirect(fb.auth, makeProvider()); } catch (e) { renderGate('signed-out', { error: `重導向登入失敗：${errText(e)}` }); }
}

async function logout() {
  teardown();
  if (LOCAL_TEST) { setState('gate'); renderGate('signed-out'); return; }
  try { await fb.A.signOut(fb.auth); } catch (e) { toast(`登出失敗：${errText(e)}`); }
}

// ---------- 啟動 ----------
async function boot() {
  if (LOCAL_TEST) {
    // 本機開發測試沙盒：載入預設公開種子連結與工具，直接對接本機 ACC 伺服器
    const seed = await import('./seed-data.js');
    renderAccount({ displayName: 'Eric (Local)', email: 'local@test' });
    setState('ready');
    linksCache = seed.DEFAULT_LINKS.map((l) => ({ ...l }));
    renderLinks(linksCache.map((l) => ({ id: l.id, data: () => l })));
    renderTools(seed.DEFAULT_TOOLS.map((t) => ({ id: t.id, data: () => t })));
    tasks = seed.LEGACY_DEFAULT_TODOS.slice(0, 3).map((text, i) => ({ id: `demo-${i + 1}`, text, done: i === 1, order: i + 1 }));
    renderTasks();
    renderQuota({
      updatedAt: Date.now(),
      services: [
        { name: 'ChatGPT Plus / Dot', leftPct: 82, resetText: '每週滾動額度（人工紀錄）', label: '人工紀錄' },
        { name: 'Gemini AI Pro', leftPct: 76, resetText: '每日重置（人工紀錄）', label: '人工紀錄' },
        { name: 'Antigravity', leftPct: 88, resetText: '本機測試快照', label: '人工紀錄' },
      ],
    }, 'firestore');
    await refreshAccOverviewAndViews();
    return;
  }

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
    const db = F.getFirestore(app);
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
    if (fb.auth.currentUser?.uid !== user.uid) return;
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
  unsubs.forEach((u) => { try { u(); } catch { /* ignore */ } });
  unsubs = [];
  clearInterval(legacyTimer); legacyTimer = null;
  uid = null; tasks = []; linksCache = []; quotaMode = null; quotaData = null; quotaHistory = [];
  pendingWrites = 0; migrationShown = false; latestOverview = null;
  ['siteLinks', 'toolList', 'quotaGrid', 'todoList', 'migrateBox', 'accMigrateBox', 'unifiedTaskList', 'roundtableRoot', 'collabRoot', 'quotaSettingsRoot'].forEach((id) => $(id)?.replaceChildren());
  if ($('migrateBox')) $('migrateBox').hidden = true;
  if ($('accMigrateBox')) $('accMigrateBox').hidden = true;
  hideToast();
}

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
  refreshAccOverviewAndViews();
}

async function seedIfNeeded(meta) {
  const { F, db } = fb;
  const needLinks = !meta.linksSeededAt;
  const needTools = !meta.toolsSeededAt;
  if (!needLinks && !needTools) return;
  let seed;
  try { seed = await import('./seed-data.js'); } catch { return; }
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

// ---------- 完整保留：我的網站 ----------
function renderLinks(docs) {
  const box = $('siteLinks');
  box.replaceChildren();
  linksCache = docs.map((d) => ({ id: d.id, ...d.data() }));
  for (const l of linksCache) {
    if (typeof l.url !== 'string' || !l.url.startsWith('https://')) continue;
    box.append(h('a', {
      class: `pill tone-${/^[a-z]+$/.test(l.tone || '') ? l.tone : 'gold'}`,
      href: l.url, target: '_blank', rel: 'noopener noreferrer', id: `site-${l.id}`,
    }, iconEl(l.icon in P ? l.icon : 'planet'), h('span', { text: l.label }), iconEl('arrow', 'icon arrow')));
  }
  if (!linksCache.length) box.append(h('span', { class: 'skeleton', text: '尚無網站連結' }));
}

// ---------- 完整保留：行動工具 ----------
function renderTools(docs) {
  const box = $('toolList');
  box.replaceChildren();
  let hasRsScan = false;
  for (const d of docs) {
    const t = d.data();
    if (typeof t.url !== 'string' || !/^(https:\/\/|\.{1,2}\/)/.test(t.url)) continue;
    const isRsScan = d.id === 'rs-scan' || /rs_30m_4h_1d\.html|rs_scanner_v2_preview\.html|rs_scanner_v1_legacy\.html/.test(t.url);
    if (isRsScan && hasRsScan) continue;
    if (isRsScan) hasRsScan = true;
    const url = isRsScan ? './trading-in-the-zone/rs_30m_4h_1d.html' : t.url;
    const a = h('a', { class: 'tool-chip', href: url, id: `tool-${d.id}` },
      iconEl('scan'), h('span', { text: t.label }), iconEl('chev', 'icon chev'));
    if (t.newTab && !isRsScan) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
    box.append(h('div', { class: 'tool' }, a, t.description ? h('span', { class: 'tool-desc', text: t.description }) : null));
  }
  if (!hasRsScan) {
    const rsLink = h('a', { class: 'tool-chip', href: './trading-in-the-zone/rs_30m_4h_1d.html', id: 'tool-rs-scan' },
      iconEl('scan'), h('span', { text: 'RS 掃圖' }), iconEl('chev', 'icon chev'));
    box.prepend(h('div', { class: 'tool' }, rsLink, h('span', { class: 'tool-desc', text: 'RS Scanner · 行情雷達' })));
  }
  const hero = h('a', { class: 'tool-chip', href: 'https://wyverner2005.github.io/web-game/hero-civ/' },
    iconEl('scan'), h('span', { text: 'Butterfly × Civilization' }), iconEl('chev', 'icon chev'));
  box.append(h('div', { class: 'tool' }, hero, h('span', { class: 'tool-desc', text: 'Butterfly Hero Kingdom／CHAD\'s Civilization 切換' })));
}

// ---------- 完整保留：AI 資源監控 ----------
function onQuotaDoc(snap) {
  if (snap.exists()) {
    quotaMode = 'firestore';
    clearInterval(legacyTimer); legacyTimer = null;
    const d = snap.data();
    quotaData = d;
    if (Array.isArray(d.history)) quotaHistory = d.history;
    renderQuota(d, 'firestore');
    if (latestOverview) renderOverviewPanel(latestOverview);
  } else {
    loadLegacyQuota();
  }
}

async function loadLegacyQuota() {
  quotaMode = 'legacy';
  if (!legacyTimer) legacyTimer = setInterval(() => quotaMode === 'legacy' && loadLegacyQuota(), 5 * 60 * 1000);
  const myUid = uid;
  try {
    const resp = await fetch(`${LEGACY.quotaUrl}?t=${Date.now()}`, { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (myUid === uid && quotaMode === 'legacy') {
      quotaData = data;
      renderQuota(data, 'legacy');
      if (latestOverview) renderOverviewPanel(latestOverview);
    }
  } catch (e) {
    if (myUid === uid) $('quotaUpdated').textContent = `讀取失敗，請稍後再試（${errText(e)}）`;
  }
}

async function refreshQuota() {
  const btn = $('refreshBtn');
  btn.classList.add('spinning'); btn.disabled = true;
  try {
    if (quotaMode === 'firestore' && fb) {
      const snap = await fb.F.getDocFromServer(ref('quotas', 'latest'));
      onQuotaDoc(snap);
    } else if (!LOCAL_TEST) {
      await loadLegacyQuota();
    }
    await refreshAccOverviewAndViews();
  } catch (e) { toast(`重新整理失敗：${errText(e)}`); }
  finally { btn.classList.remove('spinning'); btn.disabled = false; }
}

const MONO = [
  ['muse', 'var(--lavender)'],
  ['antigravity · claude', 'var(--gold)'],
  ['antigravity', 'var(--sage)'],
  ['gemini', 'var(--blue)'],
  ['gpt', 'var(--sage)'],
  ['chatgpt', 'var(--sage)'],
  ['claude', 'var(--copper)'],
];
function fmtReset(s) {
  const at = Number(s?.resetAt);
  const extra = String(s?.resetText || '').split('·').slice(1).join('·').trim();
  if (!Number.isFinite(at) || at <= 0) return String(s?.resetText || '');
  const diff = Math.max(0, at - Date.now());
  const d = Math.floor(diff / 86400000), hh = Math.floor((diff % 86400000) / 3600000);
  const dt = new Date(at);
  const date = `${dt.getMonth() + 1}/${dt.getDate()} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
  return `${d}天${hh}小時後重置（${date}）${extra ? ' · ' + extra : ''}`;
}
function renderQuota(data, source) {
  const grid = $('quotaGrid');
  grid.replaceChildren();
  const services = Array.isArray(data?.services) ? data.services : [];
  for (const s of services) {
    const pct = Number.isFinite(s?.leftPct) ? Math.max(0, Math.min(100, s.leftPct)) : null;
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
  } else upd.textContent = '更新時間不明';
  $('quotaSource').replaceChildren(source === 'firestore'
    ? h('span', { class: 'source-tag', text: `來源：${data?.source || 'Firestore（人工／Muse）'}` })
    : h('span', { class: 'source-tag legacy', text: '來源：舊同步服務（過渡）' }));
}

// ---------- 完整保留：Firestore 待辦（作為原始備份與離線保障） ----------
function onTasks(snap) {
  tasks = snap.docs.map((d) => ({ id: d.id, ...d.data(), pending: d.metadata.hasPendingWrites }));
  renderTasks();
  taskCenter.renderAccMigrationBanner();
  if (!pendingWrites) setSave(snap.metadata.hasPendingWrites ? 'busy' : 'ok');
  if (migrationShown) refreshMigrationDupes();
}

function renderTasks() {
  const list = $('todoList');
  if (!list) return;
  const editing = list.querySelector('.todo-edit');
  if (editing) return;
  list.replaceChildren();
  if (!tasks.length) { list.append(h('li', { class: 'todo-empty', text: '目前沒有 Firestore 原始待辦。' })); return; }
  for (const t of tasks) {
    const cb = h('input', { type: 'checkbox', 'aria-label': `完成：${t.text}` });
    cb.checked = !!t.done;
    cb.addEventListener('change', () => fb && persist(fb.F.updateDoc(ref('tasks', t.id), { done: cb.checked, updatedAt: fb.F.serverTimestamp() })));
    const text = h('span', { class: 'todo-text', text: t.text });
    const li = h('li', { class: `todo${t.done ? ' done' : ''}${t.pending ? ' pending' : ''}`, 'data-id': t.id },
      h('label', { class: 'check' }, cb, h('span', { html: `<svg viewBox="0 0 24 24">${P.check}</svg>` })),
      text,
      h('button', { class: 'icon-btn', type: 'button', title: '編輯', html: icon('pencil'), onclick: () => startEdit(li, t) }),
      h('button', { class: 'icon-btn danger', type: 'button', title: '刪除', html: icon('trash'), onclick: () => removeTask(t) }),
    );
    list.append(li);
  }
}

function startEdit(li, t) {
  if (!fb) return;
  const input = h('input', { class: 'field todo-edit', value: t.text, maxlength: '500' });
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
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(true); } if (e.key === 'Escape') finish(false); });
  input.addEventListener('blur', () => finish(true));
}

async function addTask(e) {
  e?.preventDefault();
  const input = $('todoInput');
  const text = normText(input.value);
  if (!text) { input.focus(); return; }
  const owner = $('quickOwner')?.value || 'eric';
  const prio = $('quickPrio')?.value || 'P2';
  try {
    const handled = await taskCenter.handleQuickSubmit(text, owner, prio);
    if (handled) { input.value = ''; return; }
  } catch (err) {
    toast(`指令／派工失敗：${err.message}`);
    return;
  }
  if (!fb || !uid) return;
  const order = tasks.reduce((m, t) => Math.max(m, Number(t.order) || 0), 0) + 1;
  const docRef = fb.F.doc(col('tasks'));
  input.value = '';
  const ok = await persist(fb.F.setDoc(docRef, { text, done: false, order, createdAt: fb.F.serverTimestamp(), updatedAt: fb.F.serverTimestamp() }));
  if (!ok) input.value = text;
}

async function removeTask(t) {
  if (!fb) return;
  const { id, pending, ...data } = t;
  const ok = await persist(fb.F.deleteDoc(ref('tasks', id)));
  if (!ok) return;
  toast(`已刪除「${t.text.length > 18 ? t.text.slice(0, 18) + '…' : t.text}」`, {
    label: '復原',
    run: () => persist(fb.F.setDoc(ref('tasks', id), { ...data, createdAt: data.createdAt || fb.F.serverTimestamp(), updatedAt: fb.F.serverTimestamp() })),
  });
}

async function persist(promise) {
  pendingWrites++;
  setSave('busy');
  try { await promise; pendingWrites--; if (!pendingWrites) setSave('ok'); return true; }
  catch (e) { pendingWrites--; setSave('error', `儲存失敗（${errText(e)}）`); return false; }
}
function setSave(kind, msg) {
  const el = $('saveState');
  if (!el) return;
  el.className = `save-state${kind === 'busy' ? ' busy' : kind === 'error' ? ' error' : ''}`;
  el.textContent = msg || (kind === 'busy' ? '儲存中…' : '已同步到雲端');
}

// ---------- 完整保留：舊 Worker → Firestore 遷移 ----------
let migration = null;
async function prepareMigration() {
  if (sessionStorage.getItem('ac-migrate-later') === '1' || localStorage.getItem('ac-migrate-dismissed') === '1') return;
  const myUid = uid;
  let raw = null, data = null;
  try {
    const resp = await fetch(`${LEGACY.todoUrl}?t=${Date.now()}`, { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    raw = await resp.text();
    data = JSON.parse(raw);
  } catch { return; }
  if (myUid !== uid) return;
  let items, source;
  if (Array.isArray(data?.items) && data.items.length) {
    items = data.items.map((it) => ({ text: normText(it?.text), done: !!it?.done })).filter((it) => it.text);
    source = 'legacy-worker';
  } else {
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
  const box = $('migrateBox');
  box.replaceChildren(
    h('h3', { text: `匯入更早期舊版待辦至 Firestore：${migration.items.length} 筆` }),
    h('div', { class: 'row' },
      h('button', { class: 'btn btn-gold btn-xs', type: 'button', id: 'migrateBtn', onclick: runMigration, text: fresh.length ? `匯入 ${fresh.length} 筆` : '標記完成' }),
      h('button', { class: 'btn btn-xs', type: 'button', onclick: () => { sessionStorage.setItem('ac-migrate-later', '1'); box.hidden = true; }, text: '稍後' }),
    ),
  );
  box.hidden = false;
}

async function runMigration() {
  const { F, db } = fb;
  const existing = new Set(tasks.map((t) => normText(t.text)));
  const existingIds = new Set(tasks.map((t) => t.id));
  const base = tasks.reduce((m, t) => Math.min(m, Number(t.order) || 0), 0) - migration.items.length - 1;
  const now = F.serverTimestamp();
  const batch = F.writeBatch(db);
  batch.set(ref('backups', `legacy-todo-${migration.fetchedAt}`), { kind: migration.source, createdAt: now, payload: JSON.stringify(migration) });
  let count = 0;
  migration.items.forEach((it, i) => {
    if (existing.has(it.text)) return;
    const id = `legacy-${String(i).padStart(2, '0')}-${hash(it.text)}`;
    if (existingIds.has(id)) return;
    batch.set(ref('tasks', id), { text: it.text.slice(0, 500), done: it.done, order: base + i, createdAt: now, updatedAt: now, legacySource: migration.source });
    count++;
  });
  batch.set(ref('meta', 'migration'), { version: MIGRATION_VERSION, updatedAt: now, todosImportedAt: now, todosCount: count }, { merge: true });
  if (await persist(batch.commit())) { $('migrateBox').hidden = true; toast(`已匯入 ${count} 筆舊待辦`); }
}

function exportTasks() {
  download(`action-compass-tasks-${new Date().toISOString().slice(0, 10)}.json`, {
    exportedAt: new Date().toISOString(), format: 'action-compass/tasks@1',
    items: tasks.map(({ id, text, done, order, legacySource }) => ({ id, text, done, order, legacySource })),
  });
}

async function importTasks(file) {
  if (!fb) return;
  try {
    const data = JSON.parse(await file.text());
    const items = Array.isArray(data?.items) ? data.items : [];
    const texts = new Set(tasks.map((t) => normText(t.text)));
    const { F, db } = fb;
    const batch = F.writeBatch(db);
    const now = F.serverTimestamp();
    let n = 0, order = tasks.reduce((m, t) => Math.max(m, Number(t.order) || 0), 0);
    for (const it of items) {
      const text = normText(it?.text).slice(0, 500);
      if (!text || texts.has(text)) continue;
      batch.set(ref('tasks', F.doc(col('tasks')).id), { text, done: !!it.done, order: ++order, createdAt: now, updatedAt: now });
      texts.add(text); n++;
    }
    if (n && await persist(batch.commit())) toast(`已還原 ${n} 筆待辦`);
  } catch (e) { toast(`還原失敗：${errText(e)}`); }
}

// ---------- Toast ----------
function toast(msg, action) {
  const t = $('toast');
  clearTimeout(toastTimer);
  t.replaceChildren(h('span', { text: msg }));
  if (action) t.append(h('button', { class: 'btn btn-gold', type: 'button', onclick: () => { hideToast(); action.run(); }, text: action.label }));
  t.hidden = false;
  toastTimer = setTimeout(hideToast, action ? 7000 : 3600);
}
function hideToast() { clearTimeout(toastTimer); if ($('toast')) $('toast').hidden = true; }

// ---------- 事件綁定 ----------
$('todoForm').addEventListener('submit', addTask);
$('newTaskBtn').addEventListener('click', () => taskCenter.openAdvancedCreateModal());
$('quickCmdFocusBtn').addEventListener('click', () => { switchTab('tasks'); $('todoInput')?.focus(); });
$('editSitesBtn').addEventListener('click', () => collabUI.openShortcutsModal());
$('manualQuotaBtn').addEventListener('click', () => collabUI.openManualQuotaModal());
$('quotaEditBtn2').addEventListener('click', () => collabUI.openManualQuotaModal());
$('newMeetingBtn').addEventListener('click', () => roundtableUI.openCreateMeetingModal());
$('collabRefreshBtn').addEventListener('click', () => collabUI.renderCollab());
$('refreshBtn').addEventListener('click', refreshQuota);
$('exportBtn').addEventListener('click', exportTasks);
$('importBtn').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) importTasks(f); });
window.addEventListener('pageshow', (e) => { if (e.persisted && uid) refreshQuota(); });

boot();
