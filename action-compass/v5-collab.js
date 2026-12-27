// 行動羅盤 V5.5 — AI 協作中心（含 ACC→Muse 收件診斷 + GPT／Dot 雙入口說明）、網頁捷徑編輯器、AI 額度手動更新與歷史紀錄、安全設定

import { NO_RESEND_TASK_IDS, normalizeTaskStatus } from './v5-commands.js?v=20261227v55';

const MODE_BADGE = {
  auto: ['自動連線', 'sage'],
  semi_auto: ['半自動（輪詢／Action）', 'blue'],
  manual: ['人工交班備援', 'copper'],
  unverified: ['尚未驗證', ''],
};

export function createCollabAndSettings(ctx) {
  const { h, $, acc, toast, openModal, closeModal, fmtTime, onRefreshAll, getFirestoreLinks, saveFirestoreLink, deleteFirestoreLink, getQuotaState, saveManualQuota } = ctx;
  const chip = (text, tone = '') => h('span', { class: `chip${tone ? ' ' + tone : ''}`, text });

  async function renderCollab() {
    const root = $('collabRoot');
    if (!root) return;
    root.replaceChildren();
    if (acc.getState().state !== 'connected') {
      root.append(h('p', { class: 'skeleton', text: 'ACC 後端尚未連線。' }));
      return;
    }
    try {
      const [agRes, adRes, hoRes, museBatchRes] = await Promise.all([
        acc.get('/v1/agents'),
        acc.get('/v1/adapters/health'),
        acc.get('/v1/admin/handoffs?limit=25'),
        acc.get('/v1/inbox/muse/batch?peek=1&limit=5')
          .then((d) => ({ mode: 'batch', ok: true, data: d }))
          .catch(() => acc.get('/v1/inbox/muse')
            .then((d) => ({ mode: 'legacy_inbox', ok: true, data: d }))
            .catch((e) => ({ mode: 'unavailable', ok: false, error: e.message }))),
      ]);
      const adMap = new Map((adRes.adapters || []).map((a) => [a.adapter_id, a]));
      const museAgent = (agRes.agents || []).find((a) => a.agent_id === 'muse');

      root.append(h('div', { class: 'alert-banner warn', text: '誠實原則（V5.5）：唯有具備真實 ACK／送達收據的派工才標示 DELIVERED；未送達不可標示成功。不假設原生 Webhook，並保護既有排程與 ACC-20261227-013（不重送）。' }));

      // V5.5 雙區塊：ACC→Muse 真實收件狀態 + 一般 GPT 對話窗 × Dot 雙入口
      const dualGrid = h('div', { class: 'v55-dual-grid' });

      // 區塊 1：ACC → Muse 收件與回報狀態
      const museTasksCount = museBatchRes.ok
        ? (museBatchRes.data?.items?.length ?? museBatchRes.data?.tasks?.length ?? 0)
        : '—';
      const museBatchReady = museBatchRes.mode === 'batch';
      const museVerified = Boolean(museAgent?.connected_verified);
      const museModeLabel = museVerified && museBatchReady
        ? ['Batch 輪詢已實測（claim/ACK/result）', 'sage']
        : (museBatchReady
          ? ['Batch 端點就緒（待 Muse 輪詢器上線實測）', 'blue']
          : ['尚未部署 /v1/inbox/muse/batch（目前走人工／瀏覽器交接備援）', 'copper']);

      dualGrid.append(h('article', { class: 'agent-card' },
        h('div', { class: 'mini-card-head' },
          h('strong', { text: 'ACC → Muse 收件與回報通道' }),
          chip(museModeLabel[0], museModeLabel[1]),
        ),
        h('div', { class: 'task-meta' },
          chip(`待收件：${museTasksCount} 筆`, 'gold'),
          chip(`端點：${museBatchReady ? '/v1/inbox/muse/batch' : '/v1/inbox/muse (V5.1)'}`),
          chip(`保護不重送：${NO_RESEND_TASK_IDS.join(', ')}`, 'copper'),
        ),
        h('div', { class: 'muted', style: 'font-size:12px;', text: `最後活動：${museAgent?.last_seen ? fmtTime(Date.parse(museAgent.last_seen)) : '尚未收到真實 Muse claim/ACK'}｜不假設原生 Webhook；輪詢未連線時改走已授權瀏覽器交接或一鍵人工交班。` }),
        h('div', { class: 'task-actions' },
          h('button', {
            type: 'button', class: 'btn btn-xs', text: '檢視 Muse 收件匣',
            onclick: () => openInboxModal('muse', 'Muse'),
          }),
        ),
      ));

      // 區塊 2：一般 GPT 對話窗 × Dot 雙入口說明與交接範本
      const dualPromptTemplate = [
        '【一般 GPT 對話窗 → ACC 共享任務中心交接】',
        '1. 一般 GPT 對話窗不原生執行 Custom GPT Actions（僅 Dot 或受支援 App/Connector 可直連 ACC API）。',
        '2. 交給 ACC 時請至已授權行動羅盤（https://wyverner2005.github.io/knowledge-planet/ai-quota.html）輸入指令：',
        '   /talk g|m|ag|gk|gpt <正文>｜/med <主題>｜/med deep <主題>｜/mt <主題>｜/todo <事項>｜/status｜/schedule',
        '3. 完成後可透過結果追蹤連結（?task=<TASK_ID>）讀取完整摘要、原文與任務 ID。',
      ].join('\n');

      dualGrid.append(h('article', { class: 'agent-card' },
        h('div', { class: 'mini-card-head' },
          h('strong', { text: 'GPT 一般對話窗 × Dot 雙入口共用中心' }),
          chip('誠實區分能力邊界', 'blue'),
        ),
        h('div', { class: 'task-meta' },
          chip('Dot：Custom GPT Actions 直連', 'sage'),
          chip('一般 GPT：授權行動羅盤／支援 App 橋接', 'copper'),
          chip('G 預設工作區：Neon', 'lav'),
        ),
        h('div', { class: 'muted', style: 'font-size:12px;', text: '兩入口共用同一 ACC 任務與排程中心（不新增 GPT 排程名額）。實際交給目標模型僅傳正文、不帶 /talk 前綴；若無法自動回寫原對話，一律提供 ?task=<ID> 結果連結。' }),
        h('div', { class: 'task-actions' },
          h('button', {
            type: 'button', class: 'btn btn-xs', text: '複製一般 GPT 交接說明',
            onclick: async () => {
              await navigator.clipboard?.writeText(dualPromptTemplate);
              toast('已複製一般 GPT 雙入口交接說明（無任何機密）');
            },
          }),
        ),
      ));
      root.append(dualGrid);

      const grid = h('div', { class: 'agent-grid' });
      for (const a of agRes.agents || []) {
        const [mText, mTone] = MODE_BADGE[a.connection_mode] || ['尚未驗證', ''];
        const ad = adMap.get(a.agent_id);
        const card = h('article', { class: 'agent-card' },
          h('div', { class: 'mini-card-head' },
            h('strong', { text: `${a.display_name} (${a.agent_id})` }),
            a.connected_verified ? chip('已連線驗證', 'sage') : chip(a.enabled ? '尚未實測驗證' : '已停用（走備援）', a.enabled ? 'gold' : ''),
          ),
          h('div', { class: 'muted', style: 'font-size:13px;', text: a.role }),
          h('div', { class: 'task-meta' },
            chip(mText, mTone),
            chip(`傳輸：${a.connection_type}`),
            a.agent_id === 'gemini' ? chip('預設工作區：Neon', 'lav') : null,
            a.fallback_agent ? chip(`備援→${a.fallback_agent}`) : null,
            ad?.health?.status ? chip(`Adapter: ${ad.health.status}`) : null,
          ),
          h('div', { class: 'muted', style: 'font-size:12px;', text: `最後活動：${a.last_seen ? fmtTime(Date.parse(a.last_seen)) : '尚未連線紀錄'}` }),
          h('div', { class: 'task-actions' },
            h('button', {
              type: 'button', class: 'btn btn-xs', text: '檢視收件匣',
              onclick: () => openInboxModal(a.agent_id, a.display_name),
            }),
            h('button', {
              type: 'button', class: `btn btn-xs ${a.enabled ? 'btn-danger' : 'btn-sage'}`,
              text: a.enabled ? '停用' : '啟用',
              onclick: async () => {
                await acc.patch(`/v1/admin/agents/${a.agent_id}`, { enabled: !a.enabled });
                toast(`已${a.enabled ? '停用' : '啟用'} ${a.display_name}`);
                await renderCollab();
              },
            }),
          ),
        );
        grid.append(card);
      }
      root.append(grid);

      // 派工與交接時間軸
      root.append(h('h4', { class: 'section-subhead', text: '近期派工與交接紀錄（區分真實送達證據與人工交班）' }));
      const tl = h('div', { class: 'rt-timeline' });
      const handoffs = hoRes.handoffs || [];
      if (!handoffs.length) {
        tl.append(h('p', { class: 'todo-empty', text: '尚無交接紀錄。' }));
      } else {
        for (const ho of handoffs) {
          const failedRec = (ho.recipients || []).find((r) => r.last_error);
          const st = normalizeTaskStatus(ho, ho.recipients || []);
          const noResend = NO_RESEND_TASK_IDS.includes(String(ho.task_id || ''));
          tl.append(h('article', { class: 'rt-entry' },
            h('div', { class: 'mini-card-head' },
              h('strong', { text: `${ho.task_id} · ${ho.title}` }),
              chip(st.label, st.tone),
            ),
            h('div', { class: 'task-meta' },
              chip(`發送：${ho.from_agent}`),
              ...(ho.recipients || []).map((r) => chip(`${r.agent_id}: ${r.status}${r.delivery_receipt_id ? ' ✓ACK' : ''}`, r.last_error ? 'rust' : (r.delivery_receipt_id ? 'sage' : 'blue'))),
              ho.result_ref ? chip(`成果：${ho.result_ref}`, 'sage') : null,
              noResend ? chip('歷史保留・不重送', 'copper') : null,
            ),
            failedRec ? h('div', { class: 'muted', text: `失敗原因：${failedRec.last_error}` }) : null,
            (!noResend && (ho.status === 'FAILED' || ho.status === 'EXPIRED' || failedRec)) ? h('div', { class: 'task-actions' },
              h('button', {
                type: 'button', class: 'btn btn-xs btn-gold', text: '重試派工',
                onclick: async () => {
                  await acc.post(`/v1/admin/tasks/${encodeURIComponent(ho.task_id)}/retry`, {});
                  toast(`已重試 ${ho.task_id}`);
                  await onRefreshAll();
                },
              }),
            ) : null,
          ));
        }
      }
      root.append(tl);
    } catch (e) {
      root.append(h('p', { class: 'stale', text: `讀取協作狀態失敗：${e.message}` }));
    }
  }

  async function openInboxModal(agentId, displayName) {
    try {
      const inb = await acc.get(`/v1/inbox/${encodeURIComponent(agentId)}`);
      const body = h('div', { class: 'form-col' },
        h('strong', { text: `待辦任務（${inb.tasks?.length || 0}）` }),
        ...(inb.tasks?.length ? inb.tasks.map((t) => h('div', { class: 'mini-row' }, h('span', { text: `${t.task_id} · ${t.title}` }), chip(t.status, 'blue'))) : [h('p', { class: 'muted', text: '收件匣目前為空' })]),
        h('strong', { text: `待驗收（${inb.reviews?.length || 0}）` }),
        ...(inb.reviews?.length ? inb.reviews.map((t) => h('div', { class: 'mini-row' }, h('span', { text: `${t.task_id} · ${t.title}` }), chip('REVIEW', 'lav'))) : [h('p', { class: 'muted', text: '無待驗收項目' })]),
        h('strong', { text: `未讀通知（${inb.notifications?.length || 0}）` }),
        ...(inb.notifications?.length ? inb.notifications.map((n) => h('div', { class: 'mini-row' }, h('span', { text: n.message || n.event }))) : [h('p', { class: 'muted', text: '無未讀通知' })]),
      );
      openModal(`${displayName} 收件匣`, body, h('div', { class: 'modal-foot' }, h('button', { type: 'button', class: 'btn', text: '關閉', onclick: closeModal })));
    } catch (e) { toast(`讀取收件匣失敗：${e.message}`); }
  }

  async function renderQuotaAndSettings() {
    const root = $('quotaSettingsRoot');
    if (!root) return;
    root.replaceChildren();
    const qs = getQuotaState();

    // 1. 保留原有 Firestore / Muse 訂閱額度與歷史紀錄
    root.append(h('h4', { class: 'section-subhead', text: '既有 AI 訂閱額度歷史紀錄（Firestore 原有資料，不重複建庫）' }));
    const history = Array.isArray(qs.history) ? qs.history : [];
    if (!history.length) {
      root.append(h('p', { class: 'muted', text: '尚未有手動更新歷史紀錄；點擊右上角「手動更新額度」即可紀錄並保留歷史。' }));
    } else {
      const hList = h('div', { class: 'rt-timeline' });
      for (const rec of history.slice(0, 12)) {
        hList.append(h('div', { class: 'mini-row' },
          h('span', { text: `${rec.name}：剩餘 ${rec.leftPct ?? '—'}%${rec.resetText ? ' · ' + rec.resetText : ''}` }),
          h('span', {}, chip(rec.source || '人工紀錄', 'gold'), ' ', h('span', { class: 'muted', text: fmtTime(rec.at) })),
        ));
      }
      root.append(hList);
    }

    // 2. ACC 系統用量與額度來源區分 + 全域緊急停止 + 暫時備援控制台
    if (acc.getState().state === 'connected') {
      try {
        const [usage, settings] = await Promise.all([acc.get('/v1/admin/usage'), acc.get('/v1/admin/settings')]);
        root.append(h('h4', { class: 'section-subhead', text: 'ACC 呼叫統計與官方額度狀態（區分官方已驗證／人工紀錄／系統推估）' }));
        const uGrid = h('div', { class: 'agent-grid' });
        for (const a of usage.agents || []) {
          uGrid.append(h('div', { class: 'agent-card' },
            h('div', { class: 'mini-card-head' },
              h('strong', { text: a.display_name }),
              a.official?.connected ? chip('官方已驗證', 'sage') : chip('官方額度未連接', ''),
            ),
            h('div', { class: 'task-meta' },
              chip(`實際呼叫 ${a.runs} 次`, 'blue'),
              chip(`失敗 ${a.failures} 次`, a.failures ? 'rust' : ''),
              chip(`系統推估 ${a.estimated?.tokens_total || 0} tok`, 'copper'),
            ),
            h('div', { class: 'muted', style: 'font-size:12px;', text: a.official?.note || '未連接官方額度來源（不虛構剩餘額度）' }),
          ));
        }
        root.append(uGrid);

        const s = settings.settings;
        root.append(
          h('h4', { class: 'section-subhead', text: '安全控制與備援入口' }),
          h('div', { class: 'alert-banner' + (s.emergency_stop ? '' : ' warn') },
            h('span', { text: s.emergency_stop ? '全域緊急停止已啟動：所有 AI 派工與收件匣已暫停' : `目前運作正常（max_hops=${s.max_hops}、max_retries=${s.max_retries}、Cloudflare Workers Free $0）` }),
            h('div', { class: 'task-actions' },
              h('button', {
                type: 'button', class: `btn btn-xs ${s.emergency_stop ? 'btn-sage' : 'btn-danger'}`,
                text: s.emergency_stop ? '解除緊急停止' : '啟動緊急停止',
                onclick: async () => {
                  await acc.patch('/v1/admin/settings', { emergency_stop: !s.emergency_stop });
                  toast(s.emergency_stop ? '已解除緊急停止' : '已啟動全域緊急停止');
                  await onRefreshAll();
                },
              }),
              h('a', {
                class: 'btn btn-xs', href: acc.getState().fallbackDashboardUrl, target: '_blank', rel: 'noopener noreferrer',
                text: '開啟 ACC 獨立備援控制台',
              }),
            ),
          ),
        );
      } catch (e) {
        root.append(h('p', { class: 'stale', text: `讀取 ACC 用量失敗：${e.message}` }));
      }
    } else {
      root.append(h('div', { class: 'alert-banner warn' },
        h('span', { text: `ACC 後端狀態：${acc.getState().state}（${acc.getState().lastError || '等待連線'}）` }),
        h('a', { class: 'btn btn-xs', href: acc.getState().fallbackDashboardUrl, target: '_blank', rel: 'noopener noreferrer', text: '開啟 ACC 獨立備援控制台' }),
      ));
    }
  }

  /** 網頁捷徑編輯器（完整保留既有連結並支援新增、編輯、排序） */
  function openShortcutsModal() {
    const links = getFirestoreLinks();
    const listBox = h('div', { class: 'form-col' });
    const renderRows = () => {
      listBox.replaceChildren();
      for (let i = 0; i < links.length; i++) {
        const l = links[i];
        listBox.append(h('div', { class: 'mini-row' },
          h('div', {}, h('strong', { text: l.label }), h('div', { class: 'muted', style: 'font-size:12px;', text: l.url })),
          h('div', { class: 'task-actions' },
            i > 0 ? h('button', {
              type: 'button', class: 'btn btn-xs', text: '↑',
              onclick: async () => {
                await saveFirestoreLink(l.id, { ...l, order: (links[i - 1].order || i) - 0.5 });
                closeModal(); openShortcutsModal();
              },
            }) : null,
            h('button', {
              type: 'button', class: 'btn btn-xs btn-danger', text: '移除',
              onclick: async () => {
                await deleteFirestoreLink(l.id);
                closeModal();
              },
            }),
          ),
        ));
      }
    };
    renderRows();

    const labelIn = h('input', { class: 'field', placeholder: '網站名稱，例如：Notion 知識庫' });
    const urlIn = h('input', { class: 'field', placeholder: 'https://...' });
    const toneSel = h('select', { class: 'field' },
      ...[['gold', '暖金'], ['blue', '霧藍'], ['sage', '鼠尾草綠'], ['lavender', '薰衣草'], ['amber', '暖銅']].map(([v, t]) => h('option', { value: v, text: t })),
    );
    const body = h('div', { class: 'form-col' },
      h('p', { class: 'muted', text: '完整保留行動羅盤既有網頁連結；新增或排序將同步儲存至 Firestore。' }),
      listBox,
      h('h4', { class: 'section-subhead', text: '新增網頁捷徑' }),
      h('div', { class: 'form-row-2' },
        h('label', { class: 'form-label', text: '名稱' }, labelIn),
        h('label', { class: 'form-label', text: '配色' }, toneSel),
      ),
      h('label', { class: 'form-label', text: '網址（須為 https://）' }, urlIn),
    );
    openModal('管理我的網站捷徑', body, h('div', { class: 'modal-foot' },
      h('button', { type: 'button', class: 'btn', text: '關閉', onclick: closeModal }),
      h('button', {
        type: 'button', class: 'btn btn-gold', text: '新增捷徑',
        onclick: async () => {
          const label = labelIn.value.trim();
          const url = urlIn.value.trim();
          if (!label || !url.startsWith('https://')) return toast('請輸入名稱與有效的 https:// 網址');
          const id = `link-${Date.now().toString(36)}`;
          await saveFirestoreLink(id, { label, url, icon: 'planet', tone: toneSel.value, order: links.length + 1 });
          closeModal();
        },
      }),
    ));
  }

  /** 手動更新 AI 訂閱額度（直接寫回既有 Firestore quotas/latest 並保存歷史紀錄） */
  function openManualQuotaModal() {
    const qs = getQuotaState();
    const services = Array.isArray(qs.data?.services) ? qs.data.services : [];
    const nameIn = h('input', { class: 'field', placeholder: '平台名稱（如 ChatGPT Plus / Gemini AI Pro / Muse）', value: services[0]?.name || '' });
    const sel = h('select', { class: 'field' },
      h('option', { value: '', text: '選擇現有訂閱項目（或於下方自行輸入）' }),
      ...services.map((s) => h('option', { value: s.name, text: `${s.name}（目前 ${s.leftPct ?? '—'}%）` })),
    );
    const pctIn = h('input', { class: 'field', type: 'number', min: '0', max: '100', placeholder: '0–100', value: services[0]?.leftPct ?? '' });
    const resetIn = h('input', { class: 'field', placeholder: '重置日期或備註（例如：週日 00:00 重置）', value: services[0]?.resetText || '' });
    const srcSel = h('select', { class: 'field' },
      h('option', { value: '人工紀錄', text: '人工紀錄（自行查閱官方頁面填入）' }),
      h('option', { value: '官方已驗證', text: '官方已驗證（直接讀取官方用量頁）' }),
    );
    sel.onchange = () => {
      const hit = services.find((s) => s.name === sel.value);
      if (hit) {
        nameIn.value = hit.name;
        pctIn.value = hit.leftPct ?? '';
        resetIn.value = hit.resetText || '';
      }
    };

    const body = h('div', { class: 'form-col' },
      h('label', { class: 'form-label', text: '快速選擇既有訂閱' }, sel),
      h('label', { class: 'form-label', text: '平台名稱 *' }, nameIn),
      h('div', { class: 'form-row-2' },
        h('label', { class: 'form-label', text: '剩餘百分比 (0-100)' }, pctIn),
        h('label', { class: 'form-label', text: '資料來源標籤' }, srcSel),
      ),
      h('label', { class: 'form-label', text: '重置時間／說明' }, resetIn),
    );
    openModal('手動更新 AI 訂閱額度', body, h('div', { class: 'modal-foot' },
      h('button', { type: 'button', class: 'btn', text: '取消', onclick: closeModal }),
      h('button', {
        type: 'button', class: 'btn btn-gold', text: '儲存並保留歷史',
        onclick: async () => {
          const name = nameIn.value.trim();
          if (!name) return toast('請輸入平台名稱');
          const pct = pctIn.value === '' ? null : Math.max(0, Math.min(100, Number(pctIn.value)));
          await saveManualQuota({ name, leftPct: pct, resetText: resetIn.value.trim(), source: srcSel.value });
          closeModal();
          await renderQuotaAndSettings();
        },
      }),
    ));
  }

  return {
    renderCollab,
    renderQuotaAndSettings,
    openShortcutsModal,
    openManualQuotaModal,
  };
}
