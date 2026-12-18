      function seasonOptions(selected, includeAll = false) {
        const options = seasonConfig.seasons.map(s => [s.id,s.name]);
        if (includeAll) {
          options.unshift(['all','全部届别'],['none','未分类'], ...seasonYears().map(y => [y,`${y} 届全部`]));
        } else if (!selected) options.unshift(['','请选择招聘季']);
        else if (!options.some(([v]) => v === selected) && AJA.isValidSeasonId(selected)) options.push([selected,AJA.getSeasonLabel(selected)]);
        return options.map(([id,label]) => `<option value="${id}" ${selected === id ? 'selected' : ''}>${label}</option>`).join('');
      }
      function seasonYears() { return [...new Set(seasonConfig.seasons.map(s => String(s.graduationYear)))]; }
      function newSeasonId() { return AJA.isValidSeasonId(seasonScope) ? seasonScope : seasonConfig.defaultSeasonId; }
      function scopeName(scope) {
        return scope === 'all' ? '全部届别' : scope === 'none' ? '未分类' : /^20\d\d$/.test(scope) ? `${scope} 届全部` : AJA.getSeasonLabel(scope);
      }
      function seasonTag(r, force = false) {
        if (!force && AJA.isValidSeasonId(seasonScope)) return '';
        return `<span class="season-tag ${AJA.parseSeasonId(r.seasonId)?.type || ''}">${AJA.getSeasonLabel(r.seasonId)}</span>`;
      }
      function setScope(scope) {
        if ($('#recordDialog').open) {
          if (!confirm('放弃尚未保存的投递修改并切换招聘季？')) return renderSeasonBar();
          closeDialog();
        }
        if (drawerRecordId) closeRecordDrawer();
        seasonScope = scope;
        localStorage.setItem(SCOPE_KEY,JSON.stringify(scope));
        if (offerModuleReady) selectedOfferIds.clear();
        $('#allOffers').checked = false;
        if (!scopedRecords().some(r => r.stage === els.filter.value)) els.filter.value = 'all';
        render();
        renderMailView(); updateMailBadge();
        if (parseRoute() === 'tools') renderToolCards();
      }
      function publishSeasonOptions() {
        window.postMessage({source:'AUTUMN_TRACKER',type:'SEASONS_PUSH',ids:seasonConfig.seasons.map(s=>s.id),defaultId:seasonConfig.defaultSeasonId},'*');
      }
      let lastSeasonOptions = '';
      function renderSeasonBar() {
        const signature = JSON.stringify(seasonConfig);
        if (lastSeasonOptions !== signature) { lastSeasonOptions = signature; publishSeasonOptions(); }
        const year = seasonScope.split('-')[0];
        const years = seasonYears();
        const base = years.includes(year) ? year : newSeasonId().slice(0,4);
        const select = `<select aria-label="毕业届别" data-season-year><option value="all">全部届别</option>${years.map(y => `<option value="${y}">${y} 届</option>`).join('')}<option value="none">未分类</option><option value="manage">管理届别…</option></select>`;
        const buttons = ['', 'autumn','spring'].map((type,i) => {
          const value = type ? `${base}-${type}` : year === 'all' ? 'all' : base;
          return `<button type="button" class="${type}" data-scope="${value}" aria-pressed="${value === seasonScope}">${['全部','秋招','春招'][i]}</button>`;
        }).join('');
        for (const host of document.querySelectorAll('.season-bar')) {
          host.innerHTML = `${select}<div class="season-buttons">${buttons}</div>`;
          host.querySelector('select').value = year;
        }
        const list = scopedRecords();
        $('#seasonSummary').textContent = `${scopeName(seasonScope)} · 累计 ${list.length} 条记录 · 待投递 ${list.filter(r => r.stage === '待投递').length} 条`;
        const {events,offers} = getCrossSeasonReminders(records,seasonScope,new Date());
        const host = $('#otherSeasons');
        host.hidden = !events.length && !offers.length;
        host.innerHTML = host.hidden ? '' : `<details><summary>其他招聘季 · ${[events.length && `${events.length} 项安排`,offers.length && `${offers.length} 个待决定 Offer`].filter(Boolean).join('、')} · 查看</summary>${[...events.map(i => [i.record,`${i.date} ${i.time} ${i.type}`]),...offers.map(r => [r,'Offer 待决定'])].map(([r,text]) => `<button class="text-button" data-other="${escapeHtml(r.id)}">${seasonTag(r,true)} ${escapeHtml(r.company)} · ${escapeHtml(text)}</button>`).join('')}<button class="text-button" data-scope="all">显示全部招聘季</button></details>`;
      }
      function seasonModal(title,html,action,accept) {
        const dialog = $('#seasonDialog');
        dialog.innerHTML = `<div class="modal-head"><h2>${title}</h2><button type="button" class="close-btn" data-cancel>×</button></div><div class="form-body season-body">${html}<div id="seasonError" role="alert"></div><div class="season-footer"><button class="btn" data-cancel>稍后设置</button><button class="btn btn-primary" id="seasonAccept">${action}</button></div></div>`;
        dialog.querySelectorAll('[data-cancel]').forEach(b => b.onclick = () => { if (!seasonBusy) dialog.close(); });
        dialog.oncancel = e => { if (seasonBusy) e.preventDefault(); };
        $('#seasonAccept').onclick = async e => {
          const button = e.currentTarget;
          button.disabled = true;
          try { await accept(dialog); } catch (error) { $('#seasonError').textContent = error.message; }
          finally { button.disabled = false; }
        };
        if (!dialog.open) dialog.showModal();
      }
      function manageSeasons() {
        seasonModal('招聘季管理',`<label>新增或选择毕业届别<input class="control" type="number" min="2000" max="2099" id="settingYear" value="${newSeasonId().slice(0,4)}"></label><label>默认新增招聘季<select id="defaultType" class="control"><option value="spring">春招</option><option value="autumn">秋招</option></select></label><div>${seasonConfig.seasons.map(s => `${s.name} · ${getScopedRecords(records,s.id).length} 条`).join('<br>')}</div><button class="btn" id="reclassify">整理未分类记录</button><button class="btn" id="downloadCheckpoint">导出迁移前快照</button>`, '保存并切换', dialog => {
          const id = AJA.buildSeasonId($('#settingYear').value,$('#defaultType').value);
          if (!id) throw new Error('请输入 2000 到 2099 之间的毕业年份');
          seasonConfig = normalizeSeasonConfig({...seasonConfig,defaultSeasonId:id,defaultSeasonUpdatedAt:Date.now()});
          if (!saveRecords()) return;
          dialog.close(); setScope(id);
        });
        $('#defaultType').value = AJA.parseSeasonId(seasonConfig.defaultSeasonId).type;
        $('#reclassify').onclick = () => openClassification(false);
        $('#downloadCheckpoint').onclick = async () => {
          const snapshot = await dbGet('state','beforeMigration');
          if (snapshot) downloadPayload(snapshot,'校招迁移前完整备份.json'); else $('#seasonError').textContent = '本机没有迁移前快照';
        };
      }
      function restoreSeasonJournal() {
        const old = readSetting(TX_KEY,null);
        if (!old) return;
        localStorage.setItem(STORAGE_KEY,JSON.stringify(old.records));
        localStorage.setItem(SEASON_KEY,JSON.stringify(old.config));
        localStorage.removeItem(TX_KEY);
      }
      async function commitClassification(ids,seasonId,move,makeSpring) {
        if (syncBusy || seasonBusy || staleTab) throw new Error('请等待同步完成，或刷新页面后重试');
        seasonBusy = true;
        clearTimeout(syncPushTimer);
        try {
          const key = move ? 'beforeBatch' : 'beforeMigration';
          const before = await verifiedSnapshot(key);
          if (staleTab || JSON.stringify(records) !== JSON.stringify(before.records)) throw new Error('记录已变化，请刷新后重试');
          const next = applySeasonMigration(records,{ids,seasonId,move});
          const config = normalizeSeasonConfig({...seasonConfig, migrationVersion:move ? seasonConfig.migrationVersion : 1,
            ...(makeSpring ? {defaultSeasonId:seasonId.slice(0,4)+'-spring',defaultSeasonUpdatedAt:Date.now()} : {})}, next);
          if (next.length !== records.length || next.some((r,i) => r.id !== records[i].id)) throw new Error('迁移校验失败');
          localStorage.setItem(TX_KEY,JSON.stringify({records,config:seasonConfig}));
          try {
            for (const [k,v] of [[STORAGE_KEY,next],[SEASON_KEY,config]]) {
              const raw = JSON.stringify(v);
              localStorage.setItem(k,raw);
              if (localStorage.getItem(k) !== raw) throw new Error('写入校验失败');
            }
            localStorage.removeItem(TX_KEY);
          } catch (error) { restoreSeasonJournal(); throw error; }
          records = next; seasonConfig = config;
          saveRecords();
        } finally { seasonBusy = false; }
      }
      function openClassification(move) {
        const list = move ? getVisibleRecords() : records.filter(r => !r.seasonId);
        if (!list.length) return showToast('没有可整理的记录');
        const target = move ? (seasonScope.endsWith('-spring') ? seasonScope.replace('spring','autumn') : seasonScope.endsWith('-autumn') ? seasonScope.replace('autumn','spring') : newSeasonId()) : seasonConfig.defaultSeasonId.slice(0,4)+'-autumn';
        const setup = `<label>毕业届别<input class="control" id="migrationYear" type="number" value="${target.slice(0,4)}"></label><label>历史记录归属<select class="control" id="migrationType"><option value="autumn">秋招</option><option value="spring">春招</option></select></label><label><input type="checkbox" id="startSpring" checked> 将同届春招设为默认（秋、春招均会创建）</label>`;
        const destination = () => move ? $('#moveSeason').value : AJA.buildSeasonId($('#migrationYear').value,$('#migrationType').value);
        const allowed = new Set(list.map(r => r.id));
        let preview;
        seasonModal(move ? '批量修改招聘季' : '欢迎使用校招投递管理器 5.0',`<p>共 ${list.length} 条${move ? '当前筛选记录' : '未分类记录'}。操作前会先验证完整快照。</p>${move ? `<label>目标招聘季<select class="control" id="moveSeason">${seasonOptions(target)}</select></label>` : setup}<div id="moveStats"></div><details ${move?'open':''}><summary>查看记录并排除例外</summary><label><input type="checkbox" id="moveAll"> 全选无冲突记录</label><div class="season-list" id="moveList"></div></details><button class="text-button" id="exportBefore">导出完整备份</button>`,move?'确认移动':'确认迁移',async dialog => {
          const selected = [...dialog.querySelectorAll('[data-move]:checked')].map(el => preview[Number(el.dataset.move)]);
          const ids = new Set(selected.map(x => x.record.id));
          if (!destination()) throw new Error('请输入有效的四位毕业年份');
          if (move && !ids.size) throw new Error('请勾选记录');
          if (move && !confirm(`确认将 ${ids.size} 条记录移至${scopeName(destination())}？其中 ${selected.filter(r=>r.conflict).length} 条重复候选会独立保留。`)) return;
          const nextScope = move ? destination() : $('#startSpring').checked ? destination().slice(0,4)+'-spring' : destination();
          await commitClassification(ids,destination(),move,!move && $('#startSpring').checked);
          dialog.close(); setScope(nextScope);
          showToast(`已归类 ${ids.size} 条，跳过 ${list.length-ids.size} 条，发现 ${preview.filter(x=>x.conflict).length} 条重复候选`);
        });
        const update = () => {
          preview = buildSeasonMigrationPreview(records,{seasonId:destination(),ids:allowed,move});
          $('#moveStats').textContent = `${preview.length} 条可归类 · ${preview.filter(x=>x.conflict).length} 条可能重复`;
          $('#moveList').innerHTML = preview.map(({record:r,conflict},i) => `<label><input type="checkbox" data-move="${i}" ${!move ? 'checked':''}> ${escapeHtml(r.company)} · ${escapeHtml(r.position)} ${seasonTag(r,true)} ${conflict?' · 可能重复':''}</label>`).join('');
          $('#moveAll').checked = !move;
        };
        for (const el of document.querySelectorAll('#migrationYear,#migrationType,#moveSeason')) el.onchange = update;
        $('#moveAll').onchange = e => document.querySelectorAll('[data-move]').forEach((el,i) => el.checked = e.target.checked && !preview[i].conflict);
        $('#exportBefore').onclick = exportData;
        update();
      }
      async function startSeasonSafety() {
        window.addEventListener('storage', e => {
          if (![STORAGE_KEY,SEASON_KEY].includes(e.key) || e.newValue === e.oldValue) return;
          staleTab = true; clearTimeout(syncPushTimer);
          $('#seasonReload').hidden = false;
        });
        await initializeDataSafety();
        if (restorePaused) showToast('已暂停自动云同步。请核对恢复结果后手动同步');
        initializeCloudSync();
        if (syncConfig.token) await syncNow('auto');
        if (!sampleDataMode && !restorePaused && !seasonConfig.migrationVersion && records.some(r=>!r.seasonId) && !document.querySelector('dialog[open]')) {
          if (seasonScope !== 'all') setScope('all');
          openClassification(false);
        }
      }
      function bindSeasonUI() {
      document.addEventListener('click',e=>{
        const target=e.target.closest('[data-transfer],[data-choose-autumn]');
        if (!target) return;
        e.stopPropagation();
        if (target.dataset.transfer) startTransfer(target.dataset.transfer); else chooseAutumn();
      },true);
      $('#recordSeason').onchange = updateSameCompanyHint;
      $('#applicationUrl').addEventListener('input',scheduleSameCompanyHint);
      $('#allOffers').onchange = () => { selectedOfferIds.clear(); renderOffersView(); };
      document.addEventListener('change', e => {
        if (e.target.matches('[data-season-year]')) {
          if (e.target.value === 'manage') { renderSeasonBar(); manageSeasons(); }
          else setScope(e.target.value);
        }
      });
      document.addEventListener('click', e => {
        const button = e.target.closest('[data-scope],[data-other]');
        if (button?.dataset.scope) setScope(button.dataset.scope);
        if (button?.dataset.other) openRecordDrawer(button.dataset.other);
      });
      $('#moveRecords').onclick = () => openClassification(true);
      $('#seasonSettings').onclick = manageSeasons;
      $('#seasonReload').onclick = () => location.reload();
      }
      function historyHtml(seed) {
        const history = findHistoricalApplications(records,seed);
        if (!history.length) return '';
        return `<details><summary>历史投递 · ${history.length} 条</summary>${history.map(r => {
          const top = r.timeline.map(m=>m.stage).filter(s=>s!=='已结束').sort((a,b)=>stageOrder(b)-stageOrder(a))[0];
          return `<div>${seasonTag(r,true)} ${escapeHtml(r.company)} · ${escapeHtml(r.position)}<br>最高阶段 ${escapeHtml(top || '—')} · ${escapeHtml(r.stage)} · ${r.notes.length} 条笔记${r.notes.map(n=>`<p>${escapeHtml(n.text)}</p>`).join('')}</div>`;
        }).join('')}</details>`;
      }
      function transferButton(r) {
        return r.seasonId?.endsWith('-autumn') ? `<button type="button" class="text-button" data-transfer="${escapeHtml(r.id)}">转投春招</button>` : '';
      }
      function startTransfer(id) {
        const source = records.find(r=>r.id===id);
        if (!source?.seasonId?.endsWith('-autumn')) return;
        const target = source.seasonId.replace('autumn','spring');
        const previous = () => records.find(r=>r.sourceRecordId===id && r.seasonId===target);
        if (previous()) { setScope(target); openRecordDrawer(previous().id); return showToast('已转投，正在查看春招记录'); }
        seasonModal('转投至'+scopeName(target),`<strong>${escapeHtml(source.company)} · ${escapeHtml(source.position)}</strong><p>保留机构、城市、企业性质。新岗位从待投递开始，原记录和面经完整保留。</p>${[['url','投递网址（请核对有效性）'],['referral','内推联系方式'],['intent','意向度'],['salary','参考薪资']].map(([key,label])=>`<label><input type="checkbox" id="copy-${key}" ${key==='url'?'checked':''}> ${label}</label>`).join('')}`, '创建春招记录', async dialog => {
          const opts = Object.fromEntries(['url','referral','intent','salary'].map(k=>[k,$('#copy-'+k).checked]));
          const draft = normalizeRecord({...createTransferDraft(source,target,opts),seasonUpdatedAt:Date.now()});
          const result = await resolveDuplicate(findDuplicateRecord(records,draft),draft);
          if (result.action === 'cancel' || !dialog.open || previous()) return;
          if (result.action === 'edit') { dialog.close(); return openDialog(result.target); }
          records.unshift(draft);
          if (!saveRecords('已加入春招待投递')) { records.shift(); return; }
          dialog.close(); setScope(target); openRecordDrawer(draft.id);
        });
      }
      function chooseAutumn() {
        const list = getScopedRecords(records,seasonScope.replace('spring','autumn'));
        if (!list.length) return showToast('该届暂无秋招记录');
        seasonModal('从秋招记录中选择',`<select class="control" id="autumnSource">${list.map(r=>`<option value="${escapeHtml(r.id)}">${escapeHtml(r.company)} · ${escapeHtml(r.position)}</option>`).join('')}</select>`,'下一步',dialog=>{const id=$('#autumnSource').value;dialog.close();startTransfer(id);});
      }
      function exportScope(id) { return getScopedRecords(records,$('#'+id).value); }
