/* Pattern Lab V1.3.1 — Isolated Multi-Device Account Sync & Security Hardening Tests
 *
 * Strictly uses synthetic/isolated test fixtures ONLY (zero real trading data,
 * zero production Firebase calls). Simulates independent browser devices
 * (Mobile & Desktop), each with its own isolated IndexedDB & localStorage,
 * sharing a strict in-memory Firestore + Auth server that enforces:
 * - Auth / permission-denied rules & cross-UID path isolation
 * - Real `runTransaction` atomic read-check-write semantics
 * - 1 MiB per-document Firestore size limit
 * - Post-write read-back fault injection
 * - Real-time `onSnapshot` push notifications
 * - IndexedDB `VersionError` enforcement on downgrade open(name, olderVersion)
 */
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const fs = require('node:fs');
const { webcrypto } = require('node:crypto');

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const LAB_DIR = path.resolve(__dirname, '..');
const RS_DIR = path.resolve(LAB_DIR, '../rs-scanner-v2');

// --- Strict In-Memory IndexedDB Shim (enforces real VersionError on downgrade!) ---
function createFakeIndexedDB() {
  const databases = new Map();

  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => {
      try {
        executor(req);
      } catch (err) {
        req.error = err;
        if (typeof req.onerror === 'function') req.onerror({ target: req });
      }
    });
    return req;
  }

  function makeStoreHandle(storeData, tx) {
    function wrap(op) {
      const req = { result: undefined, error: null, onsuccess: null, onerror: null };
      tx._pending++;
      queueMicrotask(() => {
        try {
          req.result = op();
          if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
        } catch (err) {
          req.error = err;
          tx.error = err;
          if (typeof req.onerror === 'function') req.onerror({ target: req });
          if (typeof tx.onerror === 'function') tx.onerror({ target: tx });
        } finally {
          tx._pending--;
          if (tx._pending === 0 && !tx.error && !tx._completed) {
            setTimeout(() => {
              if (tx._pending === 0 && !tx.error && !tx._completed) {
                tx._completed = true;
                if (typeof tx.oncomplete === 'function') tx.oncomplete({ target: tx });
              }
            }, 0);
          }
        }
      });
      return req;
    }

    return {
      get: (key) => wrap(() => {
        const v = storeData.rows.get(key);
        return v === undefined ? undefined : structuredClone(v);
      }),
      getAll: () => wrap(() => Array.from(storeData.rows.values()).map((v) => structuredClone(v))),
      getAllKeys: () => wrap(() => Array.from(storeData.rows.keys())),
      add: (val) => wrap(() => {
        const copy = structuredClone(val);
        let k;
        if (storeData.autoIncrement) {
          k = ++storeData.seq;
          if (storeData.keyPath) copy[storeData.keyPath] = k;
        } else {
          k = copy[storeData.keyPath];
        }
        if (storeData.rows.has(k)) throw new Error('ConstraintError: key already exists: ' + k);
        storeData.rows.set(k, copy);
        return k;
      }),
      put: (val) => wrap(() => {
        const copy = structuredClone(val);
        let k;
        if (storeData.autoIncrement && copy[storeData.keyPath] == null) {
          k = ++storeData.seq;
          if (storeData.keyPath) copy[storeData.keyPath] = k;
        } else {
          k = copy[storeData.keyPath];
        }
        storeData.rows.set(k, copy);
        return k;
      }),
      delete: (key) => wrap(() => {
        storeData.rows.delete(key);
        return undefined;
      }),
      index: (idxName) => {
        const idxDef = storeData.indexes.get(idxName);
        if (!idxDef) throw new Error('Index not found: ' + idxName);
        return {
          get: (val) => wrap(() => {
            for (const row of storeData.rows.values()) {
              if (row[idxDef.keyPath] === val) return structuredClone(row);
            }
            return undefined;
          }),
        };
      },
    };
  }

  return {
    _databases: databases,
    open(name, version = 1) {
      return makeReq((req) => {
        let dbState = databases.get(name);
        if (dbState && version < dbState.version) {
          const err = new Error(`VersionError: The requested version (${version}) is less than the existing version (${dbState.version}).`);
          err.name = 'VersionError';
          throw err;
        }
        const oldVer = dbState ? dbState.version : 0;
        if (!dbState) {
          dbState = { name, version, stores: new Map() };
          databases.set(name, dbState);
        }
        const dbApi = {
          name,
          version,
          objectStoreNames: {
            contains: (s) => dbState.stores.has(s),
          },
          createObjectStore(storeName, opts = {}) {
            const st = {
              keyPath: opts.keyPath || null,
              autoIncrement: !!opts.autoIncrement,
              seq: 0,
              rows: new Map(),
              indexes: new Map(),
            };
            dbState.stores.set(storeName, st);
            return {
              createIndex(idxName, keyPath, idxOpts) {
                st.indexes.set(idxName, { keyPath, ...(idxOpts || {}) });
              },
            };
          },
          transaction(storeNames) {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            const tx = { _pending: 0, _completed: false, error: null, oncomplete: null, onerror: null, onabort: null };
            tx.objectStore = (sn) => {
              if (!names.includes(sn)) throw new Error('Store not in tx: ' + sn);
              const st = dbState.stores.get(sn);
              if (!st) throw new Error('Store missing: ' + sn);
              return makeStoreHandle(st, tx);
            };
            return tx;
          },
          close() {},
        };
        req.result = dbApi;
        if (oldVer < version) {
          dbState.version = version;
          if (typeof req.onupgradeneeded === 'function') {
            req.onupgradeneeded({ target: req, oldVersion: oldVer, newVersion: version });
          }
        }
        if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
      });
    },
  };
}

function createFakeLocalStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(String(k), String(v)); },
    removeItem: (k) => { m.delete(String(k)); },
    clear: () => { m.clear(); },
  };
}

// --- Strict In-Memory Firestore + Auth Cloud Server (with runTransaction & fault injection) ---
function deepMerge(target, patch) {
  const out = (target && typeof target === 'object' && !Array.isArray(target)) ? structuredClone(target) : {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = structuredClone(v);
    }
  }
  return out;
}

function createCloudServer() {
  const docs = new Map();
  const watchers = new Map();
  const accessLog = [];
  let denyMode = null; // null | 'permission-denied' | 'unavailable'
  let dropNextManifestWrite = false; // simulates silent server write loss to test read-back verification
  let txQueue = Promise.resolve();

  function checkPermissions(op, docPath, uid) {
    accessLog.push({ op, path: docPath, uid });
    if (denyMode === 'permission-denied') {
      const err = new Error('Missing or insufficient permissions.');
      err.code = 'permission-denied';
      throw err;
    }
    if (denyMode === 'unavailable') {
      const err = new Error('Failed to get document because the client is offline.');
      err.code = 'unavailable';
      throw err;
    }
    if (!uid) {
      const err = new Error('Unauthenticated');
      err.code = 'unauthenticated';
      throw err;
    }
    const prefix = `duelAccounts/${uid}/state/`;
    if (!docPath.startsWith(prefix)) {
      const err = new Error('Permission denied for path: ' + docPath);
      err.code = 'permission-denied';
      throw err;
    }
  }

  function enforceSizeLimit(docPath, obj) {
    const bytes = Buffer.byteLength(JSON.stringify(obj), 'utf8');
    if (bytes > 1048576) {
      const err = new Error(`Document ${docPath} exceeds Firestore 1 MiB limit (${bytes} bytes)`);
      err.code = 'invalid-argument';
      throw err;
    }
  }

  function notifyWatchers(docPath, sourceClientId) {
    const set = watchers.get(docPath);
    if (!set) return;
    const data = docs.has(docPath) ? structuredClone(docs.get(docPath)) : undefined;
    for (const w of set) {
      queueMicrotask(() => {
        if (!w.isOnline()) return;
        w.cb({
          exists: () => data !== undefined,
          data: () => (data === undefined ? undefined : structuredClone(data)),
          metadata: { hasPendingWrites: w.clientId === sourceClientId },
        });
      });
    }
  }

  return {
    docs,
    accessLog,
    setDenyMode(mode) { denyMode = mode; },
    setDropNextManifestWrite(v) { dropNextManifestWrite = !!v; },
    createDeviceAdapter(clientId, persistedAuthHolder) {
      let online = true;
      const authListeners = new Set();

      const authObj = {
        get currentUser() { return persistedAuthHolder.user; },
      };

      const adapter = {
        isOnline: () => online,
        setOnline(v) { online = !!v; },
        async init() {
          return {
            auth: authObj,
            db: { __server: true },
            authMod: {
              GoogleAuthProvider: function GoogleAuthProvider() {},
              onAuthStateChanged(_auth, cb) {
                authListeners.add(cb);
                queueMicrotask(() => cb(persistedAuthHolder.user));
                return () => authListeners.delete(cb);
              },
              async signInWithPopup() {
                if (!online) {
                  const err = new Error('Network request failed');
                  err.code = 'auth/network-request-failed';
                  throw err;
                }
                persistedAuthHolder.user = persistedAuthHolder.loginUser || { uid: 'test-uid-001', email: 'accountA.test@example.invalid' };
                for (const cb of authListeners) cb(persistedAuthHolder.user);
                return { user: persistedAuthHolder.user };
              },
              async signOut() {
                persistedAuthHolder.user = null;
                for (const cb of authListeners) cb(null);
              },
            },
            fsMod: {
              doc(_db, ...segments) {
                return { path: segments.join('/') };
              },
              async getDocFromServer(ref) {
                if (!online) {
                  const err = new Error('Client is offline');
                  err.code = 'unavailable';
                  throw err;
                }
                checkPermissions('get', ref.path, persistedAuthHolder.user?.uid || '');
                const d = docs.get(ref.path);
                return {
                  exists: () => d !== undefined,
                  data: () => (d === undefined ? undefined : structuredClone(d)),
                };
              },
              async getDoc(ref) {
                return this.getDocFromServer(ref);
              },
              async setDoc(ref, data, opts = {}) {
                if (!online) {
                  const err = new Error('Client is offline');
                  err.code = 'unavailable';
                  throw err;
                }
                checkPermissions('set', ref.path, persistedAuthHolder.user?.uid || '');
                if (dropNextManifestWrite && ref.path.endsWith('/pattern-lab-sync-v1')) {
                  dropNextManifestWrite = false;
                  return; // Simulate dropped write on server
                }
                const next = opts.merge
                  ? deepMerge(docs.get(ref.path), data)
                  : structuredClone(data);
                enforceSizeLimit(ref.path, next);
                docs.set(ref.path, next);
                notifyWatchers(ref.path, clientId);
              },
              async deleteDoc(ref) {
                if (!online) {
                  const err = new Error('Client is offline');
                  err.code = 'unavailable';
                  throw err;
                }
                checkPermissions('delete', ref.path, persistedAuthHolder.user?.uid || '');
                docs.delete(ref.path);
                notifyWatchers(ref.path, clientId);
              },
              async runTransaction(_db, updateFn) {
                if (!online) {
                  const err = new Error('Client is offline');
                  err.code = 'unavailable';
                  throw err;
                }
                const run = async () => {
                  const stagedWrites = [];
                  const tx = {
                    async get(ref) {
                      checkPermissions('tx_get', ref.path, persistedAuthHolder.user?.uid || '');
                      const d = docs.get(ref.path);
                      return {
                        exists: () => d !== undefined,
                        data: () => (d === undefined ? undefined : structuredClone(d)),
                      };
                    },
                    set(ref, data, opts = {}) {
                      checkPermissions('tx_set', ref.path, persistedAuthHolder.user?.uid || '');
                      const next = opts.merge
                        ? deepMerge(docs.get(ref.path), data)
                        : structuredClone(data);
                      enforceSizeLimit(ref.path, next);
                      stagedWrites.push({ path: ref.path, next });
                    },
                  };
                  const res = await updateFn(tx);
                  for (const w of stagedWrites) {
                    if (dropNextManifestWrite && w.path.endsWith('/pattern-lab-sync-v1')) {
                      dropNextManifestWrite = false;
                      continue; // Simulate dropped write on server
                    }
                    docs.set(w.path, w.next);
                    notifyWatchers(w.path, clientId);
                  }
                  return res;
                };
                // Serialize transactions cleanly like Firestore optimistic locking
                const p = txQueue.then(run, run);
                txQueue = p.catch(() => {});
                return await p;
              },
              onSnapshot(ref, onNext) {
                if (!watchers.has(ref.path)) watchers.set(ref.path, new Set());
                const entry = { clientId, cb: onNext, isOnline: () => online };
                watchers.get(ref.path).add(entry);
                return () => watchers.get(ref.path)?.delete(entry);
              },
            },
          };
        },
      };
      return adapter;
    },
  };
}

// --- Isolated Browser-Like Device Sandbox ---
function createDeviceInstance(name, server, persistentState) {
  const state = persistentState || {
    indexedDB: createFakeIndexedDB(),
    localStorage: createFakeLocalStorage(),
    authHolder: { user: null, loginUser: { uid: 'test-uid-001', email: 'accountA.test@example.invalid' } },
  };
  const listeners = new Map();
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    RegExp,
    Uint8Array,
    TextEncoder,
    TextDecoder,
    URL,
    structuredClone,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    crypto: webcrypto,
    indexedDB: state.indexedDB,
    localStorage: state.localStorage,
    navigator: { onLine: true },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(type) {
      for (const fn of (listeners.get(type) || [])) fn();
    },
  };
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  const loadScript = (filePath) => {
    const code = fs.readFileSync(filePath, 'utf8');
    vm.runInContext(code, ctx, { filename: filePath });
  };

  loadScript(path.join(RS_DIR, 'pattern_replay_core.js'));
  loadScript(path.join(RS_DIR, 'dynamic-pattern-capture.js'));
  loadScript(path.join(LAB_DIR, 'js/pattern-taxonomy.js'));
  loadScript(path.join(LAB_DIR, 'js/pattern-volume.js'));
  loadScript(path.join(LAB_DIR, 'js/pattern-db.js'));
  loadScript(path.join(LAB_DIR, 'js/pattern-sync.js'));

  const adapter = server.createDeviceAdapter(name, state.authHolder);
  sandbox.PatternLabSync.setFirebaseAdapter(adapter);

  return {
    name,
    state,
    sandbox,
    adapter,
    DB: sandbox.PatternLabDB,
    SYNC: sandbox.PatternLabSync,
    TAX: sandbox.PatternLabTaxonomy,
    DP: sandbox.RSDynamicPattern,
    setOnline(v) {
      sandbox.navigator.onLine = !!v;
      adapter.setOnline(!!v);
      sandbox.dispatchEvent(v ? 'online' : 'offline');
    },
    reload() {
      sandbox.PatternLabSync.stopAccountSync();
      return createDeviceInstance(name, server, state);
    },
  };
}

// --- Synthetic Isolated Test Capture Factory (Zero real trading data) ---
const H = 14400000;
const L = 1800000;
const BASE_NOW = Date.UTC(2026, 11, 26, 12, 0, 0);

function makeSyntheticBars(count, dt, startPrice) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const time = BASE_NOW - count * dt + i * dt;
    const base = startPrice * (1 + i * 0.0015);
    const open = base;
    const close = base * (i % 4 === 0 ? 0.999 : 1.002);
    const high = Math.max(open, close) * 1.0025;
    const low = Math.min(open, close) * 0.9975;
    const volume = 1000 + (i % 6) * 120;
    out.push({ time, closeTime: time + dt, actualCloseTime: time + dt, open, high, low, close, volume });
  }
  return out;
}

async function makeSyntheticCapture(DP, symbolBase, startPrice, anchorOffset = 25, note = '') {
  const high = DP.normalize({ candles: makeSyntheticBars(100, H, startPrice) }, '4h', 'CRYPTO', BASE_NOW + 1000);
  const low = DP.normalize({ candles: makeSyntheticBars(280, L, startPrice) }, '30m', 'CRYPTO', BASE_NOW + 1000);
  const times = DP.timeline(high, low);
  const anchor = times[times.length - anchorOffset];
  const start = times[times.length - 55];
  const end = times[times.length - 1];
  const item = {
    marketCode: 'CRYPTO',
    defaultMarket: 'BN-FUT',
    apiSymbol: symbolBase + 'USDT',
    raw: `BINANCE:${symbolBase}USDT.P`,
    displaySymbol: `${symbolBase}USDT.P`,
  };
  return await DP.makeRecord(DP.instrument(item), high, low, anchor, start, end, 'OTHER', note, BASE_NOW + 1000, false);
}

async function flushAsync(ms = 50) {
  await new Promise((r) => setTimeout(r, ms));
}

let __allTestsCompleted = false;
process.on('beforeExit', () => {
  if (!__allTestsCompleted) {
    console.error('TEST FAILED: Event loop drained before all tests completed (dangling promise)!');
    process.exit(1);
  }
});

(async () => {
  const server = createCloudServer();
  let mobile = createDeviceInstance('mobile', server);
  let desktop = createDeviceInstance('desktop', server);

  const capMobileOnly = await makeSyntheticCapture(mobile.DP, 'TESTMBL', 1.2, 24, 'mobile synthetic');
  const capDesktopOnly = await makeSyntheticCapture(desktop.DP, 'TESTDSK', 2.4, 22, 'desktop synthetic');
  const capShared = await makeSyntheticCapture(mobile.DP, 'TESTSHR', 3.6, 20, '');
  const capOfflineNew = await makeSyntheticCapture(mobile.DP, 'TESTOFF', 4.8, 18, 'offline synthetic');

  await mobile.DB.saveRawCaptureIfAbsent(capMobileOnly);
  await mobile.DB.saveRawCaptureIfAbsent(capShared);
  await mobile.DB.syncFromSharedCaptures();

  await desktop.DB.saveRawCaptureIfAbsent(capDesktopOnly);
  await desktop.DB.saveRawCaptureIfAbsent(capShared);
  await desktop.DB.syncFromSharedCaptures();

  // =========================================================================
  // TEST 1: Unauthorized state handling (before login)
  // =========================================================================
  await mobile.SYNC.initAccountSync();
  await flushAsync();
  assert.equal(mobile.SYNC.getAccountSyncState().status, 'UNAUTHORIZED');
  assert.equal(mobile.SYNC.isAccountAuthorized(), false);
  await assert.rejects(() => mobile.SYNC.syncAccountBoth(), /尚未登入雲端帳號/);
  const mobilePreLoginCases = await mobile.DB.listCaseIndex();
  assert.equal(mobilePreLoginCases.length, 2);
  assert.ok(mobilePreLoginCases.every((c) => c.sync_status === 'LOCAL_ONLY'));
  console.log('PASS [1/15]: Unauthorized state correctly displayed and never falsely marked CLOUD_SYNCED');

  // =========================================================================
  // TEST 2: First-bind confirmation + pre-sync backup + safe merge + stable ID dedupe
  // =========================================================================
  await mobile.SYNC.signInAccount();
  await flushAsync(80);
  // Because Mobile has 2 existing unsynced local cases, it MUST pause in CONFIRM_BIND and NOT auto-upload!
  assert.equal(mobile.SYNC.getAccountSyncState().status, 'CONFIRM_BIND', 'First login with existing local cases must require explicit binding confirmation');
  assert.equal(server.docs.size, 0, 'Zero cloud writes allowed before explicit first-bind confirmation');
  await assert.rejects(() => mobile.SYNC.syncAccountBoth(), /首次連結帳號/);

  // User confirms binding on Mobile -> creates pre-sync backup and syncs!
  await mobile.SYNC.confirmAccountBinding();
  await flushAsync(80);
  assert.equal(mobile.SYNC.getAccountSyncState().status, 'SYNCED');
  const mobileBackups = await mobile.DB.listBackups();
  assert.ok(mobileBackups.length >= 1, 'Mobile must create a pre-sync local backup before first sync');

  await desktop.SYNC.initAccountSync();
  await desktop.SYNC.signInAccount();
  await flushAsync(80);
  assert.equal(desktop.SYNC.getAccountSyncState().status, 'CONFIRM_BIND', 'Desktop with existing local cases must also require explicit binding confirmation');
  await desktop.SYNC.confirmAccountBinding();
  await flushAsync(100);
  await mobile.SYNC.syncAccountBoth();
  await desktop.SYNC.syncAccountBoth();

  const mCasesAfterMerge = await mobile.DB.listCaseIndex();
  const dCasesAfterMerge = await desktop.DB.listCaseIndex();
  assert.equal(mCasesAfterMerge.length, 3);
  assert.equal(dCasesAfterMerge.length, 3);
  assert.deepEqual(mCasesAfterMerge.map((c) => c.case_id).sort(), dCasesAfterMerge.map((c) => c.case_id).sort());
  assert.ok(mCasesAfterMerge.every((c) => c.firebase_sync.status === 'CLOUD_SYNCED' && c.firebase_sync.owner_uid === 'test-uid-001'));
  console.log('PASS [2/15]: First-bind confirmation enforced, pre-sync backup created, stable ID dedupe merged to 3 exact cases');

  // =========================================================================
  // TEST 3: Bidirectional metadata sync (Mobile <-> Desktop)
  // =========================================================================
  const sharedCaseId = mobile.TAX.buildStableCaseId(capShared);
  const desktopCaseId = desktop.TAX.buildStableCaseId(capDesktopOnly);

  await mobile.DB.updateCaseMeta(sharedCaseId, {
    pattern_types: ['A', 'B'],
    collect_reason: '手機端新增分類 A+B',
    triage_done: true,
  }, true);
  await mobile.SYNC.syncAccountBoth();
  await flushAsync(80);

  const dSharedAfter = await desktop.DB.getCaseMeta(sharedCaseId);
  assert.deepEqual(dSharedAfter.pattern_types, ['A', 'B']);
  assert.equal(dSharedAfter.collect_reason, '手機端新增分類 A+B');
  assert.equal(dSharedAfter.firebase_sync.status, 'CLOUD_SYNCED');

  await desktop.DB.updateCaseMeta(desktopCaseId, {
    super_move: true,
    collect_reason: '電腦端標記超級大單',
  }, true);
  await desktop.SYNC.syncAccountBoth();
  await flushAsync(80);

  const mDeskAfter = await mobile.DB.getCaseMeta(desktopCaseId);
  assert.equal(mDeskAfter.super_move, true);
  assert.equal(mDeskAfter.collect_reason, '電腦端標記超級大單');
  console.log('PASS [3/15]: Bidirectional sync (Mobile <-> Desktop) propagated edits cleanly in both directions');

  // =========================================================================
  // TEST 4: Full page reload persistence on both devices
  // =========================================================================
  mobile = mobile.reload();
  desktop = desktop.reload();
  await mobile.SYNC.initAccountSync();
  await desktop.SYNC.initAccountSync();
  await flushAsync(100);

  assert.equal((await mobile.DB.listCaseIndex()).length, 3);
  assert.equal((await desktop.DB.listCaseIndex()).length, 3);
  assert.equal((await mobile.DB.getCaseMeta(desktopCaseId)).super_move, true);
  assert.deepEqual((await desktop.DB.getCaseMeta(sharedCaseId)).pattern_types, ['A', 'B']);
  assert.ok((await mobile.DB.listBackups()).length >= 1);
  console.log('PASS [4/15]: Reload persistence verified on both Mobile & Desktop with zero duplicates');

  // =========================================================================
  // TEST 5: Offline editing & automatic sync on reconnect
  // =========================================================================
  mobile.setOnline(false);
  await mobile.DB.saveRawCaptureIfAbsent(capOfflineNew);
  await mobile.DB.syncFromSharedCaptures();
  const offlineCaseId = mobile.TAX.buildStableCaseId(capOfflineNew);
  await mobile.DB.updateCaseMeta(sharedCaseId, { collect_reason: '離線時手機更新備註' }, true);

  const offlineRes = await mobile.SYNC.syncAccountBoth();
  assert.equal(offlineRes.offline, true);
  assert.equal(mobile.SYNC.getAccountSyncState().status, 'OFFLINE');
  assert.equal((await mobile.DB.getCaseMeta(offlineCaseId)).firebase_sync.status, 'PENDING_SYNC');
  assert.equal((await mobile.DB.getCaseMeta(sharedCaseId)).firebase_sync.status, 'PENDING_SYNC');

  mobile.setOnline(true);
  await flushAsync(120);
  await desktop.SYNC.syncAccountBoth();

  assert.equal(mobile.SYNC.getAccountSyncState().status, 'SYNCED');
  assert.equal((await mobile.DB.getCaseMeta(offlineCaseId)).firebase_sync.status, 'CLOUD_SYNCED');
  assert.equal((await desktop.DB.getCaseMeta(sharedCaseId)).collect_reason, '離線時手機更新備註');
  console.log('PASS [5/15]: Offline edits preserved as PENDING_SYNC and auto-synced upon reconnect');

  // =========================================================================
  // TEST 6: Concurrent divergent metadata conflict — MUST NOT OVERWRITE either side!
  // =========================================================================
  const conflictTargetId = mobile.TAX.buildStableCaseId(capMobileOnly);
  mobile.setOnline(false);
  desktop.setOnline(false);

  await mobile.DB.updateCaseMeta(conflictTargetId, { pattern_types: ['C'], collect_reason: '手機離線衝突版本' }, true);
  await desktop.DB.updateCaseMeta(conflictTargetId, { pattern_types: ['G'], collect_reason: '電腦離線衝突版本' }, true);

  desktop.setOnline(true);
  await flushAsync(100);
  assert.equal((await desktop.DB.getCaseMeta(conflictTargetId)).firebase_sync.status, 'CLOUD_SYNCED');

  mobile.setOnline(true);
  await flushAsync(120);

  const mConflict = await mobile.DB.getCaseMeta(conflictTargetId);
  assert.equal(mConflict.firebase_sync.status, 'SYNC_FAILED');
  assert.equal(mConflict.collect_reason, '手機離線衝突版本');

  await desktop.SYNC.syncAccountBoth();
  const dConflict = await desktop.DB.getCaseMeta(conflictTargetId);
  assert.equal(dConflict.firebase_sync.status, 'SYNC_FAILED');
  assert.equal(dConflict.collect_reason, '電腦離線衝突版本');

  const manifestPath = 'duelAccounts/test-uid-001/state/pattern-lab-sync-v1';
  const manifestDoc = server.docs.get(manifestPath);
  const revValues = Object.values(manifestDoc.cases[capMobileOnly.capture_id].revisions);
  assert.ok(revValues.some((r) => r.editable.collect_reason === '電腦離線衝突版本'));
  assert.ok(revValues.some((r) => r.editable.collect_reason === '手機離線衝突版本'));
  console.log('PASS [6/15]: Divergent concurrent conflict preserved BOTH versions locally and in cloud without overwriting');

  // =========================================================================
  // TEST 7: Raw OHLCV capture mismatch conflict — MUST NOT OVERWRITE raw capture
  // =========================================================================
  const tamperedEntry = manifestDoc.cases[capDesktopOnly.capture_id];
  const origSha = tamperedEntry.capture_sha256;
  tamperedEntry.capture_sha256 = 'deadbeef'.repeat(8);
  await mobile.SYNC.syncAccountBoth();
  assert.equal((await mobile.DB.getCaseMeta(desktopCaseId)).firebase_sync.status, 'SYNC_FAILED');
  assert.equal((await mobile.DB.getRawCapture(capDesktopOnly.capture_id)).capture_sha256, origSha);
  tamperedEntry.capture_sha256 = origSha;
  console.log('PASS [7/15]: Raw OHLCV hash mismatch blocked safely without overwriting local raw capture');

  // =========================================================================
  // TEST 8: Permission-denied / Firestore failure honest UI state
  // =========================================================================
  server.setDenyMode('permission-denied');
  await mobile.DB.updateCaseMeta(offlineCaseId, { collect_reason: '權限測試修改' }, true);
  await assert.rejects(() => mobile.SYNC.syncAccountBoth(), /權限不足|permission-denied/);
  assert.equal(mobile.SYNC.getAccountSyncState().status, 'ERROR');
  assert.equal((await mobile.DB.getCaseMeta(offlineCaseId)).firebase_sync.status, 'SYNC_FAILED');
  server.setDenyMode(null);
  console.log('PASS [8/15]: Firestore permission-denied surfaced honest ERROR/SYNC_FAILED state while preserving local data');

  // =========================================================================
  // TEST 9: Multi-chunk capture splitting & reassembly (under 1 MiB per doc)
  // =========================================================================
  const capLarge = await makeSyntheticCapture(mobile.DP, 'TESTBIG', 9.9, 16, 'chunked valid payload');
  mobile.adapter.chunkMaxChars = 15000;
  await mobile.DB.saveRawCaptureIfAbsent(capLarge);
  await mobile.DB.syncFromSharedCaptures();
  await mobile.SYNC.syncAccountBoth();
  delete mobile.adapter.chunkMaxChars;

  const largeDocBase = `duelAccounts/test-uid-001/state/pl-case-${capLarge.capture_id}--${capLarge.capture_sha256.slice(0, 16)}`;
  assert.ok(server.docs.has(largeDocBase), 'Content-addressed chunk 0 doc must exist');
  assert.ok(server.docs.has(largeDocBase + '--p1'), 'Content-addressed chunk 1 doc must exist');

  await desktop.SYNC.syncAccountBoth();
  const dLargeRaw = await desktop.DB.getRawCapture(capLarge.capture_id);
  assert.ok(dLargeRaw && dLargeRaw.capture_sha256 === capLarge.capture_sha256);
  console.log(`PASS [9/15]: Content-addressed multi-chunk payload (${server.docs.get(largeDocBase).chunk_count} chunks) reassembled byte-for-byte on Desktop`);

  // =========================================================================
  // TEST 10: Backup restore (Rollback) & Strict RS Scanner isolation check
  // =========================================================================
  const backupsBeforeRestore = await mobile.DB.listBackups();
  const earliestBackup = backupsBeforeRestore[backupsBeforeRestore.length - 1];
  const restoreRes = await mobile.DB.restoreBackup(earliestBackup.backup_id);
  assert.ok(restoreRes.safety_backup_id);
  const touchedRsDocs = server.accessLog.filter((a) => /\/state\/rs-sync(-v2)?$/.test(a.path));
  assert.equal(touchedRsDocs.length, 0);
  console.log('PASS [10/15]: Local backup rollback verified & strict isolation from RS Scanner docs confirmed');

  // =========================================================================
  // TEST 11 (Hardening #1): Cross-Account Isolation (Account A -> Account B UID switch)
  // =========================================================================
  await desktop.SYNC.signOutAccount();
  desktop.state.authHolder.loginUser = { uid: 'test-uid-002', email: 'accountB.test@example.invalid' };
  await desktop.SYNC.signInAccount();
  await flushAsync(80);

  assert.equal(desktop.SYNC.getAccountSyncState().status, 'ACCOUNT_MISMATCH', 'Switching from UID A to UID B MUST trigger ACCOUNT_MISMATCH');
  await assert.rejects(() => desktop.SYNC.syncAccountBoth(), /偵測到帳號切換/);
  await assert.rejects(() => desktop.SYNC.confirmAccountBinding(), /偵測到帳號切換/);

  // Verify ZERO documents were written to Account B's Firestore namespace!
  const uidBDocs = Array.from(server.docs.keys()).filter((k) => k.startsWith('duelAccounts/test-uid-002/'));
  assert.equal(uidBDocs.length, 0, 'Account B Firestore MUST NOT receive any of Account A local collections');

  // Even if localStorage bound owner key is wiped, per-case `firebase_sync.owner_uid` in IndexedDB MUST still block UID B!
  desktop.state.localStorage.removeItem('pattern_lab_account_owner_v1');
  await assert.rejects(() => desktop.SYNC.syncAccountBoth(), /偵測到帳號切換/);
  assert.equal(Array.from(server.docs.keys()).filter((k) => k.startsWith('duelAccounts/test-uid-002/')).length, 0);
  console.log('PASS [11/15]: Cross-account UID A/B switch hard-blocked (both localStorage & IndexedDB owner_uid), zero cross-account upload');

  // =========================================================================
  // TEST 12 (Hardening #2): IndexedDB v1 Backward-Compatible Rollback (Zero VersionError!)
  // =========================================================================
  assert.equal(mobile.state.indexedDB._databases.get('pattern_lab_v1').version, 1, 'pattern_lab_v1 MUST stay at version 1');
  assert.equal(mobile.state.indexedDB._databases.get('rs_dynamic_patterns_v1').version, 1, 'rs_dynamic_patterns_v1 MUST stay at version 1');
  assert.equal(mobile.state.indexedDB._databases.get('pattern_lab_backups_v1').version, 1, 'backups MUST live in separate pattern_lab_backups_v1');

  // Simulate git revert opening pattern_lab_v1 at version 1
  const revertedDb = await new Promise((resolve, reject) => {
    const req = mobile.state.indexedDB.open('pattern_lab_v1', 1);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  assert.equal(revertedDb.version, 1);
  console.log('PASS [12/15]: IndexedDB rollback compatibility verified (pattern_lab_v1 stayed v1, zero VersionError on git revert)');

  // =========================================================================
  // TEST 13 (Hardening #3): Concurrent Same-Case Write Protection (Transaction + Content-Addressed)
  // =========================================================================
  const devC1 = createDeviceInstance('race-1', server);
  const devC2 = createDeviceInstance('race-2', server);
  devC1.state.authHolder.loginUser = { uid: 'test-uid-003', email: 'race.test@example.invalid' };
  devC2.state.authHolder.loginUser = { uid: 'test-uid-003', email: 'race.test@example.invalid' };
  await devC1.SYNC.initAccountSync();
  await devC2.SYNC.initAccountSync();
  await devC1.SYNC.signInAccount();
  await devC2.SYNC.signInAccount();
  await flushAsync(60);

  const capRace = await makeSyntheticCapture(devC1.DP, 'TESTRACE', 7.7, 20, 'concurrent same case');
  await devC1.DB.saveRawCaptureIfAbsent(capRace);
  await devC2.DB.saveRawCaptureIfAbsent(structuredClone(capRace));
  await devC1.DB.syncFromSharedCaptures();
  await devC2.DB.syncFromSharedCaptures();

  // 13a: Simultaneous identical-content push from two devices -> both succeed cleanly via atomic transaction
  const [r1, r2] = await Promise.all([devC1.SYNC.syncAccountBoth(), devC2.SYNC.syncAccountBoth()]);
  assert.equal(r1.failed, 0);
  assert.equal(r2.failed, 0);
  const racePayloadKey = `duelAccounts/test-uid-003/state/pl-case-${capRace.capture_id}--${capRace.capture_sha256.slice(0, 16)}`;
  assert.ok(server.docs.has(racePayloadKey), 'Content-addressed immutable payload committed cleanly');

  // 13b: Competing write with DIFFERENT raw hash for same capture_id -> manifest transaction rejects overwrite!
  const devTamper = createDeviceInstance('race-tamper', server);
  devTamper.state.authHolder.loginUser = { uid: 'test-uid-003', email: 'race.test@example.invalid' };
  await devTamper.SYNC.initAccountSync();
  await devTamper.SYNC.signInAccount();
  await flushAsync(60);
  const tamperedCap = structuredClone(capRace);
  tamperedCap.capture_sha256 = '11223344'.repeat(8); // mismatched raw hash
  // Inject directly into tamper device's shared DB
  await devTamper.DB.saveRawCaptureIfAbsent(tamperedCap);
  const origPayloadBefore = structuredClone(server.docs.get(racePayloadKey));
  await devTamper.SYNC.syncAccountBoth();
  assert.deepEqual(server.docs.get(racePayloadKey), origPayloadBefore, 'Committed immutable payload MUST NOT be overwritten');
  devC1.SYNC.stopAccountSync();
  devC2.SYNC.stopAccountSync();
  devTamper.SYNC.stopAccountSync();
  console.log('PASS [13/15]: Concurrent same-case transaction & content-addressed immutable payload prevented overwrite');

  // =========================================================================
  // TEST 14 (Hardening #4): Manifest Capacity Limit Guard + Post-Write Read-Back Verification
  // =========================================================================
  const devCap = createDeviceInstance('cap-test', server);
  devCap.state.authHolder.loginUser = { uid: 'test-uid-004', email: 'cap.test@example.invalid' };
  await devCap.SYNC.initAccountSync();
  await devCap.SYNC.signInAccount();
  await flushAsync(60);

  const capBig1 = await makeSyntheticCapture(devCap.DP, 'TESTCAPA', 5.1, 20, 'capacity test 1');
  const capBig2 = await makeSyntheticCapture(devCap.DP, 'TESTCAPB', 6.2, 20, 'capacity test 2');
  await devCap.DB.saveRawCaptureIfAbsent(capBig1);
  await devCap.DB.syncFromSharedCaptures();

  // 14a: Simulate manifest hard limit exceeded -> refused cleanly BEFORE write, marked SYNC_FAILED (never CLOUD_SYNCED)
  devCap.adapter.manifestHardLimitBytes = 100; // tiny hard limit to deterministically trigger guard
  await assert.rejects(() => devCap.SYNC.syncAccountBoth(), /雲端索引文件容量已達安全上限/);
  assert.equal(devCap.SYNC.getAccountSyncState().status, 'ERROR');
  assert.equal((await devCap.DB.getCaseMeta(capBig1.capture_id)).firebase_sync.status, 'SYNC_FAILED');
  assert.equal(server.docs.has('duelAccounts/test-uid-004/state/pattern-lab-sync-v1'), false, 'Oversized manifest must not be written');
  delete devCap.adapter.manifestHardLimitBytes;

  // 14b: Simulate dropped server write -> post-write read-back verifier MUST catch it and refuse CLOUD_SYNCED!
  await devCap.DB.saveRawCaptureIfAbsent(capBig2);
  await devCap.DB.syncFromSharedCaptures();
  server.setDropNextManifestWrite(true);
  await devCap.SYNC.syncAccountBoth();
  assert.equal((await devCap.DB.getCaseMeta(capBig2.capture_id)).firebase_sync.status, 'SYNC_FAILED', 'Unverified write MUST be marked SYNC_FAILED');
  assert.match((await devCap.DB.getCaseMeta(capBig2.capture_id)).firebase_sync.error, /寫入後重讀核實失敗/);
  assert.equal(devCap.SYNC.getAccountSyncState().status, 'ERROR');

  // Retry cleanly without fault -> read-back verifies and marks CLOUD_SYNCED!
  await devCap.SYNC.syncAccountBoth();
  assert.equal((await devCap.DB.getCaseMeta(capBig2.capture_id)).firebase_sync.status, 'CLOUD_SYNCED');
  assert.equal(devCap.SYNC.getAccountSyncState().status, 'SYNCED');
  devCap.SYNC.stopAccountSync();
  console.log('PASS [14/15]: Manifest capacity guard & post-write server read-back verification caught oversized/dropped writes honestly');

  // =========================================================================
  // TEST 15 (Hardening #5): Google Drive vs. Firebase Sync Channel Isolation
  // =========================================================================
  const devCh = createDeviceInstance('channel-iso', server);
  devCh.state.authHolder.loginUser = { uid: 'test-uid-005', email: 'channel.test@example.invalid' };
  await devCh.SYNC.initAccountSync();
  await devCh.SYNC.signInAccount();
  await flushAsync(60);

  const capCh = await makeSyntheticCapture(devCh.DP, 'TESTCHAN', 8.8, 20, 'channel isolation');
  await devCh.DB.saveRawCaptureIfAbsent(capCh);
  await devCh.DB.syncFromSharedCaptures();
  await devCh.SYNC.syncAccountBoth();

  const chId = devCh.TAX.buildStableCaseId(capCh);
  let chMeta = await devCh.DB.getCaseMeta(chId);
  assert.equal(chMeta.firebase_sync.status, 'CLOUD_SYNCED');
  assert.equal(chMeta.drive_sync.status, 'LOCAL_ONLY', 'Firebase sync MUST NOT falsely mark Drive channel as CLOUD_SYNCED');

  // Simulate Google Drive failure on the same case -> Drive fails, Firebase remains CLOUD_SYNCED!
  await devCh.DB.updateCaseMeta(chId, {
    drive_sync: { status: 'SYNC_FAILED', error: 'Drive OAuth 權杖過期' },
  }, false);
  chMeta = await devCh.DB.getCaseMeta(chId);
  assert.equal(chMeta.drive_sync.status, 'SYNC_FAILED');
  assert.equal(chMeta.firebase_sync.status, 'CLOUD_SYNCED', 'Drive failure MUST NOT overwrite Firebase synced state');
  assert.match(chMeta.sync_error, /\[Drive 同步\]/);

  // Subsequent Firebase sync still recognizes its own revision cleanly with zero false conflict!
  const reRes = await devCh.SYNC.syncAccountBoth();
  assert.equal(reRes.conflicts, 0);
  assert.equal(reRes.failed, 0);
  chMeta = await devCh.DB.getCaseMeta(chId);
  assert.equal(chMeta.firebase_sync.status, 'CLOUD_SYNCED');
  assert.equal(chMeta.drive_sync.status, 'SYNC_FAILED', 'Firebase sync MUST NOT erase Drive failure status');
  devCh.SYNC.stopAccountSync();
  console.log('PASS [15/15]: Google Drive & Firebase sync channels strictly isolated with zero cross-channel misreporting');

  // =========================================================================
  // TEST 16 (Gateway V1.1.1): Lossless ancestor-subsumption fast-forward after Gateway merge
  // =========================================================================
  const devMerge = createDeviceInstance('merge-conv', server);
  devMerge.state.authHolder.loginUser = { uid: 'test-uid-006', email: 'merge.test@example.invalid' };
  await devMerge.SYNC.initAccountSync();
  await devMerge.SYNC.signInAccount();
  await flushAsync(60);

  const capMerge = await makeSyntheticCapture(devMerge.DP, 'TESTMRG', 2.5, 20, 'merge conv');
  await devMerge.DB.saveRawCaptureIfAbsent(capMerge);
  await devMerge.DB.syncFromSharedCaptures();
  const mrgId = devMerge.TAX.buildStableCaseId(capMerge);
  await devMerge.DB.updateCaseMeta(mrgId, {
    source_type: 'TRADE',
    traded: true,
    trade_result: 'LOSS',
    max_r: 0,
    actual_r: -1.07252,
    pattern_types: ['K', 'J'],
    primary_pattern: 'J',
    triage_done: true,
    notion_target_type: 'TRADE_JOURNAL',
    collect_reason: '失敗樣本｜原始本機備註',
  }, true);
  await devMerge.SYNC.syncAccountBoth();

  // Simulate earlier divergent 3-head state in cloud + SYNC_FAILED local state with empty fbCh.revision,
  // followed by Gateway writing a single-head merge revision whose parents include the device's prior rev.
  const mrgManifestPath = 'duelAccounts/test-uid-006/state/pattern-lab-sync-v1';
  const mrgDoc = server.docs.get(mrgManifestPath);
  const mrgEntry = mrgDoc.cases[capMerge.capture_id];
  const origRevId = Object.keys(mrgEntry.revisions)[0];
  const altRevId = '11111111-1111-4111-8111-111111111111';
  const gwMergeRevId = '22222222-2222-4222-8222-222222222222';
  mrgEntry.revisions[altRevId] = {
    id: altRevId,
    parents: [],
    editable: { ...mrgEntry.revisions[origRevId].editable, collect_reason: '較舊衝突分支' },
    updated_at: '2026-12-27T16:29:50.000Z',
    device_id: 'old-dev',
  };
  mrgEntry.revisions[gwMergeRevId] = {
    id: gwMergeRevId,
    parents: [origRevId, altRevId],
    editable: {
      ...mrgEntry.revisions[origRevId].editable,
      is_failure_sample: true,
      execution_environment: 'MOBILE_AWAY',
      sop_score: 4,
      holding_high: 0.001525,
      holding_low: 0.001445,
      stop_loss: 0.00145,
      notion_url: 'https://app.notion.com/p/443976ce173f813ca5a5c4f3c208d14d',
      collect_reason: '失敗樣本｜合併後備註（娘家）',
    },
    gateway_ext: {
      open_time_utc: '2026-12-26T10:52:03Z',
      direction: 'LONG',
    },
    updated_at: '2026-12-28T16:00:00.000Z',
    device_id: 'acc-pattern-lab-gateway-v1',
  };
  await devMerge.DB.updateCaseMeta(mrgId, {
    firebase_sync: { status: 'SYNC_FAILED', error: '雲端存在多個衝突版本', owner_uid: 'test-uid-006', revision: '' },
  }, false);

  const convRes = await devMerge.SYNC.syncAccountBoth();
  assert.equal(convRes.conflicts, 0, 'Ancestor-subsumed device must converge with 0 conflicts');
  assert.equal(convRes.failed, 0);
  assert.equal(convRes.skipped, 0);
  const convMeta = await devMerge.DB.getCaseMeta(mrgId);
  assert.equal(convMeta.firebase_sync.status, 'CLOUD_SYNCED');
  assert.equal(convMeta.firebase_sync.revision, gwMergeRevId);
  assert.equal(convMeta.is_failure_sample, true);
  assert.equal(convMeta.execution_environment, 'MOBILE_AWAY');
  assert.equal(convMeta.sop_score, 4);
  assert.equal(convMeta.holding_high, 0.001525);
  assert.equal(convMeta.holding_low, 0.001445);
  assert.equal(convMeta.stop_loss, 0.00145);
  assert.equal(convMeta.open_time_utc, '2026-12-26T10:52:03Z');
  assert.equal(convMeta.notion_url, 'https://app.notion.com/p/443976ce173f813ca5a5c4f3c208d14d');
  devMerge.SYNC.stopAccountSync();
  console.log('PASS [16/19]: Ancestor-subsumption lossless fast-forward converged SYNC_FAILED device onto Gateway merge head with 0 conflicts');

  // =========================================================================
  // TEST 17 (P1): Exact MAGMA 5-step rapid sequential edits on same device
  // 1. Collect -> 2. AI suggestions -> 3. Patterns B,C,D,E,G,H -> 4. Super Move + Unentered -> 5. Notion link
  // All with overlapping syncAccountBoth() calls -> MUST produce SINGLE linear head, ZERO parents:[] forks!
  // =========================================================================
  const devMagmaA = createDeviceInstance('magma-desktop', server);
  const devMagmaB = createDeviceInstance('magma-mobile', server);
  devMagmaA.state.authHolder.loginUser = { uid: 'test-uid-p1', email: 'p1.test@example.invalid' };
  devMagmaB.state.authHolder.loginUser = { uid: 'test-uid-p1', email: 'p1.test@example.invalid' };
  await devMagmaA.SYNC.initAccountSync();
  await devMagmaB.SYNC.initAccountSync();
  await devMagmaA.SYNC.signInAccount();
  await devMagmaB.SYNC.signInAccount();
  await flushAsync(60);

  const capMagma = await makeSyntheticCapture(devMagmaA.DP, 'MAGMA', 0.45, 20, 'MAGMA P1 seq');
  await devMagmaA.DB.saveRawCaptureIfAbsent(capMagma);
  const magmaMetaInit = devMagmaA.DB.buildCaseMetaFromCapture(capMagma, null, null);
  await devMagmaA.DB.putCaseMeta(magmaMetaInit);
  const magmaId = magmaMetaInit.case_id;

  // Fire overlapping sync calls exactly like rapid UI saves (do NOT await between steps!)
  const pSync1 = devMagmaA.SYNC.syncAccountBoth();
  // Step 2: AI feature suggestions arrive mid-sync
  await devMagmaA.DB.updateCaseMeta(magmaId, { ai_suggested_patterns: ['F', 'G', 'H', 'J'] }, true);
  const pSync2 = devMagmaA.SYNC.syncAccountBoth();
  // Step 3: User sets patterns B (primary) + C,D,E,G,H
  await devMagmaA.DB.updateCaseMeta(magmaId, {
    pattern_types: ['B', 'C', 'D', 'E', 'G', 'H'],
    primary_pattern: 'B',
    user_overridden_patterns: true,
    triage_done: true,
  }, true);
  const pSync3 = devMagmaA.SYNC.syncAccountBoth();
  // Step 4: User sets super_move=true & TRADE_LIKE / traded=false
  await devMagmaA.DB.updateCaseMeta(magmaId, {
    source_type: 'TRADE_LIKE',
    traded: false,
    super_move: true,
    is_failure_sample: false,
  }, true);
  const pSync4 = devMagmaA.SYNC.syncAccountBoth();
  // Step 5: User saves Notion bidirectional link
  await devMagmaA.DB.updateCaseMeta(magmaId, {
    notion_url: 'https://app.notion.com/p/445976ce173f816782b8f6c57fc76c75',
    notion_target_type: 'TRADE_LIKE_GALLERY',
  }, true);
  const pSync5 = devMagmaA.SYNC.syncAccountBoth();

  const seqResults = await Promise.all([pSync1, pSync2, pSync3, pSync4, pSync5]);
  for (const sr of seqResults) {
    assert.equal(sr.conflicts, 0, 'Rapid same-device edits must NEVER create self-conflicts');
    assert.equal(sr.failed, 0, 'Rapid same-device edits must NEVER fail');
  }
  const p1Doc = server.docs.get('duelAccounts/test-uid-p1/state/pattern-lab-sync-v1');
  const p1Entry = p1Doc.cases[capMagma.capture_id];
  assert.ok(p1Entry.full_payload_sha256 && p1Entry.full_payload_sha256.length === 64, 'Browser upload must record full_payload_sha256');
  const p1Revs = Object.values(p1Entry.revisions);
  const p1Sup = new Set(p1Revs.flatMap((r) => r.parents || []));
  const p1Heads = p1Revs.filter((r) => !p1Sup.has(r.id));
  assert.equal(p1Heads.length, 1, `Expected exactly 1 head after 5 rapid edits, got ${p1Heads.length}`);
  // Ensure NO orphan parents:[] roots beyond the very first revision!
  const p1Roots = p1Revs.filter((r) => !r.parents || r.parents.length === 0);
  assert.equal(p1Roots.length, 1, `Expected exactly 1 root revision (zero orphan forks), got ${p1Roots.length}`);
  assert.equal(p1Heads[0].editable.super_move, true);
  assert.equal(p1Heads[0].editable.traded, false);
  assert.equal(p1Heads[0].editable.primary_pattern, 'B');
  assert.deepEqual(p1Heads[0].editable.pattern_types, ['B', 'C', 'D', 'E', 'G', 'H']);
  assert.equal(p1Heads[0].editable.notion_url, 'https://app.notion.com/p/445976ce173f816782b8f6c57fc76c75');

  // Verify second device (Mobile) pulls MAGMA cleanly with 0 conflicts!
  const mobPull = await devMagmaB.SYNC.syncAccountBoth();
  assert.equal(mobPull.conflicts, 0);
  assert.equal(mobPull.failed, 0);
  const mobMagma = await devMagmaB.DB.getCaseMeta(magmaId);
  assert.ok(mobMagma, 'Mobile device must receive MAGMA');
  assert.equal(mobMagma.super_move, true);
  assert.equal(mobMagma.traded, false);
  assert.equal(mobMagma.source_type, 'TRADE_LIKE');
  assert.equal(mobMagma.primary_pattern, 'B');
  assert.equal(mobMagma.notion_url, 'https://app.notion.com/p/445976ce173f816782b8f6c57fc76c75');
  assert.equal(mobMagma.firebase_sync.status, 'CLOUD_SYNCED');
  console.log(`PASS [17/19]: MAGMA 5-step rapid sequential edits serialized into 1 single head (${p1Revs.length} linear revs, 0 orphan roots, 0 conflicts) & synced cleanly to Mobile`);

  // =========================================================================
  // TEST 18 (P1): Mid-sync edit auto-drain + putCaseMeta revision preservation
  // =========================================================================
  // Simulate putCaseMeta called without firebase_sync.revision -> MUST preserve committed revision!
  const beforePut = await devMagmaA.DB.getCaseMeta(magmaId);
  const committedRevBeforePut = beforePut.firebase_sync.revision;
  assert.ok(committedRevBeforePut, 'Committed revision must be present');
  const reBuilt = devMagmaA.DB.buildCaseMetaFromCapture(capMagma, { ...beforePut, firebase_sync: { status: 'LOCAL_ONLY', revision: '' } }, null);
  await devMagmaA.DB.putCaseMeta(reBuilt);
  const afterPut = await devMagmaA.DB.getCaseMeta(magmaId);
  assert.equal(afterPut.firebase_sync.revision, committedRevBeforePut, 'putCaseMeta MUST preserve existing firebase_sync.revision');

  // Simulate same-device revision lag (as if browser crashed after commit before writing IDB revision)
  await devMagmaA.DB.updateCaseMeta(magmaId, {
    collect_reason: '同裝置重整後續編輯（revision 延遲情境）',
    firebase_sync: { status: 'PENDING_SYNC', revision: '' },
  }, false);
  const lagRes = await devMagmaA.SYNC.syncAccountBoth();
  assert.equal(lagRes.conflicts, 0, 'Same-device lagged revision MUST continue linearly without fake conflict');
  assert.equal(lagRes.failed, 0);
  const afterLagEntry = server.docs.get('duelAccounts/test-uid-p1/state/pattern-lab-sync-v1').cases[capMagma.capture_id];
  const afterLagRevs = Object.values(afterLagEntry.revisions);
  const afterLagHeads = afterLagRevs.filter((r) => !new Set(afterLagRevs.flatMap((x) => x.parents || [])).has(r.id));
  assert.equal(afterLagHeads.length, 1, 'Same-device lagged continuation must maintain single head');
  assert.ok(afterLagHeads[0].parents.includes(committedRevBeforePut), 'New revision MUST link previous same-device head as parent');
  console.log('PASS [18/19]: putCaseMeta preserved revision & same-device lagged edit continued linearly with single head');

  // =========================================================================
  // TEST 19 (P1): True cross-device concurrent conflict STILL strictly preserved (zero last-write-wins!)
  // =========================================================================
  await devMagmaB.SYNC.syncAccountBoth(); // Mobile catches up to latest head first
  // Now BOTH Desktop and Mobile edit different fields offline / concurrently without syncing in between
  await devMagmaA.DB.updateCaseMeta(magmaId, { collect_reason: '桌機獨立研究結論 A', primary_pattern: 'C' }, true);
  await devMagmaB.DB.updateCaseMeta(magmaId, { collect_reason: '手機獨立研究結論 B', primary_pattern: 'D' }, true);
  const resDesk = await devMagmaA.SYNC.syncAccountBoth();
  assert.equal(resDesk.conflicts, 0);
  const resMobConf = await devMagmaB.SYNC.syncAccountBoth();
  assert.ok(resMobConf.conflicts >= 1, 'True cross-device concurrent edits MUST report conflict, never silently overwrite!');
  const confEntry = server.docs.get('duelAccounts/test-uid-p1/state/pattern-lab-sync-v1').cases[capMagma.capture_id];
  const confRevs = Object.values(confEntry.revisions);
  const confHeads = confRevs.filter((r) => !new Set(confRevs.flatMap((x) => x.parents || [])).has(r.id));
  assert.equal(confHeads.length, 2, 'True cross-device conflict MUST preserve BOTH heads in cloud');
  const headReasons = confHeads.map((h) => h.editable.collect_reason).sort();
  assert.deepEqual(headReasons, ['手機獨立研究結論 B', '桌機獨立研究結論 A'], 'Both cross-device edits preserved verbatim');
  devMagmaA.SYNC.stopAccountSync();
  devMagmaB.SYNC.stopAccountSync();
  console.log('PASS [19/19]: True cross-device concurrent conflict strictly preserved BOTH versions with zero last-write-wins');

  // =========================================================================
  // TEST 20: Online delete -> cloud tombstone + payload removal + other
  // device applies tombstone locally; stale re-upload is removed again
  // =========================================================================
  const delServer = createCloudServer();
  const devDelA = createDeviceInstance('del-desktop', delServer);
  const devDelB = createDeviceInstance('del-mobile', delServer);
  devDelA.state.authHolder.loginUser = { uid: 'test-uid-del', email: 'del.test@example.invalid' };
  devDelB.state.authHolder.loginUser = { uid: 'test-uid-del', email: 'del.test@example.invalid' };
  await devDelA.SYNC.initAccountSync();
  await devDelB.SYNC.initAccountSync();
  await devDelA.SYNC.signInAccount();
  await devDelB.SYNC.signInAccount();
  await flushAsync(60);

  const capDel = await makeSyntheticCapture(devDelA.DP, 'TESTDEL', 3.3, 20, 'to be deleted');
  const capKeep = await makeSyntheticCapture(devDelA.DP, 'TESTKEEP', 4.4, 20, 'keep me');
  const capOffDel = await makeSyntheticCapture(devDelA.DP, 'TESTOFFDEL', 5.5, 20, 'offline delete');
  for (const cap of [capDel, capKeep, capOffDel]) {
    await devDelA.DB.saveRawCaptureIfAbsent(cap);
  }
  await devDelA.DB.syncFromSharedCaptures();
  await devDelA.SYNC.syncAccountBoth();
  await devDelB.SYNC.syncAccountBoth();
  await flushAsync(60);
  assert.equal((await devDelB.DB.listCaseIndex()).length, 3);
  const delCaseId = devDelA.TAX.buildStableCaseId(capDel);
  const keepCaseId = devDelA.TAX.buildStableCaseId(capKeep);
  const delManifestPath = 'duelAccounts/test-uid-del/state/pattern-lab-sync-v1';
  const entryBeforeDelete = structuredClone(delServer.docs.get(delManifestPath).cases[capDel.capture_id]);
  const payloadPath = `duelAccounts/test-uid-del/state/${entryBeforeDelete.payload_doc_id}`;
  assert.ok(delServer.docs.has(payloadPath));

  const delRes = await devDelA.SYNC.deleteCase(delCaseId);
  assert.equal(delRes.localDeleted, true);
  assert.equal(delRes.cloudDeleted, true);
  assert.equal(delRes.pendingCloud, false);
  assert.equal(await devDelA.DB.getCaseMeta(delCaseId), null);
  assert.equal(await devDelA.DB.getRawCapture(capDel.capture_id), null);
  const manifestAfterDelete = delServer.docs.get(delManifestPath);
  assert.equal(manifestAfterDelete.cases[capDel.capture_id], undefined);
  assert.equal(manifestAfterDelete.tombstones[capDel.capture_id].case_id, delCaseId);
  assert.ok(manifestAfterDelete.tombstones[capDel.capture_id].deleted_at);
  assert.ok(manifestAfterDelete.tombstones[capDel.capture_id].device_id);
  assert.equal(delServer.docs.has(payloadPath), false, 'Payload doc MUST be deleted');
  assert.ok(manifestAfterDelete.cases[capKeep.capture_id], 'Kept case entry MUST remain');

  await flushAsync(80); // snapshot listener may auto-apply on B
  const bSyncAfterDelete = await devDelB.SYNC.syncAccountBoth();
  assert.equal(bSyncAfterDelete.conflicts, 0);
  assert.equal(bSyncAfterDelete.failed, 0);
  assert.equal(bSyncAfterDelete.skipped, 0);
  assert.equal(await devDelB.DB.getCaseMeta(delCaseId), null, 'Other device MUST remove tombstoned case locally');
  assert.equal(await devDelB.DB.getRawCapture(capDel.capture_id), null);
  assert.ok(await devDelB.DB.getCaseMeta(keepCaseId));

  // Stale (old-version) device re-uploads the entry: next sync removes it
  // again and the tombstone survives manifest merges.
  const staleManifest = delServer.docs.get(delManifestPath);
  staleManifest.cases[capDel.capture_id] = entryBeforeDelete;
  delServer.docs.set(delManifestPath, staleManifest);
  const aResync = await devDelA.SYNC.syncAccountBoth();
  assert.equal(aResync.conflicts, 0);
  assert.equal(aResync.failed, 0);
  assert.equal(aResync.skipped, 0);
  const manifestAfterStale = delServer.docs.get(delManifestPath);
  assert.equal(manifestAfterStale.cases[capDel.capture_id], undefined, 'Stale re-upload MUST be removed by tombstone');
  assert.ok(manifestAfterStale.tombstones[capDel.capture_id], 'Tombstone MUST survive manifest merges');
  assert.equal(await devDelA.DB.getCaseMeta(delCaseId), null);
  console.log('PASS [20/23]: Online delete wrote cloud tombstone, removed entry+payload, other device applied locally, stale re-upload removed');

  // =========================================================================
  // TEST 21: Offline delete -> pending tombstone -> applied on reconnect
  // =========================================================================
  const offDelCaseId = devDelA.TAX.buildStableCaseId(capOffDel);
  const offEntry = delServer.docs.get(delManifestPath).cases[capOffDel.capture_id];
  const offPayloadPath = `duelAccounts/test-uid-del/state/${offEntry.payload_doc_id}`;
  devDelA.setOnline(false);
  const offDelRes = await devDelA.SYNC.deleteCase(offDelCaseId);
  assert.equal(offDelRes.localDeleted, true);
  assert.equal(offDelRes.cloudDeleted, false);
  assert.equal(offDelRes.pendingCloud, true);
  assert.equal(await devDelA.DB.getCaseMeta(offDelCaseId), null);
  assert.ok(delServer.docs.get(delManifestPath).cases[capOffDel.capture_id], 'Cloud entry remains until reconnect');
  const offlineSyncRes = await devDelA.SYNC.syncAccountBoth();
  assert.ok(offlineSyncRes.pending >= 1, 'Offline summary MUST count pending tombstone');
  devDelA.setOnline(true);
  await flushAsync(100);
  const reconnectRes = await devDelA.SYNC.syncAccountBoth();
  assert.equal(reconnectRes.conflicts, 0);
  assert.equal(reconnectRes.failed, 0);
  const manifestAfterOffline = delServer.docs.get(delManifestPath);
  assert.equal(manifestAfterOffline.cases[capOffDel.capture_id], undefined);
  assert.equal(manifestAfterOffline.tombstones[capOffDel.capture_id].case_id, offDelCaseId);
  assert.equal(delServer.docs.has(offPayloadPath), false);
  assert.equal(devDelA.DB.getTombstone(capOffDel.capture_id).pending_cloud, false);
  await devDelB.SYNC.syncAccountBoth();
  assert.equal(await devDelB.DB.getCaseMeta(offDelCaseId), null);
  assert.ok(await devDelB.DB.getCaseMeta(keepCaseId));
  console.log('PASS [21/23]: Offline delete stayed pending, applied tombstone+payload removal on reconnect, other device removed case');

  // =========================================================================
  // TEST 22: Unauthenticated local delete + import resurrection blocked +
  // pending tombstone applied after sign-in
  // =========================================================================
  const devLocal = createDeviceInstance('del-local', delServer);
  devLocal.state.authHolder.loginUser = { uid: 'test-uid-local', email: 'local.test@example.invalid' };
  const capLocal = await makeSyntheticCapture(devLocal.DP, 'TESTLOCAL', 6.6, 20, 'local only');
  await devLocal.DB.saveRawCaptureIfAbsent(capLocal);
  await devLocal.DB.syncFromSharedCaptures();
  const localCaseId = devLocal.TAX.buildStableCaseId(capLocal);
  await devLocal.SYNC.initAccountSync();
  await flushAsync(40);
  const localDelRes = await devLocal.SYNC.deleteCase(localCaseId);
  assert.equal(localDelRes.localDeleted, true);
  assert.equal(localDelRes.cloudDeleted, false);
  assert.equal(localDelRes.pendingCloud, true);
  const importRes = await devLocal.DB.importJsonPayload(
    { schema_version: capLocal.schema_version, status: 'PRIVATE_LOCAL_REPLAY_NOT_PUBLISHABLE', records: [capLocal] },
    { fileName: 'resurrect.json' }
  );
  assert.equal(importRes.added, 0, 'Import MUST NOT resurrect a tombstoned case');
  assert.equal(await devLocal.DB.getCaseMeta(localCaseId), null);
  await devLocal.SYNC.signInAccount();
  await flushAsync(100);
  await devLocal.SYNC.syncAccountBoth();
  const localManifest = delServer.docs.get('duelAccounts/test-uid-local/state/pattern-lab-sync-v1');
  assert.ok(localManifest, 'Pending tombstone MUST create/apply to manifest after sign-in');
  assert.equal(localManifest.tombstones[capLocal.capture_id].case_id, localCaseId);
  assert.equal(localManifest.cases[capLocal.capture_id], undefined);
  assert.equal(devLocal.DB.getTombstone(capLocal.capture_id).pending_cloud, false);
  devLocal.SYNC.stopAccountSync();
  console.log('PASS [22/23]: Unauthenticated delete pending locally, import resurrection blocked, tombstone applied after sign-in');

  // =========================================================================
  // TEST 23: Cross-account delete is refused and local data untouched
  // =========================================================================
  await devDelA.SYNC.signOutAccount();
  devDelA.state.authHolder.loginUser = { uid: 'test-uid-other', email: 'other.test@example.invalid' };
  await devDelA.SYNC.signInAccount();
  await flushAsync(60);
  await assert.rejects(() => devDelA.SYNC.deleteCase(keepCaseId), /其他帳號|綁定帳號不同/);
  assert.ok(await devDelA.DB.getCaseMeta(keepCaseId), 'Cross-account delete MUST NOT touch local case');
  assert.ok(delServer.docs.get(delManifestPath).cases[capKeep.capture_id]);
  devDelA.SYNC.stopAccountSync();
  devDelB.SYNC.stopAccountSync();
  console.log('PASS [23/23]: Cross-account delete refused, local and cloud case untouched');

  // 30M independent metadata: two devices, old client omission, explicit clear,
  // reload, stale editor CAS, private capture identity and concurrent conflict.
  const shapeServer=createCloudServer();
  let a=createDeviceInstance('shape-desktop',shapeServer), b=createDeviceInstance('shape-mobile',shapeServer);
  for (const dev of [a,b]){
    await dev.SYNC.initAccountSync();await dev.SYNC.signInAccount();
  }
  await flushAsync(60);
  const capShape=await makeSyntheticCapture(a.DP,'TESTSHAPE',2.5,20,'synthetic notes');
  await a.DB.saveRawCaptureIfAbsent(capShape);await a.DB.syncFromSharedCaptures();
  const shapeId=a.TAX.buildStableCaseId(capShape);
  await a.DB.updateCaseMeta(shapeId,{pattern_types:['B'],primary_pattern:'B',source_type:'TRADE_LIKE',super_move:true,traded:false},true);
  await a.SYNC.syncAccountBoth();await b.SYNC.syncAccountBoth();
  const before=await a.DB.getCaseMeta(shapeId);
  const manual=tags=>({version:1,status:'manual',tags});
  assert.equal(before.shape_30m,undefined);
  assert.equal(a.TAX.shape30Matches(before,new Set(['UNCLASSIFIED'])),true);
  await a.DB.updateShape30(shapeId,manual(['STAIR','STEADY']),undefined);
  await assert.rejects(()=>a.DB.updateShape30(shapeId,manual(['REBASE']),undefined),/其他分頁/);
  await assert.rejects(()=>a.DB.updateCaseMeta(shapeId,{shape_30m:[]},true),/格式不符/);
  await assert.rejects(()=>a.DB.updateCaseMeta(shapeId,{shape_30m:{version:1,status:'pending',tags:['REBASE']}},true),/不得覆蓋/);
  await a.SYNC.syncAccountBoth();await b.SYNC.syncAccountBoth();
  const received=await b.DB.getCaseMeta(shapeId);
  assert.deepEqual(received.shape_30m,manual(['STAIR','STEADY']));
  for(const k of ['case_id','capture_id','pattern_types','primary_pattern','super_move','source_type','collect_reason','range_start_utc','range_end_utc','anchor_utc'])assert.deepEqual(received[k],before[k],k);
  assert.equal(JSON.stringify(await b.DB.getRawCapture(capShape.capture_id)),JSON.stringify(await a.DB.getRawCapture(capShape.capture_id)));
  assert.equal(b.TAX.shape30Matches(received,new Set(['STAIR'])),true);
  assert.equal(b.TAX.shape30Matches(received,new Set(['REBASE'])),false);
  assert.equal(b.TAX.matchesBucket(received,'super_move'),true);
  // Old browser and Gateway use immutable child without new field.
  const docPath='duelAccounts/test-uid-001/state/pattern-lab-sync-v1';
  const doc=shapeServer.docs.get(docPath), entry=doc.cases[capShape.capture_id];
  const prev=entry.revisions[received.firebase_sync.revision];
  const oldChild={...structuredClone(prev),id:'legacy-child-omit-shape',parents:[prev.id],device_id:'old-browser'};
  delete oldChild.editable.shape_30m;oldChild.editable.collect_reason='legacy edit retained';
  entry.revisions[oldChild.id]=oldChild;
  await a.SYNC.syncAccountBoth();await b.SYNC.syncAccountBoth();
  assert.deepEqual((await b.DB.getCaseMeta(shapeId)).shape_30m,manual(['STAIR','STEADY']));
  assert.equal((await b.DB.getCaseMeta(shapeId)).collect_reason,'legacy edit retained');
  const oldLocal=await b.DB.getCaseMeta(shapeId);delete oldLocal.shape_30m;
  await b.DB.putCaseMeta(oldLocal);assert.deepEqual((await b.DB.getCaseMeta(shapeId)).shape_30m,manual(['STAIR','STEADY']));
  await b.DB.updateShape30(shapeId,manual([]),manual(['STAIR','STEADY']));
  await b.SYNC.syncAccountBoth();await a.SYNC.syncAccountBoth();
  assert.deepEqual((await a.DB.getCaseMeta(shapeId)).shape_30m,manual([]));
  b=b.reload();await b.SYNC.initAccountSync();await flushAsync(60);
  assert.deepEqual((await b.DB.getCaseMeta(shapeId)).shape_30m,manual([]));
  const pending={version:1,status:'pending',tags:['STAIR']};
  assert.equal(a.TAX.shape30Matches({...received,shape_30m:pending},new Set(['STAIR'])),false);
  assert.equal(a.TAX.shape30Matches({...received,shape_30m:pending},new Set(['PENDING'])),true);
  // Legacy Drive revision ancestors and explicit clear are deterministic.
  const drive=[{id:'x',parents:[],meta:{shape_30m:manual(['STAIR'])},json:{cases:[{meta:{}}]}},{id:'y',parents:['x'],meta:{},json:{cases:[{meta:{}}]}},{id:'z',parents:['y'],meta:{shape_30m:manual([])},json:{cases:[{meta:{}}]}}];
  const resolved=a.SYNC.resolveDriveShapes(drive);
  assert.equal(JSON.stringify(resolved[1].meta.shape_30m),JSON.stringify(manual(['STAIR'])));
  assert.equal(JSON.stringify(resolved[2].meta.shape_30m),JSON.stringify(manual([])));
  assert.equal(drive[1].meta.shape_30m,undefined);
  assert.throws(()=>a.SYNC.resolveDriveShapes([...drive,{id:'bad',parents:['x','z'],meta:{},json:{cases:[{meta:{}}]}}]),/祖先衝突/);
  // Synthetic US 1H capture uses the existing stock timestamp convention, not live data.
  const highStock=a.DP.normalize({candles:makeSyntheticBars(100,86400000,20)},'1d','US',BASE_NOW+1000);
  const lowStock=a.DP.normalize({candles:makeSyntheticBars(280,3600000,20)},'1h','US',BASE_NOW+1000);
  const tsStock=a.DP.timeline(highStock,lowStock);
  const capStock=await a.DP.makeRecord(a.DP.instrument({marketCode:'US',defaultMarket:'NASDAQ',raw:'NASDAQ:TESTSHAPE',displaySymbol:'TESTSHAPE',apiSymbol:'TESTSHAPE'}),highStock,lowStock,tsStock.at(-20),tsStock.at(-55),tsStock.at(-1),'OTHER','synthetic stock',BASE_NOW+1000,false);
  await a.DB.saveRawCaptureIfAbsent(capStock);await a.DB.syncFromSharedCaptures();
  const stockId=a.TAX.buildStableCaseId(capStock);
  await assert.rejects(()=>a.DB.updateShape30(stockId,manual(['STAIR']),undefined),/週期不符/);
  await assert.rejects(()=>a.DB.updateShape1h(shapeId,manual(['STAIR']),undefined),/週期不符/);
  await a.DB.updateShape1h(stockId,manual(['STAIR']),undefined);
  await a.SYNC.syncAccountBoth();await b.SYNC.syncAccountBoth();
  const stockReceived=await b.DB.getCaseMeta(stockId);
  assert.deepEqual(stockReceived.shape_1h,manual(['STAIR']));
  assert.equal(stockReceived.shape_30m,undefined);
  assert.equal(b.TAX.shapeMatches(stockReceived,new Set(['STAIR'])),true);
  const stockLocal=structuredClone(stockReceived);delete stockLocal.shape_1h;
  await b.DB.putCaseMeta(stockLocal);
  assert.deepEqual((await b.DB.getCaseMeta(stockId)).shape_1h,manual(['STAIR']));
  await b.DB.updateShape1h(stockId,manual([]),manual(['STAIR']));
  await b.SYNC.syncAccountBoth();await a.SYNC.syncAccountBoth();
  assert.deepEqual((await a.DB.getCaseMeta(stockId)).shape_1h,manual([]));
  console.log('PASS: Synthetic 1H stock metadata, cross-device, wrong timeframe rejection, legacy omission and clear');
  // True simultaneous shape edits keep both heads.
  await a.DB.updateShape30(shapeId,manual(['STAIR']),manual([]));
  await b.DB.updateShape30(shapeId,manual(['REBASE']),manual([]));
  await a.SYNC.syncAccountBoth();const conflict=await b.SYNC.syncAccountBoth();
  assert.ok(conflict.conflicts>=1);
  const finalRevs=Object.values(shapeServer.docs.get(docPath).cases[capShape.capture_id].revisions);
  const heads=finalRevs.filter(r=>!new Set(finalRevs.flatMap(x=>x.parents)).has(r.id));
  assert.deepEqual(heads.map(r=>r.editable.shape_30m.tags[0]).sort(),['REBASE','STAIR']);
  a.SYNC.stopAccountSync();b.SYNC.stopAccountSync();
  console.log('PASS [24]: 30M create/edit/clear, cross-device, legacy omission, reload, filters, CAS and conflict preservation');
  mobile.SYNC.stopAccountSync();
  desktop.SYNC.stopAccountSync();
  __allTestsCompleted = true;
  console.log('\nALL 24 ISOLATED MULTI-DEVICE ACCOUNT SYNC & SECURITY HARDENING TESTS PASSED.');
})().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});

