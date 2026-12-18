# RS Scanner V2.2 — 驗收測試報告（12 項標準 + V2.1 回歸 + 桌機／手機實測）

## 一、測試環境與版本

- **基準 Commit**：`wyverner2005/knowledge-planet@bcba044`（V2.1 正式版 `main`）
- **測試分支（僅本機）**：`feat/rs-scanner-v2.2-preview`
- **Schema / Taxonomy / Evaluation Version**：`schemaVersion: 2.2.0`、`taxonomyVersion: 2.2.0`、`evaluationRuleVersion: outcome_v2.2.0`
- **自動化測試總計**：**31 / 31 PASS**（V2.0 Backend 6/6 ＋ V2.1 Frontend 13/13 ＋ V2.2 Backend 7/7 ＋ V2.2 Replay & Bookmark 5/5）
- **實測資料集**：由最新 `observation.json`（792 筆、2026-12-18 09:10）匯入建立 **170 筆真實案例**（含 **10 檔真實台美股歷史 K 線** 如 `TWSE:1232 大統益`、`TWSE:1476 儒鴻`、`ORKA`、`TREX`、`SHO`）＋ **7 筆明確標示 `🧪 測試樣本（非實盤）`** 的完整雙週期回放案例（共 177 筆）。

---

## 二、12 項驗收標準逐項結果

| # | 驗收項目 | 驗證測試 | 結果 | 關鍵證據 |
|---|---|---|---|---|
| **1** | 相同 setup 重複掃描不會重複建立案例 | `test_pattern_library_v22.py::test_01` + 實測重建 | **PASS** | 同 setup 掃描 10 次僅建立 1 筆 `pattern_cases`；170 筆真實案例重跑 `cases_created=0, cases_updated=170` |
| **2** | 雙週期圖表使用同一歷史截點 | `test_pattern_library_v22.py::test_02` + `test_pattern_replay_v22.mjs::T2` + 實機回放 | **PASS** | 高低週期嚴格共用單一 `as_of_time`（實測 `4H` 74 根＋`30M` 592 根同步截斷於 `12/10 16:00`，按下一根同步推進至 `12/10 16:30` / 593 根） |
| **3** | 回放時完全沒有未來 K 棒及結果資訊 | `test_pattern_replay_v22.mjs::T3` + 桌機盲測實測 | **PASS** | 注入未來極端高價棒 (`999999`) 後，歷史 Y 軸 `minPrice/maxPrice` 與 MA 100% 不變；盲測模式實測隱藏 `Stage 4`、`MFE/MAE`、成敗標籤與 AI 覆盤，按「👁 揭曉後續結果」才顯示 |
| **4** | 圖表均線與既有圖牆計算一致 | `test_pattern_replay_v22.mjs::T4` | **PASS** | 直接從正式版 `rs_30m_4h_1d.html` 擷取 `computeMA()` 與 `pattern_replay_core.js` 比對 SMA/EMA 30/45/60，120 根序列 **bit-for-bit 完全一致** |
| **5** | 失敗案例及尚待驗證案例正常保存 | `test_pattern_library_v22.py::test_05_06` + `T12` | **PASS** | 同時保存 `INVALIDATED`（假突破 `I` / 結構破壞 `J`）、`NOT_CONFIRMED`（B 級未確認 `K`，與結構破壞嚴格分開）與 `PENDING` |
| **6** | `B → S` 不被直接視為成功 | `test_pattern_library_v22.py::test_05_06` | **PASS** | `B→S` 假突破反例同時標記 `E_B_TO_S_UPGRADE` + `I_FALSE_BREAKOUT`，結果狀態嚴格判為 `INVALIDATED`（非成功） |
| **7** | 清空掃圖版面不影響案例收藏 | `test_pattern_replay_v22.mjs::T7` + 實機收藏測試 | **PASS** | 於 `rs_scanner_v2_preview.html` 收藏 `MMTUSDT.P` 後立即出現在圖鑑 `⭐ 我的收藏`；清空掃圖事件後 `patternBookmarks` 與關聯 `human_feedback` 皆完整保留，跨裝置 LWW Tombstone 同步不復活 |
| **8** | 重啟後案例及快照持續存在 | `test_pattern_library_v22.py::test_08` | **PASS** | 清除一般 `candles` 快取並重開 SQLite 連線後，7 案例、≥24 快照與 >4,000 根 `pattern_case_candles` 永久存留 |
| **9** | 歷史資料不足時不補造資料 | `test_pattern_library_v22.py::test_09` | **PASS** | 79 筆無 `symbolMeta` 舊資料標記 `INSUFFICIENT_DATA`（`mfe=None, mae=None`）；嚴格區分 `BN-FUT` vs `BN-SPOT` 禁止混用；Notion 舊圖庫不合規紀錄歸類 `HISTORICAL_REFERENCE_ONLY` |
| **10** | 手機及電腦圖鑑閱讀正常 | 瀏覽器實測（桌機 `1440×900` + 手機 `390×844`） | **PASS** | 兩端皆 **0 JS 錯誤**；手機橫向無溢位（`382px ≤ 390px`）；桌機並排比較雙圖（`647×253`）與手機高／低週期切換皆正常；已修正重疊關鍵價位標籤錯層避讓 |
| **11** | 不使用 Astra 也能正常建立圖鑑 | `test_pattern_library_v22.py::test_11` | **PASS** | 0 次 Astra 呼叫完成全庫建立與匯出；啟用模擬 runner 驗證同快照快取重用（0 重複消耗）與日上限超額回傳 `QUOTA_EXCEEDED` 不阻斷掃描 |
| **12** | 所有既有 RS 圖牆、TV 匯出、Firebase 及 Muse 掃描不受影響 | `test_backend_acceptance.py` (6/6) + `test_frontend_acceptance.mjs` (13/13) + `test_12` | **PASS** | 正式版 `rs_30m_4h_1d.html` 0 行變動；既有 V2.1 `human_feedback` 舊表經增量 migration 無損升級保留原紀錄；V2.1 STALE／V1 遷移／TV 匯出回歸全數通過 |
