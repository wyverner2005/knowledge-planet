// 行動羅盤 V5 — AI 圓桌會議 V1 介面模組
// 支援建立會議、第 1 輪獨立盲研、第 2 輪交叉審查、選擇性人工確認第 3 輪、10 大欄位最終報告、
// 單一 Agent 失敗獨立重試（保留已完成研究）、暫停/恢復/取消、一鍵人工交班單與 Markdown 匯出。

const RT_STATUS = {
  ROUND_1: ['第 1 輪：獨立研究', 'blue'],
  ROUND_2: ['第 2 輪：交叉審查', 'lav'],
  AWAITING_R3_CONFIRM: ['待確認第 3 輪', 'gold'],
  ROUND_3: ['第 3 輪：追加研究', 'copper'],
  SYNTHESIZING: ['待產出最終報告', 'gold'],
  COMPLETED: ['已完成', 'sage'],
  CANCELLED: ['已取消', ''],
};
const SUB_STATUS = {
  PENDING: ['等待提交', 'gold'],
  SUBMITTED: ['已提交', 'sage'],
  TIMEOUT: ['逾時（保留他方成果）', 'rust'],
  FAILED: ['失敗（保留他方成果）', 'rust'],
  SKIPPED: ['已略過', ''],
};

const eid = (p = 'rt') => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

export function createRoundtableUI(ctx) {
  const { h, $, acc, toast, openModal, closeModal, fmtTime, onRefreshAll } = ctx;
  let meetings = [];
  let selectedId = null;

  const chip = (text, tone = '') => h('span', { class: `chip${tone ? ' ' + tone : ''}`, text });

  async function loadMeetings() {
    if (acc.getState().state !== 'connected') {
      meetings = [];
      render();
      return [];
    }
    try {
      const res = await acc.get('/v1/meetings?limit=30');
      meetings = Array.isArray(res.meetings) ? res.meetings : [];
    } catch (e) {
      toast(`載入圓桌會議失敗：${e.message}`);
    }
    if (selectedId) await renderDetail(selectedId);
    else render();
    return meetings;
  }

  function render() {
    const root = $('roundtableRoot');
    if (!root) return;
    root.replaceChildren();
    if (acc.getState().state !== 'connected') {
      root.append(h('p', { class: 'skeleton', text: '連接 AI Command Center 後即可建立與管理 AI 圓桌會議。' }));
      return;
    }
    if (!meetings.length) {
      root.append(h('p', { class: 'todo-empty', text: '尚無圓桌會議。點擊右上角「+ 建立圓桌會議」，或在任務中心直接輸入 /mt 主題（也支援 /meeting）。' }));
      return;
    }
    const list = h('div', { class: 'rt-list' });
    for (const m of meetings) {
      const [stText, stTone] = RT_STATUS[m.status] || [m.status, ''];
      const prog = m.round_progress || { submitted: 0, total: m.participants.length, failed: 0 };
      list.append(h('article', { class: 'rt-card', onclick: () => openMeeting(m.meeting_id) },
        h('div', { class: 'mini-card-head' },
          h('strong', { text: m.topic }),
          chip(m.paused ? '已暫停' : stText, m.paused ? 'copper' : stTone),
        ),
        h('div', { class: 'task-meta' },
          chip(m.meeting_id, 'gold'),
          chip(`第 ${m.current_round}/${m.max_rounds} 輪`),
          chip(`參與：${m.participants.join(' · ')}`),
          chip(`本輪進度 ${prog.submitted}/${prog.total}`, prog.failed ? 'rust' : 'sage'),
          m.workflow_tag?.startsWith('med') ? chip('醫學證據模式', 'lav') : null,
          h('span', { class: 'muted', text: fmtTime(Date.parse(m.updated_at)) }),
        ),
      ));
    }
    root.append(list);
  }

  async function openMeeting(meetingId) {
    selectedId = meetingId;
    await renderDetail(meetingId);
  }

  async function renderDetail(meetingId) {
    const root = $('roundtableRoot');
    if (!root) return;
    root.replaceChildren(h('p', { class: 'skeleton', text: `載入會議 ${meetingId}…` }));
    let d;
    try {
      d = await acc.get(`/v1/meetings/${encodeURIComponent(meetingId)}`);
    } catch (e) {
      toast(`無法讀取會議：${e.message}`);
      selectedId = null;
      render();
      return;
    }
    const m = d.meeting;
    const subs = d.submissions || [];
    const usage = d.usage || [];
    const [stText, stTone] = RT_STATUS[m.status] || [m.status, ''];

    root.replaceChildren();
    const wrap = h('div', { class: 'rt-detail' });

    // 頂部控制列與會議資訊
    const ctrlRow = h('div', { class: 'task-actions' },
      h('button', { type: 'button', class: 'btn btn-xs', text: '← 返回列表', onclick: () => { selectedId = null; render(); } }),
      !['COMPLETED', 'CANCELLED'].includes(m.status) ? h('button', {
        type: 'button', class: 'btn btn-xs', text: m.paused ? '恢復會議' : '暫停會議',
        onclick: async () => {
          await acc.post(`/v1/meetings/${encodeURIComponent(meetingId)}/${m.paused ? 'resume' : 'pause'}`, {});
          toast(m.paused ? '會議已恢復' : '會議已暫停');
          await renderDetail(meetingId);
        },
      }) : null,
      m.status === 'ROUND_1' ? h('button', {
        type: 'button', class: 'btn btn-xs btn-gold', text: '進入第 2 輪交叉審查',
        onclick: async () => {
          await acc.post(`/v1/meetings/${encodeURIComponent(meetingId)}/advance`, {});
          toast('已進入第 2 輪交叉審查（已保留第 1 輪所有成果）');
          await renderDetail(meetingId);
        },
      }) : null,
      (m.status === 'ROUND_2' || m.status === 'SYNTHESIZING') ? h('button', {
        type: 'button', class: 'btn btn-xs', text: '建議追加第 3 輪',
        onclick: () => openRequestR3Modal(meetingId),
      }) : null,
      !['COMPLETED', 'CANCELLED'].includes(m.status) ? h('button', {
        type: 'button', class: 'btn btn-xs btn-sage', text: '填寫 / 產出最終報告',
        onclick: () => openFinalReportModal(m, subs),
      }) : null,
      h('button', {
        type: 'button', class: 'btn btn-xs', text: '匯出 Markdown',
        onclick: async () => {
          const exp = await acc.get(`/v1/meetings/${encodeURIComponent(meetingId)}/export`);
          const blob = new Blob([exp.markdown], { type: 'text/markdown;charset=utf-8' });
          const a = h('a', { href: URL.createObjectURL(blob), download: `${meetingId}.md` });
          document.body.append(a); a.click(); a.remove();
          toast('已匯出會議 Markdown 報告');
        },
      }),
      h('button', {
        type: 'button', class: 'btn btn-xs', text: '設定歸檔連結',
        onclick: () => openArchiveModal(m),
      }),
      !['COMPLETED', 'CANCELLED'].includes(m.status) ? h('button', {
        type: 'button', class: 'btn btn-xs btn-danger', text: '取消會議',
        onclick: async () => {
          await acc.post(`/v1/meetings/${encodeURIComponent(meetingId)}/cancel`, { reason: 'Cancelled by user' });
          toast('會議已取消');
          await onRefreshAll();
        },
      }) : null,
    );

    const headCard = h('div', { class: 'rt-header-card' },
      ctrlRow,
      h('h3', { style: 'margin:4px 0 0;font-family:var(--serif);color:#F2E4C3;font-size:20px;', text: m.topic }),
      h('div', { class: 'task-meta' },
        chip(m.meeting_id, 'gold'),
        chip(m.paused ? '已暫停' : stText, m.paused ? 'copper' : stTone),
        chip(`第 ${m.current_round}/${m.max_rounds} 輪`),
        chip(`主持：${m.moderator}`),
        chip(`最終審核：${m.reviewer}`),
        m.workflow_tag?.startsWith('med') ? chip('醫學證據規範（保留原始版本與等級）', 'lav') : null,
      ),
      m.background ? h('div', { class: 'rt-kv' }, h('strong', { text: '背景' }), m.background) : null,
      m.core_questions?.length ? h('div', { class: 'rt-kv' }, h('strong', { text: '核心問題' }), m.core_questions.join(' ／ ')) : null,
      m.expected_output ? h('div', { class: 'rt-kv' }, h('strong', { text: '預期產出' }), m.expected_output) : null,
      m.archive_ref ? h('div', { class: 'rt-kv' }, h('strong', { text: '歸檔連結' }),
        /^https?:\/\//.test(m.archive_ref) ? h('a', { href: m.archive_ref, target: '_blank', rel: 'noopener noreferrer', text: m.archive_ref }) : m.archive_ref) : null,
    );
    wrap.append(headCard);

    // 選擇性第 3 輪人工確認橫幅
    if (m.status === 'AWAITING_R3_CONFIRM') {
      wrap.append(h('div', { class: 'alert-banner warn' },
        h('span', { text: `主持人建議追加第 3 輪補充研究：${m.round3_reason || '重要分歧待釐清'}（預設僅 2 輪，需本人確認才執行）` }),
        h('div', { class: 'task-actions' },
          h('button', {
            type: 'button', class: 'btn btn-xs btn-gold', text: '確認啟動第 3 輪',
            onclick: async () => {
              await acc.post(`/v1/meetings/${encodeURIComponent(meetingId)}/confirm-round3`, { approve: true });
              toast('已核准啟動第 3 輪');
              await renderDetail(meetingId);
            },
          }),
          h('button', {
            type: 'button', class: 'btn btn-xs', text: '不追加，直接統整報告',
            onclick: async () => {
              await acc.post(`/v1/meetings/${encodeURIComponent(meetingId)}/confirm-round3`, { approve: false });
              toast('已轉入最終報告統整');
              await renderDetail(meetingId);
            },
          }),
        ),
      ));
    }

    // 參與成員當輪狀態卡片（獨立容錯重試＋一鍵複製人工交班＋手動回填）
    const partGrid = h('div', { class: 'rt-participants' });
    for (const aid of m.participants) {
      const sub = subs.find((s) => s.round === m.current_round && s.agent_id === aid);
      const st = sub?.status || 'PENDING';
      const [sLabel, sTone] = SUB_STATUS[st] || [st, ''];
      const u = usage.find((x) => x.agent_id === aid);
      const pCard = h('div', { class: 'rt-part-card' },
        h('div', { class: 'mini-card-head' }, h('strong', { text: aid }), chip(sLabel, sTone)),
        sub?.error ? h('div', { class: 'muted', text: `原因：${sub.error}` }) : null,
        u ? h('div', { class: 'muted', style: 'font-size:12px;', text: `呼叫 ${u.calls} 次 · 失敗 ${u.failures} 次 · ${(u.total_duration_ms / 1000).toFixed(1)}s` }) : null,
        h('div', { class: 'task-actions' },
          !['COMPLETED', 'CANCELLED'].includes(m.status) ? h('button', {
            type: 'button', class: 'btn btn-xs', text: '複製交班單',
            onclick: async () => {
              const p = await acc.get(`/v1/meetings/${encodeURIComponent(meetingId)}/handoff/${aid}`);
              await navigator.clipboard?.writeText(p.prompt_text);
              toast(`已複製 ${aid} 第 ${m.current_round} 輪交班提示詞`);
            },
          }) : null,
          !['COMPLETED', 'CANCELLED'].includes(m.status) && st !== 'SUBMITTED' ? h('button', {
            type: 'button', class: 'btn btn-xs btn-gold', text: '回填結果',
            onclick: () => openSubmissionModal(m, aid),
          }) : null,
          (st === 'FAILED' || st === 'TIMEOUT') ? h('button', {
            type: 'button', class: 'btn btn-xs btn-sage', text: '僅重試此員',
            onclick: async () => {
              await acc.post(`/v1/meetings/${encodeURIComponent(meetingId)}/participants/${aid}/retry`, { round: m.current_round });
              toast(`已獨立重試 ${aid}（他方成果完好保留）`);
              await renderDetail(meetingId);
            },
          }) : null,
          (st === 'PENDING' || st === 'FAILED' || st === 'TIMEOUT') && !['COMPLETED', 'CANCELLED'].includes(m.status) ? h('button', {
            type: 'button', class: 'btn btn-xs', text: '略過',
            onclick: async () => {
              await acc.post(`/v1/meetings/${encodeURIComponent(meetingId)}/participants/${aid}/skip`, { round: m.current_round });
              toast(`已略過 ${aid}`);
              await renderDetail(meetingId);
            },
          }) : null,
        ),
      );
      partGrid.append(pCard);
    }
    wrap.append(h('h4', { class: 'section-subhead', text: `參與成員狀態（第 ${m.current_round} 輪）` }), partGrid);

    // 最終會議報告（若已完成）
    if (m.final_report) {
      const r = m.final_report;
      const listLine = (label, arr) => h('div', { class: 'rt-kv' }, h('strong', { text: label }), (arr && arr.length) ? arr.join('；') : '—');
      wrap.append(h('section', { class: 'rt-report' },
        h('h4', { style: 'margin:0;font-family:var(--serif);color:#F2E4C3;font-size:18px;', text: '最終會議報告（不強制共識・以證據為本）' }),
        h('div', { class: 'rt-kv' }, h('strong', { text: '執行摘要' }), r.executive_summary),
        listLine('重要發現', r.key_findings),
        listLine('已形成共識', r.consensus),
        listLine('未解決分歧', r.unresolved_disagreements),
        listLine('少數意見', r.minority_opinions),
        h('div', { class: 'rt-kv' }, h('strong', { text: '不確定性與限制' }), r.uncertainties_and_limits || '—'),
        listLine('行動建議', r.action_recommendations),
        listLine('待研究事項', r.follow_up_items),
        listLine('原始研究連結', r.artifact_refs),
        r.medical_evidence_note ? h('div', { class: 'alert-banner warn', text: r.medical_evidence_note }) : null,
      ));
    }

    // 第 1 / 2 / 3 輪研究與交叉審查時間軸
    for (const rNum of [1, 2, 3]) {
      const rSubs = subs.filter((s) => s.round === rNum);
      if (!rSubs.length) continue;
      const title = rNum === 1 ? '第 1 輪：獨立研究紀錄（盲研防錨定）' : rNum === 2 ? '第 2 輪：交叉審查紀錄' : '第 3 輪：補充追加研究';
      const tl = h('div', { class: 'rt-timeline' });
      for (const s of rSubs) {
        const [sl, stn] = SUB_STATUS[s.status] || [s.status, ''];
        const entry = h('article', { class: 'rt-entry' },
          h('h4', {}, h('span', { text: s.agent_id }), chip(sl, stn), s.submitted_at ? h('span', { class: 'muted', style: 'font-size:12px;', text: fmtTime(Date.parse(s.submitted_at)) }) : null),
        );
        if (s.core_position) entry.append(h('div', { class: 'rt-kv' }, h('strong', { text: '核心觀點' }), s.core_position));
        if (s.findings?.length) entry.append(h('div', { class: 'rt-kv' }, h('strong', { text: '重要發現' }), s.findings.join('；')));
        if (s.evidence_sources?.length) entry.append(h('div', { class: 'rt-kv' }, h('strong', { text: '證據來源' }), s.evidence_sources.map((e) => typeof e === 'string' ? e : `${e.title || e.source || ''}${e.version ? ' ' + e.version : ''}${e.grade ? ' (' + e.grade + ')' : ''}`).join('；')));
        if (s.uncertainties) entry.append(h('div', { class: 'rt-kv' }, h('strong', { text: '不確定性' }), s.uncertainties));
        if (s.recommendations) entry.append(h('div', { class: 'rt-kv' }, h('strong', { text: '建議' }), s.recommendations));
        if (s.questions_for_others?.length) entry.append(h('div', { class: 'rt-kv' }, h('strong', { text: '給他方提問' }), s.questions_for_others.join('；')));
        if (s.critique_of_others) entry.append(h('div', { class: 'rt-kv' }, h('strong', { text: '對他方意見審查' }), s.critique_of_others));
        if (s.evidence_check) entry.append(h('div', { class: 'rt-kv' }, h('strong', { text: '證據支持檢核' }), s.evidence_check));
        if (s.missed_risks) entry.append(h('div', { class: 'rt-kv' }, h('strong', { text: '忽略風險' }), s.missed_risks));
        if (s.shared_views) entry.append(h('div', { class: 'rt-kv' }, h('strong', { text: '共同觀點' }), s.shared_views));
        if (s.remaining_disagreements) entry.append(h('div', { class: 'rt-kv' }, h('strong', { text: '持續分歧' }), s.remaining_disagreements));
        if (s.revised_judgment) entry.append(h('div', { class: 'rt-kv' }, h('strong', { text: '判斷修正' }), s.revised_judgment));
        if (s.artifact_ref) entry.append(h('div', { class: 'rt-kv' }, h('strong', { text: '成果連結' }), s.artifact_ref));
        tl.append(entry);
      }
      wrap.append(h('h4', { class: 'section-subhead', text: title }), tl);
    }

    root.append(wrap);
  }

  function openCreateMeetingModal() {
    if (acc.getState().state !== 'connected') {
      toast('請先連接 ACC 後端');
      return;
    }
    const topicIn = h('input', { class: 'field', placeholder: '例如：ADA 2027 糖尿病指引在台灣的臨床應用' });
    const bgIn = h('textarea', { class: 'field', placeholder: '會議背景與核心情境（嚴禁可識別病人個資）' });
    const qIn = h('textarea', { class: 'field', placeholder: '核心問題（每行一題）' });
    const attIn = h('input', { class: 'field', placeholder: '附件／研究文件連結（Google Drive 或 GitHub URL，選填）' });
    const outIn = h('input', { class: 'field', placeholder: '預期產出，例如：臨床對照表＋Notion 歸檔報告' });
    const modSel = h('select', { class: 'field' }, ...['dot', 'chatgpt'].map((a) => h('option', { value: a, text: a })));
    const revSel = h('select', { class: 'field' }, ...['chatgpt', 'dot', 'antigravity'].map((a) => h('option', { value: a, text: a })));
    const roundsSel = h('select', { class: 'field' },
      h('option', { value: '2', text: '2 輪（預設：獨立盲研 → 交叉審查）' }),
      h('option', { value: '1', text: '1 輪（快速獨立觀點彙整）' }),
    );
    const medCb = h('input', { type: 'checkbox' });

    const agentOpts = [
      ['gemini', 'Gemini（文件／研究）', true],
      ['chatgpt', 'GPT（審查／整合）', true],
      ['muse', 'Muse（社群／瀏覽器）', false],
      ['antigravity', 'Antigravity（架構／工程）', false],
      ['grok', 'Grok（X 爭議／若停用自動備援）', false],
    ];
    const boxes = [];
    const checkGrid = h('div', { class: 'check-grid' });
    for (const [id, label, def] of agentOpts) {
      const cb = h('input', { type: 'checkbox', value: id });
      cb.checked = def;
      boxes.push(cb);
      checkGrid.append(h('label', { class: 'check-chip' }, cb, h('span', { text: label })));
    }

    const body = h('div', { class: 'form-col' },
      h('label', { class: 'form-label', text: '會議主題 *' }, topicIn),
      h('label', { class: 'form-label', text: '背景說明' }, bgIn),
      h('label', { class: 'form-label', text: '核心問題（每行一題）' }, qIn),
      h('label', { class: 'form-label', text: '動態選擇參與 Agent（至少 2 位，不需全員參加）' }, checkGrid),
      h('div', { class: 'form-row-2' },
        h('label', { class: 'form-label', text: '主持人' }, modSel),
        h('label', { class: 'form-label', text: '最終審核者' }, revSel),
      ),
      h('div', { class: 'form-row-2' },
        h('label', { class: 'form-label', text: '預設會議輪數' }, roundsSel),
        h('label', { class: 'form-label', text: '附件連結' }, attIn),
      ),
      h('label', { class: 'form-label', text: '預期產出' }, outIn),
      h('label', { class: 'check-chip' }, medCb, h('span', { text: '啟用 /med 醫學證據規範（保留原文版本與等級，不以多數決取代證據）' })),
    );

    const foot = h('div', { class: 'modal-foot' },
      h('button', { type: 'button', class: 'btn', text: '取消', onclick: closeModal }),
      h('button', {
        type: 'button', class: 'btn btn-gold', text: '啟動圓桌會議',
        onclick: async () => {
          const participants = boxes.filter((b) => b.checked).map((b) => b.value);
          if (!topicIn.value.trim()) return toast('請填寫會議主題');
          if (participants.length < 2) return toast('請至少選擇 2 位參與 Agent');
          try {
            const res = await acc.post('/v1/meetings', {
              event_id: eid('mtg'),
              topic: topicIn.value.trim(),
              background: bgIn.value.trim() || null,
              core_questions: qIn.value.split('\n').map((s) => s.trim()).filter(Boolean),
              attachments: attIn.value.trim() ? [{ label: '原始研究文件', ref: attIn.value.trim(), kind: 'link' }] : [],
              participants,
              moderator: modSel.value,
              reviewer: revSel.value,
              expected_output: outIn.value.trim() || null,
              max_rounds: Number(roundsSel.value),
              workflow_tag: medCb.checked ? 'med-deep' : 'general',
              project_id: medCb.checked ? 'medical-wiki' : null,
            });
            toast(`已啟動圓桌會議 ${res.meeting_id}`);
            closeModal();
            selectedId = res.meeting_id;
            await onRefreshAll();
          } catch (e) { toast(`建立失敗：${e.message}`); }
        },
      }),
    );
    openModal('建立 AI 圓桌會議 V1', body, foot);
  }

  function openSubmissionModal(m, agentId) {
    const r = m.current_round;
    const isR1 = r === 1;
    const f1 = h('textarea', { class: 'field', placeholder: isR1 ? '核心觀點 *' : '對其他成員意見的錯誤或不足審查 *' });
    const f2 = h('textarea', { class: 'field', placeholder: isR1 ? '重要發現（每行一項）' : '證據是否支持結論（證據查核）' });
    const f3 = h('textarea', { class: 'field', placeholder: isR1 ? '支持證據與來源（例如：ADA 2027, Grade A）' : '被忽略的風險與盲點' });
    const f4 = h('textarea', { class: 'field', placeholder: isR1 ? '不確定性與限制' : '共同觀點與持續存在的分歧' });
    const f5 = h('textarea', { class: 'field', placeholder: isR1 ? '建議與給他方的提問' : '是否修正自己的原始判斷' });
    const refIn = h('input', { class: 'field', placeholder: '原始研究連結（GitHub / Google Drive，選填）' });

    const body = h('div', { class: 'form-col' },
      h('p', { class: 'muted', text: `將 ${agentId} 於第 ${r} 輪產出的結構化意見回填至 ${m.meeting_id}（適合 Gemini / Muse / Grok 人工或半自動交接）。` }),
      h('label', { class: 'form-label', text: isR1 ? '核心觀點 *' : '交叉審查（指出錯誤／不足）*' }, f1),
      h('label', { class: 'form-label', text: isR1 ? '重要發現（每行一項）' : '證據檢核' }, f2),
      h('label', { class: 'form-label', text: isR1 ? '支持證據與來源' : '被忽略的風險' }, f3),
      h('label', { class: 'form-label', text: isR1 ? '不確定性' : '持續分歧' }, f4),
      h('label', { class: 'form-label', text: isR1 ? '建議／提問' : '是否修正原始判斷' }, f5),
      h('label', { class: 'form-label', text: '成果參照連結' }, refIn),
    );
    const foot = h('div', { class: 'modal-foot' },
      h('button', { type: 'button', class: 'btn', text: '取消', onclick: closeModal }),
      h('button', {
        type: 'button', class: 'btn btn-gold', text: `提交第 ${r} 輪結果`,
        onclick: async () => {
          try {
            const payload = isR1 ? {
              event_id: eid('sub'),
              agent_id: agentId,
              round: r,
              core_position: f1.value.trim(),
              findings: f2.value.split('\n').map((s) => s.trim()).filter(Boolean),
              evidence_sources: f3.value.split('\n').map((s) => s.trim()).filter(Boolean).map((s) => ({ title: s })),
              uncertainties: f4.value.trim(),
              recommendations: f5.value.trim(),
              artifact_ref: refIn.value.trim() || null,
            } : {
              event_id: eid('sub'),
              agent_id: agentId,
              round: r,
              critique_of_others: f1.value.trim(),
              evidence_check: f2.value.trim(),
              missed_risks: f3.value.trim(),
              remaining_disagreements: f4.value.trim(),
              revised_judgment: f5.value.trim(),
              artifact_ref: refIn.value.trim() || null,
            };
            await acc.post(`/v1/meetings/${encodeURIComponent(m.meeting_id)}/submissions`, payload);
            toast(`已記錄 ${agentId} 第 ${r} 輪成果`);
            closeModal();
            await renderDetail(m.meeting_id);
          } catch (e) { toast(`提交失敗：${e.message}`); }
        },
      }),
    );
    openModal(`回填 ${agentId} 第 ${r} 輪研究`, body, foot);
  }

  function openRequestR3Modal(meetingId) {
    const rIn = h('textarea', { class: 'field', placeholder: '說明為何需要第 3 輪（例如：存在關鍵證據分歧或需補充最新公告）' });
    openModal('建議追加第 3 輪（須本人確認）',
      h('div', { class: 'form-col' }, h('label', { class: 'form-label', text: '追加原因' }, rIn)),
      h('div', { class: 'modal-foot' },
        h('button', { type: 'button', class: 'btn', text: '取消', onclick: closeModal }),
        h('button', {
          type: 'button', class: 'btn btn-gold', text: '送出第 3 輪建議',
          onclick: async () => {
            await acc.post(`/v1/meetings/${encodeURIComponent(meetingId)}/request-round3`, { reason: rIn.value.trim() });
            toast('已送出第 3 輪建議，等待確認');
            closeModal(); await renderDetail(meetingId);
          },
        }),
      ));
  }

  function openFinalReportModal(m, subs) {
    const execIn = h('textarea', { class: 'field', placeholder: '執行摘要 *' });
    const findIn = h('textarea', { class: 'field', placeholder: '重要發現（每行一項）' });
    const consIn = h('textarea', { class: 'field', placeholder: '已形成共識（每行一項；無強制共識可留空）' });
    const disIn = h('textarea', { class: 'field', placeholder: '未解決分歧（每行一項）' });
    const minIn = h('textarea', { class: 'field', placeholder: '少數意見（每行一項）' });
    const uncIn = h('textarea', { class: 'field', placeholder: '不確定性與限制' });
    const actIn = h('textarea', { class: 'field', placeholder: '行動建議（每行一項）' });
    const refIn = h('input', { class: 'field', placeholder: 'Notion / GitHub 歸檔連結（選填）' });
    const rawRefs = subs.map((s) => s.artifact_ref).filter(Boolean);

    const body = h('div', { class: 'form-col' },
      h('label', { class: 'form-label', text: '執行摘要 *' }, execIn),
      h('label', { class: 'form-label', text: '重要發現（每行一項）' }, findIn),
      h('div', { class: 'form-row-2' },
        h('label', { class: 'form-label', text: '已形成共識' }, consIn),
        h('label', { class: 'form-label', text: '未解決分歧' }, disIn),
      ),
      h('label', { class: 'form-label', text: '少數意見' }, minIn),
      h('label', { class: 'form-label', text: '不確定性與限制' }, uncIn),
      h('label', { class: 'form-label', text: '行動建議（每行一項）' }, actIn),
      h('label', { class: 'form-label', text: 'Notion / GitHub 歸檔連結' }, refIn),
    );
    const foot = h('div', { class: 'modal-foot' },
      h('button', { type: 'button', class: 'btn', text: '取消', onclick: closeModal }),
      h('button', {
        type: 'button', class: 'btn btn-gold', text: '定稿完成會議',
        onclick: async () => {
          if (!execIn.value.trim()) return toast('請填寫執行摘要');
          try {
            await acc.post(`/v1/meetings/${encodeURIComponent(m.meeting_id)}/report`, {
              event_id: eid('rep'),
              executive_summary: execIn.value.trim(),
              key_findings: findIn.value.split('\n').map((s) => s.trim()).filter(Boolean),
              consensus: consIn.value.split('\n').map((s) => s.trim()).filter(Boolean),
              unresolved_disagreements: disIn.value.split('\n').map((s) => s.trim()).filter(Boolean),
              minority_opinions: minIn.value.split('\n').map((s) => s.trim()).filter(Boolean),
              uncertainties_and_limits: uncIn.value.trim(),
              action_recommendations: actIn.value.split('\n').map((s) => s.trim()).filter(Boolean),
              artifact_refs: rawRefs,
              archive_ref: refIn.value.trim() || null,
            });
            toast(`會議 ${m.meeting_id} 最終報告已定稿`);
            closeModal(); await onRefreshAll();
          } catch (e) { toast(`提交報告失敗：${e.message}`); }
        },
      }),
    );
    openModal(`最終會議報告 — ${m.meeting_id}`, body, foot);
  }

  function openArchiveModal(m) {
    const refIn = h('input', { class: 'field', value: m.archive_ref || '', placeholder: 'https://www.notion.so/... 或 GitHub 連結' });
    openModal('設定會議歸檔連結',
      h('div', { class: 'form-col' }, h('label', { class: 'form-label', text: 'Notion / GitHub / Drive 連結' }, refIn)),
      h('div', { class: 'modal-foot' },
        h('button', { type: 'button', class: 'btn', text: '取消', onclick: closeModal }),
        h('button', {
          type: 'button', class: 'btn btn-gold', text: '儲存',
          onclick: async () => {
            await acc.post(`/v1/meetings/${encodeURIComponent(m.meeting_id)}/archive`, { archive_ref: refIn.value.trim() || null });
            toast('已更新歸檔連結');
            closeModal(); await renderDetail(m.meeting_id);
          },
        }),
      ));
  }

  return {
    loadMeetings,
    render,
    openMeeting,
    openCreateMeetingModal,
    getMeetings: () => meetings,
  };
}
