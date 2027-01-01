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
    module.exports = factory(
      require('./pattern-db.js'),
      require('./pattern-taxonomy.js'),
      require('../../rs-scanner-v2/dynamic-pattern-capture.js')
    );
  } else {
    root.PatternLabSync = factory(root.PatternLabDB, root.PatternLabTaxonomy, root.RSDynamicPattern);
  }
}(typeof self !== 'undefined' ? self : this, function (DB, TAX, DP) {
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
  const editableKeys=['collect_reason','pattern_types','primary_pattern','ai_suggested_patterns','user_overridden_patterns','traded','trade_result','max_r','actual_r','notion_url','notion_target_type','source_type','triage_done','super_move','volume_events','is_failure_sample','execution_environment','holding_high','holding_low','holding_price_source','sop_score','min_r','entry_price','exit_price','stop_loss','entry_zone'];
  const defaults={collect_reason:'',pattern_types:[],primary_pattern:'',ai_suggested_patterns:[],user_overridden_patterns:false,traded:null,trade_result:'',max_r:null,actual_r:null,notion_url:'',notion_target_type:'',source_type:'RS_SCANNER',triage_done:false,super_move:false,volume_events:[],is_failure_sample:null,execution_environment:null,holding_high:null,holding_low:null,holding_price_source:null,sop_score:null,min_r:null,entry_price:null,exit_price:null,stop_loss:null,entry_zone:null};
  function stable(v){
    if(Array.isArray(v))return v.map(stable);
    if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])]));
    return v;
  }
  const equal=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b));
  function editable(meta){
    const result=Object.fromEntries(editableKeys.map(k=>[k,meta[k]??defaults[k]]));
    for(const key of ['shape_30m','shape_1h'])if(meta[key]!==undefined)result[key]=TAX.normalizeShape30(meta[key]);
    return result;
  }
  // Cached clients and the V1 Gateway may omit new fields on child revisions.
  // Resolve only from immutable ancestors, never from timestamps or guesses.
  // Multiple differing parent values, malformed values or incomplete ancestry
  // on a tagged history are conflicts; explicit manual [] is a real value.
  function resolveShapeHistory(revisions, readValue, withValue) {
    const byId=new Map(revisions.map(r=>[r.id,r]));
    const memo=new Map(), visiting=new Set();
    const tagged=revisions.some(r=>readValue(r)!==undefined);
    function resolve(id) {
      if(memo.has(id))return memo.get(id);
      if(visiting.has(id))throw Error('低週期形態版本循環');
      const rev=byId.get(id);
      if(!rev){if(tagged)throw Error('低週期形態版本祖先缺失');return undefined;}
      visiting.add(id);
      let value=TAX.normalizeShape30(readValue(rev));
      if(value===undefined){
        const values=(rev.parents||[]).map(resolve);
        if(values.some(v=>!equal(v,values[0])))throw Error('低週期形態祖先衝突，保留所有版本');
        value=values[0];
      }
      visiting.delete(id);memo.set(id,value);return value;
    }
    return revisions.map(r=>withValue(r,resolve(r.id)));
  }
  const shapeKeys=['shape_30m','shape_1h'];
  const resolveAccountShapes=revs=>shapeKeys.reduce((list,key)=>resolveShapeHistory(list,
    r=>r.editable?.[key] !== undefined ? r.editable[key] : r.gateway_ext?.[key],
    (r,v)=>v===undefined?r:{...r,editable:{...r.editable,[key]:v}}),revs);
  const resolveDriveShapes=revs=>shapeKeys.reduce((list,key)=>resolveShapeHistory(list,r=>r.meta[key],
    (r,v)=>v===undefined?r:{...r,meta:{...r.meta,[key]:v},
      json:{...r.json,cases:[{...r.json.cases[0],meta:{...r.meta,[key]:v}}]}}),revs);

  // Legacy V1 gateway revisions stored these fields outside editable.
  function revisionEditable(rev){return editable({...rev.gateway_ext,...rev.editable});}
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
  async function markDriveCloud(meta,revision){
    const syncedAt=revision.file.modifiedTime||new Date().toISOString();
    await DB.updateCaseMeta(meta.case_id,{
      cloud_file_id:revision.file.id,
      cloud_synced_at:syncedAt,
      cloud_revision:revision.id,
      drive_sync:{status:'CLOUD_SYNCED',error:'',file_id:revision.file.id,revision:revision.id,synced_at:syncedAt},
    },false);
  }
  async function markDriveConflict(meta,reason){
    if(meta)await DB.updateCaseMeta(meta.case_id,{
      drive_sync:{status:'SYNC_FAILED',error:reason},
    },false);
  }
  async function markFirebaseCloud(meta,info){
    await DB.updateCaseMeta(meta.case_id,{
      firebase_sync:{
        status:'CLOUD_SYNCED',
        error:'',
        owner_uid:info.ownerUid||'',
        doc_id:info.docId||'',
        revision:info.revision||'',
        synced_at:info.syncedAt||new Date().toISOString(),
      },
    },false);
  }
  async function markFirebaseConflict(meta,reason,ownerUid){
    if(!meta)return;
    const patch={status:'SYNC_FAILED',error:reason};
    if(ownerUid)patch.owner_uid=ownerUid;
    await DB.updateCaseMeta(meta.case_id,{firebase_sync:patch},false);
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
    for(const [captureId,rawRevisions] of groups){
      // Deleted cases stay deleted: Drive copies are ignored (not deleted
      // from Drive), and never counted as skipped/conflict.
      if(DB.isTombstoned && DB.isTombstoned(captureId))continue;
      let local=await DB.getCaseMeta(captureId);
      let revisions;
      try{revisions=resolveDriveShapes(rawRevisions);}
      catch(err){blocked.add(captureId);skipped++;await markDriveConflict(local,err.message);continue;}
      const heads=chooseHeads(revisions);
      if(!heads){blocked.add(captureId);skipped++;await markDriveConflict(local,'雲端存在不同版本，兩份均保留');continue;}
      remote.set(captureId,heads);
      const head=heads[0];
      if(blocked.has(captureId))continue;
      if(onProgress)onProgress('合併 '+head.meta.symbol);
      const raw=await DB.getRawCapture(captureId);
      if(raw&&!equal(raw,head.capture)){
        blocked.add(captureId);skipped++;await markDriveConflict(local,'原始行情內容不同，保留兩端');continue;
      }
      if(local&&local.case_id!==head.meta.case_id){blocked.add(captureId);skipped++;await markDriveConflict(local,'案例 ID 衝突');continue;}
      const dSync=local?.drive_sync||{};
      const prior=revisions.find(r=>r.id===(dSync.revision||local?.cloud_revision))
        || revisions.find(r=>r.file.id===(dSync.file_id||local?.cloud_file_id)&&r.file.modifiedTime===(dSync.synced_at||local?.cloud_synced_at));
      for(const key of shapeKeys)if(local && local[key]===undefined && prior?.meta[key]!==undefined){
        local=await DB.updateCaseMeta(local.case_id,{[key]:prior.meta[key]},false);
      }
      if(local&&raw&&equal(editable(local),editable(head.meta))){
        duplicates++;await markDriveCloud(local,head);continue;
      }
      const defaultLocal=raw&&DB.buildCaseMetaFromCapture(raw,null,null);
      const unchanged=local&&(prior?equal(editable(local),editable(prior.meta)):
        (((local.drive_sync?.status||'LOCAL_ONLY')==='LOCAL_ONLY')&&defaultLocal&&equal(editable(local),editable(defaultLocal))));
      if(local&&!unchanged){
        if(prior&&heads.some(r=>r.id===prior.id)){
          // Only this device edited a known remote head. Upload a child below.
          continue;
        }
        blocked.add(captureId);skipped++;await markDriveConflict(local,'本機和雲端分類不同，保留兩端，請先備份再確認');continue;
      }
      try{
        const res=await DB.importJsonPayload(head.json,{fileName:head.file.name});
        if(res.conflicts)throw Error('原始資料衝突');
        local=await DB.getCaseMeta(captureId);
        if(!local)throw Error('案例未匯入');
        await markDriveCloud(local,head);
        if(raw)updated++;else added++;
      }catch(err){blocked.add(captureId);skipped++;await markDriveConflict(local,err.message);}
    }
    return {added,updated,duplicates,skipped,blocked,remote};
  }
  async function pushCases(folders,pull,onProgress){
    let synced=0,failed=0;
    const cases=await DB.listCaseIndex();
    for(const meta of cases){
      if(DB.isTombstoned && DB.isTombstoned(meta.capture_id))continue;
      if(pull.blocked.has(meta.capture_id))continue;
      if((meta.drive_sync?.status||'LOCAL_ONLY')==='CLOUD_SYNCED'&&pull.remote.has(meta.capture_id))continue;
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
        const syncedAt=uploaded.modifiedTime||new Date().toISOString();
        await DB.updateCaseMeta(meta.case_id,{cloud_file_id:uploaded.id,cloud_synced_at:syncedAt,cloud_revision:id,drive_sync:{status:unchanged?'CLOUD_SYNCED':'PENDING_SYNC',error:'',file_id:uploaded.id,revision:id,synced_at:syncedAt}},false);
        synced++;
      }catch(err){failed++;await markDriveConflict(meta,err.message);}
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

  // =========================================================================
  // Firebase Account Cloud Sync (v1.3.1 Hardened — Shared Google Auth with RS Scanner)
  // - Reuses RS Scanner Firebase project (`web-app-885cf`, app `'rs-sync-v2'`)
  // - Strict cross-account isolation: tracks bound UID, requires confirmation on
  //   first bind when local unsynced cases exist, HARD-BLOCKS sync on UID switch.
  // - Content-addressed immutable payload docs (`pl-case-<cid>--<sha16>[--pN]`)
  //   written via atomic create-if-absent `runTransaction` (never blind overwrite).
  // - Manifest capacity guard (750 KB soft / 900 KB hard < Firestore 1 MiB) +
  //   post-write server read-back verification before marking CLOUD_SYNCED.
  // - Strictly isolated `firebase_sync` channel (never touches `drive_sync`).
  // =========================================================================

  const FB_APP_NAME = 'rs-sync-v2';
  const FB_CONFIG = Object.freeze({
    apiKey: 'AIzaSyA8_Wk-3NerdBL0s7pYtuAT3pXIe30BHAg',
    authDomain: 'web-app-885cf.firebaseapp.com',
    projectId: 'web-app-885cf',
    storageBucket: 'web-app-885cf.firebasestorage.app',
    messagingSenderId: '440715285538',
    appId: '1:440715285538:web:ff86f34d3e200c504c267b',
    measurementId: 'G-ZQ3CD1TYNB',
  });
  const FB_MANIFEST_DOC = 'pattern-lab-sync-v1';
  const FB_CASE_DOC_PREFIX = 'pl-case-';
  const FB_CHUNK_MAX_CHARS = 600000;
  const FB_MANIFEST_SOFT_LIMIT_BYTES = 750 * 1024;
  const FB_MANIFEST_HARD_LIMIT_BYTES = 900 * 1024;
  const DEVICE_ID_KEY = 'pattern_lab_device_id_v1';
  const ACCOUNT_META_KEY = 'pattern_lab_account_sync_meta_v1';
  const BOUND_OWNER_KEY = 'pattern_lab_account_owner_v1';

  let customFbAdapter = null;
  let fbApi = null;
  let fbUser = null;
  let fbAuthUnsub = null;
  let fbSnapUnsub = null;
  let fbSyncRunning = null;
  let fbSyncQueued = false;
  let fbSyncQueuedPush = false;
  let fbSyncQueuedPromise = null;
  let fbLastWriteToken = '';
  let fbStateListeners = new Set();
  let fbRemoteListeners = new Set();
  let fbOnlineHandler = null;
  let fbOfflineHandler = null;
  let fbState = {
    status: 'UNAUTHORIZED', // UNAUTHORIZED | CONFIRM_BIND | ACCOUNT_MISMATCH | SYNCING | SYNCED | OFFLINE | ERROR
    authorized: false,
    online: true,
    uid: '',
    email: '',
    boundUid: '',
    boundEmail: '',
    pendingBinding: null,
    syncing: false,
    lastSyncedAt: '',
    lastError: '',
    lastBackupId: '',
    lastSummary: null,
    manifestBytes: 0,
    manifestLimitBytes: FB_MANIFEST_HARD_LIMIT_BYTES,
    manifestWarning: '',
    cloudDocPath: '',
  };

  function utf8ByteLength(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(String(str || '')).length;
    }
    return String(str || '').length * 2;
  }

  async function sha256Hex(str) {
    const bytes = new TextEncoder().encode(String(str || ''));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('');
  }

  function getDeviceId() {
    try {
      let id = localStorage.getItem(DEVICE_ID_KEY);
      if (!id) {
        id = 'pl-dev-' + randomUuid().slice(0, 12);
        localStorage.setItem(DEVICE_ID_KEY, id);
      }
      return id;
    } catch (_) {
      return 'pl-dev-ephemeral';
    }
  }

  function randomUuid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    const rnd = () => Math.floor((1 + Math.random()) * 0x10000).toString(16).slice(1);
    return `${rnd()}${rnd()}-${rnd()}-4${rnd().slice(1)}-a${rnd().slice(1)}-${rnd()}${rnd()}${rnd()}`;
  }

  function loadAccountMeta() {
    try {
      const raw = localStorage.getItem(ACCOUNT_META_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (_) {
      return {};
    }
  }

  function saveAccountMeta(patch) {
    try {
      const next = { ...loadAccountMeta(), ...(patch || {}) };
      localStorage.setItem(ACCOUNT_META_KEY, JSON.stringify(next));
      return next;
    } catch (_) {
      return {};
    }
  }

  function getBoundAccountOwner() {
    try {
      const raw = localStorage.getItem(BOUND_OWNER_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      return obj && obj.uid ? obj : null;
    } catch (_) {
      return null;
    }
  }

  function setBoundAccountOwner(uid, email) {
    const rec = { uid: String(uid || ''), email: String(email || ''), bound_at: new Date().toISOString() };
    try { localStorage.setItem(BOUND_OWNER_KEY, JSON.stringify(rec)); } catch (_) {}
    return rec;
  }

  function isDeviceOnline() {
    if (customFbAdapter && typeof customFbAdapter.isOnline === 'function') {
      return !!customFbAdapter.isOnline();
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    return true;
  }

  function formatFirebaseError(err) {
    const code = String(err?.code || '').toLowerCase();
    const msg = String(err?.message || '');
    if (code === 'permission-denied' || /permission[_-]?denied/i.test(msg)) {
      return '雲端權限不足（permission-denied），請確認已登入正確帳號且 Firestore 允許讀寫 duelAccounts/{uid}/state';
    }
    if (code === 'unauthenticated' || /unauthenticated/i.test(msg)) {
      return '尚未通過帳號授權（unauthenticated），請重新登入 Google 帳號';
    }
    if (code === 'unavailable' || code === 'auth/network-request-failed' || /offline|network/i.test(msg)) {
      return '網路連線中斷或無法連線至雲端，本機資料已安全保留';
    }
    if (code === 'resource-exhausted') {
      return '雲端配額暫時耗盡（resource-exhausted），請稍後再試';
    }
    if (code === 'auth/popup-closed-by-user') {
      return '已取消 Google 登入視窗';
    }
    if (code === 'auth/popup-blocked') {
      return '瀏覽器封鎖了登入彈窗，請允許彈窗或改用重新導向登入';
    }
    return msg || code || '雲端同步發生未知錯誤';
  }

  function emitAccountState(patch) {
    const bound = getBoundAccountOwner();
    fbState = {
      ...fbState,
      ...(patch || {}),
      boundUid: bound?.uid || fbState.boundUid || '',
      boundEmail: bound?.email || fbState.boundEmail || '',
      online: isDeviceOnline(),
    };
    const snapshot = { ...fbState };
    for (const fn of fbStateListeners) {
      try { fn(snapshot); } catch (_) {}
    }
    return snapshot;
  }

  function getAccountSyncState() {
    const bound = getBoundAccountOwner();
    return {
      ...fbState,
      boundUid: bound?.uid || fbState.boundUid || '',
      boundEmail: bound?.email || fbState.boundEmail || '',
      online: isDeviceOnline(),
    };
  }

  function isAccountAuthorized() {
    return !!(fbUser && fbUser.uid);
  }

  function setFirebaseAdapter(adapter) {
    stopAccountSync();
    customFbAdapter = adapter || null;
    fbApi = null;
    fbUser = null;
    fbLastWriteToken = '';
    fbState = {
      status: 'UNAUTHORIZED',
      authorized: false,
      online: isDeviceOnline(),
      uid: '',
      email: '',
      boundUid: '',
      boundEmail: '',
      pendingBinding: null,
      syncing: false,
      lastSyncedAt: '',
      lastError: '',
      lastBackupId: '',
      lastSummary: null,
      manifestBytes: 0,
      manifestLimitBytes: FB_MANIFEST_HARD_LIMIT_BYTES,
      manifestWarning: '',
      cloudDocPath: '',
    };
  }

  async function ensureFirebaseApi() {
    if (fbApi) return fbApi;
    if (customFbAdapter) {
      fbApi = await customFbAdapter.init();
      return fbApi;
    }
    const appMod = await import('https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js');
    const authMod = await import('https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js');
    const fsMod = await import('https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js');
    const existing = appMod.getApps().find((a) => a.name === FB_APP_NAME);
    const app = existing || appMod.initializeApp(FB_CONFIG, FB_APP_NAME);
    const auth = authMod.getAuth(app);
    const db = fsMod.getFirestore(app);
    fbApi = { auth, db, authMod, fsMod };
    return fbApi;
  }

  function manifestDocRef(api, uid) {
    return api.fsMod.doc(api.db, 'duelAccounts', uid, 'state', FB_MANIFEST_DOC);
  }

  function payloadDocRef(api, uid, docId) {
    return api.fsMod.doc(api.db, 'duelAccounts', uid, 'state', docId);
  }

  function chooseAccountHeads(revisions) {
    if (!Array.isArray(revisions) || !revisions.length) return null;
    const superseded = new Set(revisions.flatMap((r) => (Array.isArray(r.parents) ? r.parents : [])));
    const heads = revisions.filter((r) => !superseded.has(r.id));
    if (!heads.length) return null;
    const first = heads[0];
    if (heads.some((r) => !equal(revisionEditable(r), revisionEditable(first)))) {
      return null;
    }
    return heads;
  }

  function isRevisionAncestor(ancestorId, headId, revMap) {
    if (!ancestorId || !headId || ancestorId === headId || !revMap) return false;
    const visited = new Set();
    const stack = [headId];
    while (stack.length) {
      const curId = stack.pop();
      if (!curId || visited.has(curId)) continue;
      visited.add(curId);
      const rev = revMap[curId];
      const parents = Array.isArray(rev?.parents) ? rev.parents : [];
      for (const pid of parents) {
        if (pid === ancestorId) return true;
        if (!visited.has(pid) && revMap[pid]) stack.push(pid);
      }
    }
    return false;
  }

  async function readDocFresh(api, ref) {
    const fn = api.fsMod.getDocFromServer || api.fsMod.getDoc;
    return await fn(ref);
  }

  /**
   * Cross-account isolation guard:
   * - Checks BOTH localStorage bound owner AND IndexedDB per-case `firebase_sync.owner_uid`.
   * - Never allows Account B to silently upload Account A's local cases!
   * - On first bind with existing local cases, requires explicit confirmation (`confirmAccountBinding`).
   */
  async function evaluateAccountBinding(uid, email) {
    const bound = getBoundAccountOwner();
    const localCases = await DB.listCaseIndex();
    const foreignOwners = new Set();
    for (const c of localCases) {
      const owner = c.firebase_sync?.owner_uid;
      if (owner && owner !== uid) foreignOwners.add(owner);
    }
    // A pending (offline) deletion still belongs to its original account:
    // never apply it to, or leak it into, a different account's manifest.
    if (DB.listTombstones) {
      for (const tomb of Object.values(DB.listTombstones())) {
        if (tomb && tomb.pending_cloud && tomb.owner_uid && tomb.owner_uid !== uid) {
          foreignOwners.add(tomb.owner_uid);
        }
      }
    }

    if ((bound && bound.uid && bound.uid !== uid) || foreignOwners.size > 0) {
      const prevLabel = bound?.email || bound?.uid || Array.from(foreignOwners)[0];
      const curLabel = email || uid;
      const msg = `偵測到帳號切換（本機收藏屬於 ${prevLabel}，目前登入為 ${curLabel}）。為避免跨帳號外洩，已暫停自動同步，不會將上一帳號的本機收藏上傳至新帳號。`;
      return { ok: false, status: 'ACCOUNT_MISMATCH', message: msg, boundUid: bound?.uid || Array.from(foreignOwners)[0], localCaseCount: localCases.length };
    }

    if (!bound || !bound.uid) {
      if (localCases.length > 0) {
        const msg = `首次連結帳號（${email || uid}），本機已有 ${localCases.length} 筆既有收藏。請確認來源無誤後點擊「確認綁定並開始同步」，確認前不會自動上傳本機收藏。`;
        return {
          ok: false,
          status: 'CONFIRM_BIND',
          message: msg,
          pendingBinding: { type: 'FIRST_BIND', uid, email: email || '', localCaseCount: localCases.length },
        };
      }
      // Empty local DB: safe to auto-bind immediately
      setBoundAccountOwner(uid, email || '');
      return { ok: true, status: 'BOUND', boundUid: uid };
    }

    return { ok: true, status: 'BOUND', boundUid: bound.uid };
  }

  function attachAccountSnapshotListener(api, uid) {
    if (fbSnapUnsub) {
      try { fbSnapUnsub(); } catch (_) {}
      fbSnapUnsub = null;
    }
    if (!api || !uid || typeof api.fsMod.onSnapshot !== 'function') return;
    const mRef = manifestDocRef(api, uid);
    fbSnapUnsub = api.fsMod.onSnapshot(mRef, (snap) => {
      if (snap?.metadata?.hasPendingWrites) return;
      const data = snap && typeof snap.data === 'function' ? snap.data() : null;
      if (data && data.last_write_token && data.last_write_token === fbLastWriteToken) return;
      if (!isDeviceOnline()) return;
      syncAccountBoth().then((res) => {
        for (const fn of fbRemoteListeners) { try { fn(res); } catch (_) {} }
      }).catch(() => {});
    }, (err) => {
      emitAccountState({ status: 'ERROR', lastError: formatFirebaseError(err) });
    });
  }

  async function confirmAccountBinding() {
    if (!isAccountAuthorized()) {
      throw new Error('尚未登入 Google 帳號，無法完成綁定');
    }
    const uid = fbUser.uid;
    const email = fbUser.email || '';
    const check = await evaluateAccountBinding(uid, email);
    if (check.status === 'ACCOUNT_MISMATCH') {
      emitAccountState({ status: 'ACCOUNT_MISMATCH', lastError: check.message, pendingBinding: null });
      throw new Error(check.message);
    }
    await DB.createPreSyncBackup('pre_account_bind');
    setBoundAccountOwner(uid, email);
    const api = await ensureFirebaseApi();
    attachAccountSnapshotListener(api, uid);
    emitAccountState({
      boundUid: uid,
      boundEmail: email,
      pendingBinding: null,
      lastError: '',
      status: isDeviceOnline() ? 'SYNCING' : 'OFFLINE',
    });
    return await syncAccountBoth();
  }

  /**
   * Content-addressed immutable payload write with atomic create-if-absent transaction.
   * Never blindly overwrites competing writes with different content!
   */
  async function writeCapturePayloadImmutable(api, uid, meta, capture) {
    const serialized = JSON.stringify(capture);
    const fullPayloadSha = await sha256Hex(serialized);
    const contentSha = capture.capture_sha256 || fullPayloadSha;
    const shortHash = String(contentSha).slice(0, 16);
    const baseDocId = `${FB_CASE_DOC_PREFIX}${capture.capture_id}--${shortHash}`;
    const chunkMax = (customFbAdapter && Number(customFbAdapter.chunkMaxChars) > 0)
      ? Number(customFbAdapter.chunkMaxChars)
      : FB_CHUNK_MAX_CHARS;
    const chunkCount = Math.max(1, Math.ceil(serialized.length / chunkMax));
    const createdAt = new Date().toISOString();

    for (let i = 0; i < chunkCount; i++) {
      const partDocId = i === 0 ? baseDocId : `${baseDocId}--p${i}`;
      const slice = serialized.slice(i * chunkMax, (i + 1) * chunkMax);
      const body = i === 0
        ? {
            schema_version: TAX.SCHEMA_VERSION,
            case_id: meta.case_id,
            capture_id: capture.capture_id,
            capture_sha256: contentSha,
            full_payload_sha256: fullPayloadSha,
            immutable_version: shortHash,
            chunk_count: chunkCount,
            chunk_index: 0,
            capture_json: slice,
            created_at: createdAt,
          }
        : {
            schema_version: TAX.SCHEMA_VERSION,
            capture_id: capture.capture_id,
            immutable_version: shortHash,
            chunk_count: chunkCount,
            chunk_index: i,
            capture_json: slice,
            created_at: createdAt,
          };
      const ref = payloadDocRef(api, uid, partDocId);
      if (typeof api.fsMod.runTransaction === 'function') {
        await api.fsMod.runTransaction(api.db, async (tx) => {
          const existingSnap = await tx.get(ref);
          const existingData = existingSnap && typeof existingSnap.data === 'function' ? existingSnap.data() : null;
          if (existingData) {
            if (existingData.capture_json === slice && (i > 0 || existingData.capture_sha256 === contentSha)) {
              return; // Idempotent: identical immutable content already committed
            }
            throw new Error('不可變原始行情文件內容衝突，已拒絕覆寫：' + partDocId);
          }
          tx.set(ref, body);
        });
      } else {
        const existingSnap = await readDocFresh(api, ref);
        const existingData = existingSnap && typeof existingSnap.data === 'function' ? existingSnap.data() : null;
        if (existingData) {
          if (existingData.capture_json !== slice || (i === 0 && existingData.capture_sha256 !== contentSha)) {
            throw new Error('不可變原始行情文件內容衝突，已拒絕覆寫：' + partDocId);
          }
        } else {
          await api.fsMod.setDoc(ref, body, { merge: false });
        }
      }
    }
    return { payloadDocId: baseDocId, chunkCount, contentSha, fullPayloadSha };
  }

  async function readCapturePayload(api, uid, remoteEntry) {
    const baseDocId = remoteEntry.payload_doc_id || (FB_CASE_DOC_PREFIX + remoteEntry.capture_id);
    const snap0 = await readDocFresh(api, payloadDocRef(api, uid, baseDocId));
    const d0 = snap0 && typeof snap0.data === 'function' ? snap0.data() : null;
    if (!d0 || typeof d0.capture_json !== 'string') {
      throw new Error('雲端找不到原始行情檔案：' + baseDocId);
    }
    const chunkCount = Math.max(1, Number(d0.chunk_count || remoteEntry.chunk_count || 1));
    if (!Number.isInteger(chunkCount) || chunkCount>100 || (remoteEntry.chunk_count && Number(remoteEntry.chunk_count)!==chunkCount)) throw new Error('雲端分片數量不符');
    const parts = [d0.capture_json];
    for (let i = 1; i < chunkCount; i++) {
      const sn = await readDocFresh(api, payloadDocRef(api, uid, `${baseDocId}--p${i}`));
      const dn = sn && typeof sn.data === 'function' ? sn.data() : null;
      if (!dn || typeof dn.capture_json !== 'string' || (dn.chunk_index != null && Number(dn.chunk_index)!==i) || (dn.capture_id && dn.capture_id!==remoteEntry.capture_id)) {
        throw new Error(`雲端原始行情分片缺失（${i + 1}/${chunkCount}）`);
      }
      parts.push(dn.capture_json);
    }
    const serialized=parts.join('');
    if(remoteEntry.full_payload_sha256){
      const raw=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(serialized));
      const hash=Array.from(new Uint8Array(raw),b=>b.toString(16).padStart(2,'0')).join('');
      if(hash!==remoteEntry.full_payload_sha256) throw new Error('雲端原始行情完整雜湊驗證不符');
    }
    const capture = JSON.parse(serialized);
    if (!capture || capture.capture_id !== remoteEntry.capture_id) {
      throw new Error('雲端原始行情 capture_id 與索引不符');
    }
    if (DP && typeof DP.validateBackup === 'function') {
      await DP.validateBackup({
        schema_version: capture.schema_version || '0.1.0',
        status: 'PRIVATE_LOCAL_REPLAY_NOT_PUBLISHABLE',
        records: [capture],
      }, Date.now());
    }
    if (TAX.buildStableCaseId(capture) !== remoteEntry.case_id) {
      throw new Error('雲端案例穩定 ID 驗證不符');
    }
    return capture;
  }

  async function markLocalPendingWhenOffline(uid) {
    const cases = await DB.listCaseIndex();
    let pendingCount = 0;
    for (const m of cases) {
      const fbCh = m.firebase_sync || {};
      if (fbCh.owner_uid && fbCh.owner_uid !== uid) continue;
      if ((fbCh.status || 'LOCAL_ONLY') === 'LOCAL_ONLY') {
        await DB.updateCaseMeta(m.case_id, {
          firebase_sync: { status: 'PENDING_SYNC', error: '離線待同步（本機已保留）' },
        }, false);
        pendingCount++;
      } else if (fbCh.status === 'PENDING_SYNC') {
        pendingCount++;
      }
    }
    return pendingCount;
  }

  function getUnSupersededHeads(revMap) {
    const list = Object.values((revMap && typeof revMap === 'object') ? revMap : {})
      .filter((r) => r && typeof r.id === 'string');
    if (!list.length) return [];
    const sup = new Set(list.flatMap((r) => (Array.isArray(r.parents) ? r.parents : [])));
    return list.filter((r) => !sup.has(r.id));
  }

  // --- Case deletion tombstones ---
  // Manifest shape: tombstones: { [capture_id]: { case_id, deleted_at, device_id } }
  // Every manifest write path must preserve them, and a tombstoned capture_id
  // must never (re)enter `cases` — that is what stops other devices (running
  // this version) from resurrecting a deleted case on their next sync.
  function normalizeCloudTombstone(captureId, tomb) {
    if (!captureId || !tomb || typeof tomb !== 'object') return null;
    return {
      case_id: String(tomb.case_id || ''),
      deleted_at: String(tomb.deleted_at || ''),
      device_id: String(tomb.device_id || ''),
    };
  }

  function mergeTombstoneMaps(baseMap, patchMap) {
    const out = {};
    for (const src of [baseMap, patchMap]) {
      for (const [cid, tomb] of Object.entries(src || {})) {
        const norm = normalizeCloudTombstone(cid, tomb);
        if (!norm) continue;
        const prev = out[cid];
        if (!prev) {
          out[cid] = norm;
        } else {
          // Keep the earliest deletion record; fill blanks from the other copy.
          const earlier = (prev.deleted_at && norm.deleted_at)
            ? (prev.deleted_at <= norm.deleted_at ? prev : norm)
            : (prev.deleted_at ? prev : norm);
          out[cid] = {
            case_id: earlier.case_id || prev.case_id || norm.case_id,
            deleted_at: earlier.deleted_at || prev.deleted_at || norm.deleted_at,
            device_id: earlier.device_id || prev.device_id || norm.device_id,
          };
        }
      }
    }
    return out;
  }

  function mergeManifestAdditive(baseDoc, patchCases, patchLegacy, writeToken, nowIso, patchTombstones) {
    const tombstones = mergeTombstoneMaps(baseDoc && baseDoc.tombstones, patchTombstones);
    const merged = {
      schema_version: TAX.SCHEMA_VERSION,
      updated_at: nowIso,
      last_writer_device: getDeviceId(),
      last_write_token: writeToken,
      cases: { ...((baseDoc && baseDoc.cases) || {}) },
      legacy_cases: { ...((baseDoc && baseDoc.legacy_cases) || {}) },
      tombstones,
    };
    // Tombstone wins over any case entry, including a stale re-upload patch.
    for (const cid of Object.keys(tombstones)) {
      delete merged.cases[cid];
    }
    for (const [cid, patchEntry] of Object.entries(patchCases || {})) {
      if (tombstones[cid]) continue;
      const prev = merged.cases[cid];
      if (prev) {
        if (prev.capture_sha256 && patchEntry.capture_sha256 && prev.capture_sha256 !== patchEntry.capture_sha256) {
          throw new Error(`雲端並發衝突：案例 ${patchEntry.symbol || cid.slice(0, 8)} 原始行情雜湊不一致，已拒絕覆寫`);
        }
        merged.cases[cid] = {
          ...prev,
          case_id: prev.case_id || patchEntry.case_id,
          capture_id: prev.capture_id || patchEntry.capture_id,
          symbol: prev.symbol || patchEntry.symbol,
          market: prev.market || patchEntry.market,
          capture_sha256: prev.capture_sha256 || patchEntry.capture_sha256,
          full_payload_sha256: prev.full_payload_sha256 || patchEntry.full_payload_sha256 || '',
          payload_doc_id: prev.payload_doc_id || patchEntry.payload_doc_id,
          chunk_count: prev.chunk_count || patchEntry.chunk_count,
          revisions: { ...(prev.revisions || {}), ...(patchEntry.revisions || {}) },
        };
      } else {
        merged.cases[cid] = patchEntry;
      }
    }
    const tombstonedCaseIds = new Set(
      Object.values(tombstones).map((t) => t.case_id).filter(Boolean)
    );
    for (const [lid, leg] of Object.entries(patchLegacy || {})) {
      if (tombstonedCaseIds.has(lid)) continue;
      if (!merged.legacy_cases[lid]) merged.legacy_cases[lid] = leg;
    }
    for (const lid of Object.keys(merged.legacy_cases)) {
      if (tombstonedCaseIds.has(lid)) delete merged.legacy_cases[lid];
    }
    return merged;
  }

  async function deletePayloadDocs(api, uid, payloadDocId, chunkCount) {
    if (!payloadDocId) return 0;
    if (typeof api.fsMod.deleteDoc !== 'function') {
      throw new Error('雲端刪除不可用（缺少 deleteDoc）');
    }
    const ids = [payloadDocId];
    const chunks = Math.max(1, Number(chunkCount) || 1);
    for (let i = 1; i < chunks; i++) ids.push(`${payloadDocId}--p${i}`);
    for (const id of ids) {
      await api.fsMod.deleteDoc(payloadDocRef(api, uid, id));
    }
    for (const id of ids) {
      const snap = await readDocFresh(api, payloadDocRef(api, uid, id));
      if (snap && typeof snap.exists === 'function' && snap.exists()) {
        throw new Error('雲端 payload 刪除後重讀仍存在：' + id);
      }
    }
    return ids.length;
  }

  // Apply local tombstones to the cloud manifest in ONE transaction
  // (remove cases[capture_id] + write tombstone), then delete payload docs
  // and read everything back before marking the tombstones cloud-applied.
  async function applyTombstonesToCloud(api, uid, tombstones) {
    const list = (tombstones || []).filter((t) => t && t.capture_id);
    if (!list.length) return { applied: [], payloadDeleted: 0 };
    const mRef = manifestDocRef(api, uid);
    const hardLimit = (customFbAdapter && Number(customFbAdapter.manifestHardLimitBytes) > 0)
      ? Number(customFbAdapter.manifestHardLimitBytes)
      : FB_MANIFEST_HARD_LIMIT_BYTES;
    const patchTombstones = {};
    for (const t of list) {
      patchTombstones[t.capture_id] = {
        case_id: t.case_id || '',
        deleted_at: t.deleted_at || new Date().toISOString(),
        device_id: t.device_id || getDeviceId(),
      };
    }
    const payloadTargets = new Map(); // capture_id -> {payloadDocId, chunkCount}
    const writeToken = `${getDeviceId()}:${Date.now()}:${randomUuid().slice(0, 8)}`;
    const prevWriteToken = fbLastWriteToken;
    fbLastWriteToken = writeToken; // suppress self-echo snapshot sync
    try {
      if (typeof api.fsMod.runTransaction === 'function') {
        await api.fsMod.runTransaction(api.db, async (tx) => {
          payloadTargets.clear();
          const latestSnap = await tx.get(mRef);
          const latestDoc = (latestSnap && typeof latestSnap.data === 'function' ? latestSnap.data() : null) || {};
          for (const t of list) {
            const entry = latestDoc.cases?.[t.capture_id];
            if (entry && t.case_id && entry.case_id && entry.case_id !== t.case_id) {
              throw new Error('雲端案例 ID 與刪除目標不符，已中止刪除：' + t.capture_id);
            }
            const payloadDocId = entry?.payload_doc_id || t.payload_doc_id || '';
            if (payloadDocId) {
              payloadTargets.set(t.capture_id, {
                payloadDocId,
                chunkCount: entry?.chunk_count || t.chunk_count || 1,
              });
            }
          }
          const merged = mergeManifestAdditive(
            latestDoc, {}, {}, writeToken, new Date().toISOString(), patchTombstones
          );
          if (utf8ByteLength(JSON.stringify(merged)) > hardLimit) {
            const capErr = new Error('雲端索引文件容量已達安全上限，刪除已暫停並保留待同步狀態');
            capErr.code = 'manifest-capacity-exceeded';
            throw capErr;
          }
          tx.set(mRef, merged);
        });
      } else {
        const snap = await readDocFresh(api, mRef);
        const remoteDoc = (snap && typeof snap.data === 'function' ? snap.data() : null) || {};
        for (const t of list) {
          const entry = remoteDoc.cases?.[t.capture_id];
          if (entry && t.case_id && entry.case_id && entry.case_id !== t.case_id) {
            throw new Error('雲端案例 ID 與刪除目標不符，已中止刪除：' + t.capture_id);
          }
          const payloadDocId = entry?.payload_doc_id || t.payload_doc_id || '';
          if (payloadDocId) {
            payloadTargets.set(t.capture_id, {
              payloadDocId,
              chunkCount: entry?.chunk_count || t.chunk_count || 1,
            });
          }
        }
        const merged = mergeManifestAdditive(
          remoteDoc, {}, {}, writeToken, new Date().toISOString(), patchTombstones
        );
        await api.fsMod.setDoc(mRef, merged);
      }
    } catch (err) {
      fbLastWriteToken = prevWriteToken;
      throw err;
    }
    // Read-back verification before claiming cloud deletion.
    const verifySnap = await readDocFresh(api, mRef);
    const verifiedDoc = (verifySnap && typeof verifySnap.data === 'function' ? verifySnap.data() : null) || {};
    for (const t of list) {
      if (verifiedDoc.cases?.[t.capture_id]) {
        throw new Error('雲端刪除重讀核實失敗：案例仍在雲端索引，刪除待同步重試');
      }
      if (!verifiedDoc.tombstones?.[t.capture_id]) {
        throw new Error('雲端刪除重讀核實失敗：tombstone 未寫入，刪除待同步重試');
      }
    }
    let payloadDeleted = 0;
    for (const target of payloadTargets.values()) {
      payloadDeleted += await deletePayloadDocs(api, uid, target.payloadDocId, target.chunkCount);
    }
    for (const t of list) {
      if (DB.markTombstoneCloudApplied) DB.markTombstoneCloudApplied(t.capture_id);
    }
    return { applied: list.map((t) => t.capture_id), payloadDeleted };
  }

  // Delete one case: local records first (with a persistent pending
  // tombstone), then cloud manifest entry + payload when signed in & online.
  // Cloud failure never resurrects the case: the pending tombstone is applied
  // on the next account sync. Cross-account cases are refused outright.
  async function deleteCase(caseId) {
    const meta = await DB.getCaseMeta(caseId);
    if (!meta) throw new Error('找不到案例：' + caseId);
    const ownerUid = meta.firebase_sync?.owner_uid || '';
    const authorized = isAccountAuthorized();
    const uid = authorized ? fbUser.uid : '';
    if (authorized && ownerUid && ownerUid !== uid) {
      throw new Error('此案例屬於其他帳號，已阻擋雲端刪除（本機資料未更動）');
    }
    const bound = getBoundAccountOwner();
    if (authorized && bound && bound.uid && bound.uid !== uid) {
      throw new Error('目前登入帳號與本機綁定帳號不同，已阻擋刪除（本機資料未更動）');
    }
    const tombstone = {
      capture_id: meta.capture_id,
      case_id: meta.case_id,
      deleted_at: new Date().toISOString(),
      device_id: getDeviceId(),
      pending_cloud: true,
      owner_uid: ownerUid || bound?.uid || uid || '',
      payload_doc_id: meta.firebase_sync?.doc_id || '',
      chunk_count: 0,
    };
    await DB.applyTombstoneLocal(tombstone);
    await DB.appendSyncLog({
      type: 'CASE_DELETED_LOCAL',
      case_id: meta.case_id,
      capture_id: meta.capture_id,
      symbol: meta.symbol,
    });
    const result = {
      case_id: meta.case_id,
      capture_id: meta.capture_id,
      symbol: meta.symbol,
      localDeleted: true,
      cloudDeleted: false,
      pendingCloud: true,
      error: '',
    };
    if (!authorized) {
      result.error = '尚未登入帳號，雲端刪除待下次登入同步套用';
      return result;
    }
    if (!isDeviceOnline()) {
      result.error = '目前離線，雲端刪除待恢復連線後同步套用';
      return result;
    }
    try {
      const api = await ensureFirebaseApi();
      await applyTombstonesToCloud(api, uid, [DB.getTombstone(meta.capture_id) || tombstone]);
      result.cloudDeleted = true;
      result.pendingCloud = false;
      await DB.appendSyncLog({
        type: 'CASE_DELETED_CLOUD',
        case_id: meta.case_id,
        capture_id: meta.capture_id,
        symbol: meta.symbol,
      });
    } catch (err) {
      result.cloudError = true;
      result.error = formatFirebaseError(err);
    }
    return result;
  }

  function runAccountSync(push, onProgress) {
    if (fbSyncRunning) {
      fbSyncQueued = true;
      fbSyncQueuedPush = fbSyncQueuedPush || !!push;
      if (!fbSyncQueuedPromise) {
        fbSyncQueuedPromise = fbSyncRunning
          .catch(() => null)
          .then(() => {
            const nextPush = fbSyncQueuedPush;
            fbSyncQueued = false;
            fbSyncQueuedPush = false;
            fbSyncQueuedPromise = null;
            return runAccountSyncInternal(nextPush, onProgress, 0);
          });
      }
      return fbSyncQueuedPromise;
    }
    return runAccountSyncInternal(push, onProgress, 0);
  }

  function runAccountSyncInternal(push, onProgress, drainDepth) {
    if (fbSyncRunning) return runAccountSync(push, onProgress);
    let needsFollowUpPush = false;
    fbSyncRunning = (async () => {
      await DB.syncFromSharedCaptures();

      if (!isAccountAuthorized()) {
        const msg = '尚未登入雲端帳號（請登入與 RS Scanner 相同的 Google 帳號）';
        emitAccountState({ status: 'UNAUTHORIZED', authorized: false, syncing: false, lastError: msg });
        throw new Error(msg);
      }

      const uid = fbUser.uid;
      const email = fbUser.email || '';

      // Step 0: Cross-account isolation & first-bind confirmation guard
      const bindCheck = await evaluateAccountBinding(uid, email);
      if (!bindCheck.ok) {
        emitAccountState({
          status: bindCheck.status,
          syncing: false,
          pendingBinding: bindCheck.pendingBinding || null,
          lastError: bindCheck.message,
        });
        throw new Error(bindCheck.message);
      }

      if (!isDeviceOnline()) {
        const pendingTombstones = DB.listTombstones
          ? Object.values(DB.listTombstones()).filter((t) => t && t.pending_cloud).length
          : 0;
        const pendingCount = (await markLocalPendingWhenOffline(uid)) + pendingTombstones;
        const msg = `目前離線，本機變更已保留（待同步 ${pendingCount} 筆），恢復連線後將自動同步`;
        emitAccountState({ status: 'OFFLINE', syncing: false, lastError: msg });
        return { offline: true, added: 0, updated: 0, duplicates: 0, synced: 0, failed: 0, skipped: 0, conflicts: 0, pending: pendingCount };
      }

      emitAccountState({ status: 'SYNCING', syncing: true, lastError: '', pendingBinding: null });
      const api = await ensureFirebaseApi();
      const mRef = manifestDocRef(api, uid);
      const hardLimit = (customFbAdapter && Number(customFbAdapter.manifestHardLimitBytes) > 0)
        ? Number(customFbAdapter.manifestHardLimitBytes)
        : FB_MANIFEST_HARD_LIMIT_BYTES;
      const softLimit = Math.min(FB_MANIFEST_SOFT_LIMIT_BYTES, Math.floor(hardLimit * 0.85));

      // Step 1: Always create a non-destructive pre-sync local backup in separate `pattern_lab_backups_v1` DB
      if (onProgress) onProgress('建立同步前本機備份…');
      const backupInfo = await DB.createPreSyncBackup('pre_firebase_sync');
      emitAccountState({ lastBackupId: backupInfo.backup_id });

      // Step 2: Pull remote manifest
      if (onProgress) onProgress('讀取雲端收藏清單…');
      const snap = await readDocFresh(api, mRef);
      const remoteDoc = (snap && typeof snap.data === 'function' ? snap.data() : null) || {};
      const remoteCases = (remoteDoc.cases && typeof remoteDoc.cases === 'object') ? remoteDoc.cases : {};
      const remoteLegacy = (remoteDoc.legacy_cases && typeof remoteDoc.legacy_cases === 'object') ? remoteDoc.legacy_cases : {};
      const remoteTombstones = (remoteDoc.tombstones && typeof remoteDoc.tombstones === 'object') ? remoteDoc.tombstones : {};

      // Step 2b: Tombstones first. Effective set = cloud tombstones union
      // local ones (incl. offline pending deletes). Applying them locally
      // before reconcile guarantees a deleted case is never pulled back,
      // and the push phase below never re-uploads it.
      const localTombstones = DB.listTombstones ? DB.listTombstones() : {};
      const effectiveTombstones = mergeTombstoneMaps(remoteTombstones, localTombstones);
      const tombstonedCaseIds = new Set(
        Object.values(effectiveTombstones).map((t) => t.case_id).filter(Boolean)
      );
      let deletedLocal = 0;
      let tombstonesApplied = 0;
      const tombstoneCloudTargets = new Map(); // capture_id -> {payloadDocId, chunkCount}
      for (const [cid, tomb] of Object.entries(effectiveTombstones)) {
        const localTomb = localTombstones[cid] || null;
        const pendingCloud = !!(localTomb && localTomb.pending_cloud && !remoteTombstones[cid]);
        const metaBefore = await DB.getCaseMeta(cid);
        const rawBefore = await DB.getRawCapture(cid);
        await DB.applyTombstoneLocal({
          capture_id: cid,
          case_id: tomb.case_id || localTomb?.case_id || metaBefore?.case_id || '',
          deleted_at: tomb.deleted_at,
          device_id: tomb.device_id,
          pending_cloud: pendingCloud,
          owner_uid: localTomb?.owner_uid || uid,
          payload_doc_id: localTomb?.payload_doc_id || remoteCases[cid]?.payload_doc_id || '',
          chunk_count: localTomb?.chunk_count || remoteCases[cid]?.chunk_count || 0,
        });
        if (metaBefore || rawBefore) deletedLocal++;
        // Cloud work needed when this device has a pending delete, or when a
        // stale device re-uploaded the case entry after the tombstone.
        if ((localTomb && localTomb.pending_cloud) || remoteCases[cid]) {
          tombstoneCloudTargets.set(cid, {
            payloadDocId: remoteCases[cid]?.payload_doc_id || localTomb?.payload_doc_id || '',
            chunkCount: remoteCases[cid]?.chunk_count || localTomb?.chunk_count || 1,
          });
        }
      }

      let added = 0;
      let updated = 0;
      let duplicates = 0;
      let skipped = 0;
      let conflicts = 0;
      let synced = 0;
      let failed = 0;
      const blocked = new Set();
      const remoteHeads = new Map();
      const conflictUploads = [];

      // Step 3: Reconcile remote cases safely (using ONLY `firebase_sync` channel!)
      for (const [captureId, entry] of Object.entries(remoteCases)) {
        if (effectiveTombstones[captureId]) continue; // deleted: never pull back
        if (!entry || typeof entry !== 'object' || entry.capture_id !== captureId) {
          skipped++;
          continue;
        }
        const revMap = (entry.revisions && typeof entry.revisions === 'object') ? entry.revisions : {};
        const rawRevisions = Object.values(revMap).filter((r) => r && typeof r.id === 'string' && r.editable && typeof r.editable === 'object');
        let local = await DB.getCaseMeta(captureId);
        const fbCh = local?.firebase_sync || {};
        let revisions;
        try { revisions=resolveAccountShapes(rawRevisions); }
        catch(err) {
          blocked.add(captureId);skipped++;conflicts++;
          await markFirebaseConflict(local,err.message,uid);continue;
        }
        const heads = chooseAccountHeads(revisions);

        if (!heads) {
          blocked.add(captureId);
          skipped++;
          conflicts++;
          if (local) {
            const localEd = editable(local);
            const alreadyInCloud = revisions.some((r) => equal(revisionEditable(r), localEd));
            if (!alreadyInCloud) {
              conflictUploads.push({
                meta: local,
                parents: fbCh.revision && revMap[fbCh.revision] ? [fbCh.revision] : [],
              });
            }
            await markFirebaseConflict(local, '雲端存在多個衝突版本，已保留所有版本（不覆蓋）', uid);
          }
          continue;
        }

        remoteHeads.set(captureId, heads);
        const head = heads[0];
        if (onProgress) onProgress('比對 ' + (entry.symbol || captureId.slice(0, 8)));

        const raw = await DB.getRawCapture(captureId);
        if (local && local.case_id !== entry.case_id) {
          blocked.add(captureId);
          skipped++;
          conflicts++;
          await markFirebaseConflict(local, '案例穩定 ID 衝突，已保留兩端原資料（不覆蓋）', uid);
          continue;
        }

        if (raw && entry.capture_sha256 && raw.capture_sha256 && raw.capture_sha256 !== entry.capture_sha256) {
          blocked.add(captureId);
          skipped++;
          conflicts++;
          await markFirebaseConflict(local, '原始行情內容不同，已保留兩端原資料（不覆蓋）', uid);
          continue;
        }

        const prior = revisions.find((r) => r.id === fbCh.revision) || null;
        for(const key of shapeKeys)if(local && local[key]===undefined && prior?.editable[key]!==undefined){
          local=await DB.updateCaseMeta(local.case_id,{[key]:prior.editable[key]},false);
        }
        const headExt = (head.gateway_ext && typeof head.gateway_ext === 'object') ? head.gateway_ext : {};
        const extMetaPatch = {};
        if (headExt.open_time_utc !== undefined) extMetaPatch.open_time_utc = headExt.open_time_utc || '';
        if (headExt.close_time_utc !== undefined) extMetaPatch.close_time_utc = headExt.close_time_utc || '';
        if (headExt.direction !== undefined) extMetaPatch.direction = headExt.direction || '';
        if (headExt.failure_sample_reason !== undefined) extMetaPatch.failure_sample_reason = headExt.failure_sample_reason || '';

        if (local && raw && equal(editable(local), revisionEditable(head))) {
          duplicates++;
          if (Object.keys(extMetaPatch).length) {
            await DB.updateCaseMeta(local.case_id, extMetaPatch, false);
          }
          await markFirebaseCloud(local, {
            ownerUid: uid,
            docId: entry.payload_doc_id || (FB_CASE_DOC_PREFIX + captureId),
            revision: head.id,
            syncedAt: head.updated_at || new Date().toISOString(),
          });
          continue;
        }

        const defaultLocal = raw && DB.buildCaseMetaFromCapture(raw, null, null);
        // Lossless ancestor-subsumption: if this device's local editable state is 100% equal to
        // an existing ancestor revision of the new single cloud head (for example, after Gateway
        // merged prior divergent heads into a single head), fast-forwarding loses zero local edits.
        const subsumedByCloud = local && revisions.some((r) =>
          r.id !== head.id
          && isRevisionAncestor(r.id, head.id, revMap)
          && equal(editable(local), revisionEditable(r))
        );
        const unchanged = local && (
          subsumedByCloud
          || (prior
            ? equal(editable(local), revisionEditable(prior))
            : ((fbCh.status || 'LOCAL_ONLY') === 'LOCAL_ONLY' && defaultLocal && equal(editable(local), editable(defaultLocal))))
        );

        if (local && !unchanged) {
          if (prior && heads.some((r) => r.id === prior.id)) {
            continue; // Only this device edited on top of current cloud head
          }
          // Same-device linear continuation guard: if the single cloud head belongs to THIS EXACT device
          // (e.g., rapid sequential edits or local revision lagged after a prior commit on the same browser),
          // continue linearly on top of `head` instead of creating an orphan self-conflict branch.
          // True cross-device conflicts (head.device_id !== thisDevId) ALWAYS preserve both versions!
          const thisDevId = getDeviceId();
          const sameDeviceSingleHead = heads.length === 1
            && head.device_id === thisDevId
            && (!prior || isRevisionAncestor(prior.id, head.id, revMap));
          if (sameDeviceSingleHead) {
            continue;
          }
          blocked.add(captureId);
          skipped++;
          conflicts++;
          conflictUploads.push({
            meta: local,
            parents: prior ? [prior.id] : [],
          });
          await markFirebaseConflict(local, '本機與雲端分類不同，已保留兩端版本（不覆蓋）', uid);
          continue;
        }

        try {
          let capture = raw;
          if (!capture) {
            capture = await readCapturePayload(api, uid, entry);
            const saveSt = await DB.saveRawCaptureIfAbsent(capture);
            if (saveSt === 'conflict') {
              throw new Error('原始行情內容不同，已保留兩端原資料（不覆蓋）');
            }
          }
          const nextMeta = DB.buildCaseMetaFromCapture(capture, local, {
            ...revisionEditable(head),
            ...extMetaPatch,
            case_id: entry.case_id,
            firebase_sync: {
              status: 'CLOUD_SYNCED',
              error: '',
              owner_uid: uid,
              doc_id: entry.payload_doc_id || (FB_CASE_DOC_PREFIX + captureId),
              revision: head.id,
              synced_at: head.updated_at || new Date().toISOString(),
            },
          });
          await DB.putCaseMeta(nextMeta);
          if (raw) updated++;
          else added++;
        } catch (err) {
          blocked.add(captureId);
          skipped++;
          conflicts++;
          await markFirebaseConflict(local, formatFirebaseError(err), uid);
        }
      }

      // Step 3b: Union legacy static cases additively
      for (const leg of Object.values(remoteLegacy)) {
        if (leg && leg.case_id && !tombstonedCaseIds.has(leg.case_id)) {
          await DB.putLegacyCaseIfAbsent(leg);
        }
      }

      // Step 4: Push sibling conflict revisions & clean local additions/edits
      const manifestCasesPatch = {};
      const manifestLegacyPatch = {};
      const pushedTargets = [];
      const writeToken = `${getDeviceId()}:${Date.now()}:${randomUuid().slice(0, 8)}`;

      if (push) {
        for (const item of conflictUploads) {
          if (effectiveTombstones[item.meta.capture_id]) continue;
          try {
            const meta = item.meta;
            const capture = await DB.getRawCapture(meta.capture_id);
            if (!capture) continue;
            let payloadDocId = remoteCases[meta.capture_id]?.payload_doc_id || '';
            let chunkCount = remoteCases[meta.capture_id]?.chunk_count || 1;
            let contentSha = capture.capture_sha256 || '';
            if (!remoteCases[meta.capture_id]) {
              const up = await writeCapturePayloadImmutable(api, uid, meta, capture);
              payloadDocId = up.payloadDocId;
              chunkCount = up.chunkCount;
              contentSha = up.contentSha;
            }
            const revId = randomUuid();
            const nowIso = new Date().toISOString();
            manifestCasesPatch[meta.capture_id] = {
              case_id: meta.case_id,
              capture_id: meta.capture_id,
              symbol: meta.symbol,
              market: meta.market,
              capture_sha256: contentSha,
              payload_doc_id: payloadDocId,
              chunk_count: chunkCount,
              revisions: {
                [revId]: {
                  id: revId,
                  parents: item.parents,
                  editable: editable(meta),
                  updated_at: nowIso,
                  device_id: getDeviceId(),
                  conflict_branch: true,
                },
              },
            };
          } catch (_) {}
        }

        const localCases = await DB.listCaseIndex();
        for (const meta of localCases) {
          const fbCh = meta.firebase_sync || {};
          if (effectiveTombstones[meta.capture_id]) continue; // deleted: never re-upload
          if (fbCh.owner_uid && fbCh.owner_uid !== uid) continue; // Hard cross-account guard
          if (blocked.has(meta.capture_id)) continue;
          if (fbCh.status === 'CLOUD_SYNCED' && remoteHeads.has(meta.capture_id)) continue;
          try {
            const capture = await DB.getRawCapture(meta.capture_id);
            if (!capture) throw new Error('找不到本機原始行情');
            if (TAX.buildStableCaseId(capture) !== meta.case_id) {
              throw new Error('案例穩定 ID 不符，已中止上傳');
            }
            if (onProgress) onProgress('上傳 ' + meta.symbol);
            let payloadDocId = remoteCases[meta.capture_id]?.payload_doc_id || '';
            let chunkCount = remoteCases[meta.capture_id]?.chunk_count || 1;
            let contentSha = capture.capture_sha256 || '';
            let fullPayloadSha = remoteCases[meta.capture_id]?.full_payload_sha256 || '';
            let isNewPayload = false;
            if (!remoteCases[meta.capture_id]) {
              const up = await writeCapturePayloadImmutable(api, uid, meta, capture);
              payloadDocId = up.payloadDocId;
              chunkCount = up.chunkCount;
              contentSha = up.contentSha;
              fullPayloadSha = up.fullPayloadSha;
              isNewPayload = true;
            }
            const revId = randomUuid();
            const nowIso = new Date().toISOString();
            const knownHeads = (remoteHeads.get(meta.capture_id) || []).map((r) => r.id);
            const fallbackParent = fbCh.revision && remoteCases[meta.capture_id]?.revisions?.[fbCh.revision] ? [fbCh.revision] : [];
            const parents = knownHeads.length ? knownHeads : fallbackParent;
            const snapEditable = editable(meta);
            const entryPatch = {
              case_id: meta.case_id,
              capture_id: meta.capture_id,
              symbol: meta.symbol,
              market: meta.market,
              capture_sha256: contentSha,
              ...(fullPayloadSha ? { full_payload_sha256: fullPayloadSha } : {}),
              payload_doc_id: payloadDocId,
              chunk_count: chunkCount,
              revisions: {
                [revId]: {
                  id: revId,
                  parents,
                  editable: snapEditable,
                  updated_at: nowIso,
                  device_id: getDeviceId(),
                },
              },
            };
            manifestCasesPatch[meta.capture_id] = entryPatch;
            pushedTargets.push({
              meta,
              revId,
              payloadDocId,
              chunkCount,
              contentSha,
              fullPayloadSha,
              isNewPayload,
              nowIso,
              snapEditable,
              knownHeadIds: knownHeads,
              entryPatch,
            });
          } catch (err) {
            failed++;
            await markFirebaseConflict(meta, formatFirebaseError(err), uid);
          }
        }

        const localLegacy = await DB.listLegacyCases();
        for (const leg of localLegacy) {
          if (leg && leg.case_id && !remoteLegacy[leg.case_id] && !tombstonedCaseIds.has(leg.case_id)) {
            manifestLegacyPatch[leg.case_id] = leg;
          }
        }

        // Pending deletes + stale re-uploaded entries are applied to the
        // manifest in the same transaction as any case patches below.
        const manifestTombstonePatch = {};
        for (const cid of tombstoneCloudTargets.keys()) {
          manifestTombstonePatch[cid] = effectiveTombstones[cid];
        }

        // Step 4d: Transactional manifest write with fresh-head verification, capacity guard & post-write read-back!
        let committedBytes = utf8ByteLength(JSON.stringify(remoteDoc));
        const txRacedTargets = new Set();
        const txTargetByCid = new Map(pushedTargets.map((t) => [t.meta.capture_id, t]));
        const thisDevId = getDeviceId();
        let didWriteManifest = false;
        if (Object.keys(manifestCasesPatch).length || Object.keys(manifestLegacyPatch).length
          || Object.keys(manifestTombstonePatch).length) {
          const commitIso = new Date().toISOString();
          const prevWriteToken = fbLastWriteToken;
          // Set write token BEFORE commit so immediate onSnapshot self-echoes never trigger a race sync!
          fbLastWriteToken = writeToken;
          try {
            if (typeof api.fsMod.runTransaction === 'function') {
              await api.fsMod.runTransaction(api.db, async (tx) => {
                txRacedTargets.clear();
                didWriteManifest = false;
                const latestSnap = await tx.get(mRef);
                const latestDoc = (latestSnap && typeof latestSnap.data === 'function' ? latestSnap.data() : null) || {};
                const txCasesPatch = {};
                for (const [cid, patchEntry] of Object.entries(manifestCasesPatch)) {
                  const target = txTargetByCid.get(cid);
                  if (!target) {
                    // Explicit conflict branch upload: always preserve additively
                    txCasesPatch[cid] = patchEntry;
                    continue;
                  }
                  const latestEntry = latestDoc.cases?.[cid];
                  const latestHeads = getUnSupersededHeads(latestEntry?.revisions);
                  const knownSet = new Set(target.knownHeadIds || []);
                  const unexpectedHeads = latestHeads.filter((h) => !knownSet.has(h.id));
                  if (unexpectedHeads.length > 0) {
                    const allSameDevice = unexpectedHeads.every((h) => h.device_id === thisDevId);
                    if (!allSameDevice) {
                      // Another device committed a new head between Step 2 and Step 4d!
                      // Do NOT overwrite or silently fork: defer this case to an immediate follow-up reconcile pass.
                      txRacedTargets.add(cid);
                      continue;
                    }
                  }
                  const liveParents = latestHeads.length
                    ? latestHeads.map((h) => h.id)
                    : (patchEntry.revisions?.[target.revId]?.parents || []);
                  txCasesPatch[cid] = {
                    ...patchEntry,
                    revisions: {
                      [target.revId]: {
                        ...patchEntry.revisions[target.revId],
                        parents: liveParents,
                      },
                    },
                  };
                }
                if (!Object.keys(txCasesPatch).length && !Object.keys(manifestLegacyPatch).length
                  && !Object.keys(manifestTombstonePatch).length) {
                  committedBytes = utf8ByteLength(JSON.stringify(latestDoc));
                  return;
                }
                const merged = mergeManifestAdditive(latestDoc, txCasesPatch, manifestLegacyPatch, writeToken, commitIso, manifestTombstonePatch);
                committedBytes = utf8ByteLength(JSON.stringify(merged));
                if (committedBytes > hardLimit) {
                  const capErr = new Error(`雲端索引文件容量已達安全上限（${Math.round(committedBytes / 1024)} KB > ${Math.round(hardLimit / 1024)} KB / Firestore 1 MiB 限制），為避免寫入失敗已暫停上傳並保留本機原資料`);
                  capErr.code = 'manifest-capacity-exceeded';
                  throw capErr;
                }
                tx.set(mRef, merged);
                didWriteManifest = true;
              });
            } else {
              const merged = mergeManifestAdditive(remoteDoc, manifestCasesPatch, manifestLegacyPatch, writeToken, commitIso, manifestTombstonePatch);
              committedBytes = utf8ByteLength(JSON.stringify(merged));
              if (committedBytes > hardLimit) {
                const capErr = new Error(`雲端索引文件容量已達安全上限（${Math.round(committedBytes / 1024)} KB > ${Math.round(hardLimit / 1024)} KB / Firestore 1 MiB 限制），為避免寫入失敗已暫停上傳並保留本機原資料`);
                capErr.code = 'manifest-capacity-exceeded';
                throw capErr;
              }
              const patchBody = {
                schema_version: TAX.SCHEMA_VERSION,
                updated_at: commitIso,
                last_writer_device: getDeviceId(),
                last_write_token: writeToken,
              };
              if (Object.keys(manifestCasesPatch).length) patchBody.cases = manifestCasesPatch;
              if (Object.keys(manifestLegacyPatch).length) patchBody.legacy_cases = manifestLegacyPatch;
              if (Object.keys(manifestTombstonePatch).length) {
                // A merge-write cannot remove a cases entry; write the full
                // merged manifest so tombstoned entries actually disappear.
                await api.fsMod.setDoc(mRef, merged);
              } else {
                await api.fsMod.setDoc(mRef, patchBody, { merge: true });
              }
              didWriteManifest = true;
            }
          } catch (txErr) {
            fbLastWriteToken = prevWriteToken;
            throw txErr;
          }

          if (txRacedTargets.size > 0) {
            needsFollowUpPush = true;
          }

          // Step 4e: Post-write read-back verification from server before marking ANY case CLOUD_SYNCED!
          const committedTargets = pushedTargets.filter((t) => !txRacedTargets.has(t.meta.capture_id));
          if (didWriteManifest && (committedTargets.length > 0 || tombstoneCloudTargets.size > 0)) {
            if (onProgress) onProgress('重讀雲端核實寫入…');
            const verifySnap = await readDocFresh(api, mRef);
            const verifiedDoc = (verifySnap && typeof verifySnap.data === 'function' ? verifySnap.data() : null) || {};
            committedBytes = utf8ByteLength(JSON.stringify(verifiedDoc));

            for (const t of committedTargets) {
              const remoteCase = verifiedDoc.cases?.[t.meta.capture_id];
              const remoteRev = remoteCase?.revisions?.[t.revId];
              let payloadVerified = true;
              if (t.isNewPayload) {
                const pSnap = await readDocFresh(api, payloadDocRef(api, uid, t.payloadDocId));
                const pData = pSnap && typeof pSnap.data === 'function' ? pSnap.data() : null;
                payloadVerified = !!(pData && pData.capture_sha256 === t.contentSha && Number(pData.chunk_count || 1) === t.chunkCount);
              }
              const revVerified = !!(remoteRev && equal(revisionEditable(remoteRev), t.snapEditable));
              if (!revVerified || !payloadVerified) {
                failed++;
                await markFirebaseConflict(t.meta, '寫入後重讀核實失敗：雲端未確認保存此版本，本機資料已保留', uid);
                continue;
              }
              const latest = await DB.getCaseMeta(t.meta.case_id);
              const stillSame = latest && equal(editable(latest), t.snapEditable);
              await DB.updateCaseMeta(t.meta.case_id, {
                firebase_sync: {
                  status: stillSame ? 'CLOUD_SYNCED' : 'PENDING_SYNC',
                  error: '',
                  owner_uid: uid,
                  doc_id: t.payloadDocId,
                  revision: t.revId,
                  synced_at: t.nowIso,
                },
              }, false);
              if (!stillSame) {
                needsFollowUpPush = true;
              }
              synced++;
            }

            // Tombstone read-back + payload cleanup. Only after both pass is
            // the local tombstone marked cloud-applied; otherwise it stays
            // pending and the next sync retries (summary reports the failure).
            for (const [cid, target] of tombstoneCloudTargets) {
              const manifestOk = !verifiedDoc.cases?.[cid] && !!verifiedDoc.tombstones?.[cid];
              if (!manifestOk) {
                failed++;
                continue;
              }
              try {
                await deletePayloadDocs(api, uid, target.payloadDocId, target.chunkCount);
                if (DB.markTombstoneCloudApplied) DB.markTombstoneCloudApplied(cid);
                tombstonesApplied++;
              } catch (_) {
                failed++;
              }
            }
          }
        }

        const manifestWarning = committedBytes >= softLimit
          ? `雲端索引已使用 ${Math.round(committedBytes / 1024)} KB / ${Math.round(hardLimit / 1024)} KB，接近單檔安全上限`
          : '';
        emitAccountState({ manifestBytes: committedBytes, manifestLimitBytes: hardLimit, manifestWarning });
      }

      const nowIso = new Date().toISOString();
      const summary = {
        offline: false,
        added,
        updated,
        duplicates,
        synced,
        failed,
        skipped,
        conflicts,
        deleted: deletedLocal,
        tombstonesApplied,
        backup_id: backupInfo.backup_id,
        manifest_bytes: fbState.manifestBytes,
      };
      if (added || updated || deletedLocal) {
        try { localStorage.setItem('pl-cloud-change', Date.now().toString()); } catch (_) {}
      }
      await DB.appendSyncLog({
        type: push ? 'FIREBASE_ACCOUNT_SYNC_BOTH' : 'FIREBASE_ACCOUNT_SYNC_PULL',
        uid,
        ...summary,
      });

      const hasIssues = conflicts > 0 || failed > 0 || skipped > 0;
      const issueCount = Math.max(conflicts, skipped) + failed;
      const errNote = hasIssues
        ? `同步完成但有 ${issueCount} 筆衝突或待處理，兩端原資料均已保留`
        : '';
      saveAccountMeta({ lastSyncedAt: nowIso, lastError: errNote, lastBackupId: backupInfo.backup_id });
      emitAccountState({
        status: hasIssues ? 'ERROR' : 'SYNCED',
        syncing: false,
        lastSyncedAt: nowIso,
        lastError: errNote,
        lastSummary: summary,
      });
      return summary;
    })().catch(async (err) => {
      const formatted = formatFirebaseError(err);
      const isBindWait = fbState.status === 'CONFIRM_BIND' || /首次連結帳號/.test(formatted);
      const isMismatch = fbState.status === 'ACCOUNT_MISMATCH' || /偵測到帳號切換/.test(formatted);
      const offlineErr = !isDeviceOnline() || /離線|網路|unavailable|offline/i.test(formatted);
      const unauthErr = !isAccountAuthorized() || /unauthenticated|尚未登入|尚未通過帳號授權/i.test(formatted);
      const nextStatus = isMismatch ? 'ACCOUNT_MISMATCH' : isBindWait ? 'CONFIRM_BIND' : unauthErr ? 'UNAUTHORIZED' : offlineErr ? 'OFFLINE' : 'ERROR';
      if (nextStatus === 'ERROR' && isAccountAuthorized()) {
        try {
          const all = await DB.listCaseIndex();
          for (const m of all) {
            const fbCh = m.firebase_sync || {};
            if (fbCh.owner_uid && fbCh.owner_uid !== fbUser.uid) continue;
            if ((fbCh.status || 'LOCAL_ONLY') === 'PENDING_SYNC' || (fbCh.status || 'LOCAL_ONLY') === 'LOCAL_ONLY') {
              await markFirebaseConflict(m, formatted, fbUser.uid);
            }
          }
        } catch (_) {}
      }
      saveAccountMeta({ lastError: formatted });
      emitAccountState({ status: nextStatus, syncing: false, lastError: formatted });
      throw new Error(formatted);
    }).finally(() => {
      fbSyncRunning = null;
    });

    if (!push) return fbSyncRunning;
    return fbSyncRunning.then(async (firstSummary) => {
      if (needsFollowUpPush && drainDepth < 4 && isAccountAuthorized() && isDeviceOnline()) {
        const nextRes = await runAccountSyncInternal(true, onProgress, drainDepth + 1);
        return {
          ...nextRes,
          added: (firstSummary?.added || 0) + (nextRes?.added || 0),
          updated: (firstSummary?.updated || 0) + (nextRes?.updated || 0),
          duplicates: (firstSummary?.duplicates || 0) + (nextRes?.duplicates || 0),
          synced: (firstSummary?.synced || 0) + (nextRes?.synced || 0),
          failed: (firstSummary?.failed || 0) + (nextRes?.failed || 0),
          skipped: (firstSummary?.skipped || 0) + (nextRes?.skipped || 0),
          conflicts: (firstSummary?.conflicts || 0) + (nextRes?.conflicts || 0),
          deleted: (firstSummary?.deleted || 0) + (nextRes?.deleted || 0),
          tombstonesApplied: (firstSummary?.tombstonesApplied || 0) + (nextRes?.tombstonesApplied || 0),
        };
      }
      return firstSummary;
    });
  }

  async function initAccountSync(callbacks) {
    if (callbacks?.onStateChange) fbStateListeners.add(callbacks.onStateChange);
    if (callbacks?.onRemoteChange) fbRemoteListeners.add(callbacks.onRemoteChange);

    const saved = loadAccountMeta();
    if (saved.lastSyncedAt || saved.lastBackupId) {
      fbState.lastSyncedAt = saved.lastSyncedAt || fbState.lastSyncedAt;
      fbState.lastBackupId = saved.lastBackupId || fbState.lastBackupId;
    }

    if (typeof window !== 'undefined' && !fbOnlineHandler) {
      fbOnlineHandler = () => {
        emitAccountState({ online: true });
        if (isAccountAuthorized() && fbState.status !== 'CONFIRM_BIND' && fbState.status !== 'ACCOUNT_MISMATCH') {
          syncAccountBoth().then((res) => {
            if (res && !res.offline) {
              for (const fn of fbRemoteListeners) { try { fn(res); } catch (_) {} }
            }
          }).catch(() => {});
        }
      };
      fbOfflineHandler = () => {
        emitAccountState({
          status: isAccountAuthorized() && fbState.status !== 'ACCOUNT_MISMATCH' && fbState.status !== 'CONFIRM_BIND' ? 'OFFLINE' : fbState.status,
          online: false,
          lastError: isAccountAuthorized() && fbState.status !== 'ACCOUNT_MISMATCH' ? '目前離線，本機變更已保留，恢復連線後將自動同步' : fbState.lastError,
        });
      };
      window.addEventListener('online', fbOnlineHandler);
      window.addEventListener('offline', fbOfflineHandler);
    }

    const api = await ensureFirebaseApi();
    if (api.authMod.getRedirectResult) {
      try { await api.authMod.getRedirectResult(api.auth); } catch (_) {}
    }
    if (fbAuthUnsub) return getAccountSyncState();

    fbAuthUnsub = api.authMod.onAuthStateChanged(api.auth, async (user) => {
      fbUser = user || null;
      if (fbSnapUnsub) {
        try { fbSnapUnsub(); } catch (_) {}
        fbSnapUnsub = null;
      }
      if (fbUser && fbUser.uid) {
        const mRef = manifestDocRef(api, fbUser.uid);
        const path = `duelAccounts/${fbUser.uid}/state/${FB_MANIFEST_DOC}`;
        const bindCheck = await evaluateAccountBinding(fbUser.uid, fbUser.email || '');
        if (!bindCheck.ok) {
          emitAccountState({
            status: bindCheck.status,
            authorized: true,
            uid: fbUser.uid,
            email: fbUser.email || '',
            pendingBinding: bindCheck.pendingBinding || null,
            cloudDocPath: path,
            syncing: false,
            lastError: bindCheck.message,
          });
          return; // Do NOT attach snapshot or auto-sync until bound/resolved!
        }

        emitAccountState({
          status: isDeviceOnline() ? 'SYNCING' : 'OFFLINE',
          authorized: true,
          uid: fbUser.uid,
          email: fbUser.email || '',
          pendingBinding: null,
          cloudDocPath: path,
          lastError: isDeviceOnline() ? '' : '目前離線，本機變更已保留，恢復連線後將自動同步',
        });
        attachAccountSnapshotListener(api, fbUser.uid);
        syncAccountBoth().then((res) => {
          for (const fn of fbRemoteListeners) { try { fn(res); } catch (_) {} }
        }).catch(() => {});
      } else {
        emitAccountState({
          status: 'UNAUTHORIZED',
          authorized: false,
          uid: '',
          email: '',
          pendingBinding: null,
          syncing: false,
          cloudDocPath: '',
          lastError: '',
        });
      }
    });
    return getAccountSyncState();
  }

  async function signInAccount() {
    const api = await ensureFirebaseApi();
    const provider = new api.authMod.GoogleAuthProvider();
    try {
      const cred = await api.authMod.signInWithPopup(api.auth, provider);
      fbUser = cred?.user || api.auth.currentUser || fbUser;
      return { authorized: isAccountAuthorized(), email: fbUser?.email || '', uid: fbUser?.uid || '' };
    } catch (err) {
      const code = String(err?.code || '');
      if ((code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') && typeof api.authMod.signInWithRedirect === 'function') {
        await api.authMod.signInWithRedirect(api.auth, provider);
        return { redirected: true };
      }
      const msg = formatFirebaseError(err);
      emitAccountState({ status: 'UNAUTHORIZED', authorized: false, lastError: msg });
      throw new Error(msg);
    }
  }

  async function signOutAccount() {
    const api = await ensureFirebaseApi();
    if (fbSnapUnsub) {
      try { fbSnapUnsub(); } catch (_) {}
      fbSnapUnsub = null;
    }
    await api.authMod.signOut(api.auth);
    fbUser = null;
    emitAccountState({
      status: 'UNAUTHORIZED',
      authorized: false,
      uid: '',
      email: '',
      pendingBinding: null,
      syncing: false,
      cloudDocPath: '',
      lastError: '',
    });
  }

  function stopAccountSync() {
    if (fbAuthUnsub) { try { fbAuthUnsub(); } catch (_) {} fbAuthUnsub = null; }
    if (fbSnapUnsub) { try { fbSnapUnsub(); } catch (_) {} fbSnapUnsub = null; }
    if (typeof window !== 'undefined' && fbOnlineHandler) {
      window.removeEventListener('online', fbOnlineHandler);
      window.removeEventListener('offline', fbOfflineHandler);
      fbOnlineHandler = null;
      fbOfflineHandler = null;
    }
    fbStateListeners.clear();
    fbRemoteListeners.clear();
    fbSyncRunning = null;
    fbSyncQueued = false;
    fbSyncQueuedPush = false;
    fbSyncQueuedPromise = null;
  }

  const syncAccountBoth = (onProgress) => runAccountSync(true, onProgress);
  const syncAccountPull = (onProgress) => runAccountSync(false, onProgress);
  const createManualBackup = (reason) => DB.createPreSyncBackup(reason || 'manual_backup');

  return {
    DRIVE_SUBDIRS,
    resolveAccountShapes, resolveDriveShapes,
    FB_MANIFEST_DOC,
    FB_CASE_DOC_PREFIX,
    FB_CHUNK_MAX_CHARS,
    FB_MANIFEST_SOFT_LIMIT_BYTES,
    FB_MANIFEST_HARD_LIMIT_BYTES,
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
    initAccountSync,
    signInAccount,
    signOutAccount,
    confirmAccountBinding,
    getBoundAccountOwner,
    getAccountSyncState,
    isAccountAuthorized,
    syncAccountBoth,
    syncAccountPull,
    deleteCase,
    createManualBackup,
    stopAccountSync,
    setFirebaseAdapter,
  };
}));


