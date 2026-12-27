// 行動羅盤 × ACC V5.5 — 指令解析、狀態證據正規化與雙入口交接工具
// 純函式模組（無外部相依，同時相容瀏覽器 ESM 與 Node 測試）。

export const TASK_STATUS_META = Object.freeze({
  QUEUED: { label: 'QUEUED 排隊待送', tone: 'gold', terminal: false },
  DELIVERED: { label: 'DELIVERED 已送達', tone: 'blue', terminal: false },
  ACKNOWLEDGED: { label: 'DELIVERED 已確認', tone: 'blue', terminal: false },
  CLAIMED: { label: 'CLAIMED 已認領', tone: 'blue', terminal: false },
  RUNNING: { label: 'RUNNING 執行中', tone: 'blue', terminal: false },
  REVIEW: { label: 'REVIEW 待驗收', tone: 'lav', terminal: false },
  COMPLETED: { label: 'COMPLETED 已完成', tone: 'sage', terminal: true },
  FAILED: { label: 'FAILED 失敗', tone: 'rust', terminal: false },
  EXPIRED: { label: 'EXPIRED 逾時', tone: 'rust', terminal: false },
  MANUAL_HANDOFF: { label: 'MANUAL_HANDOFF 人工交班', tone: 'copper', terminal: false },
  BLOCKED: { label: 'BLOCKED 暫停阻塞', tone: 'copper', terminal: false },
  CANCELLED: { label: 'CANCELLED 已取消', tone: '', terminal: true },
});

export const TALK_TARGET_MAP = Object.freeze({
  g: { agent: 'gemini', workspace: 'Neon', label: 'Gemini (Neon)' },
  gemini: { agent: 'gemini', workspace: 'Neon', label: 'Gemini (Neon)' },
  m: { agent: 'muse', workspace: null, label: 'Muse' },
  muse: { agent: 'muse', workspace: null, label: 'Muse' },
  ag: { agent: 'antigravity', workspace: null, label: 'Antigravity' },
  antigravity: { agent: 'antigravity', workspace: null, label: 'Antigravity' },
  gk: { agent: 'grok', workspace: null, label: 'Grok' },
  grok: { agent: 'grok', workspace: null, label: 'Grok' },
  gpt: { agent: 'chatgpt', workspace: null, label: 'GPT' },
  chatgpt: { agent: 'chatgpt', workspace: null, label: 'GPT' },
  dot: { agent: 'dot', workspace: null, label: 'Dot' },
});

// 歷史工單防重送保護清單（V5.5 要求保留舊資料且絕不重送 013）
export const NO_RESEND_TASK_IDS = Object.freeze(['ACC-20261227-013']);

/**
 * 檢查是否具備真實送達證據（未送達不可標示 DELIVERED / 成功）
 */
export function hasRealDeliveryEvidence(task, recipients = []) {
  if (!task || typeof task !== 'object') return false;
  if (task.delivery_proof || task.delivery_receipt_id || task.delivered_at || task.acked_at) {
    return true;
  }
  const recs = Array.isArray(recipients) && recipients.length
    ? recipients
    : (Array.isArray(task.recipients_detail) ? task.recipients_detail : []);
  return recs.some((r) => Boolean(
    r && (r.delivery_proof || r.delivery_receipt_id || r.delivered_at || r.acked_at || r.claimed_at),
  ));
}

/**
 * 正規化任務顯示狀態：
 * - 若後端標記 DELIVERED 但缺乏任何送達證據，誠實標示為未證實送達（不偽造成功）
 * - 明確區分 QUEUED / DELIVERED / CLAIMED / RUNNING / REVIEW / COMPLETED / FAILED / MANUAL_HANDOFF
 */
export function normalizeTaskStatus(task, recipients = []) {
  const raw = String(task?.status || 'QUEUED').toUpperCase();
  const evidenced = hasRealDeliveryEvidence(task, recipients);
  const meta = TASK_STATUS_META[raw] || { label: raw, tone: '', terminal: false };

  if ((raw === 'DELIVERED' || raw === 'ACKNOWLEDGED') && !evidenced) {
    return {
      code: 'QUEUED',
      raw_code: raw,
      label: 'QUEUED 待證實送達',
      tone: 'gold',
      evidenced: false,
      warning: '後端標示已送達但尚無真實 ACK／送達收據，依誠實原則維持待送達檢視。',
    };
  }

  return {
    code: raw === 'ACKNOWLEDGED' ? 'DELIVERED' : raw,
    raw_code: raw,
    label: meta.label,
    tone: meta.tone,
    evidenced,
    warning: null,
  };
}

/**
 * 解析 ACC 斜線指令：
 * - /talk g|m|ag|gk|gpt <正文>  -> 去除 /talk <target> 前綴，僅傳正文；g 預設工作空間 Neon
 * - /med <主題> 與 /med deep <主題> -> 醫學初稿工作流（Gemini Neon -> GPT 審核）
 * - /meeting <主題> 與 /mt <主題> -> 圓桌會議（同時相容既有 /roundtable）
 * - /todo <事項> -> 個人待辦
 * - /status [task_id] -> 狀態查詢
 * - /schedule [子指令] -> 統一排程中心
 */
export function parseAccCommand(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw.startsWith('/')) return null;

  // 1. /talk <target> <body...>
  const talkMatch = raw.match(/^\/talk(?:\s+([a-zA-Z]+))?(?:\s+([\s\S]*))?$/i);
  if (talkMatch) {
    const alias = String(talkMatch[1] || '').toLowerCase();
    const body = String(talkMatch[2] || '').trim();
    const targetInfo = TALK_TARGET_MAP[alias];
    if (!targetInfo) {
      return {
        ok: false,
        kind: 'talk',
        error: '請指定目標模型：/talk g|m|ag|gk|gpt <正文>',
      };
    }
    if (!body) {
      return {
        ok: false,
        kind: 'talk',
        error: `請在 /talk ${alias} 後輸入要交給 ${targetInfo.label} 的正文內容`,
      };
    }
    return {
      ok: true,
      kind: 'talk',
      alias,
      target_agent: targetInfo.agent,
      workspace_hint: targetInfo.workspace, // g -> 'Neon'
      clean_body: body, // 不帶 /talk 前綴的正文
      compat_command: `/talk ${targetInfo.agent} ${body}`,
      workflow_mode: 'STANDARD',
    };
  }

  // 2. /med deep <topic> 或 /med <topic>
  const medMatch = raw.match(/^\/med(?:\s+(deep))?(?:\s+([\s\S]*))?$/i);
  if (medMatch) {
    const isDeep = Boolean(medMatch[1]);
    const topic = String(medMatch[2] || '').trim();
    if (!topic) {
      return {
        ok: false,
        kind: 'med',
        error: isDeep ? '請輸入深度醫學主題，例如 /med deep SGLT2i 心腎保護' : '請輸入醫學主題，例如 /med 2026 高血壓指引',
      };
    }
    return {
      ok: true,
      kind: 'med',
      target_agent: 'gemini',
      reviewer: 'chatgpt',
      workspace_hint: 'Neon',
      workflow_mode: isDeep ? 'DEEP' : 'STANDARD',
      clean_body: topic,
      compat_command: isDeep ? `/med deep ${topic}` : `/med ${topic}`,
    };
  }

  // 3. /meeting 或 /mt 或 /roundtable
  const mtMatch = raw.match(/^\/(?:mt|meeting|roundtable)(?:\s+([\s\S]*))?$/i);
  if (mtMatch) {
    const topic = String(mtMatch[1] || '').trim();
    if (!topic) {
      return {
        ok: false,
        kind: 'meeting',
        error: '請輸入會議主題，例如 /mt AI 協作架構檢討',
      };
    }
    return {
      ok: true,
      kind: 'meeting',
      clean_body: topic,
      compat_command: `/roundtable ${topic}`,
      canonical_command: `/meeting ${topic}`,
    };
  }

  // 4. /todo <item>
  const todoMatch = raw.match(/^\/todo(?:\s+([\s\S]*))?$/i);
  if (todoMatch) {
    const item = String(todoMatch[1] || '').trim();
    if (!item) {
      return { ok: false, kind: 'todo', error: '請輸入待辦事項，例如 /todo 核對門診排班' };
    }
    return {
      ok: true,
      kind: 'todo',
      target_agent: 'eric',
      clean_body: item,
      compat_command: `/todo ${item}`,
    };
  }

  // 5. /status [task_id]
  const statusMatch = raw.match(/^\/status(?:\s+([A-Za-z0-9_-]+))?$/i);
  if (statusMatch) {
    return {
      ok: true,
      kind: 'status',
      task_id: statusMatch[1] || null,
      clean_body: statusMatch[1] || '',
      compat_command: raw,
    };
  }

  // 6. /schedule [args]
  const schMatch = raw.match(/^\/schedule(?:\s+([\s\S]*))?$/i);
  if (schMatch) {
    return {
      ok: true,
      kind: 'schedule',
      clean_body: String(schMatch[1] || '').trim(),
      compat_command: raw,
    };
  }

  // 其他未列出指令：原樣透傳給後端
  return {
    ok: true,
    kind: 'passthrough',
    clean_body: raw,
    compat_command: raw,
  };
}

/**
 * 產生任務結果深連結（供一般 GPT 對話窗與 Dot 開啟驗證後讀取摘要、原文與任務 ID）
 */
export function buildTaskResultUrl(taskId, baseUrl) {
  const safeId = encodeURIComponent(String(taskId || '').trim());
  const defaultBase = (typeof location !== 'undefined' && location?.origin && location?.pathname)
    ? `${location.origin}${location.pathname}`
    : 'https://wyverner2005.github.io/knowledge-planet/ai-quota.html';
  const cleanBase = String(baseUrl || defaultBase).split('?')[0].split('#')[0];
  return `${cleanBase}?task=${safeId}`;
}

/**
 * 產生乾淨、不含機密、不含 /talk 前綴的人工交班正文
 */
export function buildManualHandoffPrompt(task, opts = {}) {
  const rawBody = String(task?.clean_body || task?.summary || task?.title || '').trim();
  // 確保即使舊資料殘留 /talk <target> 前綴，交班正文也一律去除
  const strippedBody = rawBody.replace(/^\/talk\s+[a-zA-Z]+\s+/i, '').trim();
  const target = String(opts.targetAgent || task?.owner || task?.recipients?.[0] || '').toLowerCase();
  const workspace = task?.workspace_hint || (target === 'gemini' ? 'Neon' : null);
  const resultUrl = buildTaskResultUrl(task?.task_id, opts.baseUrl);

  const lines = [
    `[ACC 任務交班｜任務編號：${task?.task_id || 'N/A'}]`,
    workspace ? `預設工作區：${workspace}` : null,
    `優先級：${task?.priority || 'P2'}｜模式：${task?.workflow_mode || 'STANDARD'}`,
    '',
    strippedBody || task?.title || '（無任務正文）',
    '',
    task?.task_ref ? `參考連結：${task.task_ref}` : null,
    `完成後請回報摘要、成果連結與任務編號 ${task?.task_id || ''}。`,
    `ACC 任務追蹤頁（需登入授權）：${resultUrl}`,
  ].filter((line) => line !== null);

  return lines.join('\n');
}

/**
 * 產生穩定冪等鍵（去重用，同一 60 秒內重複送出相同指令會得到相同 key）
 */
export function makeIdempotencyKey(prefix, text, bucketMs = 60_000, nowMs = Date.now()) {
  const norm = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
  let h = 0x811c9dc5;
  for (const ch of norm) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const bucket = Math.floor(nowMs / bucketMs);
  return `${prefix}_${h.toString(36)}_${bucket.toString(36)}`;
}
