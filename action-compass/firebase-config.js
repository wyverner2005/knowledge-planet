// 行動羅盤 — Firebase 前端設定
//
// Firebase Web config（apiKey、projectId…）本來就會出現在每個使用者的瀏覽器裡，
// 它不是密碼，也不代表授權。真正擋住別人的是 Firestore Security Rules
// （action-compass/firebase/firestore.rules，只允許指定 UID）。
// 不要把 service account JSON、管理員金鑰或 Muse 帳密放進這個檔案。

export const firebaseConfig = {
  apiKey: 'AIzaSyCv-lPpOBsQSvwAMrevAYx29rSIDAvnWJw',
  authDomain: 'action-compass-f49e4.firebaseapp.com',
  projectId: 'action-compass-f49e4',
  storageBucket: 'action-compass-f49e4.firebasestorage.app',
  messagingSenderId: '970474134593',
  appId: '1:970474134593:web:319cc6b0994d78409cbac0',
  measurementId: 'G-GDQ6R38MSM',
};

// 舊版資料來源（Cloudflare Worker，既有、未變更）。
// ‧ quota：Muse 目前寫入的位置；Firestore 尚未收到 Muse 資料前，作為過渡顯示來源。
// ‧ todo：只在第一次遷移時讀取，行動羅盤不會再寫回、也不會刪除這裡的資料（方便回復）。
export const LEGACY = {
  quotaUrl: 'https://rs-stock-proxy.wyverner2005.workers.dev/quota',
  todoUrl: 'https://rs-stock-proxy.wyverner2005.workers.dev/todo',
};

// AI Command Center (ACC) 後端設定：
// 僅設定公開 Worker 網址；身分驗證全程使用 Firebase ID Token，絕不在前端存放任何金鑰。
export const ACC = {
  baseUrl: 'https://ai-command-center.wyverner2005.workers.dev',
  fallbackDashboardUrl: 'https://ai-command-center.wyverner2005.workers.dev/',
};
