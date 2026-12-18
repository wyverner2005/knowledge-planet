// 行動羅盤 — 一次性種子資料（只在 Firestore 尚無資料時被動態載入）
//
// ‧ 這五個網站與 RS 掃圖頁本來就是公開網址，放在這裡不會增加曝光。
// ‧ LEGACY_DEFAULT_TODOS 與舊版 ai-quota.html 的 DEFAULT_TODOS 完全相同：
//   舊版在雲端清單為空時會顯示這 7 筆，所以遷移時以它作為「舊畫面上看到的清單」。
// ‧ 第一次登入並寫入 Firestore 後，連結、工具與待辦都只從 Firestore 讀取。
//   之後若想讓清單只存在 Firestore，可以刪掉本檔；app.js 找不到本檔時會略過種子步驟。

export const DEFAULT_LINKS = [
  { id: 'trading-zone',   label: '交易心流', url: 'https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/', icon: 'chart',     tone: 'gold',     order: 1 },
  { id: 'story-planet',   label: '故事星球', url: 'https://journeys-on-earth.wyverner.chatgpt.site/#world',               icon: 'mountain',  tone: 'lavender', order: 2 },
  { id: 'knowledge',      label: '知識星球', url: 'https://wyverner2005.github.io/knowledge-planet/',                     icon: 'planet',    tone: 'blue',     order: 3 },
  { id: 'beyond-the-sky', label: '天空之外', url: 'https://wyverner2005.github.io/beyond-the-sky/',                      icon: 'telescope', tone: 'amber',    order: 4 },
  { id: 'clinic-notes',   label: '山裡有光', url: 'https://wyverner2005.github.io/clinic-notes/',                        icon: 'trees',     tone: 'sage',     order: 5 },
];

// RS 掃圖：v2 正式版相對連結、同分頁開啟；RS 頁有 📊 羅盤返回按鈕。
// 既有 Firestore 文件若仍指向預覽/舊版，app.js renderTools 會正規化到此正式 URL。
export const DEFAULT_TOOLS = [
  { id: 'rs-scan', label: 'RS 掃圖', url: './trading-in-the-zone/rs_30m_4h_1d.html',
    description: 'RS Scanner v2 正式版 · 行情雷達 · 1D / 4H / 1H / 30M', newTab: false, order: 1 },
];

export const LEGACY_DEFAULT_TODOS = [
  'RS 跨裝置同步：手機與電腦輸入同步密碼',
  'TV 與網頁清單精算（綠色清單 +1、00 清單 +19）',
  '昆特牌素材整理上傳 Drive，派工 Antigravity',
  '診所衛教貼文核准發布',
  '診所 Instagram 帳號建立',
  '洗衣機購買決定',
  '7 Wonders Duel 修正與 Firebase 設定檢查',
];
