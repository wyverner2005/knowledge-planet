// 行動羅盤 V5.5 — 統一任務中心（個人待辦 + ACC AI 任務 + 雙入口指令 + 真實送達證據 + 一鍵人工交班 + 安全遷移精靈）
// 全程使用 DOM textContent，絕不使用 innerHTML 寫入使用者或遠端資料。

import {
  NO_RESEND_TASK_IDS,
  normalizeTaskStatus,
  parseAccCommand,
  buildTaskResultUrl,
  buildManualHandoffPrompt,
  makeIdempotencyKey,
} from './v5-commands.js?v=20261227v55';

const KIND_LABELS = { personal: '個人', ai: 'AI 任務', multi_ai: '多 AI', recurring: '定期' };
const MODE_LABELS = { STANDARD: '一般', DEEP: '深度', ROUNDTABLE: '圓桌' };
const SOURCE_LABELS = {
  dot: '入口：Dot',
  gpt_chat: '入口：一般 GPT',
  action_compass: '入口：行動羅盤',
  scheduler: '入口：排程中心',
};

const isHistory = (t) => Boolean(t.done || ['COMPLETED', 'CANCELLED'].includes(t.status));
const canCancel = (t) => !['COMPLETED', 'CANCELLED', 'FAILED', 'EXPIRED'].includes(t.status) && !t.done;
const isPersonalTask = (t) => t.task_kind === 'personal' || t.owner === 'eric';
const isNoResendTask = (t) => NO_RESEND_TASK_IDS.includes(String(t?.task_id || ''));
const eid = (p = 'ac') => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

export function createTaskCenter(ctx) {
  const { h, $, acc, toast, openModal, closeModal, fmtTime, download, getFirestoreTasks, onRefreshAll, switchTab } = ctx;
  let accTasks = [];
  let schedules = [];
  let gptStatus = null;
  let filter = { tab: 'all', q: '' };

  function chip(text, tone = '') {
    return h('span', { class: `chip${tone ? ' ' + tone : ''}`, text });
  }

  async function loadTasks() {
    if (acc.getState().state !== 'connected') {
      accTasks = [];
      schedules = [];
      gptStatus = null;
      render();
      renderAccMigrationBanner();
      return [];
    }
    try {
      const [res, schRes, gptRes] = await Promise.all([
        acc.get('/v1/tasks?limit=120'),
        acc.get('/v1/schedules').catch(() => ({ schedules: [] })),
        acc.get('/v1/gpt/dispatcher').catch(() => null),
      ]);
      accTasks = Array.isArray(res.tasks) ? res.tasks : [];
      schedules = Array.isArray(schRes.schedules) ? schRes.schedules : [];
      gptStatus = gptRes;
    } catch (e) {
      toast(`載入統一任務失敗：${e.message}`);
    }
    render();
    renderAccMigrationBanner();
    return accTasks;
  }

  function renderFilterBar() {
    const bar = $('taskFilterBar');
    if (!bar) return;
    bar.replaceChildren();
    const manualCount = accTasks.filter((t) => !isHistory(t) && String(t.status).toUpperCase() === 'MANUAL_HANDOFF').length;
    const tabs = [
      ['all', '進行中'],
      ['personal', '個人 (Eric)'],
      ['ai', 'AI 任務'],
      ['multi_ai', '多 AI'],
      ['recurring', '定期'],
      ['manual_handoff', manualCount ? `人工交班 (${manualCount})` : '人工交班'],
      ['confirm', '待確認'],
      ['alert', '異常'],
      ['history', '已完成／取消'],
      ['schedules', `統一排程 (${schedules.length})`],
    ];
    for (const [id, label] of tabs) {
      bar.append(h('button', {
        type: 'button',
        class: `filter-pill${filter.tab === id ? ' active' : ''}`,
        text: label,
        onclick: () => { filter.tab = id; render(); },
      }));
    }
    const search = h('input', {
      class: 'field filter-search',
      type: 'search',
      placeholder: '搜尋任務 ID、標題、工作區或負責人…',
      value: filter.q,
    });
    search.addEventListener('input', () => { filter.q = search.value.trim().toLowerCase(); renderListOnly(); });
    bar.append(search);
  }

  function filteredTasks() {
    return accTasks.filter((t) => {
      if (filter.tab === 'history' ? !isHistory(t) : isHistory(t)) return false;
      if (filter.tab === 'personal' && t.task_kind !== 'personal' && t.owner !== 'eric') return false;
      if (filter.tab === 'ai' && t.task_kind !== 'ai') return false;
      if (filter.tab === 'multi_ai' && t.task_kind !== 'multi_ai') return false;
      if (filter.tab === 'recurring' && t.task_kind !== 'recurring') return false;
      if (filter.tab === 'manual_handoff' && String(t.status).toUpperCase() !== 'MANUAL_HANDOFF') return false;
      if (filter.tab === 'confirm' && t.status !== 'REVIEW' && t.status !== 'BLOCKED') return false;
      if (filter.tab === 'alert' && t.status !== 'FAILED' && t.status !== 'EXPIRED') return false;
      if (filter.q) {
        const hay = `${t.task_id} ${t.title} ${t.summary || ''} ${t.clean_body || ''} ${t.owner || ''} ${t.workspace_hint || ''} ${t.source_entry || ''} ${(t.recipients || []).join(' ')}`.toLowerCase();
        if (!hay.includes(filter.q)) return false;
      }
      return true;
    });
  }

  function render() {
    renderFilterBar();
    renderListOnly();
  }

  async function triggerOneClickManualHandoff(t) {
    let promptText = buildManualHandoffPrompt(t);
    let markedBackend = false;
    try {
      const res = await acc.post(`/v1/tasks/${encodeURIComponent(t.task_id)}/manual-handoff`, {
        event_id: eid('handoff'),
        reason: '使用者於行動羅盤啟動一鍵人工交班',
      });
      if (res?.prompt_text) promptText = res.prompt_text;
      markedBackend = true;
    } catch {
      // 相容尚未升級 V5.5 的舊版 Worker：退回既有 /handoff 端點或前端淨化正文
      try {
        const legacy = await acc.get(`/v1/tasks/${encodeURIComponent(t.task_id)}/handoff`);
        if (legacy?.prompt_text) {
          promptText = String(legacy.prompt_text).replace(/^\/talk\s+[a-zA-Z]+\s+/im, '');
        }
      } catch {
        // 使用前端 buildManualHandoffPrompt 結果
      }
    }
    try {
      await navigator.clipboard?.writeText(promptText);
      toast(markedBackend
        ? `已切換 MANUAL_HANDOFF 並複製交班正文（${t.task_id}，不含 /talk 與機密）`
        : `已複製人工交班正文（${t.task_id}，不含 /talk 與機密）`);
    } catch {
      toast('已產生人工交班正文，請於詳情視窗複製');
    }
    if (markedBackend) await onRefreshAll();
  }

  function renderListOnly() {
    const box = $('unifiedTaskList');
    if (!box) return;
    box.replaceChildren();
    if (acc.getState().state !== 'connected') {
      box.append(h('p', { class: 'skeleton', text: '目前尚未連上 ACC 後端；您仍可於下方「既有行動羅盤雲端待辦」檢視與編輯所有個人待辦。' }));
      const fold = $('firestoreTodoFold');
      if (fold) fold.open = true;
      return;
    }
    if (filter.tab === 'schedules') {
      renderSchedulesView(box);
      return;
    }
    const items = filteredTasks();
    if (!items.length) {
      box.append(h('p', { class: 'todo-empty', text: filter.tab === 'history' ? '目前沒有已完成或取消的任務。' : '目前沒有符合條件的任務。可在上方新增個人待辦或輸入 /talk g|m|ag|gk|gpt、/med、/med deep、/mt、/todo、/status、/schedule。' }));
      return;
    }
    for (const t of items) {
      const isDone = Boolean(t.done || t.status === 'COMPLETED');
      const st = normalizeTaskStatus(t);
      const cb = h('input', { type: 'checkbox', 'aria-label': `完成：${t.title}`, disabled: !isPersonalTask(t) || t.status === 'CANCELLED' });
      if (cb.disabled) cb.title = 'AI 任務透過成果審核完成；取消任務不可直接重新開啟';
      cb.checked = isDone;
      cb.addEventListener('change', async () => {
        try {
          await acc.patch(`/v1/tasks/${encodeURIComponent(t.task_id)}`, { done: cb.checked });
          toast(cb.checked ? `已完成 ${t.task_id}` : `已重新開啟 ${t.task_id}`);
          await onRefreshAll();
        } catch (e) {
          cb.checked = isDone;
          toast(`更新失敗：${e.message}`);
        }
      });

      const meta = h('div', { class: 'task-meta' },
        chip(t.priority || 'P2', t.priority === 'P0' ? 'rust' : t.priority === 'P1' ? 'gold' : ''),
        chip(KIND_LABELS[t.task_kind] || 'AI', t.task_kind === 'personal' ? 'gold' : 'blue'),
        t.workflow_mode && t.workflow_mode !== 'STANDARD' ? chip(MODE_LABELS[t.workflow_mode] || t.workflow_mode, 'lav') : null,
        chip(st.label, st.tone),
        !isPersonalTask(t) && st.evidenced ? chip('真實送達證據', 'sage') : null,
        chip(`負責：${t.owner || (t.recipients || []).join(', ') || '—'}`),
        t.workspace_hint ? chip(`工作區：${t.workspace_hint}`, 'lav') : null,
        t.source_entry && SOURCE_LABELS[t.source_entry] ? chip(SOURCE_LABELS[t.source_entry]) : null,
        isNoResendTask(t) ? chip('歷史保留・不重送', 'copper') : null,
        t.due_at ? chip(`截止 ${String(t.due_at).slice(0, 10)}`, 'copper') : null,
        t.meeting_id ? chip(t.meeting_id, 'lav') : null,
      );

      const actions = h('div', { class: 'task-actions' },
        h('button', { type: 'button', class: 'btn btn-xs', text: '詳情 / 成果', onclick: () => openTaskDetailModal(t.task_id) }),
      );
      if (!isPersonalTask(t) && !isDone && t.status !== 'CANCELLED') {
        actions.append(h('button', {
          type: 'button', class: 'btn btn-xs', text: '一鍵人工交班',
          onclick: () => triggerOneClickManualHandoff(t),
        }));
      }
      if (canCancel(t)) actions.append(h('button', {
        type: 'button', class: 'btn btn-xs btn-danger', text: '取消任務',
        onclick: () => confirmCancel(t),
      }));
      if (t.status === 'REVIEW') {
        actions.append(h('button', {
          type: 'button', class: 'btn btn-xs btn-sage', text: '核准成果',
          onclick: () => reviewQuick(t.task_id, 'approve'),
        }));
      }
      if ((t.status === 'FAILED' || t.status === 'EXPIRED' || t.status === 'MANUAL_HANDOFF') && !isNoResendTask(t)) {
        actions.append(h('button', {
          type: 'button', class: 'btn btn-xs btn-gold', text: '重試派工',
          onclick: async () => {
            await acc.post(`/v1/admin/tasks/${encodeURIComponent(t.task_id)}/retry`, { event_id: eid('retry') });
            toast(`已重新排入重試 ${t.task_id}`);
            await onRefreshAll();
          },
        }));
      }
      if (t.result_ref && /^https?:\/\//.test(t.result_ref)) {
        actions.append(h('a', { class: 'btn btn-xs', href: t.result_ref, target: '_blank', rel: 'noopener noreferrer', text: '檢視成果' }));
      }

      const card = h('article', { class: `task-card${isDone || t.status === 'CANCELLED' ? ' done' : ''}` },
        h('div', { class: 'task-top' },
          h('label', { class: 'check' }, cb, h('span', { html: '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.2 4L19 7"/></svg>' })),
          h('div', { class: 'task-main' },
            h('div', { class: 'task-title', text: t.title }),
            meta,
            st.warning ? h('div', { class: 'muted', style: 'font-size:12px;color:var(--copper);', text: st.warning }) : null,
            t.result_summary ? h('div', { class: 'muted', text: `成果摘要：${t.result_summary}` }) : null,
          ),
        ),
        actions,
      );
      box.append(card);
    }
  }

  function confirmCancel(t) {
    const body = h('div', { class: 'form-col' },
      h('p', { text: `確定取消「${t.title}」？` }),
      h('p', { class: 'muted', text: '取消後停止 ACC 後續派送並移入歷史紀錄；子任務也會取消。已執行的外部操作不會自動撤回。原始資料與稽核紀錄皆保留。' }),
    );
    const cancelBtn = h('button', {
      type: 'button', class: 'btn btn-danger', text: '確認取消',
      onclick: async () => {
        cancelBtn.disabled = true;
        try {
          await acc.post(`/v1/tasks/${encodeURIComponent(t.task_id)}/cancel`, { event_id: eid('cancel'), reason: '使用者於行動羅盤取消' });
          toast('已取消任務，保留於歷史紀錄');
          closeModal();
          await onRefreshAll();
        } catch (e) { toast(`取消失敗：${e.message}`); cancelBtn.disabled = false; }
      },
    });
    openModal('取消任務（保留紀錄）', body, h('div', { class: 'modal-foot' },
      h('button', { type: 'button', class: 'btn', text: '返回', onclick: closeModal }), cancelBtn));
  }

  async function reviewQuick(taskId, decision, notes = '') {
    try {
      await acc.post(`/v1/tasks/${encodeURIComponent(taskId)}/review`, { event_id: eid('rev'), decision, notes });
      toast(decision === 'approve' ? `已核准 ${taskId}` : `已退回 ${taskId}`);
      await onRefreshAll();
    } catch (e) { toast(`驗收失敗：${e.message}`); }
  }

  async function openTaskDetailModal(taskId) {
    try {
      const d = await acc.get(`/v1/tasks/${encodeURIComponent(taskId)}`);
      const t = d.task;
      const st = normalizeTaskStatus(t, d.recipients || []);
      const resultUrl = buildTaskResultUrl(t.task_id);

      const evidenceLines = [
        `狀態：${st.label}`,
        t.delivery_channel ? `通道：${t.delivery_channel}` : null,
        t.delivery_receipt_id ? `送達收據 ID：${t.delivery_receipt_id}` : null,
        t.delivered_at ? `真實送達時間：${fmtTime(Date.parse(t.delivered_at))}` : null,
        t.claimed_at ? `認領時間：${fmtTime(Date.parse(t.claimed_at))}` : null,
        t.acked_at ? `ACK 時間：${fmtTime(Date.parse(t.acked_at))}` : null,
        t.idempotency_key ? `冪等鍵：${t.idempotency_key}` : null,
        t.source_entry ? `發起入口：${t.source_entry}` : null,
        t.workspace_hint ? `預設工作區：${t.workspace_hint}` : null,
      ].filter(Boolean);

      const body = h('div', { class: 'form-col' },
        h('div', { class: 'task-meta' },
          chip(t.task_id, 'gold'),
          chip(st.label, st.tone),
          chip(t.priority),
          chip(MODE_LABELS[t.workflow_mode] || t.workflow_mode || 'STANDARD', 'lav'),
          chip(`負責：${t.owner || '—'}`),
          t.reviewer ? chip(`審核：${t.reviewer}`) : null,
          t.workspace_hint ? chip(`工作區：${t.workspace_hint}`, 'lav') : null,
          isNoResendTask(t) ? chip('歷史保留・禁止重送', 'copper') : null,
        ),
        st.warning ? h('div', { class: 'alert-banner warn', text: st.warning }) : null,
        h('div', { class: 'v55-evidence-box' },
          h('strong', { text: '送達證據與發起追蹤（V5.5 誠實狀態機）' }),
          h('div', { class: 'muted', style: 'font-size:12px;white-space:pre-line;', text: evidenceLines.join('\n') }),
          h('div', { class: 'task-actions', style: 'margin-top:6px;' },
            h('button', {
              type: 'button', class: 'btn btn-xs', text: '複製結果追蹤連結（供 GPT／Dot 查閱）',
              onclick: async () => {
                await navigator.clipboard?.writeText(resultUrl);
                toast(`已複製 ${t.task_id} 結果追蹤連結`);
              },
            }),
          ),
        ),
        (t.clean_body || t.summary) ? h('div', { class: 'code-pre', text: t.clean_body || t.summary }) : null,
        t.task_ref ? h('div', { class: 'rt-kv' }, h('strong', { text: '規格參照' }), t.task_ref) : null,
        t.result_ref ? h('div', { class: 'rt-kv' }, h('strong', { text: '成果連結' }), t.result_ref) : null,
        t.result_summary ? h('div', { class: 'rt-kv' }, h('strong', { text: '成果摘要' }), t.result_summary) : null,
        t.result_text ? h('div', { class: 'form-col' },
          h('strong', { text: '成果原文（可由發起入口完整查閱）' }),
          h('div', { class: 'code-pre', text: t.result_text }),
        ) : null,
      );

      // 收件人交接與失敗原因
      if (d.recipients?.length) {
        const recBox = h('div', { class: 'form-col' }, h('strong', { text: 'AI 交接與收件證據' }));
        for (const r of d.recipients) {
          const proofText = r.delivery_receipt_id
            ? `收據 ${r.delivery_receipt_id}`
            : (r.acked_at ? `ACK ${fmtTime(Date.parse(r.acked_at))}` : (r.claimed_at ? `認領 ${fmtTime(Date.parse(r.claimed_at))}` : '尚未收件'));
          recBox.append(h('div', { class: 'mini-row' },
            h('span', { text: `${r.agent_id}（${r.channel || 'poll'}）` }),
            h('span', {},
              chip(r.status, r.last_error ? 'rust' : (r.acked_at || r.delivery_receipt_id ? 'sage' : 'blue')),
              ' ',
              h('span', { class: 'muted', style: 'font-size:12px;', text: r.last_error || proofText }),
            ),
          ));
        }
        body.append(recBox);
      }

      // 編輯欄位（個人待辦或更新成果連結／摘要／原文／截止日）
      const titleIn = h('input', { class: 'field', value: t.title || '', maxLength: 200 });
      const summaryIn = h('textarea', { class: 'field', maxLength: 1000 });
      summaryIn.value = t.summary || '';
      const prioSel = h('select', { class: 'field' }, ...['P0', 'P1', 'P2', 'P3'].map((p) =>
        h('option', { value: p, selected: p === t.priority, text: p })));
      const ownerSel = h('select', { class: 'field', disabled: true },
        ...['eric', 'dot', 'chatgpt', 'gemini', 'muse', 'antigravity', 'grok'].map((a) =>
          h('option', { value: a, selected: (t.owner || '') === a, text: a === 'eric' ? 'Eric（本人）' : a })),
      );
      const dueIn = h('input', { class: 'field', type: 'date', value: t.due_at ? String(t.due_at).slice(0, 10) : '' });
      const resRefIn = h('input', { class: 'field', placeholder: 'GitHub / Google Drive / Notion 成果連結', value: t.result_ref || '' });
      const resSumIn = h('textarea', { class: 'field', placeholder: '回填或更新成果摘要…' });
      resSumIn.value = t.result_summary || '';

      body.append(
        h('label', { class: 'form-label', text: '任務標題' }, titleIn),
        h('label', { class: 'form-label', text: '任務摘要' }, summaryIn),
        h('label', { class: 'form-label', text: '優先級' }, prioSel),
        h('div', { class: 'form-row-2' },
          h('label', { class: 'form-label', text: '負責人（建立時指定）' }, ownerSel),
          h('label', { class: 'form-label', text: '截止日期' }, dueIn),
        ),
        h('label', { class: 'form-label', text: '成果連結 (result_ref)' }, resRefIn),
        h('label', { class: 'form-label', text: '成果摘要' }, resSumIn),
      );

      if (d.events?.length) {
        body.append(h('div', { class: 'code-pre', text: d.events.slice(0, 12).map((e) => `${fmtTime(Date.parse(e.created_at))}  ${e.event}  (${e.actor})`).join('\n') }));
      }

      const foot = h('div', { class: 'modal-foot' },
        h('button', {
          type: 'button', class: 'btn btn-xs', text: '一鍵人工交班（複製正文）',
          onclick: () => triggerOneClickManualHandoff(t),
        }),
        t.status === 'REVIEW' ? h('button', {
          type: 'button', class: 'btn btn-xs btn-sage', text: '核准完成',
          onclick: async () => { await reviewQuick(taskId, 'approve'); closeModal(); },
        }) : null,
        t.status === 'REVIEW' ? h('button', {
          type: 'button', class: 'btn btn-xs btn-danger', text: '退回重作',
          onclick: async () => { await reviewQuick(taskId, 'reject', '請補強證據或內容'); closeModal(); },
        }) : null,
        canCancel(t) ? h('button', {
          type: 'button', class: 'btn btn-xs', text: t.paused ? '恢復' : '暫停',
          onclick: async () => {
            await acc.post(`/v1/admin/tasks/${encodeURIComponent(taskId)}/${t.paused ? 'resume' : 'pause'}`, {});
            toast(t.paused ? '已恢復任務' : '已暫停任務');
            closeModal(); await onRefreshAll();
          },
        }) : null,
        canCancel(t) ? h('button', {
          type: 'button', class: 'btn btn-xs btn-danger', text: '取消任務',
          onclick: () => confirmCancel(t),
        }) : null,
        h('button', {
          type: 'button', class: 'btn btn-xs btn-gold', text: '儲存更新',
          onclick: async () => {
            try {
              if (!titleIn.value.trim()) return toast('請填寫任務標題');
              await acc.patch(`/v1/tasks/${encodeURIComponent(taskId)}`, {
                title: titleIn.value.trim(),
                summary: summaryIn.value.trim(),
                priority: prioSel.value,
                due_at: dueIn.value ? `${dueIn.value}T23:59:00+08:00` : null,
                result_ref: resRefIn.value.trim() || null,
                result_summary: resSumIn.value.trim() || null,
              });
              toast('已儲存任務變更');
              closeModal(); await onRefreshAll();
            } catch (e) { toast(`儲存失敗：${e.message}`); }
          },
        }),
      );
      openModal(`${t.task_id} — ${t.title}`, body, foot);
    } catch (e) { toast(`讀取詳情失敗：${e.message}`); }
  }

  /** 處理快速輸入列（支援個人待辦與 /talk g|m|ag|gk|gpt、/med、/med deep、/meeting=/mt、/todo、/status、/schedule） */
  async function handleQuickSubmit(rawText, owner, priority) {
    const text = String(rawText || '').trim();
    if (!text) return false;
    if (acc.getState().state !== 'connected') return false; // 交回原 Firestore 待辦作為離線備援

    if (text.startsWith('/')) {
      const parsed = parseAccCommand(text);
      if (!parsed?.ok) {
        toast(parsed?.error || '指令格式不正確');
        return true;
      }
      if (parsed.kind === 'schedule' && (!parsed.clean_body || /^list$/i.test(parsed.clean_body))) {
        filter.tab = 'schedules';
        render();
        toast('已切換至統一排程中心');
        return true;
      }
      if (parsed.kind === 'status' && parsed.task_id) {
        await openTaskDetailModal(parsed.task_id);
        return true;
      }

      const payload = {
        command: parsed.compat_command,
        canonical_command: parsed.canonical_command || text,
        command_kind: parsed.kind,
        clean_body: parsed.clean_body,
        target_agent: parsed.target_agent || undefined,
        workspace_hint: parsed.workspace_hint || undefined,
        workflow_mode: parsed.workflow_mode || undefined,
        source_entry: 'action_compass',
        idempotency_key: makeIdempotencyKey('cmd', text),
        event_id: eid('cmd'),
      };
      const res = await acc.post('/v1/commands/execute', payload);
      if (res.command === 'status') {
        toast(`目前任務 ${res.tasks?.length || 0} 筆、圓桌會議 ${res.meetings?.length || 0} 場`);
      } else if (res.meeting_id) {
        toast(`已建立圓桌會議 ${res.meeting_id}`);
        switchTab('roundtable');
      } else if (res.schedule_id) {
        toast(`已處理排程 ${res.schedule_id}`);
        filter.tab = 'schedules';
      } else {
        const wsNote = parsed.workspace_hint ? `（預設工作區 ${parsed.workspace_hint}）` : '';
        toast(`已建立 ${res.task_id}${wsNote}｜正文已去除指令前綴`);
      }
      await onRefreshAll();
      return true;
    }

    const isPersonal = owner === 'eric';
    const workspaceHint = owner === 'gemini' ? 'Neon' : null;
    const created = await acc.post('/v1/tasks', {
      event_id: eid('quick'),
      idempotency_key: makeIdempotencyKey('task', `${owner}:${text}`),
      title: text,
      clean_body: text,
      task_kind: isPersonal ? 'personal' : 'ai',
      owner,
      to: isPersonal ? ['eric'] : [owner],
      workspace_hint: workspaceHint,
      source_entry: 'action_compass',
      priority,
      requires_review: !isPersonal,
      project_id: 'personal-assistant',
    });
    toast(`已新增 ${created.task_id}${isPersonal ? '（個人待辦）' : ` → ${created.signal?.to?.join(', ') || owner}`}`);
    await onRefreshAll();
    return true;
  }

  function openAdvancedCreateModal() {
    if (acc.getState().state !== 'connected') {
      toast('ACC 尚未連線，請先確認登入狀態');
      return;
    }
    const titleIn = h('input', { class: 'field', placeholder: '任務標題（嚴禁輸入病人個資）' });
    const kindSel = h('select', { class: 'field' },
      h('option', { value: 'personal', text: '個人待辦（Eric 本人負責）' }),
      h('option', { value: 'ai', text: '單一 AI 任務（STANDARD）' }),
      h('option', { value: 'multi_ai', text: '多 AI 深度協作（DEEP，平行研究後統整）' }),
      h('option', { value: 'recurring', text: '定期任務紀錄' }),
    );
    const ownerSel = h('select', { class: 'field' },
      h('option', { value: 'eric', text: 'Eric（本人）' }),
      h('option', { value: 'auto', text: 'auto（規則自動分派）' }),
      h('option', { value: 'dot', text: 'Dot' }),
      h('option', { value: 'chatgpt', text: 'GPT（審核／整合／Notion）' }),
      h('option', { value: 'gemini', text: 'Gemini（預設工作區 Neon）' }),
      h('option', { value: 'muse', text: 'Muse（部署／社群／瀏覽器）' }),
      h('option', { value: 'antigravity', text: 'Antigravity（程式／部署）' }),
      h('option', { value: 'grok', text: 'Grok（X 情報／自動備援）' }),
      h('option', { value: 'gemini,muse', text: '平行：Gemini (Neon) + Muse' }),
      h('option', { value: 'gemini,chatgpt', text: '醫學 /med：Gemini (Neon) 初稿 → GPT 審核' }),
    );
    const prioSel = h('select', { class: 'field' },
      h('option', { value: 'P2', text: 'P2 一般' }),
      h('option', { value: 'P1', text: 'P1 高' }),
      h('option', { value: 'P0', text: 'P0 緊急' }),
      h('option', { value: 'P3', text: 'P3 背景' }),
    );
    const dueIn = h('input', { class: 'field', type: 'date' });
    const refIn = h('input', { class: 'field', placeholder: '規格或原始檔參照（GitHub / Google Drive 連結）' });
    const sumIn = h('textarea', { class: 'field', placeholder: '簡要背景與驗收重點（正文將去除 /talk 前綴）…' });
    const gateCb = h('input', { type: 'checkbox' });

    const body = h('div', { class: 'form-col' },
      h('label', { class: 'form-label', text: '任務標題 *' }, titleIn),
      h('div', { class: 'form-row-2' },
        h('label', { class: 'form-label', text: '任務類型' }, kindSel),
        h('label', { class: 'form-label', text: '負責人 / 參與 Agent' }, ownerSel),
      ),
      h('div', { class: 'form-row-2' },
        h('label', { class: 'form-label', text: '優先程度' }, prioSel),
        h('label', { class: 'form-label', text: '截止日期' }, dueIn),
      ),
      h('label', { class: 'form-label', text: '文件參照 (task_ref)' }, refIn),
      h('label', { class: 'form-label', text: '任務摘要' }, sumIn),
      h('label', { class: 'check-chip' }, gateCb, h('span', { text: '高風險操作需本人核准後才執行（正式發布／刪除／費用）' })),
    );

    const foot = h('div', { class: 'modal-foot' },
      h('button', { type: 'button', class: 'btn', text: '取消', onclick: closeModal }),
      h('button', {
        type: 'button', class: 'btn btn-gold', text: '建立任務',
        onclick: async () => {
          const title = titleIn.value.trim();
          if (!title) return toast('請填寫任務標題');
          const kind = kindSel.value;
          const rawOwner = ownerSel.value;
          const isMedPair = rawOwner === 'gemini,chatgpt';
          const to = isMedPair ? ['gemini'] : rawOwner.split(',');
          const isPersonal = kind === 'personal' || (to.length === 1 && to[0] === 'eric');
          const cleanBody = (sumIn.value.trim() || title).replace(/^\/talk\s+[a-zA-Z]+\s+/i, '').trim();
          const workspaceHint = to.includes('gemini') ? 'Neon' : null;
          try {
            const res = await acc.post('/v1/tasks', {
              event_id: eid('adv'),
              idempotency_key: makeIdempotencyKey('adv', `${rawOwner}:${title}`),
              title,
              clean_body: cleanBody,
              task_kind: isPersonal ? 'personal' : kind,
              workflow_mode: kind === 'multi_ai' && to.length > 1 ? 'DEEP' : 'STANDARD',
              owner: isPersonal ? 'eric' : to[0],
              to: isPersonal ? ['eric'] : to,
              workspace_hint: workspaceHint,
              source_entry: 'action_compass',
              assignment: to.length > 1 ? 'each' : 'single',
              reviewer: isMedPair ? 'chatgpt' : (isPersonal ? null : undefined),
              requires_review: !isPersonal,
              priority: prioSel.value,
              due_at: dueIn.value ? `${dueIn.value}T23:59:00+08:00` : null,
              task_ref: refIn.value.trim() || null,
              summary: sumIn.value.trim() || null,
              requires_human_approval: gateCb.checked,
            });
            toast(`已建立 ${res.task_id}`);
            closeModal(); await onRefreshAll();
          } catch (e) { toast(`建立失敗：${e.message}`); }
        },
      }),
    );
    openModal('進階建立統一任務', body, foot);
  }

  /** 安全遷移精靈：將既有 Firestore 個人待辦「先備份 → Dry-run 核對數量 → 冪等遷移至 ACC」，絕不刪除 Firestore 原檔 */
  async function renderAccMigrationBanner() {
    const box = $('accMigrateBox');
    if (!box) return;
    const fsTasks = getFirestoreTasks();
    if (acc.getState().state !== 'connected' || !fsTasks.length) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    const migratedTitles = new Set(accTasks.filter((t) => t.legacy_source === 'firestore-action-compass').map((t) => t.title.trim().toLowerCase()));
    const migratedIds = new Set(accTasks.filter((t) => t.legacy_source === 'firestore-action-compass').map((t) => t.legacy_id));
    const pending = fsTasks.filter((t) => !migratedIds.has(t.id) && !migratedTitles.has(String(t.text || '').trim().toLowerCase()));

    const foldSummary = $('firestoreTodoSummary');
    if (foldSummary) foldSummary.textContent = `既有行動羅盤雲端待辦（Firestore 原始備份：${fsTasks.length} 筆，未刪除）`;

    if (!pending.length) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }

    box.hidden = false;
    box.replaceChildren(
      h('h3', { text: `發現 ${pending.length} 筆既有行動羅盤個人待辦尚未整合至統一任務中心（共 ${fsTasks.length} 筆）` }),
      h('p', { text: '遷移採三步驟安全保護：1) 保留 Firestore 原始待辦不刪除  2) ACC 先存完整備份並以唯一 ID 防重複  3) 自動核對遷移前後數量。' }),
      h('div', { class: 'row' },
        h('button', {
          type: 'button', class: 'btn btn-xs', text: '1. 下載原始備份 JSON',
          onclick: () => download(`action-compass-firestore-backup-${new Date().toISOString().slice(0, 10)}.json`, { exportedAt: new Date().toISOString(), count: fsTasks.length, items: fsTasks }),
        }),
        h('button', {
          type: 'button', class: 'btn btn-xs', text: '2. 測試遷移（核對數量）',
          onclick: async () => {
            const dry = await acc.post('/v1/admin/migrate/todos', {
              source: 'firestore-action-compass',
              dry_run: true,
              items: fsTasks.map((t) => ({ id: t.id, text: t.text, done: !!t.done, order: t.order })),
            });
            toast(`試算通過：來源 ${dry.source_count} 筆 → 預計匯入 ${dry.would_import} 筆、略過重複 ${dry.would_skip} 筆`);
          },
        }),
        h('button', {
          type: 'button', class: 'btn btn-xs btn-gold', text: `3. 備份並遷移 ${pending.length} 筆`,
          onclick: async () => {
            const r = await acc.post('/v1/admin/migrate/todos', {
              source: 'firestore-action-compass',
              items: fsTasks.map((t) => ({ id: t.id, text: t.text, done: !!t.done, order: t.order })),
            });
            toast(`遷移完成並已備份 (${r.backup_id})：匯入 ${r.imported_count} 筆、略過 ${r.skipped_count} 筆（合計 ${r.total_migrated_in_acc} 筆核對無遺漏）`);
            await onRefreshAll();
          },
        }),
      ),
    );
  }

  function renderSchedulesView(box) {
    box.append(h('div', { class: 'mini-card-head' },
      h('strong', { style: 'color:#EFE7D3;', text: 'Central Scheduler 統一排程（Asia/Taipei・共用 ACC 單一 Cron・GPT/Dot 共用，不新增 GPT 排程名額）' }),
      h('div', { class: 'task-actions' },
        h('button', { type: 'button', class: 'btn btn-xs btn-gold', text: '+ 新增排程', onclick: openCreateScheduleModal }),
        h('button', {
          type: 'button', class: 'btn btn-xs', text: '立即巡檢到期排程',
          onclick: async () => {
            const r = await acc.post('/v1/schedules/tick', {});
            toast(`巡檢完成：觸發 ${r.result?.fired?.length || 0} 筆`);
            await onRefreshAll();
          },
        }),
      ),
    ));

    if (gptStatus) {
      const chMap = { gmail_trigger: 'Gmail 事件觸發', github_pr_trigger: 'GitHub PR 觸發', poll_fallback: '輪詢／人工備援（待授權）' };
      box.append(h('div', { class: 'alert-banner warn' },
        h('span', { text: `GPT 通用任務執行器（共用既有 1 個 ChatGPT Plus 名額，零付費 API）：目前通道 ${chMap[gptStatus.active_channel] || gptStatus.active_channel}｜主旨前綴 ${gptStatus.subject_prefix}｜佇列紀錄 ${gptStatus.outbox?.length || 0} 筆` }),
        h('button', {
          type: 'button', class: 'btn btn-xs', text: '批次送出待派 GPT 訊號',
          onclick: async () => {
            const r = await acc.post('/v1/gpt/dispatch', {});
            toast(`GPT 通用執行器：${r.status}（${r.count || 0} 筆，通道 ${r.channel || '—'}）`);
            await loadTasks();
          },
        }),
      ));
    }

    if (!schedules.length) {
      box.append(h('p', { class: 'todo-empty', text: '尚無排程。' }));
      return;
    }
    for (const s of schedules) {
      const card = h('article', { class: 'task-card' },
        h('div', { class: 'mini-card-head' },
          h('strong', { text: s.name }),
          chip(s.paused ? '已暫停（保護既有排程）' : (s.enabled ? '啟用中' : '已停用'), s.paused ? 'copper' : 'sage'),
        ),
        s.description ? h('div', { class: 'muted', style: 'font-size:13px;', text: s.description }) : null,
        h('div', { class: 'task-meta' },
          chip(s.schedule_id, 'gold'),
          chip(`${s.kind} · ${s.timezone}`, 'blue'),
          chip(`對象：${s.target_agent}`),
          chip(`範本：${s.workflow_template}`, 'lav'),
          chip(`併發上限 ${s.max_concurrency} · 最小間隔 ${s.min_interval_minutes}m`),
          s.next_run_at ? chip(`下次：${fmtTime(Date.parse(s.next_run_at))}`) : null,
          chip(`已執行 ${s.run_count} 次`),
        ),
        h('div', { class: 'task-actions' },
          h('button', {
            type: 'button', class: `btn btn-xs ${s.paused ? 'btn-sage' : ''}`, text: s.paused ? '啟用／恢復' : '暫停',
            onclick: async () => {
              await acc.post(`/v1/schedules/${encodeURIComponent(s.schedule_id)}/${s.paused ? 'resume' : 'pause'}`, {});
              toast(s.paused ? `已啟用排程 ${s.schedule_id}` : `已暫停排程 ${s.schedule_id}`);
              await loadTasks();
            },
          }),
          h('button', {
            type: 'button', class: 'btn btn-xs btn-gold', text: '立即試跑一次',
            onclick: async () => {
              const r = await acc.post(`/v1/schedules/${encodeURIComponent(s.schedule_id)}/run`, {});
              toast(r.task_id ? `已觸發排程並建立 ${r.task_id}` : `結果：${r.status}`);
              await onRefreshAll();
            },
          }),
        ),
      );
      box.append(card);
    }
  }

  function openCreateScheduleModal() {
    const nameIn = h('input', { class: 'field', placeholder: '例如：每週一 09:00 產業掃描' });
    const descIn = h('textarea', { class: 'field', placeholder: '任務內容說明（嚴禁放入醫療個資）' });
    const kindSel = h('select', { class: 'field' },
      h('option', { value: 'daily', text: '每日 (daily)' }),
      h('option', { value: 'weekly', text: '每週 (weekly)' }),
      h('option', { value: 'monthly', text: '每月 (monthly)' }),
      h('option', { value: 'once', text: '一次性 (once)' }),
      h('option', { value: 'event', text: '事件觸發 (event)' }),
    );
    const agentSel = h('select', { class: 'field' },
      ...['muse', 'gemini', 'chatgpt', 'antigravity', 'dot', 'grok'].map((a) => h('option', { value: a, text: a })),
    );
    const hourIn = h('input', { class: 'field', type: 'number', min: '0', max: '23', value: '9' });
    const minIn = h('input', { class: 'field', type: 'number', min: '0', max: '59', value: '0' });
    const dayIn = h('input', { class: 'field', type: 'number', min: '1', max: '28', value: '5', placeholder: '每週(0-6) 或 每月(1-28)' });
    const intIn = h('input', { class: 'field', type: 'number', min: '15', value: '240' });

    openModal('新增統一排程（Asia/Taipei）',
      h('div', { class: 'form-col' },
        h('label', { class: 'form-label', text: '排程名稱 *' }, nameIn),
        h('div', { class: 'form-row-2' },
          h('label', { class: 'form-label', text: '排程類型' }, kindSel),
          h('label', { class: 'form-label', text: '目標 Agent' }, agentSel),
        ),
        h('div', { class: 'form-row-2' },
          h('label', { class: 'form-label', text: '小時 (0-23, 台北時間)' }, hourIn),
          h('label', { class: 'form-label', text: '分鐘 (0-59)' }, minIn),
        ),
        h('div', { class: 'form-row-2' },
          h('label', { class: 'form-label', text: '星期 (0-6) 或 日期 (1-28)' }, dayIn),
          h('label', { class: 'form-label', text: '最小間隔分鐘（節省額度）' }, intIn),
        ),
        h('label', { class: 'form-label', text: '說明' }, descIn),
      ),
      h('div', { class: 'modal-foot' },
        h('button', { type: 'button', class: 'btn', text: '取消', onclick: closeModal }),
        h('button', {
          type: 'button', class: 'btn btn-gold', text: '建立排程',
          onclick: async () => {
            if (!nameIn.value.trim()) return toast('請填寫排程名稱');
            const kind = kindSel.value;
            const spec = { hour: Number(hourIn.value), minute: Number(minIn.value) };
            if (kind === 'weekly') spec.day_of_week = Number(dayIn.value) % 7;
            if (kind === 'monthly') spec.day_of_month = Math.min(Math.max(Number(dayIn.value), 1), 28);
            if (kind === 'once') spec.run_at = new Date(Date.now() + 3600_000).toISOString();
            try {
              const r = await acc.post('/v1/schedules', {
                name: nameIn.value.trim(),
                description: descIn.value.trim() || null,
                kind,
                schedule_spec: spec,
                target_agent: agentSel.value,
                min_interval_minutes: Number(intIn.value) || 240,
              });
              toast(`已建立排程 ${r.schedule_id}`);
              closeModal();
              await loadTasks();
            } catch (e) { toast(`建立失敗：${e.message}`); }
          },
        }),
      ));
  }

  return {
    loadTasks,
    render,
    renderAccMigrationBanner,
    getTasks: () => accTasks,
    handleQuickSubmit,
    openAdvancedCreateModal,
    openTaskDetailModal,
    setFilterTab: (tab) => { filter.tab = tab; render(); },
  };
}
