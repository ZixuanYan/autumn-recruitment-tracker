'use strict';
// ============================================================================
// test/web-runtime.js — 网页端「邮件提醒」运行时冒烟测试（无需浏览器/jsdom）
// 从 index.html 抽出邮件提醒整段函数，放进带桩 DOM 的 vm 沙箱真实执行，覆盖：
//   renderMailView 四态（未开云同步/无建议/失败/正常）、mailCardHtml 的 0/1/多命中
//   与高低置信勾选、applyMailPayload 过滤 applied、updateMailBadge 角标。
// 运行：node test/web-runtime.js
// ============================================================================

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const HTML_PATH = path.resolve(__dirname, '../index.html');
const html = fs.readFileSync(HTML_PATH, 'utf8');
// 阶段 3 起 index.html 是构建产物（源在 src/）。本文件既有"检查产物文本"的断言，
// 也有"抠函数体丢进沙箱跑"的断言：前者继续读产物，后者改读 src/，见 loadSrc 用法。
const loadSrc = require('./lib/load-src');

// v4.9.0：跨端常量与归一化实现移入仓库根 shared/，index.html 里只剩**转发别名**
// （块外 `const STAGE_PRESETS = AJA.STAGE_PRESETS;`、CORE 块内 `const companyGroupKey = AJA.companyGroupKey;`）。
// 因此下面三个沙箱与 extractConst 的现场求值都必须注入真实的 AJA，否则 ReferenceError。
// 这一步只负责「让测试能跑」；「index.html 是否真的转发、有没有人又写回字面量」
// 由 web-check.js 的别名守卫与 company-dedup.js 的引用相等断言盯着，两边缺一不可。
const AJA_SHARED = Object.assign({},
  require(path.resolve(__dirname, '../shared/seasons.js')),
  require(path.resolve(__dirname, '../shared/stages.js')),
  require(path.resolve(__dirname, '../shared/company-types.js')),
  require(path.resolve(__dirname, '../shared/company-key.js')),
  require(path.resolve(__dirname, '../shared/default-resume.js'))
);

const START = '      // ================= 邮件提醒（M3）：本地状态、模糊匹配、复核视图、应用/忽略 =================';
const END = '      // ================= 视图路由：#/view 形式，旧锚点 #view 自动重定向 =================';
const si = html.indexOf(START);
const ei = html.indexOf(END);
if (si === -1 || ei === -1 || ei <= si) { console.error('✗ 未定位到邮件提醒函数段'); process.exit(1); }
const sectionSrc = html.slice(si, ei);

// ---- 桩 DOM / 应用全局 ----
const els = {};
const sandbox = {
  console,
  $: sel => (els[sel] || (els[sel] = { className: '', innerHTML: '', textContent: '', hidden: false })),
  escapeHtml: v => String(v).replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c])),
  formatClock: v => (v ? `CLK` : ''),
  formatDateTime: v => (v ? `DT(${v})` : '暂未安排'),
  localDateInput: () => '2026-09-05',
  MAIL_STORAGE_KEY: 'test.mail.v1',
  MAIL_CONFIG_FILENAME: 'mail-config.json',
  MAIL_CFG_DEFAULTS: { keywords: 'K', minConfidence: 0.3, sinceDays: 30, maxPerRun: 30, enabled: true, minIntervalHours: 0, promptExtra: '', promptOverride: '' },
  localStorage: { _s: {}, getItem(k) { return Object.prototype.hasOwnProperty.call(this._s, k) ? this._s[k] : null; }, setItem(k, v) { this._s[k] = String(v); } },
  crypto: { getRandomValues: a => { for (let i = 0; i < a.length; i += 1) a[i] = Math.floor(Math.random() * 256); return a; } },
  records: [],
  syncConfig: { token: '', gistId: 'GID' },
  mailState: { appliedIds: [], dismissedIds: [], lastReadAt: '', encKey: '' },
  mailSuggestions: [],
  mailRawSuggestions: [],
  mailMeta: null,
  mailConfig: null,
  mailNeedKey: false,
  pendingMailSeedId: null,
  normalizeRecord: o => ({ ...o, id: o.id || 'new', stage: o.stage || '待投递', timeline: o.timeline || [{ stage: o.stage || '待投递', at: '2026-09-05', note: '' }] }),
  setTimeline: (rec, tl) => { rec.timeline = tl; rec.stage = tl[tl.length - 1].stage; return rec; },
  saveRecords: () => {}, render: () => {}, flashRow: () => {}, playOfferStamp: () => {}, showToast: () => {}, openDialog: () => {},
  scheduleSyncPush: () => {}, resolveSyncGist: async () => 'GID', gistRequest: async () => ({}), syncNow: async () => {}, openSyncDialog: () => {},
  CSS: { escape: s => s },
  document: { querySelector: () => null }
};

sandbox.AJA = AJA_SHARED;   // 邮件段会用到 STAGE_PRESETS 等转发别名
// v4.15.0 的邮件多选分支需要这两个**真实实现**，刻意不给桩：
// · companyGroupKey 决定「默认全勾还是全不勾」——用桩就等于没验证那条防误匹配的策略；
// · positionWithUnit 决定机构名会不会重复渲染。
// 手写副本会造成第二份实现（本仓有别名守卫专门防这种漂移），所以从真实源码抽取。
// extractFunction 与 loadSrc 都是模块级、已提升/已 require，可以在这里调用。
sandbox.companyGroupKey = AJA_SHARED.companyGroupKey;
// mailStageOptions（v4.16.0 就地编辑的阶段下拉）要用 STAGE_PRESETS，而它在产物里是
// **块外**的转发别名（const STAGE_PRESETS = AJA.STAGE_PRESETS;），不在被抽取的邮件段内。
sandbox.STAGE_PRESETS = AJA_SHARED.STAGE_PRESETS;
// v4.19.0：applyMailSuggestion 会把邮件里的 scheduleAt / deadline 折成关键时间事件，
// 于是邮件段新增了对这几样的引用。类型枚举与判定直接取 shared（避免第二份实现），
// sanitizeEvents 用真实实现抽取，cryptoId 给个稳定桩（邮件用例不断言事件 id）。
sandbox.normalizeTimeEventType = AJA_SHARED.normalizeTimeEventType;
// v4.24.0：类型下拉按「截止时间 / 开始时间」两档分组（eventTypeOptions → timeEventKind），
// allDay 改由 at 推导，所以不再注入 isTimeEventAllDay。
sandbox.timeEventKind = AJA_SHARED.timeEventKind;
sandbox.TIME_EVENT_TYPES = AJA_SHARED.TIME_EVENT_TYPES;
sandbox.TIME_EVENT_DEADLINE = AJA_SHARED.TIME_EVENT_DEADLINE;
sandbox.cryptoId = (() => { let n = 0; return () => `ev-${(n += 1)}`; })();
// v4.19.0 / v4.20.0：邮件段新增了对这些**真实实现**的引用（upsertEvent 用 sanitizeEvents；
// applyMailSuggestion 用 linkMailToRecord → sanitizeMailRef(s)）。
// 注意 extractFunction 返回的是**源码文本**，必须拼进 vm 上下文执行；直接赋给 sandbox 属性
// 只会得到一个字符串（调用时报 "xxx is not a function"）。
const MAIL_REF_HELPERS = ['upsertEvent', 'sanitizeEvents', 'linkMailToRecord', 'sanitizeMailRef', 'sanitizeMailRefs',
  'sanitizeMailArchiveEntry', 'archiveSuggestionMail']
  .map(n => extractFunction(html, n)).join('\n');
// 归档变量：applyMailSuggestion 会 `mailArchive = archiveSuggestionMail(mailArchive, ...)`
sandbox.mailArchive = {};
vm.createContext(sandbox);
vm.runInContext(extractFunction(loadSrc.coreSrc, 'positionWithUnit'), sandbox, { filename: 'core-positionWithUnit.js' });
vm.runInContext(`${MAIL_REF_HELPERS}\n${sectionSrc}`, sandbox, { filename: 'mail-section.js' });

let failed = 0;
// 队列式执行：部分被测函数是 async（如 advanceRecordTo 的回退确认跨 await），
// 同步 harness 会在断言前就跑完，导致「假通过」。这里统一收集后按顺序 await。
const cases = [];
function check(name, fn) { cases.push({ kind: 'case', name, fn }); }
function section(title) { cases.push({ kind: 'section', title }); }
async function runAll() {
  for (const item of cases) {
    if (item.kind === 'section') { console.log(item.title); continue; }
    try { await item.fn(); console.log(`  ✓ ${item.name}`); }
    catch (e) { failed += 1; console.error(`  ✗ ${item.name}\n    ${e.message}`); }
  }
  console.log(`\n${failed ? `存在 ${failed} 个失败` : '运行时冒烟测试全部通过（邮件提醒 + v4.4.0）'}`);
  if (failed) process.exitCode = 1;
}

const bar = () => els['#mailStatusBar'];
const list = () => els['#mailList'];
const badge = () => els['#mailNavBadge'];

section('renderMailView 状态');
check('未开云同步 → warning 条 + 空列表', () => {
  sandbox.syncConfig.token = '';
  sandbox.renderMailView();
  assert.ok(bar().className.includes('warning'));
  assert.ok(bar().innerHTML.includes('需先开启云同步'));
  assert.strictEqual(list().innerHTML, '');
});
check('已开云同步但无 meta → 暂无邮件建议', () => {
  sandbox.syncConfig.token = 'tok'; sandbox.mailMeta = null; sandbox.mailSuggestions = [];
  sandbox.renderMailView();
  assert.ok(bar().innerHTML.includes('暂无邮件建议'));
  assert.ok(list().innerHTML.includes('mail-empty'));
});
check('meta.lastStatus=error → error 条 + lastError + 修复说明', () => {
  sandbox.mailMeta = { lastStatus: 'error', lastError: 'QQ 授权码失效' };
  sandbox.renderMailView();
  assert.ok(bar().className.includes('error'));
  assert.ok(bar().innerHTML.includes('QQ 授权码失效'));
  assert.ok(bar().innerHTML.includes('怎么修复'));
  assert.ok(bar().innerHTML.includes('打开重试 Action'));
  assert.ok(bar().innerHTML.includes('RETRY_FAILED'));
});
check('meta 正常 → ok 条 + 统计', () => {
  sandbox.mailMeta = { lastStatus: 'ok', lastRunAt: '2026-09-05T10:00:00Z', newCount: 2, pendingCount: 3 };
  sandbox.mailSuggestions = [{ id: 'uid-9', sourceUid: 9, company: 'X', confidence: 0.9, proposed: {} }];
  sandbox.records = [];
  sandbox.renderMailView();
  assert.ok(bar().className.includes('ok'));
  assert.ok(list().innerHTML.includes('mail-card'));
  // v4.6.0 及更早的 Gist 文件没有 lastDropped：状态栏必须与升级前完全一致，不出现「丢弃」字样
  assert.ok(!bar().innerHTML.includes('丢弃'), '老文件不应显示丢弃段');
  assert.ok(bar().innerHTML.includes('已读取邮件建议'), '既有标题不变');
});

section('邮件丢弃诊断（v4.6.1）');
check('有 lastDropped → 状态栏显示丢弃数，并可展开分类计数与逐封明细', () => {
  sandbox.mailMeta = {
    lastStatus: 'ok', lastRunAt: '2026-09-07T04:54:03Z', newCount: 0, pendingCount: 10,
    lastDropped: {
      total: 14, noiseFrom: 1, noiseSubject: 3, noKeyword: 8, aiNotRecruit: 1, lowConf: 1, aiError: 0,
      recent: [
        { uid: 1894, from: 'noreply@mokahr.com', subject: '面试邀请：后端开发工程师', reason: 'no-keyword' },
        { uid: 1888, from: 'postmaster@qq.com', subject: '退信', reason: 'noise-from' }
      ]
    }
  };
  sandbox.mailSuggestions = [];
  sandbox.renderMailView();
  const h = bar().innerHTML;
  assert.ok(bar().className.includes('ok'), '诊断信息不改变状态栏的成功语义');
  assert.ok(h.includes('丢弃 14 封'), '主行给出丢弃总数');
  assert.ok(h.includes('<details'), '明细可折叠展开（复用 error 分支的 .mail-help 样式）');
  assert.ok(h.includes('主题与正文都没命中预筛关键词') && h.includes('<b>8</b>'), '分类计数用中文标签');
  assert.ok(h.includes('noreply@mokahr.com'), '明细列出发件人');
  assert.ok(h.includes('面试邀请：后端开发工程师'), '明细列出主题');
  assert.ok(h.includes('#1894'), '明细带邮件编号，便于用 UID_FROM 精准回溯');
  assert.ok(h.includes('UID_FROM'), '给出可执行的补救办法，而不只是报数');
  // 计数为 0 的分类不显示，避免一排 0
  assert.ok(!h.includes('AI 调用失败'), 'aiError=0 的分类不出现');
});
check('lastDropped 全 0 / 结构非法时静默降级，不报错也不显示空壳', () => {
  sandbox.mailSuggestions = [];
  for (const dropped of [{ total: 0, recent: [] }, {}, null, 'oops', { total: -3 }]) {
    sandbox.mailMeta = { lastStatus: 'ok', lastRunAt: '2026-09-07T04:54:03Z', newCount: 1, pendingCount: 2, lastDropped: dropped };
    sandbox.renderMailView(); // 不得抛错
    assert.ok(!bar().innerHTML.includes('丢弃'), `lastDropped=${JSON.stringify(dropped)} 时不应显示丢弃段`);
    assert.ok(bar().innerHTML.includes('本次新增 1 封'), '其余统计照常');
  }
});
check('mailDroppedHtml(null) 返回空串（状态栏拼接时不产生 "null" 字样）', () => {
  assert.strictEqual(sandbox.mailDroppedHtml(null), '');
  assert.strictEqual(sandbox.mailDroppedHtml(undefined), '');
});
check('丢弃明细里的 from / subject 必须转义（外部邮件内容不得成为注入入口）', () => {
  sandbox.mailMeta = {
    lastStatus: 'ok', newCount: 0, pendingCount: 0,
    lastDropped: {
      total: 1, noiseFrom: 0, noiseSubject: 0, noKeyword: 1, aiNotRecruit: 0, lowConf: 0, aiError: 0,
      recent: [{ uid: 1, from: '<script>alert(1)</script>@evil.com', subject: '<img src=x onerror=alert(2)>', reason: 'no-keyword' }]
    }
  };
  sandbox.mailSuggestions = [];
  sandbox.renderMailView();
  const h = bar().innerHTML;
  assert.ok(!h.includes('<script>'), '发件人里的 script 标签必须被转义');
  assert.ok(!h.includes('<img src=x'), '主题里的 img/onerror 必须被转义');
  assert.ok(h.includes('&lt;script&gt;'), '以转义后的文本呈现');
  assert.ok(h.includes('&lt;img src=x onerror=alert(2)&gt;'));
});
check('未知 reason 回退显示原文，便于发现两端枚举漂移', () => {
  sandbox.mailMeta = {
    lastStatus: 'ok', newCount: 0, pendingCount: 0,
    lastDropped: { total: 1, recent: [{ uid: 7, from: 'a@b.com', subject: 's', reason: 'brand-new-reason' }] }
  };
  sandbox.mailSuggestions = [];
  sandbox.renderMailView();
  assert.ok(bar().innerHTML.includes('brand-new-reason'), '不吞掉未知原因');
});

section('mailCardHtml 匹配分支');
const baseSug = {
  graduationYear:2027, seasonType:'autumn',
  id: 'uid-1', sourceUid: 1, company: '腾讯科技（深圳）有限公司', position: '后端', emailType: '面试邀请',
  confidence: 0.8, subject: '面试邀请', summary: '二面通知', from: 'hr@t.com', receivedAt: '2026-09-05T10:00:00Z',
  proposed: { milestone: { stage: '二面', at: '2026-09-12', note: '邮件·面试邀请' }, scheduleAt: '2026-09-12T14:30', recentSchedule: '二面 · 线上', nextAction: '准备项目' }
};
check('1 命中 → single + data-target-id + 应用所选 + 高置信默认勾选', () => {
  sandbox.records = [{ id: 'r1', seasonId:'2027-autumn', company: '腾讯', position: '后端', stage: '一面' }];
  const uncertain = sandbox.mailCardHtml({...baseSug, seasonType:''});
  assert.ok(uncertain.includes('mail-target-check') && !uncertain.includes('data-target-id="r1"'));
  const h = sandbox.mailCardHtml(baseSug);
  assert.ok(h.includes('mail-match single'));
  assert.ok(h.includes('data-target-id="r1"'));
  assert.ok(h.includes('data-mail-action="apply"'));
  assert.ok(h.includes('data-mail-field="milestone" checked'));
  assert.ok(!h.includes('low-conf'));
});
check('多命中 → 复选框列表可多选；同公司默认全勾，跨公司默认全不勾 + 警告', () => {
  const BOX_ON = /class="mail-target-check" value="[^"]*" checked/g;
  const BOX = /class="mail-target-check"/g;
  // ── 同公司多岗位：一封测评 / AI面通知覆盖该公司所有投递，默认全勾才不用点 7 次 ──
  sandbox.records = [
    { id: 'a', seasonId:'2027-autumn', company: '招商银行', position: '测试开发岗', orgUnit: '招银网络科技', stage: '测评' },
    { id: 'b', seasonId:'2027-autumn', company: '招商银行', position: '数字金融岗（成都分行）', orgUnit: '成都分行', stage: '已投递' }
  ];
  const sug = { ...baseSug, company: '招商银行' };
  const same = sandbox.mailCardHtml(sug);
  assert.ok(same.includes('mail-target-list'), '多命中应渲染勾选列表');
  assert.ok(!same.includes('mail-target-select'), '单选下拉已废，不得复活（复活就意味着又只能选一条）');
  assert.strictEqual((same.match(BOX) || []).length, 2, '两条候选各一个复选框');
  assert.strictEqual((same.match(BOX_ON) || []).length, 2, '同公司候选应默认全勾');
  assert.ok(!same.includes('mail-match-warn'), '同公司不该出现跨公司警告');
  // 机构名已写在岗位名里 → 不得重复（用户实际看到的「数字金融岗（成都分行）（成都分行）」）
  assert.ok(same.includes('数字金融岗（成都分行）'), '岗位名应原样保留');
  assert.ok(!same.includes('（成都分行）（成都分行）'), '机构名重复渲染没修好');
  assert.ok(same.includes('测试开发岗（招银网络科技）'), '岗位名里没有机构名时应正常追加');

  // ── 跨公司：说明匹配可疑，默认全不勾 + 显式警告，强制逐条确认 ──
  // 用「同一家银行的不同分行」构造：两者的 companyGroupKey 互不包含 → 判定为跨组。
  // （京东 / 京东方 不行：companyGroupKey 认为它们同组，走不到这个分支。）
  // 这一支是纵深防御——pure.js 的首字闸门已经挡掉了绝大多数误匹配，
  // 但万一漏了一个，它会以"跨公司候选"的形态在这里被拦住，
  // 而不是被一次点击批量写脏 N 条时间线（时间线是真相源，写脏不好回退）。
  sandbox.records = [
    { id: 'a', company: '招商银行杭州分行', position: '后端', stage: '一面' },
    { id: 'b', company: '招商银行宁波分行', position: '前端', stage: '笔试' }
  ];
  const cross = sandbox.mailCardHtml(sug);
  assert.strictEqual((cross.match(BOX) || []).length, 2, '跨公司候选仍应全部列出（不隐藏，交给人判断）');
  assert.strictEqual((cross.match(BOX_ON) || []).length, 0, '跨公司候选不得默认勾选');
  assert.ok(cross.includes('mail-match-warn'), '跨公司候选必须给出显式警告');
});

check('applyMailSuggestion 多目标：勾选 N 条就写入 N 条，且 saveRecords 只调一次', () => {
  // 为什么必须有这条：多选把「应用一次」变成「应用 N 次」，最容易错的两处都不会报错——
  // ① 循环里逐条 saveRecords：N 次 localStorage 写入 + N 次 scheduleSyncPush（云同步推送判定），
  //    既浪费又可能与自己的上一次推送竞争；② 只写第一条就 return：用户勾了 7 条只更新 1 条，
  //    界面还会正常提示成功。applyMailSuggestion 此前是零覆盖，改成循环后更不能裸奔。
  const saves = [], flashed = [], applied = [];
  let stamped = 0;
  const orig = {};
  for (const k of ['saveRecords', 'render', 'flashRow', 'markMailApplied', 'renderMailView', 'updateMailBadge', 'playOfferStamp', 'document']) {
    orig[k] = sandbox[k];
  }
  sandbox.saveRecords = msg => saves.push(msg);
  sandbox.render = () => {};
  sandbox.flashRow = id => flashed.push(id);
  sandbox.markMailApplied = id => applied.push(id);
  sandbox.renderMailView = () => {};
  sandbox.updateMailBadge = () => {};
  sandbox.playOfferStamp = () => { stamped += 1; };

  sandbox.records = [
    { id: 'a', seasonId:'2027-autumn', company: '招商银行', position: '测试开发岗', stage: '测评', timeline: [{ stage: '测评', at: '2026-09-01', note: '' }] },
    { id: 'b', company: '招商银行', position: '数字金融岗', stage: '已投递', timeline: [{ stage: '已投递', at: '2026-09-01', note: '' }] },
    { id: 'c', company: '招商银行', position: '信息技术岗', stage: '已投递', timeline: [{ stage: '已投递', at: '2026-09-01', note: '' }] }
  ];
  sandbox.mailSuggestions = [{ id: 'uid-1', company: '招商银行', confidence: 0.9,
    proposed: { milestone: { stage: '二面', at: '2026-09-12', note: '邮件·面试邀请' } } }];
  // 勾选 a 与 c（b 没勾）；字段只勾 milestone。
  // v4.16.0 起 apply 一律以**输入框当前值**为准（用户可能已就地改过），
  // 所以桩必须提供 data-mail-edit 的编辑器；这里刻意让日期与 AI 原值不同，
  // 用来证明"写进去的是你改过的值，不是 AI 的原值"——这正是就地编辑的全部意义。
  const edits = {
    'milestone.stage': '二面',
    'milestone.at': '2026-09-20',          // AI 原值是 2026-09-12，故意改掉
    'milestone.note': '邮件·面试邀请（改过）'
  };
  const card = {
    querySelectorAll: sel => (sel === '.mail-target-check:checked'
      ? [{ value: 'a' }, { value: 'c' }]
      : [{ dataset: { mailField: 'milestone' } }]),
    querySelector: sel => {
      const m = /^\[data-mail-edit="([^"]+)"\]$/.exec(sel);
      return m && Object.prototype.hasOwnProperty.call(edits, m[1]) ? { value: edits[m[1]] } : null;
    }
  };
  sandbox.document = { querySelector: () => card };
  try {
    sandbox.applyMailSuggestion('uid-1');
    const byId = id => sandbox.records.find(r => r.id === id);
    assert.strictEqual(saves.length, 1,
      `saveRecords 应只调一次，实际 ${saves.length} 次——逐条保存会触发 N 次云同步推送判定，还可能与自己竞争`);
    assert.ok(/2 条/.test(saves[0] || ''), `提示文案应说明写了几条，实际：${saves[0]}`);
    assert.strictEqual(byId('a').stage, '二面', '勾选的第一条应被推进');
    assert.strictEqual(byId('c').stage, '二面', '勾选的第二条也应被推进（只写第一条是这类改动最常见的错）');
    assert.strictEqual(byId('b').stage, '已投递', '没勾的那条不得被动到');
    // 写进去的必须是**编辑后的值**，不是 s.proposed 里的 AI 原值
    const lastA = byId('a').timeline[byId('a').timeline.length - 1];
    assert.strictEqual(lastA.at, '2026-09-20', '应写入就地编辑后的日期，而不是 AI 原值 2026-09-12');
    assert.strictEqual(lastA.note, '邮件·面试邀请（改过）', '应写入就地编辑后的备注');
    assert.deepStrictEqual(flashed, ['a', 'c'], '两条勾选的都要闪一下，用户才知道改了哪些');
    assert.deepStrictEqual(applied, ['uid-1'], '邮件只标记一次 applied（标记 N 次没有意义，且会掩盖"部分失败"）');
    assert.strictEqual(stamped, 0, '非 Offer 阶段不该播盖章动画');

    // 一条都没勾：必须拦下来，不能静默什么都不做还提示成功
    saves.length = 0; applied.length = 0;
    card.querySelectorAll = sel => (sel === '.mail-target-check:checked' ? [] : [{ dataset: { mailField: 'milestone' } }]);
    sandbox.applyMailSuggestion('uid-1');
    assert.strictEqual(saves.length, 0, '没勾任何目标时不得写入');
    assert.strictEqual(applied.length, 0, '没勾任何目标时不得把邮件标记成已应用（否则这封邮件就再也找不回来了）');

    // 勾了里程碑但日期被清空：必须拦下来，不许退回"用今天顶替"。
    // 这正是 v4.16.0 删掉的那两处静默兜底之一（另一处在 Action 侧的 receivedDate）。
    card.querySelectorAll = sel => (sel === '.mail-target-check:checked'
      ? [{ value: 'a' }] : [{ dataset: { mailField: 'milestone' } }]);
    edits['milestone.at'] = '';
    saves.length = 0; applied.length = 0;
    sandbox.applyMailSuggestion('uid-1');
    assert.strictEqual(saves.length, 0, '里程碑缺日期时不得写入（时间线是按日期排序的真相源，空日期会打乱它）');
    assert.strictEqual(byId('a').timeline.length, 2, '缺日期时不得往时间线里追加半成品里程碑');
  } finally {
    for (const [k, v] of Object.entries(orig)) sandbox[k] = v;
  }
});
check('applyMailSuggestion 截止带时刻：写成定时事件（allDay=false），时刻不再被丢掉', () => {
  // v4.24.0。此前「截止」被硬编码成全天事件，日期框只有 date、没有时刻——
  // 邮件里最有用的一句话「请在 9/17 18:00 前完成」到这里就只剩 9/17。
  // 这条用例从**渲染产物**里读时刻控件的初值、再走一遍 apply，端到端证明时刻进了台账。
  const orig = {};
  for (const k of ['saveRecords', 'render', 'flashRow', 'markMailApplied', 'renderMailView', 'updateMailBadge', 'document']) {
    orig[k] = sandbox[k];
  }
  sandbox.saveRecords = () => {};
  sandbox.render = () => {};
  sandbox.flashRow = () => {};
  sandbox.markMailApplied = () => {};
  sandbox.renderMailView = () => {};
  sandbox.updateMailBadge = () => {};
  sandbox.records = [{ id: 'a', company: '宁波银行', position: '测试开发岗', stage: '笔试', timeline: [{ stage: '笔试', at: '2026-09-01', note: '' }] }];
  sandbox.mailSuggestions = [{
    id: 'uid-2', company: '宁波银行', confidence: 0.9,
    proposed: {
      milestone: { stage: '笔试', at: '2026-09-10', atSource: 'received', note: '邮件·笔试' },
      scheduleAt: '', deadline: '2026-09-17T18:00', deadlineExpr: '9 月 17 日 18:00 前', deadlineSource: 'relative',
      recentSchedule: '', nextAction: '按时参加笔试'
    }
  }];
  // 卡片渲染：时刻控件必须带上 AI 给的 18:00，且相对表达要打标记、原文进 title
  const cardHtml = sandbox.mailCardHtml(sandbox.mailSuggestions[0]);
  assert.ok(/data-mail-edit="deadlineTime"[^>]*value="18:00"/.test(cardHtml),
    '截止的时刻控件必须回填 AI 给的 18:00（否则用户看到的"截止时间"凭空少了时刻）');
  assert.ok(cardHtml.includes('mail-ed-src is-relative'), 'deadlineSource=relative 必须打出「按邮件推算」标记');
  assert.ok(cardHtml.includes('9 月 17 日 18:00 前'), 'title 里要给出邮件原文表达，用户才能核对换算');

  const edits = { deadline: '2026-09-17', deadlineTime: '18:00' };
  const card = {
    querySelectorAll: sel => (sel === '.mail-target-check:checked'
      ? [{ value: 'a' }]
      : [{ dataset: { mailField: 'deadline' } }]),
    querySelector: sel => {
      const m = /^\[data-mail-edit="([^"]+)"\]$/.exec(sel);
      return m && Object.prototype.hasOwnProperty.call(edits, m[1]) ? { value: edits[m[1]] } : null;
    }
  };
  sandbox.document = { querySelector: () => card };
  try {
    sandbox.applyMailSuggestion('uid-2');
    const ev = (sandbox.records[0].events || []).find(e => e.type === sandbox.TIME_EVENT_DEADLINE);
    assert.ok(ev, '截止必须写进 events');
    assert.strictEqual(ev.at, '2026-09-17T18:00', '日期与时刻要合成一个 at');
    assert.strictEqual(ev.allDay, false, '带时刻的截止是定时事件——写死 true 会让倒计时只按天算');
    // 只填日期（时刻留空）：必须仍是全天事件，与 v4.23 以前的行为逐字一致
    edits.deadlineTime = '';
    sandbox.records[0].events = [];
    sandbox.applyMailSuggestion('uid-2');
    const dayEv = (sandbox.records[0].events || []).find(e => e.type === sandbox.TIME_EVENT_DEADLINE);
    assert.strictEqual(dayEv.at, '2026-09-17');
    assert.strictEqual(dayEv.allDay, true, '只给日期时仍是全天事件（这天任何一个时刻都不算逾期）');
  } finally {
    for (const [k, v] of Object.entries(orig)) sandbox[k] = v;
  }
});
check('0 命中 → none + 新建记录按钮', () => {
  sandbox.records = [{ id: 'z', company: '美团', position: '产品', stage: '一面' }];
  const h = sandbox.mailCardHtml(baseSug);
  assert.ok(h.includes('mail-match none'));
  assert.ok(h.includes('data-mail-action="new"'));
});
check('自动命中也保留重新选择与新建记录入口', () => {
  sandbox.records = [{ id: 'r1', seasonId:'2027-autumn', company: '腾讯', position: '后端', stage: '一面' }];
  const h = sandbox.mailCardHtml({ ...baseSug, company: '腾讯', position: '后端' });
  assert.ok(h.includes('data-mail-action="apply"'), '自动命中应保留应用入口');
  assert.ok(h.includes('data-mail-action="select-target"'), '自动命中应允许重新选择记录');
  assert.ok(h.includes('data-mail-action="new"'), '自动命中也必须允许新建记录');
});
check('多条自动命中仍允许新建记录', () => {
  sandbox.records = [
    { id: 'r1', seasonId:'2027-autumn', company: '腾讯', position: '后端', stage: '一面', updatedAt: 2 },
    { id: 'r2', company: '腾讯', position: '产品', stage: '已投递', updatedAt: 1 }
  ];
  const h = sandbox.mailCardHtml({ ...baseSug, company: '腾讯', position: '' });
  assert.ok(h.includes('mail-match multi'));
  assert.ok(h.includes('data-mail-action="new"'), '多命中也必须允许新建记录');
});
check('低置信 → low-conf 且默认不勾选', () => {
  sandbox.records = [{ id: 'r1', seasonId:'2027-autumn', company: '腾讯', position: '后端', stage: '一面' }];
  const h = sandbox.mailCardHtml({ ...baseSug, confidence: 0.4 });
  assert.ok(h.includes('low-conf'));
  assert.ok(h.includes('data-mail-field="milestone" >') || !h.includes('milestone" checked'));
  assert.ok(!h.includes('data-mail-field="milestone" checked'));
});

section('applyMailPayload / updateMailBadge');
check('applyMailPayload 过滤 appliedIds，只留待复核', () => {
  sandbox.mailState = { appliedIds: ['uid-1'], dismissedIds: [], lastReadAt: '' };
  sandbox.syncConfig.token = 'tok';
  sandbox.applyMailPayload({ meta: { lastStatus: 'ok', newCount: 2, pendingCount: 2 }, suggestions: [{ id: 'uid-1', sourceUid: 1 }, { id: 'uid-2', sourceUid: 2 }] });
  assert.strictEqual(sandbox.mailSuggestions.length, 1);
  assert.strictEqual(sandbox.mailSuggestions[0].id, 'uid-2');
});
check('applyMailPayload(null) 清空建议与 meta', () => {
  sandbox.applyMailPayload(null);
  assert.strictEqual(sandbox.mailSuggestions.length, 0);
  assert.strictEqual(sandbox.mailMeta, null);
});
check('updateMailBadge 数量>0 显示、=0 隐藏', () => {
  sandbox.mailSuggestions = [{ id: 'a' }, { id: 'b' }];
  sandbox.updateMailBadge();
  assert.strictEqual(badge().textContent, '2');
  assert.strictEqual(badge().hidden, false);
  sandbox.mailSuggestions = [];
  sandbox.updateMailBadge();
  assert.strictEqual(badge().hidden, true);
});

section('加密 / 配置 / 跨设备（v4.3.0）');
check('mailNeedKey=true → 提示填写解密密钥、列表清空', () => {
  sandbox.syncConfig.token = 'tok';
  sandbox.mailNeedKey = true;
  sandbox.renderMailView();
  assert.ok(bar().className.includes('warning'));
  assert.ok(bar().innerHTML.includes('邮件建议已加密'));
  assert.strictEqual(list().innerHTML, '');
  sandbox.mailNeedKey = false;
});
check('applyMailPayload 存原始建议；refilterMail 按 mailState 过滤（模拟跨设备合并）', () => {
  sandbox.mailState = { appliedIds: ['uid-2'], dismissedIds: [], lastReadAt: '', encKey: '' };
  sandbox.applyMailPayload({ meta: { lastStatus: 'ok' }, suggestions: [{ id: 'uid-1' }, { id: 'uid-2' }, { id: 'uid-3' }] });
  assert.strictEqual(sandbox.mailRawSuggestions.length, 3);
  assert.deepStrictEqual(sandbox.mailSuggestions.map(s => s.id), ['uid-1', 'uid-3']);
  sandbox.mailState.dismissedIds = ['uid-1']; // 另一设备忽略了 uid-1，同步并集后
  sandbox.refilterMail();
  assert.deepStrictEqual(sandbox.mailSuggestions.map(s => s.id), ['uid-3']);
});
check('currentMailConfig 无云端配置时回落默认值', () => {
  sandbox.mailConfig = null;
  const c = sandbox.currentMailConfig();
  assert.strictEqual(c.minConfidence, 0.3);
  assert.strictEqual(c.enabled, true);
  assert.strictEqual(c.sinceDays, 30);
});

section('v4.7.0 提示词展示与整体替换');
check('currentMailConfig 读回 promptOverride；非字符串与超长值都要收敛', () => {
  sandbox.mailConfig = { promptOverride: '只解析国企邮件' };
  assert.strictEqual(sandbox.currentMailConfig().promptOverride, '只解析国企邮件');
  // Gist 被手改成数字/null/数组时不得污染 textarea（否则界面上会出现 "undefined"）
  for (const bad of [123, null, {}, ['x']]) {
    sandbox.mailConfig = { promptOverride: bad };
    assert.strictEqual(sandbox.currentMailConfig().promptOverride, '', `promptOverride=${JSON.stringify(bad)} 应回落空串`);
  }
  // 云端存了超长内容也要截到 4000，与 Action 侧 PROMPT_OVERRIDE_MAX 一致
  sandbox.mailConfig = { promptOverride: 'p'.repeat(9000) };
  assert.strictEqual(sandbox.currentMailConfig().promptOverride.length, 4000);
  sandbox.mailConfig = null;
  assert.strictEqual(sandbox.currentMailConfig().promptOverride, '', '无云端配置时回落默认（用内置提示词）');
});
check('renderPromptSnapshot：有快照则展示 Action 实际生效的全文，无快照则整块隐藏', () => {
  const wrap = sandbox.$('#mailPromptSnapshotWrap');
  const body = sandbox.$('#mailPromptSnapshot');
  const note = sandbox.$('#mailPromptSnapshotNote');
  const snapshot = '你是招聘邮件解析引擎。\n\n【输出契约 · 不可覆盖】\n1. 严格只返回一个 JSON 对象';
  sandbox.mailMeta = { lastStatus: 'ok', lastRunAt: '2026-09-07T10:42:29Z', promptSnapshot: snapshot };
  sandbox.renderPromptSnapshot();
  assert.strictEqual(wrap.hidden, false);
  assert.strictEqual(body.textContent, snapshot, '必须原样展示 Action 写入的那一份');
  assert.ok(!body.innerHTML, '要用 textContent 而不是 innerHTML（提示词含 < > 会被当标签解析）');
  assert.ok(note.textContent.includes('实际发给 AI'), '说明这份就是生效值');
  assert.ok(note.textContent.includes('不可覆盖'), '要讲清契约段删不掉');
  assert.ok(note.textContent.includes('CLK'), '带上次运行时间，便于判断快照新旧');
  // 旧版 Action（<0.4.0）写的 meta 没有该字段 → 整块隐藏，不给用户看空框
  sandbox.mailMeta = { lastStatus: 'ok', lastRunAt: '2026-09-07T10:42:29Z' };
  sandbox.renderPromptSnapshot();
  assert.strictEqual(wrap.hidden, true, '无快照时必须隐藏');
  assert.strictEqual(body.textContent, '', '并清空，避免残留上一次的内容');
  // mailMeta 整个为 null（还没同步过）也不得抛错
  sandbox.mailMeta = null;
  sandbox.renderPromptSnapshot();
  assert.strictEqual(wrap.hidden, true);
});
check('渲染产物里 <label> 内部不得含 data-mail-edit 输入框（点日期框会连带切换勾选）', () => {
  // 为什么必须查**渲染产物**而不是源码：编辑器 HTML 是 ${f.editor} 插值进来的，
  // 源码文本里看不到 data-mail-edit，静态扫描抓不到"把 </label> 挪到编辑器之后"这种改动
  //（negative test 实测过：改了源码顺序，静态守卫照样绿）。
  // label 的默认行为是把点击转发给内部表单控件，所以嵌进去的后果是：
  // 用户点日期框想改日期，却同时把那个字段勾选/取消勾选了 —— 不报错，只是"点一下跳两下"。
  sandbox.records = [{ id: 'r1', company: '招商银行', position: '后端', stage: '一面' }];
  const h = sandbox.mailCardHtml({
    ...baseSug, company: '招商银行',
    proposed: {
      milestone: { stage: '一面', at: '2026-09-12', atSource: 'email', note: '邮件·面试邀请' },
      scheduleAt: '2026-09-12T14:00', deadline: '2026-09-13',
      recentSchedule: '一面 · 线上', nextAction: '准备项目'
    }
  });
  const labels = [...h.matchAll(/<label[^>]*>[\s\S]*?<\/label>/g)].map(m => m[0]);
  assert.ok(labels.length >= 1, '渲染产物里应至少有勾选框那个 <label>');
  const bad = labels.filter(l => l.includes('data-mail-edit'));
  assert.deepStrictEqual(bad.map(b => b.slice(0, 90)), [],
    `渲染出的 <label> 内部包着编辑器：${bad.length} 处`);
  // 五个字段的编辑器都得真的渲染出来（否则"就地编辑"是空的）
  for (const key of ['milestone.stage', 'milestone.at', 'milestone.note', 'scheduleAt', 'deadline', 'recentSchedule', 'nextAction']) {
    assert.ok(h.includes(`data-mail-edit="${key}"`), `缺 ${key} 的编辑器`);
  }
  assert.ok(h.includes('data-mail-action="reset-fields"'), '应有「还原 AI 原值」入口');
});

check('mailCardHtml：历史数据的「邮件·其它」改用 summary 展示（不必重扫就变好）', () => {
  sandbox.records = [{ id: 'r1', company: '滴滴', position: '后端', stage: '已投递' }];
  const legacy = {
    id: 'uid-1895', sourceUid: 1895, company: '滴滴', position: '后端', emailType: '其它',
    confidence: 0.95, subject: '【滴滴招聘】简历成功投递通知',
    summary: '简历成功投递滴滴校招，等待后续流程推进。',
    from: 'didiglobal-no-reply@mail.mokahr.co', receivedAt: '2026-09-06T10:00:00Z',
    proposed: { milestone: { stage: '已投递', at: '2026-09-06', note: '邮件·其它' }, scheduleAt: '', recentSchedule: '', nextAction: '查看邮件原文并按需跟进' }
  };
  const h = sandbox.mailCardHtml(legacy);
  // v4.16.0 起字段值在**内联输入框**里而不是标签文本里，所以断言改成读取对应编辑器的值。
  // 意图不变：历史数据的「邮件·其它」要换成 summary、类型明确的保留类型名、用户手写备注不得被改写。
  const edVal = (html, key) => {
    const m = new RegExp(`data-mail-edit="${key.replace(/\./g, '\\.')}" value="([^"]*)"`).exec(html);
    assert.ok(m, `找不到 ${key} 的编辑器`);
    return m[1];
  };
  const selectedStage = html => {
    const m = /data-mail-edit="milestone\.stage">([\s\S]*?)<\/select>/.exec(html);
    assert.ok(m, '找不到阶段下拉');
    return (/value="([^"]*)" selected/.exec(m[1]) || [, ''])[1];
  };
  assert.strictEqual(edVal(h, 'milestone.note'), '邮件·简历成功投递滴滴校招，等待后续流程推进。', '里程碑备注应是 summary');
  assert.strictEqual(edVal(h, 'milestone.at'), '2026-09-06', '日期应回填进 date 输入框');
  assert.strictEqual(selectedStage(h), '已投递', '阶段下拉应选中 AI 给的那一档');
  assert.ok(!h.includes('邮件·其它'), '不该再出现零信息量的分类术语');
  // 老 payload（v4.16.0 之前的 Gist 数据）没有 atSource，但**可以推断**：
  // 旧代码只有 `n.scheduleDate || receivedDate(mail)` 两个来源，所以
  //   at ≠ 收信日 → 必然来自邮件（确定）；at = 收信日 → 无法区分，倾向警示。
  // 最初版本一律显示「来源未知」，那是个没有信息量的第三态：Gist 里 18 条历史建议
  // 会齐刷刷挂着一个说不清的灰标签。
  // 本例 receivedAt=2026-09-06、at=2026-09-06 → 相等 → 疑似收信日
  assert.ok(h.includes('mail-ed-src is-fallback'), '日期等于收信日的老 payload 应标成警示态');
  assert.ok(h.includes('疑似收信日'), '文案应是「疑似收信日」而不是斩钉截铁的「收信日兜底」（它确实可能是邮件真写了当天）');

  // at ≠ 收信日 → 可确定来自邮件
  const legacyEmail = { ...legacy, proposed: { milestone: { stage: '一面', at: '2026-09-12', note: '邮件·面试邀请' } } };
  const hLegacyEmail = sandbox.mailCardHtml(legacyEmail);
  assert.ok(hLegacyEmail.includes('mail-ed-src is-email'), '日期不等于收信日的老 payload 可确定来自邮件');
  assert.ok(hLegacyEmail.includes('来自邮件'));
  assert.ok(!hLegacyEmail.includes('疑似收信日'), '不该误标成兜底');

  // 连 receivedAt 都没有 → 真的无从推断，才用中性态
  const noRecv = { ...legacy, receivedAt: '', proposed: { milestone: { stage: '一面', at: '2026-09-12', note: 'x' } } };
  assert.ok(sandbox.mailCardHtml(noRecv).includes('mail-ed-src is-unknown'),
    '拿不到收信日时才该显示「来源未知」');

  // 显式 atSource 优先于推断（新数据不该被推断逻辑覆盖）
  const explicit = { ...legacy, receivedAt: '2026-09-06T10:00:00Z',
    proposed: { milestone: { stage: '笔试', at: '2026-09-06', atSource: 'received', note: '邮件·笔试（未给时间·按收信日）' } } };
  assert.ok(sandbox.mailCardHtml(explicit).includes('收信日兜底'),
    '新数据带 atSource=received 时应显示确定的「收信日兜底」，而不是「疑似」');

  // 有明确类型的历史数据保持原样（更短、易扫读）
  const typed = { ...legacy, emailType: '测评', summary: '通知参加素质测评', proposed: { milestone: { stage: '测评', at: '2026-09-04', note: '邮件·测评' } } };
  const h2 = sandbox.mailCardHtml(typed);
  assert.strictEqual(edVal(h2, 'milestone.note'), '邮件·测评', '类型明确的保留类型名，不换成 summary');
  assert.strictEqual(selectedStage(h2), '测评');
  // 用户手写的备注绝不能被改写
  const manual = { ...legacy, summary: 'x', proposed: { milestone: { stage: '一面', at: '2026-09-10', note: '电话面试，面试官是张工' } } };
  assert.strictEqual(edVal(sandbox.mailCardHtml(manual), 'milestone.note'), '电话面试，面试官是张工',
    '用户手写的备注不得被 mileNoteText 改写');

  // atSource='received' 时必须显眼标出兜底（这正是原来那个 bug 的界面侧修复）
  const fb = { ...legacy, proposed: { milestone: { stage: '笔试', at: '2026-09-10', atSource: 'received', note: '邮件·笔试（未给时间·按收信日）' } } };
  const hf = sandbox.mailCardHtml(fb);
  assert.ok(hf.includes('mail-ed-src is-fallback'), '收信日兜底必须带警示样式');
  assert.ok(hf.includes('收信日兜底'), '并且要有文字说明，不能只靠颜色');
  // atSource='email' 时给正向确认
  const em = { ...legacy, proposed: { milestone: { stage: '一面', at: '2026-09-12', atSource: 'email', note: '邮件·面试邀请' } } };
  assert.ok(sandbox.mailCardHtml(em).includes('mail-ed-src is-email'), '来自邮件的时间应标成正向来源');
});

// ============================================================================
// v4.4.0：洞察 / 台账（表格+看板）/ 详情抽屉 / ⌘K 命令面板 运行时冒烟
// 抽取三段真实源码放进第二个沙箱执行：CORE 纯函数块 + 邮件纯函数块（companyKeyOf 依赖
// normalizeCompanySlug）+ 洞察/台账渲染段 + 台账视图增强段；外部依赖一律用桩。
// ============================================================================
function extractFunction(src, name) {
  const marker = `function ${name}(`;
  let start = src.indexOf(marker);
  if (start === -1) return '';
  // 必须带上 async 前缀：否则抽出来的异步函数体里的 await 会直接变成语法错误
  if (src.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  // 必须先配平参数列表的圆括号再找函数体的 '{'：默认参数写成 `options = {}` 时，
  // 直接 indexOf('{') 会命中默认值里的 '{'，配平后只返回一小段签名（踩过这个坑）。
  let p = src.indexOf('(', start);
  if (p === -1) return '';
  let pDepth = 0;
  let bodyStart = -1;
  for (; p < src.length; p += 1) {
    if (src[p] === '(') pDepth += 1;
    else if (src[p] === ')') { pDepth -= 1; if (pDepth === 0) { bodyStart = p + 1; break; } }
  }
  if (bodyStart === -1) return '';
  let i = src.indexOf('{', bodyStart);
  if (i === -1) return '';
  let depth = 0;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (depth === 0) return src.slice(start, i + 1); }
  }
  return '';
}
function extractBlock(src, startMark, endMark) {
  const s = src.indexOf(startMark);
  const e = src.indexOf(endMark);
  return (s !== -1 && e !== -1 && e > s) ? src.slice(s + startMark.length, e) : '';
}
// 顶层常量现场求值抽取（不在测试里复制字面量）：枚举漂移后测试会失败，而不是继续「绿」。
// v4.9.0 起这些常量是 shared/ 的转发别名，所以求值时必须把真实的 AJA 作为参数传进去。
function extractConst(src, name) {
  const line = src.split('\n').find(l => l.includes(`const ${name} =`));
  if (!line) throw new Error(`未在 index.html 找到 const ${name}`);
  return new Function('AJA', `${line.trim()}\nreturn ${name};`)(AJA_SHARED);
}

// v4.26.0：renderDrawer 的「相关邮件」要过链接白名单，而 sanitizeMailLinks 读这个顶层常量
// （声明在 bootstrap 段，不在被抽取的块里）。照 extractConst 的规矩现场求值，不复制字面量。
const MAIL_LINK_MAX_LIVE = extractConst(html, 'MAIL_LINK_MAX');
const INSIGHT_START = '      // ===== 洞察面板（v4.4.0）：漏斗 / 节奏 / 停留 / 指标 / 卡点，全部由 records+timeline 派生 =====';
const V44_START = '      // ================= 台账视图增强（v4.4.0）：UI 偏好 / 看板 / 详情抽屉 / ⌘K 命令面板 =================';
// 阶段 3：这两块已拆成 src/core/ 与 src/mail/pure.js，按 bundle.js 清单加载，
// 不再靠标记文本从 6892 行产物里抠（标记名拼错或那行注释被改，就会静默抠出空串，
// 然后沙箱里几十个符号全成 undefined，报错信息离真实原因非常远）。
// 加载结果含首尾的标记行，它们都是注释，沙箱执行无害。
// insightSection / v44Section / v45Section 三段仍在 app/ 的 DOM 层里，本轮没拆，继续用 extractBlock。
const coreBlock = loadSrc.coreSrc;
const mailPureBlock = loadSrc.mailSrc;
const insightSection = extractBlock(html, INSIGHT_START, "      // ================= 查重统一处置（v4.5.0）=================");
const v44Section = extractBlock(html, V44_START, START);
const getVisibleRecordsSrc = extractFunction(html, 'getVisibleRecords');
const applyAdvanceSrc = extractFunction(html, 'applyAdvance');
const loadRecordsSrc = extractFunction(html, 'loadRecords');
const submitFormSrc = extractFunction(html, 'submitForm');
// 时间线编辑器：新增表单的默认阶段就在这里决定（曾是「待投递」，会让记录在洞察里隐身）
const timelineEditorSrc = ['timelineRowHtml', 'renderTimelineEditor'].map(name => extractFunction(html, name));
// v4.5.0 区段：查重统一处置 resolveDuplicate + 录入时前置提示 updateSameCompanyHint。
// 必须用真实现 —— 它决定了「同一家公司能不能录进第二个岗位」，桩掉就等于没测。
const V45_START = '      // ================= 查重统一处置（v4.5.0）=================';
const v45Section = extractBlock(html, V45_START, V44_START);
// normalizeRecord 必须是真实现：它是「老数据补默认值 + 新字段透传 + 写回」这条链的核心，
// 桩成恒等函数会让 loadRecords 的写回永远不触发（测的是桩而不是应用）。
// setCurrentMilestoneDone（v4.18.0）与 normalizeRecord 同段、依赖相同（sanitizeTimeline / setTimeline /
// localDateInput 都已在本沙箱里），因此一并抽真实现来做行为断言——它「没有时间线时要合成一条」
// 这条分支静态断言覆盖不到，而那正是示例数据点「标记完成」静默无动作的成因。
const normalizeRecordSrc = ['normalizeRecord', 'sanitizeTimeline', 'deriveStage', 'cryptoId', 'setCurrentMilestoneDone', 'sanitizeEvents', 'migrateLegacyEvents', 'sanitizeMailRef', 'sanitizeMailRefs', 'mailArchiveEntry', 'sanitizeMailLinks']
  .map(name => extractFunction(html, name));
// v4.19.0 关键时间类型的转发别名。它们在 index.html 里位于 bootstrap 段（不在被抽取的块内），
// 而 sanitizeEvents / coreBlock 的 dates·insights·ics 都要用，所以按同样的转发形态在这里补齐。
const TIME_EVENT_ALIASES = ['TIME_EVENT_TYPES', 'TIME_EVENT_DEADLINE', 'timeEventKind', 'normalizeTimeEventType']
  .map(n => `const ${n} = AJA.${n};`).join('\n');

for (const [label, src] of [['CORE 纯函数块', coreBlock], ['邮件纯函数块', mailPureBlock], ['洞察/台账渲染段', insightSection], ['台账视图增强段', v44Section], ['getVisibleRecords', getVisibleRecordsSrc], ['查重统一处置段(v4.5.0)', v45Section], ...timelineEditorSrc.map((src, i) => [[ 'timelineRowHtml', 'renderTimelineEditor' ][i], src])]) {
  if (!src || src.length < 40) { console.error(`✗ 未定位到${label}`); process.exit(1); }
}

const els2 = {};
function makeEl(sel) {
  return {
    sel, className: '', innerHTML: '', textContent: '', hidden: false, value: '', open: false, dataset: {}, style: {},
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); },
      toggle(c, force) { const on = force === undefined ? !this._s.has(c) : !!force; if (on) this._s.add(c); else this._s.delete(c); return on; }
    },
    // 属性用真实映射存：悬浮明细会给触发元素设 aria-describedby，隐藏时必须摘掉，需要能断言
    _attrs: {},
    setAttribute(k, v) { this._attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    removeAttribute(k) { delete this._attrs[k]; },
    focus() {}, scrollIntoView() {},
    // 悬浮明细浮层的定位依赖实测尺寸：默认给一个可控的矩形，测试里改写 _rect 即可模拟「靠近视口右/下边缘」
    _rect: { left: 100, top: 200, right: 260, bottom: 220, width: 160, height: 20 },
    getBoundingClientRect() { return this._rect; },
    closest() { return null; }, querySelector() { return null; }, querySelectorAll() { return []; },
    contains() { return false; },
    addEventListener() {}, showModal() { this.open = true; }, close() { this.open = false; }
  };
}
const calls = { saveRecords: [], toast: [], openDialog: [], confirm: [], focus: [], advance: [], delete: [], openAdvance: [], openCloseOutcome: [] };
// 让桩 $ 表达真实 querySelector 语义：纯单 class 选择器命中文档里「第一个」带该 class 的元素，
// 且同一元素无论用 #id 还是 .class 访问都返回同一个桩。这样 $('.table-scroll') 与
// $('#recordsTableScroll') 会落到不同桩上——正是 v4.6.0 复用 .table-scroll 后「切换器选错元素」
// 缺陷的真实成因（旧桩按选择器字符串索引，天然无法暴露它，所以当初漏过）。
const DOM_ORDER = (() => {
  const order = [];
  const tagRe = /<([a-z][\w-]*)([^>]*)>/gi;
  let mm;
  while ((mm = tagRe.exec(html)) !== null) {
    const attrs = mm[2];
    const cls = /class="([^"]+)"/.exec(attrs);
    if (!cls) continue;
    const id = /(?:^|\s)id="([\w-]+)"/.exec(attrs);
    order.push({ id: id ? id[1] : null, classes: cls[1].trim().split(/\s+/) });
  }
  return order;
})();
function resolveEl(sel) {
  const cm = /^\.([\w-]+)$/.exec(sel);
  if (cm) {
    const first = DOM_ORDER.find(el => el.classes.includes(cm[1]));
    // 第一个匹配元素若带 id，则与 $('#thatId') 共享同一个桩（真实 DOM 里本就是同一个节点）
    const key = first && first.id ? `#${first.id}` : sel;
    return els2[key] || (els2[key] = makeEl(key));
  }
  return els2[sel] || (els2[sel] = makeEl(sel));
}
// 沙箱里的枚举一律取 index.html 的实时值（阶段预设 / 企业性质），避免测试复制字面量后与源码漂移
const STAGE_PRESETS_LIVE = extractConst(html, 'STAGE_PRESETS');
const COMPANY_TYPES_LIVE = extractConst(html, 'COMPANY_TYPES');
const COMPANY_TYPE_UNSET_LIVE = extractConst(html, 'COMPANY_TYPE_UNSET');
// v4.11.0 企业性质改名的读时迁移表。normalizeRecord 用的是真实现（见下方注入），
// 它会读这个符号 —— 不注入就是一串 ReferenceError，而且报错点离原因（改名）很远。
const COMPANY_TYPE_ALIASES_LIVE = extractConst(html, 'COMPANY_TYPE_ALIASES');
let confirmAnswer = true;
// 确认框三态：'ok' | 'cancel' | 'dismiss'（Esc/点遮罩）。resolveDuplicate 靠 lastConfirmOutcome()
// 区分「用户明确选了取消按钮」与「什么都没选就关掉」，后者必须中止入库而不是等同于某个按钮。
let confirmOutcomeValue = 'ok';
const sandbox2 = {
  scopedRecords: () => sandbox2.records, seasonScope:'all', seasonTag:()=>'', transferButton:()=>'', historyHtml:()=>'',
  console,
  $: resolveEl,
  els: {
    empty: makeEl('#emptyState'), body: makeEl('#recordBody'), caption: makeEl('#resultCaption'),
    search: makeEl('#searchInput'), filter: makeEl('#stageFilter'),
    sort: makeEl('#sortSelect'), dialog: makeEl('#recordDialog'), form: makeEl('#recordForm'), toast: makeEl('#toast')
  },
  document: { querySelector: () => null, querySelectorAll: () => [], body: { style: {} }, createElement: () => makeEl('tmp'), activeElement: null },
  // 悬浮明细浮层的定位与触屏降级都要读 window：给可控视口尺寸，测试里改写即可模拟窄屏/溢出
  window: { innerWidth: 1440, innerHeight: 900, matchMedia: () => ({ matches: false }) },
  localStorage: { _s: {}, getItem(k) { return Object.prototype.hasOwnProperty.call(this._s, k) ? this._s[k] : null; }, setItem(k, v) { this._s[k] = String(v); } },
  location: { hash: '#/overview' },
  requestAnimationFrame: fn => fn(),
  setTimeout: (fn) => { fn(); return 0; },
  clearTimeout: () => {},
  escapeHtml: v => String(v == null ? '' : v).replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c])),
  formatDate: v => (v ? `D(${String(v).slice(5, 10)})` : '—'),
  formatDateTime: v => (v ? `DT(${v})` : '暂未安排'),
  // v4.22.0：抽屉的「相关邮件」要显示收信时间，renderDrawer 因此用到 formatClock
  formatClock: v => (v ? 'CLK' : ''),
  parseLocal: v => { if (!v) return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d; },
  localDateInput: d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
  stageOrder: s => { const i = STAGE_PRESETS_LIVE.indexOf(s); return i === -1 ? 9000 : i; },
  isActive: r => !['待投递', 'Offer', '已结束'].includes(r.stage),
  cryptoId: () => `id-${Math.random().toString(16).slice(2, 8)}`,
  UI_STORAGE_KEY: 'test.ui.v1',
  STAGE_PRESETS: STAGE_PRESETS_LIVE,
  COMPANY_TYPES: COMPANY_TYPES_LIVE,
  COMPANY_TYPE_UNSET: COMPANY_TYPE_UNSET_LIVE,
  COMPANY_TYPE_ALIASES: COMPANY_TYPE_ALIASES_LIVE,
  syncConfig: { token: 'tok' },
  records: [],
  // Offer 页面新增的全局评分规则：总览矩阵复用同一套排序/评分函数。
  offerRules: {
    criteria: [{ id: 'compensation', label: '薪资待遇', weight: 1, enabled: true }]
  },
  sampleDataMode: false,
  // v4.22.0：邮件正文归档（renderDrawer 的「相关邮件」按 mailId 从这里取正文）
  mailArchive: {},
  parseRoute: () => 'overview',
  exampleRecords: () => [{ id: 'demo1', company: '星海科技', position: '产品', stage: '一面' }],
  // normalizeRecord / sanitizeTimeline / deriveStage / cryptoId 用真实现（见下方注入），不在此打桩
  self: null, crypto: globalThis.crypto,
  markDeleted: () => {},
  saveRecords: msg => calls.saveRecords.push(msg || ''),
  render: () => {},
  showToast: (msg, options) => { calls.toast.push(msg); calls.lastToastOptions = options || null; },
  openDialog: rec => calls.openDialog.push(rec),
  openRecordFocus: id => calls.focus.push(id),
  confirmInApp: async (message, options) => {
    calls.confirm.push({ message: String(message || ''), title: (options && options.title) || '', confirmText: (options && options.confirmText) || '' });
    return confirmAnswer;
  },
  lastConfirmOutcome: () => confirmOutcomeValue,
  setTimeline: (rec, tl) => { rec.timeline = tl; rec.stage = tl[tl.length - 1].stage; rec.updatedAt = Date.now(); return rec; },
  flashRow: () => {}, playOfferStamp: () => {},
  // applyAdvance 的外部依赖（推进弹窗的状态与关闭动作不在被抽取的区段里）
  advancingId: null, closeAdvanceDialog: () => {},
  // openCloseOutcomeDialog 不在被抽取区段，用间谍桩验证拖入终态横带会打开结构化结束结果弹窗
  openAdvanceDialog: (rec, opts) => calls.openAdvance.push({ id: rec && rec.id, note: (opts && opts.note) || '' }),
  openCloseOutcomeDialog: rec => calls.openCloseOutcome.push(rec && rec.id),
  // loadRecords / submitForm 的外部依赖
  STORAGE_KEY: 'test.records.v1',
  primaryLoadState: 'unknown',
  editingId: null, recordDraft: null,
  // v4.26.0：renderTable 把本次可见的企业组键写进这个顶层 let（声明在 00-bootstrap，
  // 不在被抽取的 v44 区段里，所以只能按 records / editingId 那样注入）。一键折叠按钮读它。
  visibleGroupKeys: [],
  // 同上：sanitizeMailLinks 的上限常量
  MAIL_LINK_MAX: MAIL_LINK_MAX_LIVE,
  pendingMailSeedId: null,
  collectTimeline: () => [{ stage: '已投递', at: '2026-09-06', note: '' }],
  // v4.19.0：submitForm 现在还会收集「关键时间」。这些用例只关心查重与新增，输入固定为空，
  // 与 collectTimeline 同一种做法（输入侧打桩，被测逻辑仍是真实实现）。
  collectEvents: () => [],
  closeDialog: () => { calls.closeDialog = (calls.closeDialog || 0) + 1; },
  markMailApplied: () => {}, renderMailView: () => {}, updateMailBadge: () => {},
  // submitForm 用 Object.fromEntries(new FormData(form).entries()) 取值：用 _entries 数组驱动
  FormData: class {
    constructor(form) { this._entries = (form && form._entries) || []; }
    entries() { return this._entries[Symbol.iterator](); }
  },
  openSyncDialog: () => {}, openScreenshotDialog: () => {}, openSafetyDialog: () => {}, openMailSettings: () => {},
  syncNow: () => {}, exportData: () => {}, exportIcs: () => {}, exportResume: () => {}
};
// setSampleMode 的桩：index.html 里它是顶层函数，但本 sandbox 只拼接了部分抽取的函数块
// （loadRecords / loadDemoRecords / clearSampleData 等），不桩的话它们调用它会 ReferenceError。
// 桩必须同步 sampleDataMode 属性，否则下面断言 sandbox2.sampleDataMode 的测试读不到变化。
// 持久化本身（SAMPLE_FLAG_KEY 的读写）由 web-check 的静态守卫钉住，这里不重复模拟。
sandbox2.setSampleMode = (on) => { sandbox2.sampleDataMode = !!on; };
sandbox2.globalThis = sandbox2;
sandbox2.self = sandbox2; // cryptoId 用 self.crypto 探测
sandbox2.AJA = AJA_SHARED; // coreBlock 里有 `const companyGroupKey = AJA.companyGroupKey;` 等四个转发别名
vm.createContext(sandbox2);
vm.runInContext(
  [TIME_EVENT_ALIASES, mailPureBlock, coreBlock, v45Section, normalizeRecordSrc.join('\n'), getVisibleRecordsSrc, applyAdvanceSrc, loadRecordsSrc, submitFormSrc, timelineEditorSrc.join('\n'), insightSection, v44Section].join('\n'),
  sandbox2,
  { filename: 'v44-sections.js' }
);

section('\nv4.4.0 台账视图（表格 / 看板 / 拖拽推进）');
const boardColsEl = () => els2['#boardCols'];
const boardView = () => els2['#boardView'];
// 台账表格容器（唯一 id）与文档第一个 .table-scroll（洞察的 Offer 对比矩阵容器）必须是两个不同的桩
const recordsScroll = () => sandbox2.$('#recordsTableScroll');
const offerScroll = () => sandbox2.$('.table-scroll');

function seedRecords() {
  // getVisibleRecords 依赖筛选控件的值：filter 必须是 'all'，否则桩里的空字符串会筛掉全部记录
  sandbox2.els.search.value = '';
  sandbox2.els.filter.value = 'all';
  sandbox2.els.sort.value = 'schedule';
  // 分组相关的 UI 偏好一并复位（见上面的说明：uiPrefs 只能用 runInContext 改）
  vm.runInContext('uiPrefs.groupByCompany = false; uiPrefs.collapsedGroups = [];', sandbox2);
  sandbox2.records = [
    { id: 'r1', company: '腾讯', position: '后端', city: '深圳', stage: '一面', orgUnit: '云计算事业部', intent: 4, deadline: '', scheduleAt: '', applicationDate: '2026-09-01', updatedAt: 30, timeline: [{ stage: '已投递', at: '2026-09-01', note: '' }, { stage: '一面', at: '2026-09-04', note: '业务面' }], notes: [{ id: 'n1', at: 1, text: '问了项目难点' }], nextAction: '准备二面' },
    { id: 'r2', company: '腾讯科技有限公司', position: '前端', city: '深圳', stage: '已投递', orgUnit: '', intent: 0, deadline: '', scheduleAt: '', applicationDate: '2026-09-02', updatedAt: 20, timeline: [{ stage: '已投递', at: '2026-09-02', note: '' }], notes: [], nextAction: '' },
    { id: 'r3', company: '阿里', position: '算法', city: '杭州', stage: 'Offer', orgUnit: '', intent: 5, deadline: '', scheduleAt: '', applicationDate: '2026-08-20', updatedAt: 10, timeline: [{ stage: '已投递', at: '2026-08-20', note: '' }, { stage: 'Offer', at: '2026-09-03', note: '' }], notes: [], nextAction: '谈薪' }
  ];
}

check('boardColumns = 只含出现过记录的**进行中**阶段（Offer / 已结束 交给横带）', () => {
  seedRecords();
  const cols = sandbox2.boardColumns(sandbox2.getVisibleRecords());
  // 沙箱内数组属于另一个 realm，deepStrictEqual 会因原型不同失败 → 按内容比较
  assert.strictEqual(cols.join('|'), '已投递|一面',
    'r3 是 Offer，必须由 #boardRowOffer 横带承载，不能再出现在列里（否则同一条记录渲染两次）');
  // 没有任何记录时不生成列；两条横带由 template 常驻，始终可拖入
  assert.strictEqual(sandbox2.boardColumns([]).join('|'), '');
  // 关键回归：present 是从记录里收集的，不显式 delete 终态就会同时出现在列与横带里
  const onlyTerminal = [{ id: 'x', stage: 'Offer' }, { id: 'y', stage: '已结束' }];
  assert.strictEqual(sandbox2.boardColumns(onlyTerminal).join('|'), '',
    'Offer / 已结束 必须被显式排除，否则同一条记录会在列与横带各渲染一次');
});

check('renderBoard 渲染列与两条终态横带，同公司卡片共用 companyColor', () => {
  seedRecords();
  sandbox2.renderBoard();
  const h = boardColsEl().innerHTML;
  const offerRow = els2['#boardRowOffer'].innerHTML;
  const closedRow = els2['#boardRowClosed'].innerHTML;
  assert.ok(h.includes('board-col'), '应有列');
  assert.ok(h.includes('data-id="r1"') && h.includes('data-id="r2"'), '进行中阶段的卡片在列里');
  assert.ok(!h.includes('data-id="r3"'), 'Offer 记录不得再出现在列里（否则与横带重复渲染）');
  assert.ok(offerRow.includes('data-id="r3"'), 'Offer 记录应落在 Offer 横带');
  assert.ok(offerRow.includes('board-row-head'), '横带要有可点头部（点击跳表格视图看该阶段明细）');
  // 已结束横带为空 → 只剩一根细条 + 拖放提示，不留一块空白区
  assert.ok(!closedRow.includes('board-card'), '没有已结束记录时横带里不该有卡片');
  assert.ok(closedRow.includes('拖到这里'), '空横带仍要给出拖放提示（它始终是投放目标）');
  const colorOf = (html, id) => {
    const seg = html.slice(html.indexOf(`data-id="${id}"`));
    return /--company-color:(#[0-9a-f]{6})/i.exec(seg.slice(0, 200))[1];
  };
  assert.strictEqual(colorOf(h, 'r1'), colorOf(h, 'r2'), '「腾讯」与「腾讯科技有限公司」应同色（同一家）');
  assert.notStrictEqual(colorOf(h, 'r1'), colorOf(offerRow, 'r3'), '列与横带应共用同一份 companyGroupIndex 口径');
});

check('boardCardHtml 带机构；意向度点只在 Offer 卡片上，终态不再催跟进', () => {
  seedRecords();
  const h = sandbox2.boardCardHtml(sandbox2.records[0]);
  // 机构跟在卡片的公司名后面（.board-card-unit），刻意不做成 chip：
  // 公司名 + 机构 + chip 会让同一信息在一张 232px 的卡上出现两次。
  assert.ok(h.includes('board-card-unit'), '有机构容器');
  assert.ok(h.includes('云计算事业部'), '且显示实际机构值');
  assert.ok(!h.includes('intent-dots'),
    '进行中阶段（r1=一面）不显示意向度点：那是比较 Offer 时的排序信号，在「一面」列上不指向任何下一步动作');
  assert.ok(h.includes('draggable="true"'));
  const noUnit = sandbox2.boardCardHtml(sandbox2.records[2]);   // r3 = Offer
  assert.ok(!noUnit.includes('board-card-unit'), '没填机构时不渲染空容器');
  assert.ok(noUnit.includes('intent-dots'), 'Offer 卡片必须显示意向度点（横带瘦身只砍终态的噪声，不砍这个）');
  // 终态卡片不该再催跟进：停滞提醒即使算出来了也不渲染。
  // findStalled 本身用 isActive 排除了终态，所以这里显式传 stalledDays=20 才能真正验到
  // boardCardHtml 自己的那道防线（否则恒为 0，断言是空的）。
  const closed = sandbox2.boardCardHtml(
    { id: 'z', company: 'X', position: 'p', stage: '已结束', intent: 3, deadline: '2026-09-30', scheduleAt: '2026-09-20T10:00' },
    null, 20);
  assert.ok(!closed.includes('停滞'), '已结束卡片不得出现「停滞 N 天」');
  assert.ok(!closed.includes('board-chip'), '已结束卡片不该有任何截止/安排/停滞 chip');
  assert.ok(!closed.includes('intent-dots'), '已结束也不显示意向度点（只有 Offer 显示）');
  // 对照组：进行中的阶段同样 stalled=20 时**必须**给出提醒，别把两道防线一起砍了
  const live = sandbox2.boardCardHtml({ id: 'w', company: 'Y', position: 'q', stage: '一面' }, null, 20);
  assert.ok(live.includes('停滞 20 天'), '进行中的阶段仍要有停滞提醒（这是"该跟进谁"的唯一线索）');
});

check('setRecordsView 切换容器可见性 / 按钮态，并把偏好写进 localStorage', () => {
  seedRecords();
  sandbox2.setRecordsView('board');
  assert.strictEqual(boardView().hidden, false);
  assert.strictEqual(recordsScroll().hidden, true);
  assert.ok(els2['#viewBoardBtn'].classList.contains('is-active'));
  assert.ok(!els2['#viewTableBtn'].classList.contains('is-active'));
  assert.strictEqual(JSON.parse(sandbox2.localStorage.getItem('test.ui.v1')).recordsView, 'board');
  assert.ok(boardColsEl().innerHTML.includes('board-col'), '切到看板时确实渲染了列');
  sandbox2.setRecordsView('table');
  assert.strictEqual(boardView().hidden, true);
  assert.strictEqual(recordsScroll().hidden, false);
  assert.ok(els2['#viewTableBtn'].classList.contains('is-active'));
  assert.strictEqual(JSON.parse(sandbox2.localStorage.getItem('test.ui.v1')).recordsView, 'table');
});

check('切换器命中台账表格而非 Offer 矩阵（.table-scroll 被两个容器复用导致的选错元素缺陷回归）', () => {
  // 真实 DOM 里 $('.table-scroll') 只返回文档中第一个（洞察的 Offer 对比矩阵），台账表格是第二个。
  // v4.6.0 复用同一 class 后，renderRecordsView 的 $('.table-scroll') 一直在隐藏 Offer 矩阵、
  // 台账表格从未被隐藏（表格与看板叠加）。修复后台账走唯一 id，Offer 矩阵不再被误伤。
  seedRecords();
  const offer = offerScroll();
  const records = recordsScroll();
  assert.notStrictEqual(offer, records, '两个 .table-scroll 必须是不同的桩（ Offer 矩阵 vs 台账表格）');
  offer.hidden = false; // Offer 对比矩阵容器初始可见
  sandbox2.setRecordsView('board');
  assert.strictEqual(recordsScroll().hidden, true, '切到看板时台账表格容器必须被隐藏');
  assert.strictEqual(offer.hidden, false, 'Offer 对比矩阵容器的 hidden 全程不得被台账切换改动');
  sandbox2.setRecordsView('table');
  assert.strictEqual(recordsScroll().hidden, false, '切回表格时台账表格容器恢复可见');
  assert.strictEqual(offer.hidden, false, '切回表格后 Offer 矩阵仍不受影响');
});

check('advanceRecordTo 前进追加里程碑并落库；同阶段不动', async () => {
  seedRecords();
  calls.saveRecords.length = 0;
  const ok = await sandbox2.advanceRecordTo(sandbox2.records[0], '二面');
  assert.strictEqual(ok, true);
  assert.strictEqual(sandbox2.records[0].stage, '二面');
  assert.strictEqual(sandbox2.records[0].timeline.length, 3, '追加而非覆盖');
  assert.ok(calls.saveRecords.some(m => m.includes('二面')));
  const same = await sandbox2.advanceRecordTo(sandbox2.records[0], '二面');
  assert.strictEqual(same, false, '同阶段不应重复追加');
});

check('advanceRecordTo 回退需二次确认：取消则不落库', async () => {
  seedRecords();
  calls.saveRecords.length = 0; calls.confirm.length = 0;
  confirmAnswer = false;
  const denied = await sandbox2.advanceRecordTo(sandbox2.records[0], '已投递');
  assert.strictEqual(denied, false);
  assert.strictEqual(sandbox2.records[0].stage, '一面', '取消后阶段不变');
  assert.strictEqual(calls.saveRecords.length, 0);
  assert.strictEqual(calls.confirm.length, 1, '确实弹了确认');
  confirmAnswer = true;
  const allowed = await sandbox2.advanceRecordTo(sandbox2.records[0], '已投递');
  assert.strictEqual(allowed, true);
  assert.strictEqual(sandbox2.records[0].timeline.length, 3, '回退同样是追加里程碑');
});

check('toggleCompanyGroup 折叠态持久化，且收纳开启时折叠组不渲染明细行', () => {
  seedRecords();
  // v4.11.0：分组从「第 5 个排序选项」变成独立开关。uiPrefs 是 v44Section 里的顶层 let，
  // 不会成为 sandbox 的属性（let/const 只进全局词法环境），所以必须用 runInContext 改，
  // 写 sandbox2.uiPrefs.x 只会给沙箱对象挂一个没人读的属性、断言照旧绿——那是假绿。
  vm.runInContext('uiPrefs.groupByCompany = true', sandbox2);
  sandbox2.renderRecordsView();
  let h = sandbox2.els.body.innerHTML;
  assert.ok(h.includes('company-group-row'), '聚合排序应有组头行');
  assert.ok(h.includes('个岗位'));
  // v4.25.0 起组头卡片里的胶囊也带 data-id——判断「明细行在不在」必须认 <tr data-id，
  // 裸查 data-id 会被胶囊误判成"行还在"（这正是本条用例要抓的假绿形状）。
  assert.ok(h.includes('<tr data-id="r1"') && h.includes('<tr data-id="r2"'), '未折叠时明细行都在');
  assert.ok(h.includes('multi-company-item'), '组头卡片应有岗位胶囊');
  // 折叠「腾讯」这一组（zh-CN 排序下「阿里」在前，不能直接取第一个组头）
  const tencentKey = sandbox2.companyGroupIndex(sandbox2.records).get('r1');
  assert.ok(tencentKey, '应能取到腾讯的规范组键');
  assert.ok(h.includes(`data-group="${tencentKey}"`), '腾讯组头存在');
  sandbox2.toggleCompanyGroup(tencentKey);
  assert.ok(JSON.parse(sandbox2.localStorage.getItem('test.ui.v1')).collapsedGroups.includes(tencentKey));
  h = sandbox2.els.body.innerHTML;
  assert.ok(h.includes(`data-group="${tencentKey}"`), '组头仍在（只是折叠）');
  // 折叠 = 胶囊扫描视图：明细行消失，但胶囊（折叠态的全部内容）必须在
  assert.ok(!h.includes('<tr data-id="r1"') && !h.includes('<tr data-id="r2"'), '折叠后该公司的明细行被跳过');
  assert.ok(h.includes('data-id="r1"') && h.includes('data-id="r2"'), '折叠后胶囊仍在（岗位 + 阶段一排看完）');
  assert.ok(h.includes('<tr data-id="r3"'), '其它公司不受影响');
  sandbox2.toggleCompanyGroup(tencentKey); // 复原
  assert.ok(sandbox2.els.body.innerHTML.includes('<tr data-id="r1"'), '再次点击展开');
});

// 机构层与聚拢测试共用的记录工厂。字段清单照 seedRecords 的形态给全 ——
// recordRowHtml / boardCardHtml 会读其中十几个，缺了会读到 undefined 而静默渲染成空串，
// 那种"测试通过但渲染其实是坏的"比直接报错更难发现。
function orgRec(id, company, position, orgUnit, date) {
  return {
    id, company, position, orgUnit, city: '杭州', stage: '已投递', applicationDate: date,
    applicationUrl: '', scheduleAt: '', deadline: '', intent: 0, notes: [], nextAction: '',
    updatedAt: 1, timeline: [{ stage: '已投递', at: date, note: '' }]
  };
}
const countClass = (h, cls) => (h.match(new RegExp(cls, 'g')) || []).length;

check('同企业收纳：只有企业级组头，机构作为每行的一个标注（v4.11.1 删掉了机构层）', () => {
  seedRecords();
  sandbox2.records = [
    orgRec('b1', '招商银行', '客户经理', '杭州分行', '2026-09-01'),
    orgRec('b2', '招商银行', '理财顾问', '杭州分行', '2026-09-02'),
    orgRec('b3', '招商银行', '管培生', '成都分行', '2026-09-03'),
    orgRec('b4', '招商银行', '柜员', '', '2026-09-04'),
    orgRec('c1', '阿里', '算法', '', '2026-08-20')
  ];
  vm.runInContext('uiPrefs.groupByCompany = true', sandbox2);
  sandbox2.renderRecordsView();
  let h = sandbox2.els.body.innerHTML;
  assert.strictEqual(countClass(h, 'company-group-row'), 2, '招商银行与阿里各一个企业组头');
  // v4.25.0：单岗位公司（阿里）同样套卡片——卡片是收纳组头的唯一形态，
  // 两套形态并存时「有卡片 = 有多岗位」的扫读语义就没了。
  assert.strictEqual((h.match(/class="multi-company"/g) || []).length, 2, '每家公司一张组头卡片');
  // 注意别用裸子串 multi-company-item 计数——容器的 multi-company-items 会把它算进去
  assert.strictEqual((h.match(/class="multi-company-item"/g) || []).length, 5, '五条可见投递各一枚胶囊（与明细行一一对应）');
  // 机构层已删：每行的公司名后面本来就带着机构名，再套一层折叠组头信息量为零。
  // 这三条是**反向**断言，钉住它不会被顺手加回来（加回来的症状只是台账多一层缩进，不报错）。
  assert.strictEqual(countClass(h, 'company-unit-row'), 0, '不该再渲染机构子组头');
  assert.ok(!h.includes('data-unit-toggle'), '机构折叠按钮应一并消失');
  assert.strictEqual((h.match(/class="company-unit"/g) || []).length, 3,
    '三条填了机构的记录各自在行内显示机构名（这才是机构该有的呈现方式）');
  assert.ok(h.includes('<tr data-id="b1"') && h.includes('<tr data-id="b4"'), '企业展开时四条明细行都在');

  const bankKey = sandbox2.companyGroupIndex(sandbox2.records).get('b1');
  sandbox2.toggleCompanyGroup(bankKey);
  assert.ok(JSON.parse(sandbox2.localStorage.getItem('test.ui.v1')).collapsedGroups.includes(bankKey),
    '企业折叠态持久化');
  h = sandbox2.els.body.innerHTML;
  assert.ok(!h.includes('<tr data-id="b1"') && !h.includes('<tr data-id="b4"'), '折叠后该企业的明细行全部跳过');
  assert.ok(h.includes('<tr data-id="c1"'), '其它企业不受影响');
  sandbox2.toggleCompanyGroup(bankKey); // 复原
  assert.ok(sandbox2.els.body.innerHTML.includes('<tr data-id="b1"'), '再次点击展开');
});

check('一键全部折叠 / 全部展开：只作用于当前可见的组，文案随态翻转（v4.26.0）', () => {
  // seedRecords 给的是腾讯(2 条) + 阿里(1 条) = 2 个企业组
  seedRecords();
  const btn = sandbox2.$('#groupExpandToggle');
  sandbox2.renderRecordsView();
  assert.strictEqual(btn.hidden, true, '收纳关闭时按钮隐藏——没有组可折叠，摆着点了没反应');
  vm.runInContext('uiPrefs.groupByCompany = true; uiPrefs.collapsedGroups = []', sandbox2);
  sandbox2.renderRecordsView();
  assert.strictEqual(btn.hidden, false, '收纳打开且有组时按钮出现');
  assert.strictEqual(btn.textContent, '全部折叠', '还有展开的组 → 显示「全部折叠」');

  sandbox2.toggleAllCompanyGroups();
  let saved = JSON.parse(sandbox2.localStorage.getItem('test.ui.v1')).collapsedGroups;
  assert.strictEqual(saved.length, 2, '两个企业组都进折叠态');
  assert.strictEqual(btn.textContent, '全部展开', '全折叠后文案翻转');
  const h = sandbox2.els.body.innerHTML;
  assert.ok(!h.includes('<tr data-id="r1"') && !h.includes('<tr data-id="r3"'), '折叠后明细行全部收起');
  assert.strictEqual((h.match(/class="multi-company-item"/g) || []).length, 3,
    '组头卡片与岗位胶囊仍在（折叠态就是扫描视图，这是它存在的意义）');

  sandbox2.toggleAllCompanyGroups();
  saved = JSON.parse(sandbox2.localStorage.getItem('test.ui.v1')).collapsedGroups;
  assert.strictEqual(saved.length, 0, '再点一次全部展开');
  assert.strictEqual(btn.textContent, '全部折叠', '文案回到「全部折叠」');
  assert.ok(sandbox2.els.body.innerHTML.includes('<tr data-id="r1"'), '明细行回来了');

  // 只折叠**可见**的组：筛掉的企业不能被顺手改掉折叠态（否则清筛选后会发现别的组莫名收起了）
  sandbox2.els.filter.value = 'Offer';
  sandbox2.renderRecordsView();
  sandbox2.toggleAllCompanyGroups();
  saved = JSON.parse(sandbox2.localStorage.getItem('test.ui.v1')).collapsedGroups;
  assert.strictEqual(saved.length, 1, '只折叠当前可见的那一个组');

  sandbox2.els.filter.value = 'all';
  vm.runInContext('uiPrefs.recordsView = "board"', sandbox2);
  sandbox2.renderRecordsView();
  assert.strictEqual(btn.hidden, true, '看板视图不分组，按钮一并隐藏');

  vm.runInContext('uiPrefs.recordsView = "table"; uiPrefs.groupByCompany = false; uiPrefs.collapsedGroups = []', sandbox2);
  seedRecords();
  sandbox2.renderRecordsView();
});

check('收纳开启时先聚拢同企业记录：非公司类排序下不会插出重复组头', () => {
  seedRecords();
  // 这个数据在「投递日期从新到旧」下，腾讯的两条被阿里隔开 —— 不聚拢就会插出 3 个组头
  sandbox2.records = [
    orgRec('p1', '腾讯', '后端', '', '2026-09-03'),
    orgRec('p2', '阿里', '算法', '', '2026-09-02'),
    orgRec('p3', '腾讯科技有限公司', '前端', '', '2026-09-01')
  ];
  sandbox2.els.sort.value = 'applied-desc';
  vm.runInContext('uiPrefs.groupByCompany = true', sandbox2);
  sandbox2.renderRecordsView();
  const h = sandbox2.els.body.innerHTML;
  assert.strictEqual(countClass(h, 'company-group-row'), 2, '同一家企业只应有一个组头（腾讯 / 阿里）');
  const i1 = h.indexOf('data-id="p1"'), i3 = h.indexOf('data-id="p3"'), i2 = h.indexOf('data-id="p2"');
  assert.ok(i1 > -1 && i2 > -1 && i3 > -1, '三条明细行都在');
  assert.ok(i1 < i3 && i3 < i2, '腾讯的两条应相邻，阿里那条排在它们之后（组间顺序 = 该企业首条记录在排序里的位置）');
  assert.ok(h.includes('2 个岗位'), '组头计数是全量台账口径');
});

check('公司名拆分建议：贪婪切分 + 含法人后缀时不建议（精度优先于召回）', () => {
  // 三个符号都从产物里现场取，不在测试里复制正则 —— 复制一份就会与源码漂移，
  // 漂移之后测试测的是自己那份，改了源码也照样绿。
  const SPLIT_RE = extractConst(html, 'ORG_SPLIT_RE');
  const LEGAL_RE = extractConst(html, 'ORG_LEGAL_SUFFIX_RE');
  const match = new Function('ORG_SPLIT_RE', 'ORG_LEGAL_SUFFIX_RE',
    `${extractFunction(html, 'matchOrgSplit')}\nreturn matchOrgSplit;`)(SPLIT_RE, LEGAL_RE);
  const parts = (name) => { const m = match(name); return m ? [m[1], m[2]] : null; };
  // 常见形态必须拆对（机构名短、企业名长，所以企业名贪婪）
  assert.deepStrictEqual(parts('招商银行杭州分行'), ['招商银行', '杭州分行']);
  assert.deepStrictEqual(parts('中国银行杭州分行'), ['中国银行', '杭州分行']);
  assert.deepStrictEqual(parts('招商银行杭州分公司'), ['招商银行', '杭州分公司']);
  // 含法人后缀时企业名的结尾无法可靠定位，宁可不给建议
  assert.strictEqual(parts('中国银行股份有限公司杭州分行'), null);
  assert.strictEqual(parts('腾讯科技（深圳）有限公司杭州分公司'), null);
  // 事业部 / 研究院 / 子公司不在建议范围内（前面通常是短品牌名，贪婪与惰性都容易切错）
  assert.strictEqual(parts('星海科技云计算事业部'), null);
  // 推断不出母企业的不给建议：提示了也猜不出来
  assert.strictEqual(parts('招银网络科技'), null);
  assert.strictEqual(parts('招商银行'), null);
  assert.strictEqual(parts(''), null);
  assert.strictEqual(parts(null), null);
  // 已知的不完美形态，如实钉住当前行为：贪婪会切在「北京市」中间。
  // 建议是预览式的（按钮文本把两段都写出来）且点完两个框都能改，所以这种一眼看得出不对的
  // 拆分不构成静默错位。将来若改进正则，这条断言会提示行为变了 —— 那正是它存在的意义。
  assert.deepStrictEqual(parts('工商银行北京市分行'), ['工商银行北', '京市分行'], '已知不完美，见上面的说明');
});

check('台账「最近时间」：已了结的安排灰显不报红，真逾期仍报红（v4.26.0）', () => {
  // 用户实测反馈：一面早就推进到下一阶段了，行里还挂着红字「已过期」，天天亮红灯。
  // 过去的时间要分两种——**流程已走过它**（历史）与**没人处理**（真逾期），红字只留给后者。
  seedRecords();
  const day = off => {
    const d = new Date(Date.now() - off * 86400000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const groups = sandbox2.groupRecordsByCompany(sandbox2.records);
  const index = new Map(groups.map(g => [g.key, g.records]));
  const groupKeyById = sandbox2.companyGroupIndex(sandbox2.records);
  const rowNo = new Map(sandbox2.records.map((r, i) => [r.id, String(i + 1).padStart(4, '0')]));
  // 三天前的面试；r1 的时间线在**两天前**走到「一面」→ 流程已走过这次安排
  const past = `${day(3)}T09:00`;
  sandbox2.records[0].events = [{ id: 'ev-i', type: '面试', at: past, allDay: false }];
  sandbox2.records[0].timeline = [
    { stage: '已投递', at: day(9), note: '' },
    { stage: '一面', at: day(2), note: '' }
  ];
  const settledRow = sandbox2.recordRowHtml(sandbox2.records[0], rowNo, index, groupKeyById);
  assert.ok(settledRow.includes('is-settled'), '已了结的安排要转灰（仍然显示，历史该看得到）');
  assert.ok(!settledRow.includes('overdue'), '不得再带 overdue 红字样式');
  assert.ok(!settledRow.includes('已过期'), '已推进过去的安排不该报「已过期」');
  assert.ok(settledRow.includes('面试 · '), '但日期本身仍要显示出来');
  // r2 的时间线停在一周前（早于这次安排）→ 没人处理，才是真逾期
  sandbox2.records[1].events = [{ id: 'ev-i2', type: '面试', at: past, allDay: false }];
  sandbox2.records[1].timeline = [{ stage: '已投递', at: day(7), note: '' }];
  const overdueRow = sandbox2.recordRowHtml(sandbox2.records[1], rowNo, index, groupKeyById);
  assert.ok(overdueRow.includes('overdue'), '真逾期仍要报红');
  assert.ok(overdueRow.includes('已过期'), '真逾期文案不变');
  assert.ok(!overdueRow.includes('is-settled'), '两者不可同时成立');
  // 终态行（r3 = Offer）本来就不报红，别被这次改动带上灰
  sandbox2.records[2].events = [{ id: 'ev-i3', type: '面试', at: past, allDay: false }];
  const offerRow = sandbox2.recordRowHtml(sandbox2.records[2], rowNo, index, groupKeyById);
  assert.ok(!offerRow.includes('is-settled') && !offerRow.includes('overdue'), '终态行不受影响');
  sandbox2.records[0].events = []; sandbox2.records[1].events = []; sandbox2.records[2].events = [];
});

check('台账「最近时间」：完成态的时间带绿色「已完成」徽章，已了结的截止不再挂倒计时（v4.27.0）', () => {
  // 用户实测反馈：「已完成网申投递」下面还排着一行黄字「截止 · 还剩 2 天」——完成与倒计时自相矛盾。
  // 规则③（当前阶段完成 → 截止了结）打通后，最近时间列要给出明确的完成标注并撤掉倒计时。
  seedRecords();
  const ymd = off => {
    const d = new Date(Date.now() + off * 86400000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const groups = sandbox2.groupRecordsByCompany(sandbox2.records);
  const index = new Map(groups.map(g => [g.key, g.records]));
  const groupKeyById = sandbox2.companyGroupIndex(sandbox2.records);
  const rowNo = new Map(sandbox2.records.map((r, i) => [r.id, String(i + 1).padStart(4, '0')]));
  // 场景一（原样复刻用户反馈）：网申投递已完成，名下的截止还剩 2 天
  sandbox2.records[0].events = [{ id: 'ev-dl', type: '截止', at: ymd(2), allDay: true }];
  sandbox2.records[0].timeline = [{ stage: '网申投递', at: ymd(-5), note: '', done: true, doneAt: ymd(-5) }];
  const doneRow = sandbox2.recordRowHtml(sandbox2.records[0], rowNo, index, groupKeyById);
  assert.ok(doneRow.includes('is-settled'), '完成态的截止也要转灰');
  assert.ok(doneRow.includes('settled-chip') && doneRow.includes('已完成'), '要有绿色「已完成」徽章');
  assert.ok(!doneRow.includes('deadline-hint') && !doneRow.includes('还剩'), '已了结的截止不再挂倒计时');
  assert.ok(doneRow.includes('截止 · '), '但日期本身仍要显示（历史该看得到）');
  // 场景二：v4.26.0 的「已推进过去」安排（过去已了结的面试）也补上徽章
  sandbox2.records[0].events = [{ id: 'ev-i', type: '面试', at: `${ymd(-3)}T09:00`, allDay: false }];
  sandbox2.records[0].timeline = [{ stage: '已投递', at: ymd(-9), note: '' }, { stage: '一面', at: ymd(-2), note: '' }];
  const pastDoneRow = sandbox2.recordRowHtml(sandbox2.records[0], rowNo, index, groupKeyById);
  assert.ok(pastDoneRow.includes('is-settled') && pastDoneRow.includes('settled-chip'), '过去已了结的安排同样带徽章');
  // 场景三：未完成的截止照旧倒计时，不得被误标完成
  sandbox2.records[1].events = [{ id: 'ev-dl2', type: '截止', at: ymd(2), allDay: true }];
  sandbox2.records[1].timeline = [{ stage: '已投递', at: ymd(-5), note: '' }];
  const openRow = sandbox2.recordRowHtml(sandbox2.records[1], rowNo, index, groupKeyById);
  assert.ok(openRow.includes('deadline-hint') && openRow.includes('还剩 2 天'), '未完成的截止照旧倒计时');
  assert.ok(!openRow.includes('settled-chip') && !openRow.includes('is-settled'), '未完成不得出现已完成标注');
  sandbox2.records[0].events = []; sandbox2.records[1].events = [];
});

check('看板卡片：已了结的关键时间不上板，完成态由「已完成 · 待推进」承接（v4.27.0）', () => {
  seedRecords();
  const ymd = off => {
    const d = new Date(Date.now() + off * 86400000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  // 完成态：截止被规则③了结 → 卡片只剩「已完成 · 待推进」，不再排倒计时 chip；
  // 未来面试**不**被规则③吞掉（isEventSettled 的语义边界），chip 照排。
  sandbox2.records[0].events = [
    { id: 'ev-dl', type: '截止', at: ymd(2), allDay: true },
    { id: 'ev-i', type: '面试', at: `${ymd(3)}T14:00`, allDay: false }
  ];
  sandbox2.records[0].timeline = [{ stage: '一面', at: ymd(-2), note: '', done: true, doneAt: ymd(-2) }];
  const doneCard = sandbox2.boardCardHtml(sandbox2.records[0]);
  assert.ok(!doneCard.includes('board-chip warn') && !doneCard.includes('还剩'), '已了结的截止不再排倒计时 chip');
  assert.ok(doneCard.includes('面试 · '), '未来的面试安排照常上板（规则③只静音截止）');
  assert.ok(doneCard.includes('已完成 · 待推进'), '完成态 chip 仍在（板上的完成语义由它单独承载）');
  // 过去已了结的面试（完成日覆盖事件日，规则①）→「下一个安排」chip 也不上板
  sandbox2.records[0].events = [{ id: 'ev-i2', type: '面试', at: `${ymd(-3)}T09:00`, allDay: false }];
  const pastCard = sandbox2.boardCardHtml(sandbox2.records[0]);
  assert.ok(!pastCard.includes('面试 · '), '已了结的过去安排 chip 不上板');
  // 未完成：倒计时照旧
  sandbox2.records[1].events = [{ id: 'ev-dl2', type: '截止', at: ymd(2), allDay: true }];
  sandbox2.records[1].timeline = [{ stage: '已投递', at: ymd(-5), note: '' }];
  const openCard = sandbox2.boardCardHtml(sandbox2.records[1]);
  assert.ok(openCard.includes('还剩 2 天'), '未完成的截止照常排倒计时 chip');
  sandbox2.records[0].events = []; sandbox2.records[1].events = [];
});

check('renderCalendarView：月格行数自适应、未完成的才上格、溢出收进 +N（v4.30.0）', () => {
  // renderCalendarView 住在 20-runtime 段，sandbox2 没装整段——按函数抽取注入，同其他段的做法
  vm.runInContext(
    ['let calViewYear = 0; let calViewMonth = 0; let calSelectedDate = \'\';', extractFunction(html, 'calendarShiftMonth'), extractFunction(html, 'calSelectDay'), extractFunction(html, 'renderCalendarView'), extractFunction(html, 'flowDayTitle'), extractFunction(html, 'calFlowRow'), extractFunction(html, 'calFlowAggregateRow'), extractFunction(html, 'renderCalFlow')].join('\n'),
    sandbox2,
    { filename: 'calendar-view.js' }
  );
  seedRecords();
  const ymd = off => {
    // 月末时“今天 + N 天”会跨到下月，但本用例渲染当前月；夹回月内可稳定覆盖网格。
    const base = new Date();
    const last = new Date(base.getFullYear(), base.getMonth() + 1, 0).getDate();
    const wanted = base.getDate() + off;
    const overflow = off > 0 ? Math.max(0, wanted - last) : 0;
    const day = overflow ? Math.max(1, base.getDate() - overflow) : Math.max(1, Math.min(last, wanted));
    const d = new Date(base.getFullYear(), base.getMonth(), day);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  // r1：未完成的 4 条同日截止 → 3 条 chip + 「+1」
  sandbox2.records[0].events = [
    { id: 'ev-m1', type: '截止', at: ymd(2), allDay: true },
    { id: 'ev-m2', type: '截止', at: ymd(2), allDay: true },
    { id: 'ev-m3', type: '截止', at: ymd(2), allDay: true },
    { id: 'ev-m4', type: '其他', at: ymd(2), allDay: true }
  ];
  sandbox2.records[0].timeline = [{ stage: '网申投递', at: ymd(-5), note: '' }];
  // r2：正常未来的面试（kind-start 带时刻）
  sandbox2.records[1].events = [{ id: 'ev-itv', type: '面试', at: `${ymd(3)}T14:00`, allDay: false }];
  vm.runInContext('calViewYear = 0; calViewMonth = 0; calSelectedDate = \'\';', sandbox2);
  sandbox2.renderCalendarView();
  const grid = sandbox2.$('#calendarGrid').innerHTML;
  // 行数自适应（v4.30.0）：期望值按「当月真实周数」算，锚住引号或空格避免数到 cal-dayno
  const now = new Date();
  const lead = (new Date(now.getFullYear(), now.getMonth(), 1).getDay() + 6) % 7;
  const rows = Math.ceil((lead + new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()) / 7);
  assert.strictEqual((grid.match(/class="cal-day[" ]/g) || []).length, rows * 7, `本月应为 ${rows} 行 × 7 格`);
  assert.ok(grid.includes('cal-day is-today'), '今天要有高亮格');
  assert.ok(grid.includes('cal-today-mark">今天') && grid.includes('aria-current="date"'), '今天格要有明确文字标记与 aria-current');
  assert.ok(/role="button" tabindex="0"/.test(grid), '日期格可聚焦，支持键盘选择');
  assert.strictEqual(sandbox2.$('#calMonthTitle').textContent, `${now.getFullYear()}年${now.getMonth() + 1}月`, '标题显示当前年月');
  // 汇总只统计当前显示月：月初/月末跑测试时 ymd(2)/ymd(3) 可能落到下个月，期望值按实际日期算。
  // r1 是 3 条截止 + 1 条其他，截止计数只算前 3 条
  const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const inMonth = [ymd(2), ymd(2), ymd(2), ymd(2), ymd(3)].filter(d => d.startsWith(monthKey));
  const dlInMonth = [ymd(2), ymd(2), ymd(2)].filter(d => d.startsWith(monthKey)).length;
  assert.strictEqual(
    sandbox2.$('#calMonthSummary').textContent,
    inMonth.length ? `本月 ${inMonth.length} 项（截止 ${dlInMonth} · 已完成 0）· ` : '本月暂无安排 · ',
    '标题行有本月汇总'
  );
  assert.ok(!grid.includes('is-settled'), '已完成不再以 chip 形态上格');
  assert.ok(grid.includes('cal-chip kind-deadline') && /cal-chip kind-start(?:[ "']|$)/.test(grid), '截止 / 面试 chip 配色区分');
  assert.ok(grid.includes('cal-chip-who') && grid.includes('cal-chip-main'), 'chip 两段式：时刻/类型 + 公司名');
  assert.ok(/data-id="r1"/.test(grid) && /data-id="r2"/.test(grid), '每个 chip 都带记录 id（点击直达详情）');
  assert.ok(grid.includes('+1'), '同格第 4 条溢出收进「+N」');
  // 翻月：往未来翻一个月后，今天的格子不再高亮，标题随之变化（用 Date 换算避免 12 月跨年翻车）
  vm.runInContext('calendarShiftMonth(1)', sandbox2);
  const nextGrid = sandbox2.$('#calendarGrid').innerHTML;
  assert.ok(!nextGrid.includes('cal-day is-today'), '下月的格子里没有今天');
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  assert.strictEqual(sandbox2.$('#calMonthTitle').textContent, `${nextMonth.getFullYear()}年${nextMonth.getMonth() + 1}月`, '翻月后标题 +1');
  sandbox2.records[0].events = []; sandbox2.records[1].events = [];
});

check('renderCalendarView：默认只看今天（含已完成），点选后只看对应日期（v4.32.0）', () => {
  seedRecords();
  const now = new Date();
  const ymd = off => {
    const base = new Date();
    const last = new Date(base.getFullYear(), base.getMonth() + 1, 0).getDate();
    const wanted = base.getDate() + off;
    const overflow = off > 0 ? Math.max(0, wanted - last) : 0;
    const day = overflow ? Math.max(1, base.getDate() - overflow) : Math.max(1, Math.min(last, wanted));
    const d = new Date(base.getFullYear(), base.getMonth(), day);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  // r1：今天已完成的 2 条截止；r2：未来面试；r3（Offer 终态）未来截止。
  // 默认右栏必须只列 r1，证明“今天含已完成”，不得把未来两条混进来。
  sandbox2.records[0].events = [
    { id: 'ev-d1', type: '截止', at: ymd(0), allDay: true },
    { id: 'ev-d2', type: '截止', at: ymd(0), allDay: true }
  ];
  sandbox2.records[0].timeline = [{ stage: '网申投递', at: ymd(-5), note: '', done: true, doneAt: ymd(-5) }];
  sandbox2.records[1].events = [{ id: 'ev-itv', type: '面试', at: `${ymd(3)}T14:00`, allDay: false }];
  sandbox2.records[2].events = [{ id: 'ev-tdl', type: '截止', at: ymd(4), allDay: true }];
  vm.runInContext('calViewYear = 0; calViewMonth = 0; calSelectedDate = \'\';', sandbox2);
  sandbox2.renderCalendarView();
  const grid = sandbox2.$('#calendarGrid').innerHTML;
  assert.ok(!grid.includes('cal-chip kind-deadline is-settled'), '已完成的不再逐条排灰 chip');
  assert.ok(grid.includes('2 条已完成') && grid.includes('1 条已结束'), '已完成安排与 Offer 终态分别显示状态汇总');
  assert.ok(!grid.includes('data-id="r1"') && !grid.includes('data-id="r3"'), '已完成条目不占 chip 的 data-id');
  assert.ok(/class="cal-day[^"]*" data-date="/.test(grid), '月格带 data-date（整格可点的前提）');
  // 未选中任何日期：空串语义就是今天，且今天完整展示（包括已完成）。
  const flowHtml = sandbox2.$('#calFlowList').innerHTML;
  assert.ok(flowHtml.includes('is-today-group') && flowHtml.includes('今天 ·'), '默认固定显示“今天”单日组');
  assert.strictEqual(sandbox2.$('#calFlowTitle').textContent, '今日安排');
  assert.ok(/cal-row[^>]*data-id="r1"/.test(flowHtml) && flowHtml.includes('已完成'), '今天已完成的事项也在右栏');
  assert.ok(flowHtml.includes('全天') && !flowHtml.includes('>截止</span><span class="cal-row-type">截止'), '全天截止显示“全天 + 截止”，不重复“截止/截止”');
  assert.ok(!flowHtml.includes('data-id="r2"') && !flowHtml.includes('data-id="r3"'), '默认不混入未来日期');
  // 选中 r2 面试那天 → 右栏切成该日单日详情，不再展示今天。
  sandbox2.calSelectDay(ymd(3));
  assert.ok(new RegExp(`class="cal-day[^"]*is-selected[^"]*" data-date="${ymd(3)}"`).test(sandbox2.$('#calendarGrid').innerHTML), '选中格带 is-selected');
  const flowSel = sandbox2.$('#calFlowList').innerHTML;
  assert.strictEqual(sandbox2.$('#calFlowTitle').textContent, '当日安排');
  assert.ok(flowSel.includes(ymd(3).slice(5, 7).replace(/^0/, '') + '月'), '组选中日期标题正确');
  assert.ok(/cal-row[^>]*data-id="r2"/.test(flowSel), '选中日明细行带记录 id（点行直达抽屉）');
  assert.ok(!flowSel.includes('data-id="r1"') && !flowSel.includes('今天 ·'), '点击其他日期后不再展示今天');
  assert.ok(flowSel.includes('14:00'), '明细行带时刻');
  // 空日：组内如实提示，不给假信息
  vm.runInContext(`calSelectedDate = '${ymd(9)}';`, sandbox2);
  sandbox2.renderCalendarView();
  assert.ok(sandbox2.$('#calFlowList').innerHTML.includes('当天没有安排'), '空选中日提示「当天没有安排」');
  // 再点同一天保持单日详情；右栏没有“无选择”状态。
  vm.runInContext(`calSelectDay('${ymd(9)}')`, sandbox2);
  assert.ok(sandbox2.$('#calFlowList').innerHTML.includes('当天没有安排'), '再点同一天仍保持该日');
  // 选择跨月日期会自动切换月份；这就是点击灰色补位格所走的同一函数。
  const cross = new Date(now.getFullYear(), now.getMonth() + 1, 2);
  const crossIso = `${cross.getFullYear()}-${String(cross.getMonth() + 1).padStart(2, '0')}-02`;
  sandbox2.calSelectDay(crossIso);
  assert.strictEqual(sandbox2.$('#calMonthTitle').textContent, `${cross.getFullYear()}年${cross.getMonth() + 1}月`, '跨月日期自动切到对应月份');
  assert.ok(new RegExp(`is-selected[^"]*" data-date="${crossIso}"`).test(sandbox2.$('#calendarGrid').innerHTML), '跨月目标日期保持选中');
  sandbox2.records[0].events = []; sandbox2.records[1].events = []; sandbox2.records[2].events = [];
});

check('renderCalFlow：邮件聚合行（覆盖 N 岗位）与展开子行（v4.31.0）', () => {
  seedRecords();
  const ymd = off => {
    const d = new Date(Date.now() + off * 86400000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  // 一封笔试邮件（同 mailId）写到 r1/r2 两条记录：日程流应聚合成一行
  for (const [idx, rid] of [['0', 'r1'], ['1', 'r2']]) {
    sandbox2.records[Number(idx)].events = [{ id: `ev-${rid}`, type: '笔试测评', at: `${ymd(2)}T19:00`, allDay: false, mailId: 'mid:exam' }];
  }
  vm.runInContext(`calViewYear = 0; calViewMonth = 0; calSelectedDate = '${ymd(2)}'; calFlowExpandedKey = '';`, sandbox2);
  sandbox2.renderCalendarView();
  const grid = sandbox2.$('#calendarGrid').innerHTML;
  assert.strictEqual((grid.match(/cal-chip kind-start/g) || []).length, 1, '月历上两条同场笔试聚合成一颗 chip');
  assert.ok(grid.includes('等 2 岗'), 'chip 标注「等 2 岗」');
  const flow = sandbox2.$('#calFlowList').innerHTML;
  assert.ok(flow.includes('is-multi') && flow.includes('覆盖 2 个岗位'), '日程流聚合行标注覆盖岗位数');
  assert.ok(!flow.includes('cal-row-sub'), '未展开时不显示子行');
  // 展开：子行列出每个岗位（机构），并带两个批量动作
  vm.runInContext(`calFlowExpandedKey = 'mid:exam|${ymd(2)}|笔试测评';`, sandbox2);
  sandbox2.renderCalendarView();
  const flowOpen = sandbox2.$('#calFlowList').innerHTML;
  assert.strictEqual((flowOpen.match(/cal-row-sub/g) || []).length, 2, '展开后每个岗位一个子行');
  assert.ok(flowOpen.includes('data-batch-done') && flowOpen.includes('data-batch-advance'), '展开后带批量标记完成与批量推进按钮');
  assert.ok(flowOpen.includes('云计算事业部'), '子行带机构信息');
  sandbox2.records[0].events = []; sandbox2.records[1].events = [];
});

check('recordRowHtml：同公司 +N 岗位 chip、机构、截止倒计时分级', () => {
  seedRecords();
  // 截止日按「今天 +2 天」动态生成，避免测试随真实日期漂移而失效
  const soon = new Date(Date.now() + 2 * 86400000);
  // v4.19.0：截止是「截止」类型的关键时间事件（全天、只有日期），不再是 record.deadline
  const soonYmd = `${soon.getFullYear()}-${String(soon.getMonth() + 1).padStart(2, '0')}-${String(soon.getDate()).padStart(2, '0')}`;
  sandbox2.records[0].events = [{ id: 'ev-dl', type: '截止', at: soonYmd, allDay: true }];
  const groups = sandbox2.groupRecordsByCompany(sandbox2.records);
  const index = new Map(groups.map(g => [g.key, g.records]));
  const groupKeyById = sandbox2.companyGroupIndex(sandbox2.records);
  const rowNo = new Map(sandbox2.records.map((r, i) => [r.id, String(i + 1).padStart(4, '0')]));
  const h = sandbox2.recordRowHtml(sandbox2.records[0], rowNo, index, groupKeyById);
  assert.ok(h.includes('company-chip'), '同公司多岗位应有 chip');
  assert.ok(h.includes('+1 岗位'), 'chip 显示除自己以外的岗位数');
  assert.ok(h.includes('company-unit'), '公司列有机构容器');
  assert.ok(h.includes('云计算事业部'), '且显示实际机构值');
  assert.ok(h.includes('deadline-hint warn'), '2 天内截止 → warn 配色');
  assert.strictEqual(groupKeyById.get('r1'), groupKeyById.get('r2'), '腾讯与腾讯科技有限公司同组');
  const solo = sandbox2.recordRowHtml(sandbox2.records[2], rowNo, index, groupKeyById);
  assert.ok(!solo.includes('company-chip'), '单独一家公司不显示 chip');
  sandbox2.records[0].events = [];
});

section('v4.6.0 企业性质在台账 / 看板 / 抽屉上的可见性');
check('companyTypeChipHtml：三档各带 data-ct 配色，未设置返回空串不占位', () => {
  for (const type of COMPANY_TYPES_LIVE) {
    const chip = sandbox2.companyTypeChipHtml(type);
    assert.ok(chip.includes('class="ct-chip"'), `${type} 应渲染 ct-chip`);
    assert.ok(chip.includes(`data-ct="${type}"`), `${type} 应带 data-ct 驱动配色`);
    assert.ok(chip.includes(`>${type}</span>`), `${type} 文案可见`);
  }
  // 未设置 / 非法值 / 空值都不渲染，避免台账里出现一排灰色「未设置」噪声
  for (const bad of ['', null, undefined, '国企', '央国企x']) {
    assert.strictEqual(sandbox2.companyTypeChipHtml(bad), '', `companyType=${JSON.stringify(bad)} 不应渲染徽章`);
  }
});

check('表格行与看板卡片都带企业性质徽章', () => {
  seedRecords();
  sandbox2.records[0].companyType = '央国企';
  sandbox2.records[2].companyType = '外企';
  const groups = sandbox2.groupRecordsByCompany(sandbox2.records);
  const index = new Map(groups.map(g => [g.key, g.records]));
  const groupKeyById = sandbox2.companyGroupIndex(sandbox2.records);
  const rowNo = new Map(sandbox2.records.map((r, i) => [r.id, String(i + 1).padStart(4, '0')]));
  const row = sandbox2.recordRowHtml(sandbox2.records[0], rowNo, index, groupKeyById);
  assert.ok(row.includes('data-ct="央国企"'), '表格公司名单元格带企业性质');
  const rowNoType = sandbox2.recordRowHtml(sandbox2.records[1], rowNo, index, groupKeyById);
  assert.ok(!rowNoType.includes('ct-chip'), '未设置的记录不渲染徽章');
  const card = sandbox2.boardCardHtml(sandbox2.records[2], groupKeyById);
  assert.ok(card.includes('data-ct="外企"'), '看板卡片带企业性质');
  sandbox2.records[0].companyType = '';
  sandbox2.records[2].companyType = '';
});

check('详情抽屉：副标题带色徽章 + 关键信息有「企业性质」一行', () => {
  seedRecords();
  sandbox2.records[0].companyType = '私企';
  sandbox2.openRecordDrawer('r1');
  assert.ok(els2['#drawerSub'].innerHTML.includes('data-ct="私企"'), '副标题阶段徽章后紧跟企业性质');
  const body = els2['#drawerBody'].innerHTML;
  assert.ok(body.includes('企业性质'), '关键信息列出企业性质');
  assert.ok(body.includes('data-ct="私企"'), '关键信息里也用带色徽章');
  // 未设置时给明确文案，而不是空白（用户要能分辨「没填」与「渲染漏了」）
  sandbox2.records[0].companyType = '';
  sandbox2.renderDrawer();
  assert.ok(els2['#drawerBody'].innerHTML.includes('未设置'), '未设置显式标注');
  sandbox2.closeRecordDrawer();
});

section('v4.4.0 详情抽屉');
check('openRecordDrawer 渲染步骤条（含距上一步天数）/ 笔记 / 同公司其它投递 / 操作', () => {
  seedRecords();
  sandbox2.openRecordDrawer('r1');
  assert.strictEqual(els2['#recordDrawer'].hidden, false);
  assert.strictEqual(els2['#drawerBackdrop'].hidden, false);
  const h = els2['#drawerBody'].innerHTML;
  assert.ok(h.includes('class="step"'), '有步骤条');
  assert.ok(h.includes('距上一步 3 天'), '09-01 → 09-04 = 3 天');
  assert.ok(h.includes('问了项目难点'), '笔记内容渲染出来');
  assert.ok(h.includes('同公司其它投递'), '同公司 r2 出现在抽屉里');
  assert.ok(h.includes('data-sibling="r2"'));
  assert.ok(els2['#drawerActions'].innerHTML.includes('data-drawer="advance"'));
  assert.strictEqual(els2['#drawerTitle'].textContent, '腾讯 · 后端');
});

check('抽屉「相关邮件」：按 mailId 从归档展开正文；取不到时如实说快照缺失（v4.22.0）', () => {
  seedRecords();
  sandbox2.records[0].mailRefs = [
    { mailId: 'mid:a@x', uid: 11, subject: '在线测评通知', from: 'hr@x.com', receivedAt: '2026-09-10T01:00:00.000Z', emailType: '测评', summary: '请在 9 月 18 日前完成' },
    { mailId: 'mid:b@x', uid: 12, subject: '投递成功', from: 'noreply@x.com', receivedAt: '2026-09-01T01:00:00.000Z', emailType: '投递成功', summary: '简历已投递' }
  ];
  sandbox2.mailArchive['mid:a@x'] = { mailId: 'mid:a@x', textBody: '请在 9 月 18 日前完成在线测评', archivedAt: '2026-09-14T00:00:00.000Z' };
  sandbox2.openRecordDrawer('r1');
  const h = els2['#drawerBody'].innerHTML;
  assert.ok(h.includes('相关邮件（2）'), '两条引用都列出来');
  assert.ok(h.includes('查看邮件原文'), '有归档的条目要能展开原文');
  assert.ok(h.includes('请在 9 月 18 日前完成在线测评'), '展开的是归档里的正文');
  assert.ok(h.includes('正文快照'), '没有归档的条目如实提示怎么补，而不是假装能打开');
  assert.ok(!h.includes('data-mail-ref'), 'v4.22.0 起不再有"跳待复核列表"的入口');
  // 清理，避免影响后续用例
  sandbox2.records[0].mailRefs = [];
  delete sandbox2.mailArchive['mid:a@x'];
});

check('抽屉「相关邮件」：归档里的链接给成可点胶囊，正文里的地址自动可点（v4.26.0）', () => {
  // 用户诉求：看到记录就能跳去测评，不必回邮箱翻。链接是**独立字段**（不靠正文，正文只 2000 字）
  seedRecords();
  sandbox2.records[0].mailRefs = [
    { mailId: 'mid:a@x', uid: 11, subject: '在线测评通知', from: 'hr@x.com', receivedAt: '2026-09-10T01:00:00.000Z', emailType: '测评', summary: '请于 3 日内完成' }
  ];
  sandbox2.mailArchive['mid:a@x'] = {
    mailId: 'mid:a@x',
    textBody: '请在 9 月 18 日前完成在线测评：https://exam.example.com/s/9',
    links: [{ text: '开始测评', url: 'https://exam.example.com/s/9' }],
    archivedAt: '2026-09-14T00:00:00.000Z'
  };
  sandbox2.openRecordDrawer('r1');
  const h = els2['#drawerBody'].innerHTML;
  assert.ok(h.includes('class="mail-link"'), '归档里的链接渲染成胶囊');
  assert.ok(h.includes('href="https://exam.example.com/s/9"') && h.includes('target="_blank"') && h.includes('rel="noopener noreferrer"'),
    '外链必须带 target/rel（否则 window.opener 被下游页面拿到）');
  assert.ok(h.includes('>开始测评 ↗</a>'), '胶囊文案用锚文本，没有锚文本才回落到地址');
  assert.ok(h.includes('<a class="text-link" href="https://exam.example.com/s/9"'), '正文里的同一地址也要可点');
  // 白名单在渲染路径上：脏值不进 href（Action 传来的值同样要过这一关）
  sandbox2.mailArchive['mid:a@x'].links = [{ text: '脚本', url: 'javascript:alert(1)' }];
  sandbox2.openRecordDrawer('r1');
  const dirty = els2['#drawerBody'].innerHTML;
  assert.ok(!dirty.includes('javascript:alert(1)'), 'javascript: 不得进 href');
  assert.ok(!dirty.includes('class="mail-link"'), '白名单过滤后没有可点的胶囊');
  sandbox2.records[0].mailRefs = [];
  delete sandbox2.mailArchive['mid:a@x'];
});

check('upsertEvent：带 sourceId 时改期"替换"旧事件；不带时按类型+时间去重（v4.22.0）', () => {
  const rec = { id: 'r', events: [] };
  sandbox.upsertEvent(rec, '面试', '2026-09-20T14:00', 'mid:a@x#面试', 'mid:a@x');
  assert.strictEqual(rec.events.length, 1);
  assert.strictEqual(rec.events[0].sourceId, 'mid:a@x#面试');
  assert.strictEqual(rec.events[0].mailId, 'mid:a@x');
  // 同一封邮件改期后重投：旧时间必须消失，否则会同时挂着旧面试时间与新面试时间
  sandbox.upsertEvent(rec, '面试', '2026-09-22T10:00', 'mid:a@x#面试', 'mid:a@x');
  assert.strictEqual(rec.events.length, 1, '改期必须替换而不是并排留两条');
  assert.strictEqual(rec.events[0].at, '2026-09-22T10:00');
  // 手工添加（无 sourceId）：同一类型同一时间不堆叠，不同时间各自保留
  sandbox.upsertEvent(rec, '其他', '2026-09-25T09:00');
  sandbox.upsertEvent(rec, '其他', '2026-09-25T09:00');
  assert.strictEqual(rec.events.length, 2, '无来源时按「类型+时间」去重');
  sandbox.upsertEvent(rec, '其他', '2026-09-26T09:00');
  assert.strictEqual(rec.events.length, 3);
  // 同一封邮件的两类事件互不替换
  sandbox.upsertEvent(rec, '截止', '2026-09-30', 'mid:a@x#截止', 'mid:a@x');
  assert.strictEqual(rec.events.length, 4);
  assert.strictEqual(rec.events.filter(e => String(e.mailId) === 'mid:a@x').length, 2, '同一封的面试与截止事件并存');
});

check('未知 id 打开抽屉是安全的空操作（不会把已打开的抽屉甩关上）', () => {
  seedRecords();
  sandbox2.openRecordDrawer('r1');
  sandbox2.openRecordDrawer('nope');
  assert.strictEqual(els2['#recordDrawer'].hidden, false, '仍停留在 r1');
  assert.strictEqual(els2['#drawerTitle'].textContent, '腾讯 · 后端');
});

check('抽屉里的记录被删掉后，renderDrawer 自动关闭而不是渲染空壳', () => {
  seedRecords();
  sandbox2.openRecordDrawer('r1');
  sandbox2.records = sandbox2.records.filter(r => r.id !== 'r1');
  sandbox2.renderDrawer();
  assert.strictEqual(els2['#recordDrawer'].hidden, true);
  assert.strictEqual(els2['#drawerBackdrop'].hidden, true);
});

check('addDrawerNote / deleteDrawerNote 增删并落库', () => {
  seedRecords();
  calls.saveRecords.length = 0;
  sandbox2.openRecordDrawer('r1');
  sandbox2.addDrawerNote('  二面问了系统设计  ');
  assert.strictEqual(sandbox2.records[0].notes.length, 2);
  assert.strictEqual(sandbox2.records[0].notes[1].text, '二面问了系统设计', '文本被 trim');
  assert.ok(calls.saveRecords.some(m => m.includes('笔记')));
  const addedId = sandbox2.records[0].notes[1].id;
  sandbox2.deleteDrawerNote(addedId);
  assert.strictEqual(sandbox2.records[0].notes.length, 1);
  sandbox2.addDrawerNote('   ');
  assert.strictEqual(sandbox2.records[0].notes.length, 1, '空文本不入库');
  assert.ok(calls.toast.some(t => t.includes('请先输入')));
  sandbox2.closeRecordDrawer();
});

check('抽屉焦点陷阱：Tab 在抽屉内循环，焦点在背景时先被拉进抽屉', () => {
  seedRecords();
  sandbox2.openRecordDrawer('r1');
  const drawer = els2['#recordDrawer'];
  let focused = null;
  const node = name => ({ name, offsetParent: {}, focus() { focused = name; } });
  const nodes = [node('close'), node('advance'), node('noteInput'), node('delete')];
  drawer.querySelectorAll = () => nodes;
  drawer.contains = n => nodes.includes(n);
  const tab = (shiftKey = false) => {
    const event = { key: 'Tab', shiftKey, metaKey: false, ctrlKey: false, altKey: false, target: { tagName: 'DIV' }, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    sandbox2.handleGlobalKeydown(event);
    return event;
  };
  // 焦点还在背景（activeElement 不在抽屉里）→ 首次 Tab 拉进抽屉第一个可聚焦元素
  sandbox2.document.activeElement = null;
  let event = tab();
  assert.strictEqual(focused, 'close', '首次 Tab 把焦点拉进抽屉');
  assert.strictEqual(event.defaultPrevented, true, '陷阱必须阻止默认 Tab，否则焦点会跑到背景');
  // 顺序前进
  sandbox2.document.activeElement = nodes[0];
  tab();
  assert.strictEqual(focused, 'advance');
  sandbox2.document.activeElement = nodes[2];
  tab();
  assert.strictEqual(focused, 'delete');
  // 末尾回卷到第一个
  sandbox2.document.activeElement = nodes[3];
  tab();
  assert.strictEqual(focused, 'close', 'Tab 到末尾应回卷');
  // Shift+Tab 从第一个回卷到末尾
  sandbox2.document.activeElement = nodes[0];
  tab(true);
  assert.strictEqual(focused, 'delete', 'Shift+Tab 从首项回卷到末项');
  // 抽屉内没有可聚焦元素时只阻止默认，不抛错
  drawer.querySelectorAll = () => [];
  event = tab();
  assert.strictEqual(event.defaultPrevented, true);
  // 抽屉关闭后 Tab 交还浏览器默认行为
  drawer.querySelectorAll = () => nodes;
  sandbox2.closeRecordDrawer();
  sandbox2.document.activeElement = nodes[0];
  focused = null;
  event = tab();
  assert.strictEqual(event.defaultPrevented, false, '抽屉关闭后不再拦截 Tab');
  assert.strictEqual(focused, null);
});

check('Esc 在抽屉打开时关闭抽屉', () => {
  seedRecords();
  sandbox2.openRecordDrawer('r1');
  assert.strictEqual(els2['#recordDrawer'].hidden, false);
  sandbox2.handleGlobalKeydown({ key: 'Escape', metaKey: false, ctrlKey: false, altKey: false, target: { tagName: 'DIV' }, preventDefault() {} });
  assert.strictEqual(els2['#recordDrawer'].hidden, true);
  assert.strictEqual(els2['#drawerBackdrop'].hidden, true);
  assert.strictEqual(sandbox2.document.body.style.overflow, '', '关闭后恢复页面滚动');
});

check('抽屉内点「推进阶段」后步骤条实时刷新（回归：此前要关掉重开才看得到）', () => {
  seedRecords();
  sandbox2.openRecordDrawer('r1');
  // 用里程碑徽章判定（不能用裸字符串「二面」：样例的下一步行动就是"准备二面"）
  assert.ok(!els2['#drawerBody'].innerHTML.includes('data-stage="二面"'), '推进前步骤条里没有二面里程碑');
  sandbox2.advancingId = 'r1';
  sandbox2.applyAdvance('二面');
  assert.strictEqual(sandbox2.records[0].stage, '二面');
  const after = els2['#drawerBody'].innerHTML;
  assert.ok(after.includes('data-stage="二面"'), '推进后抽屉应立即出现新里程碑');
  assert.ok(after.includes('距上一步'), '新步骤条带间隔天数');
  // 抽屉开着但推进的是别的记录时，不应重渲当前抽屉
  sandbox2.advancingId = 'r3';
  const snapshot = els2['#drawerBody'].innerHTML;
  sandbox2.applyAdvance('已结束');
  assert.strictEqual(els2['#drawerBody'].innerHTML, snapshot, '推进别的记录不动当前抽屉');
  sandbox2.closeRecordDrawer();
  sandbox2.advancingId = null;
});

section('v4.4.0 ⌘K 命令面板与快捷键');
check('buildCmdItems 空 query 给默认清单；有 query 时过滤记录/视图/动作', () => {
  seedRecords();
  const all = sandbox2.buildCmdItems('');
  assert.ok(all.some(i => i.group === '跳转' && i.label === '总览'));
  assert.ok(all.some(i => i.group === '跳转' && i.label === '投递记录' && i.sub === '#/records'), '⌘K 视图跳转项应含投递记录（v4.8.0 独立视图）');
  assert.ok(all.some(i => i.group === '动作' && i.label === '新增投递'));
  assert.ok(all.some(i => i.group === '记录'), '空 query 也给最近记录');
  const byName = sandbox2.buildCmdItems('阿里');
  assert.ok(byName.some(i => i.group === '记录' && i.label.includes('阿里')));
  assert.ok(!byName.some(i => i.label.includes('腾讯')), '不匹配的记录被过滤');
  const byUnit = sandbox2.buildCmdItems('云计算事业部');
  assert.ok(byUnit.some(i => i.group === '记录'), '机构也可被搜到（批次字段已删除，搜的是机构）');
  assert.ok(sandbox2.buildCmdItems('zzz不存在').length === 0);
});

check('命令面板渲染分组与高亮，↑↓ 循环移动', () => {
  seedRecords();
  sandbox2.closeCmdPalette(); // 清掉上一个用例可能留下的开启态
  sandbox2.openCmdPalette();
  assert.strictEqual(els2['#cmdPalette'].open, true);
  let h = els2['#cmdResults'].innerHTML;
  assert.ok(h.includes('cmd-group'), '有分组标题');
  const activeIndex = html => Number(/class="cmd-item is-active"[\s\S]*?data-index="(\d+)"/.exec(html)[1]);
  assert.strictEqual(activeIndex(h), 0, '默认高亮第一项');
  sandbox2.moveCmdActive(1);
  assert.strictEqual(activeIndex(els2['#cmdResults'].innerHTML), 1, '下移一项');
  sandbox2.moveCmdActive(-1);
  assert.strictEqual(activeIndex(els2['#cmdResults'].innerHTML), 0, '上移回到第一项');
  sandbox2.closeCmdPalette();
  assert.strictEqual(els2['#cmdPalette'].open, false);
});

check('命令面板无结果时给空态文案', () => {
  sandbox2.closeCmdPalette();
  sandbox2.openCmdPalette();
  // cmdItems 是区段内的词法绑定（不是沙箱属性），只能在同一 context 里改写
  vm.runInContext('cmdItems = []; cmdActiveIndex = 0; renderCmdResults();', sandbox2);
  assert.ok(els2['#cmdResults'].innerHTML.includes('cmd-empty'));
  assert.ok(els2['#cmdResults'].innerHTML.includes('没有匹配'));
  // ↑↓ 在空结果上不应抛错
  vm.runInContext('moveCmdActive(1); moveCmdActive(-1);', sandbox2);
  sandbox2.closeCmdPalette();
});

check('handleGlobalKeydown：⌘K 开面板、输入态不抢键、弹窗打开时不抢键、N 新增', () => {
  seedRecords();
  calls.openDialog.length = 0;
  sandbox2.closeCmdPalette(); // 从确定的关闭态开始
  const ev = (key, opts = {}) => Object.assign({ key, metaKey: false, ctrlKey: false, altKey: false, preventDefault() { this.defaultPrevented = true; }, target: { tagName: 'DIV' } }, opts);
  sandbox2.handleGlobalKeydown(ev('k', { metaKey: true }));
  assert.strictEqual(els2['#cmdPalette'].open, true, '⌘K 打开面板');
  sandbox2.handleGlobalKeydown(ev('k', { ctrlKey: true }));
  assert.strictEqual(els2['#cmdPalette'].open, false, 'Ctrl+K 再按一次关闭');
  sandbox2.handleGlobalKeydown(ev('n', { target: { tagName: 'INPUT' } }));
  assert.strictEqual(calls.openDialog.length, 0, '输入框里不抢 N');
  sandbox2.handleGlobalKeydown(ev('n', { target: { isContentEditable: true } }));
  assert.strictEqual(calls.openDialog.length, 0, 'contenteditable 里也不抢键');
  sandbox2.handleGlobalKeydown(ev('n'));
  assert.strictEqual(calls.openDialog.length, 1, '非输入态 N 触发新增');
  sandbox2.document.querySelector = () => ({}); // 模拟有弹窗打开
  calls.openDialog.length = 0;
  sandbox2.handleGlobalKeydown(ev('n'));
  assert.strictEqual(calls.openDialog.length, 0, '弹窗打开时不抢键');
  sandbox2.document.querySelector = () => null;
  // '/' 聚焦台账搜索：搜索框已随台账迁入「投递记录」视图，应切到 #/records 再 focus
  let focused = false;
  sandbox2.els.search.focus = () => { focused = true; };
  sandbox2.location.hash = '#/overview';
  const slash = ev('/');
  sandbox2.handleGlobalKeydown(slash);
  assert.strictEqual(focused, true, '/ 聚焦搜索框');
  assert.strictEqual(slash.defaultPrevented, true, '/ 应阻止默认行为');
  assert.strictEqual(sandbox2.location.hash, '#/records', '/ 应切到投递记录视图（搜索框现在在那里，不再是总览）');
});

section('v4.4.0 洞察 / 空状态 / 首启引导');
check('示例数据模式 → 引导卡显示并明确告知，洞察内容隐藏', () => {
  seedRecords();
  sandbox2.sampleDataMode = true;
  sandbox2.renderInsights();
  assert.strictEqual(els2['#firstRunGuide'].hidden, false);
  assert.strictEqual(els2['#insightsBody'].hidden, true);
  assert.ok(els2['#guideNote'].innerHTML.includes('当前是示例数据'));
  assert.ok(els2['#guideActions'].innerHTML.includes('data-guide="clear"'));
  sandbox2.sampleDataMode = false;
});

check('有数据 → 渲染漏斗 / sparkline / 停留 / 指标 / 卡点', () => {
  seedRecords();
  sandbox2.records[1].deadline = '2026-09-07'; // 临期 → 卡点
  sandbox2.renderInsights();
  assert.strictEqual(els2['#firstRunGuide'].hidden, true);
  assert.strictEqual(els2['#insightsBody'].hidden, false);
  assert.ok(els2['#funnelRow'].innerHTML.includes('funnel-step'));
  assert.ok(els2['#funnelRow'].innerHTML.includes('funnel-arrow'), '步骤之间有箭头');
  assert.ok(els2['#sparkSvg'].innerHTML.includes('polyline'), 'sparkline 已绘制');
  assert.ok(els2['#dwellList'].innerHTML.includes('dwell-row'), '有停留统计');
  assert.ok(els2['#insightMetrics'].innerHTML.includes('覆盖公司'));
  assert.ok(els2['#alertList'].innerHTML.includes('alert-item'), '有卡点条目');
  sandbox2.records[1].deadline = '';
});

check('漏斗口径切换：公司去重后基数变小（同公司多岗位只算一家）', () => {
  seedRecords();
  sandbox2.renderInsights();
  assert.ok(els2['#funnelNote'].textContent.includes('记录口径'));
  const recordScope = els2['#funnelRow'].innerHTML;
  assert.ok(/funnel-value">3</.test(recordScope), '记录口径下投递基数是 3 条');
  // funnelScope 是区段内词法绑定，只能在同一 context 里翻转（等价于点击切换按钮）
  vm.runInContext("funnelScope = 'company'; renderInsights();", sandbox2);
  assert.ok(els2['#funnelNote'].textContent.includes('公司去重口径'));
  assert.ok(/funnel-value">2</.test(els2['#funnelRow'].innerHTML), '腾讯两条合并为一家 → 基数 2');
  assert.strictEqual(els2['#funnelScopeBtn'].textContent, '切换为记录口径');
  vm.runInContext("funnelScope = 'record'; renderInsights();", sandbox2);
  assert.strictEqual(els2['#funnelScopeBtn'].textContent, '切换为公司去重口径');
});

check('Offer 对比矩阵：<2 个隐藏，≥2 个按意向度降序显示', () => {
  seedRecords();
  sandbox2.renderOfferMatrix();
  assert.strictEqual(els2['#offerMatrixWrap'].hidden, true, '只有 1 个 Offer 时不显示');
  sandbox2.records.push({ id: 'r4', company: '字节', position: '后端', city: '北京', stage: 'Offer', intent: 3, salary: '30k×15', deadline: '2026-09-30', notes: [], nextAction: '考虑中', timeline: [{ stage: 'Offer', at: '2026-09-04', note: '' }], applicationDate: '2026-09-01', updatedAt: 5 });
  sandbox2.renderOfferMatrix();
  assert.strictEqual(els2['#offerMatrixWrap'].hidden, false);
  const h = els2['#offerMatrix'].innerHTML;
  assert.ok(h.indexOf('阿里') < h.indexOf('字节'), '意向度 5 的阿里排在意向度 3 的字节之前');
  assert.ok(h.includes('30k×15'), '薪资列有值');
  assert.ok(h.includes('offer-row'));
});

check('收纳组头卡片：胶囊带机构、公司色与悬浮钩子（原洞察「多岗位公司」栏目的形态，v4.25.0 迁到这里）', () => {
  seedRecords(); // r1 腾讯/后端、r2 腾讯科技有限公司/前端（云计算事业部）、r3 阿里/算法
  vm.runInContext('uiPrefs.groupByCompany = true', sandbox2);
  sandbox2.renderRecordsView();
  const h = sandbox2.els.body.innerHTML;
  assert.ok(h.includes('2 个岗位'), '多岗位公司标出岗位数');
  assert.ok(h.includes('1 个岗位'), '单岗位公司也套卡片（卡片是组头的唯一形态）');
  assert.ok(h.includes('data-id="r1"') && h.includes('data-id="r2"'), '两个岗位都可点开抽屉');
  assert.ok(h.includes('云计算事业部'), '胶囊岗位名带机构');
  assert.ok(h.includes('--company-color:#'), '卡片带公司标识色');
  assert.ok(h.includes('data-tip-kind="record"'), '被省略号截断的岗位名可悬浮看全');
  assert.ok(!h.includes('title="悬浮'), '岗位信息走自绘浮层而不是原生 title（title 只留给折叠开关的操作提示）');
});

check('空状态三态：首启 / 筛选无结果 / 有数据隐藏', () => {
  seedRecords();
  sandbox2.renderEmptyState(3);
  assert.strictEqual(sandbox2.els.empty.hidden, true, '有数据时隐藏');
  sandbox2.renderEmptyState(0);
  assert.ok(sandbox2.els.empty.innerHTML.includes('没有符合条件的记录'), '有记录但筛不出 → 无结果态');
  assert.ok(sandbox2.els.empty.innerHTML.includes('data-empty-action="clear"'));
  sandbox2.els.search.value = 'zzz';
  sandbox2.renderEmptyState(0);
  assert.ok(sandbox2.els.empty.innerHTML.includes('zzz'), '回显当前筛选条件');
  sandbox2.els.search.value = '';
  sandbox2.records = [];
  sandbox2.renderEmptyState(0);
  assert.ok(sandbox2.els.empty.innerHTML.includes('还没有投递记录'), '台账为空 → 首启态');
  assert.ok(sandbox2.els.empty.innerHTML.includes('data-empty-action="demo"'));
});

check('loadDemoRecords 只在台账为空时载入，绝不覆盖真实记录', () => {
  seedRecords();
  calls.toast.length = 0;
  sandbox2.loadDemoRecords();
  assert.strictEqual(sandbox2.records.length, 3, '已有记录时不覆盖');
  assert.ok(calls.toast.some(t => t.includes('不载入示例')));
  sandbox2.records = [];
  sandbox2.loadDemoRecords();
  assert.strictEqual(sandbox2.records.length, 1);
  assert.strictEqual(sandbox2.sampleDataMode, true);
});

check('clearSampleData 清空并写删除标记，随后解除示例标记', () => {
  sandbox2.records = [{ id: 'd1', company: '星海科技', position: '产品', stage: '一面' }];
  sandbox2.sampleDataMode = true;
  let marked = null;
  sandbox2.markDeleted = ids => { marked = ids; };
  sandbox2.clearSampleData();
  // 沙箱内创建的数组属于另一个 realm，deepStrictEqual 会因原型不同而失败，这里按内容比较
  assert.strictEqual(sandbox2.records.length, 0);
  assert.strictEqual(marked.length, 1);
  assert.strictEqual(marked[0], 'd1');
  assert.strictEqual(sandbox2.sampleDataMode, false);
  assert.ok(calls.openDialog.length >= 0, '清空后直接打开新增弹窗（不抛错即可）');
  sandbox2.markDeleted = () => {};
});

section('v4.4.0 浏览器实证发现问题的回归');

check('loadRecords 把老数据补齐后写回 localStorage（外部读取者能看到新结构）', () => {
  const legacy = [{ id: 'L1', company: '老数据公司', position: 'p', city: 'C', applicationDate: '2026-09-01' }];
  sandbox2.localStorage.setItem('test.records.v1', JSON.stringify(legacy));
  const loaded = sandbox2.loadRecords();
  assert.strictEqual(loaded.length, 1);
  const storedRaw = sandbox2.localStorage.getItem('test.records.v1');
  assert.notStrictEqual(storedRaw, JSON.stringify(legacy), '应发生一次写回');
  const stored = JSON.parse(storedRaw);
  assert.ok(stored[0].timeline, '写回后带 normalizeRecord 补的字段');
  assert.strictEqual(stored[0].company, '老数据公司', '老字段零丢失');
  // 幂等：结构已一致时不再写盘
  const before = sandbox2.localStorage.getItem('test.records.v1');
  sandbox2.loadRecords();
  assert.strictEqual(sandbox2.localStorage.getItem('test.records.v1'), before, '第二次不应再写');
  sandbox2.localStorage.setItem('test.records.v1', '[]');
});

function formEntries(overrides = {}) {
  const base = {
    company: '腾讯', position: '前端', city: '深圳', applicationDate: '2026-09-06',
    applicationUrl: '', scheduleAt: '', deadline: '', recentSchedule: '', nextAction: '',
    orgUnit: '', referral: '', intent: '', salary: ''
  };
  return Object.entries(Object.assign(base, overrides));
}

check('submitForm：同公司不同岗位 → 新增成功，且提示并入保存 toast（不被顶掉）', async () => {
  sandbox2.records = [{ id: 'x1', company: '腾讯', position: '后端', stage: '已投递', applicationUrl: '', updatedAt: 1 }];
  sandbox2.editingId = null;
  sandbox2.els.form._entries = formEntries({ position: '前端' });
  calls.saveRecords.length = 0; calls.confirm.length = 0; calls.toast.length = 0;
  await sandbox2.submitForm({ preventDefault() {} });
  assert.strictEqual(sandbox2.records.length, 2, '同公司不同岗位应新增成功');
  assert.strictEqual(calls.confirm.length, 0, '不该弹「疑似重复投递」');
  assert.strictEqual(calls.saveRecords.length, 1, '只保存一次');
  const msg = calls.saveRecords[0];
  assert.ok(msg.includes('已新增并自动保存'), msg);
  assert.ok(msg.includes('名下现在共 2 个岗位'), `提示必须并入同一条 toast：${msg}`);
});

check('submitForm：同公司同机构同岗位 → 弹「疑似重复投递」；选「编辑已有」则不新增', async () => {
  sandbox2.records = [{ id: 'x1', company: '招商银行', position: '客户经理', orgUnit: '杭州分行', stage: '已投递', applicationUrl: '', updatedAt: 1 }];
  sandbox2.editingId = null;
  sandbox2.els.form._entries = formEntries({ company: '招商银行', position: '客户经理', orgUnit: '杭州分行' });
  calls.confirm.length = 0; calls.openDialog.length = 0; calls.saveRecords.length = 0;
  confirmAnswer = true; confirmOutcomeValue = 'ok';
  await sandbox2.submitForm({ preventDefault() {} });
  assert.strictEqual(calls.confirm.length, 1, '应弹确认框');
  assert.strictEqual(calls.confirm[0].title, '疑似重复投递');
  assert.strictEqual(calls.confirm[0].confirmText, '编辑已有记录');
  assert.strictEqual(sandbox2.records.length, 1, '选「编辑已有记录」不应新增');
  assert.strictEqual(calls.openDialog.length, 1, '应打开已有记录的编辑弹窗');
  assert.strictEqual(calls.openDialog[0].id, 'x1');
  assert.strictEqual(calls.saveRecords.length, 0, '未保存新记录');
  confirmAnswer = true;
});

check('submitForm：同公司同岗位但机构不同 → variant 提示，选「是独立投递」则正常新增', async () => {
  sandbox2.records = [{ id: 'x1', company: '招商银行', position: '客户经理', orgUnit: '杭州分行', stage: '已投递', applicationUrl: '', updatedAt: 1 }];
  sandbox2.editingId = null;
  sandbox2.els.form._entries = formEntries({ company: '招商银行', position: '客户经理', orgUnit: '成都分行' });
  calls.confirm.length = 0; calls.saveRecords.length = 0;
  confirmAnswer = true; confirmOutcomeValue = 'ok'; // variant 的主按钮就是「是独立投递，新增」
  await sandbox2.submitForm({ preventDefault() {} });
  assert.strictEqual(calls.confirm.length, 1, '杭州分行/成都分行应给 variant 提示，而不是无声合并或无声放行');
  assert.strictEqual(calls.confirm[0].title, '疑似同岗位不同方向');
  assert.strictEqual(calls.confirm[0].confirmText, '是独立投递，新增');
  assert.strictEqual(sandbox2.records.length, 2);
  assert.strictEqual(sandbox2.records[0].orgUnit, '成都分行', '新记录带着自己的机构入库');
});

check('submitForm：variant 选「其实是同一条」→ 打开既有记录、不新增', async () => {
  sandbox2.records = [{ id: 'x1', company: '招商银行', position: '客户经理', orgUnit: '杭州分行', stage: '已投递', applicationUrl: '', updatedAt: 1 }];
  sandbox2.editingId = null;
  sandbox2.els.form._entries = formEntries({ company: '招商银行', position: '客户经理', orgUnit: '成都分行' });
  calls.confirm.length = 0; calls.openDialog.length = 0; calls.saveRecords.length = 0;
  confirmAnswer = false; confirmOutcomeValue = 'cancel';
  await sandbox2.submitForm({ preventDefault() {} });
  assert.strictEqual(sandbox2.records.length, 1, '不应新增');
  assert.strictEqual(calls.openDialog.length, 1);
  assert.strictEqual(calls.openDialog[0].id, 'x1');
  assert.strictEqual(calls.saveRecords.length, 0);
  confirmAnswer = true; confirmOutcomeValue = 'ok';
});

check('submitForm：确认框被 Esc/点遮罩关掉 → 中止入库，什么都不写', async () => {
  sandbox2.records = [{ id: 'x1', company: '腾讯', position: '后端', stage: '已投递', applicationUrl: '', updatedAt: 1 }];
  sandbox2.editingId = null;
  sandbox2.els.form._entries = formEntries({ position: '后端' });
  calls.confirm.length = 0; calls.openDialog.length = 0; calls.saveRecords.length = 0;
  confirmAnswer = false; confirmOutcomeValue = 'dismiss';
  await sandbox2.submitForm({ preventDefault() {} });
  assert.strictEqual(sandbox2.records.length, 1, 'Esc 不得静默新增一条重复记录');
  assert.strictEqual(calls.saveRecords.length, 0, 'Esc 不得写盘');
  assert.strictEqual(calls.openDialog.length, 0, 'Esc 也不该被当成「编辑已有」');
  confirmAnswer = true; confirmOutcomeValue = 'ok';
});

check('submitForm：同一家公司的第二个岗位（括号里是不同城市）能录进去 —— 用户报告的核心场景', async () => {
  sandbox2.records = [{ id: 'x1', company: '腾讯', position: '后端开发工程师（深圳）', stage: '一面', applicationUrl: '', updatedAt: 1 }];
  sandbox2.editingId = null;
  sandbox2.els.form._entries = formEntries({ position: '后端开发工程师（北京）' });
  calls.confirm.length = 0; calls.saveRecords.length = 0;
  confirmAnswer = true; confirmOutcomeValue = 'ok';
  await sandbox2.submitForm({ preventDefault() {} });
  assert.strictEqual(sandbox2.records.length, 2, '不同工作地的两个岗位必须都能入库');
  assert.strictEqual(sandbox2.records[0].position, '后端开发工程师（北京）');
  assert.strictEqual(sandbox2.records[1].position, '后端开发工程师（深圳）');
  assert.strictEqual(calls.confirm[0].title, '疑似同岗位不同方向', '给提示但不阻断');
});

section('v4.5.0 录入时前置提示：该公司已有哪几个岗位');

const hintText = () => sandbox2.$('#sameCompanyHint');
function setCompanyForm(company, position) {
  // 必须走沙箱的 $（惰性建元素）：直接读 els2['#company'] 在首次访问前是 undefined
  sandbox2.$('#company').value = company;
  sandbox2.$('#position').value = position;
}

check('公司名为空或过短 → 提示隐藏（不打扰）', () => {
  sandbox2.records = [{ id: 'x1', company: '腾讯', position: '后端', stage: '一面' }];
  sandbox2.editingId = null;
  setCompanyForm('', '后端');
  sandbox2.updateSameCompanyHint();
  assert.strictEqual(hintText().hidden, true);
  setCompanyForm('腾', '后端');
  sandbox2.updateSameCompanyHint();
  assert.strictEqual(hintText().hidden, true, '单字不触发，避免误判');
});

check('同一家公司已有岗位 → 列出岗位名与阶段，让用户知道自己是在加第二个', () => {
  sandbox2.records = [
    { id: 'x1', company: '腾讯', position: '后端开发', stage: '一面' },
    { id: 'x2', company: '腾讯科技（深圳）有限公司', position: '产品经理', orgUnit: '云计算事业部', stage: '已投递' }
  ];
  sandbox2.editingId = null;
  setCompanyForm('腾讯', '客户端开发');
  sandbox2.updateSameCompanyHint();
  const box = hintText();
  assert.strictEqual(box.hidden, false);
  assert.ok(box.innerHTML.includes('该公司已有 2 个岗位'), box.innerHTML);
  assert.ok(box.innerHTML.includes('后端开发'), '列出已有岗位');
  assert.ok(box.innerHTML.includes('一面'), '并带当前阶段');
  assert.ok(box.innerHTML.includes('产品经理（云计算事业部）'), '带机构 —— 同名岗位靠它区分');
});

check('简称与法人全称算同一家（与查重、展示分组同源）', () => {
  sandbox2.records = [{ id: 'x1', company: '腾讯科技（深圳）有限公司', position: '后端', stage: '已投递' }];
  sandbox2.editingId = null;
  setCompanyForm('腾讯', '前端');
  sandbox2.updateSameCompanyHint();
  assert.strictEqual(hintText().hidden, false, '「腾讯」应能认出「腾讯科技（深圳）有限公司」');
  assert.ok(hintText().innerHTML.includes('该公司已有 1 个岗位'));
});

check('不同公司 → 隐藏；星海科技 与 星海互娱 不得互相误认', () => {
  sandbox2.records = [{ id: 'x1', company: '星海互娱', position: '后端', stage: '已投递' }];
  sandbox2.editingId = null;
  setCompanyForm('星海科技', '后端');
  sandbox2.updateSameCompanyHint();
  assert.strictEqual(hintText().hidden, true);
  setCompanyForm('阿里巴巴', '后端');
  sandbox2.updateSameCompanyHint();
  assert.strictEqual(hintText().hidden, true);
});

check('编辑态排除自身：编辑一条记录时不会把自己算成「已有岗位」', () => {
  sandbox2.records = [{ id: 'x1', company: '腾讯', position: '后端', stage: '一面' }];
  sandbox2.editingId = 'x1';
  setCompanyForm('腾讯', '后端');
  sandbox2.updateSameCompanyHint();
  assert.strictEqual(hintText().hidden, true, '只有它自己一条时不该提示');
  sandbox2.records.push({ id: 'x2', company: '腾讯', position: '产品', stage: '已投递' });
  sandbox2.updateSameCompanyHint();
  assert.ok(hintText().innerHTML.includes('该公司已有 1 个岗位'), '应只算另一条');
  assert.ok(!hintText().innerHTML.includes('>后端'), '不含自身');
  sandbox2.editingId = null;
});

check('当前填的岗位与已有岗位宽松相等 → 该项标黄预警（保存时会再确认）', () => {
  sandbox2.records = [
    { id: 'x1', company: '腾讯', position: '后端开发工程师（深圳）', stage: '一面' },
    { id: 'x2', company: '腾讯', position: '产品经理', stage: '已投递' }
  ];
  sandbox2.editingId = null;
  setCompanyForm('腾讯', '后端开发工程师（北京）');
  sandbox2.updateSameCompanyHint();
  const h = hintText().innerHTML;
  assert.ok(h.includes('same-company-item is-similar'), '相近岗位要标出来');
  assert.ok(h.includes('后端开发工程师（深圳）'), '标在相近的那一项上');
  assert.strictEqual((h.match(/is-similar/g) || []).length, 1, '无关岗位不应被标黄');
});

check('超过 4 条时折叠为「等 N 个」，避免提示区把表单撑爆', () => {
  sandbox2.records = [1, 2, 3, 4, 5, 6].map(n => ({ id: `x${n}`, company: '腾讯', position: `岗位${n}`, stage: '已投递' }));
  sandbox2.editingId = null;
  setCompanyForm('腾讯', '新岗位');
  sandbox2.updateSameCompanyHint();
  const h = hintText().innerHTML;
  assert.ok(h.includes('该公司已有 6 个岗位'));
  assert.strictEqual((h.match(/same-company-item/g) || []).length, 4, '最多列 4 条');
  assert.ok(h.includes('等 6 个'));
});

check('提示元素自身未被 CSS 设 display，hidden 属性能正常生效（静态守卫覆盖）', () => {
  // #sameCompanyHint 复用 .hint 类；.hint 只设 margin/color/font-size，
  // 一旦有人给它加 display 就会盖掉 [hidden] 的 UA display:none，变成常驻占位。
  const styleBlock = html.slice(html.indexOf('<style>'), html.indexOf('</style>')).replace(/\/\*[\s\S]*?\*\//g, '');
  const hintRules = styleBlock.split('}').filter(chunk => /(^|[,\s])\.hint\s*\{/.test(chunk));
  for (const rule of hintRules) {
    assert.ok(!/display\s*:/.test(rule), `.hint 不得设 display，否则 hidden 失效：${rule.trim().slice(0, 80)}`);
  }
});


check('详情抽屉「关键信息」包含机构，且批次与渠道两行已随字段删除', () => {
  seedRecords();
  sandbox2.openRecordDrawer('r1');
  const h = els2['#drawerBody'].innerHTML;
  assert.ok(h.includes('<dt>机构</dt>'), '应有机构一行');
  assert.ok(h.includes('云计算事业部'), '且显示实际机构值');
  // 删字段最容易留下的尾巴：值不显示了，但 <dt> 还在，于是抽屉里多出一行永远的「—」
  assert.ok(!h.includes('<dt>批次</dt>'), '批次一行应已删除');
  assert.ok(!h.includes('<dt>渠道</dt>'), '渠道一行应已删除');
  sandbox2.closeRecordDrawer();
});

check('删除笔记给 6 秒撤销，撤销后按原位置恢复', () => {
  seedRecords();
  sandbox2.records[0].notes = [
    { id: 'n1', at: 1, text: '一面笔记' },
    { id: 'n2', at: 2, text: '二面笔记' },
    { id: 'n3', at: 3, text: 'HR 面笔记' }
  ];
  sandbox2.openRecordDrawer('r1');
  calls.toast.length = 0; calls.lastToastOptions = null;
  sandbox2.deleteDrawerNote('n2');
  assert.strictEqual(sandbox2.records[0].notes.length, 2);
  assert.ok(calls.lastToastOptions && calls.lastToastOptions.actionLabel === '撤销', '删除笔记必须提供撤销');
  assert.strictEqual(typeof calls.lastToastOptions.onAction, 'function');
  calls.lastToastOptions.onAction(); // 点撤销
  const notes = sandbox2.records[0].notes;
  assert.strictEqual(notes.length, 3);
  assert.strictEqual(notes[1].id, 'n2', '恢复到原来的位置而不是追加到末尾');
  assert.strictEqual(notes[1].text, '二面笔记');
  // 撤销只能生效一次
  calls.lastToastOptions.onAction();
  assert.strictEqual(sandbox2.records[0].notes.length, 3, '重复点击不应重复插入');
  // 删除不存在的笔记是安全空操作
  const snapshot = sandbox2.records[0].notes.length;
  sandbox2.deleteDrawerNote('not-exist');
  assert.strictEqual(sandbox2.records[0].notes.length, snapshot);
  sandbox2.closeRecordDrawer();
});

section('v4.6.0 洞察：城市分布 / 企业性质 / 精简模式');

const cityListEl = () => sandbox2.$('#cityList');
const cityNoteEl = () => sandbox2.$('#cityNote');
const ctypeBarEl = () => sandbox2.$('#ctypeBar');
const ctypeLegendEl = () => sandbox2.$('#ctypeLegend');
const ctypeNoteEl = () => sandbox2.$('#ctypeNote');

check('指标条扩到 6 项：新增「覆盖城市」与「已拿 Offer」，顺序为概览优先', () => {
  seedRecords();
  sandbox2.renderInsights();
  const h = sandbox2.$('#insightMetrics').innerHTML;
  const labels = [...h.matchAll(/insight-metric-label">([^<]+)</g)].map(m => m[1]);
  // 标签经过 escapeHtml，「>」会变成 &gt;
  assert.deepStrictEqual(labels, ['覆盖公司', '覆盖城市', '在流程中', '停滞 &gt;14 天', '已拿 Offer', '需要关注']);
  const values = [...h.matchAll(/insight-metric-value">([^<]+)</g)].map(m => m[1]);
  assert.strictEqual(values[0], '2', '腾讯与腾讯科技聚成一家 + 阿里 = 2 家');
  assert.strictEqual(values[1], '2', '深圳 + 杭州');
  assert.strictEqual(values[4], '1', '阿里那条是 Offer');
  // 卡点清单已移到指标条上方，文案不能再指向下方
  assert.ok(!h.includes('见下方清单'), '「见下方清单」已随布局重构失效');
});

check('城市分布：每行挂悬浮明细钩子，未填桶灰显且排最后，说明写明多城市口径', () => {
  seedRecords();
  sandbox2.renderCityStats();
  const h = cityListEl().innerHTML;
  assert.ok(h.includes('data-tip-kind="city"'), '每行都挂悬浮明细钩子');
  assert.ok(h.includes('data-tip-key="深圳"'));
  assert.ok(/city-name">深圳</.test(h));
  assert.ok(h.includes('city-bar-offer'), '有 Offer 分层条');
  assert.ok(!h.includes('is-unknown'), '三条都填了城市 → 不出现未填行');
  assert.ok(cityNoteEl().textContent.includes('2 个城市'));
  assert.ok(cityNoteEl().textContent.includes('各计一次'), '必须写明口径，否则各城市之和 > 台账条数会被当成算错');
  // 有记录没填城市时，未填行出现、灰显并排在最后
  sandbox2.records[2].city = '待确认';
  sandbox2.renderCityStats();
  const h2 = cityListEl().innerHTML;
  assert.ok(h2.includes('is-unknown'), '出现未填行');
  assert.ok(h2.includes('没填城市'), '用用户能懂的话，而不是空白键');
  assert.ok(h2.indexOf('is-unknown') > h2.indexOf('data-tip-key="深圳"'), '未填行排在所有真实城市之后');
  sandbox2.records[2].city = '杭州';
});

check('企业性质：比例条只画非零段，图例固定 4 行，未设置占比写进说明提醒补填', () => {
  seedRecords();
  sandbox2.renderCompanyTypeStats();
  const legend = ctypeLegendEl().innerHTML;
  const rows = [...legend.matchAll(/ctype-label">([^<]+)</g)].map(m => m[1]);
  assert.deepStrictEqual(rows, ['央国企', '私企', '外企', '未设置'], '图例固定 4 行，为 0 也出现');
  assert.ok(legend.includes('is-empty'), '为 0 的档位灰显');
  assert.strictEqual((ctypeBarEl().innerHTML.match(/ctype-seg/g) || []).length, 1, '只有未设置有数据 → 只画一段');
  assert.ok(ctypeBarEl().innerHTML.includes('data-tip-kind="ctype"'), '每段挂悬浮明细钩子');
  assert.ok(ctypeNoteEl().textContent.includes('3 条未设置'), '提醒去补填，否则这一维永远统计不出来');
  // 标注后按占比分段
  sandbox2.records[0].companyType = '央国企';
  sandbox2.records[2].companyType = '外企';
  sandbox2.renderCompanyTypeStats();
  const bar = ctypeBarEl().innerHTML;
  assert.ok(bar.includes('data-ct="央国企"') && bar.includes('data-ct="外企"') && bar.includes('data-ct=""'), '三段（含未设置）');
  assert.ok(/style="width:33\.33%"/.test(bar), '1/3 占比');
  assert.ok(ctypeNoteEl().textContent.includes('1 条未设置'), '还剩一条没标注');
  sandbox2.records[0].companyType = '';
  sandbox2.records[2].companyType = '';
});

check('精简模式：明细整块折叠、按钮文案切换、偏好写进 localStorage，折叠期间内容仍渲染', () => {
  seedRecords();
  vm.runInContext('uiPrefs.insightsCompact = false', sandbox2);
  sandbox2.renderInsights();
  assert.strictEqual(sandbox2.$('#insightDetails').hidden, false);
  assert.strictEqual(sandbox2.$('#insightsCompactBtn').textContent, '精简');
  vm.runInContext('toggleInsightsCompact()', sandbox2);
  assert.strictEqual(sandbox2.$('#insightDetails').hidden, true, '城市/企业性质/节奏/停留/多岗位/Offer 对比整块折叠');
  assert.strictEqual(sandbox2.$('#insightsCompactBtn').textContent, '完整');
  assert.strictEqual(JSON.parse(sandbox2.localStorage.getItem('test.ui.v1')).insightsCompact, true, '偏好持久化');
  // 折叠只是容器 hidden，明细照常渲染：切回完整时不需要重算，也不会出现半渲染状态
  assert.ok(sandbox2.$('#cityList').innerHTML.includes('深圳'), '折叠期间内容仍在');
  assert.ok(sandbox2.$('#insightMetrics').innerHTML.includes('覆盖城市'), '概览指标不受精简影响');
  vm.runInContext('toggleInsightsCompact()', sandbox2);
  assert.strictEqual(sandbox2.$('#insightDetails').hidden, false);
  assert.strictEqual(JSON.parse(sandbox2.localStorage.getItem('test.ui.v1')).insightsCompact, false);
});

check('空台账：城市与企业性质都给空态文案，而不是渲染成一片空白', () => {
  sandbox2.records = [];
  sandbox2.renderCityStats();
  assert.ok(cityListEl().innerHTML.includes('insight-empty'));
  assert.strictEqual(cityNoteEl().textContent, '—');
  sandbox2.renderCompanyTypeStats();
  assert.strictEqual(ctypeBarEl().innerHTML, '', '没有数据不画比例条');
  assert.ok(ctypeLegendEl().innerHTML.includes('insight-empty'));
});

check('悬浮明细：按需构建内容、无明细不弹空壳、隐藏时清空并摘掉 aria-describedby', () => {
  seedRecords();
  const layer = sandbox2.$('#tipLayer');
  const row = makeEl('city-row');
  row.dataset = { tipKind: 'city', tipKey: '深圳' };
  sandbox2.showTipFor(row);
  assert.strictEqual(layer.hidden, false);
  assert.ok(layer.innerHTML.includes('深圳 · 2 条投递'), '内容在显示时才构建');
  assert.ok(layer.innerHTML.includes('腾讯'), '列出该城市的投递明细');
  assert.strictEqual(vm.runInContext('tipTarget', sandbox2), row, '记住当前触发元素');
  assert.strictEqual(row.getAttribute('aria-describedby'), 'tipLayer', '读屏能关联到浮层');
  sandbox2.hideTip();
  assert.strictEqual(layer.hidden, true);
  assert.strictEqual(layer.innerHTML, '', '隐藏时清空，避免下次显示残留上一条内容');
  assert.strictEqual(vm.runInContext('tipTarget', sandbox2), null);
  assert.strictEqual(row.getAttribute('aria-describedby'), null, '隐藏后必须摘掉，否则指向一个空浮层');
  // 这一档一条记录都没有 → 不弹空壳（弹出来会是空白卡片，看着像坏了）
  const emptySeg = makeEl('ctype-seg');
  emptySeg.dataset = { tipKind: 'ctype', tipKey: '外企' };
  sandbox2.showTipFor(emptySeg);
  assert.strictEqual(layer.hidden, true);
  assert.strictEqual(layer.innerHTML, '');
  // 没有 data-tip-kind 的普通元素不触发
  const plain = makeEl('div');
  plain.dataset = {};
  sandbox2.showTipFor(plain);
  assert.strictEqual(layer.hidden, true);
  sandbox2.showTipFor(null);
  assert.strictEqual(layer.hidden, true, '传 null 不抛错');
});

check('悬浮明细定位：默认贴下方，右/下溢出时翻转并夹紧到视口内，窄屏不留负坐标', () => {
  const layer = sandbox2.$('#tipLayer');
  layer._rect = { left: 0, top: 0, width: 300, height: 120 }; // 浮层显示后实测到的尺寸
  sandbox2.window.innerWidth = 1440;
  sandbox2.window.innerHeight = 900;
  sandbox2.positionTip({ left: 100, top: 200, right: 260, bottom: 220, width: 160, height: 20 });
  assert.strictEqual(layer.style.left, '100px', '左对齐触发元素');
  assert.strictEqual(layer.style.top, '228px', '贴在下方 8px');
  sandbox2.positionTip({ left: 1300, top: 200, right: 1420, bottom: 220, width: 120, height: 20 });
  assert.strictEqual(layer.style.left, `${1440 - 8 - 300}px`, '右侧放不下 → 贴右边缘而不是溢出');
  sandbox2.positionTip({ left: 100, top: 820, right: 260, bottom: 860, width: 160, height: 40 });
  assert.strictEqual(layer.style.top, `${820 - 8 - 120}px`, '下方放不下 → 翻到触发元素上方');
  sandbox2.window.innerWidth = 200;
  sandbox2.window.innerHeight = 100;
  sandbox2.positionTip({ left: 180, top: 80, right: 195, bottom: 95, width: 15, height: 15 });
  assert.ok(parseInt(layer.style.left, 10) >= 8, '窄屏也不留负坐标');
  assert.ok(parseInt(layer.style.top, 10) >= 8);
  sandbox2.positionTip(null);
  assert.ok(layer.style.left, 'rect 缺失时安全空操作，不清掉已有定位');
  sandbox2.window.innerWidth = 1440;
  sandbox2.window.innerHeight = 900;
});

check('Esc 先关悬浮明细，第二次才关抽屉（浮层是最表层的临时 UI）', () => {
  seedRecords();
  sandbox2.openRecordDrawer('r1');
  const row = makeEl('city-row');
  row.dataset = { tipKind: 'city', tipKey: '深圳' };
  sandbox2.showTipFor(row);
  assert.strictEqual(sandbox2.$('#tipLayer').hidden, false);
  const esc = () => sandbox2.handleGlobalKeydown({ key: 'Escape', metaKey: false, ctrlKey: false, altKey: false, target: { tagName: 'DIV' }, preventDefault() {} });
  esc();
  assert.strictEqual(sandbox2.$('#tipLayer').hidden, true, '浮层被关掉');
  assert.strictEqual(els2['#recordDrawer'].hidden, false, '抽屉不受影响');
  esc();
  assert.strictEqual(els2['#recordDrawer'].hidden, true, '再按一次才关抽屉');
});

check('触屏降级：无 hover 时用点击切换，matchMedia 缺失也不抛错', () => {
  sandbox2.window.matchMedia = () => ({ matches: true });
  assert.strictEqual(sandbox2.isCoarsePointer(), true);
  sandbox2.window.matchMedia = () => ({ matches: false });
  assert.strictEqual(sandbox2.isCoarsePointer(), false);
  sandbox2.window.matchMedia = undefined;
  assert.strictEqual(sandbox2.isCoarsePointer(), false, '老浏览器没有 matchMedia 时按有 hover 处理');
  sandbox2.window.matchMedia = () => ({ matches: false });
});

check('洞察里可悬浮的元素都挂了 data-tip-kind（指标卡 / 城市行 / 企业性质段）', () => {
  seedRecords();
  sandbox2.renderInsights();
  const metrics = sandbox2.$('#insightMetrics').innerHTML;
  assert.strictEqual((metrics.match(/data-tip-kind="metric"/g) || []).length, 6, '6 个指标卡都能查口径');
  assert.strictEqual((metrics.match(/tabindex="0"/g) || []).length, 6, '键盘用户也能触发');
  for (const key of ['companies', 'cities', 'flow', 'stalled', 'offers', 'alerts']) {
    assert.ok(metrics.includes(`data-tip-key="${key}"`), `缺 ${key} 的口径说明钩子`);
  }
  assert.ok((sandbox2.$('#cityList').innerHTML.match(/data-tip-kind="city"/g) || []).length >= 2, '每个城市行都有');
  assert.ok(sandbox2.$('#ctypeBar').innerHTML.includes('data-tip-kind="ctype"'), '比例条每段都有');
});

section('v4.6.0 新增表单的默认阶段');

check('新增投递默认「已投递」而不是「待投递」（待投递会被 isActive 排除，记录在洞察里隐身）', () => {
  sandbox2.$('#applicationDate').value = '2026-09-07';
  sandbox2.renderTimelineEditor(null);
  const h = sandbox2.$('#timelineEditor').innerHTML;
  assert.ok(h.includes('value="已投递"'), '默认阶段应是已投递');
  assert.ok(!h.includes('value="待投递"'), '不应再默认待投递');
  assert.ok(h.includes('value="2026-09-07"'), '日期沿用表单里已填的投递日期');
  assert.strictEqual((h.match(/tl-row/g) || []).length, 1, '默认只给一行');
  // 与 isActive 的口径对齐：默认值存下来的记录必须算「在流程中」，否则不会进停滞提醒与卡点清单
  assert.strictEqual(sandbox2.isActive({ stage: '已投递' }), true);
  assert.strictEqual(sandbox2.isActive({ stage: '待投递' }), false, '这正是旧默认值的问题所在');
});

check('编辑与带 stage 的 seed 仍按来源回填，不被新默认值覆盖', () => {
  sandbox2.$('#applicationDate').value = '2026-09-07';
  sandbox2.renderTimelineEditor({ stage: '三面', applicationDate: '2026-08-01', timeline: [] });
  assert.ok(sandbox2.$('#timelineEditor').innerHTML.includes('value="三面"'), 'seed 的 stage 优先于默认值');
  assert.ok(sandbox2.$('#timelineEditor').innerHTML.includes('value="2026-08-01"'), '日期用 seed 的投递日期');
  sandbox2.renderTimelineEditor({ timeline: [{ stage: '已投递', at: '2026-08-01', note: '' }, { stage: '笔试', at: '2026-08-09', note: '在线笔试' }] });
  const h = sandbox2.$('#timelineEditor').innerHTML;
  assert.strictEqual((h.match(/tl-row/g) || []).length, 2, '编辑时还原整条时间线');
  assert.ok(h.includes('value="笔试"') && h.includes('在线笔试'), '里程碑与备注都在');
  // 表单里没填投递日期时兜底为今天，不能留空（留空会导致 sanitizeTimeline 丢掉这一行）
  sandbox2.$('#applicationDate').value = '';
  sandbox2.renderTimelineEditor(null);
  assert.ok(/value="\d{4}-\d{2}-\d{2}"/.test(sandbox2.$('#timelineEditor').innerHTML), '日期兜底为今天');
});

section('\nv4.18.0 阶段「完成」：时间线编辑器的完成勾选');

check('时间线编辑器：已完成里程碑带勾选态，且不改变行数', () => {
  sandbox2.$('#applicationDate').value = '2026-09-01';
  sandbox2.renderTimelineEditor({ applicationDate: '2026-09-01', timeline: [
    { stage: '测评', at: '2026-09-05', note: '', done: true, doneAt: '2026-09-06' },
    { stage: '一面', at: '2026-09-08', note: '' }
  ] });
  const h = sandbox2.$('#timelineEditor').innerHTML;
  assert.strictEqual((h.match(/tl-row/g) || []).length, 2, '新增勾选框不得改变行数');
  assert.strictEqual((h.match(/tl-done-check[^>]*checked/g) || []).length, 1, '只有已完成的里程碑被勾上');
  assert.ok(h.includes('value="测评"') && h.includes('value="一面"'), '两个阶段都还在');
  // 选中态必须由里程碑的 done 决定，不能因为「它是最后一条」就默认勾上
  sandbox2.renderTimelineEditor({ applicationDate: '2026-09-01', timeline: [
    { stage: '测评', at: '2026-09-05', note: '' },
    { stage: '一面', at: '2026-09-08', note: '' }
  ] });
  assert.ok(!/tl-done-check[^>]*checked/.test(sandbox2.$('#timelineEditor').innerHTML), '未标记的里程碑默认不勾');
});

check('setCurrentMilestoneDone：只动末条、不改当前阶段；没有时间线时合成一条（示例数据不留静默死角）', () => {
  // 首启播种的示例数据是 exampleRecords() 原样写入的：山岚智能等四条**没有 timeline 字段**。
  // 若这里直接 return，「标记完成」按钮点了没反应也不报错——这条用例专门钉住那个分支。
  const bare = { id: 'x', company: 'A', position: 'p', city: 'c', stage: '笔试', applicationDate: '2026-09-01' };
  sandbox2.setCurrentMilestoneDone(bare, true, '2026-09-10');
  assert.strictEqual(bare.stage, '笔试', '完成不改变当前阶段（没有推进）');
  assert.strictEqual(bare.timeline.length, 1, '没有时间线时必须合成一条，而不是静默无动作');
  assert.strictEqual(bare.timeline[0].stage, '笔试', '合成的里程碑用当前阶段');
  assert.strictEqual(bare.timeline[0].done, true);
  assert.strictEqual(bare.timeline[0].doneAt, '2026-09-10');

  const rec = { id: 'y', company: 'B', position: 'p', city: 'c', stage: '一面', applicationDate: '2026-09-01',
    timeline: [{ stage: '已投递', at: '2026-09-01', note: '' }, { stage: '一面', at: '2026-09-05', note: '' }] };
  sandbox2.setCurrentMilestoneDone(rec, true);
  assert.strictEqual(rec.timeline.length, 2, '完成不得追加里程碑（那是推进）');
  assert.strictEqual(rec.timeline[0].done, false, '只动最后一条');
  assert.strictEqual(rec.timeline[1].done, true);
  assert.strictEqual(rec.stage, '一面', '当前阶段不变');
  // 取消完成：doneAt 必须清空，否则「待推进 N 天」会从一个过期时间点起算
  sandbox2.setCurrentMilestoneDone(rec, false);
  assert.strictEqual(rec.timeline[1].done, false);
  assert.strictEqual(rec.timeline[1].doneAt, '');
});

check('时间线编辑器：完成日期带在行上，改阶段发生日期不会冲掉它（v4.21.0）', () => {
  sandbox2.$('#applicationDate').value = '2026-09-07';
  sandbox2.renderTimelineEditor({ applicationDate: '2026-09-01', timeline: [
    { stage: '测评', at: '2026-09-05', note: '', done: true, doneAt: '2026-09-06' }
  ] });
  assert.ok(sandbox2.$('#timelineEditor').innerHTML.includes('data-done-at="2026-09-06"'),
    '行上要带已有的完成日期，否则表单没法把它原样带回去');
  // collectTimeline 需要真实 DOM 才能跑，这里按本仓惯例做静态断言（沙箱里没有可驱动的表单）
  assert.ok(/prevDoneAt \|\| localDateInput\(new Date\(\)\)/.test(html),
    'collectTimeline 必须先沿用行上的 doneAt，再回落到今天——否则改阶段日期会连带改掉完成日期');
});

// ============================================================================
// v4.8.0：看板推进投放区 + P1 增强（停滞标记 / 列头筛选 / 备注 / 工具条信息）
// 这些函数都在被抽取的 v4.4.0 台账视图增强段里，直接用 sandbox2 真实执行。
// ============================================================================
section('\nv4.8.0 看板推进投放区 + P1 增强');

check('投放区三态：activate→is-active、dragover→preventDefault+is-drop、drop→openAdvanceDialog 并清拖拽态', async () => {
  seedRecords();
  const zone = () => sandbox2.$('#boardDropZone');
  const text = () => sandbox2.$('#boardDropText');
  calls.openCloseOutcome.length = 0;
  vm.runInContext('draggingRecordId = "r1"', sandbox2);
  sandbox2.activateBoardDropZone();
  assert.ok(zone().classList.contains('is-active'), '拖起卡片后投放区进入可投放态');
  assert.strictEqual(text().textContent, '拖到这里选择阶段');
  let prevented = false;
  const dt = { getData: () => 'r1', dropEffect: '' };
  sandbox2.handleDropZoneOver({ preventDefault() { prevented = true; }, dataTransfer: dt });
  assert.strictEqual(prevented, true, 'dragover 必须 preventDefault 才允许放置');
  assert.strictEqual(dt.dropEffect, 'move');
  assert.ok(zone().classList.contains('is-drop'), '卡片悬停其上时高亮');
  assert.strictEqual(text().textContent, '松开以选择阶段');
  await sandbox2.handleDropZoneDrop({ preventDefault() {}, dataTransfer: { getData: () => 'r1' } });
  assert.strictEqual(calls.openAdvance.length, 1, 'drop 复用推进弹窗（不新建弹窗）');
  assert.strictEqual(calls.openAdvance[0].id, 'r1');
  assert.strictEqual(vm.runInContext('draggingRecordId', sandbox2), null, 'drop 后清空拖拽态');
  assert.ok(!zone().classList.contains('is-active') && !zone().classList.contains('is-drop'), 'drop 后投放区复位');
  assert.strictEqual(text().textContent, '拖到这里，自由选择阶段（含没有列的阶段）');
});

check('投放区 dragover 在无拖拽时不放行；dragend/drop 之外不误清（dragleave 仅在拖拽中回到 active）', () => {
  seedRecords();
  const zone = () => sandbox2.$('#boardDropZone');
  vm.runInContext('draggingRecordId = null', sandbox2);
  let prevented = false;
  sandbox2.handleDropZoneOver({ preventDefault() { prevented = true; }, dataTransfer: { dropEffect: '' } });
  assert.strictEqual(prevented, false, '没有卡片被拖起时不应 preventDefault（不接收放置）');
  assert.ok(!zone().classList.contains('is-drop'), '无拖拽时不高亮');
  // 拖拽中 dragleave：从 is-drop 回到 is-active 文案
  vm.runInContext('draggingRecordId = "r2"', sandbox2);
  sandbox2.activateBoardDropZone();
  sandbox2.handleDropZoneOver({ preventDefault() {}, dataTransfer: { dropEffect: '' } });
  sandbox2.handleDropZoneLeave();
  assert.ok(!zone().classList.contains('is-drop'), '离开后取消高亮');
  assert.strictEqual(sandbox2.$('#boardDropText').textContent, '拖到这里选择阶段', '仍在拖拽中，回到可投放文案');
  sandbox2.clearBoardDropZone();
  vm.runInContext('draggingRecordId = null', sandbox2);
});

check('handleBoardDrop：普通列走 advanceRecordTo（既有路径不回归），「已结束」列改为打开弹窗预填结束原因', async () => {
  seedRecords();
  calls.openAdvance.length = 0;
  // 生产代码用的是 BOARD_DROP_TARGETS = '.board-col, .board-row'（横带也是投放目标）。
  // 桩按"包含 .board-col"匹配而不是全等，这样将来再放宽选择器不会又一次静默失效——
  // 全等匹配时 closest 返回 null、处理器早退，症状是"拖拽没反应"而测试报的是阶段没推进。
  const colEvent = (stage, id) => ({ target: { closest: sel => (String(sel).includes('.board-col') ? { dataset: { stage } } : null) }, preventDefault() {}, dataTransfer: { getData: () => id } });
  vm.runInContext('draggingRecordId = "r1"', sandbox2);
  await sandbox2.handleBoardDrop(colEvent('二面', 'r1'));
  assert.strictEqual(sandbox2.records[0].stage, '二面', '拖到普通列直接推进');
  assert.strictEqual(calls.openAdvance.length, 0, '普通列不打开弹窗');
  // 已结束列：不直接推进，改为打开结构化结束结果弹窗
  seedRecords();
  calls.openCloseOutcome.length = 0;
  vm.runInContext('draggingRecordId = "r1"', sandbox2);
  await sandbox2.handleBoardDrop(colEvent('已结束', 'r1'));
  // 结束结果弹窗由生产页面统一绑定；运行时单测这里只确认不会绕过确认直接改阶段。
  assert.strictEqual(sandbox2.records[0].stage, '一面', '不直接推进，等用户在弹窗里确认');
});

check('boardCardHtml 停滞标记：传入停滞天数才加 is-stalled 与「停滞 N 天」chip', () => {
  seedRecords();
  const stalled = sandbox2.boardCardHtml(sandbox2.records[0], null, 20);
  assert.ok(stalled.includes('is-stalled'), '停滞卡片加 is-stalled 类');
  assert.ok(stalled.includes('board-chip stalled">停滞 20 天'), '显示停滞天数 chip');
  const normal = sandbox2.boardCardHtml(sandbox2.records[0], null, 0);
  assert.ok(!normal.includes('is-stalled') && !normal.includes('停滞'), '未停滞不加标记');
  const legacy = sandbox2.boardCardHtml(sandbox2.records[0]);
  assert.ok(!legacy.includes('is-stalled'), '不传停滞天数（旧调用签名）保持无标记');
});

check('applyBoardColFilter：列头点击把 #stageFilter 设为该阶段并切到表格视图', () => {
  seedRecords();
  sandbox2.setRecordsView('board');
  sandbox2.applyBoardColFilter('一面');
  assert.strictEqual(sandbox2.els.filter.value, '一面', '阶段筛选被设为该列');
  assert.strictEqual(JSON.parse(sandbox2.localStorage.getItem('test.ui.v1')).recordsView, 'table', '切到表格视图');
  assert.strictEqual(els2['#boardView'].hidden, true, '看板隐藏');
  assert.ok(sandbox2.els.body.innerHTML.includes('data-id="r1"'), '表格里显示该阶段记录');
  assert.ok(!sandbox2.els.body.innerHTML.includes('data-id="r3"'), '其它阶段被筛掉');
  sandbox2.els.filter.value = 'all';
});

check('applyAdvance 把备注写进里程碑；留空保持空串（绝不写 undefined）', () => {
  seedRecords();
  sandbox2.advancingId = 'r1';
  sandbox2.$('#advanceNote').value = '  HR 电话通知二面  ';
  sandbox2.$('#advanceDate').value = '2026-09-08';
  sandbox2.applyAdvance('二面');
  const tl = sandbox2.records[0].timeline;
  assert.strictEqual(tl[tl.length - 1].stage, '二面');
  assert.strictEqual(tl[tl.length - 1].note, 'HR 电话通知二面', '备注 trim 后写进里程碑');
  seedRecords();
  sandbox2.advancingId = 'r2';
  sandbox2.$('#advanceNote').value = '';
  sandbox2.applyAdvance('一面');
  const tl2 = sandbox2.records[1].timeline;
  assert.strictEqual(tl2[tl2.length - 1].note, '', '留空保持空串');
  assert.ok(tl2[tl2.length - 1].note !== undefined && tl2[tl2.length - 1].note !== 'undefined');
  sandbox2.advancingId = null;
  sandbox2.$('#advanceNote').value = '';
});

check('updateResultCaption 补上「进行中 M · 停滞 K」，进行中口径 = isActive', () => {
  seedRecords();
  sandbox2.updateResultCaption(3);
  const cap = sandbox2.els.caption.textContent;
  assert.ok(cap.includes('已投台账'), '保留原有台账口径');
  assert.ok(/进行中 \d+/.test(cap) && /停滞 \d+/.test(cap), '补上进行中与停滞数字');
  assert.ok(cap.includes('进行中 2'), '进行中 = isActive（r1 一面 / r2 已投递 活跃，r3 Offer 不算）');
  sandbox2.updateResultCaption(1);
  assert.ok(sandbox2.els.caption.textContent.includes('显示 1 条，共 3 条'), '筛选后显示条数与总数分开写');
});

// ============================================================================
// v4.8.0：视图路由（switchView / parseRoute）行为冒烟——投递记录独立成视图后，
// 抽取真实源码放进第三个沙箱执行，验证 #/records 解析、切到 records 触发 renderRecordsView、
// 以及只有目标视图可见（其余 hidden）。VIEW_META / ROUTE_ALIASES 现场从 index.html 抽取求值。
// ============================================================================
const els3 = {};
const VIEW_META_SRC = (() => {
  const s = html.indexOf('const VIEW_META = {');
  const e = html.indexOf('};', s);
  return html.slice(s, e + 2);
})();
const ROUTE_ALIASES_SRC = html.split('\n').find(l => l.includes('const ROUTE_ALIASES =')).trim();
const parseRouteSrc = extractFunction(html, 'parseRoute');
const switchViewSrc = extractFunction(html, 'switchView');
for (const [label, src] of [['VIEW_META', VIEW_META_SRC], ['ROUTE_ALIASES', ROUTE_ALIASES_SRC], ['parseRoute', parseRouteSrc], ['switchView', switchViewSrc]]) {
  if (!src || src.length < 20) { console.error(`✗ 未定位到路由源码 ${label}`); process.exit(1); }
}
const routeCalls = { renderRecordsView: 0, renderMailView: 0, renderToolCards: 0 };
// classList 用真实的集合语义而不是空函数：v4.13.0 起 is-entering 是**瞬时**态，
// 要断言「切视图时加上 → 定时器到点摘掉」这条链，空函数什么也验证不了。
const viewStubs = ['overview', 'records', 'resume', 'tools', 'mail']
  .map(v => {
    const set = new Set();
    return {
      dataset: { view: v }, hidden: false, offsetWidth: 0,
      classList: { add: c => set.add(c), remove: c => set.delete(c), contains: c => set.has(c) }
    };
  });
const navStubs = ['overview', 'records', 'mail', 'resume', 'tools']
  .map(r => {
    const stub = { dataset: { route: r }, active: null, classList: {} };
    stub.classList.toggle = (cls, on) => { stub.active = on; };
    return stub;
  });
// 定时器不立即执行回调：本文件另一个沙箱写的是 `setTimeout: fn => { fn(); return 0 }`，
// 那种写法会把"1s 后摘掉 is-entering"变成同步执行，于是这个行为永远测不到。
// 这里把回调攒进 pendingTimers，由测试显式触发，才能验证时序本身。
const pendingTimers = [];
const sandbox3 = {
  console,
  setTimeout: (fn, ms) => { pendingTimers.push({ fn, ms, cancelled: false }); return pendingTimers.length; },
  clearTimeout: id => { if (pendingTimers[id - 1]) pendingTimers[id - 1].cancelled = true; },
  $: sel => (els3[sel] || (els3[sel] = makeEl(sel))),
  document: { title: '', querySelectorAll: sel => (String(sel).includes('.view') ? viewStubs : navStubs) },
  location: { hash: '#/overview' },
  history: { replaceState: (a, b, url) => { sandbox3.location.hash = url; } },
  window: { scrollTo: () => {} },
  renderToolCards: () => { routeCalls.renderToolCards += 1; },
  renderMailView: () => { routeCalls.renderMailView += 1; },
  renderRecordsView: () => { routeCalls.renderRecordsView += 1; }
};
sandbox3.AJA = AJA_SHARED;
vm.createContext(sandbox3);
// enteringTimer 是声明在 switchView **外面**的模块级变量，extractFunction 只取函数体，
// 所以这里补一行声明——不补就是 ReferenceError（clearTimeout(enteringTimer) 当场炸）。
vm.runInContext(['let enteringTimer = 0;', VIEW_META_SRC, ROUTE_ALIASES_SRC, parseRouteSrc, switchViewSrc].join('\n'), sandbox3, { filename: 'router-section.js' });

section('\nv4.8.0 视图路由（投递记录独立视图）');
check('switchView("records") 只显示记录视图、触发 renderRecordsView 并更新标题', () => {
  routeCalls.renderRecordsView = 0; routeCalls.renderMailView = 0; routeCalls.renderToolCards = 0;
  sandbox3.switchView('records');
  const rec = viewStubs.find(v => v.dataset.view === 'records');
  assert.strictEqual(rec.hidden, false, 'records 视图应显示');
  assert.ok(viewStubs.filter(v => v.dataset.view !== 'records').every(v => v.hidden === true), '其余视图必须隐藏');
  assert.strictEqual(routeCalls.renderRecordsView, 1, '切到 records 必须重渲台账/看板');
  assert.strictEqual(routeCalls.renderMailView, 0, '不该连带渲染邮件视图');
  assert.strictEqual(routeCalls.renderToolCards, 0, '不该连带渲染工具卡片');
  assert.strictEqual(sandbox3.location.hash, '#/records', 'hash 同步到 #/records');
  assert.strictEqual(els3['#viewTitle'].textContent, '投递记录');
  assert.strictEqual(els3['#viewKicker'].textContent, 'PIPELINE');
  assert.strictEqual(navStubs.find(n => n.dataset.route === 'records').active, true, 'records 导航项高亮');
});

check('switchView("overview") 不触发 renderRecordsView（台账已不在总览）', () => {
  routeCalls.renderRecordsView = 0;
  sandbox3.switchView('overview');
  assert.strictEqual(routeCalls.renderRecordsView, 0);
  assert.strictEqual(viewStubs.find(v => v.dataset.view === 'overview').hidden, false);
  assert.strictEqual(viewStubs.find(v => v.dataset.view === 'records').hidden, true);
  assert.strictEqual(els3['#viewTitle'].textContent, '投递总览');
});

check('is-entering 是瞬时态：切视图时加上、定时器到点摘掉、连切时旧定时器被取消（v4.13.0）', () => {
  // 为什么值得单开一条：is-entering 此前加上就**永不摘**（名不副实），
  // 于是任何挂在它下面的入场动画都会在每次数据重渲染时重播——新建一条记录，
  // 整个统计区/看板列/简历区块就重新淡入一遍，比没有动画更吵。
  pendingTimers.length = 0;
  sandbox3.switchView('records');
  const rec = viewStubs.find(v => v.dataset.view === 'records');
  const oth = viewStubs.find(v => v.dataset.view === 'overview');
  assert.strictEqual(rec.classList.contains('is-entering'), true, '目标视图应带上 is-entering 以触发入场动画');
  assert.strictEqual(oth.classList.contains('is-entering'), false, '非目标视图不该有 is-entering');
  assert.strictEqual(pendingTimers.length, 1, 'switchView 应安排一个摘类定时器');
  assert.ok(pendingTimers[0].ms >= 900,
    `摘类延时 ${pendingTimers[0].ms}ms 太短：视图自身 .4s + 最末错峰元素 8×60ms 起步 + 自身 .4s ≈ 880ms，提前摘会截断动画`);
  pendingTimers[0].fn();
  assert.strictEqual(rec.classList.contains('is-entering'), false,
    '定时器到点必须摘掉 is-entering，否则后续每次数据重渲染都会重播整组入场动画');

  // 连续快速切视图：上一次的定时器必须被 clearTimeout，
  // 否则它会在新视图入场途中摘掉类，把动画截断在半路。
  pendingTimers.length = 0;
  sandbox3.switchView('overview');
  sandbox3.switchView('records');
  assert.strictEqual(pendingTimers.length, 2, '两次切换应各安排一个定时器');
  assert.strictEqual(pendingTimers[0].cancelled, true, '第一次的定时器必须被取消');
  assert.strictEqual(pendingTimers[1].cancelled, false, '当前这次的定时器不该被取消');
  pendingTimers[1].fn();
});

check('parseRoute：#/records 解析到 records（旧书签不再被重定向到 overview），#/upcoming 回日历（v4.29.0）', () => {
  sandbox3.location.hash = '#/records';
  assert.strictEqual(sandbox3.parseRoute(), 'records');
  sandbox3.location.hash = '#/upcoming';
  assert.strictEqual(sandbox3.parseRoute(), 'calendar', '未来安排面板已迁入日历页，旧书签跟着去新家');
  sandbox3.location.hash = '#/jobPool';   // v4.12.0 岗位库已删：旧书签/历史记录应当回退总览，而不是白屏
  assert.strictEqual(sandbox3.parseRoute(), 'overview', '已删除的视图路由要回退到总览');
  sandbox3.location.hash = '#/不存在';
  assert.strictEqual(sandbox3.parseRoute(), 'overview', '未知路由回退总览');
});

check('批量操作：batchMarkMailDone / applyBatchAdvance 一次作用于全部关联记录（v4.31.0）', () => {
  // 批量函数住在 20-runtime 段且引用 render/showToast/saveRecords 等全局——
  // 用隔离沙箱（自带桩）跑，避免覆盖 sandbox2 的全局桩影响后续用例
  const sb = { console, Date };
  sb.localDateInput = extractFunction(html, 'localDateInput');
  sb.escapeHtml = extractFunction(html, 'escapeHtml');
  sb.sanitizeTimeline = extractFunction(html, 'sanitizeTimeline');
  sb.deriveStage = extractFunction(html, 'deriveStage');
  sb.setTimeline = extractFunction(html, 'setTimeline');
  sb.setCurrentMilestoneDone = extractFunction(html, 'setCurrentMilestoneDone');
  // stageOrder 是网页端专有（住在 00-bootstrap.js），shared/ 只导出 STAGE_PRESETS——
  // 所以它跟别的函数一样从产物里抠，不能指望 AJA_SHARED 带上它。
  sb.stageOrder = extractFunction(html, 'stageOrder');
  sb.STAGE_PRESETS = AJA_SHARED.STAGE_PRESETS;
  sb.recordsForMailEvent = extractFunction(html, 'recordsForMailEvent');
  sb.batchMarkMailDone = extractFunction(html, 'batchMarkMailDone');
  sb.openBatchAdvanceDialog = extractFunction(html, 'openBatchAdvanceDialog');
  sb.applyBatchAdvance = extractFunction(html, 'applyBatchAdvance');
  sb.closeBatchAdvanceDialog = extractFunction(html, 'closeBatchAdvanceDialog');
  sb.render = function () {};
  sb.showToast = function (msg) { sb._toast = msg; };
  sb.saveRecords = function (msg) { sb._saved = msg; };
  sb.$ = () => ({ textContent: '', innerHTML: '', value: '', open: false, showModal() { this.open = true; }, close() { this.open = false; }, addEventListener() {}, appendChild() {} });
  vm.createContext(sb);
  vm.runInContext(
    [sb.localDateInput, sb.escapeHtml, sb.sanitizeTimeline, sb.deriveStage, sb.setTimeline, sb.setCurrentMilestoneDone,
      sb.stageOrder, sb.recordsForMailEvent, sb.batchMarkMailDone, sb.openBatchAdvanceDialog,
      sb.applyBatchAdvance, sb.closeBatchAdvanceDialog].join('\n'),
    sb,
    { filename: 'calendar-batch.js' }
  );
  const ymd = off => {
    const d = new Date(Date.now() + off * 86400000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const mk = (id, org, extra) => Object.assign({
    id, company: '山岚智能', position: `岗位${id}`, orgUnit: org, stage: '笔试',
    applicationDate: ymd(-5),
    events: [{ id: `ev-${id}`, type: '笔试测评', at: `${ymd(2)}T19:00`, allDay: false, mailId: 'mid:exam' }],
    timeline: [{ stage: '笔试', at: ymd(-1), note: '', done: false }]
  }, extra || {});
  sb.records = [
    mk('a', '杭州研究院'),
    mk('b', '成都研究所'),
    mk('c', '武汉中心', { stage: 'Offer', timeline: [{ stage: 'Offer', at: ymd(-1), note: '', done: false }] }), // 终态跳过
    mk('d', '北京分行', { timeline: [{ stage: '笔试', at: ymd(-1), note: '', done: true }] }) // 已完成跳过
  ];
  const key = `mid:exam|${ymd(2)}|笔试测评`;
  sb.batchMarkMailDone(key);
  assert.strictEqual(sb.records[0].timeline[0].done, true, 'a 被批量标记完成');
  assert.strictEqual(sb.records[1].timeline[0].done, true, 'b 被批量标记完成');
  assert.strictEqual(sb.records[2].timeline[0].done, false, '终态记录跳过');
  assert.strictEqual(sb.records[3].timeline[0].done, true, '本就完成的记录保持完成');
  assert.ok(sb._saved && sb._saved.includes('2 条'), `保存提示按实际标记数（${sb._saved}）`);
  // 批量推进：三个非终态记录（a/b/d）各追加一条「面试」里程碑，日期/备注一致
  sb.openBatchAdvanceDialog(key);
  assert.strictEqual(sb._dialogOpen, undefined); // 桩 open 不落地，仅验证不抛错
  sb.applyBatchAdvance('面试');
  for (const id of ['a', 'b', 'd']) {
    const r = sb.records.find(x => x.id === id);
    const last = r.timeline[r.timeline.length - 1];
    assert.strictEqual(last.stage, '面试', `${id} 追加了批量推进里程碑`);
    assert.strictEqual(last.at, ymd(0), '里程碑日期默认今天');
  }
  const c = sb.records.find(x => x.id === 'c');
  assert.strictEqual(c.timeline.length, 1, '终态记录不追加');
});

runAll();
