
      // syncNow 读到邮件文件后调用：存原始建议 + meta，再按本机 mailState 过滤（缺失/损坏已在调用方静默处理）
      function applyMailPayload(fileJson) {
        const data = fileJson && typeof fileJson === 'object' ? fileJson : null;
        mailMeta = data && data.meta && typeof data.meta === 'object' ? data.meta : null;
        mailRawSuggestions = data && Array.isArray(data.suggestions) ? data.suggestions : [];
        mailState.lastReadAt = new Date().toISOString();
        saveMailState();
        refilterMail();
      }

      // 用当前 mailState 重新过滤原始建议并刷新视图（mailState 跨设备合并后需重跑）
      function refilterMail() {
        mailSuggestions = filterMailSuggestions(mailRawSuggestions, mailState.appliedIds, mailState.dismissedIds);
        renderMailView();
        updateMailBadge();
      }

      function updateMailBadge() {
        const badge = $('#mailNavBadge');
        if (!badge) return;
        const n = visibleMailSuggestions().length;
        if (n > 0) { badge.textContent = n > 99 ? '99+' : String(n); badge.hidden = false; }
        else { badge.textContent = ''; badge.hidden = true; }
      }

      // 就地编辑的草稿：会话级 Map（mailId → { 字段路径: 值 }）。
      // 为什么必须有它：refilterMail() 会调 renderMailView()，而它的上游 applyMailPayload()
      // 由**云端同步**与「重新读取」触发 —— 也就是说你正在改日期时，一次云同步就会把整张卡片
      // 重画、输入框全部回到 AI 原值，而且没有任何提示（改动静默丢失是最让人不信任的那类 bug）。
      // 刻意**不**持久化到 localStorage：重载后还留着上次的草稿更容易 confusing，
      // 而"这次会话里改的"才是用户的心智模型。apply / dismiss 后清掉对应条目。
      const mailDrafts = new Map();
      // 手动关联只保存在当前会话：真正的关联结果会写入目标记录的 mailRefs。
      // 不把 target id 写回 mail-suggestions.json，避免下一次 Action 运行覆盖网页端选择。
      const mailManualTargets = new Map();
      let mailLinkDialogId = '';

      // 阶段下拉的选项：预设 + 当前值。自定义阶段不在 STAGE_PRESETS 里也必须保留，
      // 否则一编辑就被冲成预设里的某一项（静默改数据）。
      function mailStageOptions(current) {
        const cur = String(current || '');
        const list = (!cur || STAGE_PRESETS.includes(cur)) ? STAGE_PRESETS : [cur, ...STAGE_PRESETS];
        return list.map(x => `<option value="${escapeHtml(x)}"${x === cur ? ' selected' : ''}>${escapeHtml(x)}</option>`).join('');
      }

      // 邮件里的 scheduleAt 该归到哪个类型：AI 契约仍然只有 scheduleAt / deadline 两个字段
      //（跨仓库契约不动），网页端按邮件类型判断是面试还是笔试测评。判不出来就归「其他」。
      function mailScheduleType(s) {
        const t = String((s && s.emailType) || '');
        if (/面/.test(t)) return '面试';
        if (/笔试|测评|机试/.test(t)) return '笔试测评';
        return '其他';
      }
      // 事件的稳定来源标识：同一封邮件在同一类型上只该有一条事件（改期即替换）。
      // 邮件没有稳定 id（mailId 为空）时返回空串，此时退化为「类型 + 时间」去重。
      function eventSourceId(s, kind) {
        const mailId = mailIdOf(s);
        return mailId ? `${mailId}#${kind}` : '';
      }
      // 往记录里追加一个关键时间。去重/替换规则（v4.22.0）：
      //   · 有 sourceId（来自邮件）→ 按 sourceId **替换**：改期后重投同一封邮件时旧时间必须消失，
      //     否则记录会同时挂着"旧面试时间"和"新面试时间"。
      //   · 无 sourceId（手工添加）→ 按「类型 + 时间」去重，重复点不会堆叠。
      function upsertEvent(rec, type, at, sourceId, mailId, endAt, relatedMilestoneId, relatedStage) {
        const kind = normalizeTimeEventType(type);
        // v4.24.0：全天与否按 at 自身判定（含 'T' = 定时），不再看类型 —— 截止也能有具体时刻
        const value = splitEventAt(at);
        if (!value.at) return;
        const src = String(sourceId || '').trim();
        const mid = String(mailId || '').trim();
        const list = (Array.isArray(rec.events) ? rec.events : []).filter(ev => {
          if (!ev) return false;
          if (src && String(ev.sourceId || '') === src) return false;
          return !(!src && ev.type === kind && ev.at === value.at);
        });
        const end = kind === TIME_EVENT_DEADLINE ? '' : splitEventAt(endAt).at;
        list.push({ id: cryptoId(), type: kind, at: value.at, endAt: end, allDay: value.allDay, sourceId: src, mailId: mid,
          relatedMilestoneId: String(relatedMilestoneId || ''), relatedStage: String(relatedStage || '') });
        rec.events = sanitizeEvents(list);
      }
      // 「日期 + 可选时刻」两个控件 → 事件里的 at。时刻留空即全天（只有日期）。
      // 单一入口：编辑器、邮件卡片、seed 预填都走它，免得各处自己拼字符串。
      function joinEventAt(date, time) {
        const d = String(date || '').trim().slice(0, 10);
        if (!d) return '';
        const t = String(time || '').trim().slice(0, 5);
        return t ? `${d}T${t}` : d;
      }
      // at → { at, allDay }，顺带裁掉多余的秒（事件精度只到分）
      function splitEventAt(at) {
        const s = String(at || '').trim();
        if (!s) return { at: '', allDay: true };
        return s.includes('T') ? { at: s.slice(0, 16), allDay: false } : { at: s.slice(0, 10), allDay: true };
      }
      // at（或草稿值）→ 'HH:mm'；没有时刻就返回空串，供 <input type="time"> 回填
      function timePartOf(value) {
        const s = String(value || '');
        return s.includes('T') ? s.slice(11, 16) : '';
      }

      function mailSeasonId(s) { return AJA.buildSeasonId(s.graduationYear,s.seasonType); }
      function mailFitsSeason(s,r) {
        const info = AJA.parseSeasonId(r.seasonId);
        return !!info && (!s.graduationYear || info.graduationYear === Number(s.graduationYear)) && (!s.seasonType || info.type === s.seasonType);
      }
      function visibleMailSuggestions() {
        if (typeof seasonScope === 'undefined' || seasonScope === 'all') return mailSuggestions;
        return mailSuggestions.filter(s => {
          const id = mailSeasonId(s);
          if (!id || id === seasonScope || id.startsWith(seasonScope+'-')) return true;
          const candidates = matchRecordsByCompany(s.company,s.position,records);
          return !candidates.length || candidates.some(r=>r.seasonId !== id);
        });
      }
      function mailCardHtml(s) {
        const conf = Number(s.confidence) || 0;
        const lowConf = conf < 0.6;
        const checked = conf >= 0.6; // 高置信默认勾选，低置信需手动勾选
        const matches = matchRecordsByCompany(s.company, s.position, records);
        // 同公司多岗位：按最近更新倒序，让 select 默认预选「最近活跃」的那条（下拉首项即选中项）
        const orderedMatches = matches.slice().sort((a,b) => Number(mailFitsSeason(s,b))-Number(mailFitsSeason(s,a)) || (b.updatedAt||0)-(a.updatedAt||0));
        const safeSeason = !!mailSeasonId(s) && matches.length > 0 && new Set(matches.map(r=>r.seasonId)).size === 1 && matches.every(r=>mailFitsSeason(s,r) && r.stage !== '已结束') && !(s.seasonEvidence && !s.seasonType);
        const p = s.proposed && typeof s.proposed === 'object' ? s.proposed : {};
        const mile = p.milestone && typeof p.milestone === 'object' ? p.milestone : {};

        let matchHtml;
        if (matches.length === 1 && safeSeason) {
          const r = matches[0];
          matchHtml = `<div class="mail-match single" data-target-id="${escapeHtml(r.id)}">匹配到台账：${AJA.getSeasonLabel(r.seasonId)} · <strong>${escapeHtml(r.company)}</strong> · ${escapeHtml(r.position)}（当前阶段：${escapeHtml(r.stage)}）</div>`;
        } else if (matches.length) {
          // 多选（v4.15.0）：一封邮件常常覆盖同公司的**多个**岗位——比如一次测评 / AI面通知
          // 是发给该公司所有投递的，之后的流程才各自独立、各自有邮件。旧版是单选下拉：
          // 7 个岗位要点 7 次，而第一次应用后这封邮件就被 markMailApplied 标记、卡片消失，
          // 剩下 6 个岗位再也关联不上（UID 水位已推过去，「重新读取」也找不回来）。
          // 默认勾选策略：候选全部同属一个 companyGroupKey（确实是同公司多岗位）→ 全勾；
          // 跨公司（说明匹配可疑）→ 全不勾 + 显式警告，强制逐条确认。
          // 这条策略把匹配可靠性编码进交互：pure.js 的首字闸门万一漏掉一个误匹配，
          // 它会以"跨公司候选"的形态在这里被拦下来，而不是被一键批量写进 N 条时间线。
          const sameGroup = orderedMatches.every(r => companyGroupKey(r) === companyGroupKey(orderedMatches[0]));
          const boxOn = safeSeason && sameGroup ? ' checked' : '';
          matchHtml = `<div class="mail-match multi"><div class="mail-match-head"><span>匹配到 ${orderedMatches.length} 条台账（同公司多岗位），<strong>可多选</strong>：</span><button class="text-button" type="button" data-mail-action="toggle-all" data-mail-id="${escapeHtml(s.id)}">全选 / 全不选</button></div><div class="mail-target-list">${orderedMatches.map(r => `<label class="mail-target-item"><input type="checkbox" class="mail-target-check" value="${escapeHtml(r.id)}"${boxOn}><span>${AJA.getSeasonLabel(r.seasonId)} · ${escapeHtml(r.company)} · ${escapeHtml(positionWithUnit(r.position, r.orgUnit, true))} · ${escapeHtml(r.stage)}</span></label>`).join('')}</div>${safeSeason ? '' : '<div class="mail-match-warn">请逐条确认招聘季和流程状态。如属于新季，可新建记录。</div>'}${sameGroup ? '' : '<div class="mail-match-warn">候选跨了不同公司，已默认全不勾——请逐条确认再应用。</div>'}</div>`;
        } else {
          const manualIds = mailManualTargets.get(String(s.id)) || [];
          matchHtml = manualIds.length
            ? `<div class="mail-match manual"><strong>已手动选择 ${manualIds.length} 条台账记录</strong>，可继续应用邮件字段；也可以重新选择。</div>`
            : '<div class="mail-match none">未自动匹配到台账记录——可以选择已有记录，或新建记录。</div>';
        }

        // 字段值可**就地编辑**（v4.16.0）。此前只有「要 / 不要」两个选择，
        // 想改一个日期必须先应用、再去台账里找到那条记录手动改一遍——而应用会把值
        // 永久写进时间线，等于"先写错再回去修"。
        // 结构上刻意**不把输入框嵌进 <label>**：嵌进去的话点击日期框会连带切换勾选状态
        //（label 的默认行为就是把点击转发给它内部的表单控件），这是这类改造最容易踩的坑。
        // 所以每行是 .mail-field 容器 → 里面并列一个 <label class="mail-field-check">（只包 checkbox）
        // 与一个 .mail-field-edit（只包输入框）。
        const draft = mailDrafts.get(String(s.id)) || {};
        const ed = (key, ai) => String(draft[key] != null ? draft[key] : (ai == null ? '' : ai));
        const fields = [];
        // note 走 mileNoteText 兜底：历史数据里的「邮件·其它」改用同一条建议的 summary 展示
        if (mile.stage) {
          // 日期来源标注。atSource 是 v4.16.0 才有的字段，Gist 里的历史建议都没有——
          // 最初我给它们一律显示「来源未知」，但那是个**没有信息量的第三态**：
          // 18 条历史建议会齐刷刷挂着一个说不清道不明的灰标签，用户只会问"这是什么"。
          // 实际上老数据是**可以推断**的，因为旧代码只有两个来源：
          //     const at = n.scheduleDate || receivedDate(mail);
          // 于是：at ≠ 收信日 → 必然来自邮件（**确定**，不是猜）；
          //       at = 收信日 → 可能是兜底、也可能邮件真写了当天，两者无法区分 → 倾向警示。
          // 取收信日的方式必须与 Action 侧 receivedDate() 逐字一致（取 ISO 串的日期段，
          // 即 UTC 日期而非本地日期），否则差一个时区就会把"来自邮件"误判成"疑似收信日"。
          const recvDate = (String(s.receivedAt || '').match(/(\d{4}-\d{2}-\d{2})/) || [, ''])[1];
          const legacy = !mile.atSource;
          let src;
          if (mile.atSource === 'received' || (legacy && recvDate && mile.at === recvDate)) {
            src = {
              cls: 'is-fallback',
              text: mile.atSource === 'received' ? '收信日兜底' : '疑似收信日',
              tip: mile.atSource === 'received'
                ? '邮件里没有明确时间，这个日期是收信日兜底值——请按实际情况改掉（它会永久写进时间线）'
                : '这条建议产生于 v4.16.0 之前、没有记录来源。日期恰好等于收信日，可能是当时代码用收信日顶替的结果，请核对后再应用'
            };
          } else if (mile.atSource === 'email' || (legacy && recvDate && mile.at && mile.at !== recvDate)) {
            src = {
              cls: 'is-email',
              text: '来自邮件',
              tip: legacy
                ? '这条建议产生于 v4.16.0 之前、没有记录来源，但日期不等于收信日，可确定来自邮件原文'
                : '这个时间是从邮件原文里读出来的'
            };
          } else {
            // 只剩一种情况：连收信日都拿不到（老 payload 缺 receivedAt），无从推断
            src = { cls: 'is-unknown', text: '来源未知', tip: '这条建议没有来源信息，也拿不到收信日用来推断，请核对后再应用' };
          }
          const noteText = mileNoteText(mile.note, s.summary);
          fields.push({ key: 'milestone', label: '推进里程碑', editor: `<select class="control mail-ed" data-mail-edit="milestone.stage">${mailStageOptions(ed('milestone.stage', mile.stage))}</select><input class="control mail-ed" type="date" data-mail-edit="milestone.at" value="${escapeHtml(ed('milestone.at', mile.at))}"><span class="mail-ed-src ${src.cls}" title="${escapeHtml(src.tip)}">${src.text}</span><input class="control mail-ed mail-ed-wide" type="text" maxlength="48" data-mail-edit="milestone.note" value="${escapeHtml(ed('milestone.note', noteText))}" placeholder="里程碑备注（永久写进时间线）">` });
        }
        // 邮件里的开始 / 结束 / 完成期限三个时间字段。
        // 在网页端被归到「关键时间」的对应类型——scheduleAt 按邮件类型判面试还是笔试测评。
        // v4.24.0：两个字段都改成「日期 + 可用时刻留空」两个控件（与关键时间编辑器同构），
        // 因为「截止」不再被硬编码成全天，而邮件里两种情况都常见（"9/17 18:00 前" / "9/17 前"）。
        const schedType = mailScheduleType(s);
        // 时刻控件的回填：优先用**草稿**（用户已经改过的值），没有草稿才用 AI 值里的时刻。
        // 注意不能写成 timePartOf(ed(key, '')) —— 草稿里存的本身就是 'HH:mm'，
        // 再取一次 timePartOf（只在含 'T' 时才返回时刻）会把用户改的时刻清空。
        const timeInput = (key, label, source) => {
          const fallback = timePartOf(source);
          const raw = String(draft[key] != null ? draft[key] : fallback);
          return `<input class="control mail-ed mail-ed-time" type="time" data-mail-edit="${key}" value="${escapeHtml(raw.slice(0, 5))}" aria-label="${escapeHtml(label)}">`;
        };
        if (p.scheduleAt) {
          const sv = splitEventAt(ed('scheduleAt', p.scheduleAt));
          fields.push({ key: 'scheduleAt', label: `开始时间（${schedType}）`, editor: `<input class="control mail-ed" type="date" data-mail-edit="scheduleAt" value="${escapeHtml(sv.at.slice(0, 10))}">${timeInput('scheduleAtTime', '开始时刻，留空表示只知道日期', p.scheduleAt)}${p.scheduleEndAt ? timeInput('scheduleEndTime', '结束时刻', p.scheduleEndAt) : ''}` });
        }
        // 截止时间：笔试/测评邮件里最有用的那个时间（"链接 X 日失效"、"请在 X 日前完成"），
        // v4.16.0 补齐，v4.19.0 起写成一条「截止」类型的关键时间，参与倒计时与排序。
        // v4.24.0：相对表达（"3 日内"）由 Action 侧换算成绝对时间并回报 deadlineSource=relative，
        // 这里必须**标出来**——否则一个推算出来的日期看起来和邮件里写死的毫无区别。
        if (p.deadline) {
          const dv = splitEventAt(ed('deadline', p.deadline));
          const relative = String(p.deadlineSource || '') === 'relative';
          const src = relative
            ? `<span class="mail-ed-src is-relative" title="${escapeHtml(p.deadlineExpr ? `AI 按收信时间推算出这个时间：邮件原文写的是「${p.deadlineExpr}」` : 'AI 按收信时间推算出来的，邮件里没有写死的日期')}">按邮件推算</span>`
            : '<span class="mail-ed-hint">写入台账「关键时间 · 截止」，参与倒计时与排序</span>';
          fields.push({ key: 'deadline', label: '截止时间', editor: `<input class="control mail-ed" type="date" data-mail-edit="deadline" value="${escapeHtml(dv.at.slice(0, 10))}">${timeInput('deadlineTime', '时刻，留空表示只知道日期', p.deadline)}${src}` });
        }
        if (p.recentSchedule) fields.push({ key: 'recentSchedule', label: '最近安排', editor: `<input class="control mail-ed mail-ed-wide" type="text" maxlength="100" data-mail-edit="recentSchedule" value="${escapeHtml(ed('recentSchedule', p.recentSchedule))}">` });
        if (p.nextAction) fields.push({ key: 'nextAction', label: '下一步行动', editor: `<input class="control mail-ed mail-ed-wide" type="text" maxlength="100" data-mail-edit="nextAction" value="${escapeHtml(ed('nextAction', p.nextAction))}">` });
        const fieldsHtml = fields.length
          ? `<div class="mail-fields">${fields.map(f => `<div class="mail-field" data-field="${f.key}"><label class="mail-field-check"><input type="checkbox" data-mail-field="${f.key}" ${checked ? 'checked' : ''}><span>${escapeHtml(f.label)}</span></label><div class="mail-field-edit">${f.editor}</div></div>`).join('')}<div class="mail-fields-foot"><span class="mail-fields-note">改动会写入<strong>已勾选的全部目标台账</strong>；只在本次会话内保留。</span><button class="text-button" type="button" data-mail-action="reset-fields" data-mail-id="${escapeHtml(s.id)}">还原 AI 原值</button></div></div>`
          : '<div class="mail-fields mail-fields-empty">这封邮件没有可直接应用的字段。</div>';

        const manualTargetIds = mailManualTargets.get(String(s.id)) || [];
        // 自动匹配只是候选，不应阻断用户新建记录：机构名、子公司名或相似企业名
        // 都可能让候选算法命中错误台账。已有候选时提供「应用 / 重新选择 / 新建」
        // 三条路径；没有候选时提供「选择 / 新建」。手动关联后仍保留重新选择和新建，
        // 避免一次误选把邮件卡片锁死在「应用所选」状态。
        const primaryBtn = matches.length === 0 && !manualTargetIds.length
          ? `<button class="btn btn-small btn-primary" data-mail-action="select-target" data-mail-id="${escapeHtml(s.id)}" type="button">选择已有记录</button><button class="btn btn-small" data-mail-action="new" data-mail-id="${escapeHtml(s.id)}" type="button">新建记录</button>`
          : `<button class="btn btn-small btn-primary" data-mail-action="apply" data-mail-id="${escapeHtml(s.id)}" type="button">应用所选</button><button class="btn btn-small" data-mail-action="select-target" data-mail-id="${escapeHtml(s.id)}" type="button">重新选择记录</button><button class="btn btn-small" data-mail-action="new" data-mail-id="${escapeHtml(s.id)}" type="button">新建记录</button>`;

        return `<article class="mail-card${lowConf ? ' low-conf' : ''}" data-mail-id="${escapeHtml(s.id)}">
          <div class="mail-card-top">
            <span class="mail-type" data-type="${escapeHtml(s.emailType || '其它')}">${escapeHtml(s.emailType || '其它')}</span>
            <span>${mailSeasonId(s) ? AJA.getSeasonLabel(mailSeasonId(s)) : escapeHtml(s.seasonEvidence || '') + ' 待确认'}</span><span class="mail-company">${escapeHtml(s.company || '（未识别公司）')}</span>
            ${s.position ? `<span class="mail-position">${escapeHtml(s.position)}</span>` : ''}
            ${s.stage ? `<span class="badge" data-stage="${escapeHtml(s.stage)}">${escapeHtml(s.stage)}</span>` : ''}
            <span class="mail-conf${lowConf ? ' low' : ''}" title="${lowConf ? '低置信，请仔细核对后再应用' : 'AI 判定置信度'}">置信度 ${Math.round(conf * 100)}%</span>
          </div>
          ${s.subject ? `<div class="mail-subject">${escapeHtml(s.subject)}</div>` : ''}
          ${s.summary ? `<div class="mail-summary">${escapeHtml(s.summary)}</div>` : ''}
          <div class="mail-meta">${escapeHtml(s.from || '')}${s.receivedAt ? ` · ${escapeHtml(formatClock(s.receivedAt) || '')}` : ''}</div>
          ${matchHtml}
          ${fieldsHtml}
          <div class="mail-actions">${primaryBtn}<button class="btn btn-small" data-mail-action="dismiss" data-mail-id="${escapeHtml(s.id)}" type="button">忽略</button></div>
        </article>`;
      }

      // 丢弃明细 HTML（状态栏 ok 分支用）。from / subject 一律走 escapeHtml：
      // 邮件主题可以含任意 HTML，直接拼接等于给外部发件人一个注入本页面的入口。
      // 复用 error 分支已有的 .mail-help 折叠样式，不新增交互范式。
      function mailDroppedHtml(stats) {
        if (!stats) return '';
        const pairs = [
          ['noise-from', stats.noiseFrom],
          ['noise-subject', stats.noiseSubject],
          ['no-keyword', stats.noKeyword],
          ['ai-not-recruit', stats.aiNotRecruit],
          ['low-conf', stats.lowConf],
          ['ai-error', stats.aiError]
        ].filter(pair => Number(pair[1]) > 0);
        const countsHtml = pairs.length
          ? `<div class="drop-counts">${pairs.map(pair => `<span>${escapeHtml(describeDropReason(pair[0]))} <b>${Number(pair[1])}</b></span>`).join('')}</div>`
          : '';
        const listHtml = stats.recent.length
          ? `<ul class="drop-list">${stats.recent.map(item => `<li>
              <div class="drop-mail"><b>${escapeHtml(String(item.from || '（无发件人）'))}</b>${escapeHtml(String(item.subject || '（无主题）'))}</div>
              <div class="drop-meta">#${escapeHtml(String(item.uid || '0'))} · ${escapeHtml(describeDropReason(item.reason))}</div>
            </li>`).join('')}</ul>`
          : '';
        return `<details class="mail-help"><summary>本次丢弃 ${stats.total} 封，怀疑漏了可以展开看</summary>${countsHtml}${listHtml}<div class="drop-note">丢弃只发生在自动预筛与 AI 判定阶段，被丢的邮件不会进建议队列，也不影响你已投递的记录。若发现某封招聘邮件被误丢：在 autumn-mail-sync 仓库手动运行 mail-sync、填 <code>UID_FROM</code>（回溯起点，见下方邮件编号）重新扫描即可捞回——常规增量运行不会回头看已被水位越过的邮件。</div></details>`;
      }

      function renderMailView() {
        const list = $('#mailList');
        const bar = $('#mailStatusBar');
        if (!list || !bar) return;

        if (!syncConfig.token) {
          bar.className = 'mail-statusbar warning';
          bar.innerHTML = '<strong>需先开启云同步</strong>邮件建议随云同步从你的私有 Gist 读取。请到「工具 → 云同步」开启后再回到这里。';
          list.innerHTML = '';
          return;
        }
        if (mailNeedKey) {
          bar.className = 'mail-statusbar warning';
          bar.innerHTML = '<strong>邮件建议已加密</strong>当前「邮件解密密钥」与同步口令都解不开这个文件。到「工具 → 云同步」填入与 Action 的 <code>MAIL_ENC_KEY</code> 完全相同的密钥即可（把 Action 的 <code>MAIL_ENC_KEY</code> 设成与同步口令同一串，这里留空也行）。保存后会自动重新读取。';
          list.innerHTML = '';
          return;
        }
        if (mailMeta && mailMeta.lastStatus === 'error') {
          bar.className = 'mail-statusbar error';
          bar.innerHTML = `<strong>上次邮件同步失败</strong>${escapeHtml(mailMeta.lastError || '未知错误')} <a class="btn btn-small btn-soft mail-retry-link" href="https://github.com/ZixuanYan/autumn-mail-sync/actions/workflows/mail-sync.yml" target="_blank" rel="noopener"><span class="icon"><svg><use href="#i-external"/></svg></span>打开重试 Action</a><details class="mail-help"><summary>怎么修复？</summary><ol><li>最常见：改过 QQ 密码后 <strong>16 位授权码失效</strong> → 到 QQ 邮箱重新生成，更新私有仓库 autumn-mail-sync 的 QQ_AUTHCODE Secret。</li><li>AI 超额/密钥无效 → 检查 AI_API_KEY / AI_BASE_URL / AI_MODEL。</li><li>被 QQ 风控（Unsafe Login）→ 需把定时任务迁到国内宿主。</li><li>修复后打开上面的 Action，勾选 <code>RETRY_FAILED</code> 后运行；完成后回本页点「重新读取」。</li></ol></details>`;
        } else if (mailMeta) {
          bar.className = 'mail-statusbar ok';
          // 丢弃统计（v4.6.1）：老 Gist 文件没有 lastDropped、或本次一封没丢时 normalizeDropStats 返回 null，
          // 这一段就不出现，状态栏与 v4.6.0 完全一致。
          const drops = normalizeDropStats(mailMeta.lastDropped);
          bar.innerHTML = `<strong>已读取邮件建议</strong>上次运行 ${escapeHtml(formatClock(mailMeta.lastRunAt) || '—')} · 本次新增 ${Number(mailMeta.newCount) || 0} 封 · 云端候选 ${Number(mailMeta.pendingCount) || 0} 条 · 当前待复核 ${visibleMailSuggestions().length} 条${drops ? ` · 丢弃 ${drops.total} 封` : ''}${mailDroppedHtml(drops)}`;
        } else {
          bar.className = 'mail-statusbar';
          bar.innerHTML = '<strong>暂无邮件建议</strong>定时任务可能还没运行，或你的 Gist 里还没有 mail-suggestions.json。确认 autumn-mail-sync 的 mail-sync 已跑通后，点「重新读取」。';
        }

        if (!mailSuggestions.length) {
          list.innerHTML = '<div class="mail-empty">没有待复核的邮件建议。已应用 / 已忽略的不会再出现在本机。</div>';
          return;
        }
        list.innerHTML = visibleMailSuggestions().map(mailCardHtml).join('') || '<p>当前招聘季没有待复核邮件。</p>';
      }

      function restoreMailState(state) {
        for (const key of ['appliedIds','dismissedIds']) mailState[key] = Array.isArray(state[key]) ? state[key].map(String) : [];
        saveMailState(); refilterMail();
      }
      function markMailApplied(id) {
        const sid = String(id);
        if (!mailState.appliedIds.includes(sid)) mailState.appliedIds.push(sid);
        mailSuggestions = mailSuggestions.filter(s => String(s.id) !== sid);
        saveMailState();
        scheduleSyncPush(); // 跨设备：把已应用状态推上云，其它设备同步后不再重复显示
      }
      function markMailDismissed(id) {
        const sid = String(id);
        if (!mailState.dismissedIds.includes(sid)) mailState.dismissedIds.push(sid);
        mailSuggestions = mailSuggestions.filter(s => String(s.id) !== sid);
        saveMailState();
        scheduleSyncPush(); // 跨设备：把已忽略状态推上云
      }

      // 应用所选字段到匹配记录：里程碑走 setTimeline，其余字段直接赋值 → saveRecords（触发快照+云同步）
      function applyMailSuggestion(id) {
        const s = mailSuggestions.find(x => String(x.id) === String(id));
        if (!s) return;
        const card = document.querySelector(`.mail-card[data-mail-id="${CSS.escape(String(id))}"]`);
        if (!card) return;
        // 目标可以是多条（多选）。单命中那一支仍走 .mail-match.single 的 data-target-id。
        const manualTargetIds = mailManualTargets.get(String(id)) || [];
        const targetIds = manualTargetIds.length
          ? manualTargetIds.slice()
          : [...card.querySelectorAll('.mail-target-check:checked')].map(i => i.value);
        if (!targetIds.length) {
          const single = card.querySelector('.mail-match.single');
          if (single && single.dataset.targetId) targetIds.push(single.dataset.targetId);
        }
        const targets = targetIds.map(tid => records.find(r => r.id === tid)).filter(Boolean);
        if (!targets.length) { showToast('请先勾选至少一条目标台账，或改用「新建记录」'); return; }

        const checked = new Set([...card.querySelectorAll('input[data-mail-field]:checked')].map(i => i.dataset.mailField));
        if (!checked.size) { showToast('请至少勾选一个要应用的字段'); return; }

        const p = s.proposed && typeof s.proposed === 'object' ? s.proposed : {};
        const mile = p.milestone && typeof p.milestone === 'object' ? p.milestone : {};
        // 一律以**输入框当前值**为准（用户可能已经就地改过），不再直接读 s.proposed。
        const readEd = key => {
          const el = card.querySelector(`[data-mail-edit="${key}"]`);
          return el ? String(el.value || '').trim() : '';
        };
        const edStage = checked.has('milestone') ? (readEd('milestone.stage') || mile.stage) : '';
        const edAt = checked.has('milestone') ? readEd('milestone.at') : '';
        // 写前校验：里程碑进了时间线就是永久的，而时间线是按日期排序的真相源，
        // 空日期会打乱排序、空阶段会让这条里程碑被 sanitizeTimeline 直接丢掉。
        // 拦在循环之前，避免"改了一半才发现不合法"（前几条已写入、后面没写）。
        if (checked.has('milestone')) {
          if (!edStage) { showToast('里程碑需要选一个阶段'); return; }
          if (!edAt) { showToast('里程碑需要一个日期——邮件没给时间时这里是收信日兜底值，请按实际情况填'); return; }
        }
        let milestoneApplied = false;
        let offerHit = false;
        for (const rec of targets) {
          if (checked.has('milestone') && edStage) {
            // 此前这里是 `mile.at || localDateInput(new Date())` —— 与 Action 侧的
            // `n.scheduleDate || receivedDate(mail)` 构成**两处**静默兜底，
            // 只修 Action 那一处的话，网页端会继续用"今天"顶替。现在不猜：
            // 缺日期已被上面的校验拦下。
          setTimeline(rec, [...(rec.timeline || []), { stage: edStage, at: edAt, atSource: mile.atSource || 'email', note: readEd('milestone.note') || mile.note || '邮件' }]);
            milestoneApplied = true;
          }
          // v4.24.0：开始/截止都是「日期 + 可选时刻」两个控件，先合成 at 再写事件
          const schedAt = joinEventAt(readEd('scheduleAt'), readEd('scheduleAtTime'));
          const schedEndAt = joinEventAt(readEd('scheduleAt'), readEd('scheduleEndTime'));
          if (checked.has('scheduleAt') && schedAt) {
            // 旧版可能把同一场区间的结束时刻错误写成「截止」事件；新建议明确没有 deadline 时清掉这条同邮件旧事件。
            const staleDeadlineSource = eventSourceId(s, TIME_EVENT_DEADLINE);
            if (!readEd('deadline') && staleDeadlineSource) {
              rec.events = sanitizeEvents((Array.isArray(rec.events) ? rec.events : []).filter(ev => String(ev.sourceId || '') !== staleDeadlineSource));
            }
            const related = rec.timeline.slice().reverse().find(m => m.stage === edStage) || null;
            upsertEvent(rec, mailScheduleType(s), schedAt, eventSourceId(s, mailScheduleType(s)), mailIdOf(s), schedEndAt, related && related.id, related && related.stage);
          }
          const dlAt = joinEventAt(readEd('deadline'), readEd('deadlineTime'));
          if (checked.has('deadline') && dlAt) {
            const related = rec.timeline.slice().reverse().find(m => m.stage === edStage) || null;
            upsertEvent(rec, TIME_EVENT_DEADLINE, dlAt, eventSourceId(s, TIME_EVENT_DEADLINE), mailIdOf(s), '', related && related.id, related && related.stage);
          }
          if (checked.has('recentSchedule') && readEd('recentSchedule')) rec.recentSchedule = readEd('recentSchedule');
          if (checked.has('nextAction') && readEd('nextAction')) rec.nextAction = readEd('nextAction');
          // v4.20.0：把邮件本身挂到记录上（不只是它的字段）。应用后建议卡片会被 appliedIds
          // 过滤掉，这条引用是日后回看"这条投递的邮件在哪"的唯一入口。
          linkMailToRecord(rec, s);
          rec.updatedAt = Date.now();
          if (edStage === 'Offer' || rec.stage === 'Offer') offerHit = true;
        }

        // 只存一次：循环里逐条 saveRecords 会触发 N 次 localStorage 写入 + N 次
        // scheduleSyncPush（云同步推送判定），既浪费又可能与自己的上一次推送竞争。
        if (saveRecords(targets.length > 1
          ? `已按邮件更新 ${targets.length} 条台账：${targets[0].company}`
          : `已按邮件更新：${targets[0].company}`) === false) return;
        // v4.22.0：把邮件正文归档（同一封只存一份，多目标共享）。v4.23.0 起无条件归档正文。
        mailArchive = archiveSuggestionMail(mailArchive, s);
        markMailApplied(id);
        mailManualTargets.delete(String(id));
        mailDrafts.delete(String(id));   // 已应用，草稿作废（否则下次这封邮件再出现会带着旧改动）
        render();
        for (const rec of targets) flashRow(rec.id);
        renderMailView();
        updateMailBadge();
        if (milestoneApplied && offerHit) playOfferStamp();
      }

      function mailTargetRecords(id) {
        const sid = String(id);
        const s = mailSuggestions.find(x => String(x.id) === sid);
        const card = document.querySelector(`.mail-card[data-mail-id="${CSS.escape(sid)}"]`);
        if (!s || !card) return { suggestion: s, targets: [] };
        const manual = mailManualTargets.get(sid) || [];
        const ids = manual.length ? manual : [...card.querySelectorAll('.mail-target-check:checked')].map(i => i.value);
        if (!ids.length) {
          const single = card.querySelector('.mail-match.single');
          if (single && single.dataset.targetId) ids.push(single.dataset.targetId);
        }
        return { suggestion: s, targets: ids.map(id => records.find(r => r.id === id)).filter(Boolean) };
      }

      function mailLinkCandidates(query) {
        const q = String(query || '').trim().toLocaleLowerCase('zh-CN');
        return (Array.isArray(records) ? records : [])
          .filter(record => {
            if (!q) return true;
            const haystack = [record.company, record.orgUnit, record.position, record.city, record.stage]
              .map(value => String(value || '').toLocaleLowerCase('zh-CN')).join(' ');
            return haystack.includes(q);
          })
          .slice()
          .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
      }

      function renderMailLinkCandidates() {
        const list = $('#mailLinkList');
        if (!list) return;
        const selected = new Set(mailManualTargets.get(String(mailLinkDialogId)) || []);
        const rows = mailLinkCandidates($('#mailLinkSearch')?.value);
        list.innerHTML = rows.length
          ? rows.map(record => {
            const label = `${record.company || '未填写公司'} · ${positionWithUnit(record.position || '未填写岗位', record.orgUnit, true)}`;
            const detail = [AJA.getSeasonLabel(record.seasonId),record.city, record.stage, record.applicationDate].filter(Boolean).join(' · ');
            return `<label class="mail-link-item"><input type="checkbox" value="${escapeHtml(record.id)}"${selected.has(String(record.id)) ? ' checked' : ''}><span><strong>${escapeHtml(label)}</strong><small>${escapeHtml(detail || '暂无城市、阶段或投递日期')}</small></span></label>`;
          }).join('')
          : '<div class="mail-link-empty">没有找到匹配的投递记录</div>';
      }

      function openMailLinkDialog(id) {
        const s = mailSuggestions.find(x => String(x.id) === String(id));
        if (!s) return;
        mailLinkDialogId = String(id);
        if (!mailManualTargets.has(mailLinkDialogId)) mailManualTargets.set(mailLinkDialogId, []);
        $('#mailLinkSearch').value = '';
        $('#mailLinkHint').textContent = `邮件识别为「${s.company || '未填写公司'}${s.position ? ` · ${s.position}` : ''}」。请选择要关联的已有投递记录，可同时选择多个岗位。`;
        renderMailLinkCandidates();
        $('#mailLinkDialog').showModal();
      }

      function selectedMailLinkIds() {
        return [...$('#mailLinkList').querySelectorAll('input[type="checkbox"]:checked')].map(input => input.value);
      }

      function closeMailLinkDialog() {
        if ($('#mailLinkDialog').open) $('#mailLinkDialog').close();
        mailLinkDialogId = '';
      }

      function finishManualMailLink(mode) {
        const id = String(mailLinkDialogId || '');
        const s = mailSuggestions.find(x => String(x.id) === id);
        const ids = selectedMailLinkIds();
        if (!s || !ids.length) { showToast('请至少选择一条投递记录'); return; }
        mailManualTargets.set(id, ids);
        closeMailLinkDialog();
        if (mode === 'apply') {
          renderMailView();
          applyMailSuggestion(id);
          return;
        }
        const targets = ids.map(targetId => records.find(record => String(record.id) === String(targetId))).filter(Boolean);
        for (const record of targets) {
          linkMailToRecord(record, s);
          record.updatedAt = Date.now();
        }
        if (saveRecords(targets.length > 1 ? `已关联邮件到 ${targets.length} 条投递记录` : `已关联邮件到：${targets[0].company}`) === false) return;
        mailArchive = archiveSuggestionMail(mailArchive, s);
        markMailApplied(id);
        mailManualTargets.delete(id);
        renderMailView();
        updateMailBadge();
        showToast(targets.length > 1 ? `已关联 ${targets.length} 条投递记录` : '已关联投递记录');
      }

      function dismissMailSuggestion(id) {
        markMailDismissed(id);
        mailDrafts.delete(String(id));
        renderMailView();
        updateMailBadge();
        showToast('已忽略这封邮件建议（仅本机不再显示）');
      }

      // 0 命中：预填邮件信息走现有「新增投递」弹窗人工补全；保存成功后（submitForm）才标记该建议为已应用
      function openMailSeedDialog(id) {
        const s = mailSuggestions.find(x => String(x.id) === String(id));
        if (!s) return;
        const p = s.proposed && typeof s.proposed === 'object' ? s.proposed : {};
        const mile = p.milestone && typeof p.milestone === 'object' ? p.milestone : {};
        const today = localDateInput(new Date());
        const seed = normalizeRecord({
          seasonId:mailSeasonId(s),
          company: s.company || '',
          position: s.position || '',
          city: '',
          applicationDate: mile.at || today,
          events: [
            ...(p.scheduleAt ? [splitEventAt(p.scheduleAt)].map(x => ({ id: cryptoId(), type: mailScheduleType(s), at: x.at, endAt: p.scheduleEndAt ? splitEventAt(p.scheduleEndAt).at : '', allDay: x.allDay })) : []),
            ...(p.deadline ? [splitEventAt(p.deadline)].map(x => ({ id: cryptoId(), type: TIME_EVENT_DEADLINE, at: x.at, allDay: x.allDay })) : [])
          ],
          recentSchedule: p.recentSchedule || '',
          nextAction: p.nextAction || '',
          stage: mile.stage || '已投递',
          // v4.22.0：新建记录同样把邮件挂上（带 mailId），保存成功后才真正落库 + 归档正文
          mailRefs: [{
            mailId: mailIdOf(s), uid: s.sourceUid, subject: s.subject, from: s.from,
            receivedAt: s.receivedAt, emailType: s.emailType, summary: s.summary,
            linkedAt: new Date().toISOString()
          }],
          timeline: mile.stage ? [{ stage: mile.stage, at: mile.at || today, note: mile.note || '邮件' }] : undefined
        });
        pendingMailSeedId = String(id);
        openDialog(null, seed);
        showToast('已预填邮件信息，请补全城市/岗位等后保存');
      }

      // ---- 邮件设置面板：读写 Gist 的 mail-config.json（非密钥项）+ 本机解密密钥（C）----
      function currentMailConfig() {
        const c = mailConfig && typeof mailConfig === 'object' ? mailConfig : {};
        const num = (v, fb) => (String(v == null ? '' : v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : fb);
        return {
          keywords: (typeof c.keywords === 'string' && c.keywords.trim()) ? c.keywords : MAIL_CFG_DEFAULTS.keywords,
          minConfidence: num(c.minConfidence, MAIL_CFG_DEFAULTS.minConfidence),
          sinceDays: num(c.sinceDays, MAIL_CFG_DEFAULTS.sinceDays),
          maxPerRun: num(c.maxPerRun, MAIL_CFG_DEFAULTS.maxPerRun),
          minIntervalHours: num(c.minIntervalHours, MAIL_CFG_DEFAULTS.minIntervalHours),
          enabled: c.enabled === false ? false : true,
          promptExtra: typeof c.promptExtra === 'string' ? c.promptExtra : MAIL_CFG_DEFAULTS.promptExtra,
          // 整体替换提示词（v4.7.0）：只接受字符串，其它类型（Gist 被手改成数字/null）一律回落空串=用内置
          promptOverride: typeof c.promptOverride === 'string' ? c.promptOverride.slice(0, 4000) : MAIL_CFG_DEFAULTS.promptOverride
        };
      }

      // 展示 Action 上次运行时写入云端的、**真正生效**的完整提示词（meta.promptSnapshot）。
      // 为什么不在前端硬编码一份提示词文本：那样 Action 侧改了提示词后，这里展示的就是过期的副本，
      // 而这种漂移无法被任何测试发现（前端副本与 Action 源码之间没有约束关系）。
      // 让 Action 把它实际发出去的那一份写进 meta，展示就永远等于生效值——
      // test/integration.js 有一条断言钉死这个等价关系（快照必须与 AI 请求体里的 system prompt 逐字相同）。
      function renderPromptSnapshot() {
        const wrap = $('#mailPromptSnapshotWrap'), body = $('#mailPromptSnapshot'), note = $('#mailPromptSnapshotNote');
        if (!wrap || !body) return;
        const snap = String((mailMeta && mailMeta.promptSnapshot) || '').trim();
        if (!snap) {
          // 旧版 Action（<0.4.0）写的 meta 里没有这个字段：整块隐藏，不给用户看一个空框
          wrap.hidden = true;
          body.textContent = '';
          if (note) note.textContent = '';
          return;
        }
        wrap.hidden = false;
        // 必须用 textContent：提示词里含 < > 「」 等字符，用 innerHTML 会把它们当标签解析
        body.textContent = snap;
        if (note) {
          const at = mailMeta && mailMeta.lastRunAt ? (formatClock(mailMeta.lastRunAt) || '') : '';
          note.textContent = `这是 Action 上次运行${at ? `（${at}）` : ''}实际发给 AI 的完整内容，由 Action 自己写入云端，因此与真正生效的版本永远一致。末尾「输出契约 · 不可覆盖」那一段无法被上面的替换框删掉。修改后需等 Action 下次运行，这里才会更新。`;
        }
      }

      function openMailSettings() {
        if (!syncConfig.token) { openSyncDialog(); showToast('请先开启云同步，再配置邮件提醒'); return; }
        const c = currentMailConfig();
        $('#mailCfgKeywords').value = c.keywords;
        $('#mailCfgMinConf').value = c.minConfidence;
        $('#mailCfgSinceDays').value = c.sinceDays;
        $('#mailCfgMaxPerRun').value = c.maxPerRun;
        $('#mailCfgInterval').value = c.minIntervalHours;
        $('#mailCfgEnabled').checked = c.enabled;
        $('#mailCfgPrompt').value = c.promptExtra;
        $('#mailCfgPromptOverride').value = c.promptOverride;
        renderPromptSnapshot();
        const st = $('#mailCfgStatus');
        st.className = 'capture-status';
        st.textContent = mailConfig ? '已加载云端配置（mail-config.json）。' : '尚未保存过配置，当前为默认值。';
        $('#mailSettingsDialog').showModal();
      }

      // 生成一把随机密钥填进「云同步」弹窗的邮件解密密钥框（v4.23.0 从邮件设置搬过来）
      function generateMailEncKey() {
        const bytes = crypto.getRandomValues(new Uint8Array(24));
        const value = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
        $('#syncMailKeyInput').value = value;
        $('#syncMailKeyInput').type = 'text'; // 刚生成的要能看见、能复制到 Action 的 Secret
        const st = $('#syncStatus');
        st.className = 'capture-status';
        st.textContent = '已生成密钥。请把这串密钥填进 autumn-mail-sync 仓库的 MAIL_ENC_KEY Secret（两端必须完全一致才能解密），或改为把它当作同步口令、这里留空。';
      }

      async function saveMailSettings() {
        if (!syncConfig.token) { showToast('请先开启云同步'); return; }
        const st = $('#mailCfgStatus');
        const clampNum = (v, min, max, fb) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fb; };
        const cfgObj = {
          keywords: String($('#mailCfgKeywords').value || '').trim().slice(0, 2000) || MAIL_CFG_DEFAULTS.keywords,
          minConfidence: clampNum($('#mailCfgMinConf').value, 0, 1, MAIL_CFG_DEFAULTS.minConfidence),
          sinceDays: Math.round(clampNum($('#mailCfgSinceDays').value, 1, 365, MAIL_CFG_DEFAULTS.sinceDays)),
          maxPerRun: Math.round(clampNum($('#mailCfgMaxPerRun').value, 1, 200, MAIL_CFG_DEFAULTS.maxPerRun)),
          minIntervalHours: Math.round(clampNum($('#mailCfgInterval').value, 0, 168, MAIL_CFG_DEFAULTS.minIntervalHours)),
          enabled: $('#mailCfgEnabled').checked,
          promptExtra: String($('#mailCfgPrompt').value || '').trim().slice(0, 2000),
          // 清空即恢复内置提示词：Action 侧 applyMailConfigOverrides 见到空串会回落到 DEFAULT_PROMPT_BODY
          promptOverride: String($('#mailCfgPromptOverride').value || '').trim().slice(0, 4000),
          updatedAt: new Date().toISOString()
        };
        // 解密密钥不在这里（v4.23.0 起在「云同步」弹窗，与同步口令同页）；它只存本机，也绝不写进 mail-config.json
        st.className = 'capture-status';
        st.textContent = '正在保存到你的私有 Gist…';
        try {
          await resolveSyncGist();
          // 只 PATCH mail-config.json 一个文件，不碰 vault / mail-suggestions（按文件互不覆盖）
          await gistRequest(`/gists/${syncConfig.gistId}`, {
            method: 'PATCH',
            body: JSON.stringify({ files: { [MAIL_CONFIG_FILENAME]: { content: JSON.stringify(cfgObj, null, 2) } } })
          });
          mailConfig = cfgObj;
          st.className = 'capture-status success';
          st.textContent = '已保存。Action 下次运行按新配置执行。';
          showToast('邮件设置已保存');
          $('#mailSettingsDialog').close();
        } catch (error) {
          st.className = 'capture-status error';
          st.textContent = `保存失败：${error.message || error}`;
        }
      }

      // ================= 视图路由：#/view 形式，旧锚点 #view 自动重定向 =================
      const VIEW_META = {
        overview: { kicker: 'DASHBOARD', title: '投递总览', subtitle: '统计与洞察——从银十到金九，每一步都在这里' },
        calendar: { kicker: 'CALENDAR', title: '日历', subtitle: '月历定位日期，右侧专注查看当天全部安排' },
        records: { kicker: 'PIPELINE', title: '投递记录', subtitle: '表格与看板双视图——搜索、筛选、排序、拖拽推进都在这里' },
        offers: { kicker: 'OFFERS', title: 'Offer 对比', subtitle: '集中维护 Offer 状态、薪资与评分，辅助做出选择' },
        resume: { kicker: 'PROFILE', title: '我的简历', subtitle: '字段名即填表匹配名——用常用名命中率最高' },
        tools: { kicker: 'TOOLBOX', title: '工具', subtitle: '截图识别、数据安全与云同步集中在此' },
        mail: { kicker: 'INBOX', title: '邮件提醒', subtitle: '招聘邮件解析结果，逐项复核后并入台账' }
      };
      // records 恢复为独立视图（更早版本本就是，v4.4.0 曾并入总览并重定向，v4.8.0 拆回）；
      // upcoming（未来安排）v4.29.0 起随面板搬到日历页，旧书签重定向过去。
      const ROUTE_ALIASES = { overview: 'overview', calendar: 'calendar', records: 'records', offers: 'offers', resume: 'resume', tools: 'tools', mail: 'mail', upcoming: 'calendar' };

      // ================= 日历视图（v4.27.0，v4.28.0 扩展）：关键时间按日落格 =================
      // 浏览位置（停在哪个月）存模块变量：切走再切回不丢；刷新页面回当月——
      // 这只是浏览状态而非值得跨设备记住的偏好，不进 uiPrefs。
      let calViewYear = 0;
      let calViewMonth = 0; // 0-11
      // 单日日程的选中日（ISO YYYY-MM-DD）：空串 = 今天（默认态）；非空 = 用户选中的日期。
      // 右栏始终只展示这一天的全部安排（含已完成），不再混入未来 7 天与全局逾期组。
      let calSelectedDate = '';

      function calendarShiftMonth(delta) {
        const now = new Date();
        const active = (calSelectedDate && parseDay(calSelectedDate)) || now;
        const d = new Date(calViewYear, calViewMonth + delta, 1);
        calViewYear = d.getFullYear();
        calViewMonth = d.getMonth();
        // 翻月后选中目标月的同一日；遇到 31→2 月则夹到当月最后一天。
        // 否则月历已翻到别处、右栏却突然回到今天，会出现两个互不相关的日期上下并排。
        const day = Math.min(active.getDate(), new Date(calViewYear, calViewMonth + 1, 0).getDate());
        const iso = localDateInput(new Date(calViewYear, calViewMonth, day));
        calSelectedDate = iso === localDateInput(now) ? '' : iso;
        renderCalendarView();
      }

      // 点任意日期都切换为该日的单日详情；跨月补位格会同时切到对应月份。
      // 再点同一天不收起——右栏没有“无选择”状态，默认态就是今天。
      function calSelectDay(iso) {
        const d = parseDay(iso);
        if (!d) return;
        calViewYear = d.getFullYear();
        calViewMonth = d.getMonth();
        calSelectedDate = iso === localDateInput(new Date()) ? '' : iso;
        renderCalendarView();
      }

      function renderCalendarView() {
        const records = scopedRecords();
        const grid = $('#calendarGrid');
        if (!grid) return;
        const now = new Date();
        if (!calViewYear) { calViewYear = now.getFullYear(); calViewMonth = now.getMonth(); }
        const title = $('#calMonthTitle');
        if (title) title.textContent = `${calViewYear}年${calViewMonth + 1}月`;
        // 关键时间按日分组一次算好，渲染每格时按 iso 取；
        // v4.31.0：先做邮件聚合——同一封邮件写给同公司多个岗位的同一场安排（同 mailId 同日同类型）
        // 折成一条，月历与日程流都不再出现 3 条一模一样的「笔试 19:00」。
        const byDate = new Map();
        const monthKey = `${calViewYear}-${String(calViewMonth + 1).padStart(2, '0')}`;
        let monthTotal = 0;
        let monthDeadline = 0;
        let monthDone = 0;
        for (const item of aggregateCalendarItems(collectCalendarEvents(records, now))) {
          if (!byDate.has(item.date)) byDate.set(item.date, []);
          byDate.get(item.date).push(item);
          if (item.date.startsWith(monthKey)) {
            monthTotal += 1;
            if (item.kind === 'deadline') monthDeadline += 1;
            if (item.settled || item.terminal) monthDone += 1;
          }
        }
        const summary = $('#calMonthSummary');
        if (summary) summary.textContent = monthTotal
          ? `本月 ${monthTotal} 项（截止 ${monthDeadline} · 已完成 ${monthDone}）· `
          : '本月暂无安排 · ';
        // v4.30.0：月格降级为「定位器」——宽屏排文字 chip（时刻 + 公司两段），窄屏只排事件圆点
        //（CSS 按断点切换显示）。每格最多 3 条「要行动」的条目，溢出收进「+N」的 title。
        // 已完成的（settled / 终态）不逐条上格：聚合成一行浅绿「N 条已完成」+ 一颗绿点。
        const MAX_PER_CELL = 3;
        const activeDate = calSelectedDate || localDateInput(now);
        grid.innerHTML = buildMonthGrid(calViewYear, calViewMonth, now).map(cell => {
          const items = byDate.get(cell.iso) || [];
          const open = items.filter(i => !i.settled && !i.terminal);
          const completedCount = items.filter(i => i.settled && !i.terminal).length;
          const withdrawnCount = items.filter(i => i.terminal && i.outcome === 'withdrawn').length;
          const rejectedCount = items.filter(i => i.terminal && i.outcome === 'rejected').length;
          const endedCount = items.filter(i => i.terminal && !i.outcome).length;
          const shown = open.slice(0, MAX_PER_CELL);
          const rest = open.length - shown.length;
          const chips = shown.map(item => {
            const who = item.record.company || '未填公司';
            const agg = item.aggregate;
            const n = agg ? agg.total : 0;
            const eventClock = item.time ? `${item.time}${item.endTime ? `-${item.endTime}` : ''}` : '';
            const full = agg
              ? `${who} 等 ${n} 个岗位 · ${item.type}${eventClock ? ` ${eventClock}` : ''}\n${agg.positions.map(p => `${p.record.company || ''} ${p.record.position || ''}${p.record.orgUnit ? `（${p.record.orgUnit}）` : ''}`).join('\n')}`
              : `${who} · ${item.record.position || '未填岗位'} · ${item.type}${eventClock ? ` ${eventClock}` : ''}`;
            const state = item.overdue ? ' is-overdue' : '';
            // 两段渲染：时刻（截止类无时刻时给类型名）+ 公司名（聚合条目带「等 N 岗」）。
            return `<button class="cal-chip kind-${item.kind}${state}${item.terminal ? ` is-${item.outcome || 'ended'}` : ''}" type="button" data-id="${escapeHtml(item.record.id)}" title="${escapeHtml(full)}"><span class="cal-chip-main">${escapeHtml(eventClock || item.type)}</span><span class="cal-chip-who">${escapeHtml(who)}${n > 1 ? ` 等 ${n} 岗` : ''}</span></button>`;
          }).join('');
          const more = rest > 0
            ? `<span class="cal-more" title="${escapeHtml(open.slice(MAX_PER_CELL).map(i => `${i.record.company || '未填公司'} ${i.type}${i.time ? ` ${i.time}` : ''}`).join('\n'))}">+${rest}</span>`
            : '';
          const stateParts = [[completedCount, '已完成', 'is-settled'], [withdrawnCount, '已放弃', 'is-withdrawn'], [rejectedCount, '被拒', 'is-rejected'], [endedCount, '已结束', 'is-ended']].filter(([count]) => count > 0);
          const doneLine = stateParts.map(([count, label, cls]) => `<button class="cal-done ${cls}" type="button" title="${escapeHtml(`当天有 ${count} 条${label}，点开看明细`)}">${count} 条${label}</button>`).join('');
          const dotMore = open.length > 4 ? `<span class="cal-dot-more">+${open.length - 4}</span>` : '';
          const dots = open.slice(0, 4).map(i => `<i class="cal-dot kind-${i.kind}${i.terminal ? ` is-${i.outcome || 'ended'}` : ''}"></i>`).join('')
            + dotMore
            + stateParts.map(([, , cls]) => `<i class="cal-dot ${cls}"></i>`).join('');
          const hasOverdue = open.some(i => i.overdue);
          const selected = activeDate === cell.iso;
          const label = `${cell.iso}${cell.isToday ? '，今天' : ''}，${items.length ? `${items.length} 项安排` : '没有安排'}`;
          return `<div class="cal-day${cell.inMonth ? '' : ' is-outside'}${cell.isToday ? ' is-today' : ''}${selected ? ' is-selected' : ''}${hasOverdue ? ' has-overdue' : ''}" data-date="${cell.iso}" role="button" tabindex="0" aria-label="${escapeHtml(label)}"${cell.isToday ? ' aria-current="date"' : ''}><span class="cal-day-head"><span class="cal-dayno">${cell.day}</span>${cell.isToday ? '<span class="cal-today-mark">今天</span>' : ''}</span><div class="cal-dots" aria-hidden="true">${dots}</div><div class="cal-items">${chips}${more}${doneLine}</div></div>`;
        }).join('');
        renderCalFlow(byDate);
      }

      // 单日日程（v4.32.0）：默认固定显示今天；点日期后只显示该日，不混入今天、未来日期或全局逾期。
      // 选中日始终展示全量事实（含已完成 / 终态 / 当日逾期），月历负责切换日期。
      // v4.31.0：聚合条目（同一封邮件的多岗位同场安排）单行显示 + 可展开子行 + 批量完成/推进。
      let calFlowExpandedKey = '';

      function flowDayTitle(iso) {
        const parts = iso.split('-').map(Number);
        const d = new Date(parts[0], parts[1] - 1, parts[2]);
        const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
        const diff = daysUntil(d, new Date());
        const prefix = diff === 0 ? '今天 · ' : diff === 1 ? '明天 · ' : '';
        return `${prefix}${parts[1]}月${parts[2]}日 ${WEEKDAYS[d.getDay()]}`;
      }

      function calFlowRow(item) {
        const who = item.record.company || '未填公司';
        const done = item.settled || item.terminal;
        const state = done
          ? `<span class="cal-row-state ${item.terminal ? `is-${item.outcome || 'ended'}` : 'is-settled'}">${item.terminal ? (item.outcome === 'withdrawn' ? '已放弃' : item.outcome === 'rejected' ? '被拒' : '已结束') : '已完成'}</span>`
          : (item.overdue ? '<span class="cal-row-state is-overdue">逾期未处理</span>' : '');
        const eventClock = item.time ? `${item.time}${item.endTime ? `-${item.endTime}` : ''}` : '';
        const full = `${who} · ${item.record.position || '未填岗位'} · ${item.type}${eventClock ? ` ${eventClock}` : ''}`;
        return `<div class="cal-flow-entry"><button class="cal-row kind-${item.kind}" type="button" data-id="${escapeHtml(item.record.id)}" title="${escapeHtml(full)}"><span class="cal-row-time">${escapeHtml(eventClock || '全天')}</span><span class="cal-row-type">${escapeHtml(item.type)}</span><span class="cal-row-who">${escapeHtml(who)}<em>${escapeHtml(item.record.position || '未填岗位')}</em></span>${state}</button></div>`;
      }

      // 聚合条目行：主行（公司 + 覆盖 N 岗位，点击展开/收起）；展开后是每个岗位的子行
      //（点击进各自详情抽屉）与两个批量动作（全部标记完成 / 批量推进）。
      function calFlowAggregateRow(item) {
        const agg = item.aggregate;
        const who = item.record.company || '未填公司';
        const done = item.settled;
        const counts = agg.statusCounts || { pending: 0, completed: agg.doneCount || 0, withdrawn: 0, rejected: 0 };
        const statusText = [[counts.completed, '已完成'], [counts.withdrawn, '已放弃'], [counts.rejected, '被拒']].filter(([count]) => count).map(([count, label]) => `${count} 个${label}`).join(' · ');
        const state = done
          ? `<span class="cal-row-state ${counts.withdrawn && !counts.completed && !counts.rejected ? 'is-withdrawn' : counts.rejected && !counts.completed && !counts.withdrawn ? 'is-rejected' : 'is-settled'}">${statusText || '已结束'}</span>`
          : (item.overdue ? '<span class="cal-row-state is-overdue">逾期未处理</span>' : '');
        const key = `${agg.mailId}|${item.date}|${item.type}` + (item.record.seasonId ? `|${item.record.seasonId}` : '');
        const expanded = calFlowExpandedKey === key;
        const posText = agg.positions.map(p => `${p.record.company || ''} ${p.record.position || ''}${p.record.orgUnit ? `（${p.record.orgUnit}）` : ''}${p.settled ? ' ✓' : ''}`).join('；');
        const eventClock = item.time ? `${item.time}${item.endTime ? `-${item.endTime}` : ''}` : '';
        const main = `<button class="cal-row kind-${item.kind} is-multi" type="button" data-flow-key="${escapeHtml(key)}" title="${escapeHtml(`${who} · ${item.type}${eventClock ? ` ${eventClock}` : ''} · 同一场安排覆盖 ${agg.total} 个岗位：${posText}`)}"><span class="cal-row-time">${escapeHtml(eventClock || '全天')}</span><span class="cal-row-type">${escapeHtml(item.type)}</span><span class="cal-row-who">${escapeHtml(who)}<em>同一场 · 覆盖 ${agg.total} 个岗位${done ? '' : (agg.doneCount ? `（已完成 ${agg.doneCount}）` : '')}</em></span>${state}<span class="cal-row-arrow">${expanded ? '▾' : '▸'}</span></button>`;
        if (!expanded) return `<div class="cal-flow-multi">${main}</div>`;
        const subRows = agg.positions.map(p => {
          const r = p.record;
          const subState = p.settled
            ? `<span class="cal-row-state ${p.terminal ? `is-${p.outcome || 'ended'}` : 'is-settled'}">${p.terminal ? (p.outcome === 'withdrawn' ? '已放弃' : p.outcome === 'rejected' ? '被拒' : '已结束') : '已完成'}</span>`
            : (p.overdue ? '<span class="cal-row-state is-overdue">逾期</span>' : '');
          return `<button class="cal-row cal-row-sub kind-${item.kind}" type="button" data-id="${escapeHtml(r.id)}" title="${escapeHtml(`${r.company || ''} · ${r.position || '未填岗位'} · 查看详情`)}"><span class="cal-row-time"></span><span class="cal-row-type">${escapeHtml(r.orgUnit || '—')}</span><span class="cal-row-who">${escapeHtml(r.company || '未填公司')}<em>${escapeHtml(r.position || '未填岗位')}</em></span>${subState}</button>`;
        }).join('');
        const actions = done ? '' : `<div class="cal-flow-actions"><button class="btn btn-small cal-batch-btn" type="button" data-batch-done="${escapeHtml(key)}">全部标记完成</button><button class="btn btn-small btn-soft cal-batch-btn" type="button" data-batch-advance="${escapeHtml(key)}">批量推进</button><button class="btn btn-small btn-soft cal-batch-btn" type="button" data-batch-close="${escapeHtml(key)}">批量结束</button></div>`;
        return `<div class="cal-flow-multi is-open">${main}${subRows}${actions}</div>`;
      }

      function renderCalFlow(byDate) {
        const list = $('#calFlowList');
        if (!list) return;
        const now = new Date();
        const today = localDateInput(now);
        const activeDate = calSelectedDate || today;
        const dayItems = byDate.get(activeDate) || [];
        const title = $('#calFlowTitle');
        if (title) title.textContent = activeDate === today ? '今日安排' : '当日安排';
        const caption = $('#calFlowCaption');
        if (caption) caption.textContent = '所选日期的全部安排（含已完成）· 点条目直达详情';
        const mod = activeDate === today ? ' is-today-group' : ' is-selected-group';
        list.innerHTML = `<div class="cal-flow-group${mod}"><div class="cal-flow-day">${escapeHtml(flowDayTitle(activeDate))}<span class="cal-flow-count">${dayItems.length ? `${dayItems.length} 项` : ''}</span></div>${dayItems.length ? dayItems.map(item => (item.aggregate ? calFlowAggregateRow(item) : calFlowRow(item))).join('') : '<div class="cal-detail-empty">当天没有安排</div>'}</div>`;
      }

      // ================= v4.31.0 邮件关联安排的批量操作 =================
      // key 形如 `${mailId}|${date}|${type}`（与 calFlowAggregateRow 的 data-* 一致）。
      // 记录不合并：批量动作只是把"用户对每条记录本来要做的操作"一次做完。
      function recordsForMailEvent(key) {
        const parts = String(key || '').split('|');
        const mailId = parts[0] || '';
        const date = parts[1] || '';
        const type = parts[2] || '';
        if (!mailId || !date || !type) return [];
        return records.filter(r => (r.seasonId || '') === (parts[3] || '') && (r.events || []).some(ev =>
          ev && ev.mailId === mailId && ev.type === type && String(ev.at || '').slice(0, 10) === date));
      }

      function batchMarkMailDone(key) {
        const targets = recordsForMailEvent(key).filter(r => !['Offer', '已结束'].includes(r.stage));
        let n = 0;
        for (const r of targets) {
          const tl = Array.isArray(r.timeline) ? r.timeline : [];
          const last = tl[tl.length - 1];
          if (last && last.done) continue;
          setCurrentMilestoneDone(r, true, localDateInput(new Date()));
          n += 1;
        }
        // 必须走 saveRecords 而不是 showToast：setCurrentMilestoneDone 只改内存
        // （单条流程是 setCurrentMilestoneDone + saveRecords 两步），漏了落库就是
        // 「看着标记成功、刷新后完成态全没」的静默失效。n 为 0 表示无改动，不写库。
        if (n) saveRecords(`已把 ${n} 条记录的当前阶段标记完成`);
        else showToast('关联记录都已完成，无需重复标记');
        render();
      }

      let batchCloseKey = '';
      function openBatchCloseOutcomeDialog(key) {
        const targets = recordsForMailEvent(key).filter(r => !['Offer', '已结束'].includes(r.stage));
        if (!targets.length) { showToast('没有可结束的关联记录'); return; }
        batchCloseKey = key;
        $('#batchCloseOutcomeTitle').textContent = `批量结束流程 · ${targets.length} 条记录`;
        $('#batchCloseOutcomeTargets').innerHTML = targets.map(r =>
          `<span class="batch-target-chip" title="${escapeHtml(`${r.company || ''} ${r.orgUnit || ''} ${r.position || ''}`)}">${escapeHtml(r.company || '未填公司')}${r.orgUnit ? ` · ${escapeHtml(r.orgUnit)}` : ''} · ${escapeHtml(r.position || '未填岗位')}（${escapeHtml(r.stage || '待投递')}）</span>`).join('');
        const rejected = document.querySelector('input[name="batchCloseOutcome"][value="rejected"]');
        if (rejected) rejected.checked = true;
        $('#batchCloseOutcomeDialog').showModal();
      }
      function closeBatchCloseOutcomeDialog() {
        batchCloseKey = '';
        const dlg = $('#batchCloseOutcomeDialog');
        if (dlg && dlg.open) dlg.close();
      }
      function applyBatchCloseOutcome(outcome) {
        outcome = 'withdrawn';
        const label = TERMINAL_OUTCOME_LABELS[outcome] || '';
        const targets = recordsForMailEvent(batchCloseKey).filter(r => !['Offer', '已结束'].includes(r.stage));
        if (!label || !targets.length) { showToast('没有可结束的关联记录'); return; }
        const at = localDateInput(new Date());
        targets.forEach(r => closeRecordWithOutcome(r, outcome, at));
        saveRecords(`已批量结束 ${targets.length} 条记录：${label}`);
        closeBatchCloseOutcomeDialog();
        render();
        showToast(`已批量结束 ${targets.length} 条记录：${label}`);
      }

      let batchAdvanceKey = '';
      function openBatchAdvanceDialog(key) {
        batchAdvanceKey = key;
        const targets = recordsForMailEvent(key).filter(r => !['Offer', '已结束'].includes(r.stage));
        if (!targets.length) { showToast('没有可推进的关联记录'); return; }
        $('#batchAdvanceTitle').textContent = `批量推进阶段 · ${targets.length} 条记录`;
        $('#batchAdvanceTargets').innerHTML = targets.map(r =>
          `<span class="batch-target-chip" title="${escapeHtml(`${r.company || ''} ${r.orgUnit || ''} ${r.position || ''}`)}">${escapeHtml(r.company || '未填公司')}${r.orgUnit ? ` · ${escapeHtml(r.orgUnit)}` : ''} · ${escapeHtml(r.position || '未填岗位')}</span>`).join('');
        const curMin = Math.min(...targets.map(r => stageOrder(r.stage)));
        let candidates = STAGE_PRESETS.filter(s => stageOrder(s) > curMin && s !== '待投递');
        if (!candidates.length) candidates = STAGE_PRESETS.filter(s => s !== '待投递');
        $('#batchAdvanceStageGrid').innerHTML = candidates.map(s =>
          `<button class="btn btn-small advance-pick" type="button" data-stage="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join('');
        $('#batchAdvanceCustom').value = '';
        $('#batchAdvanceDate').value = localDateInput(new Date());
        $('#batchAdvanceNote').value = '';
        $('#batchAdvanceDialog').showModal();
      }

      function applyBatchAdvance(stage) {
        const s = String(stage || '').trim();
        const targets = recordsForMailEvent(batchAdvanceKey).filter(r => !['Offer', '已结束'].includes(r.stage));
        if (!targets.length || !s) { showToast('请选择或填写一个阶段'); return; }
        const at = $('#batchAdvanceDate').value || localDateInput(new Date());
        const noteEl = $('#batchAdvanceNote');
        const note = noteEl ? String(noteEl.value || '').trim().slice(0, 60) : '';
        for (const r of targets) {
          setTimeline(r, [...(r.timeline || []), { stage: s, at, note }]);
        }
        saveRecords(`已批量推进 ${targets.length} 条记录到「${s}」`);
        closeBatchAdvanceDialog();
        render();
      }

      function closeBatchAdvanceDialog() {
        batchAdvanceKey = '';
        const dlg = $('#batchAdvanceDialog');
        if (dlg && dlg.open) dlg.close();
      }


      // ================= 工具页卡片状态：云同步连接情况与快照数量 =================
      async function renderToolCards() {
        const icsBadge = $('#toolIcsBadge');
        if (icsBadge) {
          const count = collectCalendarExportEvents(scopedRecords(), { mode: 'all', now: new Date() }).length;
          icsBadge.textContent = count ? `共 ${count} 项日程` : '暂无日程';
          icsBadge.className = count ? 'tool-status ok' : 'tool-status';
        }
        const syncBadge = $('#toolSyncBadge');
        if (syncBadge) {
          if (!syncConfig.token) {
            syncBadge.textContent = '未开启';
            syncBadge.className = 'tool-status warning';
          } else if (syncConfig.gistId) {
            syncBadge.textContent = syncConfig.lastSyncAt ? `已连接 · 上次同步 ${formatClock(syncConfig.lastSyncAt)}` : '已连接 · 待首次同步';
            syncBadge.className = 'tool-status ok';
          } else {
            syncBadge.textContent = '令牌已填写';
            syncBadge.className = 'tool-status';
          }
        }
        const safetyBadge = $('#toolSafetyBadge');
        if (safetyBadge) {
          const count = cachedSnapshotCount == null ? await refreshSnapshotCount() : cachedSnapshotCount;
          if (count == null) {
            safetyBadge.textContent = '当前不可用';
            safetyBadge.className = 'tool-status warning';
          } else {
            safetyBadge.textContent = `${count} 个快照`;
            safetyBadge.className = count ? 'tool-status ok' : 'tool-status';
          }
        }
      }

      function parseRoute() {
        // 兼容 #/view 路由形式与旧 #view 锚点形式（井号后斜杠可选）
        const raw = decodeURIComponent(location.hash.replace(/^#\/?/, ''));
        return ROUTE_ALIASES[raw] || 'overview';
      }

      // is-entering 的摘除定时器。声明在 switchView 外面：连续快速切视图时
      // 必须先 clearTimeout 上一次的，否则旧定时器会在新视图入场途中把类摘掉、动画被截断。
      let enteringTimer = 0;

      function switchView(name) {
        const route = VIEW_META[name] ? name : 'overview';
        clearTimeout(enteringTimer);
        document.querySelectorAll('.view[data-view]').forEach(view => {
          const active = view.dataset.view === route;
          view.hidden = !active;
          view.classList.remove('is-entering');
          if (active) {
            void view.offsetWidth; // 重置动画
            view.classList.add('is-entering');
          }
        });
        // is-entering 是**瞬时**状态，入场动画放完就摘掉（此前加上就永不摘，名不副实）。
        // 摘掉之后，后续的数据重渲染（新建记录、云同步刷新统计卡与看板列）不会再触发一次入场——
        // 否则每改一条记录，整个统计区/看板/简历区块都要重新淡入一遍，比没有动画更吵。
        // 1000ms = 视图自身 .4s + 最末一个错峰元素 8×60ms 起步 + 自身 .4s，留足余量。
        // 摘类不会造成视觉跳变：fade-up / view-in 都是 both 填充，终态与自然态一致。
        enteringTimer = setTimeout(() => {
          document.querySelectorAll('.view.is-entering').forEach(view => view.classList.remove('is-entering'));
        }, 1000);
        document.querySelectorAll('.nav-item[data-route]').forEach(item => {
          item.classList.toggle('is-active', item.dataset.route === route);
        });
        const meta = VIEW_META[route];
        if (meta) {
          const kicker = $('#viewKicker'), title = $('#viewTitle'), subtitle = $('#viewSubtitle');
          if (kicker) kicker.textContent = meta.kicker;
          if (title) title.textContent = meta.title;
          if (subtitle) subtitle.textContent = meta.subtitle;
          document.title = `${meta.title} · 校招投递管理`;
        }
        if (location.hash !== `#/${route}`) {
          history.replaceState(null, '', `#/${route}`);
        }
        if (route === 'tools') renderToolCards();
        if (route === 'mail') renderMailView();
        if (route === 'calendar') renderCalendarView();
        // 从别的视图切回投递记录时重渲台账/看板：数据可能在别处变更过（如邮件应用、抽屉推进），
        // 隐藏视图多渲染一次无副作用，换取各视图始终一致。
        if (route === 'records') renderRecordsView();
        if (route === 'offers' && offerModuleReady && typeof renderOffersView === 'function') renderOffersView();
        window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
      }

      function initializeRouter() {
        // 旧锚点（#records 等，含插件桥接 location.hash 赋值场景）重定向到路由形式
        const legacy = decodeURIComponent(location.hash.replace(/^#\/?/, ''));
        if (legacy && !location.hash.startsWith('#/') && ROUTE_ALIASES[legacy]) {
          history.replaceState(null, '', `#/${ROUTE_ALIASES[legacy]}`);
        }
        window.addEventListener('hashchange', () => switchView(parseRoute()));
        switchView(parseRoute());
      }

      function populateSelects() {
        // 阶段组合框预设候选（时间线编辑器与推进自定义共用）
        $('#stagePresets').innerHTML = STAGE_PRESETS.map(s => `<option value="${escapeHtml(s)}"></option>`).join('');
        // 企业性质（v4.6.0）：选项由 COMPANY_TYPES 生成，HTML 里只留「未设置」，避免两处枚举漂移
        const companyTypeSelect = $('#companyType');
        if (companyTypeSelect) {
          companyTypeSelect.innerHTML = `<option value="">${escapeHtml(COMPANY_TYPE_UNSET)}</option>`
            + COMPANY_TYPES.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
        }
        refreshStageFilter();
      }
      // 筛选下拉 = 预设 ∪ 记录中实际出现的自定义阶段（保留当前选择）
      function refreshStageFilter() {
        const records = scopedRecords();
        const current = els.filter.value;
        const opts = [...STAGE_PRESETS];
        records.forEach(r => { if (r.stage && !opts.includes(r.stage)) opts.push(r.stage); });
        els.filter.innerHTML = '<option value="all">全部阶段</option>' + opts.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
        if ([...els.filter.options].some(o => o.value === current)) els.filter.value = current;
      }

      // ================= 阶段时间线编辑器（记录弹窗内）=================
      function timelineRowHtml(m) {
        // 完成勾选（v4.18.0）：一个阶段是否已做完，与它是不是当前阶段无关。
        // 类名刻意不叫 tl-row-*，否则会污染测试里按 "tl-row" 计数行的断言。
        // data-done-at（v4.21.0）：把已有的完成日期带在行上，改阶段发生日期时不会把它冲掉。
        return `<div class="tl-row" data-milestone-id="${escapeHtml(m && m.id || '')}" data-done-at="${escapeHtml(m && m.doneAt || '')}" data-at-source="${escapeHtml(m && m.atSource || '')}">
          <input class="control tl-stage" list="stagePresets" maxlength="20" placeholder="阶段" value="${escapeHtml(m && m.stage || '')}">
          <input class="control tl-date" type="date" value="${escapeHtml(m && m.at || '')}" aria-label="阶段日期">
          <input class="control tl-note" maxlength="60" placeholder="备注（可选）" value="${escapeHtml(m && m.note || '')}">
          <label class="tl-done" title="标记这一步已完成（不推进到下一阶段）"><input type="checkbox" class="tl-done-check"${m && m.done ? ' checked' : ''}><span>完成</span></label>
          <button class="tl-del" type="button" title="删除该阶段" aria-label="删除该阶段">✕</button>
        </div>`;
      }
      function renderTimelineEditor(source) {
        const appDate = $('#applicationDate').value || localDateInput(new Date());
        // 新增（无 source）时默认「已投递」而不是「待投递」：点「新增投递」的场景几乎总是
        // 「我刚投了 / 我要记一条已经投出去的」，默认待投递等于每次都要多改一次；
        // 更要紧的是 isActive 把「待投递」排除在外，照默认值存下来的记录不会进「在流程中」，
        // 也不会被停滞提醒和卡点清单抓到——等于这条投递在洞察里隐身。
        // 「待投递」仍然是合法阶段（在 STAGE_PRESETS 里），想记候选岗位请走岗位库。
        // 注意：这里只改新增表单的默认值；normalizeRecord / deriveStage 里的 '待投递' 兜底
        // 是「既无 timeline 又无 stage」的防御与老数据迁移路径，语义不同，保持不动。
        const tl = Array.isArray(source && source.timeline) && source.timeline.length
          ? source.timeline
          : (source && source.stage ? [{ stage: source.stage, at: source.applicationDate || appDate, note: '' }]
            : [{ stage: '已投递', at: appDate, note: '' }]);
        $('#timelineEditor').innerHTML = tl.map(timelineRowHtml).join('');
      }
      function collectTimeline() {
        return [...document.querySelectorAll('#timelineEditor .tl-row')].map(row => {
          const at = row.querySelector('.tl-date').value;
          const doneBox = row.querySelector('.tl-done-check');
          const done = !!(doneBox && doneBox.checked);
          // 完成日期只在「本次才勾上」时新写（今天），已在的沿用行上的值：
          // 改阶段发生日期不该顺手改掉"哪天完成的"（v4.21.0，此前 doneAt 直接取 at）。
          const prevDoneAt = String(row.dataset.doneAt || '');
          return {
            stage: row.querySelector('.tl-stage').value.trim(),
            at,
            note: row.querySelector('.tl-note').value.trim(),
            id: String(row.dataset.milestoneId || ''),
            atSource: ['email', 'received', 'manual'].includes(row.dataset.atSource) ? row.dataset.atSource : 'manual',
            done,
            doneAt: done ? (prevDoneAt || localDateInput(new Date())) : ''
          };
        }).filter(m => m.stage);
      }
      function addTimelineRow() {
        const ed = $('#timelineEditor');
        ed.insertAdjacentHTML('beforeend', timelineRowHtml({ stage: '', at: $('#applicationDate').value || localDateInput(new Date()), note: '' }));
        const last = ed.querySelector('.tl-row:last-child .tl-stage');
        if (last) last.focus();
      }

      // ================= 关键时间编辑器（记录弹窗内，v4.19.0）=================
      // 一条记录可以有多个时间，且必须分类。**类型只是标签**：语义上只有两类（截止 / 开始），
      // 下拉按两类分组显示；而「全天还是定时」自 v4.24.0 起与类型无关 —— 由时刻填不填决定，
      // 所以「截止」也能精确到分（邮件里常写「9/17 18:00 前」）。
      // 这个布尔同时决定 ICS 的 DTSTART 与倒计时显示到天还是到小时。
      function eventTypeOptions(cur) {
        const option = t => `<option value="${escapeHtml(t)}"${t === cur ? ' selected' : ''}>${escapeHtml(t)}</option>`;
        const groups = [
          ['截止时间', TIME_EVENT_TYPES.filter(t => timeEventKind(t) === 'deadline')],
          ['开始时间', TIME_EVENT_TYPES.filter(t => timeEventKind(t) === 'start')]
        ];
        return groups.map(([label, list]) => `<optgroup label="${label}">${list.map(option).join('')}</optgroup>`).join('');
      }
      function eventRowHtml(e) {
        const type = normalizeTimeEventType(e && e.type);
        const at = String(e && e.at || '');
        // data-source-id / data-mail-id：把来源标识带在行上，用户手工改时间后不会丢掉
        // 「这条来自哪封邮件」——否则改期替换就再也认不出旧事件（v4.22.0）。
        return `<div class="ev-row" data-ev-id="${escapeHtml(String(e && e.id || ''))}" data-source-id="${escapeHtml(String(e && e.sourceId || ''))}" data-mail-id="${escapeHtml(String(e && e.mailId || ''))}" data-related-milestone-id="${escapeHtml(String(e && e.relatedMilestoneId || ''))}" data-related-stage="${escapeHtml(String(e && e.relatedStage || ''))}">
          <select class="control ev-type">${eventTypeOptions(type)}</select>
          <input class="control ev-at" type="date" value="${escapeHtml(at.slice(0, 10))}" aria-label="日期">
          <input class="control ev-time" type="time" value="${escapeHtml(timePartOf(at))}" aria-label="时刻（可留空，留空表示只有日期）">
          <input class="control ev-end-time" type="time" value="${escapeHtml(timePartOf(e && e.endAt))}" aria-label="结束时刻（可选）">
          <button class="tl-del" type="button" title="删除该时间" aria-label="删除该时间">✕</button>
        </div>`;
      }
      function renderEventEditor(source) {
        const list = Array.isArray(source && source.events) ? source.events : [];
        $('#eventEditor').innerHTML = list.map(eventRowHtml).join('');
      }
      function collectEvents() {
        return [...document.querySelectorAll('#eventEditor .ev-row')].map(row => {
          const type = normalizeTimeEventType(row.querySelector('.ev-type').value);
          // v4.24.0：日期 + 可选时刻 → at；时刻留空即全天（不再由类型决定）
          const at = joinEventAt(row.querySelector('.ev-at').value, row.querySelector('.ev-time').value);
          return {
            // 沿用行上的 id：每次保存都换新 id 会让 ICS 的 UID 不稳定（同一事件被日历当成新的）
            id: row.dataset.evId || cryptoId(),
            type,
            at,
            endAt: type === TIME_EVENT_DEADLINE ? '' : joinEventAt(row.querySelector('.ev-at').value, row.querySelector('.ev-end-time').value),
            allDay: !String(at).includes('T'),
            // 来源标识原样带回去（用户只改时间时，改期替换的依据不能丢）
            sourceId: String(row.dataset.sourceId || ''),
            mailId: String(row.dataset.mailId || ''),
            relatedMilestoneId: String(row.dataset.relatedMilestoneId || ''),
            relatedStage: String(row.dataset.relatedStage || '')
          };
        }).filter(e => e.at);
      }
      function addEventRow() {
        const ed = $('#eventEditor');
        ed.insertAdjacentHTML('beforeend', eventRowHtml({ type: '面试', at: '' }));
        const last = ed.querySelector('.ev-row:last-child .ev-at');
        if (last) last.focus();
      }

      // 公司名 → 企业 + 机构 的拆分**建议**（v4.11.0）。三条精度纪律，都是实测出来的：
      //
      // 1. 企业名用**贪婪**匹配。机构名短（杭州分行）、企业名长（招商银行），贪婪才会在正确的
      //    位置切开；惰性（.{2,}?）会把最常见的「招商银行杭州分行」拆成「招商」+「银行杭州分行」，
      //    「中国银行杭州分行」拆成「中国」+「银行杭州分行」—— 第一版就是这么写的，实测全错。
      // 2. 整串含法人后缀（有限公司 / 股份 / 集团）时**不给建议**。此时企业名的结尾无法可靠定位：
      //    「中国银行股份有限公司杭州分行」贪婪会切成 中国银行 + 股份有限公司杭州分行，
      //    后缀跑到了机构那一段。宁可不建议，让用户自己填 —— 与插件识别「宁空勿错」同一条原则。
      //    注意这里**不能**把裸「公司」列进排除词，否则「杭州分公司」这种最需要拆的形态会被误伤。
      // 3. 后缀只收「分行 / 支行 / 分公司 / 分部 / 办事处 / 分中心」这一族。事业部 / 研究院 / 子公司
      //    前面通常是短品牌名，贪婪与惰性都容易切错（「星海科技云计算事业部」→ 星海 + 科技云计算事业部），
      //    收益不抵误报，所以不给建议 —— 字段本身照样可以手填这些值。
      //
      // 仍然只给建议、点了才拆、拆完两个框都能改：建议是预览式的（按钮文本把两段都写出来），
      // 所以像「工商银行北京市分行」→ 工商银行北 + 京市分行 这种一眼看得出不对的拆分不构成静默错位。
      // 「招银网络科技」这种推断不出母企业的也不给提示（提示了也猜不出来），
      // 正确录法是自己填 company='招商银行' + orgUnit='招银网络科技'。
      const ORG_LEGAL_SUFFIX_RE = /股份有限公司|有限责任公司|有限公司|股份公司|集团/;
      const ORG_SPLIT_RE = /^(.{2,})([\u4e00-\u9fa5]{2,8}(?:分行|支行|分公司|分部|办事处|分中心))$/;
      // 提示与点击必须共用这一个函数：两边各写一份判定，就会出现「预览说能拆、点了没反应」
      // 或「预览不显示、但残留的按钮点了拆出别的东西」。
      function matchOrgSplit(name) {
        const value = String(name || '').trim();
        if (!value || ORG_LEGAL_SUFFIX_RE.test(value)) return null;
        return ORG_SPLIT_RE.exec(value);
      }
      function updateOrgSplitHint() {
        const hint = $('#orgSplitHint');
        if (!hint) return;
        const m = matchOrgSplit($('#company').value);
        // 已经填了机构就不再建议：用户显然有自己的分法，反复提示只是干扰
        if (!m || $('#orgUnit').value.trim()) { hint.hidden = true; hint.innerHTML = ''; return; }
        hint.innerHTML = `这个名字像是「企业 + 机构」：<button class="text-button" type="button" id="orgSplitBtn">拆成「${escapeHtml(m[1])}」+「${escapeHtml(m[2])}」</button>`;
        hint.hidden = false;
      }

      // 新增简历区块：名字 + 类型二选一（v4.11.0，取代原来的一行 prompt）
      // 区块类型转换（v4.11.1）。两个方向都**不丢字段**，所以不需要二次确认：
      //   键值型 → 列表型：现有键值对整体装进第一段经历（经历标签留空给你填）；空对象直接变空数组
      //   列表型 → 键值型：只有 0 或 1 段时允许（把该段字段摊平，经历标签存成「经历标签」这一项）；
      //     多段时**明确拒绝**并说清会丢几段 —— 多段经历没法摊平成一层键值对，
      //     而静默丢掉 N-1 段正是这个项目里最不能接受的那类缺陷（不报错、事后才发现数据没了）
      function convertSectionType(name) {
        if (!name) return;
        // 先收回 DOM 再改：与新增区块同一套顺序。不收回的话，用户在**别的**区块里
        // 尚未保存的编辑会被下面的整体重渲染冲掉。
        resume = collectResumeFromDom();
        if (!(name in resume)) { showToast('找不到这个区块'); return; }
        const current = resume[name];
        const toExp = !Array.isArray(current);
        if (toExp) {
          const entries = Object.entries(current || {});
          resume[name] = entries.length ? [Object.assign({ _rowName: '' }, current)] : [];
        } else {
          if (current.length > 1) {
            showToast(`「${name}」有 ${current.length} 段经历，转成键值型会丢掉 ${current.length - 1} 段。请先删到只剩一段`);
            return;
          }
          const flat = {};
          for (const [k, v] of Object.entries(current[0] || {})) flat[k === '_rowName' ? '经历标签' : k] = v;
          resume[name] = flat;
        }
        // 这里**必须**整体重渲染（与字段级删除刻意只动 DOM 相反）：类型变了，
        // 区块的 data-type、头部按钮（＋ 添加 / 自定义）与 body 的整套结构都要换，
        // 局部改 DOM 只会留下一个「按钮是列表型、body 还是键值行」的半新半旧状态。
        renderResumeEditor();
        showToast(`「${name}」已转为${toExp ? '列表' : '键值'}型，点「保存简历」后写入 JSON`);
      }

      function openSectionDialog() {
        const dialog = $('#sectionDialog');
        if (!dialog) return;
        $('#sectionForm').reset();
        // reset() 会把 radio 恢复成 HTML 里的 checked（列表型）——这是刻意的默认：
        // 用户报的诉求就是要列表型，键值型是少数场景（技能证书那种一行一项）。
        dialog.showModal();
        requestAnimationFrame(() => $('#sectionName').focus());
      }

      function submitSectionForm(event) {
        event.preventDefault();
        const name = $('#sectionName').value.trim();
        if (!name) { showToast('请填写区块名称'); return; }
        const isKv = $('#sectionForm').querySelector('input[name="sectionType"]:checked')?.value === 'kv';
        // 先收回 DOM 再判重名：不收回的话，用户在本页尚未保存的简历编辑会被下面的
        // renderResumeEditor() 整体冲掉（旧实现同样是这个顺序，保留）。
        resume = collectResumeFromDom();
        if (name in resume) { $('#sectionDialog').close(); showToast('该区块已存在'); renderResumeEditor(); return; }
        // 列表型 = []（渲染走 exp 分支 → 有「＋ 添加」，每段是可上移/下移/复制/删除的卡片）
        // 键值型 = {}（走 kv 分支 → 「自定义」加键值对行）
        resume[name] = isKv ? {} : [];
        $('#sectionDialog').close();
        renderResumeEditor();
        showToast(`已添加${isKv ? '键值' : '列表'}型区块「${name}」，点「保存简历」后写入 JSON`);
      }

      let recordDraft = null;
      function openDialog(record = null, seed = null) {
        const source = record || seed;
        recordDraft = source;
        editingId = record?.id || null;
        els.dialogTitle.textContent = record ? '编辑投递' : seed ? '确认识别结果' : '新增投递';
        els.form.reset();
        const season = $('#recordSeason');
        season.required = !record || !!record.seasonId;
        season.innerHTML = seasonOptions(source ? source.seasonId : newSeasonId());
        if (!season.required && !record.seasonId) season.options[0].textContent = '未分类（建议补充）';
        $('#applicationDate').value = source ? (source.applicationDate || '') : localDateInput(new Date());
        renderTimelineEditor(source);
        renderEventEditor(source);
        // 回填字段清单：新增任何表单字段都必须同步加进这里，否则「编辑」时该字段会被静默清空。
        // 取不到元素时跳过（null 安全），便于分阶段加字段。
        // v4.19.0：scheduleAt / deadline 已从表单移除，改由 keyEvents 编辑器（renderEventEditor）负责。
        for (const field of ['company', 'orgUnit', 'position', 'city', 'companyType', 'applicationUrl', 'recentSchedule', 'nextAction', 'referral', 'intent', 'salary']) {
          const input = document.getElementById(field);
          if (!input) continue;
          // intent 是下拉框：0（未设）要映射成空字符串，否则 select 会落在无匹配项的状态
          const raw = source ? source[field] : '';
          input.value = field === 'intent' ? (Number(raw) > 0 ? String(Number(raw)) : '') : (raw ?? '');
        }
        // 已填过任一「更多字段」时自动展开折叠区，避免用户以为数据丢了
        // （意向度与企业性质已上移到主网格、批次与渠道已在 v4.11.0 删除，都不再参与判定。
        //   折叠区现在只剩内推人与薪资两项 —— 刻意保留折叠：这两项是低频字段，
        //   平铺会让新增弹窗的常用路径变长，而「已填过就自动展开」已经解决了"以为数据丢了"。）
        const more = $('#formMore');
        if (more) more.open = !!source && ['referral', 'salary'].some(f => String(source[f] || '').trim());
        updateSameCompanyHint(); // 打开即显示「该公司已有哪几个岗位」，录入第二个岗位时心里有数
        updateOrgSplitHint();    // 公司名带「XX分行」时给出「拆成企业 + 机构」的建议（不自动执行）
        els.dialog.showModal();
        requestAnimationFrame(() => $('#company').focus());
      }
      // 桥接消息源白名单：只有本插件（校招求职与简历助手）一个。
      // 只接受当前插件在用的这一个 source。曾经这里还并列着第三方旧插件的标识
      // （AUTUMN_JOB_CAPTURE，注意刻意不加引号写——加了就会命中 web-check 里
      // 「已删协议不得复活」那条反向断言，守卫会被自己的解释性注释绊倒），
      // 那套握手的另一端早已不存在，留着就是永远等不到回应的死分支。
      const BRIDGE_SOURCES = ['AUTUMN_JOB_ASSISTANT'];
      async function handleCaptureMessage(event) {
        if (event.source !== window || !BRIDGE_SOURCES.includes(event.data?.source)) return;
        if (event.data.type === 'RESUME_REQUEST') {
          publishSeasonOptions();
          // 插件打开网页版时主动索要简历：立即下发，弥补定时推送可能因内容脚本注入时机而错过
          if (!isResumeEmpty(resume)) pushResumeToPlugin();
          return;
        }
        if (event.data.type === 'CAPTURE_SUBMIT') {
          // 校招求职与简历助手插件推送的已收录岗位：走人工确认弹窗，保存后自动快照与云同步
          const submitted = event.data.record || {};
          const seed = normalizeRecord({
            seasonId: submitted.seasonId,
            company: submitted.company,
            position: submitted.position,
            city: submitted.city,
            applicationDate: submitted.applicationDate || '',
            stage: String(submitted.stage || '').trim() || '已投递',
            // 插件收录表单里选的企业性质直接透传；normalizeRecord 会做白名单校验，
            // 因此旧版插件（不传该字段）或异常值都会安全落回「未设置」
            companyType: submitted.companyType,
            // 机构同理透传。旧版插件不传 → normalizeRecord 收敛成 ''，不会报错也不会脏
            orgUnit: submitted.orgUnit,
            applicationUrl: submitted.applicationUrl,
            recentSchedule: submitted.recentSchedule || '',
            nextAction: submitted.nextAction || ''
          });
          // 统一走 resolveDuplicate。此前这条路径**没有逃生口**：一旦判为重复就强制 openDialog(既有记录)，
          // 还自动 setTimeline 追加里程碑 + 合并 city/url —— 用户想录同一家公司的第二个岗位时不仅录不进，
          // 新岗位的信息还会被静默写进旧记录。另外旧版传 ignoreBatch:true，会把「已有提前批 + 新收正式批」
          // 判成 duplicate，同样触发上述静默改写。
          // 现在：add → 新增弹窗；edit → 打开既有记录（阶段更靠后时只把里程碑**预置进时间线编辑器**，
          // 用户看得到、可改可删，保存才落库）；cancel → 什么都不做。
          const decision = seed.seasonId ? await resolveDuplicate(findDuplicateRecord(records, seed), seed) : {action:'add'};
          if (decision.action === 'cancel') return;
          if (decision.action === 'edit') {
            const target = decision.target;
            const merged = { ...target };
            ['city', 'orgUnit', 'applicationDate', 'applicationUrl', 'recentSchedule', 'nextAction'].forEach(key => {
              if (seed[key] && !merged[key]) merged[key] = seed[key];
            });
            if (stageOrder(seed.stage) > stageOrder(merged.stage)) {
              // 不直接 setTimeline 落库：只把新里程碑放进弹窗的时间线编辑器，由用户确认后保存
              merged.timeline = [...(merged.timeline || []), { stage: seed.stage, at: seed.applicationDate || localDateInput(new Date()), note: '插件推送' }];
            }
            openDialog(merged);
            showToast('已打开既有记录，请核对后保存（未自动改动任何内容）');
            return;
          }
          openDialog(null, seed);
          showToast(`插件已推送岗位，请检查信息后保存${decision.hint || ''}`);
          return;
        }
        if (event.data.type === 'BRIDGE_BROKEN') {
          // 插件的 chrome.runtime 上下文失效了：通常是扩展刚被重新加载或更新，而本页仍跑着旧的内容脚本，
          // 旧脚本的 chrome.runtime 已成失效句柄。插件侧（06-bridge.js）已把这类失败收敛成一次性上报，
          // 不再往控制台抛 "Extension context invalidated."；这里负责把它变成用户看得懂、点一下就能解决的提示。
          // 插件自己不会自愈——必须刷新页面重新注入内容脚本，所以直接给一个「刷新页面」动作按钮。
          showToast(String(event.data.detail || '插件连接已断开，刷新页面即可恢复'), {
            actionLabel: '刷新页面',
            duration: 10000,
            onAction: () => window.location.reload()
          });
          return;
        }
      }
      function closeDialog() {
        els.dialog.close();
        editingId = null;
        pendingMailSeedId = null; // 取消/关闭新建：撤销邮件建议的待应用交接
      }

      async function submitForm(event) {
        event.preventDefault();
        const timeline = collectTimeline();
        if (!timeline.length) { showToast('请至少填写一个阶段（如“已投递”）'); return; }
        const data = {};
        const existing = editingId ? records.find(r => r.id === editingId) : recordDraft;
        if (editingId && !existing) return showToast('记录已被删除，请重新打开');
        const editable = new Set(['seasonId','company','position','orgUnit','city','companyType','applicationDate','applicationUrl','recentSchedule','nextAction','referral','intent','salary']);
        for (const [key, value] of new FormData(els.form).entries()) if (editable.has(key)) data[key] = value;
        if (data.seasonId !== undefined && (!editingId || existing.seasonId !== data.seasonId)) data.seasonUpdatedAt = Date.now();
        if (timeline.at(-1).stage === '待投递') data.applicationDate = '';
        else if (!data.applicationDate && data.seasonId) data.applicationDate = timeline.find(m => m.stage !== '待投递')?.at || localDateInput(new Date());
        const normalized = normalizeRecord({ ...existing, ...data, id: editingId || cryptoId(), updatedAt: Date.now(), timeline, events: collectEvents() });
        if (editingId && existing.seasonId !== normalized.seasonId) {
          const hit = findDuplicateRecord(records.filter(r => r.id !== editingId), normalized);
          if (!await confirmInApp(`将此记录移至${AJA.getSeasonLabel(normalized.seasonId)}并更新统计。${hit?.mode === 'duplicate' ? '目标季已有重复候选，确定独立保留？' : '继续吗？'}`)) return;
        }
        let sameCompanyHint = '';
        if (!editingId) {
          // 手填新增：统一走 resolveDuplicate —— duplicate / variant 都给逃生口，same-company 只做非阻断提示
          const decision = await resolveDuplicate(findDuplicateRecord(records, normalized), normalized);
          if (decision.action === 'cancel') return; // Esc / 点遮罩关掉确认框：什么都不写
          if (decision.action === 'edit') { closeDialog(); openDialog(decision.target); return; }
          // 不能在这里单独 showToast：紧接着 saveRecords 的 toast 会把它顶掉（同一个 #toast 元素），
          // 用户永远看不到。改为把提示并进保存那条 toast。
          sameCompanyHint = decision.hint || '';
        }
        if (editingId) {
          records = records.map(record => record.id === editingId ? normalized : record);
          if (saveRecords('已更新并自动保存') === false) { records = records.map(r => r.id === editingId ? existing : r); return; }
        } else {
          if (typeof sampleDataMode !== 'undefined' && sampleDataMode) setSampleMode(false);
          records.unshift(normalized);
          if (saveRecords(`已新增并自动保存${sameCompanyHint}`) === false) { records.shift(); return; }
          // 由「邮件提醒 → 新建记录」交接而来：保存成功后才把该建议标记为已应用（取消则不标记），
          // 并顺手归档正文（与「应用所选」同一条规则：v4.23.0 起无条件归档）
          if (pendingMailSeedId) {
            const seedId = pendingMailSeedId;
            pendingMailSeedId = null;
            const seedSug = mailRawSuggestions.find(x => String(x.id) === String(seedId));
            if (seedSug) mailArchive = archiveSuggestionMail(mailArchive, seedSug);
            markMailApplied(seedId);
            renderMailView();
            updateMailBadge();
          }
        }
        const moved = !editingId || existing.seasonId !== normalized.seasonId;
        closeDialog();
        if (moved && normalized.seasonId && !scopedRecords().includes(normalized)) setScope(normalized.seasonId); else render();
        flashRow(normalized.id);
      }

      let lastDeleted = null; // 仅最近一次删除可撤销

      async function handleTableAction(event) {
        // 公司分组折叠开关（收纳开启时出现在组头卡片上）
        const groupToggle = event.target.closest('button[data-group-toggle]');
        if (groupToggle) { toggleCompanyGroup(groupToggle.dataset.groupToggle); return; }
        // 组头卡片里的岗位胶囊（v4.25.0）：点开抽屉。必须排在通用兜底之前——
        // 胶囊在 td 外面（组头行没有 data-id 行），走不到下面的行点击分支。
        const pill = event.target.closest('.multi-company-item[data-id]');
        if (pill) { openRecordFocus(pill.dataset.id); return; }
        const button = event.target.closest('button[data-action]');
        if (!button) {
          // 点公司 / 岗位单元格 → 打开详情抽屉；点链接仍走原生跳转（不打断）
          // 注意：此处不能引用下面的 record（const 尚未初始化会触发 TDZ），改从行上取 data-id
          if (event.target.closest('a')) return;
          const cell = event.target.closest('td[data-label="公司 / 岗位"]');
          const row = cell && cell.closest('tr[data-id]');
          if (row) openRecordFocus(row.dataset.id);
          return;
        }
        const record = records.find(item => item.id === button.dataset.id);
        if (!record) return;
        if (button.dataset.action === 'edit') return openDialog(record);
        if (button.dataset.action === 'delete') return requestDeleteRecord(record);
        if (button.dataset.action === 'toggle-done') return toggleStageDone(record);
        if (button.dataset.action === 'close-outcome') return openCloseOutcomeDialog(record);
        if (button.dataset.action === 'advance') {
          openAdvanceDialog(record);
        }
      }

      // 删除记录（表格行 / 详情抽屉共用）：确认后软删（写 tombstone）+ 可撤销
      async function requestDeleteRecord(record) {
        if (!record) return;
        if (!await confirmInApp(`确定删除「${record.company} · ${record.position}」吗？`, { title: '删除投递记录', danger: true, confirmText: '删除' })) return;
        const index = records.findIndex(item => item.id === record.id);
        records = records.filter(item => item.id !== record.id);
        markDeleted([record.id]);
        saveRecords();
        render();
        lastDeleted = { record, index };
        if (drawerRecordId === record.id) closeRecordDrawer();
        showToast(`已删除「${record.company} · ${record.position}」`, { actionLabel: '撤销', duration: 6000, onAction: undoDelete });
      }

      // ================= 推进阶段：弹出选择，追加为时间线里程碑（不再盲目 index+1）=================
      let advancingId = null;
      function openAdvanceDialog(record, options = {}) {
        advancingId = record.id;
        $('#advanceTitle').textContent = `推进阶段 · ${record.company || ''}`.trim();
        const curOrder = stageOrder(record.stage);
        let candidates = STAGE_PRESETS.filter(s => stageOrder(s) > curOrder && s !== '待投递');
        if (!candidates.length) candidates = STAGE_PRESETS.filter(s => s !== '待投递' && s !== record.stage);
        $('#advanceStageGrid').innerHTML = candidates.map(s =>
          `<button class="btn btn-small advance-pick" type="button" data-stage="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join('');
        $('#advanceCustom').value = '';
        // 备注（v4.8.0）：拖到「已结束」列时预填结束原因引导，其余入口留空由用户自由填写
        const noteEl = $('#advanceNote');
        if (noteEl) noteEl.value = String(options.note || '');
        // v4.19.0：默认日期取「下一个关键时间」，没有就用今天（此前读的是单一 scheduleAt）
        const nextForAdvance = nextTimeEvent(record.events, new Date());
        $('#advanceDate').value = (nextForAdvance ? localDateInput(nextForAdvance.at) : '') || localDateInput(new Date());
        $('#advanceDialog').showModal();
      }
      function applyAdvance(stage) {
        const record = records.find(r => r.id === advancingId);
        const s = String(stage || '').trim();
        if (!record || !s) { showToast('请选择或填写一个阶段'); return; }
        const at = $('#advanceDate').value || localDateInput(new Date());
        // 备注写进里程碑（上限 60 字，与输入框 maxlength 一致）；留空时保持 ''，不写 "undefined"
        const noteEl = $('#advanceNote');
        const note = noteEl ? String(noteEl.value || '').trim().slice(0, 60) : '';
        setTimeline(record, [...(record.timeline || []), { stage: s, at, note }]);
        saveRecords(s === 'Offer' ? '已盖章：Offer' : `已推进到「${s}」并自动保存`);
        closeAdvanceDialog();
        render();
        flashRow(record.id);
        // 抽屉里点「推进阶段」走的也是这条路径：推进后必须重渲抽屉，
        // 否则步骤条仍显示旧里程碑，要关掉重开才能看到（浏览器实证发现的缺陷）
        if (drawerRecordId === record.id) renderDrawer();
        if (s === 'Offer') playOfferStamp();
      }
      function closeAdvanceDialog() {
        advancingId = null;
        const dlg = $('#advanceDialog');
        if (dlg && dlg.open) dlg.close();
      }

      // 撤销最近一次删除：撤回墓碑 + 按原位置插回 + 重渲染高亮
      function undoDelete() {
        if (!lastDeleted) return;
        const { record, index } = lastDeleted;
        lastDeleted = null;
        unmarkDeleted([record.id]);
        records.splice(Math.max(0, Math.min(index, records.length)), 0, record);
        saveRecords();
        render();
        flashRow(record.id);
        showToast('已撤销删除，记录已恢复');
      }

      // 变更行高亮：推进/编辑/撤销后给对应行一次性高亮，让“改了哪行”一目了然
      function flashRow(id) {
        const row = els.body.querySelector(`tr[data-id="${CSS.escape(String(id))}"]`);
        if (!row) return;
        row.classList.remove('row-flash');
        void row.offsetWidth;
        row.classList.add('row-flash');
        setTimeout(() => row.classList.remove('row-flash'), 1000);
      }

      function exportData() {
        const date = localDateInput(new Date());
        downloadPayload(createEnvelope(records), `校招完整备份-${date}.json`);
        showToast(`已导出 ${records.length} 条记录，原数据未改变`);
      }

      function openShareReportDialog() {
        if (!records.length) return showToast('暂无可导出的投递记录');
        const season = $('#shareSeason');
        season.innerHTML = seasonOptions(seasonScope,true);
        season.onchange = refreshShareCities;
        refreshShareCities();
        $('#shareReportDialog').showModal();
      }
      function refreshShareCities() {
        const records = exportScope('shareSeason');
        $('#confirmShareReportBtn').disabled = records.length === 0;
        const select = $('#shareReportCity');
        if (!select) return;
        const options = [{ key: '__all__', label: '全部城市', count: records.length }, ...(typeof getShareReportCityOptions === 'function' ? getShareReportCityOptions(records) : [])];
        select.innerHTML = options.map(option => `<option value="${escapeHtml(option.key === '' ? '__unknown__' : option.key)}" data-label="${escapeHtml(option.label)}">${escapeHtml(option.label)}（${option.count} 条）</option>`).join('');
        select.value = '__all__';
      }

      function closeShareReportDialog() {
        const dialog = $('#shareReportDialog');
        if (dialog && dialog.open) dialog.close();
      }

      function exportShareReport() {
        const records = exportScope('shareSeason');
        const select = $('#shareReportCity');
        const dialog = $('#shareReportDialog');
        if (!select || !dialog) return;
        const selectedValue = select.value;
        const cityFilter = selectedValue === '__all__' ? null : selectedValue === '__unknown__' ? '' : selectedValue;
        const option = select.options[select.selectedIndex];
        const scopeLabel = scopeName($('#shareSeason').value)+' · '+(option ? option.dataset.label : '全部城市');
        closeShareReportDialog();
        const proceed = sampleDataMode
          ? confirmInApp(`当前台账是首次打开时的示例数据，共 ${records.length} 条。确定要导出${scopeLabel}的示例报告吗？`, { title: '导出示例报告', confirmText: '继续导出' })
          : Promise.resolve(true);
        proceed.then(ok => {
          if (!ok) return;
          const exportedAt = new Date().toISOString();
          const html = buildShareReport(records, { exportedAt, appVersion: APP_VERSION, cityFilter, scopeLabel });
          const now = new Date();
          const stamp = `${localDateInput(now)}-${now.toTimeString().slice(0, 5).replace(':', '')}`;
          const safeScope = scopeLabel.replace(/[\\/:*?"<>|]/g, '-');
          const filteredCount = typeof filterShareReportRecords === 'function' ? filterShareReportRecords(records, cityFilter).length : records.length;
          downloadText(html, `校招投递进展报告-${safeScope}-${stamp}.html`, 'text/html;charset=utf-8');
          showToast(`已导出${scopeLabel}的分享报告，共 ${filteredCount} 条记录`);
        });
      }

      // 通用文本文件下载（.ics 等非 JSON 产物）；downloadPayload 仅用于 JSON
      function downloadText(text, filename, mime) {
        const blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }

      // 导出日程到系统日历：日历入口默认导出全部事实事件，前瞻提醒仍由 collectScheduleEvents 独立负责。
      function icsExportContext(origin = 'calendar') {
        const now = new Date();
        const useCalendarView = origin === 'calendar';
        const year = useCalendarView && calViewYear ? calViewYear : now.getFullYear();
        const month = useCalendarView && calViewYear ? calViewMonth : now.getMonth();
        return { now, year, month, date: useCalendarView ? (calSelectedDate || localDateInput(now)) : localDateInput(now) };
      }
      function icsExportEvents(source, mode, context) {
        return collectCalendarExportEvents(source, { mode, now: context.now, year: context.year, month: context.month, date: context.date });
      }
      function updateIcsExportCounts(source, context) {
        for (const mode of ['all', 'month', 'day', 'open']) {
          const target = $(`#icsCount${mode[0].toUpperCase()}${mode.slice(1)}`);
          if (!target) continue;
          target.textContent = `${icsExportEvents(source, mode, context).length} 项`;
        }
      }
      function openIcsExportDialog(origin = 'calendar') {
        if (!records.length || !collectCalendarExportEvents(records, { mode: 'all', now: new Date() }).length) { showToast('暂无日程'); return; }
        const context = icsExportContext(origin);
        icsDialogContext = context;
        const allRadio = document.querySelector('input[name="icsExportMode"][value="all"]');
        if (allRadio) allRadio.checked = true;
        const season = $('#icsSeason');
        season.innerHTML = seasonOptions(seasonScope,true);
        season.onchange = () => updateIcsExportCounts(exportScope('icsSeason'),context);
        season.onchange();
        const dialog = $('#icsExportDialog');
        if (dialog) dialog.showModal();
      }
      function closeIcsExportDialog() {
        const dialog = $('#icsExportDialog');
        if (dialog && dialog.open) dialog.close();
        icsDialogContext = null;
      }
      let icsDialogContext = null;
      function exportIcs(recordId, origin = 'calendar') {
        const source = recordId ? records.filter(r => r.id === recordId) : records;
        if (recordId) {
          const events = collectCalendarExportEvents(source, { mode: 'all', now: new Date() });
          if (!events.length) { showToast('这条记录还没有日程'); return; }
          const safeCompany = String((source[0] && source[0].company) || '投递').replace(/[\\/:*?"<>|]/g, '-');
          downloadText(buildIcs(events, `${safeCompany}日程`), `${safeCompany}-全部日程-${localDateInput(new Date())}.ics`, 'text/calendar;charset=utf-8');
          showToast(`已导出 ${events.length} 项日程`);
          return;
        }
        openIcsExportDialog(origin);
      }
      function confirmIcsExport() {
        const selected = document.querySelector('input[name="icsExportMode"]:checked');
        const mode = selected ? selected.value : 'all';
        const context = icsDialogContext || icsExportContext();
        const events = icsExportEvents(exportScope('icsSeason'), mode, context);
        if (!events.length) { showToast('所选范围暂无日程'); return; }
        const labels = { all: '全部', month: '本月', day: '当日', open: '仅未完成' };
        const label = labels[mode] || '全部';
        const safeLabel = label.replace(/[\\/:*?"<>|]/g, '-');
        const stamp = mode === 'month' ? `${context.year}-${String(context.month + 1).padStart(2, '0')}` : mode === 'day' ? context.date : localDateInput(new Date());
        downloadText(buildIcs(events, `校招日程-${label}`), `校招日程-${scopeName($('#icsSeason').value)}-${safeLabel}-${stamp}.ics`, 'text/calendar;charset=utf-8');
        closeIcsExportDialog();
        icsDialogContext = null;
        showToast(`已导出 ${events.length} 项日程`);
      }

      // 导出简历 JSON（顶栏「导出简历」与简历页「导出 JSON」共用）
      function exportResume() {
        downloadPayload({ appVersion: APP_VERSION, exportedAt: new Date().toISOString(), resume: JSON.parse(JSON.stringify(resume)) }, `我的简历-${localDateInput(new Date())}.json`);
        showToast('简历 JSON 已导出');
      }

      // 盖章动效：Offer 到手，印章砸落（prefers-reduced-motion 下由 CSS 直接跳过）
      function playOfferStamp() {
        const overlay = document.createElement('div');
        overlay.className = 'stamp-overlay';
        overlay.innerHTML = '<div class="stamp-seal">OFFER</div>';
        document.body.appendChild(overlay);
        setTimeout(() => overlay.remove(), 1200);
      }

      function showToast(message, options = {}) {
        clearTimeout(toastTimer);
        els.toast.textContent = '';
        els.toast.classList.toggle('has-action', !!options.actionLabel);
        const span = document.createElement('span');
        span.textContent = message;
        els.toast.appendChild(span);
        if (options.actionLabel) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'toast-action';
          btn.textContent = options.actionLabel;
          btn.addEventListener('click', () => {
            els.toast.classList.remove('show', 'has-action');
            if (options.onAction) options.onAction();
          });
          els.toast.appendChild(btn);
        }
        els.toast.classList.add('show');
        const duration = options.duration || 2400;
        toastTimer = setTimeout(() => els.toast.classList.remove('show', 'has-action'), duration);
      }

      // 应用内确认框：替代原生 confirm()，风格统一、可 danger 样式化；Esc/点遮罩/取消均为 false
      let confirmResolve = null;
      let confirmResult = false;
      // 'ok' | 'cancel' | 'dismiss'：布尔返回值无法区分「点了取消按钮」与「Esc / 点遮罩关掉」，
      // 而查重场景里 Esc 应当中止整次操作，不该被当成任何一个按钮（否则按 Esc 会静默新增一条重复记录）。
      let confirmOutcome = 'cancel';
      function lastConfirmOutcome() { return confirmOutcome; }
      function confirmInApp(message, options = {}) {
        const dialog = $('#confirmDialog');
        if (!dialog || typeof dialog.showModal !== 'function') {
          const fallback = window.confirm(message);
          confirmOutcome = fallback ? 'ok' : 'cancel';
          return Promise.resolve(fallback);
        }
        // 重入保护：确认框已开着时再调用，showModal() 按规范会抛 InvalidStateError 并留下悬挂的 Promise。
        // 先把上一次按「取消」结算掉，再复用同一个弹窗。
        if (dialog.open) { confirmResult = false; confirmOutcome = 'dismiss'; settleConfirm(); }
        $('#confirmMessage').textContent = message;
        $('#confirmTitle').textContent = options.title || '请确认';
        const okBtn = $('#confirmOkBtn');
        okBtn.textContent = options.confirmText || '确定';
        okBtn.classList.toggle('danger', !!options.danger);
        const cancelBtn = $('#confirmCancelBtn');
        if (cancelBtn) cancelBtn.textContent = options.cancelText || '取消';
        confirmResult = false;
        confirmOutcome = 'cancel';
        return new Promise(resolve => {
          confirmResolve = resolve;
          dialog.showModal();
        });
      }

      let deferredInstallPrompt = null;

      function isStandaloneApp() {
        return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
      }

      function openInstallDialog() {
        $('#installDialog').showModal();
      }

      async function requestAppInstall() {
        if (!deferredInstallPrompt) return openInstallDialog();
        deferredInstallPrompt.prompt();
        const result = await deferredInstallPrompt.userChoice.catch(() => null);
        deferredInstallPrompt = null;
        if (result?.outcome === 'accepted') {
          $('#installAppBtn').hidden = true;
          showToast('已开始安装，稍后可从手机桌面打开');
        }
      }

      function initializeMobileApp() {
        const installButton = $('#installAppBtn');
        const canInstallFromWeb = location.protocol === 'https:' && !isStandaloneApp();
        installButton.hidden = !canInstallFromWeb;
        window.addEventListener('beforeinstallprompt', event => {
          event.preventDefault();
          deferredInstallPrompt = event;
          installButton.hidden = false;
        });
        window.addEventListener('appinstalled', () => {
          deferredInstallPrompt = null;
          installButton.hidden = true;
          showToast('校招投递管理器已安装到桌面');
        });
        if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
          window.addEventListener('load', () => navigator.serviceWorker.register('./service-worker.js').catch(() => {}), { once: true });
        }
      }
      bindSeasonUI();
      initializeRouter();
      populateSelects();
      render();
      renderResumeEditor();

      // ================= 我的简历：事件绑定（事件委托处理动态按钮） =================
      document.addEventListener('click', (event) => {
        const target = event.target.closest('[data-action]');
        if (!target) return;
        const action = target.getAttribute('data-action');
        const sec = target.getAttribute('data-section') || target.closest('.exp-item-card')?.getAttribute('data-section');
        const card = target.closest('.exp-item-card');
        if (action === 'add-kv') {
          event.preventDefault();
          addKvField(sec);
        } else if (action === 'add-exp') {
          event.preventDefault();
          addExperienceRow(sec);
        } else if (action === 'open-lib') {
          event.preventDefault();
          let libCard = card;
          if (!libCard && sec) {
            const block = target.closest('.resume-section-block');
            if (block && block.getAttribute('data-type') === 'exp') libCard = block.querySelector('.exp-item-card:last-of-type');
          }
          openFieldLibrary(sec, libCard);
        } else if (action === 'toggle-exp') {
          card?.classList.toggle('is-collapsed');
        } else if (action === 'move-exp-up' || action === 'move-exp-down') {
          event.preventDefault();
          if (!card?.parentElement) return;
          const siblings = [...card.parentElement.querySelectorAll('.exp-item-card')];
          const at = siblings.indexOf(card);
          const swapWith = action === 'move-exp-up' ? at - 1 : at + 1;
          if (swapWith < 0 || swapWith >= siblings.length) return;
          card.parentElement.insertBefore(card, action === 'move-exp-up' ? siblings[swapWith] : siblings[swapWith].nextSibling);
          renumberExpCards(card.parentElement);
        } else if (action === 'dup-exp') {
          event.preventDefault();
          if (!card?.parentElement) return;
          const clone = card.cloneNode(true);
          clone.classList.remove('is-collapsed');
          card.parentElement.insertBefore(clone, card.nextSibling);
          renumberExpCards(card.parentElement);
          showToast('已复制此段经历，记得修改内容后保存');
        } else if (action === 'del-exp-field') {
          event.preventDefault();
          // 与 del-kv / del-exp 同款：**只动 DOM，不碰 resume**。简历是「DOM 为草稿、
          // 点保存时才 collectResumeFromDom 收回」的模型；若在这里直接改 resume 再
          // renderResumeEditor()，用户在同一页其他字段里尚未保存的输入会被整体重渲染冲掉。
          // 同理不调 updateResumeCompletion()——它统计的是内存里的 resume（不是 DOM），
          // 此刻调用只会显示过期数字；计数在保存时随 renderResumeEditor 一起刷新。
          const wrap = target.closest('.exp-field-wrap');
          const name = target.getAttribute('data-key') || '该字段';
          wrap?.remove();
          showToast(`已删除字段「${name}」，点「保存简历」后生效`);
        } else if (action === 'del-kv') {
          event.preventDefault();
          const row = target.closest('.kv-row');
          const container = row?.parentElement;
          row?.remove();
          if (container && !container.querySelector('.kv-row')) {
            container.innerHTML = '<div class="resume-empty-hint">从字段库添加常用字段，或直接自定义输入</div>';
          }
        } else if (action === 'del-exp') {
          event.preventDefault();
          const parent = card?.parentElement;
          card?.remove();
          if (parent) {
            renumberExpCards(parent);
            if (!parent.querySelector('.exp-item-card')) {
              parent.innerHTML = '<div class="resume-empty-hint">还没有经历，点「＋ 添加」开始</div>';
            }
          }
        } else if (action === 'convert-section') {
          event.preventDefault();
          const block = target.closest('.resume-section-block');
          if (block) convertSectionType(block.getAttribute('data-section'));
        } else if (action === 'del-section') {
          event.preventDefault();
          const block = target.closest('.resume-section-block');
          if (!block) return;
          const name = block.getAttribute('data-section');
          confirmInApp(`确定删除区块「${name}」吗？保存后该段将从简历 JSON 中移除。`, { title: '删除区块', danger: true, confirmText: '删除' }).then(ok => {
            if (!ok) return;
            block.remove();
            updateResumeCompletion();
            showToast(`已删除区块「${name}」，点「保存简历」后生效`);
          });
        } else if (action === 'add-section') {
          event.preventDefault();
          openSectionDialog();
        }
      });
      // 字段库弹层
      $('#fieldLibraryGrid').addEventListener('click', (event) => {
        const item = event.target.closest('.field-library-item[data-field]');
        if (!item || item.classList.contains('is-added')) return;
        const name = item.getAttribute('data-field');
        const type = item.querySelector('.field-library-type')?.textContent || '';
        applyFieldFromLibrary(name, type);
      });
      $('#fieldLibraryCustomBtn').addEventListener('click', () => {
        if (!fieldLibraryContext) return;
        const name = prompt('自定义字段名称（保存后即成为插件填表匹配名）：');
        if (!name || !name.trim()) return;
        const trimmed = name.trim();
        $('#fieldLibraryDialog').close();
        applyFieldFromLibrary(trimmed, inferFieldType(trimmed));
      });
      $('#closeFieldLibraryDialog').addEventListener('click', () => $('#fieldLibraryDialog').close());
      $('#doneFieldLibraryDialog').addEventListener('click', () => $('#fieldLibraryDialog').close());
      $('#fieldLibraryDialog').addEventListener('click', event => { if (event.target === $('#fieldLibraryDialog')) $('#fieldLibraryDialog').close(); });
      $('#saveResumeBtn').addEventListener('click', collectAndSaveResume);
      $('#resumeExportBtn').addEventListener('click', exportResume);
      $('#resumeImportBtn').addEventListener('click', () => $('#resumeFileInput').click());
      $('#resumeFileInput').addEventListener('change', async (event) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        try {
          const parsed = JSON.parse(await file.text());
          const incoming = parsed?.resume && typeof parsed.resume === 'object' ? parsed.resume : parsed;
          if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw new Error('格式无效');
          resume = incoming;
          allowEmptyResumeSave = true;
          try { persistResume(); } finally { allowEmptyResumeSave = false; }
          renderResumeEditor();
          showToast('简历导入成功，已下发插件并纳入云同步');
        } catch (error) {
          alert(`导入失败：${error.message || '不是有效的简历 JSON 文件。'}`);
        }
      });
      $('#resumeResetBtn').addEventListener('click', async () => {
        if (!await confirmInApp('确定要清空简历全部内容并恢复默认结构吗？', { title: '重置简历', danger: true, confirmText: '清空并重置' })) return;
        resume = JSON.parse(JSON.stringify(DEFAULT_RESUME));
        allowEmptyResumeSave = true;
        try { persistResume(); } finally { allowEmptyResumeSave = false; }
        renderResumeEditor();
        showToast('简历已重置为默认结构');
      });

      $('#addBtn').addEventListener('click', () => openDialog());
      $('#installAppBtn').addEventListener('click', requestAppInstall);
      $('#toolSafetyBtn').addEventListener('click', openSafetyDialog);
      $('#toolIcsBtn').addEventListener('click', () => exportIcs(null, 'tools'));
      $('#exportRecordsBtn').addEventListener('click', exportData);
      $('#exportShareReportBtn').addEventListener('click', openShareReportDialog);
      $('#confirmShareReportBtn').addEventListener('click', exportShareReport);
      $('#cancelShareReportBtn').addEventListener('click', closeShareReportDialog);
      $('#closeShareReportDialog').addEventListener('click', closeShareReportDialog);
      $('#shareReportDialog').addEventListener('click', event => { if (event.target === $('#shareReportDialog')) closeShareReportDialog(); });
      $('#exportResumeBtn').addEventListener('click', exportResume);
      $('#offerStatusFilter').addEventListener('change', event => { offerFilterStatus = event.target.value; renderOffersView(); });
      $('#offerCityFilter').addEventListener('change', event => { offerFilterCity = event.target.value; renderOffersView(); });
      $('#offerTypeFilter').addEventListener('change', event => { offerFilterType = event.target.value; renderOffersView(); });
      $('#offerSortSelect').addEventListener('change', event => { offerSortMode = event.target.value; renderOffersView(); });
      $('#offerRulesBtn').addEventListener('click', openOfferRulesDialog);
      $('#closeOfferRulesDialog').addEventListener('click', () => $('#offerRulesDialog').close());
      $('#cancelOfferRulesBtn').addEventListener('click', () => $('#offerRulesDialog').close());
      $('#saveOfferRulesBtn').addEventListener('click', saveOfferRulesFromDialog);
      $('#resetOfferRulesBtn').addEventListener('click', resetOfferRules);
      $('#addOfferRuleBtn').addEventListener('click', () => {
        const host = $('#offerRulesList');
        if (!host) return;
        const index = host.querySelectorAll('.offer-rule-row').length;
        const id = `criterion-${Date.now()}-${index}`;
        host.insertAdjacentHTML('beforeend', `<div class="offer-rule-row" data-rule-index="${index}" data-rule-id="${id}"><input class="control" data-rule-label value="新评分项" maxlength="30"><input class="control offer-rule-weight" data-rule-weight type="number" min="0.1" max="100" step="0.1" value="1"><label class="offer-rule-enabled"><input type="checkbox" data-rule-enabled checked>启用</label><span class="offer-rule-actions"><button class="text-button" type="button" data-rule-up aria-label="上移评分项">上移</button><button class="text-button" type="button" data-rule-down aria-label="下移评分项">下移</button><button class="text-button danger" type="button" data-rule-delete>删除</button></span></div>`);
      });
      $('#offerRulesList').addEventListener('click', event => {
        const row = event.target.closest('.offer-rule-row');
        if (!row) return;
        if (event.target.closest('[data-rule-delete]')) { row.remove(); return; }
        if (event.target.closest('[data-rule-up]') && row.previousElementSibling) row.parentElement.insertBefore(row, row.previousElementSibling);
        if (event.target.closest('[data-rule-down]') && row.nextElementSibling) row.parentElement.insertBefore(row.nextElementSibling, row);
      });
      $('#offerCompensationMode').addEventListener('change', renderOfferCompensationFields);
      $('#offerForm').addEventListener('submit', event => { event.preventDefault(); saveOfferDialog(); });
      $('#closeOfferDialog').addEventListener('click', () => $('#offerDialog').close());
      $('#cancelOfferDialog').addEventListener('click', () => $('#offerDialog').close());
      $('#offerSourceFacts').addEventListener('click', event => {
        const button = event.target.closest('[data-offer-view-record]');
        if (!button) return;
        const id = button.dataset.offerViewRecord;
        $('#offerDialog').close();
        switchView('records');
        openRecordDrawer(id);
      });
      $('#offerList').addEventListener('click', event => {
        const button = event.target.closest('[data-offer-action="edit"]');
        if (button) { openOfferDialog(button.dataset.offerId); return; }
        const row = event.target.closest('tr[data-offer-id]');
        if (row && !event.target.closest('input,button')) openOfferDialog(row.dataset.offerId);
      });
      $('#offerList').addEventListener('change', event => {
        const input = event.target.closest('[data-offer-select]');
        if (!input) return;
        if (input.checked && selectedOfferIds.size >= 4) {
          input.checked = false;
          showToast('重点对比最多选择 4 个 Offer');
          return;
        }
        if (input.checked) selectedOfferIds.add(input.dataset.offerSelect); else selectedOfferIds.delete(input.dataset.offerSelect);
        renderOffersView();
      });
      // v4.29.0：未来安排面板的「导出日历」按钮随面板迁入日历页时去重（日历头部已有
      // 「导出 .ics」，工具页还有一个），这里的旧绑定一并拆除——面板里没有这个元素了，
      // 保留绑定会在启动时对 null 调 addEventListener 直接崩。
      // 洞察面板：漏斗口径切换（记录 / 公司去重）+ 卡点清单点击直达记录
      $('#funnelScopeBtn').addEventListener('click', () => {
        funnelScope = funnelScope === 'company' ? 'record' : 'company';
        renderInsights();
      });
      // 洞察精简 / 完整切换（偏好存本机 ui.v1）
      $('#insightsCompactBtn').addEventListener('click', toggleInsightsCompact);
      // 悬浮明细：事件委托。mouseenter/mouseleave 不冒泡，所以用 mouseover/mouseout + relatedTarget 判定，
      // 否则在触发元素内部子节点之间移动时会反复闪烁。
      // v4.25.0 起台账收纳组头的岗位胶囊（.multi-company-item）也带 data-tip-kind，
      // 委托抽成 bindTipDelegation 在洞察面板与台账表格两个宿主上各绑一份——
      // 两个宿主都是**静态容器**（innerHTML 重写不换掉容器本身），委托才能在重渲染后继续生效。
      function bindTipDelegation(host) {
        if (!host || host.__tipBound) return;
        host.__tipBound = true;
        host.addEventListener('mouseover', event => {
          const target = event.target.closest('[data-tip-kind]');
          if (!target || target === tipTarget) return;
          showTipFor(target);
        });
        host.addEventListener('mouseout', event => {
          const target = event.target.closest('[data-tip-kind]');
          if (!target) return;
          if (event.relatedTarget && target.contains && target.contains(event.relatedTarget)) return;
          hideTip();
        });
        // 键盘用户同样能读到明细：城市行 / 指标卡 / 比例条分段 / 岗位胶囊都带 tabindex 或本身可聚焦
        host.addEventListener('focusin', event => {
          const target = event.target.closest('[data-tip-kind]');
          if (target) showTipFor(target);
        });
        host.addEventListener('focusout', () => hideTip());
        host.addEventListener('click', event => {
          if (!isCoarsePointer()) return; // 有 hover 的设备交给 mouseover，点击留给「打开抽屉」等原有动作
          const target = event.target.closest('[data-tip-kind]');
          if (!target) return;
          if (target === tipTarget) { hideTip(); return; }
          showTipFor(target);
        });
      }
      bindTipDelegation($('#insightsBody'));
      bindTipDelegation($('#recordsTableScroll'));
      // 滚动后浮层位置就不再贴着触发元素了：直接隐藏，比跟着重算更省事也更不容易错位。
      // capture=true 才能收到面板内部滚动容器（.table-scroll 等）的 scroll 事件。
      window.addEventListener('scroll', () => { if (tipTarget) hideTip(); }, true);
      $('#alertList').addEventListener('click', event => {
        const item = event.target.closest('.alert-item[data-id]');
        if (item) openRecordFocus(item.dataset.id);
      });
      // ===== v4.4.0：表格/看板切换、看板拖拽、详情抽屉、⌘K 命令面板 =====
      $('#viewTableBtn').addEventListener('click', () => setRecordsView('table'));
      $('#viewBoardBtn').addEventListener('click', () => setRecordsView('board'));
      // 同企业收纳开关（v4.11.0）：视觉态由 renderRecordsView 统一回填，这里只翻偏好
      $('#groupToggle').addEventListener('click', () => setGroupByCompany(!uiPrefs.groupByCompany));
      // 一键全部折叠 / 全部展开（v4.26.0）：文案与方向都由 toggleAllCompanyGroups 自己判断
      $('#groupExpandToggle').addEventListener('click', toggleAllCompanyGroups);
      // 公司名失焦时给「拆成企业 + 机构」的建议；建议按钮是动态生成的，所以走容器委托
      $('#company').addEventListener('blur', updateOrgSplitHint);
      $('#orgUnit').addEventListener('input', updateOrgSplitHint);
      $('#orgSplitHint').addEventListener('click', event => {
        if (event.target.id !== 'orgSplitBtn') return;
        const m = matchOrgSplit($('#company').value);   // 与预览同一个判定，见 matchOrgSplit 的注释
        if (!m) return;
        $('#company').value = m[1];
        $('#orgUnit').value = m[2];
        updateOrgSplitHint();
        updateSameCompanyHint();   // 公司名变了，「该公司已有 N 个岗位」提示要跟着刷新
        showToast('已拆成企业与机构，两个都还能改');
      });
      // 看板的拖拽与点击委托统一绑在 #boardView（而不是 #boardCols）：
      // v4.17.0 起 Offer 与已结束改成了 #boardCols **外面**的两条横带，
      // 绑在 #boardCols 上的话它们的卡片既拖不动、列头也点不了，而且不报错。
      const boardView = $('#boardView');
      boardView.addEventListener('dragstart', event => {
        const card = event.target.closest('.board-card[data-id]');
        if (!card) return;
        draggingRecordId = card.dataset.id;
        card.classList.add('is-dragging');
        activateBoardDropZone(); // 有卡片被拖起 → 顶部投放区变为可投放态
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', card.dataset.id);
        }
      });
      boardView.addEventListener('dragend', () => {
        draggingRecordId = null;
        // 清理范围也要跟着放宽：横带里的卡片与 .board-row.is-drop 高亮同样需要复位，
        // 只清 .board-col 的话拖完 Offer 横带会留着一圈蓝框。
        boardView.querySelectorAll('.board-card.is-dragging').forEach(node => node.classList.remove('is-dragging'));
        boardView.querySelectorAll('.board-col.is-drop, .board-row.is-drop').forEach(node => node.classList.remove('is-drop'));
        clearBoardDropZone();
      });
      boardView.addEventListener('dragover', handleBoardDragOver);
      boardView.addEventListener('drop', handleBoardDrop);
      boardView.addEventListener('click', event => {
        // 列头 / 横带头点击 → 切到表格视图并按该阶段筛选（查看该阶段全部明细）；优先级高于卡片
        const head = event.target.closest('.board-col-head[data-stage], .board-row-head[data-stage]');
        if (head) { applyBoardColFilter(head.dataset.stage); return; }
        const card = event.target.closest('.board-card[data-id]');
        if (card) openRecordFocus(card.dataset.id);
      });
      boardView.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const head = event.target.closest('.board-col-head[data-stage], .board-row-head[data-stage]');
        if (head) { event.preventDefault(); applyBoardColFilter(head.dataset.stage); return; }
        const card = event.target.closest('.board-card[data-id]');
        if (!card) return;
        event.preventDefault();
        openRecordFocus(card.dataset.id);
      });
      // 顶部整宽推进投放区：在 #boardView 内、.board-cols 外，单独绑 dragover/dragleave/drop
      const boardDropZone = $('#boardDropZone');
      boardDropZone.addEventListener('dragover', handleDropZoneOver);
      boardDropZone.addEventListener('dragleave', handleDropZoneLeave);
      boardDropZone.addEventListener('drop', handleDropZoneDrop);
      // 抽屉：关闭（按钮 / 遮罩）、笔记增删、同公司切换、底部操作
      $('#closeDrawerBtn').addEventListener('click', closeRecordDrawer);
      $('#drawerBackdrop').addEventListener('click', closeRecordDrawer);
      $('#drawerBody').addEventListener('click', event => {
        const noteDel = event.target.closest('button[data-note-del]');
        if (noteDel) { deleteDrawerNote(noteDel.dataset.noteDel); return; }
        const sibling = event.target.closest('button[data-sibling]');
        if (sibling) { openRecordDrawer(sibling.dataset.sibling); return; }
        if (event.target.closest('#drawerNoteAddBtn')) {
          const input = $('#drawerNoteInput');
          addDrawerNote(input ? input.value : '');
        }
      });
      $('#drawerBody').addEventListener('keydown', event => {
        // 笔记输入框里 ⌘/Ctrl+Enter 快速提交
        if (event.target.id !== 'drawerNoteInput') return;
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          event.preventDefault();
          addDrawerNote(event.target.value);
        }
      });
      $('#drawerActions').addEventListener('click', async event => {
        const button = event.target.closest('button[data-drawer]');
        if (!button) return;
        const record = records.find(item => item.id === drawerRecordId);
        if (!record) return;
        const action = button.dataset.drawer;
        if (action === 'advance') return openAdvanceDialog(record);
        if (action === 'toggle-done') return toggleStageDone(record);
        if (action === 'close-outcome') return openCloseOutcomeDialog(record);
        if (action === 'offer') return openOfferDialog(record.id);
        if (action === 'edit') { closeRecordDrawer(); return openDialog(record); }
        if (action === 'ics') return exportIcs(record.id);
        if (action === 'delete') return requestDeleteRecord(record);
      });
      // 命令面板
      $('#cmdInput').addEventListener('input', event => {
        cmdItems = buildCmdItems(event.target.value);
        cmdActiveIndex = 0;
        renderCmdResults();
      });
      $('#cmdInput').addEventListener('keydown', event => {
        if (event.key === 'ArrowDown') { event.preventDefault(); moveCmdActive(1); return; }
        if (event.key === 'ArrowUp') { event.preventDefault(); moveCmdActive(-1); return; }
        if (event.key === 'Enter') { event.preventDefault(); runCmdItem(cmdActiveIndex); }
      });
      $('#cmdResults').addEventListener('click', event => {
        const item = event.target.closest('.cmd-item[data-index]');
        if (item) runCmdItem(Number(item.dataset.index));
      });
      $('#cmdResults').addEventListener('mousemove', event => {
        const item = event.target.closest('.cmd-item[data-index]');
        if (!item) return;
        const index = Number(item.dataset.index);
        if (index !== cmdActiveIndex) { cmdActiveIndex = index; renderCmdResults(); }
      });
      $('#cmdPalette').addEventListener('click', event => { if (event.target === $('#cmdPalette')) closeCmdPalette(); });
      // 全局快捷键（⌘K / N / / / ? / Esc）
      document.addEventListener('keydown', handleGlobalKeydown);
      // 首启引导 / 示例数据处置
      $('#firstRunGuide').addEventListener('click', event => {
        const button = event.target.closest('button[data-guide]');
        if (!button) return;
        const action = button.dataset.guide;
        if (action === 'clear') return clearSampleData();
        if (action === 'keep') { setSampleMode(false); uiPrefs.hideGuide = true; saveUiPrefs(); return render(); }
        if (action === 'add') return openDialog(null);
        if (action === 'demo') return loadDemoRecords();
        if (action === 'hide') { uiPrefs.hideGuide = true; saveUiPrefs(); render(); }
      });
      // 台账空状态 CTA（首启 / 筛选无结果）
      els.empty.addEventListener('click', event => {
        const button = event.target.closest('button[data-empty-action]');
        if (!button) return;
        const action = button.dataset.emptyAction;
        if (action === 'add') return openDialog(null);
        if (action === 'demo') return loadDemoRecords();
        if (action === 'clear') {
          els.search.value = '';
          els.filter.value = 'all';
          renderRecordsView();
        }
      });
      // Offer 对比矩阵：点行打开详情抽屉
      $('#offerMatrix').addEventListener('click', event => {
        const row = event.target.closest('tr[data-id]');
        if (row) openRecordFocus(row.dataset.id);
      });
      // 日历（v4.27.0，v4.30.0 重构）：点月格选中该日（日程流顶部插队全量明细，再点同一天取消）；
      // 点格内 chip 选中该日**并**直达详情抽屉；日程流行与对比矩阵同一交互直达抽屉（行本身是
      // button，键盘天然可达）；翻月与「今天」只动 calViewYear/Month（并取消选中），
      // 导出 .ics 直接复用工具页同一条流程。
      $('#calendarGrid').addEventListener('click', event => {
        const chip = event.target.closest('.cal-chip[data-id]');
        if (chip) {
          const cell = chip.closest('.cal-day[data-date]');
          if (cell) calSelectDay(cell.dataset.date);
          openRecordFocus(chip.dataset.id);
          return;
        }
        const cell = event.target.closest('.cal-day[data-date]');
        if (cell) calSelectDay(cell.dataset.date);
      });
      $('#calendarGrid').addEventListener('keydown', event => {
        if (!['Enter', ' '].includes(event.key)) return;
        if (event.target.closest('.cal-chip, .cal-done')) return;
        const cell = event.target.closest('.cal-day[data-date]');
        if (!cell) return;
        event.preventDefault();
        calSelectDay(cell.dataset.date);
      });
      $('#calFlowList').addEventListener('click', event => {
        const doneBtn = event.target.closest('[data-batch-done]');
        if (doneBtn) { batchMarkMailDone(doneBtn.dataset.batchDone); return; }
        const advanceBtn = event.target.closest('[data-batch-advance]');
        if (advanceBtn) { openBatchAdvanceDialog(advanceBtn.dataset.batchAdvance); return; }
        const closeBatchBtn = event.target.closest('[data-batch-close]');
        if (closeBatchBtn) { openBatchCloseOutcomeDialog(closeBatchBtn.dataset.batchClose); return; }
        const sub = event.target.closest('.cal-row-sub[data-id]');
        if (sub) { openRecordFocus(sub.dataset.id); return; }
        const multi = event.target.closest('.cal-row.is-multi[data-flow-key]');
        if (multi) {
          calFlowExpandedKey = calFlowExpandedKey === multi.dataset.flowKey ? '' : multi.dataset.flowKey;
          renderCalendarView();
          return;
        }
        const row = event.target.closest('.cal-row[data-id]');
        if (row) openRecordFocus(row.dataset.id);
      });
      $('#calPrevBtn').addEventListener('click', () => calendarShiftMonth(-1));
      $('#calNextBtn').addEventListener('click', () => calendarShiftMonth(1));
      $('#calTodayBtn').addEventListener('click', () => {
        const n = new Date();
        calViewYear = n.getFullYear();
        calViewMonth = n.getMonth();
        calSelectedDate = '';
        renderCalendarView();
      });
      $('#calExportIcsBtn').addEventListener('click', () => exportIcs(null, 'calendar'));
      $('#confirmIcsExportBtn').addEventListener('click', confirmIcsExport);
      $('#cancelIcsExportBtn').addEventListener('click', closeIcsExportDialog);
      $('#closeIcsExportDialog').addEventListener('click', closeIcsExportDialog);
      $('#icsExportDialog').addEventListener('click', event => { if (event.target === $('#icsExportDialog')) closeIcsExportDialog(); });
      $('#topSyncBtn').addEventListener('click', openSyncDialog);
      // 视图路由由 initializeRouter 接管（hashchange 驱动，支持 #/view 与旧锚点重定向）
      $('#closeDialog').addEventListener('click', closeDialog);
      $('#cancelDialog').addEventListener('click', closeDialog);
      // 新增区块弹窗（v4.11.0）：与 recordDialog 同款三处绑定 —— 提交、两个关闭按钮、
      // 点遮罩关闭。少绑任何一个都会留下「点了没反应」的死按钮。
      $('#sectionForm').addEventListener('submit', submitSectionForm);
      $('#closeSectionDialog').addEventListener('click', () => $('#sectionDialog').close());
      $('#sectionCancelBtn').addEventListener('click', () => $('#sectionDialog').close());
      $('#sectionDialog').addEventListener('click', event => { if (event.target === $('#sectionDialog')) $('#sectionDialog').close(); });
      els.form.addEventListener('submit', submitForm);
      // 公司名 / 岗位名输入时实时刷新「该公司已有 N 个岗位」提示
      $('#company').addEventListener('input', scheduleSameCompanyHint);
      $('#position').addEventListener('input', scheduleSameCompanyHint);
      $('#addTimelineBtn').addEventListener('click', addTimelineRow);
      $('#addEventBtn').addEventListener('click', addEventRow);
      // 刻意**没有**「切换类型就换输入控件」的监听（v4.24.0 删掉了）：时间粒度现在由
      // 「时刻填不填」决定，与类型无关。此前那段逻辑会在把类型改成「截止」时把时刻截成日期，
      // 等于用户手填的时刻被静默吃掉——正是这次要修的东西。
      $('#timelineEditor').addEventListener('click', event => {
        const del = event.target.closest('.tl-del');
        if (!del) return;
        if (document.querySelectorAll('#timelineEditor .tl-row').length <= 1) { showToast('至少保留一个阶段'); return; }
        del.closest('.tl-row').remove();
      });
      // 关键时间可以删到 0 条（不是每条记录都必须有时间），所以没有"至少保留一条"的拦截
      $('#eventEditor').addEventListener('click', event => {
        const del = event.target.closest('.tl-del');
        if (!del) return;
        del.closest('.ev-row').remove();
      });
      els.body.addEventListener('click', handleTableAction);
      // 搜索 / 筛选 / 排序变化后重渲染「当前视图」（表格或看板），两者共用同一份 getVisibleRecords
      els.search.addEventListener('input', renderRecordsView);
      els.filter.addEventListener('change', renderRecordsView);
      els.sort.addEventListener('change', renderRecordsView);
      els.dialog.addEventListener('click', event => { if (event.target === els.dialog) closeDialog(); });
      // 应用内确认框（替代原生 confirm）：确定=true，取消/Esc/点遮罩=false
      // 结算只发生一次：OK/Cancel 点击时立即 resolve，close 事件仅作 Esc / 点遮罩的兜底。
      // 不能把 resolve 只押在 close 上——部分 WebView / 内嵌浏览器不派发 <dialog> 的 close 事件，
      // 那样 await 会永久挂起，表现为「删除点了没反应」且无任何提示（浏览器实证发现）。
      function settleConfirm() {
        if (!confirmResolve) return;
        const resolve = confirmResolve;
        confirmResolve = null;
        resolve(confirmResult);
      }
      $('#confirmOkBtn').addEventListener('click', () => { confirmResult = true; confirmOutcome = 'ok'; settleConfirm(); $('#confirmDialog').close(); });
      $('#confirmCancelBtn').addEventListener('click', () => { confirmResult = false; confirmOutcome = 'cancel'; settleConfirm(); $('#confirmDialog').close(); });
      $('#confirmDialog').addEventListener('close', () => { settleConfirm(); });
      // Esc 取消：modal dialog 先派发 cancel 再派发 close，而部分环境只派发其中之一，
      // 因此两条都监听，确保 await 一定能结算。
      // Esc 记为 dismiss 而非 cancel：查重场景要能区分「用户明确选了取消按钮」与「用户什么都没选就关掉」。
      $('#confirmDialog').addEventListener('cancel', () => { confirmResult = false; confirmOutcome = 'dismiss'; settleConfirm(); });
      $('#confirmDialog').addEventListener('click', event => {
        if (event.target !== $('#confirmDialog')) return;
        confirmResult = false;
        confirmOutcome = 'dismiss'; // 点遮罩关掉同样视为「未作选择」
        settleConfirm();
        $('#confirmDialog').close();
      });
      // 推进阶段弹窗：点预设阶段直接推进；自定义则填输入框后点确认
      $('#advanceStageGrid').addEventListener('click', event => {
        const btn = event.target.closest('.advance-pick');
        if (btn) applyAdvance(btn.dataset.stage);
      });
      $('#confirmAdvanceBtn').addEventListener('click', () => applyAdvance($('#advanceCustom').value));
      $('#closeAdvanceDialog').addEventListener('click', closeAdvanceDialog);
      $('#cancelAdvanceDialog').addEventListener('click', closeAdvanceDialog);
      $('#advanceDialog').addEventListener('click', event => { if (event.target === $('#advanceDialog')) closeAdvanceDialog(); });
      $('#confirmCloseOutcomeBtn').addEventListener('click', () => {
        const selected = document.querySelector('input[name="closeOutcome"]:checked');
        applyCloseOutcome(selected && selected.value);
      });
      $('#closeCloseOutcomeDialog').addEventListener('click', closeCloseOutcomeDialog);
      $('#cancelCloseOutcomeBtn').addEventListener('click', closeCloseOutcomeDialog);
      $('#closeOutcomeDialog').addEventListener('click', event => { if (event.target === $('#closeOutcomeDialog')) closeCloseOutcomeDialog(); });
      // 批量推进弹窗（v4.31.0）：与单条推进同款交互——点预设阶段直接应用，自定义填框后确认
      $('#batchAdvanceStageGrid').addEventListener('click', event => {
        const btn = event.target.closest('.advance-pick');
        if (btn) applyBatchAdvance(btn.dataset.stage);
      });
      $('#confirmBatchAdvanceBtn').addEventListener('click', () => applyBatchAdvance($('#batchAdvanceCustom').value));
      $('#closeBatchAdvanceDialog').addEventListener('click', closeBatchAdvanceDialog);
      $('#cancelBatchAdvanceDialog').addEventListener('click', closeBatchAdvanceDialog);
      $('#batchAdvanceDialog').addEventListener('click', event => { if (event.target === $('#batchAdvanceDialog')) closeBatchAdvanceDialog(); });
      $('#confirmBatchCloseOutcomeBtn').addEventListener('click', () => {
        const selected = document.querySelector('input[name="batchCloseOutcome"]:checked');
        applyBatchCloseOutcome(selected && selected.value);
      });
      $('#closeBatchCloseOutcomeDialog').addEventListener('click', closeBatchCloseOutcomeDialog);
      $('#cancelBatchCloseOutcomeBtn').addEventListener('click', closeBatchCloseOutcomeDialog);
      $('#batchCloseOutcomeDialog').addEventListener('click', event => { if (event.target === $('#batchCloseOutcomeDialog')) closeBatchCloseOutcomeDialog(); });
      window.addEventListener('message', handleCaptureMessage);
      $('#closeSafetyDialog').addEventListener('click', () => $('#safetyDialog').close());
      $('#doneSafetyDialog').addEventListener('click', () => $('#safetyDialog').close());
      $('#safetyDialog').addEventListener('click', event => { if (event.target === $('#safetyDialog')) $('#safetyDialog').close(); });
      $('#setupBackupBtn').addEventListener('click', setupAutomaticBackup);
      $('#backupNowBtn').addEventListener('click', backupNow);
      $('#importBtn').addEventListener('click', () => $('#importFileInput').click());
      $('#importFileInput').addEventListener('change', importBackupFile);
      $('#importRecordsBtn').addEventListener('click', () => $('#importRecordsFileInput').click());
      $('#importRecordsFileInput').addEventListener('change', importRecordsFile);
      $('#closeRecordImportDialog').addEventListener('click', closeRecordImportDialog);
      $('#cancelRecordImportBtn').addEventListener('click', closeRecordImportDialog);
      $('#confirmRecordImportBtn').addEventListener('click', confirmRecordImport);
      $('#recordImportDialog').addEventListener('click', event => { if (event.target === $('#recordImportDialog')) closeRecordImportDialog(); });
      $('#restoreSnapshotBtn').addEventListener('click', restorePreviousSnapshot);
      $('#toolSyncBtn').addEventListener('click', openSyncDialog);
      $('#closeSyncDialog').addEventListener('click', () => $('#syncDialog').close());
      $('#cancelSyncDialog').addEventListener('click', () => $('#syncDialog').close());
      $('#syncDialog').addEventListener('click', event => { if (event.target === $('#syncDialog')) $('#syncDialog').close(); });
      $('#saveSyncBtn').addEventListener('click', saveSyncSettings);
      $('#disconnectSyncBtn').addEventListener('click', disconnectSync);
      // 邮件提醒（M3）：建议卡片操作事件委托 + 重新读取
      $('#mailList').addEventListener('click', event => {
        const btn = event.target.closest('button[data-mail-action]');
        if (!btn) return;
        const id = btn.dataset.mailId;
        const action = btn.dataset.mailAction;
        if (action === 'apply') applyMailSuggestion(id);
        else if (action === 'select-target') openMailLinkDialog(id);
        else if (action === 'new') openMailSeedDialog(id);
        else if (action === 'dismiss') dismissMailSuggestion(id);
        else if (action === 'reset-fields') {
          // 还原 AI 原值：删掉这封邮件的草稿再重画。改错了想回去，此前只能凭记忆重填。
          mailDrafts.delete(String(id));
          renderMailView();
        }
        else if (action === 'toggle-all') {
          // 全选 / 全不选二态切换：已全勾就全取消，否则全勾。
          // 不额外维护状态，直接读 DOM——候选列表每次渲染都会重建，存状态反而会与实际不符。
          const host = btn.closest('.mail-card');
          const boxes = host ? [...host.querySelectorAll('.mail-target-check')] : [];
          const allOn = boxes.length > 0 && boxes.every(b => b.checked);
          for (const b of boxes) b.checked = !allOn;
        }
      });
      // 就地编辑的草稿写入。用 input 事件（而不是 change）：日期/文本框每次改动都记，
      // 否则用户改完直接点「应用所选」而没触发 blur/change 时，草稿是空的——
      // 不过 apply 直接读 DOM，所以草稿只影响"重渲染后能不能保住改动"。
      $('#mailList').addEventListener('input', event => {
        const el = event.target.closest('[data-mail-edit]');
        if (!el) return;
        const card = el.closest('.mail-card');
        if (!card) return;
        const key = String(card.dataset.mailId || '');
        if (!key) return;
        const d = mailDrafts.get(key) || {};
        d[el.dataset.mailEdit] = el.value;
        mailDrafts.set(key, d);
      });
      $('#mailRefreshBtn').addEventListener('click', () => {
        if (!syncConfig.token) { openSyncDialog(); return; }
        showToast('正在重新读取邮件建议…');
        syncNow('manual');
      });
      $('#mailSettingsBtn').addEventListener('click', openMailSettings);
      $('#mailLinkSearch').addEventListener('input', renderMailLinkCandidates);
      $('#mailLinkOnlyBtn').addEventListener('click', () => finishManualMailLink('link'));
      $('#mailLinkApplyBtn').addEventListener('click', () => finishManualMailLink('apply'));
      $('#closeMailLinkDialog').addEventListener('click', closeMailLinkDialog);
      $('#cancelMailLinkBtn').addEventListener('click', closeMailLinkDialog);
      $('#mailLinkDialog').addEventListener('click', event => { if (event.target === $('#mailLinkDialog')) closeMailLinkDialog(); });
      $('#syncMailKeyGenBtn').addEventListener('click', generateMailEncKey);
      $('#saveMailSettingsBtn').addEventListener('click', saveMailSettings);
      $('#closeMailSettingsDialog').addEventListener('click', () => $('#mailSettingsDialog').close());
      $('#cancelMailSettingsDialog').addEventListener('click', () => $('#mailSettingsDialog').close());
      $('#mailSettingsDialog').addEventListener('click', event => { if (event.target === $('#mailSettingsDialog')) $('#mailSettingsDialog').close(); });
      $('#closeInstallDialog').addEventListener('click', () => $('#installDialog').close());
      $('#doneInstallDialog').addEventListener('click', () => $('#installDialog').close());
      $('#installDialog').addEventListener('click', event => { if (event.target === $('#installDialog')) $('#installDialog').close(); });
      startSeasonSafety();
      initializeMobileApp();
      // 简历下发：本地非空简历推给同页插件（content script 注入时机不确定，重试覆盖）
      if (!isResumeEmpty(resume)) {
        setTimeout(pushResumeToPlugin, 1000);
        setTimeout(pushResumeToPlugin, 3000);
      }
