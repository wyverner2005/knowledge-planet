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
    if(listJson.files?.length>1)throw Error("同名資料夾衝突："+name);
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
      if(data.files.length!==1) throw Error('同名資料夾不只一個，請指定雲端資料夾網址');
      rootId = data.files[0].id;
      saveConfig({ rootFolderId: rootId });
    }
    await requirePrivateFolder(rootId);
    const folders = { root: rootId };
    for (const dir of DRIVE_SUBDIRS) {
      folders[dir] = await findOrCreateFolder(rootId, dir);
      await requirePrivateFolder(folders[dir]);
    }
    saveConfig({ resolvedFolders: folders });
    return folders;
  }

  async function upsertJsonFile(folderId, fileName, jsonObj, createOnly=false) {
    const q = encodeURIComponent(`'${folderId}' in parents and name='${fileName.replace(/'/g, "\\'")}' and trashed=false`);
    const existingResp = await driveFetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,shared)&pageSize=1`);
    const existingData = await existingResp.json();
    if(!createOnly && existingData.files?.some(f=>f.shared))throw Error("拒絕更新共用檔案");
    const existingId = createOnly ? null : (existingData.files?.[0]?.id || null);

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

  // Immutable case revisions: competing edits never overwrite the capture or
  // each other in Drive. The revision chain is separate from user metadata.
  const editableKeys=['collect_reason','pattern_types','primary_pattern','ai_suggested_patterns','user_overridden_patterns','traded','trade_result','max_r','actual_r','notion_url','notion_target_type','source_type','triage_done','super_move','volume_events'];
  const defaults={collect_reason:'',pattern_types:[],primary_pattern:'',ai_suggested_patterns:[],user_overridden_patterns:false,traded:null,trade_result:'',max_r:null,actual_r:null,notion_url:'',notion_target_type:'',source_type:'RS_SCANNER',triage_done:false,super_move:false,volume_events:[]};
  function stable(v){
    if(Array.isArray(v))return v.map(stable);
    if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])]));
    return v;
  }
  const equal=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b));
  function editable(meta){return Object.fromEntries(editableKeys.map(k=>[k,meta[k]??defaults[k]]))}
  async function requirePrivateFolder(id){
    const f=await (await driveFetch('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id)+'?fields=id,shared,trashed,mimeType')).json();
    if(f.shared||f.trashed||f.mimeType!=='application/vnd.google-apps.folder')throw Error('同步只支援未共用的私人資料夾');
  }
  async function listJsonFiles(folderId){
    const q=encodeURIComponent("'"+folderId+"' in parents and mimeType='application/json' and trashed=false");
    let token='';const out=[];
    do{
      const url='https://www.googleapis.com/drive/v3/files?q='+q+'&fields=nextPageToken,files(id,name,size,modifiedTime,shared)&pageSize=100'+(token?'&pageToken='+encodeURIComponent(token):'');
      const page=await (await driveFetch(url)).json();
      out.push(...(page.files||[]));token=page.nextPageToken;
    }while(token);
    return out;
  }
  const fileCache=new Map();
  async function download(file){
    if(file.shared)throw Error('略過共用檔案');
    if(Number(file.size||0)>25*1024*1024)throw Error('檔案大於 25 MB');
    const key=file.id+':'+file.modifiedTime;
    if(fileCache.has(key))return fileCache.get(key);
    const json=await (await driveFetch('https://www.googleapis.com/drive/v3/files/'+file.id+'?alt=media')).json();
    // Keep memory bounded. No tokens or private case data in localStorage.
    if(fileCache.size>=30)fileCache.delete(fileCache.keys().next().value);
    fileCache.set(key,json);return json;
  }
  function parseRevision(file,json){
    if(json.bundle_type!=='pattern_lab_cases_v1'||json.cases?.length!==1)throw Error('案例格式不符');
    const {meta,capture}=json.cases[0];
    if(!capture||!meta||meta.capture_id!==capture.capture_id||meta.case_id!==TAX.buildStableCaseId(capture))throw Error('案例 ID 不符');
    const rev=json.sync_revision;
    if(rev){
      if(!/^[0-9a-f-]{36}$/.test(rev.id)||!Array.isArray(rev.parents)||!rev.parents.every(p=>typeof p==='string')||file.name!==meta.case_id+'--'+rev.id+'.json')throw Error('版本格式不符');
      return {id:rev.id,parents:rev.parents,file,json,meta,capture};
    }
    if(file.name!==meta.case_id+'.json')throw Error('舊版案例檔名不符');
    return {id:'legacy:'+file.id+':'+file.modifiedTime,parents:[],file,json,meta,capture};
  }
  function chooseHeads(revisions){
    const superseded=new Set(revisions.flatMap(r=>r.parents));
    const heads=revisions.filter(r=>!superseded.has(r.id));
    if(!heads.length)return null;
    const first=heads[0];
    if(heads.some(r=>!equal(r.capture,first.capture)||!equal(editable(r.meta),editable(first.meta))))return null;
    return heads;
  }
  async function markCloud(meta,revision){
    await DB.updateCaseMeta(meta.case_id,{sync_status:'CLOUD_SYNCED',sync_error:'',cloud_file_id:revision.file.id,cloud_synced_at:revision.file.modifiedTime||new Date().toISOString(),cloud_revision:revision.id},false);
  }
  async function markConflict(meta,reason){
    if(meta)await DB.updateCaseMeta(meta.case_id,{sync_status:'SYNC_FAILED',sync_error:reason},false);
  }
  async function reconcileCloud(folders,onProgress){
    let added=0,updated=0,duplicates=0,skipped=0;
    const blocked=new Set(),remote=new Map();
    // First load raw backups. Never replace existing capture or metadata.
    for(const dir of ['01_Private_Replay_Backups','02_Legacy_Import']){
      for(const file of await listJsonFiles(folders[dir])){
        try{
          const json=await download(file);
          if(!Array.isArray(json.records))continue;
          const res=await DB.importJsonPayload(json,{fileName:dir+'/'+file.name});
          added+=res.added||0;duplicates+=res.duplicates||0;
          if(res.conflicts){skipped+=res.conflicts;for(const r of json.records)blocked.add(r.capture_id);}
        }catch(err){skipped++;}
      }
    }
    const groups=new Map();
    for(const file of await listJsonFiles(folders['03_Cases'])){
      try{
        const r=parseRevision(file,await download(file));
        const k=r.capture.capture_id;
        if(!groups.has(k))groups.set(k,[]);
        groups.get(k).push(r);
      }catch(err){skipped++;throw Error('雲端案例無法驗證，為避免覆蓋已暫停上傳：'+file.name);}
    }
    for(const [captureId,revisions] of groups){
      let local=await DB.getCaseMeta(captureId);
      const heads=chooseHeads(revisions);
      if(!heads){blocked.add(captureId);skipped++;await markConflict(local,'雲端存在不同版本，兩份均保留');continue;}
      remote.set(captureId,heads);
      const head=heads[0];
      if(blocked.has(captureId))continue;
      if(onProgress)onProgress('合併 '+head.meta.symbol);
      const raw=await DB.getRawCapture(captureId);
      if(raw&&!equal(raw,head.capture)){
        blocked.add(captureId);skipped++;await markConflict(local,'原始行情內容不同，保留兩端');continue;
      }
      if(local&&local.case_id!==head.meta.case_id){blocked.add(captureId);skipped++;await markConflict(local,'案例 ID 衝突');continue;}
      const prior=revisions.find(r=>r.id===local?.cloud_revision)
        || revisions.find(r=>r.file.id===local?.cloud_file_id&&r.file.modifiedTime===local?.cloud_synced_at);
      if(local&&raw&&equal(editable(local),editable(head.meta))){
        duplicates++;await markCloud(local,head);continue;
      }
      const defaultLocal=raw&&DB.buildCaseMetaFromCapture(raw,null,null);
      const unchanged=local&&(prior?equal(editable(local),editable(prior.meta)):
        (local.sync_status==='LOCAL_ONLY'&&defaultLocal&&equal(editable(local),editable(defaultLocal))));
      if(local&&!unchanged){
        if(prior&&heads.some(r=>r.id===prior.id)){
          // Only this device edited a known remote head. Upload a child below.
          continue;
        }
        blocked.add(captureId);skipped++;await markConflict(local,'本機和雲端分類不同，保留兩端，請先備份再確認');continue;
      }
      try{
        const res=await DB.importJsonPayload(head.json,{fileName:head.file.name});
        if(res.conflicts)throw Error('原始資料衝突');
        local=await DB.getCaseMeta(captureId);
        if(!local)throw Error('案例未匯入');
        await markCloud(local,head);
        if(raw)updated++;else added++;
      }catch(err){blocked.add(captureId);skipped++;await markConflict(local,err.message);}
    }
    return {added,updated,duplicates,skipped,blocked,remote};
  }
  async function pushCases(folders,pull,onProgress){
    let synced=0,failed=0;
    const cases=await DB.listCaseIndex();
    for(const meta of cases){
      if(pull.blocked.has(meta.capture_id))continue;
      if(meta.sync_status==='CLOUD_SYNCED'&&pull.remote.has(meta.capture_id))continue;
      try{
        const bundle=await DB.exportSingleCaseBundle(meta.case_id);
        if(!bundle.cases[0].capture)throw Error('找不到原始行情');
        const id=crypto.randomUUID();
        bundle.sync_revision={id,parents:(pull.remote.get(meta.capture_id)||[]).map(r=>r.id)};
        if(onProgress)onProgress('上傳 '+meta.symbol);
        const uploaded=await upsertJsonFile(folders['03_Cases'],meta.case_id+'--'+id+'.json',bundle,true);
        if(!uploaded.id)throw Error('Drive 未回傳檔案 ID');
        const latest=await DB.getCaseMeta(meta.case_id);
        const unchanged=equal(editable(latest),editable(bundle.cases[0].meta));
        await DB.updateCaseMeta(meta.case_id,{sync_status:unchanged?'CLOUD_SYNCED':'PENDING_SYNC',sync_error:'',cloud_file_id:uploaded.id,cloud_synced_at:uploaded.modifiedTime||new Date().toISOString(),cloud_revision:id},false);
        synced++;
      }catch(err){failed++;await markConflict(meta,err.message);}
    }
    // The feature index is a derived convenience file, never the source of truth.
    if(synced)await upsertJsonFile(folders['05_Feature_Index'],'pattern_lab_feature_index.json',await DB.exportAllIndexJson());
    return {synced,failed,total:cases.length};
  }
  let running=null;
  function runSync(push,onProgress){
    if(running)return running;
    running=(async()=>{
      await DB.syncFromSharedCaptures();
      const folders=await ensureDirectoryStructure();
      const pull=await reconcileCloud(folders,onProgress);
      const result=push?await pushCases(folders,pull,onProgress):{synced:0,failed:0};
      const summary={added:pull.added,updated:pull.updated,duplicates:pull.duplicates,skipped:pull.skipped,...result};
      if(pull.added||pull.updated){try{localStorage.setItem('pl-cloud-change',Date.now().toString())}catch{}}
      await DB.appendSyncLog({type:push?'DRIVE_SYNC_BOTH':'DRIVE_SYNC_PULL',...summary});
      saveConfig({lastSyncedAt:new Date().toISOString(),lastError:summary.skipped||summary.failed?'有 '+(summary.skipped+summary.failed)+' 筆待處理，原資料保留':''});
      return summary;
    })().catch(err=>{saveConfig({lastError:err.message});throw err}).finally(()=>{running=null});
    return running;
  }
  const syncBoth=onProgress=>runSync(true,onProgress);
  const syncPushToDrive=syncBoth;
  const syncPullFromDrive=onProgress=>runSync(false,onProgress);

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
    syncBoth,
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

