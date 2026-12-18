# RS Scanner V2.2 — Precursor Pattern Library 架構、低 Token 控管與備份回滾方案

- **基準版本**：`wyverner2005/knowledge-planet@bcba044`（V2.1 正式版 `main`）
- **交付模式**：獨立 Preview（**未修改 `main`、未覆蓋 `rs_30m_4h_1d.html`、未切換 Muse 正式排程**）

---

## 一、V2.2 新增與整合檔案清單（V2.1 正式檔 0 變動）

> 已確認 `rs_30m_4h_1d.html`、`observation.json`、`watchlists.json`、`rs80.json`、`sync_tv_watchlists.py`、`cf_stock_proxy_worker.js` 皆 **0 行變動**。

| 檔案路徑 | 說明 |
|---|---|
| `trading-in-the-zone/rs_pattern_library_preview.html` | V2.2 成功走勢前置樣貌圖鑑獨立 Preview（沿用 V2.1 深色工作站配色、字體、`computeMA()` 與 `drawKlineChart()`，含雙週期同步 `as_of_time` 回放、盲測模式、關鍵價位研究介面、成功 vs 失敗並排比較） |
| `trading-in-the-zone/rs_scanner_v2_preview.html` | 以最新 V2.1 正式版（`bcba044`）為基礎升級的 V2.2 預覽頁，僅新增頂部 `📚 走勢圖鑑` 入口與卡片 `📚` 收藏研究案例按鈕（保留 V2.1 全部功能） |
| `trading-in-the-zone/pattern-library-index.json` | 公開去識別圖鑑索引（5.1 KB；含分類 A–K、結果定義、Astra 額度設定與分頁清單，絕不含私有筆記） |
| `trading-in-the-zone/pattern-library-cases-p1.json` ~ `p5.json` | 公開分頁案例資料（177 檔：170 筆真實案例＋7 筆明確標示 `SAMPLE_TEST_DATA` 測試樣本） |
| `trading-in-the-zone/pattern-library-snapshots/<case_id>.json` | 17 檔按需載入的雙週期完整歷史快照（10 檔真實台美股歷史 K 線＋7 檔標示測試樣本） |
| `trading-in-the-zone/rs-scanner-v2/sql/migrations/20261218_002_pattern_library_sqlite.sql` | 增量 SQLite migration（新增 `pattern_cases`, `pattern_snapshots`, `pattern_case_candles`, `pattern_outcomes`, `pattern_analyses`, `astra_quota_ledger`，並無損重用擴充 V2.1 `human_feedback`） |
| `trading-in-the-zone/rs-scanner-v2/sql/migrations/20261218_002_pattern_library_d1.sql` | 增量 Cloudflare D1 migration |
| `trading-in-the-zone/rs-scanner-v2/pattern_taxonomy.json` | 版本化初始型態分類（A–K，可由 Muse 自主擴充 `MUSE_*`）與結果定義、Astra 額度設定 |
| `trading-in-the-zone/rs-scanner-v2/pattern_library.py` | 零 LLM 案例生成、規則分類、嚴格來源隔離（禁止 Futures→Spot 混用）、反前視雙週期切片、版本化結果驗證與分頁匯出 |
| `trading-in-the-zone/rs-scanner-v2/pattern_replay_core.js` | 純 JS 反前視回放引擎、盲測過濾器、多版本關鍵價位中立比較表（與瀏覽器／Node 共用） |
| `trading-in-the-zone/rs-scanner-v2/astra_research.py` | 選用「手動觸發」Astra 深度研究閘道（預設關閉自動呼叫、快取重用、日／週額度控制、超額優雅降級不阻斷掃描） |
| `trading-in-the-zone/rs-scanner-v2/notion_selective_importer.py` | 唯讀選擇性 Notion 舊圖庫匯入篩檢工具（僅驗證四條件，不修改／不刪除原 Notion） |
| `trading-in-the-zone/rs-scanner-v2/seed_preview_library.py` | Preview 資料庫建立與匯出工具 |
| `trading-in-the-zone/rs-scanner-v2/db.py` / `v2_core.js` | 增量支援 V2.2 migration runner、既有 V2.1 `human_feedback` 欄位升級、`patternBookmarks` 與 `patternManualLevels` 私有同步（Firebase `rs-sync-v2`） |

---

## 二、低 Token 設計與成本控管方案（Section 15）

| 任務層級 | 執行引擎 | Token 消耗 | 控管機制 |
|---|---|---:|---|
| **OHLCV 擷取、MA30/45/60、結構特徵、K 線繪圖、快照生成、案例去重、結果追蹤、A–K 基礎規則分類** | 純 Python (`pattern_library.py`) + 純 JS Canvas (`pattern_replay_core.js`) | **0 tokens** | 100% 程式確定性計算；絕不使用 AI 生成 K 線圖 |
| **每日掃描建庫與更新圖鑑** | `import_observation.py` + `pattern_library.py` | **0 tokens** | 無須任何 LLM 即可完整建立與更新全部圖鑑頁面 |
| **每週 Muse 自主研究**（候選新型態、假說、關鍵價位覆盤） | Muse（限定對高優先或新案例抽樣） | 低（按週控管） | 結果寫入 `pattern_analyses (analyst='MUSE_INDEPENDENT')`，同快照同版本快取重用 |
| **Astra 深度研究（選用高階引擎）** | `astra_research.py`（**預設 `autoCallEnabled: false`**） | **預設 0 tokens** | 僅接受手動觸發；強制先查 `pattern_analyses` 唯一索引快取；受 `astra_quota_ledger` 限制（預設每日上限 5 次 / 50k tokens、每週 20 次 / 200k tokens）；超額回傳 `QUOTA_EXCEEDED` 絕不阻斷日常掃描 |

---

## 三、行情資料品質與反前視偏差保證

1. **禁止 Futures → Spot 混用**：`strict_crypto_source_of()` 依 `.P` 嚴格區分 `BN-FUT` 與 `BN-SPOT`，絕不以現貨 K 線冒充永續合約歷史案例；台美股完整保存交易所、交易時段、時區（`Asia/Taipei` / `America/New_York`）與價格調整方式（`SPLIT_ADJUSTED_YAHOO`）。
2. **案例 K 線永久歸檔**：歷史案例 OHLCV 另存於 `pattern_case_candles`，即使清理一般 `candles` 快取或主機重啟，案例與雙週期快照仍永久保留。
3. **單一 `as_of_time` 防前視切片**：高低週期皆嚴格過濾 `closeTime <= as_of_time`；均線、Y 軸高低點座標、成交量區間皆僅由截點前已收盤 K 棒計算；盲測模式徹底隱藏 `outcome_status`、MFE/MAE、Stage 4 與成敗標籤直到主動揭曉。
4. **防倖存者偏差**：自動分類保留 `CONTINUED` / `CONFIRMED`、`INVALIDATED`（假突破 `I`／結構破壞 `J`）、`NOT_CONFIRMED`（B 級未確認 `K`，與結構破壞嚴格分開）、`PENDING`、以及未升至 S 級的對照樣本（`is_control_sample=1`）。`B → S` 僅為評級演變標籤，絕不等同成功。

---

## 四、資料備份與回滾方案

1. **SQLite 增量升級與秒級回滾**：
   - 執行 V2.2 migration 前，先以 `ScannerDB.backup_to()` 產生熱備份：
     ```bash
     python3 -c "from db import ScannerDB; ScannerDB('/var/lib/rs-scanner/rs_scanner_v2.sqlite').backup_to('/var/backups/rs-scanner/pre_v22_$(date +%Y%m%d).sqlite')"
     ```
   - V2.2 採純增量 DDL（不刪除或改名任何 V2.0/V2.1 資料表與欄位；既有的 `human_feedback` 僅安全 `ALTER TABLE ADD COLUMN` 新增可空／預設欄位）。
   - 若需回滾：以 `ScannerDB.restore_from('/var/backups/rs-scanner/pre_v22_YYYYMMDD.sqlite', '/var/lib/rs-scanner/rs_scanner_v2.sqlite')` 即可完整恢復。
2. **前端與 Firebase 零破壞隔離**：
   - 正式頁 `rs_30m_4h_1d.html` 完全未動；Preview 頁獨立於 `rs_pattern_library_preview.html` 與 `rs_scanner_v2_preview.html`。
   - 新增私有欄位 `patternBookmarks` 與 `patternManualLevels` 掛於 `rs-sync-v2` 中作為向後相容的可選 LWW Map，V2.1 正式版讀取時完全忽略且不受影響；刪除這些 Preview 檔案即零痕跡回滾。
