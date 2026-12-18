# Muse AI 對接與預覽部署指令（RS Scanner V2.2 — Precursor Pattern Library）

> ⚠️ **安全紅線**：本次為 V2.2 獨立 Preview 驗收。**未經使用者明確驗收通過前，絕對不可修改 `main` 上的 `rs_30m_4h_1d.html`、不可修改 `observation.json` / `watchlists.json` / `rs80.json`、不可切換現有正式掃描排程、不可提交任何 `.sqlite` 檔案至 GitHub Pages、不可修改或刪除原 Notion 資料。**

---

## 階段一：獨立 V2.2 Preview 部署供驗收（不影響 V2.1 正式版）

請將以下指令交給 **Muse AI**：

```
請幫我從 Google Drive「web app / RS-Scanner-V2.2-Pattern-Library-Preview」資料夾下載：
rs-scanner-v2.2-pattern-library-preview.zip
進行「獨立 Preview」測試部署（以 wyverner2005/knowledge-planet 最新 main commit bcba044 為基礎），嚴格遵守以下規則：

1. 絕對不可修改以下既有正式檔案：
   - trading-in-the-zone/rs_30m_4h_1d.html（維持 V2.1 正式版不動）
   - trading-in-the-zone/observation.json
   - trading-in-the-zone/watchlists.json
   - trading-in-the-zone/rs80.json
   - sync_tv_watchlists.py
   - cf_stock_proxy_worker.js
   - 嚴禁提交任何 .sqlite 檔案至 GitHub Pages。

2. 僅新增／更新以下獨立 Preview 與 V2.2 模組檔案：
   - trading-in-the-zone/rs_pattern_library_preview.html（新增：獨立走勢圖鑑預覽頁）
   - trading-in-the-zone/rs_scanner_v2_preview.html（更新為 V2.1+V2.2 預覽版，含 📚 走勢圖鑑入口與卡片收藏鈕）
   - trading-in-the-zone/pattern-library-index.json
   - trading-in-the-zone/pattern-library-cases-p1.json ~ p5.json
   - trading-in-the-zone/pattern-library-snapshots/*.json
   - trading-in-the-zone/rs-scanner-v2/（新增 sql/migrations/20261218_002_pattern_library_*.sql、pattern_taxonomy.json、pattern_library.py、pattern_replay_core.js、astra_research.py、notion_selective_importer.py、seed_preview_library.py、tests/test_pattern_*.{py,mjs}、docs/04~05 及更新後的 db.py / v2_core.js）

3. 預覽驗收網址：
   - 走勢圖鑑 Preview：https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/rs_pattern_library_preview.html
   - RS Scanner V2.2 Preview：https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/rs_scanner_v2_preview.html
   - 原 V2.1 正式版（完全不受影響）：https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/rs_30m_4h_1d.html

4. 部署後請執行全部 4 組自動化測試並回報結果：
   - python3 trading-in-the-zone/rs-scanner-v2/tests/test_backend_acceptance.py (6/6 PASS)
   - node trading-in-the-zone/rs-scanner-v2/tests/test_frontend_acceptance.mjs (13/13 PASS)
   - python3 trading-in-the-zone/rs-scanner-v2/tests/test_pattern_library_v22.py (7/7 PASS)
   - node trading-in-the-zone/rs-scanner-v2/tests/test_pattern_replay_v22.mjs (5/5 PASS)
```

---

## 階段二：待驗收通過後，Muse 持久化 SQLite 排程與自主研究對接

```
我已驗收通過 RS Scanner V2.2 走勢圖鑑 Preview。請在我的 Muse 持久化執行環境中進行以下對接（不修改正式交易策略與 Baseline）：

1. 先備份現有 SQLite 資料庫：
   python3 -c "import sys; sys.path.insert(0, 'trading-in-the-zone/rs-scanner-v2'); from db import ScannerDB; ScannerDB('/var/lib/rs-scanner/rs_scanner_v2.sqlite').backup_to('/var/backups/rs-scanner/pre_v22_backup.sqlite')"

2. 執行增量 Migration（db.py 自動套用 20261218_002_pattern_library_sqlite.sql 並無損擴充既有 human_feedback 加上 case_id / is_bookmark / research_priority）。

3. 每日掃描工作流程（0 LLM tokens）：
   在每日掃描與補掃寫入 SQLite 後執行：
   python3 trading-in-the-zone/rs-scanner-v2/pattern_library.py \
     --db /var/lib/rs-scanner/rs_scanner_v2.sqlite \
     --out-dir trading-in-the-zone \
     --fetch-live --max-live-fetch 20
   （嚴格區分 BN-FUT 與 BN-SPOT，絕不混用；僅推送公開去識別 pattern-library-*.json 與 pattern-library-snapshots/*.json，絕不推送 .sqlite 或私人回饋。）

4. Firebase 私有回饋同步：
   將 rs-sync-v2 的 humanFeedback 與 patternBookmarks 同步寫入 SQLite human_feedback（依 feedback_id 去重，僅提高研究優先級，絕不覆寫 AI 判讀或 outcome）。

5. 每週 Muse 自主研究（低 Token）：
   針對新增成功案例、失敗反例（I/J）、B 級未確認（K）與高優先收藏案例進行覆盤，另存新版本至 pattern_analyses (analyst='MUSE_INDEPENDENT')，提出候選新型態與假說（不得直接修改 Baseline 或正式策略）。

6. Astra 深度研究維持預設關閉（autoCallEnabled: false），僅於我手動點名特定 case_id 時透過 astra_research.py 執行並遵守日／週額度與快取重用。

7. 若我決定將圖鑑正式上線，再將 rs_pattern_library_preview.html 複製為 rs_pattern_library.html，並把 📚 走勢圖鑑入口與收藏鈕合入 rs_30m_4h_1d.html。
```
