'use strict';
// ============================================================================
// test/web-check.js — 网页端（autumn-recruitment-tracker/index.html）本地校验：
//   1) 内联 <script> 用 vm.Script 做语法校验（只编译不执行，无需 DOM）；
//   2) 按 src/bundle.js 的清单加载已拆分的纯函数模块（mail/ 与 core/），跑单测：
//      normalizeCompanySlug / diceCoefficient / matchRecordsByCompany / filterMailSuggestions
//      （0/1/多命中、后缀剥离、全半角）。
//   3) 构建链守卫：清单与磁盘一致、模块标记顶格、splice 不得用 String.replace、产物一致。
// 运行：node test/web-check.js
// ============================================================================

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const HTML_PATH = path.resolve(__dirname, '../index.html');
const html = fs.readFileSync(HTML_PATH, 'utf8');
// 阶段 3 起 index.html 是**构建产物**（源在 src/）。本文件绝大多数断言检查的是产物
// （CSS 规则、版本号、[hidden] 显示冲突、窄屏列轨道……），所以继续读产物是对的；
// 只有"抠函数体丢进沙箱跑"那类才改读 src/，见下面的 loadSrc 用法。
const loadSrc = require('./lib/load-src');

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (e) { failed += 1; console.error(`  ✗ ${name}\n    ${e.message}`); }
}

// ---- 阶段 3：构建链守卫 ----
// 这四条守的是"拆分本身"引入的新失效面。共同特征都是**不报错型**：清单漏文件、标记带缩进、
// splice 被改成 replace、忘记 build——构建全绿、语法全对，但上线的代码与你以为的不是同一份。
console.log('构建链守卫（src/ 清单 · 标记形态 · splice 实现 · 产物一致性）');

check('src/bundle.js 清单与磁盘双向一致：清单里的文件都在，磁盘上没有清单外的孤儿', () => {
  const listed = new Set([
    'template.html',
    ...loadSrc.BUNDLE.styles,
    ...loadSrc.BUNDLE.app.flatMap(e => (typeof e === 'string' ? [e] : e.files))
  ]);
  const absent = [...listed].filter(rel => !fs.existsSync(path.join(loadSrc.SRC, rel)));
  assert.deepStrictEqual(absent, [], '清单里这些文件在磁盘上不存在');
  // 反向：磁盘上不在清单里的文件永远不会进产物，等于死代码（更糟的是它看起来像有效源码）
  const walk = (dir, prefix) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(path.join(dir, e.name), prefix + e.name + '/') : [prefix + e.name]);
  const orphans = walk(loadSrc.SRC, '').filter(f => f !== 'bundle.js' && !listed.has(f));
  assert.deepStrictEqual(orphans, [], '这些 src/ 文件不在拼接清单里，永远不会进产物');
});

check('模块标记必须顶格：带缩进的话那几个空格会残留进产物（多出的缩进让 SHA 变化）', () => {
  for (const rel of loadSrc.BUNDLE.app.filter(e => typeof e === 'string')) {
    for (const line of loadSrc.read(rel).split('\n')) {
      if (line.includes('__MODULE:')) {
        assert.strictEqual(line, line.trim(),
          `src/${rel} 里的模块标记带了缩进：${JSON.stringify(line)}`);
      }
    }
  }
});

check('build.js 的 splice 用 split/join，不得用 String.replace（$& 陷阱会静默改写代码）', () => {
  const buildSrc = fs.readFileSync(path.resolve(__dirname, '../build.js'), 'utf8');
  const m = /function splice\([\s\S]*?\n\}/.exec(buildSrc);
  assert.ok(m, 'build.js 里找不到 splice 函数');
  assert.ok(!/\.replace\(/.test(m[0]),
    'splice 里出现了 .replace(：replace 的第二个字符串参数会把 $& 当成「匹配到的内容」、' +
    "$' 当成「匹配点之后的文本」，而内联 JS 有 156 个模板字面量满是这类字符——" +
    '代码被静默改写、语法仍合法、构建也不报错');
  assert.ok(/\.split\(m\)\.join\(content\)/.test(m[0]), 'splice 应当是 split(marker).join(content)');
});

check('产物一致性：dist/index.html 与入库的 index.html 逐字节相同', () => {
  const distHtml = path.resolve(__dirname, '../dist/index.html');
  if (!fs.existsSync(distHtml)) {
    console.log('    （dist/ 不存在，跳过；npm test 会先跑 node build.js）');
    return;
  }
  const built = fs.readFileSync(distHtml, 'utf8');
  if (built !== html) {
    const a = built.split('\n'), b = html.split('\n');
    let i = 0;
    while (i < Math.min(a.length, b.length) && a[i] === b[i]) i += 1;
    assert.fail(`构建产物与入库的 index.html 不同，首个差异在第 ${i + 1} 行。\n` +
      '      要么改了 src/ 忘记 `npm run build:write`，要么手改了 index.html 而没改 src/。');
  }
});

// ---- 1) 内联脚本语法校验 ----
console.log('内联 <script> 语法校验（vm.Script 只编译不执行）');
const inlineScripts = [];
const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
let m;
while ((m = re.exec(html)) !== null) inlineScripts.push(m[1]);
check(`提取到 ${inlineScripts.length} 个内联脚本（≥1）`, () => assert.ok(inlineScripts.length >= 1));
inlineScripts.forEach((code, i) => {
  check(`内联脚本 #${i + 1} 语法通过（${code.length} 字符）`, () => { new vm.Script(code, { filename: `inline-${i + 1}.js` }); });
});

// ---- 2) 加载已拆分的纯函数模块并单测 ----
console.log('邮件匹配纯函数单测');
// 阶段 3：这一块已拆成 src/mail/pure.js（140 行，10 个函数只调用彼此与内置方法，完全自洽）。
// 原先这里是手写 indexOf/slice 从 6892 行产物里抠两个标记之间的内容——标记名拼错、或有人
// 改动了那行注释，就会静默抠出空串，接着 new Function 里 10 个符号全成 undefined，
// 报错信息（"normalizeCompanySlug is not defined"）离真实原因（一个标记名）非常远。
const pureSrc = loadSrc.mailSrc;
check('邮件纯函数模块已按清单加载（不再靠标记文本定位）', () => {
  assert.deepStrictEqual(loadSrc.moduleFiles('mail'), ['mail/pure.js']);
  assert.ok(pureSrc.length > 500, `mail/pure.js 过短或未读到：${pureSrc.length}`);
});
const helpers = new Function(`${pureSrc}; return { normalizeCompanySlug, diceCoefficient, companyMatchScore, matchRecordsByCompany, filterMailSuggestions, unionIdList, unionMailState, describeDropReason, normalizeDropStats, mileNoteText };`)();

check('normalizeCompanySlug 剥离后缀 + 全角转半角 + 小写', () => {
  const { normalizeCompanySlug, companyMatchScore } = helpers;
  assert.strictEqual(normalizeCompanySlug('腾讯科技有限公司'), '腾讯'); // 末尾后缀循环剥离
  assert.strictEqual(normalizeCompanySlug('Ｔｅｎｃｅｎｔ'), 'tencent'); // 全角拉丁→半角小写
  assert.strictEqual(normalizeCompanySlug('北京字节跳动科技有限公司'), '北京字节跳动');
  assert.strictEqual(normalizeCompanySlug('腾讯科技（深圳）有限公司'), '腾讯科技深圳'); // 全角括号去除、城市中缀保留
  assert.ok(companyMatchScore('腾讯科技（深圳）有限公司', '腾讯') >= 0.6); // 仍能经「互相包含」命中
  assert.strictEqual(normalizeCompanySlug(''), '');
});

check('diceCoefficient 相同=1、无关≈0', () => {
  const { diceCoefficient } = helpers;
  assert.strictEqual(diceCoefficient('abc', 'abc'), 1);
  assert.ok(diceCoefficient('腾讯', '阿里巴巴') < 0.2);
  assert.strictEqual(diceCoefficient('', 'x'), 0);
});

check('matchRecordsByCompany 单一命中（后缀差异）', () => {
  const { matchRecordsByCompany } = helpers;
  const records = [
    { id: 'r1', company: '腾讯', position: '后端' },
    { id: 'r2', company: '阿里巴巴', position: '前端' }
  ];
  const hits = matchRecordsByCompany('腾讯科技（深圳）有限公司', '后端', records);
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].id, 'r1');
});

check('matchRecordsByCompany 多命中（同名不同岗位）', () => {
  const { matchRecordsByCompany } = helpers;
  const records = [
    { id: 'a', company: '字节跳动', position: '算法' },
    { id: 'b', company: '北京字节跳动科技有限公司', position: '客户端' }
  ];
  const hits = matchRecordsByCompany('字节跳动', '', records);
  assert.ok(hits.length >= 2, `期望多命中，实际 ${hits.length}`);
});

check('matchRecordsByCompany 可用机构/子公司名命中台账', () => {
  const { matchRecordsByCompany } = helpers;
  const records = [{ id: 'unit-1', company: '招商银行', orgUnit: '招银网络科技', position: '产品经理' }];
  const hits = matchRecordsByCompany('招银网络科技', '产品经理', records);
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].id, 'unit-1');
});

check('matchRecordsByCompany 0 命中', () => {
  const { matchRecordsByCompany } = helpers;
  const records = [{ id: 'x', company: '美团', position: '产品' }];
  assert.strictEqual(matchRecordsByCompany('特斯拉', '', records).length, 0);
  assert.strictEqual(matchRecordsByCompany('', '', records).length, 0);
});

check('filterMailSuggestions 过滤 applied/dismissed', () => {
  const { filterMailSuggestions } = helpers;
  const sugs = [{ id: 'uid-1' }, { id: 'uid-2' }, { id: 'uid-3' }];
  const out = filterMailSuggestions(sugs, ['uid-1'], ['uid-3']);
  assert.deepStrictEqual(out.map(s => s.id), ['uid-2']);
});

check('unionMailState 跨设备并集合并（去重、含远端项）', () => {
  const { unionMailState } = helpers;
  const local = { appliedIds: ['uid-1'], dismissedIds: ['uid-2', 'uid-3'] };
  const remote = { appliedIds: ['uid-1', 'uid-9'], dismissedIds: ['uid-4'] };
  const m = unionMailState(local, remote);
  assert.deepStrictEqual(m.appliedIds.sort(), ['uid-1', 'uid-9']);
  assert.deepStrictEqual(m.dismissedIds.sort(), ['uid-2', 'uid-3', 'uid-4']);
});
check('unionMailState 远端为 null（老 payload）时=本地不变', () => {
  const { unionMailState } = helpers;
  const local = { appliedIds: ['a'], dismissedIds: ['b'] };
  const m = unionMailState(local, null);
  assert.deepStrictEqual(m.appliedIds, ['a']);
  assert.deepStrictEqual(m.dismissedIds, ['b']);
});

// ===== v4.6.1：邮件丢弃诊断 =====
check('describeDropReason 六种 reason 都有中文标签，未知 reason 回退原文', () => {
  const { describeDropReason } = helpers;
  const expected = {
    'noise-from': '发件人是邮件系统 / 订阅地址',
    'noise-subject': '主题像营销或金融推销',
    'no-keyword': '主题与正文都没命中预筛关键词',
    'ai-not-recruit': 'AI 判定为非招聘邮件',
    'low-conf': 'AI 置信度低于阈值',
    'ai-error': 'AI 调用失败'
  };
  for (const reason of Object.keys(expected)) {
    assert.strictEqual(describeDropReason(reason), expected[reason]);
  }
  // 未知 reason 回退原文而不是吞掉：两端枚举漂移时用户至少能看到原始值，便于报障
  assert.strictEqual(describeDropReason('some-new-reason'), 'some-new-reason');
  assert.strictEqual(describeDropReason(''), '未知原因');
  assert.strictEqual(describeDropReason(null), '未知原因');
  assert.strictEqual(describeDropReason(undefined), '未知原因');
});
check('normalizeDropStats：老 Gist 文件无 lastDropped / 结构非法 / 全 0 → 返回 null（状态栏不显示该段）', () => {
  const { normalizeDropStats } = helpers;
  assert.strictEqual(normalizeDropStats(undefined), null, 'v4.6.0 及更早的 Gist 文件没有该字段');
  assert.strictEqual(normalizeDropStats(null), null);
  assert.strictEqual(normalizeDropStats('oops'), null);
  assert.strictEqual(normalizeDropStats({}), null, '空对象无 total 也无明细 → 不显示');
  assert.strictEqual(normalizeDropStats({ total: 0, recent: [] }), null, '本次一封没丢时显示「丢弃 0 封」只是噪声');
});
check('normalizeDropStats：total 缺失时退回分类求和，明细上限 20 条', () => {
  const { normalizeDropStats } = helpers;
  const s = normalizeDropStats({ noiseFrom: 2, noKeyword: 3, recent: [] });
  assert.strictEqual(s.total, 5, 'Action 没给 total 时用分类求和');
  assert.strictEqual(s.noiseFrom, 2);
  assert.strictEqual(s.aiNotRecruit, 0, '缺失的分类补 0，网页端读取不会得到 undefined');
  const many = { total: 30, recent: Array.from({ length: 30 }, (_, i) => ({ uid: i + 1, from: 'f', subject: 's', reason: 'no-keyword' })) };
  assert.strictEqual(normalizeDropStats(many).recent.length, 20, '明细条数与 Action 侧 DROP_RECENT_MAX 一致');
  // 非法值一律夹到 0，负数不得出现
  const bad = normalizeDropStats({ total: -5, noiseFrom: 'abc', recent: [null, { uid: 1 }] });
  assert.strictEqual(bad.total, 1, 'total 非法时退回明细条数');
  assert.strictEqual(bad.noiseFrom, 0);
  assert.strictEqual(bad.recent.length, 1, '明细里的 null 被滤掉');
});
check('mileNoteText：把历史数据里的「邮件·其它」换成 summary，其余原样保留', () => {
  const { mileNoteText } = helpers;
  // 实测痛点：已入库的 5 条建议 note 都是「邮件·其它」（滴滴/字节/光大/中信/蚂蚁），
  // 而它们的 summary 明明写着有用内容。这条兜底让历史数据不必重扫就立刻变好。
  assert.strictEqual(
    mileNoteText('邮件·其它', '简历成功投递滴滴校招，等待后续流程推进。'),
    '邮件·简历成功投递滴滴校招，等待后续流程推进。'
  );
  assert.strictEqual(mileNoteText('邮件·其他', 'summary 内容'), '邮件·summary 内容', '「其他」写法也要认');
  assert.strictEqual(mileNoteText('邮件 · 其它', 's'), '邮件·s', '分隔符两侧有空格也要认');
  // 有明确类型的原样保留（更短、时间线里易扫读）
  assert.strictEqual(mileNoteText('邮件·测评', '通知参加素质测评，截止9月20日'), '邮件·测评');
  assert.strictEqual(mileNoteText('邮件·面试邀请', '二面通知'), '邮件·面试邀请');
  // 「其它」但没有 summary → 保留原文，不能变成空串或半截「邮件·」
  assert.strictEqual(mileNoteText('邮件·其它', ''), '邮件·其它');
  assert.strictEqual(mileNoteText('邮件·其它', '   '), '邮件·其它');
  assert.strictEqual(mileNoteText('邮件·其它', null), '邮件·其它');
  // 用户自己写的备注绝不能被改写（只有精确匹配「邮件·其它」才兜底）
  assert.strictEqual(mileNoteText('电话面试，面试官是张工', 'x'), '电话面试，面试官是张工');
  assert.strictEqual(mileNoteText('', 'x'), '');
  assert.strictEqual(mileNoteText(null, null), '');
  // 长度上限与 Action 侧 milestoneNote 一致（48 字），否则台账时间线会被长文本挤坏
  assert.ok(mileNoteText('邮件·其它', 'a'.repeat(120)).length <= 48);
});
check('跨仓库契约：网页端 mileNoteText 与 Action 侧 milestoneNote 对同一输入给出相同结果', () => {
  // 两处各自实现同一套「其它→summary」规则：Action 管新数据，网页管历史数据兜底。
  // 若规则漂移（比如一边截 48 字一边截 60 字），同一条建议在新旧两版下显示会不一致。
  const ai = require('../services/mail-sync/src/ai');
  const cases = [
    ['其它', '简历成功投递滴滴校招，等待后续流程推进。'],
    ['其它', ''],
    ['测评', '通知参加素质测评，截止9月20日12:00'],
    ['面试邀请', '二面通知'],
    ['其它', 'x'.repeat(120)]
  ];
  for (const [emailType, summary] of cases) {
    const actionSide = ai.milestoneNote({ emailType, summary });
    // 网页端拿到的是旧版 Action 写的 note（即「邮件·<type>」），再叠加 summary 兜底
    const webSide = helpers.mileNoteText(`邮件·${emailType}`, summary);
    assert.strictEqual(webSide, actionSide, `emailType=${emailType} summary=${summary.slice(0, 12)}… 两端结果不一致`);
  }
});
check('跨仓库契约：网页端 DROP_REASON_LABELS 的 key 必须与 Action 侧 DROP_REASONS 的值逐一对应', () => {
  // 两端各自维护一份 reason 字面量：Action 写进 meta.lastDropped.recent[].reason，
  // 网页端据此显示中文标签。任一侧增删档位而另一侧没跟上，用户就会看到英文原文
  // （describeDropReason 回退），因此这里把契约钉死。
  const actionConfig = require('../services/mail-sync/src/config');
  const actionReasons = Object.values(actionConfig.DROP_REASONS).sort();
  // 从 index.html 的纯函数块里取出 DROP_REASON_LABELS 的 key
  const block = pureSrc;
  const start = block.indexOf('const DROP_REASON_LABELS = {');
  assert.ok(start > -1, '未在 index.html 找到 DROP_REASON_LABELS');
  const end = block.indexOf('};', start);
  const literal = block.slice(start + 'const DROP_REASON_LABELS = '.length, end + 1);
  const webReasons = Object.keys(new Function(`return ${literal};`)()).sort();
  assert.deepStrictEqual(webReasons, actionReasons, '两端 reason 枚举必须完全一致');
});
check('跨仓库契约：网页端 MAIL_CFG_DEFAULTS 的键必须与 Action applyMailConfigOverrides 覆盖的键一致', () => {
  // mail-config.json 是「网页写、Action 读」的单向契约，两端各维护一份字段清单。
  // 任一侧加了字段而另一侧没跟上，失效是**静默**的：网页保存成功、Action 也照跑，
  // 只是那个字段永远不起作用（v0.4.0 加 promptOverride 时两端都得改，正是这个风险）。
  const cfgSrc = fs.readFileSync(path.join(__dirname, '../services/mail-sync/src/config.js'), 'utf8');
  const fnSrc = extractFunction(cfgSrc, 'applyMailConfigOverrides');
  assert.ok(fnSrc, '未在 src/config.js 找到 applyMailConfigOverrides');
  const body = fnSrc.slice(fnSrc.indexOf('return Object.freeze({'));
  assert.ok(body.length > 100, '未定位到 applyMailConfigOverrides 的返回对象');
  // 只取返回对象里的顶层键（4 空格缩进）；`...cfg` 展开与注释行都不会被这个正则命中
  const actionKeys = [...body.matchAll(/^\s{4}(\w+):/gm)].map(m => m[1]).sort();
  const defaultsLine = html.split('\n').find(l => l.includes('const MAIL_CFG_DEFAULTS ='));
  assert.ok(defaultsLine, '未在 index.html 找到 MAIL_CFG_DEFAULTS');
  const webKeys = Object.keys(new Function(`return ${/\{.*\}/.exec(defaultsLine)[0]};`)()).sort();
  assert.ok(actionKeys.length >= 8, `Action 侧应至少覆盖 8 个字段，实际 ${actionKeys.length}（正则可能失配）`);
  assert.deepStrictEqual(webKeys, actionKeys, '两端 mail-config.json 字段清单必须完全一致');
  // 逐个确认关键项都在（防止两边同时漏掉某项而断言仍然通过）
  for (const key of ['keywords', 'minConfidence', 'sinceDays', 'maxPerRun', 'enabled', 'minIntervalHours', 'promptExtra', 'promptOverride']) {
    assert.ok(webKeys.includes(key), `网页端 MAIL_CFG_DEFAULTS 缺 ${key}`);
    assert.ok(actionKeys.includes(key), `Action applyMailConfigOverrides 缺 ${key}`);
  }
});
check('unionIdList 去重且 cap 上限', () => {
  const { unionIdList } = helpers;
  assert.deepStrictEqual(unionIdList(['x', 'y'], ['y', 'z']), ['x', 'y', 'z']);
  const big = unionIdList(Array.from({ length: 600 }, (_, i) => `id${i}`), [], 500);
  assert.strictEqual(big.length, 500);
});

// ---- 3) v4.4.0：CORE 纯函数块 + normalizeRecord 新字段透传 ----
// 依赖函数（parseLocal / localDateInput / isActive / normalizeRecord …）不在标记块内，
// 这里按函数名从 index.html 现场抽取（花括号配平），避免在测试里复制一份实现而产生漂移。
function extractFunction(src, name) {
  const marker = `function ${name}(`;
  let start = src.indexOf(marker);
  if (start === -1) return '';
  // 带上 async 前缀，避免抽出异步函数时 await 变成语法错误
  if (src.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  // 必须先配平参数列表的圆括号再找函数体的 '{'：默认参数写成 `options = {}` 时，
  // 直接 indexOf('{') 会命中默认值里的 '{'，配平后只返回 56 字符的签名（踩过这个坑）。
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
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) return src.slice(start, i + 1); }
  }
  return '';
}
// extractBlock 已删除：CORE_PURE 拆成 src/core/ 多个文件后，本文件不再需要从产物里
// 按标记抠块（web-runtime.js 还在用它抽洞察段与台账段，那两处本轮不动）。

console.log('v4.4.0 核心纯函数单测（截止日 / 日程事件 / ICS / 公司分组 / 漏斗 / 停留 / 卡点 / 查重）');
const coreSrc = loadSrc.coreSrc;
check('CORE 纯函数模块已按清单加载（11 个文件）', () => {
  assert.strictEqual(loadSrc.moduleFiles('core').length, 11, 'src/core/ 应为 11 个文件（v4.37.0 加入 Offer 评分）');
  assert.ok(coreSrc.length > 500, `CORE 块过短或未读到：${coreSrc.length}`);
});

const CORE_DEP_NAMES = ['stageOrder', 'parseLocal', 'localDateInput', 'localDateTimeInput', 'formatDate', 'formatDateTime', 'isActive', 'cryptoId', 'sanitizeTimeline', 'deriveStage', 'normalizeRecord', 'escapeHtml', 'sanitizeEvents', 'migrateLegacyEvents'];
const coreDeps = CORE_DEP_NAMES.map(name => extractFunction(html, name));
check('CORE 依赖函数全部从 index.html 抽取到（无复制实现，避免漂移）', () => {
  const missing = CORE_DEP_NAMES.filter((name, idx) => !coreDeps[idx]);
  assert.deepStrictEqual(missing, []);
});

// 顶层常量也现场抽取，不在测试里复制字面量：否则枚举漂移（如企业性质加减档位）后测试仍然「绿」。
function extractConstLine(src, name) {
  const line = src.split('\n').find(l => l.includes(`const ${name} =`));
  return line ? line.trim() : '';
}
// v4.20.0 邮件关联助手 + v4.22.0 邮件归档：不参与 core 计算，但要和 core 在同一沙箱里做行为断言
//（normalizeRecord 也要用 sanitizeMailRefs，所以这几个必须一起注入）。
const MAIL_REF_FN_NAMES = ['sanitizeMailRef', 'sanitizeMailRefs', 'linkMailToRecord', 'unionMailRefs',
  'sanitizeMailArchiveEntry', 'sanitizeMailArchive', 'unionMailArchive', 'pruneMailArchive', 'referencedMailIds',
  'archiveSuggestionMail', 'backfillMailArchive',
  // v4.26.0：归档条目的 links 白名单 + 体积预算要算链接（sanitizeMailArchiveEntry / prune 都用它）
  'sanitizeMailLinks', 'mailArchiveEntrySize'];
const mailRefFns = MAIL_REF_FN_NAMES.map(name => extractFunction(html, name));
check('邮件关联助手全部从 index.html 抽取到', () => {
  assert.deepStrictEqual(MAIL_REF_FN_NAMES.filter((name, idx) => !mailRefFns[idx]), []);
});

const CORE_CONST_NAMES = ['STAGE_PRESETS', 'COMPANY_TYPES', 'COMPANY_TYPE_UNSET', 'COMPANY_TYPE_ALIASES',
  // v4.19.0 关键时间类型（events[] 用）：core 的 dates/insights/ics 都读它们
  'TIME_EVENT_TYPES', 'TIME_EVENT_DEADLINE', 'timeEventKind', 'normalizeTimeEventType',
  // v4.22.0 归档体积预算：pruneMailArchive 读它
  'MAIL_ARCHIVE_MAX_CHARS',
  // v4.26.0 归档里每条邮件最多留几个链接
  'MAIL_LINK_MAX'];
const coreConsts = CORE_CONST_NAMES.map(name => extractConstLine(html, name));
check('CORE 依赖的顶层常量全部从 index.html 抽取到', () => {
  const missing = CORE_CONST_NAMES.filter((name, idx) => !coreConsts[idx]);
  assert.deepStrictEqual(missing, []);
});

// v4.9.0：跨端常量与归一化实现移入仓库根 shared/，index.html 里只剩**转发别名**
// （块外的 `const STAGE_PRESETS = AJA.STAGE_PRESETS;`，与 CORE 块内的
// `const companyGroupKey = AJA.companyGroupKey;` 等四个）。沙箱必须注入真实的 AJA，
// 否则这些行会因 AJA 未定义直接抛错。
// ⚠️ 注入之后**防护强度不得降级**：extractConstLine 原本的价值是「抓 index.html 里真实生效的
// 字面量」，现在字面量没了，就必须另有断言盯着"那几行只能是转发"——见下面的别名守卫。
// 少了它，谁把 index.html 改回字面量并写错一个值，测试依然全绿（那正是本机制原本要防的事）。
const AJA_SHARED = Object.assign({},
  require(path.resolve(__dirname, '../shared/seasons.js')),
  require(path.resolve(__dirname, '../shared/stages.js')),
  require(path.resolve(__dirname, '../shared/company-types.js')),
  require(path.resolve(__dirname, '../shared/company-key.js')),
  require(path.resolve(__dirname, '../shared/default-resume.js'))
);

// 别名守卫：index.html 里这些行只能是 `= AJA.X`，不得是数组/对象字面量或实现体。
// 用正则而不是求值比对——求值比对会因为"沙箱里的 AJA 就来自 shared"而恒真（自己比自己）。
const ALIAS_ONLY = {
  STAGE_PRESETS: /^const STAGE_PRESETS = AJA\.STAGE_PRESETS;$/,
  COMPANY_TYPES: /^const COMPANY_TYPES = AJA\.COMPANY_TYPES;$/,
  COMPANY_TYPE_UNSET: /^const COMPANY_TYPE_UNSET = AJA\.COMPANY_TYPE_UNSET;$/,
  COMPANY_TYPE_ALIASES: /^const COMPANY_TYPE_ALIASES = AJA\.COMPANY_TYPE_ALIASES;$/,
  // v4.19.0 关键时间类型：同样只能转发，不得在网页端再写一份枚举字面量
  TIME_EVENT_TYPES: /^const TIME_EVENT_TYPES = AJA\.TIME_EVENT_TYPES;$/,
  TIME_EVENT_DEADLINE: /^const TIME_EVENT_DEADLINE = AJA\.TIME_EVENT_DEADLINE;$/,
  timeEventKind: /^const timeEventKind = AJA\.timeEventKind;$/,
  normalizeTimeEventType: /^const normalizeTimeEventType = AJA\.normalizeTimeEventType;$/,
  DEFAULT_RESUME: /^const DEFAULT_RESUME = AJA\.DEFAULT_RESUME;$/,
  companyGroupKey: /^const companyGroupKey = AJA\.companyGroupKey;$/,
  sameCompanyGroup: /^const sameCompanyGroup = AJA\.sameCompanyGroup;$/,
  normalizePositionSlug: /^const normalizePositionSlug = AJA\.normalizePositionSlug;$/,
  loosePositionSlug: /^const loosePositionSlug = AJA\.loosePositionSlug;$/
};
check('别名守卫：index.html 的九个跨端符号只能是 shared 的转发，不得再出现第二份字面量/实现', () => {
  for (const [name, re] of Object.entries(ALIAS_ONLY)) {
    const line = html.split('\n').find(l => l.includes(`const ${name} =`));
    assert.ok(line, `index.html 里找不到 ${name} 的声明行`);
    assert.ok(re.test(line.trim()),
      `${name} 不是 shared 的转发别名（可能又出现了第二份字面量或实现体）：\n      ${line.trim()}`);
  }
  // 反向兜底：整份 index.html 里不该再有这些字面量/实现体
  assert.ok(!/const STAGE_PRESETS = \[/.test(html), 'index.html 又出现了阶段字面量');
  assert.ok(!/const COMPANY_TYPES = \[/.test(html), 'index.html 又出现了企业性质字面量');
  assert.ok(!/const COMPANY_TYPE_ALIASES = \{/.test(html), 'index.html 又出现了企业性质别名表字面量');
  assert.ok(!/const LEGAL_SUFFIX_RE = \//.test(html), 'index.html 又出现了法人后缀正则副本');
  assert.ok(!/function companyGroupKey\(/.test(html), 'index.html 又出现了 companyGroupKey 的实现体');
  assert.ok(!/function sameCompanyGroup\(/.test(html), 'index.html 又出现了 sameCompanyGroup 的实现体');
  assert.ok(!/function normalizePositionSlug\(/.test(html), 'index.html 又出现了 normalizePositionSlug 的实现体');
  assert.ok(!/function loosePositionSlug\(/.test(html), 'index.html 又出现了 loosePositionSlug 的实现体');
  assert.ok(!/const DEFAULT_RESUME = \{/.test(html), 'index.html 又出现了默认简历字面量');
});

const core = new Function(
  'self', 'AJA',
  `${coreConsts.join('\n   ')}
   ${pureSrc}
   ${coreDeps.join('\n')}
   ${mailRefFns.join('\n')}
   ${coreSrc}
   return {
     parseDay, daysUntil, deadlineInfo, collectScheduleEvents, icsEscape, buildIcs, foldIcsLine, utf8Octets,
     companyGroupKey, sameCompanyGroup, groupRecordsByCompany, companyGroupIndex, companyColor, positionWithUnit, computeFunnel, computeStageDwell,
     computeDailyApplications, sparklinePath, findStalled, findUpcomingDeadlines, collectAlerts,
     nextTimeEvent, nearestDeadlineEvent, isEventPast, isEventSettled,
     buildMonthGrid, collectCalendarEvents, aggregateCalendarItems, collectCalendarExportEvents,
     sanitizeMailRef, sanitizeMailRefs, linkMailToRecord, unionMailRefs, mailIdOf,
     sanitizeMailArchive, unionMailArchive, pruneMailArchive, referencedMailIds, archiveSuggestionMail, backfillMailArchive,
     sanitizeMailArchiveEntry, sanitizeMailLinks, mailArchiveEntrySize,
     MAIL_ARCHIVE_MAX_CHARS, MAIL_LINK_MAX,
     linkifyText, trimLinkTail,
     normalizeCityKey, cityKeysOf, computeCityStats, computeCompanyTypeStats, tipContentFor,
     normalizePositionSlug, loosePositionSlug, findDuplicateRecord, normalizeRecord,
     normalizeOffer, normalizeOfferRules, getOfferRecords, computeOfferScore, computeOfferSalaryValue, sortOfferRecords
   };`
)(globalThis, AJA_SHARED);

check('Offer 数据归一化与旧阶段兼容', () => {
  const pending = core.normalizeOffer(null, true);
  assert.strictEqual(pending.status, 'pending');
  assert.strictEqual(core.normalizeOffer(null, false), null);
  const record = core.normalizeRecord({ id: 'offer-old', company: '甲', position: '产品', stage: 'Offer', applicationDate: '2026-01-01' });
  assert.strictEqual(record.offer.status, 'pending');
});
check('Offer 三种薪资方式与月薪估算', () => {
  assert.strictEqual(core.computeOfferSalaryValue({ compensation: { mode: 'monthly', monthlySalary: '25000', salaryMonths: '16' } }), 400000);
  assert.strictEqual(core.computeOfferSalaryValue({ compensation: { mode: 'total', totalPackage: '380000' } }), 380000);
  assert.strictEqual(core.computeOfferSalaryValue({ compensation: { mode: 'confidential' } }), null);
});
check('Offer 评分按已评分权重归一化且限制 1～10', () => {
  const rules = { criteria: [{ id: 'a', label: 'A', weight: 1, enabled: true }, { id: 'b', label: 'B', weight: 3, enabled: true }] };
  const result = core.computeOfferScore({ ratings: { a: 10, b: 6, c: 99 } }, rules);
  assert.strictEqual(result.rated, 2);
  assert.strictEqual(result.total, 2);
  assert.strictEqual(result.score, 7);
  assert.strictEqual(core.computeOfferScore({ ratings: { a: 11 } }, rules).score, null);
});
check('Offer 记录来源包含历史 Offer，且默认排序把已拒绝放最后', () => {
  const records = [{ id: '1', stage: '已结束', offer: { status: 'rejected', ratings: { a: 9 } } }, { id: '2', stage: 'Offer', offer: { status: 'pending', ratings: { a: 6 } } }];
  const rules = { criteria: [{ id: 'a', label: 'A', weight: 1, enabled: true }] };
  assert.strictEqual(core.getOfferRecords(records).length, 2);
  assert.deepStrictEqual(core.sortOfferRecords(records, 'score', rules).map(item => item.id), ['2', '1']);
});

// 注入的 AJA 必须真的被用上了：core 里的这四个符号应与 shared 的实现是同一引用。
// 这条断言把「沙箱注入了 AJA」与「index.html 的别名确实转发」两件事绑在一起验证，
// 缺任何一边都会红——比只看文本正则强。
check('CORE 沙箱里的归一化函数与 shared 是同一引用（转发链路真的通了）', () => {
  assert.strictEqual(core.companyGroupKey, AJA_SHARED.companyGroupKey);
  assert.strictEqual(core.sameCompanyGroup, AJA_SHARED.sameCompanyGroup);
  assert.strictEqual(core.normalizePositionSlug, AJA_SHARED.normalizePositionSlug);
  assert.strictEqual(core.loosePositionSlug, AJA_SHARED.loosePositionSlug);
});

const DAY = 86400000;
function dayOffset(n, base = new Date('2026-09-06T12:00:00')) {
  const d = new Date(base.getTime() + n * DAY);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const NOW = new Date('2026-09-06T12:00:00');
// v4.19.0：关键时间事件。类型枚举取自 shared，测试里不复制字面量，
// 否则将来改类型名（比如「笔试测评」→「笔试」）会出现测试与实现各说各话。
// v4.24.0：allDay **不再由类型决定**，改由 at 是否带时刻推导——与 sanitizeEvents /
// joinEventAt 的口径一致。这里刻意手写同一条推导规则（而不是再调 shared 的某个函数），
// 因为网页端与 Action 端都各自实现了一次，测试跟着其中最朴素的那份写，才有对照价值。
const DL = AJA_SHARED.TIME_EVENT_DEADLINE;
function evt(type, at, id) {
  return { id: id || `ev-${type}-${at}`, type, at, allDay: !String(at).includes('T') };
}

check('parseDay 把 date-only 当本地午夜（避开 new Date(YYYY-MM-DD) 的 UTC 陷阱）', () => {
  const d = core.parseDay('2026-09-10');
  assert.strictEqual(d.getHours(), 0);
  assert.strictEqual(d.getMinutes(), 0);
  assert.strictEqual(core.parseDay(''), null);
  assert.strictEqual(core.parseDay('不是日期'), null);
});

check('daysUntil 按日历日取整', () => {
  assert.strictEqual(core.daysUntil(new Date('2026-09-09T23:30:00'), NOW), 3);
  assert.strictEqual(core.daysUntil(new Date('2026-09-06T01:00:00'), NOW), 0);
  assert.strictEqual(core.daysUntil(new Date('2026-09-04T01:00:00'), NOW), -2);
});

check('deadlineInfo 分级：>3天正常 / ≤3天 warn / 今天与逾期 danger', () => {
  assert.strictEqual(core.deadlineInfo(dayOffset(10), NOW).level, '');
  assert.strictEqual(core.deadlineInfo(dayOffset(3), NOW).level, 'warn');
  assert.strictEqual(core.deadlineInfo(dayOffset(0), NOW).level, 'danger');
  assert.strictEqual(core.deadlineInfo(dayOffset(-2), NOW).level, 'danger');
  assert.ok(core.deadlineInfo(dayOffset(-2), NOW).text.includes('已过期 2 天'));
  assert.strictEqual(core.deadlineInfo('', NOW), null);
});

check('deadlineInfo 带时刻：24 小时内按小时播报（v4.24.0）', () => {
  // 失效时刻本身就是要赶的那一点。若「今天 18:00 截止」在 17:00 仍只显示「截止 · 今天」，
  // 用户看不出只剩一小时——而这类"链接 X 点失效"的截止，错过就是错过。
  const t = core.deadlineInfo('2026-09-06T18:00', NOW); // NOW = 2026-09-06 12:00
  assert.strictEqual(t.days, 0);
  assert.strictEqual(t.level, 'danger', '当天到期仍是 danger（与只给日期的口径一致）');
  assert.ok(t.text.includes('18:00'), `同一天要带上具体时刻，实际：${t.text}`);
  // 次日 06:00 → 只剩 18 小时 → warn + 小时级文案
  const soon = core.deadlineInfo('2026-09-07T06:00', NOW);
  assert.strictEqual(soon.level, 'warn');
  assert.ok(soon.text.includes('还剩 18 小时'), `24 小时内应给小时数，实际：${soon.text}`);
  // 已过 3 小时（带时刻才知道）→ danger，且给小时而不是"已过期 0 天"
  const past = core.deadlineInfo('2026-09-06T09:00', NOW);
  assert.strictEqual(past.level, 'danger');
  assert.ok(past.text.includes('已过期 3 小时'), `刚过不久应给小时，实际：${past.text}`);
  // 超过 24 小时仍回到"天"的粒度：4 天前不该显示"96 小时"
  assert.ok(core.deadlineInfo(dayOffset(-4, NOW) + 'T09:00', NOW).text.includes('已过期 4 天'));
  // 3 天后的定时截止：>24h 走天数分支，与只给日期的输出保持一致
  assert.ok(core.deadlineInfo(dayOffset(3, NOW) + 'T18:00', NOW).text.includes('还剩 3 天'));
  // 只给日期的路径必须与 v4.21.0 逐字一致（存量数据最多的形态）
  assert.strictEqual(core.deadlineInfo(dayOffset(0), NOW).text, '截止 · 今天');
  assert.strictEqual(core.deadlineInfo(dayOffset(2), NOW).text, '截止 · 还剩 2 天');
});

check('collectScheduleEvents：定时截止与全天截止各自按自己的口径判定逾期（v4.24.0）', () => {
  // NOW = 2026-09-06 12:00。三条截止：
  //   d1 = 今天 09:00（已过 3 小时）→ 定时口径：逾期
  //   d2 = 今天 18:00（还没到）    → 定时口径：不算逾期
  //   d3 = 今天（只有日期）        → 全天口径：今天一整天都不算逾期（v4.21.0 的修正）
  // 旧代码把三条都写死成全天，于是 d1 要到明天才会被标逾期——当天上午就该催的事，白等一天。
  const recs = [
    { id: 'a', company: 'A', position: 'p', stage: '笔试', events: [evt(DL, '2026-09-06T09:00')] },
    { id: 'b', company: 'B', position: 'p', stage: '笔试', events: [evt(DL, '2026-09-06T18:00')] },
    { id: 'c', company: 'C', position: 'p', stage: '笔试', events: [evt(DL, '2026-09-06')] }
  ];
  const events = core.collectScheduleEvents(recs, NOW, 6);
  const byId = id => events.find(e => e.record.id === id);
  assert.strictEqual(byId('a').overdue, true, '今天 09:00 的定时截止在 12:00 已逾期');
  assert.strictEqual(byId('a').allDay, false);
  assert.strictEqual(byId('b').overdue, false, '今天 18:00 的定时截止还没到');
  assert.strictEqual(byId('b').allDay, false);
  assert.strictEqual(byId('c').overdue, false, '只给日期的截止当天不算逾期（日历日口径）');
  assert.strictEqual(byId('c').allDay, true);
  assert.strictEqual(events[0].record.id, 'a', '逾期的定时截止要置顶');
  // 非截止的全天事件（宣讲会）不该因为"当天零点已过"被判成逾期
  const allDayStart = core.collectScheduleEvents(
    [{ id: 'd', company: 'D', position: 'p', stage: '已投递', events: [evt('其他', '2026-09-06')] }], NOW, 6);
  assert.strictEqual(allDayStart[0].overdue, false, '全天「其他」事件当天不算逾期');
  assert.strictEqual(allDayStart[0].allDay, true);
});

check('collectScheduleEvents 逾期置顶 + 已结束不计截止 + limit 生效', () => {
  const recs = [
    { id: 'a', company: 'A', position: 'p', stage: '一面', events: [evt('面试', '2026-09-20T10:00')] },
    { id: 'b', company: 'B', position: 'p', stage: '已投递', events: [evt(DL, dayOffset(-1, NOW))] },
    { id: 'c', company: 'C', position: 'p', stage: '已结束', events: [evt(DL, dayOffset(2, NOW))] },
    { id: 'd', company: 'D', position: 'p', stage: 'Offer', events: [evt(DL, dayOffset(2, NOW))] }
  ];
  const events = core.collectScheduleEvents(recs, NOW, 6);
  assert.strictEqual(events[0].record.id, 'b', '逾期项应置顶');
  assert.strictEqual(events[0].overdue, true);
  assert.ok(!events.some(e => e.record.id === 'c' || e.record.id === 'd'), '已结束/Offer 的截止不应出现');
  assert.strictEqual(core.collectScheduleEvents(recs, NOW, 1).length, 1);
  // 类型随事件带出（v4.19.0：不再只有 schedule / deadline 两种，面试与截止能分开）
  assert.strictEqual(events.find(e => e.record.id === 'a').type, '面试');
  assert.strictEqual(events.find(e => e.record.id === 'b').type, DL);
});

check('buildIcs 结构、CRLF、UID 与文本转义', () => {
  const events = core.collectCalendarExportEvents([
    { id: 'r1', company: '腾讯,深圳', position: '后端;基础平台', stage: '一面', nextAction: '不应导出行动', events: [evt('面试', '2026-09-20T10:00', 'ev1')], recentSchedule: '线上一面\n腾讯会议', applicationUrl: 'https://x.example/a' }
  ], { mode: 'all', now: NOW });
  const ics = core.buildIcs(events);
  assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'));
  assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
  assert.ok(ics.includes('\r\n'), '必须用 CRLF');
  // UID 用事件 id 而不是类型：同一记录可以有两个「面试」，用类型做后缀会撞 UID
  assert.ok(ics.includes('UID:r1-ev1@autumn-recruitment-tracker'));
  assert.ok(ics.includes('DTSTART:20260920T100000'), '浮动本地时间');
  assert.ok(/DTSTAMP:\d{8}T\d{6}Z/.test(ics), 'DTSTAMP 必须是 UTC');
  assert.ok(ics.includes('腾讯\\,深圳'), '逗号需转义');
  assert.ok(ics.includes('后端\\;基础平台'), '分号需转义');
  assert.ok(ics.includes('线上一面\\n腾讯会议'), '换行需转义成 \\n');
  assert.ok(ics.includes('岗位：后端\\;基础平台'));
  assert.ok(ics.includes('城市：'));
  assert.ok(!ics.includes('URL:') && !ics.includes('https://x.example/a'), 'ICS 不导出投递网址');
  assert.ok(!ics.includes('下一步') && !ics.includes('不应导出行动'), 'ICS 不导出下一步行动');
});

check('buildIcs：状态显示在标题和描述，终态类型优先于完成和逾期', () => {
  const events = [
    { ...core.collectCalendarExportEvents([{ id: 'done', company: 'A', stage: '一面', events: [evt('面试', '2026-09-01T10:00')] , timeline: [{ stage: '一面', at: '2026-09-01', done: true }] }], { mode: 'all', now: NOW })[0] },
    { type: '面试', at: NOW, allDay: false, event: { id: 'wd', at: '2026-09-01T10:00' }, record: { id: 'wd', company: 'B' }, outcome: 'withdrawn', terminal: true, settled: true, overdue: true },
    { type: '面试', at: NOW, allDay: false, event: { id: 'rej', at: '2026-09-01T10:00' }, record: { id: 'rej', company: 'C' }, outcome: 'rejected', terminal: true, settled: true }
  ];
  const ics = core.buildIcs(events);
  assert.ok(ics.includes('[已完成] A · 面试'));
  assert.ok(ics.includes('[已放弃] B · 面试'));
  assert.ok(ics.includes('[被拒] C · 面试'));
  assert.ok(ics.includes('日程状态：已放弃'));
});

// ---- RFC 5545 严格校验器：结构 + 75 octets 折行 + 展开还原 ----
// 展开规则（§3.1）：CRLF 后紧跟的单个空白是折叠标记，去掉即还原逻辑行。
function unfoldIcs(ics) {
  return ics.replace(/\r\n[ \t]/g, '').split('\r\n').filter(l => l !== '');
}
function validateIcs(ics) {
  const problems = [];
  if (!ics.endsWith('\r\n')) problems.push('未以 CRLF 结尾');
  if (/[\n\r]/.test(ics.replace(/\r\n/g, ''))) problems.push('存在裸 LF 或 CR（必须全部是 CRLF）');
  const physical = ics.split('\r\n').filter(l => l !== '');
  for (const line of physical) {
    const octets = Buffer.byteLength(line, 'utf8');
    if (octets > 75) problems.push(`行超过 75 octets（${octets}）：${line.slice(0, 30)}…`);
  }
  // 续行必须以单个空白开头
  for (let i = 1; i < physical.length; i += 1) {
    const isContinuation = Buffer.byteLength(physical[i - 1], 'utf8') > 60 && /^[ \t]/.test(physical[i]);
    if (isContinuation && !/^[ \t]/.test(physical[i])) problems.push(`第 ${i + 1} 行应为折叠续行但缺前导空白`);
  }
  const logical = unfoldIcs(ics);
  const count = (re) => logical.filter(l => re.test(l)).length;
  if (count(/^VERSION:2\.0$/) !== 1) problems.push('VERSION:2.0 缺失或非唯一');
  if (count(/^PRODID:/) !== 1) problems.push('PRODID 缺失或非唯一');
  if (count(/^BEGIN:VCALENDAR$/) !== 1 || count(/^END:VCALENDAR$/) !== 1) problems.push('VCALENDAR BEGIN/END 不配对');
  if (count(/^BEGIN:VEVENT$/) !== count(/^END:VEVENT$/)) problems.push('VEVENT BEGIN/END 不配对');
  if (count(/^UID:/) !== count(/^BEGIN:VEVENT$/)) problems.push('每个 VEVENT 必须有且仅有一个 UID');
  if (count(/^DTSTAMP:/) !== count(/^BEGIN:VEVENT$/)) problems.push('每个 VEVENT 必须有 DTSTAMP');
  if (count(/^DTSTART/) !== count(/^BEGIN:VEVENT$/)) problems.push('每个 VEVENT 必须有 DTSTART');
  const uids = logical.filter(l => l.startsWith('UID:')).map(l => l.slice(4));
  if (new Set(uids).size !== uids.length) problems.push('UID 重复（日历会当成同一事件更新）');
  return { problems, logical, events: count(/^BEGIN:VEVENT$/) };
}

check('buildIcs 通过严格 RFC 5545 校验（长中文描述按 UTF-8 字节折叠，可无损展开还原）', () => {
  const longChinese = '梳理项目经历，准备三分钟自我介绍；提前测试摄像头、麦克风与网络，备好作品集与岗位 JD 的关键要求逐条对照，并复习上一轮面试官提到的系统设计题目';
  const events = core.collectCalendarExportEvents([
    { id: 'cjk1', company: '星海科技', position: longChinese, city: '上海', stage: '一面', events: [evt('面试', '2026-09-20T10:00')], recentSchedule: '线上一面（腾讯会议）', nextAction: longChinese, applicationUrl: 'https://secret.example' },
    { id: 'cjk2', company: '山岚智能', position: '算法工程师', city: '北京', stage: '笔试', events: [evt(DL, '2026-09-25')], nextAction: '', applicationUrl: '' }
  ], { mode: 'all', now: NOW });
  const ics = core.buildIcs(events);
  const { problems, logical, events: n } = validateIcs(ics);
  assert.deepStrictEqual(problems, [], `RFC 5545 校验失败：${problems.join('；')}`);
  assert.strictEqual(n, 2);
  // 展开还原：折叠只是物理换行，逻辑值必须与原始内容逐字一致（含转义后的中文与标点）
  const desc = logical.find(l => l.startsWith('DESCRIPTION:') && l.includes('星海科技') === false && l.includes('梳理项目经历'));
  assert.ok(desc, '应能找到含长中文的 DESCRIPTION');
  assert.ok(desc.includes(core.icsEscape(longChinese)), '展开后必须无损还原长中文岗位内容');
  assert.ok(!ics.includes('secret.example') && !ics.includes('下一步'), '长文本导出仍不泄露链接和下一步行动');
  assert.ok(!/\r|\n/.test(desc), '逻辑行内不得再有真实换行');
});

check('foldIcsLine 按字节预算折叠且不拆多字节字符', () => {
  const ascii = 'X'.repeat(200);
  const foldedAscii = core.foldIcsLine(ascii);
  assert.ok(foldedAscii.split('\r\n').every(l => Buffer.byteLength(l, 'utf8') <= 75));
  assert.strictEqual(foldedAscii.replace(/\r\n /g, ''), ascii, 'ASCII 展开无损');
  const cjk = '面'.repeat(120); // 每字 3 字节 = 360 octets
  const foldedCjk = core.foldIcsLine(cjk);
  assert.ok(foldedCjk.split('\r\n').every(l => Buffer.byteLength(l, 'utf8') <= 75), '每行不超过 75 octets');
  assert.strictEqual(foldedCjk.replace(/\r\n /g, ''), cjk, '中文展开无损（未在多字节字符中间断开）');
  const emoji = '🎯'.repeat(60); // 代理对，每字 4 字节
  const foldedEmoji = core.foldIcsLine(emoji);
  assert.ok(foldedEmoji.split('\r\n').every(l => Buffer.byteLength(l, 'utf8') <= 75));
  assert.strictEqual(foldedEmoji.replace(/\r\n /g, ''), emoji, '代理对不被拆开');
  assert.strictEqual(core.utf8Octets('面'), 3);
  assert.strictEqual(core.utf8Octets('🎯'), 4);
  assert.strictEqual(core.utf8Octets('abc'), 3);
  assert.strictEqual(core.foldIcsLine('SHORT:1'), 'SHORT:1', '短行原样返回');
});

check('buildIcs 全天截止用 VALUE=DATE', () => {
  const events = core.collectScheduleEvents([
    { id: 'r2', company: 'A', position: 'p', stage: '已投递', events: [evt(DL, '2026-09-20')] }
  ], NOW, 10);
  const ics = core.buildIcs(events);
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20260920'));
  assert.ok(ics.includes('DTEND;VALUE=DATE:20260921'), '全天事件 DTEND 为次日（RFC 排他）');
});

check('companyGroupKey + groupRecordsByCompany 把「腾讯」与「腾讯科技有限公司」归为一家', () => {
  const groups = core.groupRecordsByCompany([
    { id: '1', company: '腾讯', position: '后端' },
    { id: '2', company: '腾讯科技有限公司', position: '前端' },
    { id: '3', company: '阿里巴巴', position: '算法' }
  ]);
  assert.strictEqual(groups.length, 2);
  assert.strictEqual(groups[0].records.length, 2, '多岗位公司排前');
  assert.strictEqual(groups[0].label, '腾讯');
  assert.strictEqual(groups[0].key, '腾讯', '规范键取成员里最短的那个');
});

check('companyGroupKey 只剥法人形式后缀，保留行业词（查重与展示共用这一套键）', () => {
  assert.strictEqual(core.companyGroupKey({ company: '腾讯科技（深圳）有限公司' }), '腾讯科技深圳');
  assert.strictEqual(core.companyGroupKey({ company: '星海科技' }), '星海科技', '行业词「科技」不能被剥掉');
  assert.strictEqual(core.companyGroupKey({ company: '某集团股份有限公司' }), '某');
  assert.strictEqual(core.companyGroupKey({ company: 'Ｔｅｎｃｅｎｔ　Ｌｔｄ' }), 'tencent', '全角转半角 + 大小写归一 + 剥 Ltd');
  assert.strictEqual(core.companyGroupKey({ company: '' }), '');
});

check('sameCompanyGroup：与 groupRecordsByCompany 的聚类语义完全一致（相等或互相包含）', () => {
  assert.strictEqual(core.sameCompanyGroup('腾讯', '腾讯'), true);
  assert.strictEqual(core.sameCompanyGroup('腾讯', '腾讯科技'), true, '互相包含 → 同一家（简称与全称）');
  assert.strictEqual(core.sameCompanyGroup('字节', '字节跳动'), true);
  assert.strictEqual(core.sameCompanyGroup('星海科技', '星海互娱'), false, '两家不同公司不得合并');
  assert.strictEqual(core.sameCompanyGroup('小米科技', '小米智能'), false);
  assert.strictEqual(core.sameCompanyGroup('', '腾讯'), false);
  assert.strictEqual(core.sameCompanyGroup('腾', '腾讯'), false, '单字键不参与包含匹配，避免过度合并');
});

check('normalizePositionSlug 保留括号（区分性信息），loosePositionSlug 才去括号且只用于提示', () => {
  assert.strictEqual(core.normalizePositionSlug('后端开发工程师（深圳）'), '后端开发工程师(深圳)', '全角括号归一为半角但内容保留');
  assert.strictEqual(core.normalizePositionSlug('Java 开发工程师'), 'java开发工程师');
  assert.strictEqual(core.normalizePositionSlug('Android开发'), 'android开发');
  assert.notStrictEqual(
    core.normalizePositionSlug('后端开发工程师（深圳）'),
    core.normalizePositionSlug('后端开发工程师（北京）'),
    '两个不同工作地的岗位必须可区分，否则第二个岗位会被判成重复而录不进去'
  );
  assert.strictEqual(core.loosePositionSlug('后端开发工程师（深圳）'), '后端开发工程师');
  assert.strictEqual(core.loosePositionSlug('算法工程师-推荐'), '算法工程师');
});

check('分组不会把「星海科技」与「星海互娱」误并成一家（浏览器实证发现的缺陷）', () => {
  const groups = core.groupRecordsByCompany([
    { id: '1', company: '星海科技', position: '产品' },
    { id: '2', company: '星海互娱', position: '运营' }
  ]);
  assert.strictEqual(groups.length, 2, '两家不同公司必须分开');
  assert.notStrictEqual(groups[0].key, groups[1].key);
});

check('companyGroupIndex 把每条记录映射到所属公司的规范键', () => {
  const index = core.companyGroupIndex([
    { id: '1', company: '腾讯', position: '后端' },
    { id: '2', company: '腾讯科技（深圳）有限公司', position: '前端' },
    { id: '3', company: '星海科技', position: '产品' },
    { id: '4', company: '星海互娱', position: '运营' }
  ]);
  assert.strictEqual(index.get('1'), index.get('2'), '腾讯两条同键');
  assert.strictEqual(index.get('3'), '星海科技');
  assert.strictEqual(index.get('4'), '星海互娱');
  assert.notStrictEqual(index.get('3'), index.get('4'), '星海科技与星海互娱不同键');
  assert.strictEqual(index.get('1'), '腾讯');
});

check('companyColor 同键稳定、取值在色板内', () => {
  const c1 = core.companyColor('腾讯');
  assert.strictEqual(c1, core.companyColor('腾讯'));
  assert.ok(/^#[0-9a-f]{6}$/i.test(c1));
  assert.strictEqual(core.companyColor(''), core.companyColor(''));
});

check('computeFunnel 以「时间线出现过」计入，已结束仍算面试；公司口径去重', () => {
  const recs = [
    { id: '1', company: '腾讯', position: 'A', stage: '已结束', timeline: [{ stage: '已投递', at: '' }, { stage: '笔试', at: '' }, { stage: '一面', at: '' }, { stage: '已结束', at: '' }] },
    { id: '2', company: '腾讯科技有限公司', position: 'B', stage: '已投递', timeline: [{ stage: '已投递', at: '' }] },
    { id: '3', company: '阿里', position: 'C', stage: 'Offer', timeline: [{ stage: '已投递', at: '' }, { stage: '测评', at: '' }, { stage: '一面', at: '' }, { stage: 'Offer', at: '' }] }
  ];
  const f = core.computeFunnel(recs);
  const byKey = list => Object.fromEntries(list.map(s => [s.key, s]));
  const r = byKey(f.byRecord);
  assert.strictEqual(r.applied.count, 3);
  assert.strictEqual(r.assess.count, 2, '笔试与测评各一条');
  assert.strictEqual(r.interview.count, 2, '已结束的那条仍算进面试');
  assert.strictEqual(r.offer.count, 1);
  assert.strictEqual(f.companies, 2);
  assert.strictEqual(byKey(f.byCompany).applied.count, 2, '公司口径去重后为 2 家');
});

check('computeStageDwell 用相邻里程碑日期差求平均', () => {
  const recs = [
    { id: '1', stage: '一面', timeline: [{ stage: '已投递', at: dayOffset(-10, NOW) }, { stage: '笔试', at: dayOffset(-7, NOW) }, { stage: '一面', at: dayOffset(-1, NOW) }] },
    { id: '2', stage: '笔试', timeline: [{ stage: '已投递', at: dayOffset(-9, NOW) }, { stage: '笔试', at: dayOffset(-4, NOW) }] }
  ];
  const dwell = core.computeStageDwell(recs, 5);
  const submitted = dwell.find(d => d.stage === '已投递');
  assert.ok(submitted, '应有「已投递」的停留统计');
  assert.strictEqual(submitted.count, 2);
  // 记录1：已投递(-10) → 笔试(-7) = 3 天；记录2：已投递(-9) → 笔试(-4) = 5 天 → 平均 4 天
  assert.strictEqual(Math.round(submitted.avgDays), 4);
  const written = dwell.find(d => d.stage === '笔试');
  assert.strictEqual(written.count, 1);
  assert.strictEqual(Math.round(written.avgDays), 6, '笔试(-7) → 一面(-1) = 6 天');
  assert.deepStrictEqual(core.computeStageDwell([], 5), []);
});

check('computeDailyApplications + sparklinePath 长度与路径', () => {
  const recs = [
    { id: '1', applicationDate: dayOffset(0, NOW) },
    { id: '2', applicationDate: dayOffset(0, NOW) },
    { id: '3', applicationDate: dayOffset(-3, NOW) },
    { id: '4', applicationDate: dayOffset(-99, NOW) } // 窗口外，不计
  ];
  const daily = core.computeDailyApplications(recs, 14, NOW);
  assert.strictEqual(daily.length, 14);
  assert.strictEqual(daily[13].count, 2, '最后一天是今天');
  const spark = core.sparklinePath(daily, 280, 46);
  assert.strictEqual(spark.total, 3);
  assert.strictEqual(spark.max, 2);
  assert.strictEqual(spark.dots.length, 14);
  assert.ok(spark.line.includes(','));
  assert.ok(spark.area.startsWith('M') && spark.area.endsWith('Z'));
  assert.deepStrictEqual(core.sparklinePath([]), { line: '', area: '', max: 0, total: 0, dots: [] });
});

check('findStalled 只统计进行中且超过阈值', () => {
  const recs = [
    { id: '1', company: 'A', position: 'p', stage: '一面', applicationDate: dayOffset(-20, NOW), timeline: [{ stage: '一面', at: dayOffset(-20, NOW) }] },
    { id: '2', company: 'B', position: 'p', stage: 'Offer', applicationDate: dayOffset(-40, NOW), timeline: [{ stage: 'Offer', at: dayOffset(-40, NOW) }] },
    { id: '3', company: 'C', position: 'p', stage: '已投递', applicationDate: dayOffset(-2, NOW), timeline: [{ stage: '已投递', at: dayOffset(-2, NOW) }] }
  ];
  const stalled = core.findStalled(recs, NOW, 14);
  assert.strictEqual(stalled.length, 1);
  assert.strictEqual(stalled[0].record.id, '1');
  assert.strictEqual(stalled[0].days, 20);
});

check('findUpcomingDeadlines 只返回逾期与 withinDays 内临期，且按紧急度排序、排除已结束/Offer', () => {
  const recs = [
    { id: 'far', company: 'A', position: 'p', stage: '一面', events: [evt(DL, dayOffset(20, NOW))] },
    { id: 'soon', company: 'B', position: 'p', stage: '一面', events: [evt(DL, dayOffset(2, NOW))] },
    { id: 'today', company: 'C', position: 'p', stage: '已投递', events: [evt(DL, dayOffset(0, NOW))] },
    { id: 'over', company: 'D', position: 'p', stage: '已投递', events: [evt(DL, dayOffset(-5, NOW))] },
    { id: 'closed', company: 'E', position: 'p', stage: '已结束', events: [evt(DL, dayOffset(1, NOW))] },
    { id: 'offer', company: 'F', position: 'p', stage: 'Offer', events: [evt(DL, dayOffset(1, NOW))] },
    { id: 'none', company: 'G', position: 'p', stage: '一面', events: [] }
  ];
  const hits = core.findUpcomingDeadlines(recs, NOW, 3);
  assert.strictEqual(hits.map(h => h.record.id).join('|'), 'over|today|soon', '逾期最久在前，20 天后的与已结束/Offer/无截止都被排除');
  assert.strictEqual(hits[0].info.level, 'danger');
  assert.strictEqual(hits[1].info.level, 'danger', '今天截止算 danger');
  assert.strictEqual(hits[2].info.level, 'warn');
  // withinDays 放宽后，更远期的也会被纳入
  assert.ok(core.findUpcomingDeadlines(recs, NOW, 30).some(h => h.record.id === 'far'));
  assert.deepStrictEqual(core.findUpcomingDeadlines([], NOW, 3), []);
});

check('collectAlerts danger 优先且受 limit 约束', () => {
  const recs = [
    { id: '1', company: 'A', position: 'p', stage: '已投递', events: [evt(DL, dayOffset(-1, NOW))], applicationDate: dayOffset(-1, NOW), timeline: [{ stage: '已投递', at: dayOffset(-1, NOW) }] },
    { id: '2', company: 'B', position: 'p', stage: '一面', events: [evt(DL, dayOffset(2, NOW))], applicationDate: dayOffset(-30, NOW), timeline: [{ stage: '一面', at: dayOffset(-30, NOW) }] },
    { id: '3', company: 'C', position: 'p', stage: '二面', events: [], applicationDate: dayOffset(-40, NOW), timeline: [{ stage: '二面', at: dayOffset(-40, NOW) }] }
  ];
  const alerts = core.collectAlerts(recs, NOW, 5);
  assert.ok(alerts.length >= 3);
  assert.strictEqual(alerts[0].level, 'danger', 'danger 必须排在最前');
  assert.ok(alerts.some(a => a.level === 'warn' && a.text.includes('停在「一面」')));
  assert.ok(alerts.every(a => a.id), '每条都要带 recordId 以便点击跳转');
  assert.strictEqual(core.collectAlerts(recs, NOW, 1).length, 1);
});

// ---- v4.18.0 阶段「完成」：完成与推进是两个独立动作 ----
check('normalizeRecord 保留里程碑 done/doneAt，且未完成时清空 doneAt', () => {
  const rec = core.normalizeRecord({
    id: 'd1', company: 'A', position: 'p', city: 'c', applicationDate: '2026-09-01',
    timeline: [
      { stage: '已投递', at: '2026-09-01', note: '' },
      { stage: '测评', at: '2026-09-05', note: '', done: true, doneAt: '2026-09-06' }
    ]
  });
  assert.strictEqual(rec.timeline[1].done, true);
  assert.strictEqual(rec.timeline[1].doneAt, '2026-09-06');
  assert.strictEqual(rec.timeline[0].done, false, '未标记的里程碑 done 应被规范化成 false，而不是 undefined');
  assert.strictEqual(rec.timeline[0].doneAt, '');
  // 取消完成后 doneAt 必须清空：残留日期会让 isEventSettled 的完成覆盖判定（规则①）从一个过期时间点起算
  const cleared = core.normalizeRecord({
    id: 'd2', company: 'A', position: 'p', city: 'c', applicationDate: '2026-09-01',
    timeline: [{ stage: '测评', at: '2026-09-05', done: false, doneAt: '2026-09-06' }]
  });
  assert.strictEqual(cleared.timeline[0].doneAt, '', 'done=false 时 doneAt 必须被清空');
});

check('findStalled 排除当前阶段已完成的记录（球在对方手里，不该按「停滞」催办）', () => {
  const recs = [
    { id: 'open', company: 'A', position: 'p', stage: '测评', applicationDate: dayOffset(-20, NOW), timeline: [{ stage: '测评', at: dayOffset(-20, NOW) }] },
    { id: 'done', company: 'B', position: 'p', stage: '测评', applicationDate: dayOffset(-20, NOW), timeline: [{ stage: '测评', at: dayOffset(-20, NOW), done: true, doneAt: dayOffset(-20, NOW) }] }
  ];
  const ids = core.findStalled(recs, NOW, 14).map(x => x.record.id);
  assert.deepStrictEqual(ids, ['open'], '已完成的当前阶段不计入停滞');
});

check('v4.27.0：「待推进」提醒整体移除——已完成的内容不再进「需要关注」', () => {
  const recs = [
    { id: 'old', company: 'A', position: 'p', stage: '测评', applicationDate: dayOffset(-30, NOW), timeline: [{ stage: '测评', at: dayOffset(-13, NOW), done: true, doneAt: dayOffset(-13, NOW) }] },
    { id: 'fresh', company: 'B', position: 'p', stage: '测评', applicationDate: dayOffset(-30, NOW), timeline: [{ stage: '测评', at: dayOffset(-1, NOW), done: true, doneAt: dayOffset(-1, NOW) }] },
    { id: 'open', company: 'C', position: 'p', stage: '测评', applicationDate: dayOffset(-30, NOW), timeline: [{ stage: '测评', at: dayOffset(-20, NOW) }] }
  ];
  const alerts = core.collectAlerts(recs, NOW, 10);
  assert.ok(!alerts.some(a => a.text.includes('考虑推进到下一步')), '「已完成 N 天，考虑推进」不再出现');
  assert.ok(!alerts.some(a => a.id === 'old'), '已完成且无其他卡点的记录不应有任何提醒');
  assert.ok(alerts.some(a => a.id === 'open' && a.text.includes('停在「测评」')), '未完成的照旧按停滞提醒');
});

check('完成态贯通：记录行 / 看板 / 步骤条 / 表单勾选 / 抽屉动作都接上', () => {
  // 数据层：只改时间线末条，绝不追加里程碑 —— 追加就等于推进，正是要避免的语义混淆
  const m = html.match(/function setCurrentMilestoneDone\(rec, done, at\)\s*\{[\s\S]*?\n {6}\}/);
  assert.ok(m, '找不到 setCurrentMilestoneDone');
  assert.ok(/const last = tl\.length - 1;/.test(m[0]) && /tl\[last\] = Object\.assign/.test(m[0]), '必须只改最后一条里程碑');
  assert.ok(!/\.push\(/.test(m[0]), '完成不得追加里程碑（那是推进）');
  // 规范化必须携带 done/doneAt，否则 load / 云同步时被静默丢弃；v4.21.0 起还要严格校验
  assert.ok(html.includes('const done = (m && m.done) === true;'), 'done 必须是严格布尔真（字符串 "false" 不得被判成已完成）');
  assert.ok(html.includes("doneAt: done && /^\\d{4}-\\d{2}-\\d{2}$/.test(rawDoneAt) ? rawDoneAt : ''"), 'doneAt 必须校验 YYYY-MM-DD，非法值不得持久化');
  // UI 四处呈现
  assert.ok(/data-action="toggle-done"/.test(html), '记录行要有「标记完成」动作');
  assert.ok(html.includes('stage-done-chip'), '当前阶段旁要有「已完成」标记');
  assert.ok(html.includes('已完成 · 待推进'), '看板卡片要显示「已完成 · 待推进」（与「停滞」区分）');
  assert.ok(html.includes('step-done') && /class="step\$\{done \? ' is-done' : ''\}"/.test(html), '步骤条要标出已完成节点');
  assert.ok(html.includes('data-drawer="toggle-done"'), '抽屉要有「标记本阶段完成」动作');
  assert.ok(html.includes('tl-done-check'), '时间线编辑器每行要有完成勾选');
  // 只画按钮不接线是静默失效：表格与抽屉两个入口都必须真的调到 toggleStageDone
  assert.strictEqual((html.match(/'toggle-done'\) return toggleStageDone\(record\)/g) || []).length, 2, '表格与抽屉两处入口都要接到 toggleStageDone');
});

// ---- v4.21.0 全天截止按日历日判定 + done/doneAt 严格校验 ----
check('全天截止：今天不算逾期、昨天算逾期（按时间戳比会把「今天到期」误判成已过期）', () => {
  const today = evt(DL, dayOffset(0, NOW));
  const yesterday = evt(DL, dayOffset(-1, NOW));
  assert.strictEqual(core.nextTimeEvent([today], NOW).future, true, '今天到期的截止不得被判为已过去');
  assert.strictEqual(core.nextTimeEvent([yesterday], NOW).future, false, '昨天到期的截止应判为已过去');
  // overdue 决定「未来安排」是否置顶并显示已过期，口径必须一致
  const [evToday] = core.collectScheduleEvents([{ id: 'a', company: 'A', position: 'p', stage: '已投递', events: [today] }], NOW, 6);
  assert.strictEqual(evToday.overdue, false, '今天截止不得进「已过期」');
  const [evYest] = core.collectScheduleEvents([{ id: 'b', company: 'B', position: 'p', stage: '已投递', events: [yesterday] }], NOW, 6);
  assert.strictEqual(evYest.overdue, true);
  assert.strictEqual(core.isEventPast(core.parseDay(dayOffset(0, NOW)), true, NOW), false);
  // 定时事件仍按时刻比：今天 14:00 的面试在 12:00 是未来、在 15:00 已过
  const interview = evt('面试', `${dayOffset(0, NOW)}T14:00`);
  assert.strictEqual(core.nextTimeEvent([interview], NOW).future, true);
  assert.strictEqual(core.nextTimeEvent([interview], new Date('2026-09-06T15:00:00')).future, false);
});

check('done/doneAt 严格校验：脏值按未完成、非法日期清空但不抹掉完成标记', () => {
  const rec = core.normalizeRecord({
    id: 'd1', company: 'A', position: 'p', city: 'c', applicationDate: '2026-09-01',
    timeline: [
      { stage: '测评', at: '2026-09-05', done: 'false', doneAt: '2026-09-06' }, // 字符串 → 未完成
      { stage: '笔试', at: '2026-09-05', done: 1, doneAt: '2026-09-06' },        // 数字 → 未完成
      { stage: '面试', at: '2026-09-05', done: true, doneAt: '2026/09/06' },     // 日期非法 → 清日期、留完成
      { stage: '机试', at: '2026-09-05', done: true, doneAt: '2026-09-06' }
    ]
  });
  const byStage = name => rec.timeline.find(m => m.stage === name);
  assert.strictEqual(byStage('测评').done, false, '字符串 "false" 必须按未完成');
  assert.strictEqual(byStage('笔试').done, false, '数字 1 必须按未完成');
  assert.strictEqual(byStage('面试').done, true, '日期脏不该抹掉"已完成"这个事实（否则用户会被重新催停滞）');
  assert.strictEqual(byStage('面试').doneAt, '', '非法日期不得持久化');
  assert.strictEqual(byStage('机试').doneAt, '2026-09-06');
});

check('findDuplicateRecord：同链接判重', () => {
  const recs = [{ id: '1', company: '腾讯', position: '后端', applicationUrl: 'https://x/a' }];
  const hit = core.findDuplicateRecord(recs, { company: '别家', position: '别的', applicationUrl: 'https://x/a' });
  assert.strictEqual(hit.mode, 'duplicate');
  assert.strictEqual(hit.reason, 'url');
});

check('findDuplicateRecord：同公司+同机构+同岗位才算重复', () => {
  const recs = [{ id: '1', company: '腾讯科技有限公司', position: '后端开发', applicationUrl: '', orgUnit: '云计算事业部' }];
  const dup = core.findDuplicateRecord(recs, { company: '腾讯', position: '后端开发', orgUnit: '云计算事业部' });
  assert.strictEqual(dup.mode, 'duplicate');
  assert.strictEqual(dup.reason, 'company+unit+position');
  assert.strictEqual(dup.matches[0].id, '1', '公司键统一后，简称与全称也能对上');
});

check('findDuplicateRecord：岗位名仅空格/大小写差异仍判重复（真重复不能漏）', () => {
  const recs = [{ id: '1', company: '字节跳动', position: 'Java 开发工程师', applicationUrl: '' }];
  assert.strictEqual(core.findDuplicateRecord(recs, { company: '字节', position: 'Java开发工程师' }).mode, 'duplicate');
  const recs2 = [{ id: '1', company: '小米', position: 'Android开发', applicationUrl: '' }];
  assert.strictEqual(core.findDuplicateRecord(recs2, { company: '小米', position: 'android开发' }).mode, 'duplicate');
});

check('findDuplicateRecord：括号里的城市/端/批次不同 → variant（修复「第二个岗位录不进去」）', () => {
  const cases = [
    ['后端开发工程师（深圳）', '后端开发工程师（北京）', '不同工作地'],
    ['客户端开发（iOS）', '客户端开发（Android）', 'iOS 与 Android'],
    ['产品经理（2026届校招）', '产品经理（社招）', '校招岗与社招岗'],
    ['算法工程师-推荐', '算法工程师-广告', '不同方向']
  ];
  for (const [existing, incoming, note] of cases) {
    const recs = [{ id: '1', company: '腾讯', position: existing, applicationUrl: '' }];
    const res = core.findDuplicateRecord(recs, { company: '腾讯', position: incoming });
    assert.ok(res, `${note}：应有判定结果`);
    assert.strictEqual(res.mode, 'variant', `${note}：「${existing}」vs「${incoming}」应为 variant 而非 duplicate`);
    assert.strictEqual(res.reason, 'company+position-loose');
  }
});

check('findDuplicateRecord：机构不同 → variant（杭州分行/成都分行不再被误合并）', () => {
  const recs = [{ id: '1', company: '招商银行', position: '客户经理', applicationUrl: '', orgUnit: '杭州分行' }];
  const res = core.findDuplicateRecord(recs, { company: '招商银行', position: '客户经理', orgUnit: '成都分行' });
  assert.strictEqual(res.mode, 'variant');
  assert.strictEqual(res.matches.length, 1);
});

check('findDuplicateRecord：新记录没填机构、已有记录填了 → 不误判 duplicate（旧版 ignoreBatch:true 的后果）', () => {
  const recs = [{ id: '1', company: '招商银行', position: '客户经理', applicationUrl: '', orgUnit: '杭州分行' }];
  // seed.orgUnit 为空 → 与已有「杭州分行」不等 → 非阻断放行，让用户自己决定是不是同一条
  const res = core.findDuplicateRecord(recs, { company: '招商银行', position: '客户经理' });
  assert.strictEqual(res.mode, 'variant');
  assert.notStrictEqual(res.mode, 'duplicate', '绝不能再强制打开旧记录编辑，否则会污染已有里程碑');
});

check('findDuplicateRecord：同公司不同岗位 → same-company；无关联 → null', () => {
  const recs = [{ id: '1', company: '腾讯', position: '后端', applicationUrl: '' }];
  assert.strictEqual(core.findDuplicateRecord(recs, { company: '腾讯', position: '前端' }).mode, 'same-company');
  assert.strictEqual(core.findDuplicateRecord(recs, { company: '阿里', position: '前端' }), null);
  assert.strictEqual(core.findDuplicateRecord(recs, { company: '' }), null);
});

check('展示分组与查重判定必须同源（修复前 5 个案例里 3 个自相矛盾，现在 0 个）', () => {
  // 期望值按 companyGroupKey 的实际语义推导：LEGAL_SUFFIX_RE 会剥掉「集团/有限公司/股份」等法人后缀，
  // 因此「商汤集团」→「商汤」，与「商汤科技」构成互相包含 → 判为同一家（保守键的既定取舍）。
  const cases = [
    ['星海科技', '星海互娱', false, '行业词不同 → 两家'],
    ['字节', '字节跳动', true, '简称与全称'],
    ['腾讯', '腾讯科技（深圳）有限公司', true, '简称与法人全称'],
    ['商汤科技', '商汤集团', true, '「集团」是法人后缀被剥掉 → 商汤 ⊂ 商汤科技'],
    ['小米科技', '小米智能', false, '行业词不同 → 两家']
  ];
  for (const [a, b, expectSame, note] of cases) {
    const groups = core.groupRecordsByCompany([
      { id: '1', company: a, position: '后端' }, { id: '2', company: b, position: '前端' }
    ]);
    const displaySame = groups.length === 1;
    const dup = core.findDuplicateRecord(
      [{ id: '1', company: a, position: '后端' }],
      { company: b, position: '前端' }
    );
    // 岗位不同 → 同公司时应命中（same-company），不同公司时应为 null
    const dedupSame = !!dup;
    assert.strictEqual(displaySame, expectSame, `${a} / ${b} 展示分组（${note}）`);
    assert.strictEqual(dedupSame, expectSame, `${a} / ${b} 查重判定必须与展示分组一致（${note}）`);
  }
});

console.log('v4.6.0 城市分布与企业性质统计');

check('洞察面板信息层级：概览 → 行动 → 转化 → 明细（重构后不得回退）', () => {
  // 重构前指标条夹在两张图之后、最需要行动的「需要关注」被压到第 5 块。
  // 这条断言把顺序钉住：以后往面板里加块时若插错位置会立刻失败，而不是靠人眼复核。
  // v4.8.0：阶段分布（stageGrid）从独立 panel 并入洞察常驻区，与转化漏斗同排；
  // 面板结束边界随之从已删除的 distributionTitle 改为紧随其后的 aside；
  // v4.29.0：#upcoming（未来安排）随面板迁入日历页，边界改用日历视图的开头。
  const panel = html.slice(html.indexOf('id="insightsBody"'), html.indexOf('data-view="calendar"'));
  assert.ok(panel.length > 500, '未定位到洞察面板 HTML');
  // v4.11.0 换位：阶段分布提到整宽第 2 位（14 个色阶块在半宽的一半里每块只有 ~44px，
  // 灰→蓝→绿的递进看不清），需要关注移进 grid 与漏斗并排。常驻区仍是这四块，精简模式不变。
  // v4.25.0：「多岗位公司」栏目删除（同样的信息改由台账收纳组头的卡片承载），只剩 Offer 对比收尾。
  const order = ['insightMetrics', 'stageGrid', 'funnelRow', 'alertList', 'insightDetails', 'cityList', 'ctypeBar', 'sparkSvg', 'dwellList', 'offerMatrixWrap'];
  const positions = order.map(id => panel.indexOf(`id="${id}"`));
  assert.ok(positions.every(p => p > 0), `有块缺失：${order.filter((id, i) => positions[i] < 0).join(', ')}`);
  for (let i = 1; i < positions.length; i += 1) {
    assert.ok(positions[i] > positions[i - 1], `${order[i]} 应排在 ${order[i - 1]} 之后（概览→行动→转化→明细）`);
  }
  // 明细块必须都在 insightDetails 容器内，精简模式才能整块折叠
  const detailsStart = panel.indexOf('id="insightDetails"');
  for (const id of ['cityList', 'ctypeBar', 'sparkSvg', 'dwellList', 'offerMatrixWrap']) {
    assert.ok(panel.indexOf(`id="${id}"`) > detailsStart, `${id} 必须在 #insightDetails 内`);
  }
  // 概览、行动、转化漏斗与阶段分布都是常驻区，不能被折进明细容器（否则精简模式会把它们一起藏掉）
  for (const id of ['insightMetrics', 'alertList', 'funnelRow', 'stageGrid']) {
    assert.ok(panel.indexOf(`id="${id}"`) < detailsStart, `${id} 必须在 #insightDetails 之外（常驻区）`);
  }
});

check('阶段分布独占整宽、漏斗与需要关注同排（v4.11.0 换位后的结构）', () => {
  // stageGrid 的 id 不变（els.stageGrid / renderDistribution 零改动）。旧的独立
  // <section class="panel distribution"> 必须消失，否则会出现两个 stageGrid 或两处标题。
  assert.ok(!/class="panel distribution"/.test(html), '独立的 .distribution panel 外壳应已删除');
  assert.ok(!/id="distributionTitle"/.test(html), '旧的 distributionTitle 应随外壳一起删除');
  const stageGridCount = (html.match(/id="stageGrid"/g) || []).length;
  assert.strictEqual(stageGridCount, 1, '#stageGrid 必须唯一');
  // 换位前 stageGrid 与 funnelRow 同在两列 grid 里各占一半；换位后 stageGrid 必须是
  // **整宽的独立块**（不在任何 .insight-grid 内），漏斗与需要关注并排。
  const gridStart = html.lastIndexOf('class="insight-grid"', html.indexOf('id="funnelRow"'));
  const gridSlice = html.slice(gridStart, html.indexOf('id="insightDetails"'));
  assert.ok(gridSlice.includes('id="funnelRow"') && gridSlice.includes('id="alertList"'), '漏斗与需要关注应同处一个 .insight-grid');
  assert.ok(!gridSlice.includes('id="stageGrid"'), '阶段分布必须移出 .insight-grid——整宽才放得下 14 个色阶块');
  assert.ok(html.indexOf('id="stageGrid"') < gridStart, '阶段分布应排在 .insight-grid 之前');
  assert.ok(/阶段分布[\s\S]*?当前存量，按阶段计数/.test(html.slice(html.indexOf('id="insightsBody"'), gridStart)),
    '阶段分布块头应带口径说明，与漏斗的「累计转化」区分');
});


check('normalizeCityKey：剥行政后缀、全角归一、占位值等同未填', () => {
  assert.strictEqual(core.normalizeCityKey('深圳市'), '深圳');
  assert.strictEqual(core.normalizeCityKey('深圳'), '深圳');
  assert.strictEqual(core.normalizeCityKey(' 上海 '), '上海');
  assert.strictEqual(core.normalizeCityKey('上海'), '上海', '「海」不是行政后缀，不能被剥掉');
  assert.strictEqual(core.normalizeCityKey('香港特别行政区'), '香港');
  assert.strictEqual(core.normalizeCityKey('ＳＨＥＮＺＨＥＮ'), 'shenzhen', '全角字母 → 半角小写');
  assert.strictEqual(core.normalizeCityKey('市'), '', '纯后缀输入不留残骸');
  for (const unknown of ['待确认', '待定', '待补充', '未知', '不限', '', null, undefined, '   ', 'N/A', '-']) {
    assert.strictEqual(core.normalizeCityKey(unknown), '', `${JSON.stringify(unknown)} 应归为未填`);
  }
});

check('cityKeysOf：多城市拆分、归一化后去重、占位值不产出键', () => {
  assert.deepStrictEqual(core.cityKeysOf({ city: '深圳/广州' }), ['深圳', '广州']);
  assert.deepStrictEqual(core.cityKeysOf({ city: '北京、上海' }), ['北京', '上海']);
  assert.deepStrictEqual(core.cityKeysOf({ city: '深圳,深圳市' }), ['深圳'], '归一化后重复要去掉');
  assert.deepStrictEqual(core.cityKeysOf({ city: '待确认' }), []);
  assert.deepStrictEqual(core.cityKeysOf({ city: '' }), []);
  assert.deepStrictEqual(core.cityKeysOf({}), []);
  assert.deepStrictEqual(core.cityKeysOf(null), []);
});

check('computeCityStats：多城市各计一次、Offer 率、未填桶排最后且不计入城市数', () => {
  const recs = [
    { id: '1', company: '腾讯', position: 'a', city: '深圳', stage: 'Offer' },
    { id: '2', company: '腾讯科技', position: 'b', city: '深圳', stage: '一面' },
    { id: '3', company: '阿里', position: 'c', city: '杭州/北京', stage: '已投递' },
    { id: '4', company: '某司', position: 'd', city: '待确认', stage: '已投递' },
    { id: '5', company: '某司2', position: 'e', city: '', stage: 'Offer' }
  ];
  const stats = core.computeCityStats(recs);
  const byCity = Object.fromEntries(stats.map(row => [row.city, row]));
  assert.strictEqual(byCity['深圳'].total, 2);
  assert.strictEqual(byCity['深圳'].offers, 1);
  assert.strictEqual(byCity['深圳'].offerRate, 0.5);
  assert.strictEqual(byCity['深圳'].companies, 1, '腾讯与腾讯科技算同一家公司');
  assert.strictEqual(byCity['杭州'].total, 1);
  assert.strictEqual(byCity['北京'].total, 1, '一条记录写了两个城市 → 各计一次');
  assert.strictEqual(byCity[''].total, 2, '「待确认」与空值都进未填桶');
  assert.strictEqual(byCity[''].offers, 1, '未填桶的 Offer 数是真实统计，不是假 0');
  assert.strictEqual(stats[0].city, '深圳', '按投递数降序');
  assert.strictEqual(stats[stats.length - 1].city, '', '未填桶永远排最后');
  assert.strictEqual(stats.filter(row => row.city).length, 3, '「覆盖 N 个城市」不含未填桶');
  // 各城市之和 > 台账条数，这是刻意口径（多城市各计一次），面板必须写明，否则会被当成算错
  assert.strictEqual(stats.reduce((sum, row) => sum + row.total, 0), 6);
  assert.deepStrictEqual(core.computeCityStats([]), []);
  assert.deepStrictEqual(core.computeCityStats(null), []);
});

check('computeCompanyTypeStats：固定 4 行顺序，非法值落未设置，空台账也给出 4 行', () => {
  const recs = [
    { id: '1', company: '国家电网', position: 'a', city: '北京', companyType: '央国企', stage: 'Offer' },
    { id: '2', company: '字节', position: 'b', city: '北京', companyType: '私企', stage: '一面' },
    { id: '3', company: '宝洁', position: 'c', city: '广州', companyType: '外企', stage: '已结束' },
    { id: '4', company: '某司', position: 'd', city: '上海', companyType: '', stage: '已投递' },
    { id: '5', company: '某司2', position: 'e', city: '上海', companyType: '国企', stage: '已投递' }
  ];
  const stats = core.computeCompanyTypeStats(recs);
  assert.deepStrictEqual(stats.map(row => row.label), ['央国企', '私企', '外企', '未设置'], '顺序固定，面板结构才稳定');
  assert.deepStrictEqual(stats.map(row => row.type), ['央国企', '私企', '外企', ''], 'type 用空串表示未设置，便于按值查色');
  assert.strictEqual(stats[0].total, 1);
  assert.strictEqual(stats[0].offers, 1);
  assert.strictEqual(stats[0].offerRate, 1);
  assert.strictEqual(stats[1].active, 1, '一面算在流程中');
  assert.strictEqual(stats[2].active, 0, '已结束不算在流程中');
  assert.strictEqual(stats[3].total, 2, '空值与非法值「国企」都落未设置');
  assert.strictEqual(stats.reduce((sum, row) => sum + row.total, 0), recs.length, '四档之和 = 台账条数（不像城市那样会重复计）');
  const empty = core.computeCompanyTypeStats([]);
  assert.strictEqual(empty.length, 4, '空台账也必须给 4 行，用户才能分辨「这档没有」与「没渲染出来」');
  assert.ok(empty.every(row => row.total === 0 && row.offers === 0 && row.offerRate === 0));
});

check('tipContentFor metric：每个指标都有口径说明，未知 key 返回空串', () => {
  for (const key of ['companies', 'cities', 'flow', 'stalled', 'offers', 'alerts']) {
    const out = core.tipContentFor([], 'metric', key);
    assert.ok(out.includes('tip-note'), `${key} 应给出说明`);
    assert.ok(out.length > 30, `${key} 的说明不能是一句空话`);
  }
  // 城市口径必须写明「多城市各计一次」，否则各城市之和 > 台账条数会被当成算错
  assert.ok(core.tipContentFor([], 'metric', 'cities').includes('各计一次'));
  assert.strictEqual(core.tipContentFor([], 'metric', 'nope'), '', '未知 key 不弹空壳');
  assert.strictEqual(core.tipContentFor([], 'metric', ''), '');
});

check('tipContentFor city：头部给汇总、明细列到记录，未填桶也有内容，超量截断', () => {
  const recs = [
    { id: '1', company: '腾讯', position: '后端', city: '深圳', stage: 'Offer', orgUnit: '云计算事业部' },
    { id: '2', company: '腾讯科技', position: '前端', city: '深圳市', stage: '一面', orgUnit: '' },
    { id: '3', company: '某司', position: '运营', city: '待确认', stage: '已投递' }
  ];
  const out = core.tipContentFor(recs, 'city', '深圳');
  assert.ok(out.includes('深圳 · 2 条投递'), '「深圳市」归一化后与「深圳」同桶');
  assert.ok(out.includes('1 家公司'), '腾讯与腾讯科技聚类为一家');
  assert.ok(out.includes('1 个 Offer'));
  assert.ok(out.includes('后端（云计算事业部）'), '岗位带机构');
  assert.ok(out.includes('data-stage="Offer"'), '每行带阶段徽章');
  // 未填桶（key=''）也要能查，否则灰显那一行悬浮没反应像是坏了
  const unknown = core.tipContentFor(recs, 'city', '');
  assert.ok(unknown.includes('没填城市'), '用用户能懂的话，而不是空白标题');
  assert.ok(unknown.includes('运营'));
  assert.strictEqual(core.tipContentFor(recs, 'city', '成都'), '', '没有该城市不弹空壳');
  // 超过上限要截断并交代还剩多少，不能悄悄丢掉
  const many = Array.from({ length: 15 }, (_, i) => ({ id: `m${i}`, company: `公司${i}`, position: `岗位${i}`, city: '北京', stage: '已投递' }));
  const big = core.tipContentFor(many, 'city', '北京');
  assert.strictEqual((big.match(/tip-row/g) || []).length, 12, '最多列 12 条');
  assert.ok(big.includes('另有 3 条'), '交代剩余条数');
});

check('tipContentFor ctype：按公司聚类列出并给最好阶段，空档返回空串', () => {
  const recs = [
    { id: '1', company: '国家电网', position: 'a', city: '北京', companyType: '央国企', stage: '一面' },
    { id: '2', company: '国家电网', position: 'b', city: '上海', companyType: '央国企', stage: 'Offer' },
    { id: '3', company: '字节', position: 'c', city: '北京', companyType: '私企', stage: '已投递' }
  ];
  const out = core.tipContentFor(recs, 'ctype', '央国企');
  assert.ok(out.includes('央国企 · 2 条投递 · 1 家公司'), '同一家公司两个岗位只算一家');
  assert.ok(out.includes('1 个 Offer'));
  assert.ok(out.includes('2 个岗位'), '标出该公司岗位数');
  assert.ok(out.includes('data-stage="Offer"'), '最好阶段取 stageOrder 最大的那个，而不是第一条');
  assert.ok(core.tipContentFor(recs, 'ctype', '私企').includes('字节'));
  assert.strictEqual(core.tipContentFor(recs, 'ctype', '外企'), '', '这一档没有记录 → 不弹空壳');
  // 未设置档用空串做 key（与 data-ct="" 对应）
  assert.ok(core.tipContentFor([{ id: '9', company: 'X', position: 'p', city: 'C', companyType: '', stage: '已投递' }], 'ctype', '').includes('未设置'));
});

check('tipContentFor record：只列有值的字段，企业性质未设置显式标注，未知 id 返回空串', () => {
  const recs = [{ id: 'r1', company: '腾讯', position: '后端', city: '深圳', orgUnit: '', companyType: '', stage: '一面', nextAction: '准备二面' }];
  const out = core.tipContentFor(recs, 'record', 'r1');
  assert.ok(out.includes('tip-head">腾讯'), '标题是公司名');
  assert.ok(out.includes('准备二面'));
  assert.ok(out.includes('未设置'), '企业性质没填也要显式说出来');
  assert.ok(!out.includes('>机构<'), '空字段不占一行');
  assert.ok(!out.includes('>批次<'), '批次一行已随字段删除（不是"值为空所以不显示"）');
  assert.strictEqual(core.tipContentFor(recs, 'record', 'nope'), '');
  assert.strictEqual(core.tipContentFor(recs, 'unknown-kind', 'r1'), '', '未知 kind 不弹空壳');
});

check('tipContentFor：用户数据一律转义（悬浮层是 innerHTML 注入点）', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const recs = [{ id: 'e1', company: evil, position: evil, city: '深圳', stage: '已投递', nextAction: evil }];
  for (const out of [core.tipContentFor(recs, 'city', '深圳'), core.tipContentFor(recs, 'record', 'e1')]) {
    assert.ok(!out.includes('<img'), '不得出现原始标签');
    assert.ok(out.includes('&lt;img'), '应被转义');
  }
  const evilType = [{ id: 'e2', company: evil, position: 'p', city: 'C', companyType: '央国企', stage: '已投递' }];
  assert.ok(!core.tipContentFor(evilType, 'ctype', '央国企').includes('<img'));
});

check('企业性质改名（民企→私企）：别名表合法、读时迁移生效、CSS 选择器与枚举一一对应', () => {
  const aliases = require(path.resolve(__dirname, '../shared/company-types.js')).COMPANY_TYPE_ALIASES;
  const types = require(path.resolve(__dirname, '../shared/company-types.js')).COMPANY_TYPES;
  // ① 别名的**值**必须都是合法档位。迁到一个不在枚举里的值等于没迁：
  //    紧接着的白名单校验会把它打回「未设置」，用户看到的就是"我明明选过、统计里没有"。
  for (const [from, to] of Object.entries(aliases)) {
    assert.ok(types.includes(to), `别名 ${from} → ${to}，但 ${to} 不在 COMPANY_TYPES 里（迁移后会被白名单打回未设置）`);
    assert.ok(!types.includes(from), `别名键 ${from} 仍是现行档位，说明改名没改干净`);
  }
  assert.strictEqual(aliases['民企'], '私企', '旧档位「民企」必须能迁到「私企」');
  // ② 读时迁移真的生效（不是只写在注释里）
  assert.strictEqual(core.normalizeRecord({ id: 'm1', company: 'A', position: 'B', city: 'C', applicationDate: '2026-09-01', companyType: '民企' }).companyType, '私企');
  assert.strictEqual(core.normalizeRecord({ id: 'm2', company: 'A', position: 'B', city: 'C', applicationDate: '2026-09-01', companyType: '私企' }).companyType, '私企');
  assert.strictEqual(core.normalizeRecord({ id: 'm3', company: 'A', position: 'B', city: 'C', applicationDate: '2026-09-01', companyType: '不存在档' }).companyType, '', '非法值仍归未设置');
  // ③ CSS 的 [data-ct="…"] 选择器必须与枚举**一一对应**。
  //    企业性质的配色靠属性选择器命中，改档位名而漏改 CSS 不会报错 —— 徽章还在、字还在，
  //    只是静默退化成灰色兜底色。三处：洞察比例条 .ctype-seg、图例圆点 .ctype-legend-row、台账徽章 .ct-chip。
  const cssSelectors = [...new Set([...html.matchAll(/\[data-ct="([^"]+)"\]/g)].map(m => m[1]))].filter(v => v !== '');
  assert.deepStrictEqual(cssSelectors.slice().sort(), [...types].sort(),
    `CSS 的 data-ct 选择器 ${JSON.stringify(cssSelectors)} 与企业性质枚举 ${JSON.stringify(types)} 不一致`);
  for (const t of types) {
    for (const sel of ['.ctype-seg', '.ctype-legend-row', '.ct-chip']) {
      assert.ok(html.includes(`${sel}[data-ct="${t}"]`), `${sel} 缺 ${t} 的配色规则（会静默变灰）`);
    }
  }
});

check('normalizeRecord 新字段透传：老数据零迁移、新字段不丢、intent 夹取、notes 清洗', () => {
  // 老数据（完全没有 v4.4.0 字段）
  const legacy = core.normalizeRecord({ id: 'old1', company: '星海科技', position: '产品', city: '上海', applicationDate: '2026-09-01', stage: '一面', updatedAt: 1 });
  // v4.19.0：scheduleAt / deadline 不再是记录字段（被 events[] 取代），老数据读时迁移
  assert.ok(!('deadline' in legacy) && !('scheduleAt' in legacy), 'scheduleAt / deadline 不得再出现在归一化结果里');
  assert.deepStrictEqual(legacy.events, [], '没有任何时间的老数据 → 空事件列表');
  assert.strictEqual(legacy.orgUnit, '', 'v4.11.0 新增的机构：老数据缺省为空');
  assert.strictEqual(legacy.referral, '');
  assert.strictEqual(legacy.salary, '');
  assert.strictEqual(legacy.intent, 0);
  assert.deepStrictEqual(legacy.notes, []);
  assert.strictEqual(legacy.stage, '一面', '旧 stage 仍合成里程碑并派生');
  assert.strictEqual(legacy.timeline.length, 1);
  // 新字段必须原样保留（漏一个就会在每次 load/sync 静默丢失）
  const full = core.normalizeRecord({
    id: 'n1', company: 'A', position: 'B', city: 'C', applicationDate: '2026-09-01',
    deadline: '2026-09-20', orgUnit: '云计算事业部', referral: '张三', salary: '25k×16', intent: 4,
    // 旧备份里还可能带着已删除的字段：导入时应当被**忽略**（不报错、也不留成僵尸数据）
    batch: '提前批', channel: '内推',
    notes: [{ id: 'k1', at: 5, text: '一面问了项目' }, { text: '' }, null, { text: '  补一条  ' }],
    timeline: [{ stage: '已投递', at: '2026-09-01', note: '' }, { stage: '一面', at: '2026-09-05', note: '' }]
  });
  assert.deepStrictEqual(full.events.map(e => [e.type, e.at, e.allDay]), [[DL, '2026-09-20', true]],
    '旧 deadline 读时迁移成「截止」事件（全天、只有日期）');
  assert.ok(!('deadline' in full), '迁移后不得再留 deadline 字段（双事实源）');
  assert.strictEqual(full.orgUnit, '云计算事业部');
  assert.strictEqual(full.referral, '张三');
  // 已删除的字段必须**真的不在**结果里（而不是留一个空值）。
  // normalizeRecord 是白名单式重建，留着不显示的字段会变成僵尸数据：
  // 导入导出还在传、每次 load/sync 还在清洗，但界面上没人看得见 —— 比删掉更容易出问题。
  assert.ok(!('batch' in full), 'batch 应已彻底删除，不得复活');
  assert.ok(!('channel' in full), 'channel 应已彻底删除，不得复活');
  assert.strictEqual(full.salary, '25k×16');
  assert.strictEqual(full.intent, 4);
  assert.strictEqual(full.notes.length, 2, '空文本与 null 被过滤');
  assert.strictEqual(full.notes[1].text, '补一条', '文本被 trim');
  assert.ok(full.notes[1].id && Number(full.notes[1].at) > 0, '缺 id/at 会补齐');
  // intent 越界夹取
  assert.strictEqual(core.normalizeRecord({ company: 'x', intent: 99 }).intent, 5);
  assert.strictEqual(core.normalizeRecord({ company: 'x', intent: -3 }).intent, 0);
  assert.strictEqual(core.normalizeRecord({ company: 'x', intent: 'abc' }).intent, 0);
});

// ---- v4.19.0 关键时间：events[] 是唯一事实源 ----
check('sanitizeEvents（经 normalizeRecord）：非法类型归「其他」、全天由 at 推导、无时间的条目被丢弃', () => {
  const rec = core.normalizeRecord({
    id: 'e1', company: 'A', position: 'p', city: 'c', applicationDate: '2026-09-01',
    events: [
      { id: 'x1', type: '面试', at: '2026-09-10T14:00' },
      { id: 'x2', type: '不存在的类型', at: '2026-09-11T09:00' }, // 非法 → 其他
      { id: 'x3', type: DL, at: '2026-09-12T09:39' },            // v4.24.0：截止带时刻 → 保留时刻、定时事件
      { id: 'x4', type: DL, at: '2026-09-13' },                  // 只有日期 → 全天
      { id: 'x5', type: '其他', at: '2026-09-14' },              // 非截止也可能全天（宣讲会）
      { id: 'x6', type: '面试', at: '' },                        // 无时间 → 丢弃
      null
    ]
  });
  assert.deepStrictEqual(rec.events.map(e => [e.type, e.at, e.allDay]), [
    ['面试', '2026-09-10T14:00', false],
    ['其他', '2026-09-11T09:00', false],
    // 关键：截止的时刻必须留住。丢掉 09:39 会把"当天 00:00 与 09:39 之间还能不能交"
    // 这个分界抹平，而这正是这类邮件唯一要说的事。
    [DL, '2026-09-12T09:39', false],
    [DL, '2026-09-13', true],
    // 关键：非截止也可能全天。此前 allDay 由**类型**决定，「其他」被强制当定时事件，
    // 当天零点一过就被判成"已过"（而它其实只是一天的安排）。
    ['其他', '2026-09-14', true]
  ]);
  assert.ok(rec.events.every(e => e.id), '每条事件都要有 id（ICS 的 UID 依赖它，换 id 会被日历当成新事件）');
  // 秒与毫秒一律裁掉：台账精度只到分，留着会让同一个时刻有两种字符串表示
  const secs = core.normalizeRecord({ company: 'A', events: [{ id: 's1', type: '面试', at: '2026-09-10T14:00:33' }] });
  assert.strictEqual(secs.events[0].at, '2026-09-10T14:00');
});

check('老数据迁移：scheduleAt 按阶段名推断类型，deadline 归「截止」；已有 events 时不再迁移', () => {
  const m = core.normalizeRecord({ id: 'm1', company: 'A', position: 'p', city: 'c', applicationDate: '2026-09-01', stage: '一面', scheduleAt: '2026-09-10T14:00', deadline: '2026-09-08' });
  assert.deepStrictEqual(m.events.map(e => [e.type, e.at]), [[DL, '2026-09-08'], ['面试', '2026-09-10T14:00']]);
  assert.ok(!('scheduleAt' in m) && !('deadline' in m), '迁移后旧字段必须消失（不留双事实源）');
  // 阶段名是用户自己填的，据此推断类型属于"可推断"而不是编造
  const w = core.normalizeRecord({ id: 'm2', company: 'A', position: 'p', city: 'c', applicationDate: '2026-09-01', stage: '笔试', scheduleAt: '2026-09-10T14:00' });
  assert.strictEqual(w.events[0].type, '笔试测评');
  // 已有 events（哪怕是空数组）时以它为准：用户删光了时间，不该被旧 deadline 复活
  const keep = core.normalizeRecord({ id: 'm3', company: 'A', position: 'p', city: 'c', applicationDate: '2026-09-01', deadline: '2026-09-08', events: [] });
  assert.deepStrictEqual(keep.events, [], '显式 events 优先，旧 deadline 不得复活');
});

check('nextTimeEvent / nearestDeadlineEvent：未来优先、其次最近的过去；一条记录多条同类事件也只取最近', () => {
  const now = new Date('2026-09-06T12:00:00');
  const evs = [evt('面试', '2026-09-01T10:00'), evt('面试', '2026-09-20T10:00'), evt(DL, '2026-09-30'), evt(DL, '2026-09-02')];
  const n = core.nextTimeEvent(evs, now);
  assert.strictEqual(n.event.at, '2026-09-20T10:00', '未来优先，取最近的那个');
  assert.strictEqual(n.future, true);
  const pastOnly = core.nextTimeEvent([evt('面试', '2026-09-01T10:00'), evt('面试', '2026-09-03T10:00')], now);
  assert.strictEqual(pastOnly.event.at, '2026-09-03T10:00', '全在过去时取最近的过去');
  assert.strictEqual(pastOnly.future, false);
  assert.strictEqual(core.nextTimeEvent([], now), null);
  assert.strictEqual(core.nearestDeadlineEvent(evs, now).event.at, '2026-09-30', '截止只看「截止」类型');
  assert.strictEqual(core.nearestDeadlineEvent([evt('面试', '2026-09-20T10:00')], now), null, '没有截止事件时返回 null（不是编一个）');
});

check('关键时间 UI 贯通：表单编辑器 / 表头 / 提交 / 取值口径都改读 events', () => {
  assert.ok(/id="eventEditor"/.test(html) && /id="addEventBtn"/.test(html), '记录弹窗要有关键时间编辑器与添加按钮');
  assert.ok(/function renderEventEditor\(/.test(html) && /function collectEvents\(/.test(html), '渲染与收集函数都要在');
  assert.ok(/events: collectEvents\(\)/.test(html), 'submitForm 必须把收集到的事件写进记录（漏了等于编辑器白做）');
  assert.ok(/<th>最近时间<\/th>/.test(html), '表头应从「最近安排」改为「最近时间」（它现在可能显示截止）');
  // 旧字段彻底退场：网页端不得再读 record.deadline / record.scheduleAt（这才是"单一事实源"的硬约束）
  assert.ok(!/\brecord\.deadline\b/.test(html) && !/\brecord\.scheduleAt\b/.test(html),
    '网页端仍在读 record.deadline / record.scheduleAt —— events[] 是唯一事实源');
  assert.ok(html.includes('关键时间'), '详情抽屉要有「关键时间」一行');
  assert.ok(/nextTimeEvent\(/.test(html) && /nearestDeadlineEvent\(/.test(html),
    '「取最近一条」的口径必须走共用的纯函数，不得各处自己挑');
});

// ---- v4.20.0 邮件关联：记录 → 邮件 ----
check('mailRefs：规范化（去重 / 上限 / 丢空），没有关联时是空数组', () => {
  const rec = core.normalizeRecord({
    id: 'm1', company: 'A', position: 'p', city: 'c', applicationDate: '2026-09-01',
    mailRefs: [
      { uid: 7, subject: '测评通知', from: 'hr@x.com', receivedAt: '2026-09-05T01:00:00Z', emailType: '测评', summary: '请完成测评' },
      { uid: 7, subject: '重复的同一封' },
      { subject: '只有主题' },
      {},
      null
    ]
  });
  assert.strictEqual(rec.mailRefs.length, 2, '同一 uid 去重，缺 uid 又缺主题的丢掉');
  assert.strictEqual(rec.mailRefs[0].uid, 7);
  assert.strictEqual(rec.mailRefs[0].subject, '测评通知', '先出现者胜');
  assert.strictEqual(rec.mailRefs[1].subject, '只有主题', '没有 uid 时退化为按主题去重');
  assert.deepStrictEqual(
    core.normalizeRecord({ id: 'm2', company: 'A', position: 'p', city: 'c', applicationDate: '2026-09-01' }).mailRefs,
    [], '没有邮件关联时是空数组（不是 undefined）');
  const many = core.normalizeRecord({
    id: 'm3', company: 'A', position: 'p', city: 'c', applicationDate: '2026-09-01',
    mailRefs: Array.from({ length: 60 }, (_, i) => ({ uid: i + 1, subject: `s${i + 1}` }))
  });
  assert.strictEqual(many.mailRefs.length, 50, '上限 50 条防膨胀');
  assert.strictEqual(many.mailRefs[49].uid, 60, '保留的是最近的 50 条');
});

check('linkMailToRecord：同一 uid 只留一条（重复应用同一封不堆叠），同 uid 以新值覆盖', () => {
  const rec = { id: 'r', company: 'A', timeline: [] };
  const s = { sourceUid: 12, subject: '一面邀请', from: 'hr@x.com', receivedAt: '2026-09-06T02:00:00Z', emailType: '面试邀请', summary: '请于…' };
  core.linkMailToRecord(rec, s);
  core.linkMailToRecord(rec, s);
  assert.strictEqual(rec.mailRefs.length, 1, '同一封邮件应用两次只留一条引用');
  assert.strictEqual(rec.mailRefs[0].uid, 12);
  core.linkMailToRecord(rec, { ...s, subject: '一面邀请（改期）' });
  assert.strictEqual(rec.mailRefs.length, 1);
  assert.strictEqual(rec.mailRefs[0].subject, '一面邀请（改期）', '同 uid 以新值覆盖');
  assert.ok(rec.mailRefs[0].linkedAt, '要记下关联时间');
});

check('unionMailRefs：跨设备合并取并集（只增不改的事实不该被整条 LWW 盖掉）', () => {
  const u = core.unionMailRefs([{ uid: 1, subject: 'A' }], [{ uid: 2, subject: 'B' }, { uid: 1, subject: 'A 的旧版本' }]);
  assert.deepStrictEqual(u.map(x => x.uid), [1, 2], '两端都保留、按 uid 去重');
  assert.strictEqual(u[0].subject, 'A', '冲突时先出现（本地）优先');
});

check('邮件关联 UI 贯通：应用即挂引用 / 新建记录也带 / 抽屉可展开正文 / 合并取并集', () => {
  const apply = extractFunction(html, 'applyMailSuggestion').replace(/\/\/[^\n]*/g, '');
  assert.ok(/linkMailToRecord\(rec, s\)/.test(apply), 'apply 必须把邮件挂到目标记录上（否则应用后邮件与记录再无关联）');
  const seed = extractFunction(html, 'openMailSeedDialog').replace(/\/\/[^\n]*/g, '');
  assert.ok(/mailRefs:/.test(seed), '「新建记录」路径也要带上邮件引用');
  const drawer = extractFunction(html, 'renderDrawer').replace(/\/\/[^\n]*/g, '');
  assert.ok(/相关邮件/.test(drawer) && /mail-ref-body/.test(drawer), '抽屉要能展开邮件正文');
  assert.ok(/mailArchiveEntry\(/.test(drawer), '正文必须按 mailId 从归档取（同一封只存一份）');
  assert.ok(/正文快照/.test(drawer), '取不到正文时要如实说明怎么补，而不是假装能打开');
  // v4.22.0：不再把用户甩回「邮件提醒」的待复核列表 —— 已应用的邮件本来就不在那里
  assert.ok(!/data-mail-ref=/.test(html) && !/function openMailRef\(/.test(html), '不应再有跳待复核列表的入口');
  const merge = extractFunction(html, 'mergeSyncState').replace(/\/\/[^\n]*/g, '');
  assert.ok(/unionMailRefs\(/.test(merge), 'mergeSyncState 必须对 mailRefs 取并集');
  assert.ok(/unionMailArchive\(/.test(html), '邮件归档同样要并集合并（只增不改的事实）');
  assert.ok(/mailArchive/.test(extractFunction(html, 'createEnvelope')), '归档要随加密信封同步');
});

// ---- v4.22.0 邮件正文归档与稳定标识 ----
check('mailIdOf：Message-ID 优先；缺失时用 mailbox+uidValidity+uid（UIDVALIDITY 变了就不是同一封）', () => {
  assert.strictEqual(core.mailIdOf({ messageId: 'a@x', sourceUid: 1, uidValidity: 2, mailbox: 'INBOX' }), 'mid:a@x');
  assert.strictEqual(core.mailIdOf({ sourceUid: 7, uidValidity: 9, mailbox: 'INBOX' }), 'uid:INBOX|9|7');
  assert.strictEqual(core.mailIdOf({ sourceUid: 7, uidValidity: 9 }), 'uid:INBOX|9|7', '缺 mailbox 时按 INBOX');
  assert.notStrictEqual(
    core.mailIdOf({ sourceUid: 7, uidValidity: 10, mailbox: 'INBOX' }),
    core.mailIdOf({ sourceUid: 7, uidValidity: 9, mailbox: 'INBOX' }),
    'UIDVALIDITY 变了就不是同一封 —— 这是必须把三者一起用的原因');
  assert.strictEqual(core.mailIdOf({ sourceUid: 7 }), 'uid:INBOX|0|7', '旧版 Action 没有 uidValidity 时仍给出稳定（同邮箱内）标识');
  assert.strictEqual(core.mailIdOf({}), '', '什么标识都没有 → 空串（退化为弱引用，而不是编一个 id）');
});

check('邮件归档：正文 2000 字上限 / 并集取更完整的一份 / 裁剪只淘汰未被引用的条目', () => {
  const entry = (id, body, at) => ({ mailId: id, subject: 's', textBody: body, archivedAt: at || '2026-09-14T00:00:00.000Z' });
  const long = core.sanitizeMailArchive({ 'mid:a': entry('mid:a', 'x'.repeat(3000)) });
  assert.strictEqual(long['mid:a'].textBody.length, 2000, '归档正文上限 2000（单条）');
  const u = core.unionMailArchive({ 'mid:a': entry('mid:a', 'short') }, { 'mid:a': entry('mid:a', 'a much longer body') });
  assert.strictEqual(u['mid:a'].textBody, 'a much longer body', '同一封两边都有时取更完整的那份');
  // 60 条 × 2000 字 = 120000 > 100000 预算 → 必须裁掉未被引用的最旧条目
  const big = {};
  for (let i = 0; i < 60; i += 1) big[`mid:${i}`] = entry(`mid:${i}`, 'y'.repeat(2000), `2026-09-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`);
  const pruned = core.pruneMailArchive(big, new Set(['mid:0']));
  const total = Object.values(pruned).reduce((s, e) => s + e.textBody.length, 0);
  assert.ok(total <= core.MAIL_ARCHIVE_MAX_CHARS || total === 2000, `裁剪后应落到预算内（实际 ${total}）`);
  assert.ok(pruned['mid:0'], '被引用的条目必须保留（哪怕它是最旧的）');
  assert.ok(!pruned['mid:1'], '未被引用的最旧条目先被淘汰');
  assert.deepStrictEqual(core.referencedMailIds([{ mailRefs: [{ mailId: 'mid:a' }, { mailId: '' }] }, {}]), new Set(['mid:a']));
});

// ---- v4.26.0：邮件里的链接（「开始测评」那个地址）----
// 用户诉求：看到记录就能跳去测评，不必回邮箱翻。三道墙各自足以让地址失联——HTML→文本剥掉 href、
// 归档正文只 2000 字常在末尾截掉、正文渲染成纯文本不可点。所以链接**单独成字段**，不赌正文存活。
check('sanitizeMailLinks：只认 http/https、去重、限量——注入面与脏值的唯一入口', () => {
  const urls = list => list.map(l => `${l.text}|${l.url}`).join('  ');
  const links = core.sanitizeMailLinks([
    { text: '开始测评', url: 'https://exam.example.com/s/1' },
    { text: '重复的同一个地址', url: 'https://exam.example.com/s/1' },
    { text: '脚本', url: 'javascript:alert(1)' },
    { text: '内联文档', url: 'data:text/html,<script>alert(1)</script>' },
    { text: '相对地址', url: '/local/path' },
    { text: '空', url: '' },
    null, 'not-an-object'
  ]);
  assert.strictEqual(urls(links), '开始测评|https://exam.example.com/s/1',
    `只留 http/https 的绝对地址并去重，实得：${urls(links)}`);
  const many = core.sanitizeMailLinks(Array.from({ length: core.MAIL_LINK_MAX + 6 }, (_, i) => ({ url: `https://x.com/${i}` })));
  assert.strictEqual(many.length, core.MAIL_LINK_MAX, '超出上限的丢弃（一封邮件不该塞进几十个地址）');
});

check('归档并集与回填都带上链接：链接独立于正文，不能被「正文更长者胜」吞掉', () => {
  const withLinks = { mailId: 'mid:a', subject: 's', textBody: 'short', links: [{ text: '开始测评', url: 'https://exam.example.com/s/1' }], archivedAt: '2026-09-14T00:00:00.000Z' };
  const noLinks = { mailId: 'mid:a', subject: 's', textBody: 'a much longer body', links: [], archivedAt: '2026-09-14T00:00:00.000Z' };
  const u = core.unionMailArchive({ 'mid:a': withLinks }, { 'mid:a': noLinks });
  assert.strictEqual(u['mid:a'].textBody, 'a much longer body', '正文照旧取更完整的那份');
  assert.strictEqual(u['mid:a'].links.length, 1, '链接另取并集——老归档（无该字段）不该把新端的链接盖掉');
  // 回填：v4.26.0 之前归档的邮件即使有正文也没有 links，重跑一次 Action 后同步时补上
  const archId = core.mailIdOf({ messageId: 'a@x' });
  const prev = { [archId]: { mailId: archId, subject: 's', textBody: '已有正文', links: [], archivedAt: '2026-09-01T00:00:00.000Z' } };
  const filled = core.backfillMailArchive(prev, [{ messageId: 'a@x', textBody: '新正文不该覆盖旧的', links: [{ url: 'https://exam.example.com/s/2' }] }]);
  assert.strictEqual(filled[archId].textBody, '已有正文', '正文仍然只补空，不覆盖');
  assert.strictEqual(filled[archId].links.length, 1, '但链接要补上（这正是这条路存在的意义）');
  // 体积预算把链接算进去，否则 8 条 × 400 字地址 × 100 封会悄悄顶到同步载荷上
  const heavy = { 'mid:z': { mailId: 'mid:z', textBody: 'x', links: Array.from({ length: core.MAIL_LINK_MAX }, (_, i) => ({ url: `https://x.com/${i}/${'y'.repeat(390)}` })) } };
  assert.ok(core.mailArchiveEntrySize(heavy['mid:z']) > 3000, `链接要计入条目体积（实得 ${core.mailArchiveEntrySize(heavy['mid:z'])}）`);
});

check('linkifyText：地址变可点，其余字符一律转义（这是 XSS 边界）', () => {
  const out = core.linkifyText('测评入口：https://exam.example.com/s/1。请在 3 日内完成');
  assert.ok(out.includes('<a class="text-link" href="https://exam.example.com/s/1" target="_blank" rel="noopener noreferrer">https://exam.example.com/s/1</a>'),
    `地址应渲染成可点链接，实得：${out}`);
  assert.ok(out.includes('。请在 3 日内完成'), '地址后面的句号属于正文，不能被吞进链接');
  // 只认 http/https：javascript: 只是普通文字，永远不该出现在 href 里
  assert.ok(!/href="javascript/.test(core.linkifyText('javascript:alert(1)')), 'javascript: 不得进 href');
  // 其余字符一律转义——「想让它可点」不是放松转义的理由
  const evil = core.linkifyText('<img src=x onerror=alert(1)>');
  assert.ok(!evil.includes('<img') && evil.includes('&lt;img'), `尖括号必须转义，实得：${evil}`);
  assert.ok(!core.linkifyText('<a href="https://x.com">x</a>').includes('<a href="https://x.com">'),
    '正文里的原始标签是文本，不能被当 HTML 放行');
});

check('记录详情：邮件链接是可点胶囊、正文里的地址自动可点（v4.26.0）', () => {
  const drawer = extractFunction(html, 'renderDrawer').replace(/\/\/[^\n]*/g, '');
  assert.ok(/sanitizeMailLinks\(archived && archived\.links\)/.test(drawer), '归档里的链接必须过白名单再渲染');
  assert.ok(/<a class="mail-link" href="\$\{escapeHtml\(link\.url\)\}" target="_blank" rel="noopener noreferrer"/.test(drawer),
    '链接胶囊要带 target/rel（外链必须隔离 window.opener）');
  assert.ok(/<pre>\$\{linkifyText\(body\)\}<\/pre>/.test(drawer),
    '正文不再整块 escapeHtml——否则地址还是死文本，用户照样得回邮箱复制');
  // Action 侧：抽取必须来自锚点（扫 HTML 源码会把追踪像素、src= 一起捞进来）
  const parseSrc = fs.readFileSync(path.resolve(__dirname, '../services/mail-sync/src/parse.js'), 'utf8');
  assert.ok(/function extractLinks\(/.test(parseSrc), 'Action 要抽出链接');
  assert.ok(/<a\\b\[\^>\]\*href/.test(parseSrc), '只从 <a href> 取，不扫 HTML 源码');
  assert.ok(/links: extractLinks\(html, parsed\.text \|\| ''\)/.test(parseSrc), 'parseMessage 要带回 links');
  const stateSrc = fs.readFileSync(path.resolve(__dirname, '../services/mail-sync/src/state.js'), 'utf8');
  assert.ok(/links: \(Array\.isArray\(mail\.links\)/.test(stateSrc), 'buildSuggestion 要把链接写进建议文件');
});

// ---- v4.23.0：原文默认可见 + 前瞻清单认「已完成」 ----
// 这两件事的共同教训：把「安全」做成默认门槛，用户就永远得不到那个功能；而把已经做完的事
// 继续挂在「需要关注」上，用户就会开始忽略整个面板。
check('archiveSuggestionMail：正文无条件归档（v4.23.0 起不再看同步口令）', () => {
  const sug = { messageId: 'm@x', sourceUid: 3, uidValidity: 5, mailbox: 'INBOX', subject: 's', from: 'a@x', receivedAt: '2026-09-10T01:00:00.000Z', emailType: '测评', summary: '摘要', textBody: '正文内容' };
  const arch = core.archiveSuggestionMail({}, sug);
  assert.strictEqual(arch['mid:m@x'].textBody, '正文内容', '正文必须存下来——用户要的是"点开就能看原文"');
  assert.strictEqual(arch['mid:m@x'].summary, '摘要', '摘要照旧保留');
  assert.deepStrictEqual(core.archiveSuggestionMail({}, { subject: '无标识' }), {}, '连 mailId 都算不出来时不写归档（不编 id）');
});

check('原文默认可见：归档与 Action 都不再按「是否加密」决定带不带正文（v4.23.0）', () => {
  const apply = extractFunction(html, 'applyMailSuggestion').replace(/\/\/[^\n]*/g, '');
  assert.ok(/archiveSuggestionMail\(mailArchive, s\)/.test(apply), '应用邮件时无条件归档正文');
  const seedPath = extractFunction(html, 'submitForm').replace(/\/\/[^\n]*/g, '');
  assert.ok(/archiveSuggestionMail\(mailArchive, seedSug\)/.test(seedPath), '新建记录那条路径（submitForm 里的 pendingMailSeedId 分支）同样无条件归档');
  assert.ok(!/withBody/.test(html), 'index.html 里不得再出现 withBody 门槛');
  const actionState = fs.readFileSync(path.resolve(__dirname, '../services/mail-sync/src/state.js'), 'utf8');
  assert.ok(!/withBody/.test(actionState), 'Action 侧同样不得再按密钥开关正文');
  assert.ok(/textBody: truncateForArchive\(mail\.textBody\)/.test(actionState), 'Action 一律带回正文快照');
});

check('邮件解密密钥挪到云同步弹窗，留空时回落到同步口令（v4.23.0）', () => {
  assert.ok(html.includes('id="syncMailKeyInput"'), '密钥输入框必须在「云同步」弹窗里（和口令同页才找得到）');
  assert.ok(!html.includes('id="mailCfgEncKey"'), '邮件提醒设置里不得再留一份（两个入口会各说各话）');
  assert.ok(html.includes('id="syncStorageBadge"'), '要能一眼看到云端存的是密文还是明文');
  const cand = extractFunction(html, 'mailKeyCandidates').replace(/\/\/[^\n]*/g, '');
  assert.ok(/mailState\.encKey/.test(cand) && /syncConfig\.passphrase/.test(cand), '候选顺序：本机密钥 → 同步口令');
  const sync = extractFunction(html, 'syncNow');
  assert.ok(/for \(const key of mailKeyCandidates\(\)\)/.test(sync),
    '读文件时两把都要试：只试本机密钥的话，「MAIL_ENC_KEY 与口令同一串」这个推荐配法会直接失效');
});

check('isEventSettled：完成动作 / 更晚的里程碑 / 当前阶段完成都算了结；未完成的当天安排仍要提醒', () => {
  const dl = evt(DL, dayOffset(-3, NOW));
  const itv = evt('面试', `${dayOffset(-3, NOW)}T09:00`);
  // ① 完成动作覆盖（完成日 ≥ 事件日）——面试当天忘了标、次日补标，一样算了结
  assert.strictEqual(core.isEventSettled({ timeline: [{ stage: 'AI面试', at: dayOffset(-3, NOW), done: true, doneAt: dayOffset(-1, NOW) }] }, itv), true);
  assert.strictEqual(core.isEventSettled({ timeline: [{ stage: '测评', at: dayOffset(-3, NOW), done: true, doneAt: dayOffset(-3, NOW) }] }, dl), true, '截止同样适用');
  assert.strictEqual(core.isEventSettled({ timeline: [{ stage: '投递', at: dayOffset(-9, NOW), done: true, doneAt: dayOffset(-9, NOW) }] }, itv), false,
    '完成日早于事件日 → 那次完成不是冲它来的，仍要提醒');
  // ② 流程走到更晚的里程碑（用户没点过「标记完成」时的老习惯）
  assert.strictEqual(core.isEventSettled({ timeline: [{ stage: 'AI面试', at: dayOffset(-3, NOW) }, { stage: '二面', at: dayOffset(1, NOW) }] }, itv), true);
  // ② 刻意不管截止：硬期限的逾期不因"后来推进了"而变成不需要知道
  assert.strictEqual(core.isEventSettled({ timeline: [{ stage: '测评', at: dayOffset(2, NOW) }] }, dl), false);
  // ③（v4.27.0）当前阶段（末条里程碑）完成 → 该记录的**截止**一律了结，对未来的截止也成立：
  // 网申这一步都做完了，"网申截止还剩 2 天"只是催人（用户实测反馈的原场景）。
  assert.strictEqual(core.isEventSettled({ timeline: [{ stage: '网申投递', at: dayOffset(-5, NOW), done: true, doneAt: dayOffset(-5, NOW) }] }, evt(DL, dayOffset(2, NOW))), true,
    '末条完成 → 名下的截止（哪怕还剩 2 天）已了结');
  // ③ 只看**末条**：更早的里程碑完成不代表当前阶段的截止无效（一面完成、笔试截止仍然要赶）
  assert.strictEqual(core.isEventSettled({ timeline: [{ stage: '已投递', at: dayOffset(-9, NOW), done: true, doneAt: dayOffset(-9, NOW) }, { stage: '笔试', at: dayOffset(-2, NOW) }] }, evt(DL, dayOffset(2, NOW))), false,
    '只有末条完成才静音：推进到下一阶段后截止自动恢复');
  assert.strictEqual(core.isEventSettled({ timeline: [{ stage: '测评', at: dayOffset(-3, NOW), done: true, doneAt: dayOffset(-3, NOW) }, { stage: '笔试', at: dayOffset(-1, NOW) }] }, evt(DL, dayOffset(-3, NOW))), true,
    '历史同日阶段已完成时，新增后续未完成阶段不得让旧截止重新逾期');
  assert.strictEqual(core.isEventSettled({
    mailRefs: [{ mailId: 'mail-ai', emailType: '面试邀请' }],
    timeline: [{ stage: 'AI面试', at: dayOffset(-5, NOW), done: true, doneAt: dayOffset(-4, NOW) }, { stage: '笔试', at: dayOffset(-1, NOW) }]
  }, { type: DL, at: dayOffset(-3, NOW), mailId: 'mail-ai' }), true,
    '旧事件没有关联字段时，应按 mailId + 邮件类型回推已完成阶段');
  assert.strictEqual(core.isEventSettled({
    mailRefs: [{ mailId: 'mail-assessment', emailType: '测评', receivedAt: `${dayOffset(-5, NOW)}T08:00:00Z` }],
    timeline: [{ stage: '测评', at: dayOffset(-5, NOW), done: true, doneAt: dayOffset(-4, NOW) }, { stage: '笔试', at: dayOffset(-1, NOW) }]
  }, { type: DL, at: dayOffset(-3, NOW), mailId: 'mail-assessment' }), true,
    '旧测评截止应映射到已完成的测评阶段，而不是后续未完成的笔试');
  assert.strictEqual(core.isEventSettled({
    mailRefs: [{ mailId: 'mail-hr', emailType: '面试邀请', receivedAt: '2026-10-10T07:00:00Z' }],
    timeline: [
      { id: 'm1', stage: '一面', at: '2026-09-29', done: true, doneAt: '2026-09-29' },
      { id: 'm2', stage: '二面', at: '2026-10-08', done: true, doneAt: '2026-10-08' },
      { id: 'm3', stage: 'HR面', at: '2026-10-14', done: false, doneAt: '' }
    ]
  }, { type: '面试', at: '2026-10-14T15:30', mailId: 'mail-hr' }), false,
    'HR 面事件必须按事件日期匹配 HR 面，不能被已完成二面覆盖');
  // ③ 只对截止生效：未来的面试安排不因当前阶段完成而消失（它仍是日历上的事实）
  assert.strictEqual(core.isEventSettled({ timeline: [{ stage: '测评', at: dayOffset(-5, NOW), done: true, doneAt: dayOffset(-5, NOW) }] }, evt('面试', `${dayOffset(1, NOW)}T09:00`)), false,
    '规则③不吞未来的面试安排');
  // 边界：里程碑日期 = 事件当天（今天 9:00 的面试、还没标记完成）→ 那正是该提醒的，不能被吞掉
  const todayItv = evt('面试', `${dayOffset(0, NOW)}T09:00`);
  assert.strictEqual(core.isEventSettled({ timeline: [{ stage: '一面', at: dayOffset(0, NOW) }] }, todayItv), false, '严格大于：同一天不算被越过');
  assert.strictEqual(core.isEventSettled({ timeline: [] }, itv), false);
  assert.strictEqual(core.isEventSettled({}, { at: '' }), false, '缺事件日期不做判断');
});

check('未来安排 / 需要关注：已了结的事件不再出现，未了结的照旧提醒（v4.23.0）', () => {
  const recs = [
    { id: 'done', company: '招商银行', position: '数字金融岗', stage: 'AI面试', events: [evt('面试', `${dayOffset(-3, NOW)}T09:00`)], timeline: [{ stage: 'AI面试', at: dayOffset(-3, NOW), done: true, doneAt: dayOffset(-2, NOW) }] },
    { id: 'open', company: 'A', position: 'p', stage: 'AI面试', events: [evt('面试', `${dayOffset(-3, NOW)}T09:00`)], timeline: [{ stage: 'AI面试', at: dayOffset(-3, NOW) }] }
  ];
  assert.deepStrictEqual(core.collectScheduleEvents(recs, NOW, 6).map(e => e.record.id), ['open'], '标记完成的面试退出「未来安排」');
  const alerts = core.collectAlerts(recs, NOW, 10);
  assert.ok(alerts.some(a => a.id === 'open'), '未完成的逾期面试仍要进「需要关注」');
  assert.ok(!alerts.some(a => a.id === 'done'), '已完成的不得再进「需要关注」（否则面板会被做掉的事占满）');
});

check('v4.27.0 规则③贯通：当前阶段完成 → 未来截止退出未来安排与需要关注；推进后恢复', () => {
  const dlAt = dayOffset(2, NOW);
  const applied = { id: 'applied', company: '山岚智能', position: '算法工程师', stage: '网申投递', events: [evt(DL, dlAt)], timeline: [{ stage: '网申投递', at: dayOffset(-5, NOW), done: true, doneAt: dayOffset(-5, NOW) }] };
  const advanced = { ...applied, id: 'advanced', stage: '笔试', timeline: [applied.timeline[0], { stage: '笔试', at: dayOffset(-1, NOW) }] };
  const open = { id: 'open', company: 'B', position: 'p', stage: '已投递', events: [evt(DL, dlAt)], timeline: [{ stage: '已投递', at: dayOffset(-5, NOW) }] };
  assert.deepStrictEqual(core.collectScheduleEvents([applied, open], NOW, 6).map(e => e.record.id), ['open'], '完成态的截止退出「未来安排」');
  assert.ok(!core.collectAlerts([applied, open], NOW, 10).some(a => a.id === 'applied'), '完成态的截止不再进「需要关注」（不再「还剩 2 天」）');
  assert.ok(core.collectAlerts([applied, open], NOW, 10).some(a => a.id === 'open'), '未完成的截止照旧提醒');
  // 推进到下一阶段后末条不再是 done，截止自动恢复（规则③的语义边界，已在方案里与用户确认）
  assert.ok(core.collectScheduleEvents([advanced, open], NOW, 6).some(e => e.record.id === 'advanced'), '推进后截止恢复出现');
});

check('collectScheduleEvents / collectAlerts：同一封邮件的多岗位同场安排合并为一条（v4.31.0）', () => {
  // 一封笔试邮件应用到同公司两个岗位：两条记录各有一条同 mailId 的截止 + 笔试测评事件
  const mkRec = (id, pos, org) => ({
    id, company: '山岚智能', position: pos, orgUnit: org, stage: '笔试',
    applicationDate: dayOffset(-9, NOW),
    events: [evt(DL, dayOffset(2, NOW), `ev-dl-${id}`), evt('笔试测评', `${dayOffset(3, NOW)}T19:00`, `ev-ex-${id}`)],
    // 时间线只有投递里程碑：不能放「笔试」里程碑——规则②（更晚的里程碑越过事件）
    // 会把逾期笔试判成已了结，逾期提醒就测不到了
    timeline: [{ stage: '网申投递', at: dayOffset(-9, NOW) }]
  });
  const withMail = [mkRec('p1', '算法', '杭州研究院'), mkRec('p2', '后端', '成都研究所')].map((r, i) => ({
    ...r,
    events: r.events.map(ev => ({ ...ev, mailId: 'mid:exam' }))
  }));
  // 前瞻清单：同场安排聚合成一条，_positions 带全部岗位（含机构）
  const schedule = core.collectScheduleEvents(withMail, NOW, 50);
  const dlEntries = schedule.filter(e => e.type === '截止');
  assert.strictEqual(dlEntries.length, 1, '两条同邮件截止聚合成一条');
  assert.deepStrictEqual(dlEntries[0]._positions, ['山岚智能 算法（杭州研究院）', '山岚智能 后端（成都研究所）'], '聚合条目带岗位清单');
  const examEntries = schedule.filter(e => e.type === '笔试测评');
  assert.strictEqual(examEntries.length, 1, '笔试同场安排同样聚合');
  // 需要关注：截止临期提醒合并为一条「等 2 个岗位」；不同邮件不合并
  const alerts = core.collectAlerts(withMail, NOW, 10);
  const dlAlerts = alerts.filter(a => a.text.includes('截止'));
  assert.strictEqual(dlAlerts.length, 1, '同邮件截止提醒只出一条');
  assert.ok(dlAlerts[0].text.includes('等 2 个岗位'), '合并提醒标注岗位数');
  assert.ok(dlAlerts[0].text.includes('山岚智能'), '合并提醒带公司名');
  // 对照组：不同邮件（不同 mailId）→ 两条独立提醒
  const separate = withMail.map((r, i) => ({ ...r, events: r.events.map(ev => ({ ...ev, mailId: `mid:exam-${i}` })) }));
  assert.strictEqual(core.collectAlerts(separate, NOW, 10).filter(a => a.text.includes('截止')).length, 2, '不同邮件的截止提醒不合并');
  // 逾期笔试提醒合并；无 mailId 的手填事件保持原样式
  const overduePair = withMail.map(r => ({
    ...r,
    events: r.events.map(ev => ({ ...ev, at: `${dayOffset(-3, NOW)}T19:00`, allDay: false }))
  }));
  const overdueAlerts = core.collectAlerts(overduePair, NOW, 10).filter(a => a.text.includes('笔试测评时间已过'));
  assert.strictEqual(overdueAlerts.length, 1, '同邮件逾期笔试提醒合并为一条');
  assert.ok(overdueAlerts[0].text.includes('等 2 个岗位') && overdueAlerts[0].text.includes('阶段未推进'), '合并逾期提醒带岗位数与新文案');
  // 导出日历：聚合后只剩一条 VEVENT，描述里必须列清这次笔试牵动哪几个岗位——
  // 否则导进系统日历后只看到「山岚智能 · 笔试测评」，另外两个岗位凭空消失。
  const ics = core.buildIcs(examEntries);
  const unfolded = ics.replace(/\r\n[ \t]/g, '');
  assert.strictEqual((ics.match(/BEGIN:VEVENT/g) || []).length, 1, '两个岗位的同场笔试只导出一条日程');
  assert.ok(/涉及岗位：山岚智能 算法（杭州研究院）、山岚智能 后端（成都研究所）/.test(unfolded),
    'ICS 描述里要列出涉及的全部岗位（折行还原后仍应是完整一行）');
  assert.deepStrictEqual(validateIcs(ics).problems, [], '聚合描述变长后仍须满足 RFC 5545（75 octets 折行）');
});

check('buildMonthGrid：行数自适应（4~6 行）、周一起始、跨月补位带 inMonth 标记', () => {
  // 2026-09-01 是周二：周一开头的首行要补 1 格 8 月；9 月 30 天 → (1+30)/7 上取整 = 5 行 35 格
  const cells = core.buildMonthGrid(2026, 8, new Date('2026-09-15T12:00:00'));
  assert.strictEqual(cells.length, 35, '行数自适应：2026-09 恰好 5 行（35 格），不再固定 42 格撑高度');
  assert.strictEqual(cells[0].iso, '2026-08-31', '2026-09-01 是周二，首格补周一 8/31');
  assert.strictEqual(cells[0].inMonth, false);
  assert.strictEqual(cells[1].iso, '2026-09-01', '第 2 格起是当月 1 号');
  assert.strictEqual(cells.filter(c => c.inMonth).length, 30, '当月恰好 30 格');
  assert.strictEqual(cells.filter(c => c.day === 1 && c.inMonth).length, 1);
  assert.strictEqual(cells[34].iso, '2026-10-04', '末格补到 10 月');
  // 2026-02：周日开头（补 6 格）、28 天 → 5 行；2027-02 恰好周一起始 + 28 天 → 4 行整
  assert.strictEqual(core.buildMonthGrid(2026, 1, new Date('2026-02-10T12:00:00')).length, 35, '2026-02 是 5 行');
  assert.strictEqual(core.buildMonthGrid(2027, 1, new Date('2027-02-10T12:00:00')).length, 28, '2027-02 恰好 4 行整，不再多出空行');
  // isToday 用传入的 now 判定，不偷读系统时钟（否则测试结果随时区/日期漂移）
  const withToday = core.buildMonthGrid(2026, 8, new Date('2026-09-10T12:00:00'));
  assert.deepStrictEqual(withToday.filter(c => c.isToday).map(c => c.iso), ['2026-09-10'], 'isToday 恰好标中一天');
  assert.deepStrictEqual(core.buildMonthGrid('x', null), [], '非法入参返回空数组而不是抛错');
});

check('collectCalendarEvents：全量条目含已了结（日历是事实视图）、按日分组字段齐、排序稳定', () => {
  const NOW2 = new Date('2026-09-15T12:00:00');
  const recs = [
    // 已完成的网申 + 还剩 2 天的截止：规则③判定 settled，日历照列、打标记
    { id: 'r1', company: '山岚智能', position: '算法', stage: '网申投递', events: [evt(DL, '2026-09-17'), evt('面试', '2026-09-18T14:00')], timeline: [{ stage: '网申投递', at: '2026-09-10', done: true, doneAt: '2026-09-10' }] },
    // 已过且没人处理的逾期面试：overdue 标记给渲染层标红
    { id: 'r2', company: 'B', position: 'p', stage: 'AI面试', events: [evt('面试', '2026-09-10T09:00')], timeline: [{ stage: 'AI面试', at: '2026-09-09' }] },
    // 终态记录的事件全部 terminal（渲染层灰显）
    { id: 'r3', company: 'C', position: 'p', stage: '已结束', events: [evt(DL, '2026-09-20')], timeline: [{ stage: '已结束', at: '2026-09-14' }] }
  ];
  const items = core.collectCalendarEvents(recs, NOW2);
  assert.strictEqual(items.length, 4, '三条记录四个事件全量返回（settled 也在内）');
  const r1dl = items.find(i => i.record.id === 'r1' && i.kind === 'deadline');
  assert.strictEqual(r1dl.date, '2026-09-17');
  assert.strictEqual(r1dl.at instanceof Date, true, '日历条目提供本地 Date 供 ICS 使用');
  assert.strictEqual(r1dl.time, '', '全天事件 time 为空串');
  assert.strictEqual(r1dl.settled, true, '规则③：当前阶段完成 → 截止 settled');
  assert.strictEqual(r1dl.overdue, false, 'settled 不算逾期');
  const r1itv = items.find(i => i.record.id === 'r1' && i.kind === 'start');
  assert.strictEqual(r1itv.time, '14:00', '定时事件带 HH:mm');
  assert.strictEqual(r1itv.settled, false, '未来的面试不因网申完成而消失');
  assert.strictEqual(r1itv.kind, 'start');
  const r2itv = items.find(i => i.record.id === 'r2');
  assert.strictEqual(r2itv.past, true);
  assert.strictEqual(r2itv.overdue, true, '已过未处理 → 渲染层标红');
  const r3dl = items.find(i => i.record.id === 'r3');
  assert.strictEqual(r3dl.terminal, true, '终态记录带 terminal 标记');
  assert.strictEqual(r3dl.overdue, false, '终态不报逾期');
  // 排序：日期升序 → 全天在前 → 时刻升序；9/17 截止（全天）排在 9/18 14:00 面试之前
  assert.deepStrictEqual(items.map(i => `${i.record.id}:${i.type}`), ['r2:面试', 'r1:截止', 'r1:面试', 'r3:截止']);
  assert.deepStrictEqual(core.collectCalendarEvents([], NOW2), [], '空台账返回空数组');
});

check('aggregateCalendarItems：同邮件同日同类型聚合，其余透传（v4.31.0）', () => {
  const mk = (rid, mailId, date, opts = {}) => ({
    date,
    time: opts.time || '',
    type: opts.type || '笔试测评',
    kind: opts.kind || 'start',
    record: { id: rid, company: '山岚智能', position: `岗位${rid}`, orgUnit: opts.orgUnit || '' },
    event: { id: `ev-${rid}`, type: opts.type || '笔试测评', at: date, mailId: mailId || '' },
    allDay: !opts.time,
    settled: !!opts.settled,
    past: !!opts.past,
    overdue: !!opts.overdue,
    terminal: !!opts.terminal
  });
  const NOW2 = new Date('2026-09-15T12:00:00');
  const recs = [
    { id: 'a', company: '山岚智能', position: '算法', stage: '笔试', events: [evt('笔试测评', '2026-09-17T19:00')], timeline: [{ stage: '笔试', at: '2026-09-14' }] },
    { id: 'b', company: '山岚智能', position: '后端', stage: '笔试', events: [evt('笔试测评', '2026-09-17T19:00')], timeline: [{ stage: '笔试', at: '2026-09-14' }] }
  ];
  // 同一封邮件（同 mailId）写给两个岗位：聚合为一条，携带两条记录
  const mailItems = core.aggregateCalendarItems(core.collectCalendarEvents(recs.map((r, i) => ({
    ...r, events: r.events.map(ev => ({ ...ev, mailId: 'mid:exam-1' }))
  })), NOW2));
  assert.strictEqual(mailItems.length, 1, '同 mailId 同日同类型 → 一条聚合条目');
  assert.strictEqual(mailItems[0].aggregate.total, 2, '聚合条目带岗位数');
  assert.deepStrictEqual(mailItems[0].aggregate.records.map(r => r.id), ['a', 'b'], '聚合条目携带全部关联记录');
  assert.deepStrictEqual(mailItems[0].aggregate.orgUnits, [], 'orgUnit 去重列表（空则空）');
  // 不同邮件不合并：mailId 不同 → 两条独立
  const twoMails = core.aggregateCalendarItems([
    mk('a', 'mid:1', '2026-09-17', { time: '19:00' }),
    mk('b', 'mid:2', '2026-09-17', { time: '19:00' })
  ]);
  assert.strictEqual(twoMails.length, 2, '不同邮件的同日同类型不合并');
  // 无 mailId（手填）透传，且单条同邮件也不套聚合壳
  const plain = core.aggregateCalendarItems([mk('a', '', '2026-09-17', { time: '19:00' }), mk('a', 'mid:1', '2026-09-18', { time: '10:00' })]);
  assert.strictEqual(plain.length, 2, '无 mailId 与单条均透传');
  assert.strictEqual(plain[0].aggregate, null, '透传条目 aggregate 为 null');
  // 部分完成：一条 terminal → 聚合条目不灰显但带进度
  const partial = core.aggregateCalendarItems([
    mk('a', 'mid:1', '2026-09-17', { settled: false }),
    mk('b', 'mid:1', '2026-09-17', { terminal: true })
  ]);
  assert.strictEqual(partial.length, 1);
  assert.strictEqual(partial[0].aggregate.doneCount, 1, '已完成 1/2');
  assert.strictEqual(partial[0].settled, false, '部分完成不算全部完成');
  // 排序位置保持在首次出现处（输入已按 collectCalendarEvents 的规则排好序，聚合不重排）
  const mixed = core.aggregateCalendarItems([
    mk('b', '', '2026-09-17', { time: '09:00' }),
    mk('a', 'mid:1', '2026-09-18', { time: '19:00' }),
    mk('c', 'mid:1', '2026-09-18', { time: '19:00' })
  ]);
  assert.strictEqual(mixed.length, 2, '聚合后 3 条变 2 条');
  assert.strictEqual(mixed[0].date, '2026-09-17', '无邮件条目保持在 9/17 的位置');
  assert.strictEqual(mixed[1].aggregate.total, 2, '聚合条目保持在首次出现的 9/18');
});

check('collectCalendarExportEvents：全量 / 本月 / 当日 / 未完成范围复用日历事实事件', () => {
  const now = new Date('2026-09-15T12:00:00');
  const recs = [
    { id: 'done', company: 'A', position: '岗位A', stage: '一面', events: [evt('面试', '2026-09-10T10:00')], timeline: [{ stage: '一面', at: '2026-09-10', done: true, doneAt: '2026-09-10' }] },
    { id: 'open', company: 'B', position: '岗位B', stage: '二面', events: [evt('面试', '2026-09-20T10:00')], timeline: [{ stage: '二面', at: '2026-09-01' }] },
    { id: 'ended', company: 'C', position: '岗位C', stage: '已结束', events: [evt(DL, '2026-10-02')], timeline: [{ stage: '已结束', at: '2026-09-01', outcome: 'withdrawn' }] }
  ];
  const all = core.collectCalendarExportEvents(recs, { mode: 'all', now });
  assert.strictEqual(all.length, 3, '全量保留历史完成、未来未完成及已结束事件');
  assert.strictEqual(core.collectCalendarExportEvents(recs, { mode: 'month', year: 2026, month: 8, now }).length, 2, '本月按事件本地日期筛选');
  assert.deepStrictEqual(core.collectCalendarExportEvents(recs, { mode: 'day', date: '2026-09-10', now }).map(item => item.record.id), ['done']);
  assert.deepStrictEqual(core.collectCalendarExportEvents(recs, { mode: 'open', now }).map(item => item.record.id), ['open'], '仅未完成排除完成及终态');
  assert.strictEqual(core.collectCalendarExportEvents(recs, { mode: 'bad', now }).length, 3, '未知模式安全回退为全部');
});

check('backfillMailArchive：只用建议里的正文补空归档，绝不覆盖已有正文（v4.23.1）', () => {
  const sug = (id, body) => ({ messageId: id, sourceUid: 1, uidValidity: 1, mailbox: 'INBOX', subject: 's', textBody: body });
  const empty = { mailId: 'mid:a@x', subject: 's', summary: '摘要', textBody: '', archivedAt: '2026-09-14T00:00:00.000Z' };
  const filled = core.backfillMailArchive({ 'mid:a@x': empty }, [sug('a@x', '测评通知正文')]);
  assert.strictEqual(filled['mid:a@x'].textBody, '测评通知正文', '空正文要用建议里的正文补上');
  assert.strictEqual(filled['mid:a@x'].archivedAt, '2026-09-14T00:00:00.000Z', '保留原归档时间（并集取"更完整"与裁剪顺序都依赖它）');
  assert.strictEqual(filled['mid:a@x'].summary, '摘要', '其余字段不动');
  // 已有正文的条目不得被覆盖：并集那边"取更完整的一份"才是唯一入口
  const kept = core.backfillMailArchive({ 'mid:a@x': { ...empty, textBody: '原有正文' } }, [sug('a@x', '另一份更长的正文…')]);
  assert.strictEqual(kept['mid:a@x'].textBody, '原有正文');
  // 没有归档条目 / 建议里没正文 → 不凭空造条目（编出来的归档会让抽屉假装有原文）
  assert.deepStrictEqual(core.backfillMailArchive({}, [sug('a@x', '正文')]), {}, '没有条目就不新建');
  assert.strictEqual(core.backfillMailArchive({ 'mid:a@x': empty }, [sug('a@x', '')])['mid:a@x'].textBody, '', '建议里没正文时保持原样');
  assert.deepStrictEqual(core.backfillMailArchive(undefined, undefined), {}, '入参缺失不报错');
});

check('回填真的接在同步链路上：syncNow 合并归档后、裁剪之前调用（v4.23.1）', () => {
  const sync = extractFunction(html, 'syncNow').replace(/\/\/[^\n]*/g, '');
  const backfillAt = sync.indexOf('backfillMailArchive(mailArchive, mailRawSuggestions)');
  const pruneAt = sync.indexOf('pruneMailArchive(mailArchive, referencedMailIds(records))');
  assert.ok(backfillAt > -1, 'syncNow 必须调用 backfillMailArchive（否则旧邮件的正文永远补不上：已应用的邮件不会再进待复核队列）');
  assert.ok(pruneAt > backfillAt, '回填必须在裁剪之前——否则体积预算按补正文前的大小算，会多留/少留条目');
});

check('findUpcomingDeadlines：测评做完之后，那封邮件给的截止不再倒计时（v4.23.0）', () => {
  const recs = [
    { id: 'settled', company: 'A', position: 'p', stage: '测评', events: [evt(DL, dayOffset(-1, NOW))], timeline: [{ stage: '测评', at: dayOffset(-1, NOW), done: true, doneAt: dayOffset(0, NOW) }] },
    { id: 'live', company: 'B', position: 'p', stage: '测评', events: [evt(DL, dayOffset(-1, NOW))], timeline: [{ stage: '测评', at: dayOffset(-1, NOW) }] }
  ];
  assert.deepStrictEqual(core.findUpcomingDeadlines(recs, NOW, 3).map(h => h.record.id), ['live']);
});

check('normalizeRecord companyType：白名单校验，老数据与非法值一律归「未设置」', () => {
  // 老数据（v4.5.0 之前，完全没有该字段）→ ''，且不报错、其余字段零丢失
  // 这里用 referral 当"既有字段"的代表：它和 batch/channel 同属 v4.4.0 那批新增字段，
  // 但 batch 与 channel 已在 v4.11.0 删除（机构 orgUnit 接替了 batch 的区分职责），
  // referral 承载的是具体的人与联系方式，与「渠道=内推」这种分类标签不是一回事，刻意保留。
  const legacy = core.normalizeRecord({ id: 'old2', company: '星海科技', position: '产品', city: '上海', applicationDate: '2026-09-01', stage: '一面', referral: '张三', intent: 3 });
  assert.strictEqual(legacy.companyType, '');
  assert.strictEqual(legacy.referral, '张三', '既有字段不受新字段影响');
  assert.strictEqual(legacy.intent, 3);
  // 三个合法档位原样保留
  for (const type of ['央国企', '私企', '外企']) {
    assert.strictEqual(core.normalizeRecord({ company: 'x', companyType: type }).companyType, type);
  }
  // 非法值一律归 ''：自由文本、近似写法、null、数字、带空格
  // 注意「民营企业」**不在**这个清单里 —— v4.11.0 起它是「私企」的旧写法别名（读时迁移）。
  // 把它归 '' 才是 bug：用户的老数据会静默从企业性质统计里消失，而界面上看不出任何异常。
  // 别名表与迁移行为由前面那条「企业性质改名（民企→私企）」专门盯。
  for (const bad of ['国企', '央企', 'state-owned', null, undefined, 0, 1, {}, '央国企 ']) {
    const got = core.normalizeRecord({ company: 'x', companyType: bad }).companyType;
    // '央国企 ' 带尾空格应被 trim 后接受，其余全部归 ''
    assert.strictEqual(got, bad === '央国企 ' ? '央国企' : '', `companyType=${JSON.stringify(bad)} 应归一，实际 ${JSON.stringify(got)}`);
  }
});

console.log('hidden 与 display 的冲突守卫（防「幽灵占位 + 吞点击」）');
// 作者层的 display 会覆盖 UA 的 [hidden]{display:none}。凡是被 hidden 切换、自身又设了 display 的容器，
// 必须显式补一条 [hidden] 守卫，否则关闭态仍然占位并拦截点击（.view 早有守卫，.drawer/.insights-body 曾漏）。
check('被 hidden 切换且设了 display 的容器都有 [hidden]{display:none} 守卫', () => {
  const styleStart = html.indexOf('<style>');
  const styleEnd = html.indexOf('</style>');
  // 必须先去掉注释：注释里常出现「display:none」「[hidden]」这类字样，会把选择器解析污染
  const css = html.slice(styleStart, styleEnd).replace(/\/\*[\s\S]*?\*\//g, '');
  const setsDisplay = new Set();   // 设了非 none display 的选择器
  const hiddenGuards = new Set();  // 形如 .x[hidden] / #x[hidden] 的守卫目标
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let match;
  while ((match = ruleRe.exec(css)) !== null) {
    const selectors = match[1].split(',').map(s => s.trim()).filter(Boolean);
    const body = match[2];
    const displayNone = /(?:^|;|\s)display:\s*none/.test(body);
    const displayOther = /(?:^|;|\s)display:\s*(?!none)[a-z-]+/i.test(body);
    for (const sel of selectors) {
      if (displayOther && !sel.includes('[hidden]')) setsDisplay.add(sel);
      if (displayNone && sel.includes('[hidden]')) {
        const guardMatch = /^([.#][\w-]+)\[hidden\]$/.exec(sel);
        if (guardMatch) hiddenGuards.add(guardMatch[1]);
      }
    }
  }
  // 目标元素：① HTML 上带 hidden 属性的；② JS 里通过 $('#id').hidden 切换的（HTML 上未必有初始属性）
  const targets = [];
  const pushTarget = (id, classes) => targets.push({ id, classes });
  const hiddenAttrRe = /<([a-z]+)([^>]*\shidden)([^>]*)>/gi;
  while ((match = hiddenAttrRe.exec(html)) !== null) {
    const attrs = `${match[2]}${match[3]}`;
    const id = /id="([\w-]+)"/.exec(attrs);
    const cls = /class="([^"]+)"/.exec(attrs);
    pushTarget(id ? id[1] : null, cls ? cls[1].trim().split(/\s+/) : []);
  }
  const jsBody = html.slice(html.indexOf('<script>'));
  const jsHiddenIds = new Set();
  const jsRe = /\$\('#([\w-]+)'\)\s*\.\s*hidden\s*=/g;
  while ((match = jsRe.exec(jsBody)) !== null) jsHiddenIds.add(match[1]);
  for (const id of jsHiddenIds) {
    const tagRe = new RegExp(`<[a-z]+[^>]*\\sid="${id}"[^>]*>`, 'i');
    const tagMatch = tagRe.exec(html);
    const cls = tagMatch ? /class="([^"]+)"/.exec(tagMatch[0]) : null;
    pushTarget(id, cls ? cls[1].trim().split(/\s+/) : []);
  }
  // 由 JS 变量间接切换（如 body.hidden = showGuide、details.hidden = compact）的容器：显式登记，避免漏检。
  // 这两个都设了作者层 display，是「幽灵占位 + 吞点击」的高危对象。
  pushTarget('insightsBody', ['insights-body']);
  pushTarget('insightDetails', ['insight-details']);

  const problems = [];
  for (const target of targets) {
    const keys = [...(target.id ? [`#${target.id}`] : []), ...target.classes.map(c => `.${c}`)];
    for (const key of keys) {
      if (setsDisplay.has(key) && !hiddenGuards.has(key)) {
        problems.push(`${key} 设了 display 却没有 ${key}[hidden]{display:none} 守卫`);
      }
    }
  }
  assert.deepStrictEqual(problems, []);
  // 守卫本身也要真的被识别到（防止解析漏判导致空过）
  assert.ok(hiddenGuards.has('.view'), '.view 的守卫应被识别到');
  assert.ok(hiddenGuards.has('.drawer'), '.drawer 的守卫应被识别到');
  assert.ok(hiddenGuards.has('.insights-body'), '.insights-body 的守卫应被识别到');
  assert.ok(targets.length >= 8, `应扫到足够多的 hidden 目标，实际 ${targets.length}`);
});

console.log('v4.8.0 投递记录独立视图：路由 / 导航 / 命令面板 / 视图容器');

check('投递记录视图容器存在，且位于总览之后、我的简历之前（与导航顺序一致）', () => {
  // v4.12.0：岗位库视图已删除，records 的下一个视图变成 resume。
  // 这条断言的价值不在于"顺序好不好看"，而在于视图容器的先后必须与导航一致 ——
  // 不一致时键盘 Tab 与读屏器的浏览顺序会和侧栏显示的顺序对不上，且没有任何报错。
  const overview = html.indexOf('data-view="overview"');
  const records = html.indexOf('data-view="records"');
  const resume = html.indexOf('data-view="resume"');
  assert.ok(overview > 0 && records > 0 && resume > 0, '三个视图容器都应存在');
  assert.ok(overview < records && records < resume, `顺序应为 overview < records < resume，实际 ${overview} / ${records} / ${resume}`);
  assert.ok(!html.includes('data-view="jobPool"'), '岗位库视图应已删除');
  // 记录视图默认隐藏，靠既有的 .view[hidden]{display:none} 守卫（下方 hidden 守卫会复核）
  assert.ok(/<div class="view" data-view="records" hidden>/.test(html), 'records 视图初始应带 hidden');
});

check('记录面板迁移后所有既有 id 原样保留（els 映射与事件绑定零改动的前提）', () => {
  // 迁移的铁律：id 一个都不能变，否则 els.* / addEventListener 全部失联
  const ids = ['records', 'resultCaption', 'viewTableBtn', 'viewBoardBtn', 'searchInput', 'stageFilter', 'sortSelect', 'groupToggle', 'recordsTableScroll', 'recordBody', 'boardView', 'boardCols', 'emptyState'];
  const missing = ids.filter(id => !new RegExp(`id="${id}"`).test(html));
  assert.deepStrictEqual(missing, [], `记录面板缺失 id：${missing.join(', ')}`);
  // 这些 id 都必须落在 records 视图容器内（而不是散落到别处）
  const recStart = html.indexOf('data-view="records"');
  const recEnd = html.indexOf('data-view="resume"');   // v4.12.0：岗位库删除后，右边界换成下一个视图
  const recSlice = html.slice(recStart, recEnd);
  const outside = ids.filter(id => !recSlice.includes(`id="${id}"`));
  assert.deepStrictEqual(outside, [], `这些 id 不在 records 视图内：${outside.join(', ')}`);
});

check('VIEW_META 新增 records、overview 副标题不再提「台账」', () => {
  const start = html.indexOf('const VIEW_META = {');
  assert.ok(start > -1, '未找到 VIEW_META');
  const end = html.indexOf('};', start);
  const meta = new Function(`return ${html.slice(start + 'const VIEW_META = '.length, end + 1)};`)();
  assert.ok(meta.records, 'VIEW_META 应有 records 项');
  assert.strictEqual(meta.records.title, '投递记录');
  assert.strictEqual(meta.records.kicker, 'PIPELINE');
  assert.ok(/看板|表格/.test(meta.records.subtitle), 'records 副标题应点出表格/看板双视图');
  assert.ok(!meta.overview.subtitle.includes('台账'), '台账已移出总览，overview 副标题不应再提「台账」');
});

check('ROUTE_ALIASES：records 恢复为独立视图，upcoming 随面板迁去日历', () => {
  const line = html.split('\n').find(l => l.includes('const ROUTE_ALIASES ='));
  assert.ok(line, '未找到 ROUTE_ALIASES');
  const aliases = new Function(`return ${/\{.*\}/.exec(line)[0]};`)();
  assert.strictEqual(aliases.records, 'records', '#/records 应解析到 records 视图本身，而非重定向到 overview');
  // v4.29.0：未来安排面板从总览迁入日历页，旧书签 #/upcoming 跟着去新家
  assert.strictEqual(aliases.upcoming, 'calendar', '未来安排随面板搬进日历页，旧书签应重定向过去');
  assert.strictEqual(aliases.overview, 'overview');
});

check('导航 7 项且顺序为 总览 / 日历 / 投递记录 / Offer / 邮件提醒 / 我的简历 / 工具', () => {
  const navStart = html.indexOf('<nav class="sidebar-nav">');
  const navEnd = html.indexOf('</nav>', navStart);
  const nav = html.slice(navStart, navEnd);
  const routes = [...nav.matchAll(/data-route="([\w-]+)"/g)].map(m => m[1]);
  const labels = [...nav.matchAll(/<span>([^<]+)<\/span>/g)].map(m => m[1]);
  // v4.12.0：岗位库整页删除（它是截图识别与腾讯文档同步的唯一落点，那两个入口已随之移除）
  // v4.27.0：新增「日历」入口，排在总览之后（它本质是总览「未来安排」的空间化视图）
  assert.deepStrictEqual(routes, ['overview', 'calendar', 'records', 'offers', 'mail', 'resume', 'tools']);
  assert.deepStrictEqual(labels, ['总览', '日历', '投递记录', 'Offer', '邮件提醒', '我的简历', '工具']);
  // 投递记录复用既有 #i-stack sprite，不新增 symbol
  assert.ok(/data-route="records"[^>]*>[\s\S]*?#i-stack/.test(nav), 'records 导航项应复用 #i-stack 图标');
  assert.ok(/data-route="calendar"[^>]*>[\s\S]*?#i-calendar/.test(nav), 'calendar 导航项应复用 #i-calendar 图标');
  assert.ok(/data-route="offers"[^>]*>[\s\S]*?#i-trophy/.test(nav), 'offers 导航项应复用 #i-trophy 图标');
});

check('日历视图接线：路由钩子 / 中央重渲 / 点格选中 / 日程流与 chip 直达抽屉（v4.27.0 ~ v4.30.0）', () => {
  assert.ok(/<div class="view" data-view="calendar" hidden>/.test(html), 'calendar 视图容器存在');
  assert.ok(html.includes('id="calendarGrid"') && html.includes('cal-weekdays'), '月格容器与周标题在模板里');
  assert.ok(/if \(route === 'calendar'\) renderCalendarView\(\);/.test(html), 'switchView 切到 calendar 要重渲日历');
  // 与 records 同一道保险：任何数据变更路径（抽屉推进 / 邮件应用）后日历都反映最新台账
  const renderFn = extractFunction(html, 'render');
  assert.ok(/renderCalendarView\(\);/.test(renderFn), 'render() 必须带上 renderCalendarView');
  assert.ok(!renderFn.includes('renderUpcoming'), 'render() 不得再调 renderUpcoming（v4.30.0 起并入日程流）');
  // 月格带 data-date、已完成聚合成 .cal-done 绿行、chip 两段式
  assert.ok(/data-date="\$\{cell\.iso\}"/.test(html), '月格要带 data-date（整格可点的前提）');
  assert.ok(html.includes('class="cal-done ${cls}"'), '月历按已完成 / 已放弃 / 被拒分别聚合状态');
  assert.ok(html.includes('class="cal-dots"') && html.includes('cal-chip-main') && html.includes('cal-chip-who'), '月格渲染圆点定位行与两段式 chip');
  assert.ok(/calSelectedDate = iso === localDateInput\(new Date\(\)\) \? '' : iso/.test(html), '今天用空串表示默认态，其他日期保持单日选择');
  assert.ok(/calViewYear = d\.getFullYear\(\);[\s\S]*?calViewMonth = d\.getMonth\(\);/.test(extractFunction(html, 'calSelectDay')), '点跨月补位日期要同步切换年月');
  assert.ok(/chip\.closest\('\.cal-day\[data-date\]'\)/.test(html), '点 chip 要同时选中该日');
  assert.ok(/openRecordFocus\(chip\.dataset\.id\)/.test(html), '点 chip 直达详情抽屉');
  assert.ok(html.includes('id="calFlow"') && html.includes('id="calFlowList"'), '日程流面板骨架在模板里');
  assert.ok(html.includes('function renderCalFlow') && html.includes('function flowDayTitle'), '日程流渲染函数存在');
  assert.ok(/const activeDate = calSelectedDate \|\| today/.test(extractFunction(html, 'renderCalFlow')), '日程右栏默认今天，选中后只读对应日期');
  assert.ok(!/for \(let off = 0; off < 7/.test(extractFunction(html, 'renderCalFlow')), '单日详情不得重新混入未来 7 天');
  assert.ok(!html.includes('renderUpcoming'), 'renderUpcoming 不得残留（v4.30.0 并入日程流，死代码即漂移面）');
  assert.ok(/\$\('#calFlowList'\)\.addEventListener\('click'/.test(html) && /openRecordFocus\(row\.dataset\.id\)/.test(html), '日程流行点击直达详情抽屉');
  assert.ok(!html.includes('id="calDetailClose"') && !html.includes("id=\"calDetailList\""), 'v4.28 的独立明细面板骨架不得残留');
  assert.ok(/\$\('#calMonthSummary'\)/.test(html), '本月汇总计数已接线');
  assert.ok(/calendarShiftMonth\(delta\) \{[\s\S]*?Math\.min\(active\.getDate\(\)/.test(html), '翻月应选中目标月同一日，避免月历与右栏日期脱节');
  assert.ok(/addEventListener\('keydown'[\s\S]*?\['Enter', ' '\]/.test(html), '日期格支持 Enter / Space 键盘选择');
  assert.ok(/\$\('#calPrevBtn'\)/.test(html) && /\$\('#calNextBtn'\)\.addEventListener/.test(html), '翻月按钮已接线');
  assert.ok(/\$\('#calTodayBtn'\)/.test(html), '「今天」按钮已接线');
  assert.ok(/\$\('#calExportIcsBtn'\)\.addEventListener\('click', \(\) => exportIcs\(null, 'calendar'\)\)/.test(html), '日历导出打开共用范围选择流程并传入当前浏览状态');
  // v4.29.0：旧「导出日历」按钮去重；v4.30.0：未来安排并入日程流，旧骨架整体退役
  assert.ok(!html.includes('id="exportIcsBtn"') && !/^\s*\$\('#exportIcsBtn'\)/m.test(html), '旧「导出日历」按钮与绑定必须整体拆除（半截复活 = 死绑定或重复入口）');
  assert.ok(!html.includes('id="upcoming"') && !html.includes('renderUpcoming'), '#upcoming 面板与 renderUpcoming 不得残留（已并入日程流）');
  assert.ok(html.includes('class="cal-layout"') && html.includes('<aside class="panel cal-flow" id="calFlow"'), '两栏结构：月历与日程流各占一栏，日程流是独立 panel');
});

check('switchView 在切到 records 时触发 renderRecordsView（切回时台账/看板保持最新）', () => {
  const start = html.indexOf('function switchView(');
  assert.ok(start > -1, '未找到 switchView');
  const body = html.slice(start, html.indexOf('\n      }', start));
  assert.ok(/if \(route === 'records'\) renderRecordsView\(\);/.test(body), 'switchView 应包含 records → renderRecordsView 的调用');
});

check('⌘K 命令面板与 / 快捷键都指向 #/records（搜索框已随台账迁入记录视图）', () => {
  assert.ok(html.includes("{ label: '投递记录', hash: '#/records' }"), '⌘K 视图跳转项应含投递记录');
  // 搜索台账动作与 / 快捷键：搜索框现在在记录视图，必须切到 #/records 再 focus
  assert.ok(/location\.hash = '#\/records'; if \(els\.search\) els\.search\.focus\(\);/.test(html), '搜索台账动作应切到 #/records');
  assert.ok(/if \(parseRoute\(\) !== 'records'\) location\.hash = '#\/records';/.test(html), '/ 快捷键应切到 #/records');
  // 不应再有把搜索/台账指向 overview 的残留
  assert.ok(!/location\.hash = '#\/overview'; if \(els\.search\)/.test(html), '不应残留「切到 overview 再聚焦搜索」的旧逻辑');
});

check('台账列隐藏的中间断点从 1100px 下调到 900px（记录视图独占全宽后可用宽度更大）', () => {
  assert.ok(/@media \(max-width: 900px\) and \(min-width: 561px\)/.test(html), '应存在 900px 的中间断点');
  const block = html.slice(html.indexOf('@media (max-width: 900px) and (min-width: 561px)'));
  const rule = block.slice(0, block.indexOf('}') + 1);
  assert.ok(rule.includes('#records'), '该断点作用于台账表格 #records');
  assert.ok(!/@media \(max-width: 1100px\) and \(min-width: 561px\)/.test(html), '旧的 1100px 台账断点应已下调');
});

console.log('单 class 选择器唯一性守卫（防「querySelector 命中错误元素」）');
// $('.xxx') 只返回文档里第一个匹配元素。一旦同一个 class 被两个容器复用（如 v4.6.0 的
// Offer 对比矩阵与台账表格都用 .table-scroll），$('.table-scroll') 就会静默命中错误的那个——
// 运行时不报错，只表现为「隐藏错了元素」（台账切看板时表格不消失、Offer 矩阵反被藏起来）。
// 这类缺陷人工复核发现不了，必须用静态守卫钉死：凡是纯单 class 选择器命中的 class，
// 在 HTML 里只能出现一次，否则要求改用唯一 id。（querySelectorAll 的多元素查询不在此列。）
check('$(\'.xxx\') 纯单 class 选择器命中的 class 在 HTML 里必须唯一', () => {
  const styleStart = html.indexOf('<style>');
  const styleEnd = html.indexOf('</style>');
  // 只在标记与脚本之外的 HTML 结构里数 class，避免把 CSS 选择器（.table-scroll{}）当成元素
  const markup = html.slice(0, styleStart) + html.slice(styleEnd);
  const classCount = new Map();
  const classAttrRe = /class="([^"]*)"/g;
  let match;
  while ((match = classAttrRe.exec(markup)) !== null) {
    for (const tok of match[1].trim().split(/\s+/)) {
      if (tok) classCount.set(tok, (classCount.get(tok) || 0) + 1);
    }
  }
  const singleClassSelRe = /\$\('\.([\w-]+)'\)/g;
  const offenders = [];
  const seen = new Set();
  while ((match = singleClassSelRe.exec(html)) !== null) {
    const cls = match[1];
    if (seen.has(cls)) continue;
    seen.add(cls);
    const n = classCount.get(cls) || 0;
    if (n >= 2) offenders.push(`$('.${cls}') 命中 ${n} 个元素，querySelector 只返回第一个会选错，应改用唯一 id`);
  }
  assert.deepStrictEqual(offenders, []);
  // 自检①：守卫确实数到了 class（正则没失配）——.table-scroll 天生有两个容器（Offer 矩阵 + 台账）
  assert.ok((classCount.get('table-scroll') || 0) >= 2, '应数到两个 .table-scroll 容器，否则计数正则失配');
  // 自检②：把判定逻辑跑在合成样本上，确认它真能把 $('.table-scroll') 判为不合格（守卫不是空过）
  const sample = "$('.table-scroll').hidden = true; $('#recordsTableScroll').hidden = false; $('.some-unique-block').focus();";
  const sampleOffenders = [];
  const sampleRe = /\$\('\.([\w-]+)'\)/g;
  while ((match = sampleRe.exec(sample)) !== null) {
    if ((classCount.get(match[1]) || 0) >= 2) sampleOffenders.push(match[1]);
  }
  assert.deepStrictEqual(sampleOffenders, ['table-scroll'], '守卫必须拦下对 .table-scroll 的单 class 选择器，且不误伤 id 与唯一 class');
});

console.log('版本号一致性（发版链 6 处，防漏改导致缓存不刷新 / 文档与实现漂移）');
check('网页版本号 6 处一致：APP_VERSION / service-worker CACHE_NAME / download 页脚 / README / 使用说明 / CHANGELOG 顶部', () => {
  const root = path.resolve(__dirname, '..');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  const appVersion = /const APP_VERSION = '([^']+)'/.exec(html)[1];
  const cacheVersion = /autumn-tracker-app-v([0-9.]+)/.exec(read('service-worker.js'))[1];
  const footerVersion = /网页 v([0-9.]+)/.exec(read('download.html'))[1];
  const readmeVersion = /网页：v([0-9.]+)/.exec(read('README.md'))[1];
  const usageVersion = /网页 v([0-9.]+)/.exec(read('使用说明.txt'))[1];
  assert.strictEqual(cacheVersion, appVersion, `service-worker CACHE_NAME (${cacheVersion}) 必须与 APP_VERSION (${appVersion}) 一致，否则旧缓存不刷新`);
  assert.strictEqual(footerVersion, appVersion, `download.html 页脚 (${footerVersion}) 必须与 APP_VERSION 一致`);
  assert.strictEqual(readmeVersion, appVersion, `README (${readmeVersion}) 必须与 APP_VERSION 一致`);
  assert.strictEqual(usageVersion, appVersion, `使用说明.txt (${usageVersion}) 必须与 APP_VERSION 一致`);
  // 不硬编码期望版本号：那样每次发版都得改测试，忘了就假红，而且它并不校验一致性
  // （上面四条已经做了）。改为盯 CHANGELOG 顶部条目——这能抓到两种真实漏改：
  // 「升了版但忘了写 CHANGELOG」与「写了 CHANGELOG 但忘了升 APP_VERSION」。
  const changelogTop = /^## v([0-9.]+)/m.exec(read('CHANGELOG.md'));
  assert.ok(changelogTop, 'CHANGELOG.md 找不到形如「## v4.9.1」的顶部条目');
  assert.strictEqual(changelogTop[1], appVersion,
    `CHANGELOG 顶部条目 (v${changelogTop[1]}) 必须与 APP_VERSION (${appVersion}) 一致`);
});

check('插件版本号 11 处一致（补的缺口：此前插件版本无任何断言，漂移到 v3.1.0 都没人发现）', () => {
  // 为什么补这条：上一条守卫只校验**网页**版本的 5 处，插件版本一处都没盯。
  // 实测后果是 README.md 的插件版本停在 v3.1.0、使用说明.txt 停在 v4.2.0（实际早已 v5.x），
  // 漂移了整整两个大版本都没人发现——用户照文档核对版本时会以为自己装错了，
  // 而「插件改了代码但浏览器没重新加载就仍跑旧版」这个坑恰恰需要靠版本号来自证。
  const root = path.resolve(__dirname, '..');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  const manifestVersion = JSON.parse(read('extension/manifest.json')).version;
  const found = {
    'manifest.json 的 version': manifestVersion,
    'constants.js 的 AJA.VERSION': /root\.AJA\.VERSION = '([^']+)'/.exec(read('extension/common/constants.js'))[1],
    'download.html 插件卡片 meta': /插件 v([0-9.]+)/.exec(read('download.html'))[1],
    'download.html 下载文件名': /秋招求职与简历助手-v([0-9.]+)\.zip/.exec(read('download.html'))[1],
    'download.html 页脚': /插件 v([0-9.]+)<br>/.exec(read('download.html'))[1],
    'README.md 下载表格': /插件 v([0-9.]+)/.exec(read('README.md'))[1],
    'README.md 版本小节': /浏览器插件：v([0-9.]+)/.exec(read('README.md'))[1],
    '使用说明.txt': /插件 v([0-9.]+)/.exec(read('使用说明.txt'))[1],
    'extension/README.md 标题': /扩展 v([0-9.]+)/.exec(read('extension/README.md'))[1],
    'extension/README.md 版本小节': /扩展：v([0-9.]+)/.exec(read('extension/README.md'))[1],
    // docs 也要覆盖：这一处是本轮补写守卫时才发现的（当时写着上一轮的 v5.0.0），
    // 说明"只盯 README 与下载页"不够——用户看的恰恰是 docs 里的安装教程
    'docs/安装与使用教程.md': /助手」（v([0-9.]+)）/.exec(read('docs/安装与使用教程.md'))[1]
  };
  assert.strictEqual(Object.keys(found).length, 11, '应校验 11 处（新增展示位时记得同步本断言）');
  for (const [where, v] of Object.entries(found)) {
    assert.strictEqual(v, manifestVersion, `${where} = ${v}，与 manifest.json 的 ${manifestVersion} 不一致`);
  }
});

// ---- 静默故障守卫：这几个问题不报错、不崩溃，只会在事后发现数据不对 ----
console.log('\n静默故障守卫（不报错型缺陷）');

check('scheduleSyncPush 不得在 syncBusy 时直接丢弃这次推送', () => {
  const m = html.match(/function scheduleSyncPush\(\)\s*\{[\s\S]*?\n {6}\}/);
  assert.ok(m, '找不到 scheduleSyncPush 函数体');
  assert.ok(!/if\s*\([^)]*\|\|\s*syncBusy\)\s*return/.test(m[0]),
    '不得把 token 与 syncBusy 合并成一句 return——那样忙碌期间的变更**永不上推**（静默丢同步）');
  assert.ok(/syncPushPending\s*=\s*true/.test(m[0]), '忙碌期间应记下 syncPushPending，等 finally 补推');
});

check('syncNow 的 finally 必须补推 syncPushPending', () => {
  const m = html.match(/finally\s*\{\s*\n\s*syncBusy = false;[\s\S]{0,240}?\n\s*\}/);
  assert.ok(m, '找不到 syncNow 的 finally 块');
  assert.ok(/syncPushPending/.test(m[0]),
    'finally 里只把 syncBusy 置回 false 而不补推，pending 标志就永远悬着，等于没修');
});

check('persistResume 必须写快照层（createEnvelope 含 resume，漏了会恢复出旧简历）', () => {
  const m = html.match(/function persistResume\(\)\s*\{[\s\S]*?\n {6}\}/);
  assert.ok(m, '找不到 persistResume 函数体');
  assert.ok(/persistSafetyLayers/.test(m[0]),
    'saveRecords 一直通过 persistenceQueue 调 persistSafetyLayers；persistResume 漏了 → '
    + 'localStorage 损坏时从 IndexedDB 恢复出来的是旧简历（投递记录反而是新的）');
  const iSavedAt = m[0].indexOf('resumeSavedAt = Date.now()');
  const iEnvelope = m[0].indexOf('createEnvelope(');
  assert.ok(iSavedAt > -1 && iEnvelope > iSavedAt,
    'createEnvelope 必须在 resumeSavedAt 更新之后调用，否则快照里的 savedAt 是上一次的');
});

check('Offer 初始化不得阻断首屏、数据安全和简历渲染', () => {
  const render = extractFunction(html, 'render');
  const switchView = extractFunction(html, 'switchView');
  assert.ok(/offerModuleReady\s*\)\s*renderOffersView/.test(render), '全局 render 调 Offer 必须受模块就绪状态保护');
  assert.ok(/route === 'offers'\s*&&\s*offerModuleReady/.test(switchView), '切换 Offer 路由必须等待模块初始化');
  assert.ok(/offerModuleReady\s*=\s*true/.test(html), 'Offer 模块必须显式标记初始化完成');
  assert.ok(/offerRules:[\s\S]*?mailArchive:/.test(extractFunction(html, 'parseSyncPayload')), '云同步解析必须带回 Offer 规则和邮件归档');
});

check('窄屏布局守卫：.view 的列轨道与 .mail-head-actions 的换行（两处都是不报错型缺陷）', () => {
  // 缺陷 1（窄屏实测整页横向滚动 +342px）：.view 不写 grid-template-columns 时隐式列轨道由内容
  // 决定，.panel 的 min-width:auto 解析成 min-content，台账表格与看板四列会把列撑宽，
  // 于是 .table-scroll / .board-cols 的 overflow-x:auto 永远失效。
  const viewRule = /\.view \{[^}]*\}/.exec(html);
  assert.ok(viewRule, '找不到 .view 规则');
  assert.ok(/grid-template-columns:\s*minmax\(0,\s*1fr\)/.test(viewRule[0]),
    '.view 必须有 grid-template-columns: minmax(0, 1fr)，否则窄屏下内部滚动容器失效、整页横滚');
  // 缺陷 2（窄屏实测按钮被挤成竖排文字的 60px 高药丸）：CJK 文本允许逐字断行，
  // flex 不换行时按钮会被压到最小内容宽。wrap 与 nowrap 缺一即回归。
  const mailActions = /\.mail-head-actions \{[^}]*\}/.exec(html);
  assert.ok(mailActions && /flex-wrap:\s*wrap/.test(mailActions[0]),
    '.mail-head-actions 必须有 flex-wrap: wrap，否则窄屏下按钮被压缩');
  const mailBtn = /\.mail-head-actions \.btn \{[^}]*\}/.exec(html);
  assert.ok(mailBtn && /white-space:\s*nowrap/.test(mailBtn[0]),
    '.mail-head-actions .btn 必须有 white-space: nowrap，否则中文会逐字竖排');
});

check('示例数据标记必须持久化（刷新丢失的三个后果都不报错：引导消失 / 示例被当真实数据 / 开同步时被静默丢弃）', () => {
  // 裸赋值会绕过持久化：sampleDataMode = true/false 只允许出现在声明处 1 次，
  // 其余赋值必须走 setSampleMode（它同时写/删 localStorage flag）。
  const assigns = html.match(/sampleDataMode\s*=\s*(?:true|false)\s*;/g) || [];
  assert.strictEqual(assigns.length, 1,
    `sampleDataMode 的裸赋值应只剩声明处 1 处（实得 ${assigns.length}），其余必须走 setSampleMode`);
  assert.ok(/let sampleDataMode = false;/.test(html), '声明处应在');
  assert.ok(/const SAMPLE_FLAG_KEY = /.test(html), '应有持久化 flag 的 key');
  assert.ok(/localStorage\.removeItem\(SAMPLE_FLAG_KEY\)/.test(html),
    'setSampleMode(false) 必须删 flag，否则清空/keep/云同步丢弃后刷新又变回示例态');
  assert.ok(/localStorage\.getItem\(SAMPLE_FLAG_KEY\)/.test(html), '刷新后必须读回 flag');
});

// ---- v4.11.0 台账与简历优化的守卫 ----
// 七条守的都是「不报错型」缺陷：编号悄悄重排、某个字段类型删不掉、窄屏只能横滚、
// 分组与排序又耦回去、已删字段复活成僵尸数据、新区块又硬编码成空对象。
// 共同特征是构建全绿、语法全对、界面看着也正常，只会在事后发现数据或行为不对。
console.log('v4.11.0 守卫（编号 / 字段删除 / 看板窄屏 / 收纳解耦 / orgUnit 全链路 / 死字段零残留 / 区块类型）');

check('台账编号按 applicationDate 升序，不得用 updatedAt（编辑一条就跳到 #0001、其余全部顺移）', () => {
  const m = /const recordNo = new Map\([\s\S]*?\);/.exec(html);
  assert.ok(m, '找不到 recordNo 的构造');
  assert.ok(/applicationDate/.test(m[0]), '编号必须基于投递日期');
  // 旧实现按 updatedAt 降序，注释却写着「编辑不会重排」——两者矛盾：编辑任何一条记录都会
  // 刷新 updatedAt，用它编号会让被编辑的那条跳到最前、其余全部顺移。
  assert.ok(!/updatedAt/.test(m[0]), '不得用 updatedAt 编号：编辑任何一条都会让编号整体顺移');
  assert.ok(/padStart\(4, '0'\)/.test(m[0]), '编号仍是 4 位补零');
});

check('exp 卡片的每个字段都有删除按钮，且「经历标签」_rowName 不给（删了卡片就没标题）', () => {
  const shell = /function expFieldShell\([\s\S]*?\n      \}/.exec(html);
  assert.ok(shell, '找不到 expFieldShell');
  assert.ok(/data-action="del-exp-field"/.test(shell[0]), '字段外壳必须带删除按钮');
  assert.ok(/exp-field-wrap/.test(shell[0]), '外层要有 exp-field-wrap（删除按钮靠它绝对定位）');
  // 四个类型分支都必须走这个外壳，否则又会出现「某种字段类型删不掉」——
  // 这正是本轮修的 bug：kvRowHtml 一直有 ✕ 而 expFieldHtml 四个分支一个都没有。
  const fieldFn = /function expFieldHtml\([\s\S]*?\n      \}/.exec(html);
  assert.ok(fieldFn, '找不到 expFieldHtml');
  assert.strictEqual((fieldFn[0].match(/return expFieldShell\(/g) || []).length, 4,
    '四个类型分支（text / longtext / date / url）都应走 expFieldShell');
  // _rowName 是卡片标题与 expSummary 的来源，由 expCardHtml 单独渲染并过滤掉
  assert.ok(/filter\(\(\[k\]\) => k !== '_rowName'\)/.test(html), 'expCardHtml 必须继续过滤 _rowName');
  const handler = /action === 'del-exp-field'[\s\S]*?\} else if/.exec(html);
  assert.ok(handler, '缺少 del-exp-field 的事件处理分支');
  // 只动 DOM 不整体重渲染：简历是「DOM 为草稿、保存时才 collectResumeFromDom 收回」的模型，
  // 在这里改 resume 再重渲染会冲掉用户在同一页其他字段里尚未保存的输入。
  // 断言前先剥掉行注释 —— 这个分支的注释里就写着「不要调 renderResumeEditor()」来解释为什么，
  // 不剥的话守卫会被自己的解释性注释绊倒（与下面 batch/channel 那条收紧匹配模式是同一个道理）。
  const handlerCode = handler[0].replace(/\/\/[^\n]*/g, '');
  assert.ok(!/renderResumeEditor\(\)/.test(handlerCode),
    'del-exp-field 不得整体重渲染（会冲掉未保存的输入），应与 del-kv / del-exp 一样只动 DOM');
  assert.ok(!/updateResumeCompletion\(\)/.test(handlerCode),
    'del-exp-field 不得调 updateResumeCompletion：它统计的是内存里的 resume 而不是 DOM，此刻调只会显示过期数字');
});

check('看板有窄屏适配：≤900px 纵向堆叠（此前 apple.css 的媒体查询里 board 规则为 0 条）', () => {
  // base.css 与 apple.css 各有一个 900px 段（bundle 里 base 在前），所以必须逐个看完：
  // 只取第一个会永远匹配到 base.css 那段、然后误报"看板没有窄屏适配"。
  // 另一个 "900px) and (min-width: 561px)" 管的是表格列隐藏，形态不同不会被这个正则匹配。
  const blocks = [...html.matchAll(/@media \(max-width: 900px\) \{[\s\S]*?\n    \}/g)].map(m => m[0]);
  assert.ok(blocks.length >= 2, `900px 媒体查询应至少 2 处（base.css 与 apple.css 各一），实得 ${blocks.length}`);
  const withBoard = blocks.filter(b => /\.board-cols \{/.test(b));
  assert.strictEqual(withBoard.length, 1,
    `board 的窄屏规则应恰好写在一处（两处都写就看不出哪条生效），实得 ${withBoard.length}`);
  assert.ok(/grid-auto-flow: row/.test(withBoard[0]),
    '看板列在窄屏必须改为纵向堆叠——四列最小 928px，横滚时列头一出视口就看不出当前是哪个阶段');
  assert.ok(/\.board-col-body \{ min-height: 0; \}/.test(withBoard[0]),
    '堆叠模式下要取消 62px 的最小高度，否则空列下方留大片空白');
});

check('同企业收纳是独立开关、与排序解耦（排序下拉不得再有 company-group 选项）', () => {
  assert.ok(!/value="company-group"/.test(html),
    '排序下拉里的「按公司聚合」应已删除——留着就有两种分组语义并存，同时作用时的行为没有定义');
  assert.ok(/id="groupToggle"/.test(html), '应有独立的收纳开关');
  assert.ok(/const grouped = !!uiPrefs\.groupByCompany;/.test(html), 'renderTable 必须读开关而不是排序值');
  assert.ok(/function clusterByCompanyGroup\(/.test(html),
    '开关 ON 时要先把同企业记录聚拢：非公司类排序下它们本来就不相邻，逐行遍历会插出重复组头');
  // v4.11.1 删掉了机构层（每行本来就显示机构名，再套一层折叠组头信息量为零）。
  // 三条反向断言钉住它不会被顺手加回来 —— 加回来的症状只是台账多一层缩进 + 多一个
  // 没人需要的持久化偏好键，构建全绿、控制台零报错，属于典型的"不报错型"退化。
  // 注意：这里刻意用标识符而不是中文词做断言，所以源码的解释性注释里不要写出这三个标识符。
  assert.ok(!/companyUnitRowHtml/.test(html), '机构子组头的渲染函数应已删除');
  assert.ok(!/data-unit-toggle/.test(html), '机构折叠按钮与它的事件分支应已删除');
  assert.ok(!/collapsedUnits/.test(html), '机构折叠态偏好应已删除（留着就是没人读的僵尸键）');
  // 但 orgUnit 的**行内展示**必须留着：删机构层不等于删机构
  assert.ok(/class="company-unit"/.test(html), '每行公司名后面的机构标注必须保留');
});

check('一键全部折叠 / 全部展开：独立动作按钮，不进分段控件（v4.26.0）', () => {
  // 按钮存在、初始 hidden（收纳没开时没有组可折叠，摆在那里点了没反应）
  assert.ok(/<button class="text-button" id="groupExpandToggle"[^>]*hidden/.test(html),
    '一键折叠应是独立按钮且默认隐藏');
  // 它必须与「同企业收纳」**同处 .group-switch**，但不能混进 .view-switch（分段控件表达二选一：
  // 表格|看板。动作按钮混进去会被读成第三种视图，且分段控件的选中态样式会跟它抢）
  const switchStart = html.indexOf('class="group-switch"');
  assert.ok(switchStart > 0, '应存在 .group-switch 容器');
  const slice = html.slice(switchStart, html.indexOf('id="recordsTableScroll"'));
  assert.ok(slice.includes('id="groupToggle"') && slice.includes('id="groupExpandToggle"'),
    '两个控件应在同一格（.filters 的第 4 列）里');
  const segStart = slice.indexOf('class="view-switch"');
  const segEnd = slice.indexOf('</div>', segStart);
  assert.ok(segStart > 0 && !slice.slice(segStart, segEnd).includes('groupExpandToggle'),
    '一键折叠必须在分段控件外面');
  // 事件与状态回填都要在：只有按钮、没有监听 = 点了没反应（静默失效）
  assert.ok(/\$\('#groupExpandToggle'\)\.addEventListener\('click', toggleAllCompanyGroups\)/.test(html),
    '必须绑上点击事件');
  assert.ok(/function toggleAllCompanyGroups\(\)/.test(html) && /function syncGroupExpandBtn\(/.test(html),
    '折叠动作与按钮态回填各有一个函数');
  assert.ok(/visibleGroupKeys = buckets\.map\(group => group\.key\)/.test(html),
    '可见组键必须来自本次渲染的桶——按钮文案与折叠对象都靠它，写死成全量台账会与筛选后所见不符');
  assert.ok(/btn\.hidden = !uiPrefs\.groupByCompany \|\| isBoard \|\| visibleGroupKeys\.length === 0/.test(html),
    '收纳关闭 / 看板视图 / 无组时都要隐藏');
  // 两个按钮并排靠 .group-switch 的 flex（这一格不是分段控件本身了）
  assert.ok(/\.group-switch \{ display: inline-flex;[^}]*gap: 6px/.test(html),
    '.group-switch 应是 flex 容器，否则两个控件会竖着堆或被拉满整列宽');
});

check('收纳组头是卡片形态，胶囊可点开抽屉（v4.25.0，洞察「多岗位公司」栏目已并入这里）', () => {
  // 洞察栏目整体删除——同名信息在台账里看得更全（折叠时胶囊就是扫描视图，展开还有明细行）。
  // 半截复活（模板删了但渲染函数还在、或反之）都会留下没人读的代码，一并钉死。
  assert.ok(!/multiCompanyList|multiCompanyWrap|multiCompanyNote/.test(html),
    '洞察侧的多岗位公司容器必须删干净（renderMultiCompanies 一并删）');
  assert.ok(!/function renderMultiCompanies/.test(html), 'renderMultiCompanies 应已删除');
  // 组头卡片：头部按钮（折叠开关）+ 胶囊容器 + 胶囊本身，三件套缺一不可
  const head = extractFunction(html, 'companyGroupRowHtml');
  assert.ok(/class="multi-company"/.test(head) && /data-group-toggle=/.test(head) && /multi-company-items/.test(head),
    'companyGroupRowHtml 必须渲染 .multi-company 卡片（头部折叠开关 + 胶囊容器）');
  assert.ok(/multi-company-item" type="button" data-id=/.test(head),
    '每条投递一枚胶囊按钮，点击开抽屉（点击处理在 handleTableAction 的胶囊分支）');
  assert.ok(/data-tip-kind="record" data-tip-key=/.test(head),
    '胶囊必须带悬浮明细钩子（岗位名有省略号截断，悬浮看全量信息）');
  // 胶囊与明细行同源：groupRecords 由 renderTable 的可见桶传入，不允许再从全量索引里另取一份
  assert.ok(/function companyGroupRowHtml\(key, groupRecords, isCollapsed\)/.test(html),
    '组头接收的是可见桶，保证筛选时胶囊与下方行一一对应');
  assert.ok(!/class="group-count"/.test(html) && !/\.group-count\s*\{/.test(html),
    '旧的光杆计数样式 .group-count 应随旧组头一起删除（计数由 .multi-company-count 承担）');
  // 悬浮明细委托必须覆盖台账：胶囊的 data-tip-kind 依赖它才有浮层
  const tipBind = extractFunction(html, 'bindTipDelegation');
  assert.ok(tipBind.includes('mouseover') && tipBind.includes('focusin'),
    '悬浮明细委托应抽成 bindTipDelegation（台账与洞察两个宿主各绑一份）');
  assert.ok(/bindTipDelegation\(\$\('#insightsBody'\)\)/.test(html)
    && /bindTipDelegation\(\$\('#recordsTableScroll'\)\)/.test(html),
    '洞察面板与台账表格都要绑悬浮委托——少了台账这份，收纳胶囊的悬浮就是死的');
});

check('orgUnit 全链路：normalizeRecord 携带、表单可填、编辑能回填、查重纳入判定', () => {
  assert.ok(/orgUnit: String\(item\.orgUnit \|\| ''\)\.trim\(\)\.slice\(0, 60\)/.test(html),
    'normalizeRecord 必须显式携带 orgUnit——它是白名单式重建，漏写就会在每次 load/sync 静默丢失');
  assert.ok(/name="orgUnit"/.test(html), '记录表单要有机构输入框');
  const refill = /for \(const field of \[[^\]]*\]\) \{/.exec(html);
  assert.ok(refill, '找不到 openDialog 的回填清单');
  assert.ok(refill[0].includes("'orgUnit'"), '回填清单里必须有 orgUnit，否则点「编辑」时机构被静默清空');
  assert.ok(/reason: 'company\+unit\+position'/.test(html), '查重的三要素应是 公司+机构+岗位');
  assert.ok(!/reason: 'company\+position\+batch'/.test(html), '旧的 batch 判定应已移除');
  // 云同步：envelope 整条打包 record（{ ...record }），所以新字段自动跟随；
  // 但推送判定 sameRecordSet 只比 updatedAt/stage/company/position —— 靠「保存时刷新 updatedAt」
  // 间接察觉。这条断言钉住那个前提：一旦有人把 updatedAt 的刷新去掉，orgUnit 就会静默单向不同步。
  assert.ok(/updatedAt: Date\.now\(\)/.test(html), '保存记录时必须刷新 updatedAt（云同步的推送判定依赖它）');
});

check('已删除的字段零残留：batch / channel 不得复活（僵尸数据比删掉更容易出问题）', () => {
  // 只匹配**代码形态**，不匹配注释里的历史说明：00-bootstrap.js 顶部那段注释刻意写着
  // 「批次（BATCH_PRESETS）与渠道（CHANNEL_PRESETS）两个字段整体删除」来解释为什么没有这两个字段，
  // 无差别扫词会让这条守卫永远不干净。（icons/app-icon.svg 那条纪律选择的是改注释，
  // 这里选择收紧匹配模式 —— 字段名出现在解释性注释里是有价值的，色值不是。）
  const PATTERNS = [
    [/const BATCH_PRESETS\s*=/, 'BATCH_PRESETS 常量'],
    [/const CHANNEL_PRESETS\s*=/, 'CHANNEL_PRESETS 常量'],
    [/\brecord\.batch\b/, 'record.batch'],
    [/\brecord\.channel\b/, 'record.channel'],
    [/\bitem\.batch\b/, 'item.batch'],
    [/\bitem\.channel\b/, 'item.channel'],
    [/name="batch"|id="batch"/, '表单里的 batch 输入'],
    [/name="channel"|id="channel"/, '表单里的 channel 输入'],
    [/label: '批次'|label: '渠道'/, '抽屉字段表的批次 / 渠道行']
  ];
  for (const [re, name] of PATTERNS) {
    assert.ok(!re.test(html), `${name} 又出现了——字段已在 v4.11.0 删除，留半截引用就变成僵尸数据`);
  }
  // referral 刻意保留：它承载的是具体的人与联系方式，与「渠道=内推」这种分类标签不是一回事
  assert.ok(/referral: String\(item\.referral/.test(html), 'referral 应保留（删掉会真的丢信息）');
});

check('新增简历区块走应用内弹窗选类型，不得回到 prompt + 硬编码空对象', () => {
  assert.ok(/id="sectionDialog"/.test(html), '应有新增区块的弹窗');
  assert.ok(/name="sectionType"/.test(html), '弹窗里要能选类型（列表型 / 键值型）');
  assert.ok(!/prompt\('新区块名称/.test(html),
    '不得用原生 prompt：拿不到第二个输入维度，且与全站 confirmInApp 的风格不一致');
  // 硬编码 {} 正是「自定义区块加不了子项目」的根因：渲染靠 Array.isArray(val) 分叉，
  // 对象永远拿不到「＋ 添加」按钮，用户在结构上就没有入口。
  assert.ok(/resume\[name\] = isKv \? \{\} : \[\];/.test(html), '类型必须由用户选，不得硬编码');
  // collectResumeFromDom 靠 data-type 属性判类型（不是靠"有没有子元素"猜），
  // 否则空的列表型区块保存一次就退化成键值型
  assert.ok(/block\.getAttribute\('data-type'\) === 'exp'/.test(html),
    'collectResumeFromDom 必须按 data-type 判类型，空的列表型区块才不会退化成键值型');
});

check('简历区块类型可转换：按钮与分支都在，且多段经历转键值型会被拒绝（不静默丢数据）', () => {
  // 这条守的是上一轮修复的**缺口**：只修「新增区块时能选类型」，对在此之前就已经
  // 以键值型存进 JSON 的区块毫无帮助 —— 渲染靠 Array.isArray 分叉，那些区块永远
  // 拿不到「＋ 添加」，用户报的症状原样复现。所以转换入口是必需的，不是可选优化。
  assert.ok(/data-action="convert-section"/.test(html), '区块头要有类型转换按钮');
  assert.ok(/action === 'convert-section'/.test(html), '要有对应的事件分支');
  const fn = /function convertSectionType\([\s\S]*?\n      \}/.exec(html);
  assert.ok(fn, '找不到 convertSectionType 的实现');
  // 剥掉行注释再断言：函数体里的注释就写着「必须整体重渲染」，负向/正向断言都会被它干扰
  const code = fn[0].replace(/\/\/[^\n]*/g, '');
  assert.ok(/collectResumeFromDom\(\)/.test(code),
    '转换前必须先收回 DOM，否则用户在别的区块里未保存的编辑会被整体重渲染冲掉');
  assert.ok(/current\.length > 1/.test(code), '多段经历转键值型必须被拒绝（摊平会丢掉 N-1 段）');
  assert.ok(/Object\.assign\(\{ _rowName: '' \}, current\)/.test(code),
    '键值型转列表型要把现有键值对装进第一段经历，不能直接给空数组（那等于删数据）');
  assert.ok(/renderResumeEditor\(\)/.test(code),
    '转换后必须整体重渲染：类型变了，data-type、头部按钮与 body 结构都要换');
});

// ---- v4.12.0 大清理的守卫：跨端消息契约 + 已删功能不得半截复活 ----
console.log('v4.12.0 守卫（跨端消息契约对账 / 岗位库与截图识别不得复活）');

check('网页端只监听插件真的会发的消息类型（跨端契约对账）', () => {
  // 这条守卫是本次清理的直接产物，也是整轮里最值得留下的一条。
  // 此前网页端长期监听 6 个第三方旧插件（AUTUMN_JOB_CAPTURE）的消息类型，而当前插件一个都不发：
  // bridgeReady 只在 CAPTURE_READY 分支里被置 true → 它恒为 false → 「同步腾讯文档」按钮永久禁用、
  // 「识别投递网址」按钮永久隐藏、腾讯文档弹窗的三步指引教用户去装一个不干这事的插件。
  // 控制台零报错、构建全绿、418 项测试也全绿 —— 因为没有任何断言去比对两端的消息集合。
  // 死分支不会自己暴露，只能靠对账。
  const extDir = path.resolve(__dirname, '../extension');
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  const extSrc = walk(extDir).filter(f => f.endsWith('.js')).map(f => fs.readFileSync(f, 'utf8')).join('\n');
  const listened = [...new Set([...html.matchAll(/event\.data\.type === '([A-Z_]+)'/g)].map(m => m[1]))].sort();
  assert.ok(listened.length >= 3, `网页端应至少监听 3 个消息类型，实际 ${JSON.stringify(listened)}`);
  const unheard = listened.filter(t => !extSrc.includes(`'${t}'`));
  assert.deepStrictEqual(unheard, [],
    `网页端监听了插件从不发送的消息类型：${unheard.join(', ')} —— 那是永远等不到回应的死分支，` +
    '症状通常是某个按钮永久禁用或某个入口永久隐藏，且不报错');
  // 反向：已删除的旧插件协议标识不得复活（同样只匹配代码形态，注释里提到不算）
  for (const dead of ['AUTUMN_JOB_CAPTURE', 'CAPTURE_PING', 'CAPTURE_READY', 'CAPTURE_RESULT',
    'CAPTURE_ERROR', 'SYNC_JOBS_RESULT', 'SYNC_JOBS_ERROR', 'CAPTURE_REGISTER_TRACKER']) {
    assert.ok(!html.includes(`'${dead}'`), `'${dead}' 属于已删除的第三方旧插件协议，不得复活`);
  }
  // 当前插件在用的那个 source 必须还在白名单里（它沿用了旧项目的命名，容易被当成死代码一起删掉）
  assert.ok(/const BRIDGE_SOURCES = \['AUTUMN_JOB_ASSISTANT'\]/.test(html),
    'BRIDGE_SOURCES 必须保留 AUTUMN_JOB_ASSISTANT —— 那是当前插件在用的标识，删了插件推送会全部被丢弃');
});

check('岗位库与截图识别已整体删除，不得半截复活（v4.12.0）', () => {
  // 半截复活的两种形态都很难查：导航项回来了但视图容器没回来 → 点导航白屏；
  // ocr/ 目录回来了但 build.js 白名单没加 → 只在用户真的用到那条低频路径时才 404。
  // 所以这里把 HTML、JS 与构建白名单三处一起钉住。
  const DEAD = [
    'data-view="jobPool"', 'data-route="jobPool"', 'id="jobPool"', 'id="jobList"', 'id="syncJobsBtn"',
    'id="jobSyncDialog"', 'id="screenshotDialog"', 'id="ocrDropzone"', 'id="toolScreenshotBtn"',
    'id="captureDialog"', 'id="captureUrlBtn"',
    'renderJobPool', 'handleJobAction', 'normalizeJob', 'parseJobRows', 'recognizeScreenshot',
    './ocr/tesseract.min.js', './ocr/chi_sim-data.js'
  ];
  const alive = DEAD.filter(t => html.includes(t));
  assert.deepStrictEqual(alive, [], `这些已删除的标识又出现在产物里：${alive.join(', ')}`);
  // ocr/ 目录与它在白名单里的条目必须同时不存在
  assert.ok(!fs.existsSync(path.resolve(__dirname, '../ocr')),
    'ocr/ 目录应已删除（14 MB tesseract，占仓库体积的绝大部分）');
  const buildSrc = fs.readFileSync(path.resolve(__dirname, '../build.js'), 'utf8');
  const dirs = /const DIRS = \[[^\]]*\]/.exec(buildSrc);
  assert.ok(dirs, 'build.js 里找不到 DIRS 白名单');
  assert.ok(!dirs[0].includes('ocr'), `build.js 的 DIRS 不应再有 ocr：${dirs[0]}`);
  // 导航与视图数量：v4.27.0 起是 6 个视图（新增日历），多一个少一个都说明结构被动过
  assert.strictEqual((html.match(/<div class="view" data-view=/g) || []).length, 7, '应有 7 个视图容器');
});

// ─────────────────────────────────────────────
// v4.13.0 视觉打磨：字体三档分工 / toast 磨砂 / 入场动画单一定义
// ─────────────────────────────────────────────
check('等宽字体只给代码与元数据位，业务数字一律 display/正文 + tabular-nums（v4.13.0）', () => {
  // 先剥 CSS 块注释：--font-mono 的定义处挂着一段说明分工的注释，里面就写着
  // "--font-mono" 与 "28 处业务数字全用 --font-mono" 这些字面量。不剥的话，
  // 解释性注释会替已经改对的代码"顶罪"（这个坑在本仓踩过三次）。
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  const MONO_ALLOWED = ['.cmd-kbd', '.guide-text kbd', '.drop-note code', '.prompt-snapshot-body', '.field-library-type'];
  const usesMono = css.split('var(--font-mono)').length - 1;
  assert.strictEqual(usesMono, MONO_ALLOWED.length,
    `var(--font-mono) 应恰好 ${MONO_ALLOWED.length} 处（键盘键 ×2、行内 code、提示词快照正文、字段类型令牌），实际 ${usesMono} 处。` +
    '等宽字体只留给代码与元数据；业务数字用等宽字体读起来是"终端/开发者工具"，不是 Apple 产品。');
  for (const sel of MONO_ALLOWED) {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.ok(new RegExp(esc + '\\s*\\{[^{}]*var\\(--font-mono\\)').test(css),
      `白名单里的 ${sel} 反而没在用等宽字体——说明白名单已过时，请核对后同步更新`);
  }
  // 数据位反向断言：这些选择器一旦出现等宽字体就是回归
  const NUMERIC = ['.stat-number', '.record-no', '.funnel-value', '.insight-metric-value', '.city-num',
    '.ctype-num', '.board-col-count', '.step-date', '.multi-company-count',
    '.dwell-days', '.spark-axis', '.drop-meta', '.drop-counts b', '.page-kicker', '.guide-no'];
  const bad = NUMERIC.filter(sel => {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return [...css.matchAll(new RegExp(esc + '\\s*\\{[^{}]*\\}', 'g'))].some(m => m[0].includes('var(--font-mono)'));
  });
  assert.deepStrictEqual(bad, [], `这些数据位在用等宽字体：${bad.join(', ')}。应改 var(--font-display)（≥20px）或 var(--font-sans)（小字号）`);
});

check('会变动的数字都启用 tabular-nums（否则值一变整行宽度就跳）', () => {
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  // 规范：「数字全局使用 tabular-nums，让表格与仪表数据稳如实体表盘」。
  // 这里只钉**会变**的那些：计数、日期、百分比、统计值。静态标签不需要。
  const NUMERIC = ['.stat-number', '.record-no', '.funnel-value', '.insight-metric-value', '.city-num',
    '.ctype-num', '.board-col-count', '.step-date', '.multi-company-count',
    '.dwell-days', '.spark-axis', '.drop-meta', '.drop-counts b', '.resume-progress-value', '.resume-block-count'];
  const missing = NUMERIC.filter(sel => {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const blocks = [...css.matchAll(new RegExp(esc + '\\s*\\{[^{}]*\\}', 'g'))].map(m => m[0]);
    return !blocks.some(b => b.includes('tabular-nums'));
  });
  assert.deepStrictEqual(missing, [], `这些数字位没有 font-variant-numeric: tabular-nums：${missing.join(', ')}`);
  // 日期列是属性选择器，单独钉一次（它的选择器形态与上面不同）
  assert.ok(/td\[data-label="投递日期"\]\s*\{[^{}]*tabular-nums/.test(css), '台账日期列必须 tabular-nums');
});

check('toast 是磨砂玻璃：降级底与玻璃底都走令牌，且玻璃规则包在 @supports 里', () => {
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  // 规范的 toast 配方 = 磨砂玻璃 + 降级。这里要钉**两条**规则，缺一不可：
  //   · @supports 外：.88 半透明白底（不支持 backdrop-filter 的浏览器靠它保证可读）
  //   · @supports 内：.72 白底 + saturate(180%) blur(20px)（与侧栏、插件顶栏同源的玻璃配方）
  // 只留 .88 就退回"半透明"而不是"磨砂"；只留 .72 且不包在 @supports 里，
  // 则不支持的浏览器上既没磨砂又更透 → 文字直接糊在底下内容上。
  // 底色必须走令牌而不是写死 rgba(255,255,255,.72)：写死的话深色模式翻不了，
  // toast 会在黑底上变成一块刺眼的白玻璃。
  assert.ok(/\.toast\s*\{[^{}]*background:\s*var\(--toast-bg\)/.test(css),
    'toast 的降级底应走 var(--toast-bg)');
  const glass = /\.toast\s*\{[^{}]*var\(--toast-glass\)[^{}]*\}/.exec(css);
  assert.ok(glass, 'toast 缺磨砂玻璃规则：应有 var(--toast-glass) + backdrop-filter');
  assert.ok(/backdrop-filter:\s*saturate\(180%\) blur\(20px\)/.test(glass[0]),
    'toast 的磨砂配方应与侧栏/插件顶栏同源：saturate(180%) blur(20px)');
  assert.ok(/-webkit-backdrop-filter/.test(glass[0]), 'toast 的玻璃规则缺 -webkit- 前缀，Safari 上拿不到磨砂');
  assert.ok(/--toast-bg:\s*rgba\(255, 255, 255, \.88\)/.test(css),
    '--toast-bg 的浅色值应是 .88 半透明白（@supports 外的降级底）');
  // 玻璃规则必须真的在 @supports 里（{0,120} 限定跨度，避免匹配到远处的另一个块）
  assert.ok(/@supports \(backdrop-filter[\s\S]{0,120}?\{\s*\.toast\s*\{[^{}]*var\(--toast-glass\)/.test(css),
    'toast 的玻璃规则必须包在 @supports (backdrop-filter) 块里，否则不支持的浏览器上会失去降级');
  assert.ok(/--toast-glass:\s*rgba\(255, 255, 255, \.72\)/.test(css),
    '--toast-glass 的浅色值应是 .72（与侧栏玻璃同源配方）');
});

check('@keyframes view-in 只定义一份，且入场位移与时长符合规范', () => {
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  // 曾经 base.css 与 apple.css 各定义一份（6px/.18s 与 16px/.4s），同特异性、
  // apple.css 在后 → base 那份被整条压死。改它没有任何效果，也不报错。
  const defs = css.split('@keyframes view-in').length - 1;
  assert.strictEqual(defs, 1, `@keyframes view-in 被定义了 ${defs} 次；重复定义不报错，只会让改错文件的人白改`);
  assert.ok(/@keyframes view-in \{[^}]*translateY\(16px\)/.test(css),
    'view-in 的入场位移应是 translateY(16px)（规范：进入动画只做 fade + translateY(16px)）');
  const rules = [...css.matchAll(/\.view\.is-entering \{ animation: view-in ([^;]+);/g)].map(m => m[1]);
  assert.deepStrictEqual(rules, ['.4s var(--ease)'],
    `视图入场应是 .4s + ease-apple（规范的"页面切换 400ms"档），实际：${rules.join(' | ') || '（没有）'}`);
  // 关闭动画的唯一入口是 reduced-motion 块（通配符 + !important，压得住任何文件顺序）
  assert.ok(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?animation-duration: \.01ms !important/.test(css),
    'prefers-reduced-motion 的全局降级丢了：所有动画对前庭敏感用户都关不掉');
});

check('入场错峰 stagger：四个组、60ms 一档、封顶第 8 个，且不碰命令面板（v4.13.0）', () => {
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.strictEqual(css.split('@keyframes fade-up').length - 1, 1, '@keyframes fade-up 应只定义一份');
  assert.ok(/@keyframes fade-up \{[^}]*translate3d\(0, 16px, 0\)/.test(css),
    'fade-up 的位移应是 translate3d(0, 16px, 0)（规范：进入动画只做 fade + translateY(16px)，不做弹跳/旋转）');
  const GROUP = ':is(.stats, .insight-grid, .board-cols, .resume-layout)';
  const esc = GROUP.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 必须挂在 .view.is-entering 下：无条件挂上去的话，每次数据重渲染都会重播整组入场动画
  const main = new RegExp('\\.view\\.is-entering ' + esc + ' > \\* \\{[^{}]*animation: fade-up \\.4s var\\(--ease\\) both[^{}]*animation-delay: calc\\(var\\(--stagger-i, 0\\) \\* 60ms\\)[^{}]*\\}').exec(css);
  assert.ok(main, '错峰主规则丢了或改了形态：应是 .view.is-entering ' + GROUP + ' > * { animation: fade-up .4s var(--ease) both; animation-delay: calc(var(--stagger-i, 0) * 60ms); }');
  // 档位：第 2..8 个依次 1..7（60ms 一档），第 9 个起封顶 8
  for (let i = 2; i <= 8; i++) {
    assert.ok(new RegExp('\\.view\\.is-entering ' + esc + ' > :nth-child\\(' + i + '\\) \\{ --stagger-i: ' + (i - 1) + '; \\}').test(css),
      `第 ${i} 个元素的 --stagger-i 应是 ${i - 1}（规范 stagger 60ms 一档）`);
  }
  assert.ok(new RegExp('\\.view\\.is-entering ' + esc + ' > :nth-child\\(n\\+9\\) \\{ --stagger-i: 8; \\}').test(css),
    '错峰必须封顶：第 9 个及以后统一 --stagger-i: 8，否则一组 20 个元素里最后一个要等 1.2 秒才出现');
  // 命令面板刻意排除：它的结果列表每敲一个字就重渲染，错峰会变成闪烁干扰
  assert.ok(!GROUP.includes('cmd'), '错峰组里不应出现命令面板');
  assert.ok(!/\.cmd-results[^{}]*\{[^{}]*fade-up/.test(css), '命令面板的结果列表不应参与错峰');
});

check('is-entering 是瞬时态：入场动画放完必须摘掉，否则数据重渲染会重播整组动画', () => {
  // 先取函数体再剥行注释（顺序反过来会误伤别处字符串里的 //，例如 https://）
  const raw = /function switchView\(name\) \{[\s\S]*?\n      \}/.exec(html);
  assert.ok(raw, '产物里找不到 switchView');
  const fn = raw[0].replace(/\/\/[^\n]*/g, '');
  assert.ok(/clearTimeout\(enteringTimer\)/.test(fn),
    'switchView 必须先 clearTimeout(enteringTimer)：连续快速切视图时，上一次的定时器会在新视图入场途中摘掉类、把动画截断');
  const at = fn.indexOf('enteringTimer = setTimeout(');
  assert.ok(at > 0, 'switchView 必须安排一个摘掉 is-entering 的定时器——加了就永不摘的话，这个类名是假的瞬时态');
  const after = fn.slice(at);
  assert.ok(/classList\.remove\('is-entering'\)/.test(after), '定时器的回调必须真的摘掉 is-entering');
  const ms = /setTimeout\([\s\S]*?,\s*(\d+)\)/.exec(after);
  assert.ok(ms, 'is-entering 的摘除定时器应写明延时');
  assert.ok(Number(ms[1]) >= 900,
    `摘除延时 ${ms[1]}ms 太短：视图自身 .4s + 最末错峰元素 8×60ms 起步 + 自身 .4s ≈ 880ms，提前摘会截断动画`);
});

// ─────────────────────────────────────────────
// v4.13.0 视觉打磨：旧调色盘清零 / 按钮档位 / 模块间距
// ─────────────────────────────────────────────
check('Apple 化之前的旧调色盘零残留（钴蓝焦点环、藏青投影、盘外红）', () => {
  // 剥注释是必须的：本批清理写的说明注释里逐个点名了这些旧色值来解释"为什么删"，
  // 不剥的话注释会替已经删掉的声明顶罪，守卫永远绿。
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  const LEGACY = [
    'rgba(39, 73, 214',   // 旧钴蓝主色的焦点环（现主色是 #0071e3）
    'rgba(16, 24, 40',    // 藏青投影
    'rgba(20, 29, 54',    // 藏青投影（dialog）
    'rgba(24, 31, 49',    // 藏青 backdrop
    'rgba(33, 45, 75',    // 藏青投影（移动端卡片行）
    '#b23a1f', '#fdecea', '#f6ded4'   // 调色盘外的棕红 / 粉 / 桃
  ];
  const alive = LEGACY.filter(c => css.includes(c));
  assert.deepStrictEqual(alive, [],
    `这些 Apple 化之前的旧色又出现在产物里：${alive.join(', ')}。` +
    '它们要么是被 apple.css 整条压死的死规则（改了没反应），要么是绕开令牌的盘外色（深色模式下无法翻转）。');
  // 危险色的 hover 必须是一个**独立**令牌值：.kv-del-btn 的常态底色就是 --danger-soft，
  // 若 hover 也指向同一个值，鼠标划上去毫无反馈——静默失效、零报错。
  const soft = /--danger-soft:\s*(#[0-9a-f]{6})/i.exec(css);
  const hover = /--danger-soft-hover:\s*(#[0-9a-f]{6})/i.exec(css);
  assert.ok(soft && hover, '--danger-soft 与 --danger-soft-hover 都必须在 :root 里定义');
  assert.notStrictEqual(soft[1].toLowerCase(), hover[1].toLowerCase(),
    `--danger-soft-hover(${hover[1]}) 与 --danger-soft(${soft[1]}) 同值：` +
    '.kv-del-btn 的常态底色就是 --danger-soft，同值等于 hover 完全没有视觉反馈');
  assert.ok(/\.kv-del-btn:hover \{ background: var\(--danger-soft-hover\); \}/.test(css),
    '.kv-del-btn:hover 必须用 --danger-soft-hover');
});

check('.btn.danger 这类"看着像在用其实匹配不到元素"的死规则不得复活', () => {
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  // .btn.danger 要求元素同时带 btn 与 danger 两个类；DOM 里实际用的是
  // .btn-danger（连字符）与 .text-button danger，两者都不是 .btn.danger。
  assert.ok(!/\.btn\.danger\b/.test(css), '.btn.danger 是死规则（没有元素同时带这两个类），不得复活');
  // 真正在用的两个必须都在，否则删错了
  assert.ok(/\.btn-danger \{/.test(css), '.btn-danger（连字符）必须存在，template.html 有两处在用');
  assert.ok(/\.text-button\.danger:hover \{/.test(css), '.text-button.danger:hover 必须存在，四处删除按钮靠它上色');
  // DOM 侧对账：不许出现 class="btn danger" 这种会被误认为有样式的组合
  assert.ok(!/class="btn danger"/.test(html), 'DOM 里不该有 class="btn danger"（那会指向已删除的死规则）');
});

check('按钮与输入框的高度严格落在规范的 32 / 44 / 52 三档上', () => {
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  // 规范的三档：32（小）/ 44（标准，同时是 Apple 的最小触控目标）/ 52（大）。
  // 此前 .btn 是 38px —— 一个档位外的野值，看起来"差不多"，实则每个工具栏都比规范矮 6px。
  // 只钉**全局**三档；上下文里的紧凑覆盖（.kv-row .control 38px、.exp-card-tools .text-button 27px 等）
  // 是刻意的密度让步，不在此列。
  const TIERS = [
    ['.btn', 44], ['.btn-small', 32], ['.control', 44]
  ];
  for (const [sel, px] of TIERS) {
    // 选择器必须**恰好**是这个类（行首起、紧跟 {）：这样 .mail-head-actions .btn、
    // .cmd-input-row .control、textarea.control 一类上下文覆盖不会被算进来。
    // 取**最后一条**匹配：base.css 与 apple.css 的同名规则特异性相同，bundle 里 apple.css
    // 在后 → 它才是生效的那条。base.css 至今仍留着 min-height:36px 之类被压死的旧声明，
    // 若按"第一条匹配"断言就会读到死值，守卫反而会误判。
    const re = new RegExp('(?:^|\\n)\\s*' + sel.replace('.', '\\.') + '\\s*\\{[^{}]*\\}', 'g');
    const all = [...css.matchAll(re)].map(m => m[0]);
    assert.ok(all.length >= 1, `找不到 ${sel} 的全局规则`);
    const m = /min-height: (\d+)px/.exec(all[all.length - 1]);
    assert.ok(m, `${sel} 的生效规则里没有 min-height`);
    assert.strictEqual(Number(m[1]), px, `${sel} 的 min-height 应是 ${px}px（规范档位 32/44/52），实际 ${m[1]}px`);
  }
  assert.ok(/\.btn \{[^{}]*padding: 0 24px/.test(css), '.btn（44 档）的 padding-x 应是规范的 24px');
  assert.ok(/\.btn-small \{[^{}]*padding: 0 16px/.test(css), '.btn-small（32 档）的 padding-x 应是规范的 16px');
});

check('模块间距落在规范的 24/32/40 档上（此前普遍 18-20，低于规范下限）', () => {
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  // 规范的间距节奏：组件内 8/12/16，模块间 24/32/40，分区间 96/128。
  // 这里是工具页，刻意**不**采用分区间那一档（营销页尺度），但模块间不得低于 24。
  // 三处都用「同时含标识性声明」的方式锁定桌面档那一条规则：bundle 里 base.css 在前，
  // 它的窄屏媒体查询（如 .stats{gap:12px}）会先被 .exec() 匹配到，读到的是收紧后的值，
  // 直接取第一条会误判桌面档不达标。
  const m = /\.view \{[^{}]*display: grid[^{}]*gap: (\d+)px/.exec(css);
  assert.ok(m, '找不到 .view 的桌面档规则');
  assert.ok(Number(m[1]) >= 24, `.view 的模块间距 ${m[1]}px 低于规范的模块间下限 24px`);
  // .shell 在 bundle 里有三条：桌面档 + 两个窄屏档（媒体查询里刻意收紧）。
  // 取**第一条**即桌面档——档位要求只针对桌面，窄屏收紧是合理的密度让步。
  const shell = /(^|\n)\s*\.shell \{[^{}]*padding: (\d+)px (\d+)px (\d+)px/.exec(css);
  assert.ok(shell, '找不到 .shell 的 padding');
  assert.ok(Number(shell[2]) >= 24 && Number(shell[3]) >= 32,
    `.shell 内边距 ${shell[2]}/${shell[3]}px 偏紧，规范要求模块间 24/32 起`);
  const stats = /\.stats \{[^{}]*repeat\(6[^{}]*gap: (\d+)px/.exec(css);
  assert.ok(stats && Number(stats[1]) >= 16, `.stats 桌面档（6 列）卡间距应 ≥16px，实际 ${stats ? stats[1] : '?'}px`);
  const ig = /\.insight-grid \{[^{}]*display: grid[^{}]*gap: (\d+)px/.exec(css);
  assert.ok(ig && Number(ig[1]) >= 24, `.insight-grid 间距应 ≥24px，实际 ${ig ? ig[1] : '?'}px`);
  // 窄屏收紧是允许的，但也得落在规范的间距档上，不许留 10px 这类档位外的野值
  for (const mm of css.matchAll(/\.stats \{\s*gap: (\d+)px/g)) {
    assert.ok([8, 12, 16, 24, 32, 40].includes(Number(mm[1])),
      `.stats 有一处 gap: ${mm[1]}px 不在规范的间距档（8/12/16/24/32/40）上`);
  }
});

check('柔底与卡片承托影全部走令牌（深色模式的前置：黑底上 rgba(0,0,0,.04) 是不可见的）', () => {
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  // 失效模式：黑底上叠 rgba(0,0,0,.04) 等于什么都没叠，于是 hover / 按下 / 激活 / 选中
  // 全部静默失去反馈——控制台零报错、元素都在，用户只会觉得"点了没反应"。
  const stray = [...css.matchAll(/background:\s*rgba\(0, 0, 0, \.0\d\)/g)].map(m => m[0]);
  assert.deepStrictEqual(stray, [],
    `还有 ${stray.length} 处柔底没走 --wash-* 令牌：${stray.join(' | ')}`);
  const WASH = [['--wash-1', 'rgba(0, 0, 0, .02)'], ['--wash-2', 'rgba(0, 0, 0, .03)'],
                ['--wash-3', 'rgba(0, 0, 0, .04)'], ['--wash-4', 'rgba(0, 0, 0, .06)']];
  for (const [name, val] of WASH) {
    const defined = new RegExp(name.replace(/-/g, '\\-') + ':\\s*' + val.replace(/[.()]/g, '\\$&'));
    assert.ok(defined.test(css), `${name} 应定义为 ${val}（等值收令牌，不许顺手改值）`);
    assert.ok(css.includes(`var(${name})`), `${name} 定义了却没有任何使用点——令牌层与使用层脱节了`);
  }
  assert.ok(/--sh-card: 0 1px 2px rgba\(0, 0, 0, \.04\)/.test(css),
    '--sh-card 应定义为 0 1px 2px rgba(0,0,0,.04)');
  assert.strictEqual(css.split('0 1px 2px rgba(0, 0, 0, .04)').length - 1, 1,
    '卡片承托影的字面值应只剩 --sh-card 定义处一份，其余 5 个使用点全部走 var(--sh-card)');
  assert.ok(/--sh-ambient: var\(--sh-card\),/.test(css),
    '--sh-ambient 的第一层应复用 var(--sh-card)，两处各写一遍就会各自漂移');
});

// ─────────────────────────────────────────────
// v4.13.0 深色模式：令牌覆盖完整性 / 阶段色阶对比度 / 与插件端 dark palette 对账
// ─────────────────────────────────────────────
// 从 CSS 文本里取出某个 :root 块的 --name: value 映射
function parseRoot(block) {
  const out = {};
  for (const m of block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}
// 两种注释都要剥：CSS 的 /* */ 与 HTML 的 <!-- -->。
// 后者是实打实踩过才加的——template.html 里解释 color-scheme 的那段注释，正文写着
// "@media (prefers-color-scheme: dark)"，只剥 /* */ 时它会被 indexOf 当成真正的暗色块，
// 于是"暗色块必须在浅色色阶之后"这条守卫读到偏移 238（文档开头）而误判。
// 这是本仓第 4 次踩同一形状的坑（前几次是 CSS 块注释与 JS 行注释）：
// 凡是用文本搜索做断言，解释性文字就会替被检查的代码"顶罪"或"冒充"。
const CSS_NOCOMMENT = html.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
const LIGHT_ROOT = parseRoot((/:root \{([\s\S]*?)\n    \}/.exec(CSS_NOCOMMENT) || [, ''])[1]);
const DARK_BLOCK = /@media \(prefers-color-scheme: dark\) \{([\s\S]*?)\n    \}/.exec(CSS_NOCOMMENT);
const DARK_ROOT = parseRoot((/@media \(prefers-color-scheme: dark\) \{\s*:root \{([\s\S]*?)\n      \}/.exec(CSS_NOCOMMENT) || [, ''])[1]);

check('深色模式：浅色 :root 里每个「带字面色」的令牌都在暗色块里有覆盖', () => {
  assert.ok(DARK_BLOCK, '产物里找不到 @media (prefers-color-scheme: dark) 块');
  // 判据是**值里有没有字面色**，而不是靠一份手写的令牌名单：
  // 名单一定会漏，且新增令牌时没人记得回来补。值是 var(...) 的令牌会自动跟随
  // （--shadow/--shadow-1/--shadow-2/--ring/--radius 都是），几何与曲线令牌与主题无关。
  const hasLiteralColor = v => /#[0-9a-fA-F]{3,8}\b/.test(v) || /rgba?\(/.test(v);
  const isNoop = v => /rgba\([^)]*,\s*0\)$/.test(v);          // --hi 那类零 alpha，翻不翻都一样
  const missing = Object.entries(LIGHT_ROOT)
    .filter(([, v]) => hasLiteralColor(v) && !isNoop(v))
    .map(([k]) => k)
    .filter(k => !(k in DARK_ROOT));
  assert.deepStrictEqual(missing, [],
    `这些令牌的值带字面色，但深色模式下没有覆盖，会保持浅色值：${missing.join(', ')}。` +
    '典型后果：黑底上一块白玻璃、看不见的滚动条滑块、或者对比度翻车的灰字。');
});

check('深色模式：柔底 / 滑块 / 玻璃在暗色下必须翻成白基（黑基在黑底上等于没有）', () => {
  // 失效模式极其安静：rgba(0,0,0,.04) 叠在 #1c1c1e 上肉眼不可辨，
  // 于是 hover / 按下 / 激活态全部哑掉，控制台零报错，用户只觉得"点了没反应"。
  for (const name of ['wash-1', 'wash-2', 'wash-3', 'wash-4', 'thumb', 'thumb-hover']) {
    const v = DARK_ROOT[name];
    assert.ok(v, `暗色块缺 --${name}`);
    assert.ok(/rgba\(255, 255, 255/.test(v), `--${name} 在暗色下应是白基 rgba(255,255,255,…)，实际 ${v}`);
  }
  // 玻璃与遮罩方向相反：玻璃要反色成深底，遮罩要更深
  assert.ok(/rgba\(28, 28, 30/.test(DARK_ROOT['glass'] || ''), `--glass 暗色应是深色反色玻璃，实际 ${DARK_ROOT['glass']}`);
  // alpha 必须按 "0." + 数字 解析，不能把数字当整数再除 100：
  // CSS 的 .3 是 0.3、.10 才是 0.10。按整数解析会把 .3 读成 0.03，
  // 于是"暗色遮罩比浅色更深"这条断言方向整个反过来还照样绿（negative test 抓到的）。
  const alphaOf = v => Number('0.' + /rgba\(0, 0, 0, \.(\d+)\)/.exec(v || '')[1]);
  const scrimDark = alphaOf(DARK_ROOT['scrim']), scrimLight = alphaOf(LIGHT_ROOT['scrim']);
  assert.ok(scrimDark > scrimLight,
    `暗色遮罩 alpha（${scrimDark}）必须比浅色（${scrimLight}）更大，否则弹窗在暗底上浮不出来`);
});

check('暗色块必须排在浅色阶段色阶之后（同特异性下位置决定谁生效）', () => {
  // v4.14.0 真的发布过这个 bug：暗色块紧跟 :root 放在文件前部，而浅色阶段色阶在 200 行之后，
  // 两者选择器逐字相同、特异性相同 → 浅色胜出。结构性令牌（:root）照常生效，
  // 所以整体看着"深色模式能用"，只有阶段徽章仍是「浅蓝底 + 深蓝字」的小药丸。
  // 对比度守卫验的是暗色值本身，验不出"谁生效"——顺序必须单独钉住。
  // 这类失效在本仓反复出现（view-in 重复定义、base.css 的旧钴蓝焦点环都是同一形状）：
  // 同特异性 + 靠文件顺序决胜 + 零报错。
  // 用 CSS_NOCOMMENT 而不是 html：template.html 的解释性注释里就写着这个 @media 字样，
  // 直接搜 html 会命中注释（偏移 238），把顺序判断整个带偏。
  const darkAt = CSS_NOCOMMENT.indexOf('@media (prefers-color-scheme: dark)');
  const rampAt = CSS_NOCOMMENT.indexOf('.badge[data-stage="一面"], .step[data-stage="一面"] { --stage-color: #0071e3');
  assert.ok(darkAt > 0, '产物里找不到暗色块');
  assert.ok(rampAt > 0, '产物里找不到浅色阶段色阶的定位锚（一面那一档）');
  assert.ok(darkAt > rampAt,
    `暗色块（偏移 ${darkAt}）必须排在浅色阶段色阶（偏移 ${rampAt}）之后；` +
    '反过来的话深色模式下阶段色阶会被浅色整条压回去，且不报错');
});

check('阶段色阶必须与 STAGE_PRESETS 一一对应（浅色 + 暗色两套都要齐全）', () => {
  // 这条守卫的价值：新增阶段时只改 shared/stages.js 就会**功能全通但没配色**——
  // 徽章落回中性灰、分布条落回 --accent 蓝，不报错也不难看，于是很容易就这么发出去。
  // 这里按名字逐一对账，缺哪一档直接点名。浅色与暗色各查一遍（暗色是 v4.14.0 才有的第二套）。
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  const presets = [...require(path.resolve(__dirname, '../shared/stages.js')).STAGE_PRESETS];
  const darkM = /@media \(prefers-color-scheme: dark\) \{([\s\S]*?)\n    \}/.exec(css);
  assert.ok(darkM, '产物里找不到 @media (prefers-color-scheme: dark) 块');
  const darkCss = darkM[1];
  // 浅色部分 = 全文**挖掉**暗色块，而不是"取暗色块之前的部分"：
  // 暗色块现在排在 apple.css 末尾（见下面的顺序守卫），按位置切会把整个浅色色阶切没。
  const lightCss = css.replace(darkM[0], '');
  const namesIn = src => [...new Set([...src.matchAll(/\.badge\[data-stage="([^"]+)"\]/g)].map(m => m[1]))];
  const lightNames = namesIn(lightCss), darkNames = namesIn(darkCss);
  const missLight = presets.filter(s => !lightNames.includes(s));
  const missDark = presets.filter(s => !darkNames.includes(s));
  assert.deepStrictEqual(missLight, [], `浅色色阶缺这些阶段的配色：${missLight.join(', ')}（徽章会落回中性灰、分布条落回 --accent）`);
  assert.deepStrictEqual(missDark, [], `暗色色阶缺这些阶段的配色：${missDark.join(', ')}（深色模式下会沿用浅色值，在暗底上不可读）`);
  const extraLight = lightNames.filter(s => !presets.includes(s));
  const extraDark = darkNames.filter(s => !presets.includes(s));
  assert.deepStrictEqual(extraLight, [], `浅色色阶里有预设之外的阶段名（改名后留下的孤儿）：${extraLight.join(', ')}`);
  assert.deepStrictEqual(extraDark, [], `暗色色阶里有预设之外的阶段名：${extraDark.join(', ')}`);
});

check('深色模式：阶段色阶 15 档的对比度逐档复算，chip 内 ≥4.5:1、对 surface ≥4.5:1', () => {
  // 这条守卫是"色阶可以按审美改、但改不坏可读性"的保证：
  // 暗色阶段的取值是按规则推导的临时方案（亮度区间反转映射 + 对比度求解），
  // 色相审美留给人定夺，但只要动过就重新复算，不达 WCAG AA 直接红。
  const hex2rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
  const lin = v => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const surface = hex2rgb(DARK_ROOT['surface'].trim());
  const darkCss = DARK_BLOCK[1];
  const rows = [...darkCss.matchAll(/\.badge\[data-stage="([^"]+)"\][^{]*\{ --stage-color: (#[0-9a-f]{6}); --stage-soft: rgba\((\d+), (\d+), (\d+), (\.?\d+)\)/g)];
  assert.strictEqual(rows.length, 15, `暗色阶段色阶应恰好 15 档，实际解析到 ${rows.length} 档`);
  const bad = [];
  for (const [, stage, hex, r, g, b, a] of rows) {
    const fg = hex2rgb(hex);
    const alpha = Number(a);
    // soft 底 = 该色 alpha 叠在 --surface 上
    const bg = [fg[0] * alpha + surface[0] * (1 - alpha), fg[1] * alpha + surface[1] * (1 - alpha), fg[2] * alpha + surface[2] * (1 - alpha)];
    const inChip = ratio(fg, bg), onSurface = ratio(fg, surface);
    if (inChip < 4.5) bad.push(`${stage} chip 内 ${inChip.toFixed(2)}:1`);
    if (onSurface < 4.5) bad.push(`${stage} 对 surface ${onSurface.toFixed(2)}:1`);
  }
  assert.deepStrictEqual(bad, [], `暗色阶段色阶有档位不达 WCAG AA（4.5:1）：${bad.join('；')}`);
  // 递进关系不能被改坏：一面→五面是同色相同饱和度的纯亮度递进，暗色下必须**递增**
  // （浅色下是递减；暗底上若也递减，靠后的阶段会压进背景里看不见）
  const L = hex => { const [r, g, b] = hex2rgb(hex); const mx = Math.max(r, g, b), mn = Math.min(r, g, b); return (mx + mn) / 2; };
  // pick 返回 **hex 字符串**而不是 rgb 数组：L() 自己会调 hex2rgb，
  // 这里先转一次会让 L() 对数组再转一次 → 全 NaN（第一次跑就是这样，对比度部分反而是对的）。
  const pick = n => new RegExp(`\\.badge\\[data-stage="${n}"\\][^{]*\\{ --stage-color: (#[0-9a-f]{6})`).exec(darkCss)[1];
  const blues = ['一面', '二面', '三面', '四面', '五面'].map(n => L(pick(n)));
  for (let i = 1; i < blues.length; i++) {
    assert.ok(blues[i] > blues[i - 1],
      `暗色下一面→五面的亮度必须严格递增（第 ${i} 档 ${blues[i - 1].toFixed(3)} → ${blues[i].toFixed(3)}），否则五档蓝会变成同色`);
  }
});

check('深色模式：网页端暗色结构层与插件端 dark palette 逐项对账（两端不得各配一套暗色）', () => {
  // 插件端 common/tokens.js 的 dark palette 每个值都注明了出自设计资源，且已经上线跑过。
  // 网页端复用同一套取值，用户在同一台机器上切系统主题时两端不会割裂。
  // 这条守卫把"复用"变成机器可查的约束——任何一端改了暗色值，另一端会立刻红。
  const extTokens = fs.readFileSync(path.resolve(__dirname, '../extension/common/tokens.js'), 'utf8');
  const darkBlock = /dark: \{([\s\S]*?)\n    \}/.exec(extTokens);
  assert.ok(darkBlock, 'extension/common/tokens.js 里找不到 dark palette');
  const ext = {};
  for (const m of darkBlock[1].matchAll(/(\w+):\s*'([^']+)'/g)) ext[m[1]] = m[2];
  const norm = v => String(v).replace(/\s+/g, '').toLowerCase();
  // [插件端键, 网页端令牌]
  const MAP = [
    ['bg', 'surface'], ['bgSub', 'surface-2'], ['bgHover', 'surface-3'],
    ['text', 'ink'], ['textMute', 'faint'], ['border', 'line-strong'], ['borderSoft', 'line'],
    ['accent', 'accent'], ['accentHover', 'accent-ink'],
    ['danger', 'danger'], ['warn', 'warn'], ['glass', 'glass']
  ];
  const drift = [];
  for (const [ek, wk] of MAP) {
    if (!(ek in ext)) { drift.push(`插件端 dark 缺 ${ek}`); continue; }
    if (!(wk in DARK_ROOT)) { drift.push(`网页端暗色块缺 --${wk}`); continue; }
    if (norm(ext[ek]) !== norm(DARK_ROOT[wk])) {
      drift.push(`--${wk}: 网页 ${DARK_ROOT[wk]} vs 插件 dark.${ek} ${ext[ek]}`);
    }
  }
  assert.deepStrictEqual(drift, [], `两端暗色取值漂移：${drift.join('；')}`);
  // 网页端 --bg 比插件端更深一档（插件 bg 是面板底=网页的卡片底），这个差异是刻意的，钉住它
  assert.strictEqual(DARK_ROOT['bg'], '#000000', '网页端页面画布应是 #000000（Apple 暗色 systemBackground 基色）');
});

check('深色模式的入口声明齐全：color-scheme 与两条 theme-color 变体', () => {
  // 只写 <meta name="color-scheme" content="light"> 等于向浏览器声明"本站不支持深色"，
  // 表单控件与滚动条会保持浅色 UA 样式，与 CSS 里的 @media (prefers-color-scheme: dark) 自相矛盾。
  assert.ok(/<meta name="color-scheme" content="light dark">/.test(html),
    'color-scheme 必须是 "light dark"；只写 light 会让 UA 控件在深色下仍是浅色');
  // theme-color 决定手机地址栏 / 桌面标签条的颜色，缺深色变体就是一条刺眼的白
  const light = /<meta name="theme-color" content="(#[0-9a-f]{6})" media="\(prefers-color-scheme: light\)"/.exec(html);
  const dark = /<meta name="theme-color" content="(#[0-9a-f]{6})" media="\(prefers-color-scheme: dark\)"/.exec(html);
  assert.ok(light && dark, 'theme-color 必须给 light 与 dark 两条 media 变体');
  // 取值要与 --bg 的两套值一致，否则地址栏与页面底色会错开一条缝
  assert.strictEqual(light[1].toLowerCase(), LIGHT_ROOT['bg'].trim().toLowerCase(),
    '浅色 theme-color 应与 --bg 的浅色值一致');
  assert.strictEqual(dark[1].toLowerCase(), DARK_ROOT['bg'].trim().toLowerCase(),
    '深色 theme-color 应与 --bg 的深色值一致');
  // manifest 的 background_color 规范上不支持深色变体（PWA 启动闪屏在深色下会白一下），
  // 这是平台限制不是缺陷，但要钉住它仍是浅色值，别有人误改成暗色导致浅色用户闪黑屏。
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../manifest.webmanifest'), 'utf8'));
  assert.strictEqual(manifest.background_color, '#f5f5f7',
    'manifest 的 background_color 应保持浅色（规范不支持 media 变体，改暗会让浅色用户启动时闪黑屏）');
});

// ─────────────────────────────────────────────
// 公司名模糊匹配：真实公司对回归表 + 机构名不重复渲染
// ─────────────────────────────────────────────
check('公司名模糊匹配：真实公司对回归表（首字闸门修的就是这类静默误匹配）', () => {
  const { companyMatchScore } = helpers;
  // 必不命中：不同公司。第一行是用户实际遇到的 bug——修复前 score=0.667 命中，
  // 于是招商银行的邮件候选里混进了徽商银行的台账（7 条候选里 6 对 1 错）。
  // 根因：4 字中文名只有 3 个 bigram，招行与徽行共享「商银」+「银行」两个 → 2×2/(3+3)=0.667。
  // 兴业/平安/民生/宁波银行只共享「银行」一个 → 0.333 本来就正确排除，列进来是防阈值被放松。
  const MUST_NOT = [
    ['招商银行', '徽商银行'], ['招商银行', '兴业银行'], ['招商银行', '平安银行'],
    ['招商银行', '民生银行'], ['宁波银行', '徽商银行'], ['上海银行', '北京银行'],
    ['建设银行', '交通银行'], ['中信银行', '中信证券'],   // 同字号不同行业，靠 Dice=0.333 排除
    ['太平洋保险', '平安保险'], ['特斯拉', '美团']
  ];
  // 必命中：同一家公司的不同写法。这一组防"修过头"——首字闸门只该拦不同字号，
  // 不能把真实的后缀差异 / 缩写 / 城市中缀误杀（这些全部在相等或包含分支就返回了，
  // 根本走不到闸门；列出来是为了以后有人调整分支顺序时立刻红）。
  const MUST = [
    ['腾讯科技（深圳）有限公司', '腾讯'], ['华为', '华为技术'], ['字节跳动', '字节跳动科技'],
    ['北京字节跳动科技有限公司', '字节跳动'], ['蚂蚁集团', '蚂蚁'], ['美团', '美团点评'],
    ['顺丰', '顺丰科技'], ['招商银行', '招商银行杭州分行'], ['中国招商银行', '招商银行'],
    // 这一对专门用来钉住「闸门必须在包含分支之后」：两个 slug 都 ≤5 字（闸门会生效）、
    // 首字不同（甄 vs 东）、且互相包含（正确答案是 0.9）。闸门若被挪到包含之前就会返回 0。
    // 注意 ['中国招商银行','招商银行'] 触发不了这个顺序问题——归一化后 6 字，超出闸门的 ≤5 字限定。
    ['东方甄选', '甄选']
  ];
  const wrongHits = MUST_NOT.filter(([a, b]) => companyMatchScore(a, b) >= 0.6)
    .map(([a, b]) => `${a}↔${b}=${companyMatchScore(a, b).toFixed(3)}`);
  assert.deepStrictEqual(wrongHits, [],
    `这些不同公司被判为匹配（会把错误台账混进邮件候选，人工复核时极易顺手选错）：${wrongHits.join('；')}`);
  const missed = MUST.filter(([a, b]) => companyMatchScore(a, b) < 0.6)
    .map(([a, b]) => `${a}↔${b}=${companyMatchScore(a, b).toFixed(3)}`);
  assert.deepStrictEqual(missed, [],
    `这些同一公司的不同写法没匹配上（漏召回比误命中更难发现，用户只会觉得"邮件没关联上"）：${missed.join('；')}`);
  // 闸门必须只在 Dice 兜底分支、且只对短中文名生效：拉丁名的拼写容错靠的就是 Dice，
  // 若把闸门加在相等/包含之前或扩到拉丁名，这类容错会一起被杀掉。
  // 断言方式是「companyMatchScore 与裸 diceCoefficient 等值」而不是「≥0.6」——
  // tencent/tencnet 的 Dice 本来就只有 0.5（不到阈值），要证明的是**闸门没把它归零**。
  const { diceCoefficient } = helpers;
  const latin = diceCoefficient('tencent', 'tencnet');
  assert.ok(latin > 0, '拉丁名的 Dice 应仍产生非零相似度');
  assert.strictEqual(companyMatchScore('Tencent', 'tencnet'), latin,
    '拉丁名不应经过首字闸门：companyMatchScore 应等于裸 diceCoefficient');
  // 对照组：同样"首字不同 + 尾部相同"的短中文名必须被闸门归零（这正是招行/徽行那一类）
  assert.strictEqual(companyMatchScore('招商银行', '徽商银行'), 0, '短中文名首字不同应被闸门归零');
  // 结构性断言：闸门那一行必须出现在「互相包含」分支**之后**。
  // 上面的 ['东方甄选','甄选'] 已经从行为上钉住了这一点，这里再钉一次源码顺序，
  // 是因为行为断言依赖"恰好有这么一对公司名"，而顺序才是真正要保住的不变量。
  const pureSrc = fs.readFileSync(path.resolve(__dirname, '../src/mail/pure.js'), 'utf8');
  const atContain = pureSrc.indexOf('if (na.includes(nb) || nb.includes(na)) return 0.9;');
  const atGate = pureSrc.indexOf('if (isShortCjkSlug(na) && isShortCjkSlug(nb) && na[0] !== nb[0]) return 0;');
  assert.ok(atContain > 0 && atGate > 0, 'companyMatchScore 的包含分支或首字闸门找不到了');
  assert.ok(atGate > atContain,
    '首字闸门必须写在「互相包含」分支之后：挪到前面会把 短名⊂长名 的真实缩写关系（如 甄选⊂东方甄选）误杀成 0');
});

check('机构名已写在岗位名里时不得重复渲染（实证：数字金融岗（成都分行）（成都分行））', () => {
  const { positionWithUnit } = core;
  assert.strictEqual(typeof positionWithUnit, 'function', 'core/company.js 应导出 positionWithUnit');
  // 重复的那一种：岗位名里已经带了机构名
  assert.strictEqual(positionWithUnit('数字金融岗（成都分行）', '成都分行', true), '数字金融岗（成都分行）');
  assert.strictEqual(positionWithUnit('数字金融岗（成都分行）', '成都分行'), '数字金融岗（成都分行）');
  assert.strictEqual(positionWithUnit('信息技术岗 西安分行', '西安分行'), '信息技术岗 西安分行');
  // 正常的那一种：岗位名里没有机构名，两种分隔符形态都要对
  assert.strictEqual(positionWithUnit('测试开发岗', '招银网络科技', true), '测试开发岗（招银网络科技）');
  assert.strictEqual(positionWithUnit('测试开发岗', '招银网络科技'), '测试开发岗 · 招银网络科技');
  // 边界：没有机构名 / 没有岗位名
  assert.strictEqual(positionWithUnit('测试开发岗', ''), '测试开发岗');
  assert.strictEqual(positionWithUnit('测试开发岗', null, true), '测试开发岗');
  assert.strictEqual(positionWithUnit('', '成都分行', true), '成都分行');
  assert.strictEqual(positionWithUnit(undefined, undefined), '');
  // 渲染点必须走 helper：内联拼接的两种形态都不得复活（分散判断迟早漏一处）
  const inlineEscaped = /escapeHtml\((?:record|item|target)\.position[^)]*\)\}\$\{(?:record|item|target)\.orgUnit \?/;
  const inlineRaw = /\$\{(?:record|item|target)\.position \|\| '未填岗位'\}\$\{(?:record|item|target)\.orgUnit \?/;
  assert.ok(!inlineEscaped.test(html), '有渲染点退回内联拼接 position + orgUnit（会重复渲染机构名）');
  assert.ok(!inlineRaw.test(html), '有渲染点退回内联拼接 position + orgUnit（未转义那一支）');
  assert.ok((html.match(/positionWithUnit\(/g) || []).length >= 7,
    'positionWithUnit 的调用点应 ≥7（1 处定义 + 6 处渲染点；邮件候选那一处随多选改造再 +1）');
});

// ─────────────────────────────────────────────
// v4.16.0 邮件字段就地编辑：不嵌 label / 日期不静默兜底 / 草稿不被重渲染冲掉 / deadline 贯通
// ─────────────────────────────────────────────
check('邮件字段的输入框不得嵌在 <label> 里（否则点日期框会连带切换勾选）', () => {
  // label 的默认行为是把点击转发给它内部的表单控件。把 date/text/select 放进包着 checkbox 的
  // label 里，用户点日期框就会连带勾选/取消勾选那个字段——不报错、看起来"点一下跳两下"，
  // 是内联编辑改造最容易踩的坑。所以每行必须是 label（只包 checkbox）与编辑器容器**并列**。
  // ⚠️ 必须先剥 JS 行注释再扫标签：本函数里解释这个坑的注释，正文就写着
  // 「<label>」「<label class="mail-field-check">」这些字样。不剥的话正则会从注释里的
  // <label 一路匹配到真正的 </label>，把中间的编辑器全吞进去 → 守卫报"有 1 个 label 包着
  // 输入框"，而代码其实是对的。这是本仓第 5 次踩"解释性文字替代码顶罪/冒充代码"这一形状
  // （前四次：CSS 块注释 ×2、JS 行注释、template.html 的 HTML 注释）。
  const src = extractFunction(html, 'mailCardHtml').replace(/\/\/[^\n]*/g, '');
  assert.ok(src.length > 200, '产物里找不到 mailCardHtml');
  const labels = [...src.matchAll(/<label[^>]*>[\s\S]*?<\/label>/g)].map(m => m[0]);
  assert.ok(labels.length >= 2, 'mailCardHtml 里应至少有勾选框与多目标两类 <label>');
  const bad = labels.filter(l => l.includes('data-mail-edit'));
  assert.deepStrictEqual(bad.map(b => b.slice(0, 80)), [],
    `有 ${bad.length} 个 <label> 内部包着 data-mail-edit 输入框：点击会被转发到 checkbox，导致改值同时改勾选状态`);
  assert.ok(/<label class="mail-field-check">/.test(src), '勾选框应单独包在 .mail-field-check 里');
  // 结构顺序：</label> 必须紧接在 <div class="mail-field-edit"> 之前（并列，不是嵌套）。
  // ⚠️ 这条静态断言**只能查书写顺序**，查不到真正的嵌套关系——编辑器 HTML 是 ${f.editor}
  // 插值进来的，源码文本里看不到 data-mail-edit 字样，把 </label> 挪到编辑器之后它照样绿。
  // 真正判定嵌套的是 web-runtime.js 里对**渲染产物**的同名断言（那条能抓到）。
  // 两条都留：这条盯书写形态、那条盯实际输出，任一被改坏都会红。
  assert.ok(src.includes('</label><div class="mail-field-edit">'),
    '字段行必须是 </label> 紧接 <div class="mail-field-edit">（并列，不是嵌套）');
  // 勾选框的样式选择器也不得写成 `.mail-field input`：那会连带命中新加的日期/文本/下拉框
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/\.mail-field input \{/.test(css),
    '勾选框样式应写 .mail-field-check input；写 .mail-field input 会连带命中编辑器里的输入框');
});

check('里程碑日期不得再静默兜底成「今天」，且校验必须拦在写入循环之前', () => {
  // 此前 applyMailSuggestion 里是 `mile.at || localDateInput(new Date())`，与 Action 侧的
  // `n.scheduleDate || receivedDate(mail)` 构成两处静默兜底：AI 按契约正确留空，
  // 代码却编一个日期出来，显示得像从邮件里读到的，勾选后**永久写进时间线**。
  const src = extractFunction(html, 'applyMailSuggestion').replace(/\/\/[^\n]*/g, '');
  assert.ok(src.length > 200, '产物里找不到 applyMailSuggestion');
  assert.ok(!/localDateInput\(new Date\(\)\)/.test(src),
    'applyMailSuggestion 里不该有任何"用今天顶替"的写法——那是把猜测写进永久时间线');
  assert.ok(/里程碑需要一个日期/.test(src), '缺日期时应给出可操作的提示，而不是静默跳过或猜一个');
  const atCheck = src.indexOf('里程碑需要一个日期');
  const loop = src.indexOf('for (const rec of targets)');
  assert.ok(atCheck > 0 && loop > 0, '定位失败：找不到日期校验或写入循环');
  assert.ok(atCheck < loop,
    '日期校验必须拦在写入循环**之前**：否则多选时会前几条已写入、后面才发现不合法（部分写入最难回退）');
  // 值必须以输入框为准（就地编辑的全部意义），不能直接读 s.proposed
  assert.ok(/readEd\('milestone\.at'\)/.test(src), '里程碑日期应读输入框当前值，而不是 AI 原值');
});

check('就地编辑的草稿必须在重渲染后保住（云同步与「重新读取」都会触发 renderMailView）', () => {
  // 失效模式：你正在改日期，一次云同步把整张卡片重画、输入框回到 AI 原值，
  // 没有任何提示 —— 改动静默丢失是最让人不信任的那类 bug。
  const cardSrc = extractFunction(html, 'mailCardHtml').replace(/\/\/[^\n]*/g, '');   // 同样先剥行注释
  assert.ok(/mailDrafts\.get\(/.test(cardSrc),
    'mailCardHtml 必须优先用草稿值回填，否则重渲染会冲掉用户的改动');
  assert.ok(/mailDrafts\.set\(/.test(html), '应有 input 事件委托把改动写进 mailDrafts');
  const apply = extractFunction(html, 'applyMailSuggestion');
  const dismiss = extractFunction(html, 'dismissMailSuggestion');
  assert.ok(/mailDrafts\.delete\(/.test(apply), 'apply 后必须清掉草稿（否则这封邮件再出现会带着旧改动）');
  assert.ok(/mailDrafts\.delete\(/.test(dismiss), 'dismiss 后必须清掉草稿');
  assert.ok(/data-mail-action="reset-fields"/.test(html), '应提供「还原 AI 原值」入口：改错了不该只能凭记忆重填');
  // 刻意不持久化：会话级才符合"这次改的"这个心智模型，重载后留着旧草稿更容易 confusing
  assert.ok(!/localStorage[^\n]*mailDraft/i.test(html), 'mailDrafts 不该被持久化到 localStorage');
});

check('deadline 贯通网页端：卡片有编辑器、apply 会写成「截止」关键时间', () => {
  // 台账的时间模型 v4.19.0 起是 events[]（带类型）。邮件链路仍以 scheduleAt / deadline 两个字段
  // 送来（跨仓库契约不动），网页端按邮件类型把它折成对应事件——截止这条必须真的落到 events 里，
  // 而安排时间要按邮件类型判成「面试」还是「笔试测评」，不能只是丢掉。
  // v4.24.0：两个字段都是「日期 + 可选时刻」两个控件（截止也能精确到分），所以 apply 里
  // 先 joinEventAt 合成 at 再写事件——直接读 readEd('deadline') 会拿到光秃秃的日期。
  const cardSrc = extractFunction(html, 'mailCardHtml').replace(/\/\/[^\n]*/g, '');   // 同样先剥行注释
  assert.ok(/data-mail-edit="deadline"/.test(cardSrc), '邮件卡片应有 deadline 的日期编辑器');
  assert.ok(/data-mail-edit="scheduleAt"/.test(cardSrc), '邮件卡片应有 scheduleAt 的日期编辑器');
  // 时刻控件的 data-mail-edit 是 `${key}` 插值出来的（源码里看不到字面属性名），
  // 所以这里断言**调用点传的 key**；渲染产物里的真实属性名由 web-runtime 的用例断言。
  assert.ok(/timeInput\('deadlineTime'/.test(cardSrc), '截止也要有时刻控件（邮件常写「9/17 18:00 前」）');
  assert.ok(/timeInput\('scheduleAtTime'/.test(cardSrc), '开始时间也要有时刻控件');
  const apply = extractFunction(html, 'applyMailSuggestion').replace(/\/\/[^\n]*/g, '');
  assert.ok(/const dlAt = joinEventAt\(readEd\('deadline'\), readEd\('deadlineTime'\)\)/.test(apply),
    'apply 必须把「日期 + 时刻」合成 at 后再写事件，否则用户的时刻改动不会生效');
  assert.ok(/upsertEvent\(rec, TIME_EVENT_DEADLINE, dlAt, eventSourceId\(/.test(apply),
    'apply 必须把 deadline 写成「截止」关键时间（并带上 sourceId 以便改期替换）');
  assert.ok(/upsertEvent\(rec, mailScheduleType\(s\), schedAt, eventSourceId\(/.test(apply),
    'apply 必须把 scheduleAt 按邮件类型写成事件（面试 / 笔试测评）并带 sourceId');
  // 来源三态都要有对应的视觉标记：兜底值必须显眼，否则用户会以为它是邮件里读出来的
  for (const cls of ['is-fallback', 'is-email', 'is-unknown']) {
    assert.ok(cardSrc.includes(cls), `mailCardHtml 缺 atSource 的 ${cls} 分支`);
    assert.ok(html.includes(`.mail-ed-src.${cls} {`), `样式里缺 .mail-ed-src.${cls}（只有类名没有样式等于没标）`);
  }
  // v4.24.0 第四态：相对表达推算出来的截止。它不是 atSource 的那三态（那讲的是"里程碑日期"），
  // 而是"这个截止是原文写死的、还是 AI 按收信时间算出来的"。推算值看起来和写死的毫无区别时，
  // 用户不会去核对换算是否合理——所以必须有独立标记，且必须有样式。
  assert.ok(/is-relative/.test(cardSrc), 'mailCardHtml 缺「按邮件推算」（deadlineSource=relative）的标记分支');
  assert.ok(html.includes('.mail-ed-src.is-relative {'), '样式里缺 .mail-ed-src.is-relative（只有类名没有样式等于没标）');
  assert.ok(/deadlineSource/.test(cardSrc) && /deadlineExpr/.test(cardSrc),
    '该分支必须读 deadlineSource 判定、并把 deadlineExpr（邮件原文表达）放进 title');
});

check('事件全天与否一律由 at 推导，网页端不得再按类型硬编码 allDay', () => {
  // v4.24.0 的核心不变量。此前「截止」被写死成全天、其余写死成定时，带来两类错误：
  // ① 带时刻的截止（"9/17 18:00 前"）被当日历日比较 → 倒计时看不出只剩几小时；
  // ② 只有日期的「其他」事件（宣讲会）被当定时事件 → 当天零点就判成"已过"。
  // 这条守卫盯的是"不许有人再退回去按类型判"。isTimeEventAllDay 已随该模型删除，
  // 任何地方再出现它都说明有人把旧口径搬了回来。
  assert.ok(!/isTimeEventAllDay|TIME_EVENT_ALL_DAY/.test(html),
    'index.html 里不该再有 isTimeEventAllDay / TIME_EVENT_ALL_DAY —— allDay 只由 at 推导');
  const sanitize = extractFunction(html, 'sanitizeEvents');
  assert.ok(/const timed = at\.includes\('T'\)/.test(sanitize),
    'sanitizeEvents 必须按 at 是否含 T 推导 timed，而不是看 type');
  assert.ok(/allDay: !timed/.test(sanitize), 'sanitizeEvents 必须把推导结果写进 allDay');
  const join = extractFunction(html, 'joinEventAt');
  assert.ok(/return t \? `\$\{d\}T\$\{t\}` : d;/.test(join),
    'joinEventAt 必须"有时刻才拼 T"——拼出 "YYYY-MM-DDT" 会被当成定时事件');
  const collect = extractFunction(html, 'collectEvents');
  assert.ok(/allDay: !String\(at\)\.includes\('T'\)/.test(collect),
    'collectEvents 写回事件时也必须按 at 推导 allDay');
  // 类型下拉按两类分组（截止 / 开始）——这是"类型只是标签"的可见体现
  const opts = extractFunction(html, 'eventTypeOptions');
  assert.ok(/timeEventKind\(t\) === 'deadline'/.test(opts) && /timeEventKind\(t\) === 'start'/.test(opts),
    'eventTypeOptions 必须用 timeEventKind 分成「截止时间 / 开始时间」两档');
  // 「不是截止」的判定要用**类型**，不能用 !allDay：后者会把只有日期的「其他」事件一起排除
  const stats = extractFunction(html, 'renderStats');
  assert.ok(/ev\.type !== TIME_EVENT_DEADLINE/.test(stats),
    'renderStats 的「七天内安排」必须按类型排除截止，不能用 !allDay 代理');
  const board = extractFunction(html, 'boardCardHtml');
  assert.ok(/e\.type !== TIME_EVENT_DEADLINE/.test(board),
    'boardCardHtml 的「下一个安排」必须按类型排除截止，不能用 !allDay 代理');
  const events = extractFunction(html, 'collectScheduleEvents');
  assert.ok(/const allDay = !!ev\.allDay;/.test(events),
    'collectScheduleEvents 必须读事件自己的 allDay，不得再按类型硬编码 true/false');
});

check('邮件字段的控件必须显式 width:auto（base.css 的全局 .control 是 width:100%）', () => {
  // 失效链条：base.css 的 `.control { width: 100%; … }` 是全局规则，apple.css 的 `.control`
  // 覆盖块里**没有** width 这一项，所以 100% 一路存活到邮件编辑器里。在 flex-wrap 容器中
  // 每个控件都 100% 宽 = 各占一行，于是「阶段 / 日期 / 备注」被拆成三行（实测用户反馈）。
  // 只给 .mail-ed-wide 设 flex 是治不好的：flex-basis 只在它自己身上压过 width，
  // 没设 flex 的下拉框与日期框仍按 width:100% 撑满。
  const css = html.replace(/\/\*[\s\S]*?\*\//g, '');
  const mailControl = /\.mail-field-edit \.control \{[^{}]*\}/.exec(css);
  assert.ok(mailControl, '找不到 .mail-field-edit .control 规则');
  assert.ok(/width: auto/.test(mailControl[0]),
    '必须显式 width:auto 抵消基础层 .control 的 width:100%，否则每个控件各占一行');
  assert.ok(/flex: 0 0 auto/.test(mailControl[0]),
    '必须 flex:0 0 auto：下拉框与日期框应按内容自适应，不参与伸展');
  // .mail-ed-wide 的选择器必须带 .mail-field-edit 前缀：
  // 裸 .mail-ed-wide 特异性 (0,1,0)，会被上面那条 (0,2,0) 的 flex:0 0 auto 压住，
  // 于是备注框永远宽不起来——又是一处"写了没生效也不报错"。
  assert.ok(/\.mail-field-edit \.mail-ed-wide \{[^{}]*flex: 1 1/.test(css),
    '.mail-ed-wide 必须写成 .mail-field-edit .mail-ed-wide（同特异性且在后才压得住）');
  // 编辑器容器必须吃满整行剩余宽度。v4.16.1 一度写成 flex:0 1 auto（按内容收缩），
  // 配合 max-width 把备注/下一步行动压到一百多像素，AI 写的内容直接显示不全（用户实测反馈）。
  const editBox = /\.mail-field-edit \{[^{}]*\}/.exec(css);
  assert.ok(editBox, '找不到 .mail-field-edit 规则');
  assert.ok(/flex: 1 1 auto/.test(editBox[0]),
    '.mail-field-edit 必须是 flex:1 1 auto（吃满整行剩余宽度）；写成 0 1 auto 会按内容收缩、文本框被压窄');
  // 文本框刻意**不设** max-width：里程碑备注 maxlength=48，48 个中文字在 12.5px 下约 600px，
  // 任何小于它的上限都必然截断；最近安排/下一步行动 maxlength=100 更装不下。
  const wide = /\.mail-field-edit \.mail-ed-wide \{[^{}]*\}/.exec(css);
  assert.ok(wide, '找不到 .mail-field-edit .mail-ed-wide 规则');
  assert.ok(!/max-width/.test(wide[0]),
    '.mail-ed-wide 不该有 max-width：备注 maxlength=48（约 600px 宽），设上限就等于保证截断');
  const basis = /flex: 1 1 (\d+)px/.exec(wide[0]);
  assert.ok(basis && Number(basis[1]) >= 240,
    `.mail-ed-wide 的 flex-basis 应 ≥240px（实际 ${basis ? basis[1] : '?'}px），太窄会让短文本也显示不全`);
});

// ─────────────────────────────────────────────
// v4.17.0 看板：终态横带（Offer 上 / 已结束 下）+ 卡片瘦身
// ─────────────────────────────────────────────
check('看板结构：Offer 横带 → 投放区 → 阶段列 → 已结束横带（顺序即语义）', () => {
  const t = html.replace(/<!--[\s\S]*?-->/g, '');   // 解释性注释里也写着这些 id，必须先剥
  const at = id => t.indexOf(`id="${id}"`);
  const offer = at('boardRowOffer'), zone = at('boardDropZone'), cols = at('boardCols'), closed = at('boardRowClosed');
  for (const [name, pos] of [['boardRowOffer', offer], ['boardDropZone', zone], ['boardCols', cols], ['boardRowClosed', closed]]) {
    assert.ok(pos > 0, `template 里找不到 #${name}`);
  }
  assert.ok(offer < zone, 'Offer 横带必须在投放区**上方**（Offer 是"要去的地方"，该一眼看到；投放区是工具，次要）');
  assert.ok(zone < cols, '投放区必须在阶段列之前');
  assert.ok(cols < closed, '已结束横带必须在阶段列**下方**');
  // 两条横带必须带 data-stage：handleBoardDrop 靠 closest 拿到它才知道推进到哪个阶段，
  // 少了这个属性，拖进去会静默无反应（col 为 null → 直接 return）。
  for (const [id, stage] of [['boardRowOffer', 'Offer'], ['boardRowClosed', '已结束']]) {
    const m = new RegExp(`id="${id}"[^>]*data-stage="${stage}"|data-stage="${stage}"[^>]*id="${id}"`).test(t);
    assert.ok(m, `#${id} 必须带 data-stage="${stage}"，否则拖进去拿不到目标阶段`);
  }
});

check('boardColumns 必须显式排除 Offer / 已结束（否则同一条记录在列与横带各渲染一次）', () => {
  // present 是从记录里收集阶段名的：只要有一条记录 stage='Offer'，不 delete 它就会同时
  // 出现在列与横带里 → 两个 DOM 节点、两个可拖拽卡片，拖其中一个另一个不动，看起来像"看板坏了"。
  const src = extractFunction(html, 'boardColumns').replace(/\/\/[^\n]*/g, '');
  assert.ok(src.length > 40, '产物里找不到 boardColumns');
  assert.ok(/present\.delete\('Offer'\)/.test(src), "boardColumns 必须 delete('Offer')");
  assert.ok(/present\.delete\('已结束'\)/.test(src), "boardColumns 必须 delete('已结束')");
  assert.ok(!/present\.add\('Offer'\)/.test(src), '不得再常驻添加 Offer 列（它已由横带承载）');
  assert.ok(!/present\.add\('已结束'\)/.test(src), '不得再常驻添加 已结束 列');
});

check('看板事件委托必须绑在 #boardView 上，且投放目标包含横带', () => {
  // 两条横带在 #boardCols **外面**。委托若仍绑在 #boardCols 上，横带里的卡片既拖不动、
  // 头部也点不了——而且完全不报错，只是"没反应"。
  assert.ok(/const boardView = \$\('#boardView'\)/.test(html), '应取 #boardView 作为委托根');
  for (const ev of ['dragstart', 'dragend', 'dragover', 'drop', 'click', 'keydown']) {
    assert.ok(html.includes(`boardView.addEventListener('${ev}'`), `${ev} 委托应绑在 boardView 上`);
    assert.ok(!html.includes(`boardCols.addEventListener('${ev}'`),
      `${ev} 仍绑在 boardCols 上：横带移出 #boardCols 后会收不到这个事件`);
  }
  // 投放目标与高亮清理都要覆盖横带
  assert.ok(/BOARD_DROP_TARGETS = '\.board-col, \.board-row'/.test(html),
    '投放目标选择器应同时包含 .board-col 与 .board-row');
  assert.ok(html.includes(".board-col.is-drop, .board-row.is-drop"),
    'is-drop 高亮的清理范围要含 .board-row，否则拖完横带会留着一圈蓝框');
  assert.ok(html.includes(".board-col-head[data-stage], .board-row-head[data-stage]"),
    '点击/键盘筛选要同时认列头与横带头');
  // dragend 的清理范围要按 boardView 查（横带里的卡片同样需要复位 is-dragging）
  assert.ok(/boardView\.querySelectorAll\('\.board-card\.is-dragging'\)/.test(html),
    'dragend 应在 boardView 范围内清理 is-dragging');
});

check('看板卡片瘦身：意向度只在 Offer、终态不催跟进，但进行中阶段的停滞提醒必须保留', () => {
  const src = extractFunction(html, 'boardCardHtml').replace(/\/\/[^\n]*/g, '');
  assert.ok(src.length > 200, '产物里找不到 boardCardHtml');
  assert.ok(/record\.stage === 'Offer' \? intentDotsHtml/.test(src),
    '意向度点应只在 Offer 卡片上渲染（比较 Offer 时才有决策价值）');
  assert.ok(/if \(stalled && !terminal\)/.test(src),
    '停滞提醒必须排除终态：已结束还催你跟进是荒谬的');
  // 反向钉住：不能把停滞提醒整个砍掉——它是"该跟进谁"的唯一线索
  assert.ok(/chips\.push\(`<span class="board-chip stalled">停滞/.test(src),
    '进行中阶段的「停滞 N 天」chip 不得被顺手删掉');
});

check('IMAP 主机与凭据不得在 workflow 里写死（能力在 config.js，曾被部署配置堵死）', () => {
  // v4.17.0 之前 config.js 早就写了 `host: strEnv('IMAP_HOST', 'imap.qq.com')`——能力一直在，
  // 但两个 workflow 的 env 里硬写着 `IMAP_HOST: imap.qq.com`，于是环境变量永远读不到别的值。
  // 这是"代码可配置 / 部署写死"的经典组合：看代码以为支持多邮箱，实际只能 QQ，且没有任何报错。
  // 本守卫只存在于 monorepo（web-check.js 不在同步进部署仓的 TEST_FILES 里），
  // 因为部署仓的 workflow 被提升了一级目录，路径与这里不同。
  const WF_DIR = path.resolve(__dirname, '../services/mail-sync/.github/workflows');
  for (const f of ['mail-sync.yml', 'connectivity-test.yml']) {
    const y = fs.readFileSync(path.join(WF_DIR, f), 'utf8');
    // 写死形态：IMAP_HOST: 后面直接跟主机名。注释里的示例用的是 `IMAP_HOST = imap.163.com`
    // （等号），不会被这条误伤。
    assert.ok(!/^\s*IMAP_HOST:\s*imap\./m.test(y), `${f} 又把 IMAP_HOST 写死成字面量了`);
    assert.ok(/IMAP_HOST:\s*\$\{\{\s*vars\.IMAP_HOST\s*\|\|\s*'imap\.qq\.com'\s*\}\}/.test(y),
      `${f} 的 IMAP_HOST 应走仓库 Variables 并回落 QQ（既有部署零改动）`);
    assert.ok(/IMAP_PORT:\s*\$\{\{\s*vars\.IMAP_PORT\s*\|\|\s*'993'\s*\}\}/.test(y),
      `${f} 的 IMAP_PORT 同样应走 Variables`);
    assert.ok(/MAIL_USER:\s*\$\{\{\s*secrets\.MAIL_USER\s*\|\|\s*secrets\.QQ_EMAIL\s*\}\}/.test(y),
      `${f} 应双读凭据：MAIL_USER 优先、回落 QQ_EMAIL`);
    assert.ok(/MAIL_PASS:\s*\$\{\{\s*secrets\.MAIL_PASS\s*\|\|\s*secrets\.QQ_AUTHCODE\s*\}\}/.test(y),
      `${f} 应双读授权码：MAIL_PASS 优先、回落 QQ_AUTHCODE`);
    // 旧 Secret 仍要透传：只留新名字的话，尚未设置 MAIL_USER 的既有部署会拿到空值
    assert.ok(/QQ_EMAIL:\s*\$\{\{\s*secrets\.QQ_EMAIL\s*\}\}/.test(y),
      `${f} 仍需透传 QQ_EMAIL，否则未迁移的部署会静默拿到空账号`);
  }
  // 面向用户的错误提示不该再假定是 QQ
  const y = fs.readFileSync(path.join(WF_DIR, 'mail-sync.yml'), 'utf8');
  assert.ok(!/MAIL_SYNC_ERROR:.*QQ 授权码/.test(y), 'MAIL_SYNC_ERROR 文案不该再写死"QQ 授权码"');
  // 调度粒度必须真的是每小时；网页里的 minIntervalHours 只是门禁，不会自己创建触发器。
  // 这条防止 workflow 被改回 */3 后，网页仍允许填 1 / 2，形成“保存成功但频率没变化”的静默失效。
  assert.ok(/^\s*- cron: '23 \* \* \* \*'\s*$/m.test(y),
    'mail-sync 应在每小时第 23 分钟尝试一次，实际频率再由 minIntervalHours 控制');
});

check('用户文档与当前行为一致（看板横带 / 邮箱多服务商 / 邮件多选与就地编辑）', () => {
  // 为什么要这条：文档漂移不会让任何测试变红，也不会报错，用户照着做却会撞墙。
  // 本次就抓到三处——安装教程仍写着「看板列只生成 当前有记录的阶段 + Offer / 已结束」
  // （v4.17.0 已改成横带）、Secrets 仍只列 QQ_EMAIL/QQ_AUTHCODE、拉取频率仍写「默认每 12 小时一次」
  // （当前 cron 每小时尝试、实际间隔由 minIntervalHours 决定）。
  // 只断言"必须出现的新口径"，不做长黑名单：黑名单会随文案改写而失效，正向断言更耐改。
  const read = f => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8');
  const tut = read('docs/安装与使用教程.md');
  const qs = read('docs/快速上手指南.md');
  const dl = read('download.html');
  const rootReadme = read('README.md');

  // ① 看板：不得再声称 Offer / 已结束 是列，且要说明横带
  for (const [name, doc] of [['安装教程', tut], ['快速上手', qs], ['download', dl], ['README', rootReadme]]) {
    // 正则必须锚住旧口径的 `阶段 + Offer / 已结束` 这个**加号形态**，不能只写
    // `看板列只生成[^。]*Offer / 已结束`：改正后的句子是「只生成"当前有记录的阶段"
    // （v4.17.0 起 Offer / 已结束 已移出列、改由横带承载）」，[^。]* 会跨过括号一路
    // 匹配到解释文字里的 Offer / 已结束 → 守卫被自己的更正说明绊倒（本仓第 6 次踩这个形状）。
    assert.ok(!/看板列只生成[^。]*阶段\s*\+\s*Offer\s*\/\s*已结束/.test(doc),
      `${name} 仍声称看板列包含 Offer / 已结束（v4.17.0 起它们是横带，列只留有记录的阶段）`);
  }
  assert.ok(tut.includes('Offer 横带') && tut.includes('已结束横带'), '安装教程应说明两条终态横带');
  assert.ok(/Offer 横带 → 推进投放区 → 进行中阶段列 → 已结束横带/.test(tut),
    '安装教程应给出看板的从上到下顺序（投放区在 Offer 横带下方，这是刻意排的）');
  assert.ok(qs.includes('Offer 横带'), '快速上手指南也应提到横带，否则两份文档口径不一致');

  // ② 邮箱：部署步骤以 MAIL_USER/MAIL_PASS 为主，并给出 163 的接法
  assert.ok(/Secrets 配置 `MAIL_USER`\/`MAIL_PASS`/.test(tut),
    '安装教程的 Secrets 应以 MAIL_USER / MAIL_PASS 为主（QQ_* 只是兼容回落）');
  assert.ok(tut.includes('IMAP_HOST=imap.163.com'), '安装教程应给出 163 的 IMAP_HOST 取值');
  assert.ok(/QQ_EMAIL[^。]*仍然可用|旧名字 `QQ_EMAIL`/.test(tut),
    '应说明旧 Secret 名仍可用，否则已部署的人会以为自己配错了');
  assert.ok(!/默认每 12 小时一次/.test(tut),
    '拉取频率口径已过时：cron 每小时尝试，实际间隔由 minIntervalHours 决定（默认 12）');
  assert.ok(tut.includes('每小时尝试一次') && tut.includes('1 / 2 / 6 小时'),
    '安装教程应说明每小时触发粒度，以及网页端可设置 1 / 2 小时最小间隔');

  // ③ 邮件复核：多选、就地编辑、来源标注
  assert.ok(tut.includes('可勾选多条一起应用'), '安装教程应说明候选可多选（v4.15.0，此前是单选下拉）');
  assert.ok(tut.includes('就地改了再应用'), '安装教程应说明字段可就地编辑（v4.16.0）');
  assert.ok(tut.includes('收信日兜底'),
    '安装教程应解释来源标注的三种颜色，否则用户看不懂那枚橙色标签、也不知道它是编造值');

  // ④ 完成态（v4.18.0）：完成与推进解耦——文档不讲，用户仍会用「推进」表达「这一步做完了」
  assert.ok(tut.includes('标记完成'), '安装教程应说明阶段可单独「标记完成」（v4.18.0）');
  assert.ok(/也不换列|不推进/.test(tut), '安装教程应说清「完成」不会推进阶段，否则等于没讲');
  assert.ok(qs.includes('标记完成') && qs.includes('「完成」与「推进」是两件事'),
    '快速上手指南应给出与安装教程一致的口径');

  // ⑤ 关键时间分类（v4.19.0）：文档不讲，用户仍会把面试时间填进「截止」或只填一个时间
  assert.ok(tut.includes('关键时间'), '安装教程应说明「关键时间」可填多个并分类（v4.19.0）');
  assert.ok(tut.includes('自动迁成带类型的事件'), '安装教程应说明旧字段会自动迁移，否则老用户会担心要手改');
  assert.ok(qs.includes('关键时间'), '快速上手指南也应讲到关键时间分类');

  // ⑥ 邮件关联（v4.20.0）：应用后能在记录里回看来源邮件
  assert.ok(tut.includes('相关邮件'), '安装教程应说明记录详情里有「相关邮件」（v4.20.0）');
  assert.ok(qs.includes('相关邮件'), '快速上手指南也应提到相关邮件');

  // ⑦ 原文无需密钥 + 已了结的退出前瞻清单（v4.23.0）：这两条都是"用户按老文档做会白折腾"的类型——
  // 文档若继续教「要先配 MAIL_ENC_KEY 才看得到原文」，用户就会去配一把根本不需要的密钥；
  // 若不讲"做完的事会退出清单"，用户会以为面板坏了。
  for (const [name, doc] of [['安装教程', tut], ['快速上手', qs]]) {
    assert.ok(/看邮件原文|看原文/.test(doc) && /不需要(配|任何密钥)|配不配都不影响/.test(doc),
      `${name} 应写明看邮件原文不再需要密钥（v4.23.0）`);
    assert.ok(/密文还是明文|密文 \/ 明文|明文还是密文/.test(doc),
      `${name} 应提示云同步弹窗会标注密文 / 明文，否则用户无从判断自己的正文是否明文躺在 Gist 里`);
  }
  assert.ok(/留空即?跟随口令|回落到用同步口令/.test(tut), '安装教程应说明密钥留空会回落到同步口令（这是"换设备只填一次"的关键）');
  assert.ok(tut.includes('已被了结') || tut.includes('不再出现在「未来安排」'),
    '安装教程应说明已了结的安排会退出「未来安排」/「需要关注」（v4.23.0）');
  assert.ok(qs.includes('做完的事不再催你'), '快速上手指南应给出与安装教程一致的口径');

  // ⑧ 截止可带时刻 + 相对期限换算（v4.24.0）。两条都不会报错，但用户按老文档理解就会踩空：
  // ① 文档若仍写「截止只有日期」，用户填了时刻却看到被丢掉时会以为是 bug；
  // ② 相对期限是"算出来的"这件事必须在文档里出现，否则蓝色「按邮件推算」标记无从解释。
  for (const [name, doc] of [['安装教程', tut], ['快速上手', qs]]) {
    assert.ok(/截止也能(精)?精确到分|截止也能填到分钟/.test(doc),
      `${name} 应写明截止也能精确到分钟（v4.24.0 起全天与否由填不填时刻决定）`);
    assert.ok(doc.includes('按邮件推算'),
      `${name} 应解释「按邮件推算」这枚标记，否则用户不知道自己看到的日期是算出来的`);
  }
  assert.ok(tut.includes('MAIL_TZ_OFFSET'),
    '安装教程应给出相对期限换算用的时区变量名，否则不在 +08:00 的用户无从下手');
  assert.ok(tut.includes('48 小时内') || tut.includes('3 日内'),
    '安装教程应举出相对表达的实际例子（「3 日内」「48 小时内」），否则用户不知道这条规则什么时候生效');

  // ⑨ 邮件链接 + 逾期红字口径 + 一键折叠（v4.26.0）。三条都是"功能在，但用户不知道它存在/会误解"的类型：
  // ① 链接胶囊只在记录详情里，不讲就没人会去点开找那条测评地址（而这正是本轮要解决的问题）；
  // ② 旧的逾期红字口径是"过去就报红"，文档不改，用户看到灰显会以为状态丢了；
  // ③ 一键折叠按钮只在收纳打开时才出现，不讲就永远发现不了。
  for (const [name, doc] of [['安装教程', tut], ['快速上手', qs]]) {
    assert.ok(/测评链接|点击这里开始测评|点击开始测评/.test(doc),
      `${name} 应说明邮件里的测评链接可以直接点（v4.26.0）`);
    assert.ok(/相关邮件/.test(doc) && /链接/.test(doc),
      `${name} 应指明链接在「相关邮件」里，否则用户不知道该去哪儿点`);
    assert.ok(/旧邮件补不回来|早已越过水位线|不会再解析它/.test(doc),
      `${name} 应说明已归档的旧邮件不会自动长出链接（不然用户会以为功能坏了）`);
  }
  assert.ok(tut.includes('一键') && /全部折叠/.test(tut) && /全部展开/.test(tut),
    '安装教程应说明企业组可一键全部折叠 / 展开（v4.26.0）');
  assert.ok(qs.includes('全部折叠'), '快速上手指南也应提到一键折叠');
  assert.ok(tut.includes('标记完成') && /不算“走过它”|不算「走过它」/.test(tut),
    '安装教程应写明「同一天推进不算走过它」这个边界，否则用户会觉得逾期没消掉是 bug');
});

console.log(`\n${failed ? `存在 ${failed} 个失败` : '网页端校验全部通过'}`);
if (failed) process.exitCode = 1;
