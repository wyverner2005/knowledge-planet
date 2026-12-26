/* Pattern Lab V1 — Private Google Drive Cloud Sync & Local Backup Manager
 *
 * Security & Honesty Rules:
 * - NEVER commits private data, Drive folder IDs, OAuth client IDs, or tokens to public GitHub.
 * - OAuth Client ID and Drive Folder ID are stored ONLY in the user's browser localStorage.
 * - Strictly distinguishes 4 sync states:
 *   LOCAL_ONLY (本機已收藏) | PENDING_SYNC (等待同步) | CLOUD_SYNCED (雲端已同步) | SYNC_FAILED (同步失敗)
 * - NEVER labels browser IndexedDB or local file download as CLOUD_SYNCED!
 * - Compatible with Google Drive folder structure:
 *   Pattern_Reference/10_Dynamic_Patterns/
 *     ├── 01_Private_Replay_Backups
 *     ├── 02_Legacy_Import
 *     ├── 03_Cases
 *     ├── 04_Thumbnails
 *     ├── 05_Feature_Index
 *     └── 06_Sync_Log
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./pattern-db.js'), require('./pattern-taxonomy.js'));
  } else {
    root.PatternLabSync = factory(root.PatternLabDB, root.PatternLabTaxonomy);
  }
}(typeof self !== 'undefined' ? self : this, function (DB, TAX) {
  'use strict';

  const CONFIG_KEY = 'pattern_lab_drive_sync_config_v1';
  const DRIVE_SUBDIRS = Object.freeze([
    '01_Private_Replay_Backups',
    '02_Legacy_Import',
    '03_Cases',
    '04_Thumbnails',
    '05_Feature_Index',
    '06_Sync_Log',
  ]);

  let accessToken = null;
  let tokenExpiresAt = 0;
  let tokenClient = null;
  let gisLoaded = false;

  function loadConfig() {
    try {
      const raw = localStorage.getItem(CONFIG_KEY);
      if (!raw) return defaultConfig();
      return { ...defaultConfig(), ...JSON.parse(raw) };
    } catch {
      return defaultConfig();
    }
  }

  function defaultConfig() {
    return {
      oauthClientId: '',
      rootFolderId: '',
      autoSync: false,
      scope: 'https://www.googleapis.com/auth/drive',
      lastSyncedAt: '',
      lastError: '',
      resolvedFolders: {},
    };
  }

  function saveConfig(patch) {
    const next = { ...loadConfig(), ...(patch || {}) };
    if (next.rootFolderId) {
      next.rootFolderId = extractDriveFolderId(next.rootFolderId);
    }
    try {
      localStorage.setItem(CONFIG_KEY, JSON.stringify(next));
    } catch (_) {}
    return next;
  }

  function extractDriveFolderId(input) {
    const s = String(input || '').trim();
    if (!s) return '';
    const m = s.match(/\/folders\/([A-Za-z0-9_-]{10,})/);
    if (m) return m[1];
    return /^[A-Za-z0-9_-]{10,}$/.test(s) ? s : '';
  }

  function isAuthorized() {
    return !!(accessToken && Date.now() < tokenExpiresAt - 30000);
  }

  function getAuthSummary() {
    const cfg = loadConfig();
    const hasClientId = !!cfg.oauthClientId;
    const hasFolder = !!cfg.rootFolderId;
    return {
      authorized: isAuthorized(),
      hasClientId,
      hasFolder,
      autoSync: !!cfg.autoSync,
      lastSyncedAt: cfg.lastSyncedAt || '',
      lastError: cfg.lastError || '',
      missingAuthItems: [
        ...(!hasClientId ? ['Google Cloud OAuth 2.0 Web Client ID（需在 GCP Console 將 https://wyverner2005.github.io 加入已授權 JavaScript 來源並啟用 Google Drive API）'] : []),
        ...(!hasFolder ? ['私有 Google Drive 目標資料夾（Pattern_Reference/10_Dynamic_Patterns/ 網址或 ID）'] : []),
        ...(hasClientId && !isAuthorized() ? ['尚未完成本次瀏覽器 Google 帳號登入授權'] : []),
      ],
    };
  }

  function ensureGisScript() {
    if (gisLoaded && typeof google !== 'undefined' && google.accounts?.oauth2) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      if (typeof document === 'undefined') {
        reject(new Error('非瀏覽器環境'));
        return;
      }
      const existing = document.querySelector('script[data-gis-sdk]');
      if (existing && typeof google !== 'undefined' && google.accounts?.oauth2) {
        gisLoaded = true;
        resolve();
        return;
      }
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.defer = true;
      s.dataset.gisSdk = '1';
      s.onload = () => { gisLoaded = true; resolve(); };
      s.onerror = () => reject(new Error('無法載入 Google Identity Services SDK'));
      document.head.appendChild(s);
    });
  }

  async function signInGoogleDrive() {
    const cfg = loadConfig();
    if (!cfg.oauthClientId) {
      throw new Error('請先於同步設定填入 Google OAuth 2.0 Web Client ID（僅存於此瀏覽器）');
    }
    await ensureGisScript();
    return new Promise((resolve, reject) => {
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: cfg.oauthClientId.trim(),
        scope: cfg.scope || 'https://www.googleapis.com/auth/drive',
        callback: (resp) => {
          if (resp.error) {
            reject(new Error(resp.error_description || resp.error));
            return;
          }
          accessToken = resp.access_token;
          tokenExpiresAt = Date.now() + (Number(resp.expires_in) || 3500) * 1000;
          resolve({ authorized: true, expiresAt: tokenExpiresAt });
        },
      });
      tokenClient.requestAccessToken({ prompt: isAuthorized() ? '' : 'consent' });
    });
  }

  function signOutGoogleDrive() {
    if (accessToken && typeof google !== 'undefined' && google.accounts?.oauth2?.revoke) {
      try { google.accounts.oauth2.revoke(accessToken, () => {}); } catch (_) {}
    }
    accessToken = null;
    tokenExpiresAt = 0;
  }

  async function driveFetch(url, options) {
    if (!isAuthorized()) {
      throw new Error('Google Drive 尚未登入授權或權杖已過期');
    }
    const headers = new Headers(options?.headers || {});
    headers.set('Authorization', 'Bearer ' + accessToken);
    const resp = await fetch(url, { ...options, headers });
    if (resp.status === 401) {
      accessToken = null;
      tokenExpiresAt = 0;
      throw new Error('Google Drive 授權已過期（HTTP 401），請重新登入');
    }
    if (!resp.ok) {
      let detail = '';
      try { detail = await resp.text(); } catch (_) {}
      throw new Error(`Google Drive API HTTP ${resp.status}${detail ? ': ' + detail.slice(0, 140) : ''}`);
    }
    return resp;
  }

  async function findOrCreateFolder(parentId, name) {
    const q = encodeURIComponent(`'${parentId}' in parents and name='${name.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const listResp = await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=5`);
    const listJson = await listResp.json();
    if (Array.isArray(listJson.files) && listJson.files.length) {
      return listJson.files[0].id;
    }
    const createResp = await driveFetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        mimeType: 'application/vnd.google-apps.folder',
        parents: [parentId],
      }),
    });
    const created = await createResp.json();
    return created.id;
  }

  async function ensureDirectoryStructure() {
    const cfg = loadConfig();
    let rootId = cfg.rootFolderId;
    if (!rootId) {
      // Search for existing 10_Dynamic_Patterns folder in user's Drive
      const q = encodeURIComponent("name='10_Dynamic_Patterns' and mimeType='application/vnd.google-apps.folder' and trashed=false");
      const resp = await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=5`);
      const data = await resp.json();
      if (!data.files?.length) {
        throw new Error('找不到 10_Dynamic_Patterns 資料夾，請於同步設定貼上 Google Drive 資料夾網址或 ID');
      }
      rootId = data.files[0].id;
      saveConfig({ rootFolderId: rootId });
    }
    const folders = { root: rootId };
    for (const dir of DRIVE_SUBDIRS) {
      folders[dir] = await findOrCreateFolder(rootId, dir);
    }
    saveConfig({ resolvedFolders: folders });
    return folders;
  }

  async function upsertJsonFile(folderId, fileName, jsonObj) {
    const q = encodeURIComponent(`'${folderId}' in parents and name='${fileName.replace(/'/g, "\\'")}' and trashed=false`);
    const existingResp = await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=1`);
    const existingData = await existingResp.json();
    const existingId = existingData.files?.[0]?.id || null;

    const boundary = 'patternlab_' + Math.random().toString(36).slice(2);
    const metadata = existingId
      ? { name: fileName, mimeType: 'application/json' }
      : { name: fileName, mimeType: 'application/json', parents: [folderId] };
    const body = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(metadata),
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(jsonObj, null, 2),
      `--${boundary}--`,
    ].join('\r\n');

    const url = existingId
      ? `https://www.googleapis.com/upload/drive/v3/files/${existingId}?uploadType=multipart&fields=id,modifiedTime`
      : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime';
    const resp = await driveFetch(url, {
      method: existingId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
    return await resp.json();
  }

  /**
   * Push local unsynced/pending cases, feature index, and sync log to Google Drive.
   * Sets CLOUD_SYNCED ONLY after Drive API confirms upload with file ID.
   */
  async function syncPushToDrive(onProgress) {
    const folders = await ensureDirectoryStructure();
    const cases = await DB.listCaseIndex();
    const toSync = cases.filter((c) => c.sync_status !== 'CLOUD_SYNCED');
    let synced = 0;
    let failed = 0;

    for (let i = 0; i < toSync.length; i++) {
      const meta = toSync[i];
      if (onProgress) onProgress(`正在同步 ${i + 1}/${toSync.length}：${meta.symbol}`);
      await DB.updateCaseMeta(meta.case_id, { sync_status: 'PENDING_SYNC', sync_error: '' }, false);
      try {
        const bundle = await DB.exportSingleCaseBundle(meta.case_id);
        const fileName = `${meta.case_id}.json`;
        const uploaded = await upsertJsonFile(folders['03_Cases'], fileName, bundle);
        await DB.updateCaseMeta(meta.case_id, {
          sync_status: 'CLOUD_SYNCED',
          sync_error: '',
          cloud_file_id: uploaded.id || '',
          cloud_synced_at: new Date().toISOString(),
        }, false);
        synced++;
      } catch (err) {
        failed++;
        await DB.updateCaseMeta(meta.case_id, {
          sync_status: 'SYNC_FAILED',
          sync_error: err.message || String(err),
        }, false);
      }
    }

    // Upload lightweight feature index & case index to 05_Feature_Index
    if (onProgress) onProgress('更新特徵索引 05_Feature_Index…');
    const indexPayload = await DB.exportAllIndexJson();
    await upsertJsonFile(folders['05_Feature_Index'], 'pattern_lab_feature_index.json', indexPayload);

    // Append sync log to 06_Sync_Log
    const syncStamp = new Date().toISOString();
    const logSummary = {
      synced_at_utc: syncStamp,
      total_cases: cases.length,
      pushed_synced: synced,
      pushed_failed: failed,
      origin: typeof location !== 'undefined' ? location.origin : '',
    };
    await upsertJsonFile(folders['06_Sync_Log'], `sync-${syncStamp.slice(0, 10)}.json`, logSummary);
    await DB.appendSyncLog({ type: 'DRIVE_SYNC_PUSH', synced, failed });
    saveConfig({ lastSyncedAt: syncStamp, lastError: failed ? `${failed} 筆同步失敗` : '' });
    return { synced, failed, total: cases.length };
  }

  /**
   * Pull JSON cases/backups from Drive (`01_Private_Replay_Backups`, `02_Legacy_Import`, `03_Cases`)
   * with strict schema validation and zero duplication.
   */
  async function syncPullFromDrive(onProgress) {
    const folders = await ensureDirectoryStructure();
    const targets = ['03_Cases', '01_Private_Replay_Backups', '02_Legacy_Import'];
    let added = 0;
    let updated = 0;
    let duplicates = 0;
    let skipped = 0;

    for (const dirName of targets) {
      const fid = folders[dirName];
      if (!fid) continue;
      if (onProgress) onProgress(`掃描雲端目錄 ${dirName}…`);
      const q = encodeURIComponent(`'${fid}' in parents and mimeType='application/json' and trashed=false`);
      const listResp = await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,size,modifiedTime)&pageSize=100`);
      const listData = await listResp.json();
      for (const file of listData.files || []) {
        if (Number(file.size || 0) > 25 * 1024 * 1024) {
          skipped++;
          continue;
        }
        try {
          if (onProgress) onProgress(`讀取 ${dirName}/${file.name}…`);
          const dlResp = await driveFetch(`https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`);
          const json = await dlResp.json();
          const res = await DB.importJsonPayload(json, { fileName: `${dirName}/${file.name}` });
          added += res.added || 0;
          updated += res.updated || 0;
          duplicates += res.duplicates || 0;
          // Mark pulled dynamic cases as CLOUD_SYNCED if they came from 03_Cases
          if (dirName === '03_Cases' && Array.isArray(res.caseIds)) {
            for (const cid of res.caseIds) {
              await DB.updateCaseMeta(cid, {
                sync_status: 'CLOUD_SYNCED',
                cloud_file_id: file.id,
                cloud_synced_at: file.modifiedTime || new Date().toISOString(),
              }, false);
            }
          }
        } catch (_) {
          skipped++;
        }
      }
    }

    const stamp = new Date().toISOString();
    await DB.appendSyncLog({ type: 'DRIVE_SYNC_PULL', added, updated, duplicates, skipped });
    saveConfig({ lastSyncedAt: stamp, lastError: '' });
    return { added, updated, duplicates, skipped };
  }

  /**
   * Local file download backup (clearly NOT cloud sync!).
   */
  async function downloadJsonFile(obj, fileName) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return {
    DRIVE_SUBDIRS,
    loadConfig,
    saveConfig,
    extractDriveFolderId,
    isAuthorized,
    getAuthSummary,
    signInGoogleDrive,
    signOutGoogleDrive,
    syncPushToDrive,
    syncPullFromDrive,
    downloadJsonFile,
  };
}));
