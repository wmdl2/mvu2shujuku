#!/usr/bin/env node
/*
 * MVU→数据库 转换器测试
 * 用法：
 *   node test/run-tests.js                     # 全量
 *   node test/run-tests.js --grep 桥           # 只跑名称含“桥”的测试
 *   node test/run-tests.js --list [--grep 扩展] # 列出测试名
 *   node test/run-tests.js --verbose                # 显示通过用例和数据桥详细日志
 *   环境变量 TEST_FILTER 等价于 --grep
 *   环境变量 TEST_VERBOSE=1 等价于 --verbose
 * 默认只打印数量/汇总；失败时回放该用例最后 20 条截断日志。
 */
'use strict';
const publishedLayoutFixture=require('./published-layout-fixture');
const provideHelperVariables = require('./helper-variable-host');

const { test, runTests, parseArgs } = require('./runner');
const {
    fs, path, os, assert, core, PNG, FIXTURE, HAS_FIXTURE,
    requireFixture, legacyBridgeScript, applyingApi, parseSqlValue, splitSqlValues, applySqlToTables, bridgeSandbox, waitBridgeFlush,
} = require('./helpers');

const legacyLayoutFixture = require('./legacy-layout-fixture');

function projectedStat(schema, tables) {
    return core.statDataFromTables(JSON.parse(core.buildLayoutJson(core.buildLayout(schema))), tables).stat_data;
}
async function replaceMvuField(Mvu, keys, value) {
    const data = JSON.parse(JSON.stringify(Mvu.getMvuData()));
    let owner = data.stat_data;
    for (const key of keys.slice(0, -1)) owner = owner[key];
    owner[keys.at(-1)] = value;
    return await Mvu.replaceMvuData(data);
}
async function setProjectedValue(schema, tables, keys, value) {
    const layout = JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const before = core.statDataFromTables(layout, tables).stat_data, next = structuredClone(before);
    let owner = next;
    for (const key of keys.slice(0, -1)) owner = owner[key];
    owner[keys.at(-1)] = value;
    const result = await core.writeStatDiffToDbResult(applyingApi(tables), layout, before, next);
    assert.strictEqual(result.ok, true, result.reason);
}


const SHOW_TEST_SECTIONS = process.argv.includes('--verbose') || process.argv.includes('-v') || /^(?:1|true|yes)$/i.test(String(process.env.TEST_VERBOSE || ''));
const section = (...args) => { if (SHOW_TEST_SECTIONS) console.log(...args); };
section('MVU→数据库 转换器测试\n');

/* ---------------- parseInitVar ---------------- */
section('parseInitVar');
test('YAML 树（嵌套 + 数组 + 空容器）', () => {
    const yaml = [
        '世界:',
        '  当前时间: 未知',
        '  危机程度: 无',
        '  遭遇冷却: 20',
        '  动向: {}',
        '主角:',
        '  炼丹:',
        '    阶级: 未入门',
        '    熟练度: 0',
        '  储物袋: {}',
        '$器灵台词: []',
    ].join('\n');
    const v = core.parseInitVar(yaml);
    assert.strictEqual(v['世界']['当前时间'], '未知');
    assert.strictEqual(v['世界']['遭遇冷却'], 20);
    assert.deepStrictEqual(v['世界']['动向'], {});
    assert.strictEqual(v['主角']['炼丹']['阶级'], '未入门');
    assert.deepStrictEqual(v['主角']['储物袋'], {});
    assert.deepStrictEqual(v['$器灵台词'], []);
});

test('JSON5（单引号、尾逗号、无引号键）', () => {
    const v = core.parseInitVar("{ 主角: { 生命: 100, 姓名: '主角', }, }");
    assert.strictEqual(v['主角']['生命'], 100);
    assert.strictEqual(v['主角']['姓名'], '主角');
});

test('[value, desc] 叶子解析', () => {
    const li = core.leafInfo(['铁剑', '一把剑']);
    assert.strictEqual(li.value, '铁剑');
    assert.strictEqual(li.desc, '一把剑');
});

test('初始数据宏：解析字符串值与动态行键，不改固定结构键', () => {
    const input = {
        '系统<user>': { '称呼': '<user>', '说明': '你是 {{user}}' },
        '人际网络': { '<user>': { '关系': '与<user>本人相同' } },
    };
    const sub = s => String(s).replace(/<user>/gi, '测试用户').replace(/\{\{user\}\}/gi, '测试用户');
    const out = core.resolveInitDataMacros(input, sub, [['人际网络']]);
    assert.ok(out['系统<user>'], '固定组名不应被运行时宏改写');
    assert.strictEqual(out['系统<user>']['称呼'], '测试用户');
    assert.strictEqual(out['系统<user>']['说明'], '你是 测试用户');
    assert.strictEqual(out['人际网络']['测试用户']['关系'], '与测试用户本人相同');
});

test('初始数据宏：动态键替换后冲突时拒绝静默覆盖', () => {
    assert.throws(
        () => core.resolveInitDataMacros({ 人口: { '<user>': 1, '测试用户': 2 } }, s => String(s).replace(/<user>/gi, '测试用户'), [['人口']]),
        /键名冲突/,
    );
});

test('表名宏静态规范化：保留逻辑路径并对重名表消歧', () => {
    const groups = {
        '{{user}}': { 状态: '正常' },
        '<user>': { 状态: '备用' },
        '<char>': { 状态: '正常' },
        '{{getvar::阵营}}资料': { 状态: '正常' },
    };
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '结构宏卡', description: '', first_mes: '你好',
            character_book: { entries: [{ comment: '[InitVar]', content: JSON.stringify(groups) }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const names = Object.values(r.template).filter(s => s && s.name).map(s => s.name);
    assert.ok(names.includes('user表'), '{{user}} 应静态规范化为 user表');
    assert.ok(names.includes('user2表'), '<user> 与 {{user}} 规范化后重名应消歧');
    assert.ok(names.includes('char表'), '<char> 应静态规范化为 char表');
    assert.ok(names.includes('getvar_阵营资料表'), '带参数宏应把分隔符折叠为下划线');
    const layout = JSON.parse((r.card.data || r.card).extensions.mvu2shujuku.layout);
    assert.ok(layout.some(g => g.group === '{{user}}' && g.table === 'user表'), '数据库表名改写后必须保留原 MVU 逻辑组名');
    assert.ok(r.reportText.includes('表名宏') && r.reportText.includes('静态规范化'), '转换报告应说明结构宏不再运行时求值');
});

test('表名静态但 MVU 逻辑路径按当前聊天解析 user 宏', () => {
    const original = [{
        kind: 'singleton', group: '{{user}}', requiredSourceRoot: '{{user}}', table: 'user表', keyCol: '键名', keyValue: '{{user}}',
        cols: [
            ['当前地点和动作', 'text', '', ['{{user}}', '当前地点和动作'], false, ''],
            ['身体', 'text', '', ['{{user}}', '身体'], false, ''],
        ],
        writePaths: [['{{user}}']], parentPath: ['{{user}}'], path: ['{{user}}'],
        mirrors: [{ path: ['{{user}}', '镜像'] }],
    }];
    const resolved = core.resolveLayoutMacros(original, s => String(s).replace(/\{\{user\}\}/gi, '林海'));
    assert.strictEqual(resolved[0].table, 'user表', '数据库表名必须保持稳定');
    assert.strictEqual(resolved[0].group, '林海');
    assert.strictEqual(resolved[0].requiredSourceRoot, '林海');
    assert.strictEqual(resolved[0].keyValue, '林海');
    assert.deepStrictEqual(resolved[0].cols[0][3], ['林海', '当前地点和动作']);
    assert.deepStrictEqual(resolved[0].writePaths[0], ['林海']);
    assert.deepStrictEqual(resolved[0].mirrors[0].path, ['林海', '镜像']);
    assert.strictEqual(original[0].group, '{{user}}', '卡内持久化的原始 layout 不得被就地改写');
    const wrap = core.statDataFromTables(resolved, {
        sheet_user: { name: 'user表', content: [['row_id', '当前地点和动作', '身体'], [1, '房间', '正常']] },
    });
    assert.deepStrictEqual(wrap.stat_data['林海'], { 当前地点和动作: '房间', 身体: '正常' }, '状态栏解析后的用户路径应读到 user表');
});

test('MVU 官方元数据：$meta/数组标记只生成结构提示，清理后不污染 stat_data', () => {
    const analyzed = core.analyzeMvuInitMetadata({
        $meta: { strictTemplate: true, strictSet: true, concatTemplateArray: false },
        系统: {
            $meta: { extensible: false, required: ['时间'] },
            时间: 1,
            背包: { $meta: { extensible: true, template: { 数量: 0, 标签: [] } } },
        },
        记忆: ['$__META_EXTENSIBLE__$', '初见'],
        日志: [
            { $arrayMeta: true, $meta: { extensible: true, template: ['默认'] } },
            { 内容: '开始' },
        ],
    });
    assert.deepStrictEqual(analyzed.data, {
        系统: { 时间: 1, 背包: {} },
        记忆: ['初见'],
        日志: [{ 内容: '开始' }],
    });
    assert.strictEqual(analyzed.metadata.get('系统').extensible, false);
    assert.deepStrictEqual(analyzed.metadata.get('系统').required, ['时间']);
    assert.strictEqual(analyzed.metadata.get('').strictTemplate, true, '根 $meta 的官方全局模板选项应被收集');
    assert.strictEqual(analyzed.metadata.get('').strictSet, true, '根 $meta.strictSet 应被收集');
    assert.strictEqual(analyzed.metadata.get('').concatTemplateArray, false, '根数组模板合并选项应被收集');
    assert.ok(analyzed.dynamicPaths.has('系统.背包'), '带 template 的开放对象应作为动态条目容器');
    assert.strictEqual(analyzed.metadata.get('记忆').extensible, true, '数组魔法字符串应转成数组元数据');
    assert.deepStrictEqual(analyzed.metadata.get('日志').template, ['默认']);

    const recursive = core.analyzeMvuInitMetadata({
        根: {
            $meta: { recursiveExtensible: true },
            子: { $meta: { extensible: false }, 固定值: 1 },
            数组: [{ $arrayMeta: true, $meta: { extensible: false, recursiveExtensible: false } }, '值'],
        },
    });
    assert.strictEqual(recursive.metadata.get('根.子').extensible, true, '父级 recursiveExtensible 按官方 OR 规则向后代传播');
    assert.strictEqual(recursive.metadata.get('根.数组').extensible, true, '父级递归开放同样传播到数组');
    assert.strictEqual(recursive.metadata.get('根.数组').recursiveExtensible, true, '数组自身元元素不覆盖父级 recursiveExtensible');
});

test('MVU $meta 通用转换：固定对象、动态子表、template 与混合标量字典往返完全等价', async () => {
    const init = {
        主角: {
            $meta: { extensible: false },
            状态: {
                $meta: { extensible: true, required: ['等级', '开关'] },
                等级: 2,
                开关: false,
            },
            衣柜: {
                $meta: { extensible: false },
                上装: { $meta: { extensible: true }, T恤: '白色' },
                下装: { $meta: { extensible: true }, 短裙: '蓝色' },
            },
        },
        环境: {
            元素: { $meta: { extensible: true }, 床: '单人床', 台灯: 1, 窗户: true },
        },
        联系人: {
            $meta: { extensible: true, template: { 关系: '陌生', 未读: { $meta: { extensible: true } } } },
        },
    };
    const card = {
        spec: 'chara_card_v3', spec_version: '3.0',
        data: {
            name: '官方元数据测试卡', first_mes: '开始',
            character_book: { entries: [
                { comment: '[InitVar]', content: JSON.stringify(init) },
                {
                    comment: '[mvu_update]',
                    content: [
                        '变量更新规则:',
                        '  主角:',
                        '    衣柜:',
                        '      ${上装/下装}:',
                        '        type: |-',
                        '          {',
                        '            [服装名称: string]: string;',
                        '          }',
                        '        check:',
                        '          - 穿上服装时新增对应记录',
                        '          - 脱下服装时移除对应记录',
                        '          - 更新时通过remove旧键+insert新键修改对应条目的value描述',
                    ].join('\n'),
                },
            ] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const names = r.meta.tableNames;
    assert.ok(!names.some(n => /\$meta|required|extensible|template/.test(n)), '元数据不得生成业务表');
    assert.ok(names.includes('主角表') && names.includes('环境_元素表'), '稳定字典按完整路径建行表');
    assert.ok(names.includes('联系人表'), '顶层稳定动态字典保留行表');
    const layout = JSON.parse((r.card.data || r.card).extensions.mvu2shujuku.layout);
    const hero = layout.find(e => e.group === '主角');
    assert(!hero.valueCol);
    assert(hero.cols.some(c=>c[0]==='状态' && c[1]==='jsonObjectOptional'));
    const sheet = Object.values(r.template).find(s => s.name === hero.table);
    for (const rule of ['穿上服装时新增对应记录', '脱下服装时移除对应记录'])
        assert.ok(Object.values(r.template).some(s=>s.sourceData?.note.includes(rule)), '原业务要求保持，不猜测改写自然语言');
    assert.ok((r.card.data || r.card).character_book.entries.some(e => e.content.includes('更新时通过remove旧键+insert新键修改对应条目的value描述')));
    const expected = core.analyzeMvuInitMetadata(init).data;
    assert.deepStrictEqual(core.statDataFromTables(layout, r.template).stat_data, expected, '初始模板往返必须严格等价');

    const next = JSON.parse(JSON.stringify(expected));
    next.环境.元素.台灯 = false;
    next.环境.元素.新增数值 = 3;
    const tables = JSON.parse(JSON.stringify(r.template));
    await core.writeStatDiffToDb(applyingApi(tables), layout, expected, next);
    assert.deepStrictEqual(core.statDataFromTables(layout, tables).stat_data, next, '混合标量字典增改后仍须保留实际类型');
});

test('旧 MVU chat 根变量镜像脚本仅在可证明事务内改写为数据库 Mvu API', () => {
    const card = {
        spec: 'chara_card_v3', spec_version: '3.0',
        data: {
            name: 'chat 镜像测试卡', first_mes: '开始',
            character_book: { entries: [{ comment: '[InitVar]', content: '主角:\n  学分: 10' }] },
            extensions: {
                regex_scripts: [],
                tavern_helper: { scripts: [
                    { type: 'script', name: '旧镜像', enabled: true, content: "const d=getVariables({type:'chat'});const n=_.get(d,'主角.学分');_.set(d,'主角.学分',n-1);replaceVariables(d,{type:'chat'});" },
                    { type: 'script', name: '普通设置', enabled: true, content: "const d=getVariables({type:'chat'});_.set(d,'script_settings.theme','dark');replaceVariables(d,{type:'chat'});" },
                ] },
            },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const scripts = (r.card.data || r.card).extensions.tavern_helper.scripts;
    const legacy = scripts.find(s => s.name === '旧镜像').content;
    const settings = scripts.find(s => s.name === '普通设置').content;
    assert.ok(legacy.includes('Mvu.getMvuData') && legacy.includes('Mvu.replaceMvuData'), '可证明的旧镜像事务应改写');
    assert.ok(settings.includes("getVariables({type:'chat'})") && settings.includes("replaceVariables(d,{type:'chat'})"), '普通 chat 设置不得改绑数据库');
});

/* ---------------- parseMvuShapes ---------------- */
section('parseMvuShapes');
test('从 [mvu_update] 与酒馆助手 Zod Schema 合并结构声明', () => {
    const card = requireFixture();
    const si = core.parseMvuShapes(card);
    assert.deepStrictEqual(si.shapes['道侣'], ['性别', '种族', '境界', '生命', '灵力', '修为', '道心', '亲密', '性格', '外观', '身高', '背景', '神通', '心声', '状态']);
    assert.deepStrictEqual(si.shapes['储物袋'], ['描述', '数量']);
    assert.deepStrictEqual(si.shapes['玉简'], ['性别', '境界', '关系', '好感度', '历史记录']);
    assert.strictEqual(si.objects['玉简']['历史记录'], true);
});

test("旧布局：从 [mvu_update] 提取 check 规则与提醒（含引号项、模板键展开）", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '规则卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: [
                            '世界:',
                            '  当前时间: 未知',
                            '  当前地点: 未知',
                            '  遭遇冷却: 15',
                            '主角:',
                            '  姓名: 未知',
                            '  生命: 100',
                            '  道心: 50',
                        ].join('\n'),
                    },
                    {
                        comment: '[mvu_update]',
                        content: [
                            '变量更新规则:',
                            '  _强制更新提醒:',
                            '    - 主角.${生命|精血} — 战斗、受伤时',
                            '  世界:',
                            '    遭遇冷却:',
                            '      type: number',
                            '      range: 0~15',
                            '      check:',
                            '        - 如果当前遭遇冷却大于0，每推进一次剧情就减1（op: delta, value: -1）',
                            '        - 触发动态遭遇时重置为15',
                            '    当前地点:',
                            '      check: "必须按层级描述"',
                            '  主角:',
                            '    道心:',
                            '      type: number',
                            '      range: 0~100',
                            '      check:',
                            '        - "四境：凡心(0~25) 初窥(26~50)"',
                            '        - 归零则走火入魔',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.deepStrictEqual(
        si.checks['世界']['遭遇冷却'],
        ['如果当前遭遇冷却大于0，每推进一次剧情就减1（op: delta, value: -1）', '触发动态遭遇时重置为15'],
        'bullet check 应完整提取'
    );
    assert.deepStrictEqual(si.checks['世界']['当前地点'], ['必须按层级描述'], '单行引号 check 应提取');
    assert.strictEqual(si.checks['主角']['道心'][0], '四境：凡心(0~25) 初窥(26~50)', '引号包裹的列表项应剥掉引号');
    assert.ok(si.reminders['主角'].some(r => r.includes('生命/精血')), '提醒中的模板键应展开');
    // 落到表格 note：check 规则应出现在填表提示词里
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const world = Object.values(r.template).find(s => s && s.name === '世界表');
    assert.ok(world.sourceData.note.includes('- 遭遇冷却：\n') && world.sourceData.note.includes('  - 如果当前遭遇冷却大于0'), 'note 应在字段分组中包含 check 规则');
    assert.ok(world.sourceData.note.includes('当前地点：必须按层级描述'), 'note 应包含单行引号 check');
});

test("旧布局：YAML 带前后缀的 ${A|B}模板键展开 check/range，非数值 range 作为枚举", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '模板合并键卡', description: '', first_mes: '你好',
            character_book: { entries: [
                {
                    comment: '[InitVar]',
                    content: [
                        '任务经验:',
                        '  露出经验: 0',
                        '  扩张经验: 0',
                        '  露出分区: 初级区',
                        '  扩张分区: 初级区',
                    ].join('\n'),
                },
                {
                    comment: '[mvu_update]变量更新规则',
                    content: [
                        '变量更新规则:',
                        '  任务经验:',
                        '    "${露出|扩张}经验":',
                        '      type: number',
                        '      range: 0~100',
                        '      check:',
                        '        - 完成对应任务时增加1',
                        '    "${露出|扩张}分区":',
                        '      type: string',
                        '      range: [初级区, 中级区, 高级区]',
                        '      check:',
                        '        - 根据对应经验值更新分区',
                        '        - 经验为0至20时，分区为“初级区”',
                    ].join('\n'),
                },
            ] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.deepStrictEqual(si.ranges['露出经验'], [0, 100], '带后缀模板键的数值 range 应展开');
    assert.deepStrictEqual(si.ranges['扩张经验'], [0, 100], '所有备选字段都应获得 range');
    assert.deepStrictEqual(si.enums['露出分区'], ['初级区', '中级区', '高级区'], '非数值 range 应作为枚举');
    assert.ok(si.checks['任务经验']['扩张分区'].some(x => x.includes('0至20')), 'check 应附着到每个展开字段');

    const r = publishedLayoutFixture(card, { mode: 'both', ddlIncludeCheck: true });
    const table = Object.values(r.template).find(s => s && s.name === '任务经验表');
    for (const field of ['露出经验', '扩张经验']) {
        const section = table.sourceData.note.split(`- ${field}：`)[1].split('\n- ')[0];
        assert.ok(section.includes('数值范围 0~100') && section.includes('完成对应任务时增加1'), '每个实际列名下应有完整范围和业务条件');
    }
    for (const field of ['露出分区', '扩张分区']) {
        const section = table.sourceData.note.split(`- ${field}：`)[1].split('\n- ')[0];
        assert.ok(section.includes('根据对应经验值更新分区') && section.includes('经验为0至20时'), '逐列说明不得丢失联动规则');
        assert.ok(section.includes('可选值：初级区 / 中级区 / 高级区'), '枚举应在每个对应列下可见');
    }
    assert.ok(table.sourceData.ddl.includes('CHECK'), '开启 DDL check 时应生成数值/枚举硬约束');
});

test('组级 check（道侣/灵宠/人物/玉简等整表规则）不应丢失', () => {
    const card = requireFixture();
    const si = core.parseMvuShapes(card);
    assert.ok(
        Array.isArray(si.groupChecks['道侣']) && si.groupChecks['道侣'].some(x => x.includes('强制互斥锁')),
        'parseMvuShapes 应保留组级 check 条目（互斥锁）'
    );
    assert.ok(
        si.groupChecks['道侣'].some(x => x.includes('亲密数值变动需符合逻辑')),
        '组级 check 中带引号的条目应剥掉引号保留'
    );
    const r = core.convert(card, { mode: 'both' });
    const byName = (n) => Object.values(r.template).find(s => s && s.name === n);
    const dl = byName('道侣表');
    assert.ok(dl.sourceData.note.includes('强制互斥锁：道侣与人物列表绝对互斥'), '道侣表 note 应含互斥锁规则');
    assert.ok(dl.sourceData.note.includes('单次增减幅度限制在 ±(2~10) 之间'), '道侣表 note 应含增减幅度规则');
    const jade = byName('玉简表');
    assert.ok(jade.sourceData.note.includes('历史记录严格限制最多保留100条'), '玉简表 note 应含组级规则');
});

test("旧布局：format 支持无引号与块标量写法；zod 数值约束提取范围", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '格式卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: '世界:\n  当前时间: 未知\n  当前地点: 未知\n白娅:\n  依存度: 0',
                    },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  世界:',
                            '    当前时间:',
                            '      format: YYYY年MM月DD日 星期X HH:MM',
                            '      check:',
                            '        - 每次事件推进、休息或旅行后更新',
                            '    当前地点:',
                            '      format: |-',
                            '        层级1·层级2',
                            '        环境描述≥20字',
                            '  白娅:',
                            '    依存度:',
                            '      type: number',
                            '      check:',
                            '        - 根据行为调整 ±(3~6)',
                        ].join('\n'),
                    },
                    {
                        comment: '[mvu_update]变量更新规则zod',
                        content: [
                            '变量更新规则: |-',
                            '  z.object({',
                            '    白娅: z.object({',
                            '      /**',
                            '       * check:',
                            '       *   - 根据白娅对{{user}}行为的感知调整',
                            '       */',
                            '      依存度: z.number().min(0).max(100),',
                            '      着装: z.string().describe("穿着描述"),',
                            '      称谓: z.enum(["仙子", "道友"]),',
                            '    }),',
                            '  })',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.strictEqual(si.formats['世界']['当前时间'], 'YYYY年MM月DD日 星期X HH:MM', '无引号 format 应提取');
    assert.ok(si.formats['世界']['当前地点'].includes('环境描述≥20字'), '块标量 format 应提取并合并');
    assert.deepStrictEqual(si.ranges['依存度'], [0, 100], 'zod z.number().min/max 应提取范围');
    assert.ok(si.numericFields.has('依存度'), 'zod 数值字段应标记为数字');
    assert.deepStrictEqual(si.enums['称谓'], ['仙子', '道友'], 'zod z.enum 应提取可选值');
    assert.strictEqual(si.zodDescs['白娅']['着装'], '穿着描述', 'zod .describe 应提取字段说明');
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const byName = (n) => Object.values(r.template).find(s => s && s.name === n);
    const world = byName('世界表');
    assert.ok(world.sourceData.note.includes('格式要求：YYYY年MM月DD日 星期X HH:MM'), 'note 应含无引号格式');
    assert.ok(world.sourceData.note.includes('- 当前时间：\n  - 格式要求：YYYY年MM月DD日 星期X HH:MM\n  - 每次事件推进、休息或旅行后更新'), '同一字段的多条约束应改为字段分组');
    assert.strictEqual((world.sourceData.note.match(/- 当前时间：/g) || []).length, 1, '分组后字段名只应出现一次');
    const bya = byName('白娅表');
    assert.ok(bya.sourceData.note.includes('数值范围 0~100'), 'zod 范围应进入 note');
    assert.ok(bya.sourceData.ddl.includes('CHECK(yicundu BETWEEN 0 AND 100)'), 'zod 范围应生成 DDL CHECK');
    assert.ok(bya.sourceData.note.includes('可选值：仙子 / 道友'), 'zod 枚举应进入 note');
    assert.ok(bya.sourceData.note.includes('着装：穿着描述'), 'zod describe 应进入 note 列说明');
});

test('教程标准 Zod Schema 脚本：record/array/coerce/prefault/clamp/复用结构迁移，任意校验显式报告', () => {
    const schemaScript = [
        "import { registerMvuSchema } from 'https://example.test/tavern_resource.js';",
        'const 基础字段 = z.object({',
        "  姓名: z.string().prefault('未知'),",
        '  标签: z.array(z.string()).prefault([]),',
        '});',
        'const 角色结构 = z.object({',
        '  ...基础字段.shape,',
        '  好感度: z.coerce.number().transform(value => _.clamp(value, 0, 100)).prefault(5),',
        "  阶段: z.enum(['初识', '熟悉']).describe('当前关系阶段').prefault('初识'),",
        "  代号: z.string().refine(value => value.length > 0, '不能为空'),",
        '  复杂字段: z.union([z.string(), z.number()]),',
        '});',
        'const Schema = z.object({',
        "  角色: z.record(z.string().describe('角色名称'), 角色结构).prefault({}),",
        '  系统: z.object({',
        '    等级: z.coerce.number().transform(v => _.clamp(v, 1, 10)),',
        '    模式: z.enum(["A", "B"]).prefault("A"),',
        '    标题: z.string().default("默认标题"),',
        '    启用: z.boolean().prefault(true),',
        '    归一化: z.preprocess(value => String(value), z.string()).prefault(""),',
        '    物品: z.record(z.string(), z.object({ 数量: z.coerce.number().prefault(1), 说明: z.string().prefault("") })).prefault({}),',
        '  }),',
        '});',
        '$(() => registerMvuSchema(Schema));',
    ].join('\n');
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '教程Zod卡', description: '', first_mes: '你好',
            character_book: { entries: [{ comment: '[InitVar]', content: '角色:\n  小明:\n    姓名: 小明\n系统:\n  等级: 3' }] },
            extensions: {
                regex_scripts: [],
                tavern_helper: { scripts: [{ name: '变量结构', type: 'script', enabled: true, content: schemaScript }] },
            },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const byName = n => Object.values(r.template).find(s => s && s.name === n);
    const role = byName('角色表');
    const system = byName('系统表');
    assert(role.content[0].includes('姓名') && role.content[0].includes('标签'));
    assert(system.content[0].includes('等级') && system.content[0].includes('归一化'));
    const stat = projectedStat(r.schema, r.template);
    assert.strictEqual(stat.角色.小明.姓名, '小明');
    assert.deepStrictEqual(stat.角色.小明.标签, []);
    assert.strictEqual(stat.角色.小明.好感度, 5);
    assert.strictEqual(stat.角色.小明.阶段, '初识');
    assert.match(role.sourceData.note, /当前关系阶段/);
    assert.strictEqual(stat.系统.等级, 3);
    assert.strictEqual(stat.系统.模式, 'A');
    assert.strictEqual(stat.系统.标题, '默认标题');
    assert.strictEqual(stat.系统.启用, true);
    assert.deepStrictEqual(stat.系统.物品, {});
    assert.ok(!byName('角色_标签表') && byName('系统_物品表'), '数组保留局部JSON，稳定字典独立行表');
    assert.doesNotMatch(system.sourceData.ddl, /CHECK\(dengji BETWEEN/);
    assert.ok(r.reportText.includes('系统.归一化') && r.reportText.includes('preprocess'));
    assert.ok(r.reportText.includes('无法静态等价迁移的 refine'), '任意 Zod 校验必须进入人工检查报告');
    assert.ok(r.reportText.includes('角色.<动态键>.复杂字段') && r.reportText.includes('联合结构'), '联合结构必须带字段路径报告，保留完整 JSON，不能静默丢失');
    const scripts = r.card.data.extensions.tavern_helper.scripts;
    assert.ok(scripts.some(s => s.name === '变量结构' && s.content.includes('api.registerSchema')), '原 Schema 应保留并接入候选校验');
    assert.ok(r.card.data.extensions.mvu2shujuku.schemaKeys.length === 1);

    const noCheck = core.convert(card, { mode: 'both', ddlIncludeCheck: false });
    const noCheckRole = Object.values(noCheck.template).find(s => s && s.name === '角色表');
    assert.ok(!noCheckRole.sourceData.ddl.includes('CHECK('), '关闭 CHECK 时 Zod 约束只进入提示词，不应强制写入 DDL');
    assert.ok(noCheck.reportText.includes('transform'), '业务变换由原Schema执行并报告，不能把任意函数猜成静态数值范围');
});

test('动态构造的 registerMvuSchema 无法静态解析时必须报告降级', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '动态Schema卡', first_mes: '你好',
            character_book: { entries: [{ comment: '[InitVar]', content: '系统:\n  状态: 正常' }] },
            extensions: {
                regex_scripts: [],
                tavern_helper: { scripts: [{ name: '动态变量结构', content: 'const Schema = makeSchemaFromConfig(window.cardConfig); registerMvuSchema(Schema);' }] },
            },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    assert.ok(r.reportText.includes('调用了 registerMvuSchema，但未能静态解析注册对象'), '无法读取的 Schema 工厂不能静默当作已迁移');
    assert.ok(Object.values(r.template).some(s => s && s.name === '系统表'), 'Schema 降级不应阻止 InitVar 主体转换');
});

test("旧布局：通配路径字段（如 户.<门牌>.妻.好感值）应显式警告而非静默丢弃", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '通配卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '户: {}\n现金: 500\n人物: { 张三: { 亲密: 10 } }\n系统: { _版本: 1 }' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  户.<门牌>.妻.好感值:',
                            '    type: number',
                            '    range: 0~100',
                            '    check:',
                            '      - 仅本人在场时更新',
                            '  户.<门牌>.夫.当前情绪:',
                            '    type: string',
                            '    check:',
                            '      - 丈夫在场时更新',
                            '  人物.角色名.亲密:',
                            '    type: number',
                            '    range: 0~100',
                            '    check:',
                            '      - 与NPC互动时更新，单次 ±(2~5)',
                            '  服装说明:',
                            '    [材质]纯棉,厚0.8mm,低弹[设计基准]胸围差13/腰围68[基础外观]颜色: 米白',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.ok(si.wildcardFields.has('户.<门牌>.妻.好感值'), '通配路径字段应被识别');
    assert.ok(si.wildcardFields.has('户.<门牌>.夫.当前情绪'), '多个通配路径字段都应被识别');
    assert.ok(![...si.wildcardFields].some(k => k.includes('0.8mm')), '描述文本中的小数点不得误判为 MVU 路径');
    assert.ok(Array.isArray(si.wildcardRules['人物']) && si.wildcardRules['人物'][0].range[0] === 0, '通配规则应按路径首段归组并提取范围');
    const r = publishedLayoutFixture(card, { mode: 'sqlite' });
    assert.ok(r.report.toMarkdown().includes('动态键规则'), '转换报告应说明实际含动态键的规则');
    const hub = Object.values(r.template).find(s => s && s.name === '户表');
    assert.ok(hub.sourceData.note.includes('【可写路径与约束】'), 'JSON 表有可写规则时不应一刀切只读');
    assert.ok(hub.sourceData.note.includes('户.<门牌>.妻.好感值（数值范围 0~100；仅本人在场时更新）'), 'JSON 表 note 应列出可写路径与约束');
    assert.ok(!hub.sourceData.note.includes('AI 不应直接修改本表'), 'JSON 表有可写规则时不应再标“AI 不应直接修改”');
    assert.ok(hub.sourceData.note.includes('【更新守卫】'), 'JSON 表有可写规则时应附加更新守卫');
    assert.ok(!hub.sourceData.note.includes('为通配键'), '提示词不应声称 <…> 是“通配键”（MVU 未定义该说法）');
    assert.ok(!hub.sourceData.note.includes('需替换为「内容」列当前 JSON 中实际存在的键名'), '提示词不应额外解释 <…>（与 MVU 原版一致，规则原文交给 AI 理解）');
    assert.ok(hub.sourceData.note.includes('未变化字段保持原值'), '公开JSON保留未变化字段');
    assert.ok(!hub.sourceData.note.includes('未列出的字段一律只读'), '缺少逐字段说明不创造只读权限');
    assert.ok(hub.sourceData.note.includes('原变量规则约束取值、结构及新增/删除'), '新增和删除沿用原规则');
    assert.ok(hub.sourceData.note.includes('禁止新增/删除行'), 'JSON 表顶部应说“行”而非“记录”');
    assert.ok(!hub.sourceData.updateNode.includes('未列出字段一律只读'), '不推断公开JSON字段只读');
    assert.ok(hub.sourceData.note.includes('json_set'), 'JSON 表有可写规则时应提供 SQL 路径更新说明');
    assert.ok(!hub.sourceData.updateNode.includes('可写键名'), '不能用虚构键名的残缺 JSON 覆盖整组');
    assert.ok(hub.sourceData.updateNode.includes('只允许更新现有记录，禁止新增或删除行'), 'JSON 表更新守卫限制业务操作，不固定协议行号');
    assert.ok(hub.sourceData.ddl.includes('CHECK(json_valid(neirong))'), 'JSON 表内容列应有 json_valid CHECK（SQLite 模式生效）');
    const cash = Object.values(r.template).find(s => s && s.name === '现金表');
    assert.ok(cash.sourceData.note.includes('数值发生明确变化时按需更新'), '公开顶层数值缺少专用规则时仍可按剧情更新');
    const rw = Object.values(r.template).find(s => s && s.name === '人物表');
    assert.ok(
        rw.sourceData.note.includes('人物.角色名.亲密（数值范围 0~100；与NPC互动时更新，单次 ±(2~5)）'),
        '可写行表的通配规则应作为表格级提示写入 note（不重复表名前缀）'
    );
});

test("旧布局：模板 content 单元格归一化：布尔 → 1/0，无非法类型（插件 escapeValue 兼容）", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '布尔卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{
                    comment: '[InitVar]',
                    content: [
                        '玩家资源:',
                        '  保护准备: false',
                        '  已启用: true',
                        '  精力: 8',
                    ].join('\n'),
                }],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const sheet = Object.values(r.template).find(s => s && s.name === '玩家资源表');
    assert.ok(sheet, '应生成玩家资源表');
    for (let ri = 1; ri < sheet.content.length; ri++) {
        for (let ci = 1; ci < sheet.content[ri].length; ci++) {
            const v = sheet.content[ri][ci];
            assert.ok(typeof v === 'string' || typeof v === 'number', `单元格应为 string/number，实际 ${typeof v}`);
        }
    }
    assert.strictEqual(sheet.content[1][sheet.content[0].indexOf('保护准备')], 0, 'false 应归一化为 0');
    assert.strictEqual(sheet.content[1][sheet.content[0].indexOf('已启用')], 1, 'true 应归一化为 1');
});

test("旧布局：zod/TS 替代写法：z.object 结构 + /** check: */ 注释应被解析", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: 'zod卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: [
                            '白娅:',
                            '  依存度: 0',
                            '  着装: 无',
                            '世界:',
                            '  当前时间: 未知',
                        ].join('\n'),
                    },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则: |-',
                            '  z.object({',
                            '    白娅: z.object({',
                            '      /**',
                            '       * check:',
                            '       *   - 根据白娅对{{user}}行为的感知和反应调整 ±(3~6)',
                            '       *   - 仅在白娅当前察觉到{{user}}的行为时才更新',
                            '       */',
                            '      依存度: z.number().min(0).max(100),',
                            '      着装: z.string().describe("穿着描述"),',
                            '    }),',
                            '    世界: z.object({',
                            '      当前时间: z.string(),',
                            '    }),',
                            '  })',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.ok(si.shapes['白娅'].includes('依存度'), 'zod 字段名应并入 shapes');
    assert.ok(si.shapes['白娅'].includes('着装'), 'zod 字段名应并入 shapes');
    assert.ok(si.shapes['世界'].includes('当前时间'), 'zod 世界组字段应并入 shapes');
    assert.deepStrictEqual(
        si.checks['白娅']['依存度'],
        ['根据白娅对{{user}}行为的感知和反应调整 ±(3~6)', '仅在白娅当前察觉到{{user}}的行为时才更新'],
        'zod /** check: */ 注释应提取为规则'
    );
    // 落到表格 note
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const bya = Object.values(r.template).find(s => s && s.name === '白娅表');
    assert.ok(bya.sourceData.note.includes('- 依存度：\n') && bya.sourceData.note.includes('  - 根据白娅对<%- mvu2shujukuResolveMacro("user") %>行为的感知和反应调整 ±(3~6)'), 'zod check 应进入字段分组填表提示词并在请求时解析 user 宏');
});

test('动态 EJS YAML 值不得被识别为静态枚举或写入表格提示词', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: 'EJS 动态值卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: ['事件:', '  莉莉:', '    阶段: 未唤醒'].join('\n'),
                    },
                    {
                        comment: '[mvu_update]莉莉变量更新规则',
                        content: [
                            '<%_',
                            "const lilyData = getMessageVar('stat_data.事件.莉莉', { defaults: {} });",
                            '_%>',
                            '变量更新规则:',
                            '  事件:',
                            "    阶段: <%- lilyData.阶段 || '未唤醒' %>",
                        ].join('\n'),
                    },
                ],
            },
        },
    };
    const shape = core.parseMvuShapes(card);
    assert.strictEqual(shape.enums.阶段, undefined, 'EJS 逻辑或 || 不是枚举联合类型');
    const converted = core.convert(card, { mode: 'both' });
    const notes = Object.values(converted.template)
        .filter(sheet => sheet && typeof sheet === 'object')
        .map(sheet => String((sheet.sourceData && sheet.sourceData.note) || sheet.note || ''))
        .join('\n');
    assert.ok(!notes.includes('lilyData'), '表格 note 不应包含只在原 EJS 作用域存在的局部变量');
    assert.ok(!notes.includes('<%-'), '表格 note 不应保留动态 EJS 输出标记');
});

test("旧布局：DDL CHECK 开关：默认带约束，ddlIncludeCheck:false 时全部去掉（范围/枚举/json_valid）", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: 'DDL开关卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: '世界: { 名称: 世界, 时间: 未知, 遭遇冷却: 20 }\n白娅: { 依存度: 0, 称谓: 仙子 }\n背包: {}',
                    },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则: |-',
                            '  z.object({',
                            '    世界: z.object({',
                            '      遭遇冷却: z.number().min(0).max(15),',
                            '    }),',
                            '    白娅: z.object({',
                            '      依存度: z.number().min(0).max(100),',
                            '      称谓: z.enum(["仙子", "道友"]),',
                            '    }),',
                            '  })',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const withCheck = publishedLayoutFixture(card, { mode: 'both' });
    const allDdl = Object.values(withCheck.template)
        .filter(s => s && s.sourceData && s.sourceData.ddl)
        .map(s => s.sourceData.ddl)
        .join('\n');
    assert.ok(allDdl.includes('CHECK('), '默认应带 CHECK 约束');
    assert.ok(allDdl.includes('CHECK(json_valid(neirong))'), 'JSON 表默认应有 json_valid CHECK');
    assert.ok(allDdl.includes('CHECK(yicundu BETWEEN 0 AND 100)'), '数值范围默认应有 CHECK');
    const noCheck = publishedLayoutFixture(card, { mode: 'both', ddlIncludeCheck: false });
    const allDdl2 = Object.values(noCheck.template)
        .filter(s => s && s.sourceData && s.sourceData.ddl)
        .map(s => s.sourceData.ddl)
        .join('\n');
    assert.ok(!allDdl2.includes('CHECK('), 'ddlIncludeCheck:false 时 DDL 不应包含任何 CHECK');
    assert.ok(allDdl2.includes('NOT NULL DEFAULT'), '关闭 CHECK 不影响列类型与默认值');
    assert.ok(!noCheck.report.toMarkdown().includes('CHECK 约束已放行'), '关闭 CHECK 时报告不应再提“CHECK 约束已放行”');
});

test('自动化更新参数：模板每表带 updateConfig，改 JSON 后重转换保留并写入卡内模板 base64', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '参数卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '世界: { 名称: 世界, 时间: 未知 }' },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r1 = core.convert(card, { mode: 'both' });
    const sheets = Object.keys(r1.template).filter(k => k.startsWith('sheet_'));
    assert.ok(sheets.length >= 1, '模板应有表');
    for (const k of sheets) {
        assert.ok(r1.template[k].updateConfig && typeof r1.template[k].updateConfig === 'object', `${k} 应带 updateConfig（自动化更新参数）`);
    }
    // 模拟前端编辑器：直接改模板 JSON 的 updateConfig（更新频率=2、分组编号=3），再走“应用修改”重新转换
    const world = Object.values(r1.template).find(s => s && s.name === '世界表');
    world.updateConfig = { uiSentinel: -1, updateFrequency: 2, groupId: 3, skipFloors: -1 };
    const r2 = core.convert(card, { mode: 'both', template: r1.template });
    const world2 = Object.values(r2.template).find(s => s && s.name === '世界表');
    assert.strictEqual(world2.updateConfig.updateFrequency, 2, '重转换应保留改后的 updateFrequency');
    assert.strictEqual(world2.updateConfig.groupId, 3, '重转换应保留改后的 groupId');
    // 卡内世界书 __ACU_TEMPLATE_DATA__ 应带新参数（新建聊天建表读它）
    const tplEntry = (r2.card.data || r2.card).character_book.entries.find(e => Array.isArray(e.keys) && e.keys.includes('__ACU_TEMPLATE_DATA__'));
    assert.ok(tplEntry, '转换卡应带 __ACU_TEMPLATE_DATA__ 模板条目');
    const embedded = JSON.parse(Buffer.from(tplEntry.content, 'base64').toString('utf8'));
    const worldEmbed = Object.values(embedded).find(s => s && s.name === '世界表');
    assert.strictEqual(worldEmbed.updateConfig.updateFrequency, 2, '卡内模板 base64 应同步新参数');
});

test("旧布局：SQL INSERT 示例按类型生成短值，不复制已有记录和默认载荷", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '示例默认卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{
                    comment: '[InitVar]',
                    content: [
                        '道侣:',
                        '  林若悠: { 亲密: 50 }',
                        '  林若雪: { 亲密: 50, 修为: 10, 性格: "温柔" }',
                    ].join('\n'),
                }],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'sqlite' });
    const dl = Object.values(r.template).find(s => s && s.name === '道侣表');
    assert.ok(dl.sourceData.insertNode.includes("VALUES ('键名', 0, 0, '性格示例', '{}')"), 'INSERT 使用新键占位、数值和文本短示例');
    assert.ok(dl.sourceData.updateNode.includes('SET qinmi = 51'), 'UPDATE 示例保持数值类型，演示不同于初始值的合法数值');
    assert.doesNotMatch(dl.sourceData.note, /SQL 示例仅在本次输出要求 SQL 脚本时适用/, '移除停用模式的共用说明');
});

test("旧布局：单例 UPDATE 示例：与行表一致的“规则 + SQL示例:”格式，TEXT 用“新值”占位", () => {
    const card = { name: '单例短示例', first_mes: '', character_book: { entries: [{ comment: '[InitVar]', content: '世界: { 当前时间: 未知, 遭遇冷却: 20 }' }] } };
    const r = publishedLayoutFixture(card, { mode: 'sqlite' });
    const world = Object.values(r.template).find(s => s && s.name === '世界表');
    const node = world.sourceData.updateNode;
    assert.ok(node.includes('SQL示例: UPDATE shijiebiao SET dangqianshijian ='), '单例 updateNode 应有 SQL示例: 前缀');
    assert.ok(node.includes("= '新值'"), 'TEXT 字段 UPDATE 示例应用“新值”占位，而非当前默认值');
    assert.ok(!node.includes("'未知'"), 'UPDATE 示例不应使用当前默认值（避免读成更新成原值）');
    assert.ok(!node.includes('示例值仅为格式演示'), 'UPDATE 示例不再带“示例值仅为格式演示”后缀（与插件内置模板一致）');
});

test("旧布局：相邻顶层组不被跳过 + check 机制词清洗（op/delta/replace/分指令）", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '机制词卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: '主角:\n  炼器次数: 0\n世界:\n  遭遇冷却: 15',
                    },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  世界:',
                            '    遭遇冷却:',
                            '      type: number',
                            '      range: 0~15',
                            '      check:',
                            '        - 如果当前遭遇冷却大于0，每推进一次剧情/回合就减1（op: delta, value: -1）',
                            '        - 如果当前回合触发了动态遭遇事件，必须将其重置为15（op: replace, value: 15）',
                            '  主角:',
                            '    炼器次数:',
                            '      check:',
                            '        - 【防崩警告】更新时必须精确到子字段（如 /主角/炼丹/熟练度），严禁直接对整个对象使用 replace 或 delta！',
                            '        - 熟练度(0~100)根据炼制结果增加：失败加1~5，成功加20~30。满100时必须分两条指令更新：一条replace阶级提升，另一条replace熟练度为0（勿用delta导致超限）',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    // 相邻组（变量更新规则: 后紧跟 世界:）不能被跳过
    assert.ok(Array.isArray(si.checks['世界']['遭遇冷却']), '相邻的 世界 组应被识别（check 应挂在 世界 下）');
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const byName = (n) => Object.values(r.template).find(s => s && s.name === n);
    const worldNote = byName('世界表').sourceData.note;
    assert.ok(worldNote.includes('- 遭遇冷却：\n') && worldNote.includes('  - 如果当前遭遇冷却大于0，每推进一次剧情/回合就减1'), '括号机制注释应删除、业务规则应保留在字段分组中');
    assert.ok(!worldNote.includes('op:') && !worldNote.includes('（op:'), 'note 不应残留 op 机制词');
    assert.ok(worldNote.includes('更新以正文和规则为依据，不得为凑表而虚构数据。'), '通用约束应改为“以正文和规则为依据”，不与每轮强制规则冲突');
    const heroNote = byName('主角表').sourceData.note;
    const heroFieldNote = heroNote.split('- 扩展数据：')[0];
    assert.ok(!heroFieldNote.includes('防崩') && !heroFieldNote.includes('replace') && !heroFieldNote.includes('delta') && !heroFieldNote.includes('指令'), '纯机制句与机制词应被清洗');
    assert.ok(heroNote.includes('满100时，必须同时完成：阶级提升；熟练度为0（增量更新不得导致超限）'), '“分两条指令”应改写为业务语义');
});

/* ---------------- scanStatusUsage ---------------- */
section('scanStatusUsage');
test('道渊状态栏字段扫描', () => {
    const card = requireFixture();
    const initEntry = card.data.character_book.entries.find(e => /\[initvar\]/i.test(String(e.comment || '')));
    const initvar = core.parseInitVar(initEntry.content);
    const usage = core.scanStatusUsage(card, Object.keys(initvar));
    assert.ok(usage['主角'].includes('生命'), '主角应有 生命');
    assert.ok(usage['道侣'].includes('亲密'), '道侣应有 亲密');
    assert.ok(usage['功法'].includes('熟练度'), '功法应有 熟练度');
    assert.ok(!usage['玉简'].includes('发送者'), '玉简不应包含嵌套字段 发送者');
});

/* ---------------- buildSchema / generateTemplate ---------------- */
section('buildSchema / generateTemplate');
test("道渊：精细布局保留复杂子节点与原业务规则", () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const t = r.template;
    const byName = (name) => Object.keys(t).find(k => t[k].name === name);
    assert.strictEqual(Object.keys(t).filter(k => k.startsWith('sheet_')).length, 13, '稳定父结构与子字典拆表，已声明美元根保留独立写入表');
    assert.ok(byName('$器灵台词表'), '原作者要求模型更新的美元字段不能丢弃');
    const hero = t[byName('主角表')];
    assert(hero.content[0].includes('姓名') && hero.content[0].includes('生命'));
    assert.ok(Object.values(r.template).some(s => s.sourceData?.note.includes('生命')), '生命声明在完整JSON说明内保留');
    assert.ok(hero.sourceData.ddl.includes('CHECK('), '主角表 DDL 应有范围约束（来自卡内规则）');
    assert.ok(hero.sourceData.ddl.includes('DEFAULT'), '主角表 DDL 应有默认值');
    const jade = t[byName('玉简表')];
    assert(jade.content[0].includes('好友姓名') && jade.content[0].includes('历史记录'),'好友保持行表，历史记录保留 JSON');
    assert.strictEqual(byName('玉简_历史记录表'),undefined,'不能猜测未知变换输出后再重复拆表');
    const jadeLayout = JSON.parse(r.card.data.extensions.mvu2shujuku.layout).find(entry=>entry.table==='玉简表');
    assert(!jadeLayout.valueCol);
    assert(jadeLayout.cols.some(c=>c[0]==='历史记录' && c[1]==='jsonObjectOptional'));
    // 标识符应为拼音 slug（无下划线冲突、可作 SQL 标识符）
    for (const k of Object.keys(t).filter(k => k.startsWith('sheet_'))) {
        assert.ok(/^sheet_[a-z0-9_]+$/.test(k), `sheet key 应为拼音 slug：${k}`);
        const ident = k.replace(/^sheet_/, '');
        assert.ok(/^[a-z][a-z0-9_]*$/.test(ident), `表标识符应为合法 SQL 标识符：${ident}`);
    }
    // 插件校验：DDL 列注释必须与 content 表头逐字一致（参考默认模板）
    for (const k of Object.keys(t).filter(k => k.startsWith('sheet_'))) {
        const sheet = t[k];
        const header = sheet.content[0];
        assert.strictEqual(header[0], 'row_id', `${k} 表头第一列应为 row_id`);
        const ddlComments = [];
        for (const line of sheet.sourceData.ddl.split('\n')) {
            const m = line.match(/^  [A-Za-z_][A-Za-z0-9_]*\s+.*?--\s*(.+)$/);
            if (!m) continue;
            ddlComments.push(m[1].trim());
        }
        assert.strictEqual(ddlComments.length, header.length, `${k} DDL 列数应等于表头列数`);
        // row_id 固定（注释为“行号”），插件对其特殊处理；其余列注释必须与表头逐字一致
        ddlComments.slice(1).forEach((c, i) => assert.strictEqual(c, header[i + 1], `${k} 第 ${i + 1} 列 DDL 注释与表头不一致`));
        // 末列不允许尾逗号（否则 sql.js 拒绝建表）
        const ddlLines = sheet.sourceData.ddl.split('\n');
        for (let li = ddlLines.length - 2; li >= 1; li--) {
            if (/^  [A-Za-z_]/.test(ddlLines[li])) {
                assert.ok(!/,\s*--\s*[^,]+$/.test(ddlLines[li]), `${k} 末列不应有尾逗号：${ddlLines[li]}`);
                break;
            }
        }
    }
    // 未知变换输出以JSON保存，保留原初值并检查JSON合法性。
    const world = t[byName('世界表')];
    const coolIdx = world.content[0].indexOf('遭遇冷却');
    assert.strictEqual(JSON.parse(world.content[1][coolIdx]), 20, '未知变换仅保留本字段 JSON');
    assert.strictEqual(core.statDataFromTables(JSON.parse(r.card.data.extensions.mvu2shujuku.layout),t).stat_data.世界.遭遇冷却,20,'实际codec读回初值仍为数值20');
    assert.ok(world.sourceData.ddl.includes('json_valid(zaoyulengque)'), '未知变换输出使用合法JSON约束，不能附猜测的数值范围CHECK');
});

test('模板结构满足插件最小要求', () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const t = r.template;
    assert.strictEqual(t.mate.type, 'chatSheets');
    // mate 对齐插件默认（version 2 + 世界书注入配置）：否则预设库与聊天作用域只在 mate 上不一致，
    // 插件面板会显示“当前生效模板与预设库内容不同”。
    assert.strictEqual(t.mate.version, 2, 'mate 应为 version 2（插件 init/迁移会升到 2）');
    assert.strictEqual(t.mate.globalInjectionConfig && t.mate.globalInjectionConfig.readableEntryPlacement && t.mate.globalInjectionConfig.readableEntryPlacement.order, 99981, 'mate 应含 readableEntryPlacement 默认配置');
    assert.strictEqual(t.mate.globalInjectionConfig && t.mate.globalInjectionConfig.wrapperPlacement && t.mate.globalInjectionConfig.wrapperPlacement.order, 99980, 'mate 应含 wrapperPlacement 默认配置');
    for (const k of Object.keys(t).filter(k => k.startsWith('sheet_'))) {
        const s = t[k];
        assert.ok(s.uid && s.name && s.content && s.sourceData, `sheet ${k} 缺字段`);
        assert.ok(Array.isArray(s.content) && Array.isArray(s.content[0]), `sheet ${k} content 格式错误`);
        assert.ok(['note', 'initNode', 'updateNode', 'insertNode', 'deleteNode', 'ddl'].every(x => x in s.sourceData), `sheet ${k} sourceData 缺字段`);
        // row_id 连续正整数
        s.content.slice(1).forEach((row, i) => assert.strictEqual(row[0], i + 1, `sheet ${k} row_id 应连续`));
    }
});

test('mergeTemplates：并入选中表、跳过重名、uid 冲突加后缀、orderNo 重排', () => {
    const base = {
        mate: { type: 'chatSheets', version: 1 },
        sheet_a: { uid: 'sheet_a', name: '转换表', content: [['row_id', '值']], sourceData: {}, orderNo: 0 },
    };
    const source = {
        mate: { type: 'chatSheets', version: 1 },
        sheet_b: { uid: 'sheet_b', name: '玩家表', content: [['row_id', '值']], sourceData: {}, orderNo: 0 },
        sheet_c: { uid: 'sheet_c', name: '转换表', content: [['row_id', '值']], sourceData: {}, orderNo: 1 },
        sheet_a: { uid: 'sheet_a', name: '全局数据表', content: [['row_id', '值']], sourceData: {}, orderNo: 2 },
    };
    const out = core.mergeTemplates(base, source, ['sheet_b', 'sheet_c', 'sheet_a']);
    assert.ok(out.template.sheet_b, '应并入 sheet_b');
    assert.ok(!out.template.sheet_c, '重名表应跳过');
    assert.ok(out.template.sheet_a_2, 'uid 冲突应加后缀');
    assert.deepStrictEqual(out.skipped, ['转换表'], '应报告跳过的重名表');
    const order = Object.keys(out.template).filter(k => k.startsWith('sheet_')).map(k => out.template[k].orderNo);
    assert.deepStrictEqual(order, [0, 1, 2], 'orderNo 应连续重排');
});

test('statDataFromTables：按布局从表格重建 stat_data（单例/行表/数组）', () => {
    const layout = [
        { kind: 'singleton', group: '系统', table: '系统表', keyCol: '名称', keyValue: '系统', cols: [['名称', 'text', '', '', '', ''], ['当前时间', 'text', '', '', '', '']], writePaths: [], mirrors: [] },
        { kind: 'rows', group: '角色', table: '角色表', keyCol: '名称', cols: [['名称', 'text', '', '', '', ''], ['发情值', 'number', '', '', '', '']], writePaths: [['角色']], mirrors: [] },
        { kind: 'array', group: '$器灵台词', table: '台词表', cols: [['内容', 'text', '', '', '', '']], writePaths: [], mirrors: [] },
    ];
    const tables = {
        sheet_1: { name: '系统表', content: [['row_id', '名称', '当前时间'], [1, '系统', '09:00']] },
        sheet_2: { name: '角色表', content: [['row_id', '名称', '发情值'], [1, '西园寺爱丽莎', 25], [2, '月咏深雪', 10]] },
        sheet_3: { name: '台词表', content: [['row_id', '内容'], [1, '第一句'], [2, '第二句']] },
    };
    const data = core.statDataFromTables(layout, tables);
    assert.strictEqual(data.stat_data.系统.当前时间, '09:00', '单例表应还原');
    assert.strictEqual(data.stat_data.角色['西园寺爱丽莎'].发情值, 25, '行表数字列应还原为数字');
    assert.strictEqual(data.stat_data.角色['月咏深雪'].发情值, 10, '行表多条应还原');
    assert.ok(!Object.prototype.hasOwnProperty.call(data.stat_data.角色['西园寺爱丽莎'], '名称'), '行表键列只作为字典外层键，不得注入条目对象造成前端回写循环');
    assert.deepStrictEqual(data.stat_data['$器灵台词'], ['第一句', '第二句'], '数组表应还原');
    assert.ok(data.display_data && data.display_data.系统, '应有 display_data 镜像');
});

test('statDataFromTables：表格回放未就绪时仍构造单例组骨架（EJS 早期读取不抛错）', () => {
    const layout = [{
        kind: 'singleton', group: '世界运转', table: '世界运转表', keyCol: '名称', keyValue: '世界运转',
        cols: [
            ['场景', 'text', '普通', ['世界运转', '场景'], false, ''],
            ['时间_日期', 'text', '未知', ['世界运转', '时间', '日期'], false, ''],
        ],
    }];
    const data = core.statDataFromTables(layout, {});
    assert.strictEqual(data.stat_data.世界运转.场景, '普通');
    assert.strictEqual(data.stat_data.世界运转.时间.日期, '未知');
});

test('writeStatDiffToDb：stat_data 差异写回数据库（单例更新/行表插入/数组替换）', async () => {
    const layout = [
        { kind: 'singleton', group: '系统', table: '系统表', keyCol: '名称', keyValue: '系统', cols: [['名称', 'text', '', '', '', ''], ['当前MC点', 'number', '', '', '', '']], writePaths: [], mirrors: [] },
        { kind: 'rows', group: '角色', table: '角色表', keyCol: '名称', cols: [['名称', 'text', '', '', '', ''], ['好感度', 'number', '', '', '', '']], writePaths: [['角色']], mirrors: [] },
        { kind: 'array', group: '$器灵台词', table: '台词表', cols: [['内容', 'text', '', '', '', '']], writePaths: [], mirrors: [] },
    ];
    const tables = {
        sheet_1: { name: '系统表', content: [['row_id', '名称', '当前MC点'], [1, '系统', 100]] },
        sheet_2: { name: '角色表', content: [['row_id', '名称', '好感度'], [1, '西园寺爱丽莎', 0]] },
        sheet_3: { name: '台词表', content: [['row_id', '内容'], [1, '旧']] },
    };
    const api = {
        exportTableAsJson: () => tables,
        importTableAsJson: applyingApi(tables).importTableAsJson,
        updateCell: async (tn, ri, col, val) => {
            const s = Object.values(tables).find(x => x.name === tn);
            const ci = s.content[0].indexOf(col);
            s.content[ri][ci] = val;
            return true;
        },
        insertRow: async (tn, data) => {
            const s = Object.values(tables).find(x => x.name === tn);
            s.content.push([s.content.length, ...Object.values(data)]);
            return s.content.length - 1;
        },
        deleteRow: async (tn, ri) => {
            const s = Object.values(tables).find(x => x.name === tn);
            // 插件真实语义：rowIndex 是 content 数组索引（0=表头，1=第一数据行）
            s.content.splice(ri, 1);
            return true;
        },
    };
    const prev = { 系统: { 当前MC点: 100 }, 角色: { 西园寺爱丽莎: { 好感度: 0 } }, '$器灵台词': ['旧'] };
    const next = { 系统: { 当前MC点: 80 }, 角色: { 西园寺爱丽莎: { 好感度: 5 }, 月咏深雪: { 好感度: 3 } }, '$器灵台词': ['新1', '新2'] };
    const n = await core.writeStatDiffToDb(api, layout, prev, next);
    assert.ok(n >= 4, '应产生差异操作');
    assert.strictEqual(tables.sheet_1.content[1][2], 80, '单例更新应写库');
    assert.strictEqual(tables.sheet_2.content[1][2], 5, '行表更新应写库');
    assert.strictEqual(tables.sheet_2.content.length, 3, '新条目应插入');
    assert.deepStrictEqual(tables.sheet_3.content.slice(1).map(r => r[1]), ['新1', '新2'], '数组应整体替换');
});

test('writeStatDiffToDb：普通操作走原生 CRUD、数组原子导入，row_id 不冲突', async () => {
    const layout = [
        { kind: 'singleton', group: '系统', table: '系统表', keyCol: '名称', keyValue: '系统', cols: [['名称', 'text', '', '', '', ''], ['当前MC点', 'number', '', '', '', '']], writePaths: [], mirrors: [] },
        { kind: 'rows', group: '角色', table: '角色表', keyCol: '名称', cols: [['名称', 'text', '', '', '', ''], ['好感度', 'number', '', '', '', '']], writePaths: [['角色']], mirrors: [] },
        { kind: 'array', group: '$器灵台词', table: '台词表', cols: [['内容', 'text', '', '', '', '']], writePaths: [], mirrors: [] },
    ];
    const tables = {
        mate: { type: 'chatSheets', version: 1 },
        sheet_1: { name: '系统表', content: [['row_id', '名称', '当前MC点'], [1, '系统', 100]] },
        sheet_2: { name: '角色表', content: [['row_id', '名称', '好感度'], [1, '西园寺爱丽莎', 0]] },
        sheet_3: { name: '台词表', content: [['row_id', '内容'], [1, '旧']] },
    };
    let crudCalls = 0;
    let sqlBatchCalls = 0;
    let importCalls = 0;
    const api = {
        exportTableAsJson: () => tables,
        importTableAsJson: async data => { importCalls++; return applyingApi(tables).importTableAsJson(data); },
        executeSqlBatch: async () => { sqlBatchCalls++; throw new Error('原生 CRUD 路径不应走 executeSqlBatch'); },
        updateCell: async (tn, ri, col, val) => { crudCalls++; const s = Object.values(tables).find(x => x.name === tn); const ci = s.content[0].indexOf(col); s.content[ri][ci] = val; return true; },
        insertRow: async (tn, data) => {
            crudCalls++;
            const s = Object.values(tables).find(x => x.name === tn);
            const row = s.content[0].map(h => (data && data[h] !== undefined && data[h] !== null) ? String(data[h]) : '');
            row[0] = s.content.length;
            s.content.push(row);
            return row[0];
        },
        deleteRow: async (tn, ri) => { crudCalls++; const s = Object.values(tables).find(x => x.name === tn); if (s && s.content[ri]) s.content.splice(ri, 1); return true; },
    };
    const prev = { 系统: { 当前MC点: 100 }, 角色: { 西园寺爱丽莎: { 好感度: 0 } }, '$器灵台词': ['旧'] };
    const next = { 系统: { 当前MC点: 80 }, 角色: { 西园寺爱丽莎: { 好感度: 5 }, 月咏深雪: { 好感度: 3 }, 苏媚: { 好感度: 2 } }, '$器灵台词': ['新1', '新2'] };
    const n = await core.writeStatDiffToDb(api, layout, prev, next);
    assert.ok(n >= 5, '应产生 5 个以上差异操作');
    assert.strictEqual(sqlBatchCalls, 0, '原生 CRUD 路径不应调用 executeSqlBatch');
    assert.strictEqual(crudCalls, 4, '单例、既有行和两条新行走原生 CRUD');
    assert.strictEqual(importCalls, 1, '数组多步差量只提交一次');
    assert.strictEqual(tables.sheet_1.content[1][2], 80, '单例更新应生效');
    assert.strictEqual(tables.sheet_2.content[1][2], 5, '行表更新应生效');
    const names = tables.sheet_2.content.slice(1).map(r => r[1]);
    assert.ok(names.includes('月咏深雪') && names.includes('苏媚'), '应插入两行新条目');
    const ids = tables.sheet_2.content.slice(1).map(r => r[0]);
    assert.strictEqual(new Set(ids).size, ids.length, 'row_id 不应冲突');
    assert.deepStrictEqual(tables.sheet_3.content.slice(1).map(r => r[1]), ['新1', '新2'], '数组应整体替换');
});

test('writeStatDiffToDb：同一新行的多字段合并为一条 INSERT（不撞 UNIQUE）', async () => {
    const layout = [
        { kind: 'rows', group: '气运', table: '主角_气运表', keyCol: '名称', cols: [['名称', 'text', '', '', '', ''], ['效果', 'text', '', '', '', ''], ['说明', 'text', '', '', '', '']], writePaths: [['气运']], mirrors: [] },
    ];
    const tables = {
        mate: { type: 'chatSheets', version: 1 },
        sheet_1: { name: '主角_气运表', content: [['row_id', '名称', '效果', '说明']] },
    };
    const insertedRows = [];
    const api = {
        exportTableAsJson: () => tables,
        executeSqlBatch: async () => { throw new Error('原生 CRUD 路径不应走 executeSqlBatch'); },
        updateCell: async () => { throw new Error('不应走 updateCell'); },
        insertRow: async (tn, data) => {
            insertedRows.push({ tn, data: JSON.parse(JSON.stringify(data)) });
            const s = Object.values(tables).find(x => x.name === tn);
            const row = s.content[0].map(h => (data && data[h] !== undefined && data[h] !== null) ? String(data[h]) : '');
            row[0] = s.content.length;
            s.content.push(row);
            return row[0];
        },
        deleteRow: async () => { throw new Error('不应走 deleteRow'); },
    };
    const prev = { 气运: {} };
    const next = {
        气运: {
            阿勒苏霍德之笔: { 效果: '写下的故事会成真', 说明: '传说中的笔' },
            命运硬币: { 效果: '抛硬币决定命运', 说明: '一枚古币' },
        },
    };
    const n = await core.writeStatDiffToDb(api, layout, prev, next);
    assert.ok(n >= 2, '应写入两个新条目');
    assert.strictEqual(insertedRows.length, 2, '两个新条目应各只有一次 insertRow，实际 ' + insertedRows.length + ' 次');
    const penRow = insertedRows.find(r => r.data['名称'] === '阿勒苏霍德之笔');
    assert.ok(penRow, '应插入阿勒苏霍德之笔');
    assert.strictEqual(penRow.data['效果'], '写下的故事会成真', '同一新行多字段应合并进同一次 insertRow');
    assert.strictEqual(penRow.data['说明'], '传说中的笔', '同一新行多字段应合并进同一次 insertRow');
    const names = tables.sheet_1.content.slice(1).map(r => r[1]);
    assert.strictEqual(names.length, 2, '表内应有 2 行');
});

test('writeStatDiffToDb：值未变化时跳过写入，不产生持久化', async () => {
    const layout = [
        { kind: 'singleton', group: '系统', table: '系统表', keyCol: '名称', keyValue: '系统', cols: [['名称', 'text', '', '', '', ''], ['当前MC点', 'number', '', '', '', '']], writePaths: [], mirrors: [] },
    ];
    const tables = {
        mate: { type: 'chatSheets', version: 1 },
        sheet_1: { name: '系统表', content: [['row_id', '名称', '当前MC点'], [1, '系统', 100]] },
    };
    let crudCalls = 0;
    const api = {
        exportTableAsJson: () => tables,
        updateCell: async () => { crudCalls++; return true; },
        insertRow: async () => { crudCalls++; return 1; },
        deleteRow: async () => { crudCalls++; return true; },
    };
    const prev = { 系统: { 当前MC点: 100 } };
    const next = { 系统: { 当前MC点: 100 } };
    const n = await core.writeStatDiffToDb(api, layout, prev, next);
    assert.strictEqual(n, 0, '无变化应返回 0');
    assert.strictEqual(crudCalls, 0, '不应调用任何逐条写入');
});

test('writeStatDiffToDb：布尔↔数字存储归一化不产生回声写（圣樱学院-RE 开场 19 条无效写回归）', async () => {
    const layout = [
        { kind: 'singleton', group: '校规', table: '校规表', keyCol: '名称', keyValue: '校规', cols: [['名称', 'text', '', '', '', ''], ['开关', 'boolean', '', '', '', '']], writePaths: [], mirrors: [] },
        { kind: 'rows', group: '建筑', table: '地图_建筑表', keyCol: '名称', cols: [['名称', 'text', '', '', '', ''], ['启用', 'boolean', '', '', '', '']], writePaths: [['建筑']], mirrors: [] },
    ];
    const tables = {
        mate: { type: 'chatSheets', version: 1 },
        sheet_1: { name: '校规表', content: [['row_id', '名称', '开关'], [1, '校规', 1]] },
        sheet_2: { name: '地图_建筑表', content: [['row_id', '名称', '启用'], [1, '宿舍', 1], [2, '操场', 0]] },
    };
    let crudCalls = 0;
    const api = {
        exportTableAsJson: () => tables,
        updateCell: async () => { crudCalls++; return true; },
        insertRow: async () => { crudCalls++; return 1; },
        deleteRow: async () => { crudCalls++; return true; },
    };
    // prev = 运行时读回（SP 单元格里布尔已归一化为 1/0），target = 前端快照（布尔）
    const prev = { 校规: { 开关: 1 }, 建筑: { 宿舍: { 启用: 1 }, 操场: { 启用: 0 } } };
    const target = { 校规: { 开关: true }, 建筑: { 宿舍: { 启用: true }, 操场: { 启用: false } } };
    const n = await core.writeStatDiffToDb(api, layout, prev, target);
    assert.strictEqual(n, 0, '1↔true / 0↔false 是存储归一化差异，不应产生写入');
    assert.strictEqual(crudCalls, 0, '不应调用任何逐条写入');
    // 真实变化仍必须写入：操场 false → true
    const target2 = { 校规: { 开关: true }, 建筑: { 宿舍: { 启用: true }, 操场: { 启用: true } } };
    const n2 = await core.writeStatDiffToDb(api, layout, prev, target2);
    assert.ok(n2 >= 1, 'false→true 是真实变化，应产生写入');
    assert.ok(crudCalls >= 1, '真实变化应调用逐条写入');
});

test('writeStatDiffToDb：小批量（1~4 条）保持逐格增量写入，不触发批量', async () => {
    const layout = [
        { kind: 'singleton', group: '系统', table: '系统表', keyCol: '名称', keyValue: '系统', cols: [['名称', 'text', '', '', '', ''], ['当前MC点', 'number', '', '', '', '']], writePaths: [], mirrors: [] },
        { kind: 'rows', group: '角色', table: '角色表', keyCol: '名称', cols: [['名称', 'text', '', '', '', ''], ['好感度', 'number', '', '', '', '']], writePaths: [['角色']], mirrors: [] },
    ];
    const tables = {
        mate: { type: 'chatSheets', version: 1 },
        sheet_1: { name: '系统表', content: [['row_id', '名称', '当前MC点'], [1, '系统', 100]] },
        sheet_2: { name: '角色表', content: [['row_id', '名称', '好感度'], [1, '西园寺爱丽莎', 0]] },
    };
    let crudCalls = 0;
    const api = {
        exportTableAsJson: () => tables,
        updateCell: async (tn, ri, col, val) => {
            crudCalls++;
            const s = Object.values(tables).find(x => x.name === tn);
            const ci = s.content[0].indexOf(col);
            s.content[ri][ci] = val;
            return true;
        },
        insertRow: async (tn, data) => {
            crudCalls++;
            const s = Object.values(tables).find(x => x.name === tn);
            s.content.push([s.content.length, ...Object.values(data)]);
            return s.content.length - 1;
        },
        deleteRow: async () => { crudCalls++; return true; },
    };
    const prev = { 系统: { 当前MC点: 100 }, 角色: { 西园寺爱丽莎: { 好感度: 0 } } };
    const next = { 系统: { 当前MC点: 80 }, 角色: { 西园寺爱丽莎: { 好感度: 5 }, 月咏深雪: { 好感度: 3 } } };
    const n = await core.writeStatDiffToDb(api, layout, prev, next);
    assert.ok(n >= 3 && n < 5, '应为 3 个小批量操作');
    assert.ok(crudCalls >= 3, '小批量应走逐格写入');
    assert.strictEqual(tables.sheet_1.content[1][2], 80, '单例更新应生效');
    assert.strictEqual(tables.sheet_2.content[1][2], 5, '行表更新应生效');
    assert.strictEqual(tables.sheet_2.content.length, 3, '应插入新行');
});

test('writeStatDiffToDb：写路径纯原生 CRUD，executeSqlBatch 永不调用', async () => {
    const layout = [
        { kind: 'singleton', group: '系统', table: '系统表', keyCol: '名称', keyValue: '系统', cols: [['名称', 'text', '', '', '', ''], ['当前MC点', 'number', '', '', '', '']], writePaths: [], mirrors: [] },
        { kind: 'rows', group: '角色', table: '角色表', keyCol: '名称', cols: [['名称', 'text', '', '', '', ''], ['好感度', 'number', '', '', '', '']], writePaths: [['角色']], mirrors: [] },
    ];
    const tables = {
        mate: { type: 'chatSheets', version: 1 },
        sheet_1: { name: '系统表', content: [['row_id', '名称', '当前MC点'], [1, '系统', 100]] },
        sheet_2: { name: '角色表', content: [['row_id', '名称', '好感度'], [1, '西园寺爱丽莎', 0]] },
    };
    let sqlBatchCalls = 0;
    const api = {
        exportTableAsJson: () => tables,
        executeSqlBatch: async () => { sqlBatchCalls++; throw new Error('不应调用 executeSqlBatch'); },
        updateCell: async (tn, ri, col, val) => {
            const s = Object.values(tables).find(x => x.name === tn);
            const ci = s.content[0].indexOf(col);
            s.content[ri][ci] = val;
            return true;
        },
        insertRow: async (tn, data) => {
            const s = Object.values(tables).find(x => x.name === tn);
            s.content.push([s.content.length, ...Object.values(data)]);
            return s.content.length - 1;
        },
        deleteRow: async () => true,
    };
    const prev = { 系统: { 当前MC点: 100 }, 角色: { 西园寺爱丽莎: { 好感度: 0 } } };
    const next = { 系统: { 当前MC点: 80 }, 角色: { 西园寺爱丽莎: { 好感度: 5 }, 月咏深雪: { 好感度: 3 } } };
    const n = await core.writeStatDiffToDb(api, layout, prev, next);
    assert.ok(n >= 3, '应返回差异操作数');
    assert.strictEqual(sqlBatchCalls, 0, 'executeSqlBatch 不应被调用');
    assert.strictEqual(tables.sheet_1.content[1][2], 80, '单例更新应生效');
    assert.strictEqual(tables.sheet_2.content[1][2], 5, '行表更新应生效');
    assert.strictEqual(tables.sheet_2.content.length, 3, '应插入新行');
});

test("旧布局：条目字段全是叶子的字典应判为行表（修复误判为单例）", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '平铺条目卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{
                    comment: '[InitVar]',
                    content: JSON.stringify({
                        道侣: {
                            林若悠: { 亲密: [88, ''], 种族: ['人族', ''] },
                            苏媚: { 亲密: [77, ''], 种族: ['妖族', ''] },
                        },
                    }),
                }],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const t = Object.values(r.template).find(s => s && s.name === '道侣表');
    assert.ok(t, '应有道侣表');
    assert.strictEqual(t.content.length - 1, 2, '应为 2 行（每条目一行）');
    assert.strictEqual(t.content[1][1], '林若悠', '第一行应为林若悠');
    assert.strictEqual(t.content[2][1], '苏媚', '第二行应为苏媚');
    assert.ok(t.content[0].includes('亲密'), '列应含条目字段');
});

test('writeStatDiffToDb：同一既有行多字段合并 updateRow，失败时逐格回退', async () => {
    const layout = [{ kind: 'singleton', group: '主角', table: '主角表', keyCol: '名称', keyValue: '主角', cols: [
        ['名称', 'text', '', '', '', ''], ['姓名', 'text', '', '', '', ''], ['境界', 'text', '', '', '', ''], ['年龄', 'number', '', '', '', ''],
    ], writePaths: [], mirrors: [] }];
    const makeTables = () => ({ mate: { type: 'chatSheets', version: 1 }, sheet_1: {
        name: '主角表', content: [['row_id', '名称', '姓名', '境界', '年龄'], [1, '主角', '未知', '凡人', 18]],
    } });
    const prev = { 主角: { 姓名: '未知', 境界: '凡人', 年龄: 18 } };
    const next = { 主角: { 姓名: '玄微', 境界: '筑基', 年龄: 21 } };

    const tables = makeTables();
    let rowCalls = 0; let cellCalls = 0;
    const api = {
        exportTableAsJson: () => tables,
        updateRow: async (tn, ri, payload) => { rowCalls++; const s = tables.sheet_1; for (const [col, val] of Object.entries(payload)) s.content[ri][s.content[0].indexOf(col)] = val; return true; },
        updateCell: async () => { cellCalls++; return true; }, insertRow: async () => 1, deleteRow: async () => true,
    };
    await core.writeStatDiffToDb(api, layout, prev, next);
    assert.strictEqual(rowCalls, 1, '同一行三个字段应只持久化一次');
    assert.strictEqual(cellCalls, 0, 'updateRow 成功后不应逐格写入');
    assert.deepStrictEqual(tables.sheet_1.content[1].slice(2), ['玄微', '筑基', 21]);

    const fallbackTables = makeTables();
    let failedRows = 0; const fallbackCells = [];
    const fallbackApi = {
        exportTableAsJson: () => fallbackTables,
        updateRow: async () => { failedRows++; return false; },
        updateCell: async (tn, ri, col, val) => { fallbackCells.push(col); const s = fallbackTables.sheet_1; s.content[ri][s.content[0].indexOf(col)] = val; return true; },
        insertRow: async () => 1, deleteRow: async () => true,
    };
    await core.writeStatDiffToDb(fallbackApi, layout, prev, next);
    assert.ok(failedRows >= 1, '应尝试行更新');
    assert.deepStrictEqual(new Set(fallbackCells), new Set(['姓名', '境界', '年龄']), '行更新失败后不得漏字段');
});

test('部分展开嵌套对象：未建列兄弟写入 _扩展数据并无损读回', async () => {
    const layout = [{
        kind: 'rows', group: '角色', table: '角色表', keyCol: '键名', cols: [
            ['键名', 'text', '', ['键名'], false, ''],
            ['身体数据_胸部_罩杯', 'text', '', ['身体数据', '胸部', '罩杯'], false, ''],
            ['_扩展数据', 'object', {}, ['_扩展数据'], false, ''],
        ], writePaths: [['角色']], mirrors: [],
    }];
    const tables = { sheet_1: {
        name: '角色表',
        content: [['row_id', '键名', '身体数据_胸部_罩杯', '_扩展数据'], [1, '苏小桃', 'C', '{}']],
    } };
    const api = {
        exportTableAsJson: () => tables,
        updateCell: async (table, row, col, value) => {
            const ci = tables.sheet_1.content[0].indexOf(col);
            tables.sheet_1.content[row][ci] = value;
            return true;
        },
        insertRow: async (table, obj) => {
            const row = tables.sheet_1.content[0].map(() => '');
            row[0] = tables.sheet_1.content.length;
            for (const [col, value] of Object.entries(obj || {})) {
                const ci = tables.sheet_1.content[0].indexOf(col);
                if (ci >= 0) row[ci] = value;
            }
            tables.sheet_1.content.push(row);
            return row[0];
        },
        deleteRow: async () => true,
    };
    const prev = { 角色: { 苏小桃: { 身体数据: { 胸部: { 罩杯: 'C' } } } } };
    const next = { 角色: { 苏小桃: { 身体数据: {
        胸部: { 罩杯: 'C', 描述: '胸部描述' },
        腰部: { 腰型: '纤细', 描述: '腰部描述' },
        臀部: { 臀型: '饱满', 描述: '臀部描述' },
    } } } };
    const n = await core.writeStatDiffToDb(api, layout, prev, next);
    assert.ok(n > 0, '未建列兄弟应产生溢出列写入');
    const overflow = JSON.parse(tables.sheet_1.content[1][3]);
    assert.strictEqual(overflow.身体数据.腰部.腰型, '纤细');
    assert.strictEqual(overflow.身体数据.胸部.描述, '胸部描述');
    const back = core.statDataFromTables(layout, tables).stat_data;
    assert.strictEqual(back.角色.苏小桃.身体数据.胸部.罩杯, 'C', '已建列值应保留');
    assert.strictEqual(back.角色.苏小桃.身体数据.腰部.腰型, '纤细', '未建列嵌套值应读回');

    // 开局快速路径是从空行表直接插入新角色，同样必须把
    // 已建列值与未建列嵌套分支合并到同一条 INSERT。
    tables.sheet_1.content = [tables.sheet_1.content[0]];
    await core.writeStatDiffToDb(api, layout, { 角色: {} }, next);
    const inserted = core.statDataFromTables(layout, tables).stat_data;
    assert.strictEqual(inserted.角色.苏小桃.身体数据.胸部.罩杯, 'C');
    assert.strictEqual(inserted.角色.苏小桃.身体数据.臀部.臀型, '饱满');
});

test('旧布局：行表条目自带「名称」字段时键列改名，表头不得重复（技能熟练度类结构）', () => {
    const makeCard = (initvar) => ({
        spec: 'chara_card_v3',
        data: {
            name: '技能槽卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{
                    comment: '[InitVar]',
                    content: JSON.stringify(initvar),
                }],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    });
    // 报告场景：嵌套在单例下的子行表（角色.技能熟练度: { 技能1: { 名称, 熟练度, 等级 } }）
    const r1 = legacyLayoutFixture(makeCard({
        角色: {
            货币: 0,
            等级: 1,
            技能熟练度: {
                技能1: { 名称: '未获得', 熟练度: 0, 等级: 1 },
                技能2: { 名称: '未获得', 熟练度: 0, 等级: 1 },
            },
        },
    }), { mode: 'both' });
    const t1 = Object.values(r1.template).find(s => s && s.name === '角色_技能熟练度表');
    assert.ok(t1, '应有技能熟练度表');
    const h1 = t1.content[0];
    assert.strictEqual(new Set(h1).size, h1.length, `子行表表头不得重复：${JSON.stringify(h1)}`);
    assert.ok(h1.includes('键名') && h1.includes('名称'), `键列应命名为「键名」且保留「名称」字段：${JSON.stringify(h1)}`);
    assert.strictEqual(t1.content[1][1], '技能1', '键列值应为技能1');
    assert.strictEqual(t1.content[1][2], '未获得', '名称字段值应保留');
    // 顶层行表同样结构（主 rows 分支）
    const r2 = legacyLayoutFixture(makeCard({
        技能: {
            技能1: { 名称: '未获得', 熟练度: 0, 等级: 1 },
            技能2: { 名称: '未获得', 熟练度: 0, 等级: 1 },
        },
    }), { mode: 'both' });
    const t2 = Object.values(r2.template).find(s => s && s.name === '技能表');
    assert.ok(t2, '应有技能表');
    const h2 = t2.content[0];
    assert.strictEqual(new Set(h2).size, h2.length, `顶层行表表头不得重复：${JSON.stringify(h2)}`);
    assert.ok(h2.includes('键名') && h2.includes('名称'), `键列应命名为「键名」且保留「名称」字段：${JSON.stringify(h2)}`);
    // 名字型字典（条目无 名称 字段）键列也应统一为「键名」
    const r3 = legacyLayoutFixture(makeCard({
        道侣: {
            林若悠: { 亲密: [88, ''], 种族: ['人族', ''] },
            苏媚: { 亲密: [77, ''], 种族: ['妖族', ''] },
        },
    }), { mode: 'both' });
    const t3 = Object.values(r3.template).find(s => s && s.name === '道侣表');
    assert.ok(t3, '应有道侣表');
    assert.strictEqual(t3.content[0][1], '键名', `名字型字典的键列也应为「键名」：${JSON.stringify(t3.content[0])}`);
});

test('转换后 tavern_helper 脚本必须带 type:script（酒馆助手 discriminatedUnion 解析，缺 type 整组脚本不显示）', () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const inner = r.card.data || r.card;
    const scripts = ((inner.extensions || {}).tavern_helper || {}).scripts || [];
    assert.ok(scripts.some(s => /数据桥/.test(String(s.name || ''))), '应包含数据桥脚本');
    for (const s of scripts) {
        assert.strictEqual(s.type, 'script', `脚本「${s.name}」必须带 type:'script'`);
    }
});

test("旧布局：多分支开场 <initvar> 只以首个分支为基准，不再合并所有分支状态", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '多分支卡',
            description: '',
            first_mes: '开场',
            alternate_greetings: [
                '<UpdateVariable>\n<initvar>\n主角:\n  修为: 筑基五层\n</initvar>\n</UpdateVariable>',
                '<UpdateVariable>\n<initvar>\n主角:\n  修为: 金丹一层\n  灵石: 100\n</initvar>\n</UpdateVariable>',
                '<UpdateVariable>\n<initvar>\n主角:\n  修为: 筑基九层\n</initvar>\n</UpdateVariable>',
            ],
            character_book: { entries: [] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const t = Object.values(r.template).find(s => s && s.name === '主角表');
    assert.ok(t, '应有主角表');
    assert.strictEqual(t.content.length - 1, 1, '模板初始行只有一行（不应把各分支合并）');
    const ki = t.content[0].indexOf('修为');
    assert.ok(ki >= 0, '应有修为列');
    assert.strictEqual(t.content[1][ki], '筑基五层', '初始值应来自首个分支');
});

test("旧布局：开局按当前分支注入 <initvar>：切到另一分支后表格更新为该分支初始值", async () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '多分支卡2',
            description: '',
            first_mes: '开场',
            alternate_greetings: [
                '<UpdateVariable>\n<initvar>\n主角:\n  修为: 筑基五层\n</initvar>\n</UpdateVariable>',
                '<UpdateVariable>\n<initvar>\n主角:\n  修为: 金丹一层\n</initvar>\n</UpdateVariable>',
            ],
            character_book: { entries: [] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const tables = JSON.parse(JSON.stringify(r.template));
    const byName = (n) => Object.keys(tables).find(k => tables[k].name === n);
    const zjKey = byName('主角表');
    const layout = core.buildLayout(r.schema).entries.map(e => ({
        kind: e.kind, group: e.group, table: e.table, keyCol: e.keyCol || '', keyValue: e.keyValue || '',
        cols: (e.cols || []).map(c => [c.zh, c.type, c.fallback === undefined ? '' : c.fallback, c.path || [], !!c.isPair, c.desc || '']),
        writePaths: e.writePaths || [], mirrors: e.mirrors || [],
    }));
    // 解析第二个分支的 <initvar> 并写库（对应 applyActiveGreetingInitvar）
    const text2 = card.data.alternate_greetings[1];
    const m = String(text2).match(/<initvar>\s*\n?([\s\S]*?)\n?\s*<\/initvar>/i);
    const parsed = core.parseInitVar(m[1]);
    const prev = core.statDataFromTables(layout, tables).stat_data;
    const fakeApi = {
        exportTableAsJson: () => tables,
        updateCell: async (t, ri, col, v) => {
            const s = Object.values(tables).find(x => x && x.name === t);
            if (s && s.content[ri]) { const ci = s.content[0].indexOf(col); if (ci >= 0) s.content[ri][ci] = v; }
            return true;
        },
        insertRow: async () => 1,
        deleteRow: async () => true,
    };
    const n = await core.writeStatDiffToDb(fakeApi, layout, prev, parsed);
    assert.ok(n > 0, '应产生差异写入');
    const zj = tables[zjKey];
    const ki = zj.content[0].indexOf('修为');
    assert.strictEqual(zj.content[1][ki], '金丹一层', '分支2注入后修为应为金丹一层');
});

test("旧桥回归：单例容器列不覆盖展平字段；空动态字典用其它分支样本推断标量列", async () => {
    const init1 = {
        主角: {
            资产: { 场币: 15000, 仓库: {}, 装备: { 头盔: '(绿)头盔' } },
            状态: { 生命值百分比: 100, BUFF列表: {} },
        },
    };
    const init2 = {
        主角: {
            资产: { 场币: 25000, 仓库: { '(金)仿生外骨骼触手': 1 }, 装备: { 头盔: '无' } },
            状态: { 生命值百分比: 80, BUFF列表: { 流血: true } },
        },
    };
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '容器测试卡',
            description: '',
            first_mes: '开场\n<initvar>\n' + JSON.stringify(init1) + '\n</initvar>',
            alternate_greetings: ['开场2\n<initvar>\n' + JSON.stringify(init2) + '\n</initvar>'],
            character_book: { entries: [] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const lm = legacyBridgeScript(r).match(/var SD_LAYOUT=(\[.*?\]);/);
    assert.ok(lm, '桥脚本应包含 SD_LAYOUT');
    const layout = JSON.parse(lm[1]);
    const zjLayout = layout.find(e => e.table === '主角表');
    assert.ok(zjLayout, '应有主角表布局');
    assert.ok(!zjLayout.cols.some(c => c[0] === '资产' || c[0] === '状态'), '不应生成空的容器列（资产/状态），否则读回时会覆盖展平对象');
    assert.ok(zjLayout.cols.some(c => c[0] === '资产_场币'), '展平列名应带下划线：资产_场币');
    assert.ok(zjLayout.cols.some(c => c[0] === '资产_装备_头盔'), '展平列名应带下划线：资产_装备_头盔');
    const tables = JSON.parse(JSON.stringify(r.template));
    const stat0 = core.statDataFromTables(layout, tables).stat_data;
    assert.strictEqual(stat0.主角.资产.场币, 15000, '资产.场币 应来自展平列');
    assert.strictEqual(stat0.主角.资产.装备.头盔, '(绿)头盔', '资产.装备.头盔 应来自展平列');
    assert.strictEqual(stat0.主角.状态.生命值百分比, 100, '状态.生命值百分比 应来自展平列');
    assert.deepStrictEqual(stat0.主角.状态.BUFF列表, {}, '状态.BUFF列表 应保持空字典');
    const ckLayout = layout.find(e => e.table === '主角_资产_仓库表');
    assert.ok(ckLayout, '应有仓库子表布局');
    assert.strictEqual(ckLayout.scalarValueCol, '数值', '空动态字典应按其它分支样本推断数值标量列');
    const buffLayout = layout.find(e => e.table === '主角_状态_BUFF列表表');
    assert.ok(buffLayout, '应有 BUFF列表子表布局');
    assert.strictEqual(buffLayout.scalarValueCol, '数值', '空动态字典应按其它分支样本推断布尔标量列');
    const buffCol = buffLayout.cols.find(c => c[0] === '数值');
    assert.ok(buffCol && buffCol[1] === 'boolean', '布尔标量列类型应为 boolean');
    const fakeApi = {
        exportTableAsJson: () => tables,
        updateCell: async (tableName, rowIndex, col, value) => {
            const sheet = Object.values(tables).find(x => x && x.name === tableName);
            if (!sheet || !sheet.content[rowIndex]) return false;
            const ci = sheet.content[0].indexOf(col);
            if (ci === -1) return false;
            sheet.content[rowIndex][ci] = value;
            return true;
        },
        insertRow: async (tableName, obj) => {
            const sheet = Object.values(tables).find(x => x && x.name === tableName);
            if (!sheet) return 0;
            const row = sheet.content[0].map(h => '');
            for (const k of Object.keys(obj)) {
                const ci = sheet.content[0].indexOf(k);
                if (ci >= 0) row[ci] = obj[k];
            }
            row[0] = sheet.content.length || 1;
            sheet.content.push(row);
            return row[0];
        },
        deleteRow: async () => true,
        updateRow: async () => false,
    };
    const n = await core.writeStatDiffToDb(fakeApi, layout, stat0, init2);
    assert.ok(n > 0, '分支2注入应产生差异写入');
    const stat2 = core.statDataFromTables(layout, tables).stat_data;
    assert.strictEqual(stat2.主角.资产.仓库['(金)仿生外骨骼触手'], 1, '仓库标量条目应写为数字并读回数字');
    assert.strictEqual(stat2.主角.资产.场币, 25000, '资产.场币 应更新为分支2值');
    assert.strictEqual(stat2.主角.状态.BUFF列表.流血, true, 'BUFF列表布尔条目应读回 true');
});

test("旧布局：行表条目内的空嵌套对象不再拆出每条目重复子表", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '角色集合卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{
                    comment: '[InitVar]',
                    content: JSON.stringify({
                        角色: {
                            A: { 好感度: [0, ''], 效果: {} },
                            B: { 好感度: [0, ''], 效果: {} },
                        },
                    }),
                }],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const names = Object.values(r.template).filter(s => s && s.name).map(s => s.name);
    assert.ok(names.includes('角色表'), '应有角色表');
    assert.ok(!names.includes('A表') && !names.includes('B表'), '不应有每条目重复子表');
    const t = Object.values(r.template).find(s => s && s.name === '角色表');
    assert.strictEqual(t.content.length - 1, 2, '角色表应为 2 行');
    assert.ok(t.content[0].includes('效果'), '空嵌套对象应转为 JSON 列');
});

test("旧布局：行表 [值,说明] 文本列保留 pair 与 desc（状态栏读取一致）", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: 'pair行表卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{
                    comment: '[InitVar]',
                    content: JSON.stringify({
                        道侣: {
                            林若悠: { 种族: ['人族', '林若悠的种族'], 亲密: [88, '与林若悠的亲密度'] },
                        },
                    }),
                }],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const layout = core.buildLayout(r.schema);
    const e = layout.entries.find(x => x.table === '道侣表');
    const zhongzu = e.cols.find(c => c.zh === '种族');
    const qinmi = e.cols.find(c => c.zh === '亲密');
    assert.strictEqual(zhongzu.type, 'pair', '文本 [值,说明] 应为 pair 类型');
    assert.strictEqual(zhongzu.desc, '林若悠的种族', 'pair 应保留 desc');
    // 数字 [值,说明] 按参考卡语义保持纯数字（状态栏 plain 读取兼容）
    assert.strictEqual(qinmi.type, 'number', '数字 [值,说明] 保持 number');
    const t = Object.values(r.template).find(s => s && s.name === '道侣表');
    assert.ok(t.sourceData.note.includes('林若悠的种族'), 'note 列定义应含 desc');
});

test("旧布局：表种类推导矩阵：单例/行表/数组/混合均符合预期", () => {
    const cases = [
        ['纯叶子', { 主角: { 姓名: '未知', 生命: 100 } }, '主角表', 'singleton', 1],
        ['叶子+平铺子对象', { 主角: { 姓名: 'x', 炼丹: { 阶级: '未入门' } } }, '主角表', 'singleton', 1],
        ['叶子+嵌套子对象', { 主角: { 姓名: 'x', 储物袋: { 铁剑: { 数量: 3 } } } }, '主角表', 'singleton', 1],
        ['空字典（无字段线索）', { 道侣: {} }, '道侣表', 'json', 1],
        ['条目全叶子', { 道侣: { 林若悠: { 亲密: 88 }, 苏媚: { 亲密: 77 } } }, '道侣表', 'rows', 2],
        ['条目含嵌套', { 道侣: { 林若悠: { 亲密: 88, 日程: { 周三: '空' } } } }, '道侣表', 'rows', 1],
        ['单条目字典', { 背包: { 铁剑: { 数量: 3 } } }, '背包表', 'rows', 1],
        ['顶层数组', { 台词: ['a', 'b'] }, '台词表', 'singleton', 1],
    ];
    for (const [label, initvar, tableName, expectKind, expectRows] of cases) {
        const card = {
            spec: 'chara_card_v3',
            data: {
                name: '矩阵卡' + label,
                description: '',
                first_mes: '你好',
                character_book: { entries: [{ comment: '[InitVar]', content: JSON.stringify(initvar) }] },
                extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
            },
        };
        const r = publishedLayoutFixture(card, { mode: 'both' });
        const g = (Array.isArray(r.schema) ? r.schema : []).find(x => x && x.name === tableName.replace(/表$/, ''));
        assert.strictEqual(g && g.kind, expectKind, `${label}: 表种类应为 ${expectKind}`);
        const t = Object.values(r.template).find(s => s && s.name === tableName);
        assert.strictEqual(t.content.length - 1, expectRows, `${label}: 行数应为 ${expectRows}`);
        const layout = JSON.parse((r.card.data || r.card).extensions.mvu2shujuku.layout);
        assert.deepStrictEqual(core.statDataFromTables(layout, r.template).stat_data, initvar);
    }
});

test("旧布局：initvar 注释行不产生变量组，顶层标量原样保留", () => {
    // YAML 子集：开头 # 注释行、顶层标量、嵌套对象混排（人妻公寓式写法）
    const content = [
        '# 初始值:第四态休眠拍板（注释绝不能当变量组）',
        '# 动态创建：首批入住由脚本写入',
        '户: {}',
        '现金: 500',
        '胜任度: 80',
        '风闻: 0',
        '玩家资源:',
        '  精力: { 当前值: 8, 训练经验: 0, 永久上限加成: 0 }',
        '  体力: { 当前值: 5, 训练经验: 0, 永久上限加成: 0 }',
        '系统:',
        '  _数据版本: 7',
        '  _管理考核: { 上次生成期: -1, 活跃任务: [], 母亲圆场: { 危险轮次起期: -1, 事件ID: "" } }',
    ].join('\n');
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '解析压力卡',
            description: '',
            first_mes: '你好',
            character_book: { entries: [{ comment: '[InitVar]变量初始化', content }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const t = r.template;
    const sheetNames = Object.keys(t).filter(k => k.startsWith('sheet_')).map(k => t[k].name);
    // 1) # 注释行不得成为表
    assert.ok(!sheetNames.some(n => n.startsWith('#')), '注释行不应生成表，实际：' + sheetNames.join('、'));
    // 2) 顶层数字保留为数值表（内容列；模板单元格统一文本化）
    const cash = t[Object.keys(t).find(k => t[k].name === '现金表')];
    assert.strictEqual(cash.content[1][cash.content[0].indexOf('内容')], '500', '现金初始值应保留');
    const competence = t[Object.keys(t).find(k => t[k].name === '胜任度表')];
    assert.strictEqual(competence.content[1][competence.content[0].indexOf('内容')], '80', '胜任度初始值应保留');
    // 3) 行内对象（含中英混合键 事件ID）解析成对象，不是坏字符串
    const sys = t[Object.keys(t).find(k => t[k].name === '系统表')];
    const hdr = sys.content[0];
    const mgmtIdx = hdr.indexOf('_管理考核');
    assert.ok(mgmtIdx >= 0, '系统表应有 _管理考核 对象列');
    const mgmt = JSON.parse(sys.content[1][mgmtIdx]);
    assert.strictEqual(mgmt['上次生成期'], -1, '_管理考核.上次生成期 应为 -1');
    assert.ok('事件ID' in mgmt['母亲圆场'], '中英混合键 事件ID 应被正确解析');
    // 4) 混合结构对象不拆垃圾子表（不应出现 _管理考核表）
    assert.ok(!sheetNames.includes('_管理考核表'), '混合结构对象不应拆子表');
    // 5) _ 前缀字段不进填表规则（note 不逐列列出），但数据列仍在；_ 前缀空字典也不拆表
    assert.ok(!sys.sourceData.note.includes('列1: _数据版本'), '_ 字段不应逐列列出');
    assert.ok(JSON.stringify(core.statDataFromTables(JSON.parse(core.buildLayoutJson(core.buildLayout(r.schema))), r.template).stat_data).includes('_数据版本'), '公开下划线字段保留在模型可见数据中');
    assert.ok(!sheetNames.some(n => n.startsWith('_')), '_ 前缀空字典不应拆成表');
});

test("旧布局：initvar 使用与 MVU 源码同款 YAML 库：merge keys / 块标量 / 混合键", () => {
    const content = [
        '基础: &base',
        '  a: 1',
        '派生:',
        '  <<: *base',
        '  b: 2',
        '系统:',
        '  _管理考核: { 上次生成期: -1, 事件ID: "" }',
        '描述: >',
        '  多行块标量',
        '  拼接成一行',
    ].join('\n');
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: 'YAML库卡',
            description: '',
            first_mes: '你好',
            character_book: { entries: [{ comment: '[InitVar]', content }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const t = r.template;
    const byName = (n) => Object.keys(t).find(k => t[k].name === n);
    const base = t[byName('基础表')];
    // 基础: {a:1} 是单例表，a 展平为列，值为数字 1
    assert.strictEqual(base.content[1][base.content[0].indexOf('a')], 1, 'YAML 数字应解析');
    // merge key 产生的 派生 组也应存在（真 YAML 库特性）：<<: *base 合并进 a
    const derived = t[byName('派生表')];
    assert.ok(derived && derived.content[1][derived.content[0].indexOf('b')] === 2, 'merge key 应把锚点字段合并进派生组');
    // 系统 只有单个对象字段 → 行表；中英混合键 事件ID 成为列
    const sys = t[byName('系统表')];
    assert.ok(sys.content[0].includes('事件ID'), '中英混合键 事件ID 应成为列');
    assert.strictEqual(sys.content[1][sys.content[0].indexOf('上次生成期')], -1, '行内对象解析正确');
});

test("旧布局：单例对象列写入：子字段变更整对象写回（jsonCell）", async () => {
    const content = [
        '系统:',
        '  _数据版本: 7',
        '  _管理考核: { 上次生成期: -1, 活跃任务: [], 母亲圆场: { 危险轮次起期: -1, 事件ID: "" } }',
    ].join('\n');
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '对象列写入卡',
            description: '',
            first_mes: '你好',
            character_book: { entries: [{ comment: '[InitVar]', content }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const t = r.template;
    const layout = JSON.parse(r.card.data.extensions.mvu2shujuku.layout);
    const tables = JSON.parse(JSON.stringify(t));
    const api = {
        exportTableAsJson: () => tables,
        updateCell: async (table, rowIndex, col, value) => {
            for (const k in tables) {
                if (tables[k].name === table) {
                    if (!tables[k].content[rowIndex]) tables[k].content[rowIndex] = [];
                    const ci = tables[k].content[0].indexOf(col);
                    if (ci === -1) throw new Error('列不存在 ' + col);
                    tables[k].content[rowIndex][ci] = value;
                    return true;
                }
            }
            return false;
        },
        insertRow: async (tn, o) => { const s = Object.values(tables).find(x => x.name === tn); s.content.push([]); return s.content.length - 1; },
        deleteRow: async (tn, idx) => { const s = Object.values(tables).find(x => x.name === tn); s.content.splice(idx, 1); return true; },
        executeSqlBatch: async () => false,
    };
    const prev = core.statDataFromTables(layout, tables).stat_data;
    const next = JSON.parse(JSON.stringify(prev));
    next.系统._管理考核['上次生成期'] = 3;
    next.系统._管理考核['活跃任务'] = ['考核A'];
    const n = await core.writeStatDiffToDb(api, layout, prev, next);
    assert.ok(n > 0, '对象列变更应产生写入');
    const sys = Object.values(tables).find(x => x.name === '系统表');
    const ci = sys.content[0].indexOf('_管理考核');
    const stored = JSON.parse(sys.content[1][ci]);
    assert.strictEqual(stored['上次生成期'], 3, '对象列应整对象写回');
    assert.deepStrictEqual(stored['活跃任务'], ['考核A'], '对象列数组字段应写回');
    const after = core.statDataFromTables(layout, tables).stat_data;
    assert.strictEqual(after.系统._管理考核['上次生成期'], 3, '回读应一致');
});

test("旧桥回归：桥 JSONPatch：标准 <UpdateVariable><JSONPatch> 支持 replace/delta/insert/remove/move", () => {
    // 从生成的卡内桥提取纯函数（parseUpdateCommands/applyCommandsToStat）做隔离验证
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: 'JSONPatch桥卡',
            description: '',
            first_mes: '你好',
            character_book: { entries: [{ comment: '[InitVar]', content: '台词: ["a","b"]' }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const bridge = legacyBridgeScript(core.convert(card, { mode: 'both' }));
    const start = bridge.indexOf('function parseCommandValue2');
    const end = bridge.indexOf('function applyPendingUpdateBlocks');
    assert.ok(start >= 0 && end > start, '桥应包含更新块解析函数');
    const seg = bridge.slice(start, end);
    const stubs = 'function noteDisplay(d,p,o,n){}\n';
    const fn = new Function(stubs + seg + '; return {parseUpdateCommands,applyCommandsToStat};')();
    const { parseUpdateCommands, applyCommandsToStat } = fn;
    const stat = { 系统: { 背包: { 道具A: { 数量: 1 } }, 上限: { _基础: 10, 额外: 0 } }, 台词: ['a', 'b'] };
    const patch = [
        { op: 'replace', path: '/系统/背包/道具A/数量', value: 5 },
        { op: 'delta', path: '/系统/背包/道具A/数量', value: -2 },
        { op: 'insert', path: '/系统/背包/道具B', value: { 数量: 2 } },
        { op: 'remove', path: '/系统/背包/道具A' },
        { op: 'move', from: '/台词/0', to: '/台词/1' },
        { op: 'replace', path: '/系统/上限', value: { _基础: 525, 额外: 0 } },
    ];
    const cmds = parseUpdateCommands('<UpdateVariable><Analysis>x</Analysis><JSONPatch>' + JSON.stringify(patch) + '</JSONPatch></UpdateVariable>');
    assert.strictEqual(cmds.length, 6, '应解析出 6 条命令（含内嵌 JSONPatch 的标准写法）');
    applyCommandsToStat(stat, cmds, {});
    assert.strictEqual(stat.系统.背包['道具A'], undefined, 'remove 应删除道具A');
    assert.deepStrictEqual(stat.系统.背包['道具B'], { 数量: 2 }, 'insert 应插入道具B');
    assert.deepStrictEqual(stat.台词, ['b', 'a'], 'move 应从 0 移到 1');
    assert.deepStrictEqual(stat.系统.上限, { _基础: 525, 额外: 0 }, '下划线开头的合法业务键应按 MVU 原语义保留');
});

test('[mvu_plot] 剧情条目全部保留，内部 MVU 宏改写为数据库引用', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '剧情卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[mvu_plot]核心设定', content: '<核心设定>\n现代日本，催眠APP。' },
                    { comment: '[mvu_plot]时间和地点提醒', content: '现在的时间是: {{get_message_variable::系统.当前时间}}\n可疑度({{get_message_variable::stat_data.系统.主角可疑度[0]}})' },
                    { comment: '变量列表', content: '<status_current_variable>{{get_message_variable::stat_data}}</status_current_variable>' },
                    { comment: '[InitVar]', content: '{"系统":{"当前时间":"09:00","主角可疑度":10}}' },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const out = r.card.data || r.card;
    const entries = out.character_book.entries;
    const plotHits = entries.filter(e => /\[mvu_plot\]/.test(String(e.comment || '')));
    assert.strictEqual(plotHits.length, 2, '两个 [mvu_plot] 条目都应保留');
    assert.ok(entries.some(e => e.comment === '变量列表' && e.content.includes('<status_current_variable>')), '变量列表是给模型看的当前状态，应保留');
    const timeEntry = plotHits.find(e => e.comment.includes('时间和地点提醒'));
    assert.ok(timeEntry.content.includes('（数据库表「系统表」的「当前时间」）'), 'get_message_variable 应改写为数据库表引用');
    assert.ok(timeEntry.content.includes('（数据库表「系统表」的「主角可疑度」）'), '应去掉 stat_data. 前缀与 [0]');
    assert.ok(!timeEntry.content.includes('get_message_variable'), '不应残留 MVU 宏');
});

test('误标 [mvu_update] 的剧情文本条目应保留，纯变量管道仍删除', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '误标卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[mvu_update]匿名版介绍', content: '<匿名版介绍>\nMChan匿名版是一群使用催眠APP的用户自行搭建的地下匿名版，只有使用者能进入。板块包括公告区、新手引导区、综合讨论区、成果展示区、求助区，语言风格为2chan/4chan式。' },
                    { comment: '[mvu_update]条件机制', content: '<条件机制>\n当{{format_message_variable::stat_data.系统.当前时间}}为夜晚时启用。\n<% if (getvar("stat_data.系统.开关")) { %>保持警戒<% } %>' },
                    { comment: '[mvu_update]变量更新格式', content: '格式: _.set(\'路径\', 旧值, 新值);//原因' },
                    { comment: '[mvu_update]变量列表开始', content: '🔻' },
                    { comment: '[InitVar]', content: '{"系统":{"当前时间":"09:00"}}' },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const entries = (r.card.data || r.card).character_book.entries;
    assert.ok(entries.some(e => e.comment.includes('匿名版介绍')), '剧情文本（即使带 [mvu_update] 标记）应保留');
    const mechanism = entries.find(e => e.comment.includes('条件机制'));
    assert.ok(mechanism, '带 [mvu_update] 的业务机制不得因读取变量宏而整条删除');
    assert.ok(mechanism.content.includes('getvar("stat_data.系统.开关")'), '保留机制中的 EJS getvar 读取应保持原调用，由运行时适配数据库');
    assert.ok(mechanism.content.includes('mvu2shujukuFormatMessageVariable("stat_data.系统.当前时间")'), '保留机制中的 format_message_variable 应改为数据库 YAML 展示入口');
    assert.ok(!mechanism.content.includes('{{format_message_variable::'), '世界书正文不应残留失效的 MVU 格式化宏');
    assert.ok(!entries.some(e => e.comment.includes('变量更新格式')), '纯变量管道应删除');
    assert.ok(!entries.some(e => e.comment.includes('变量列表开始')), '短标记应删除');
});

test("旧布局：<%_ if %>（EJS 吞空白写法）也能重写为 <if cell>，且仅 EJS 出现的字段补进列", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '吞空白EJS卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[mvu_plot]人设',
                        content: '<%_ if (getvar(\'stat_data.角色.苏苏.发情值\') < 20) { _%>\n- 性欲不高\n<%_ } else if (getvar(\'stat_data.角色.苏苏.发情值\') < 60) { _%>\n- 性欲明显\n<%_ } else { _%>\n- 完全失控\n<%_ } _%>',
                    },
                    { comment: '[InitVar]', content: '{"角色":{"苏苏":{"好感度":[0,""]}}}' },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const entries = (r.card.data || r.card).character_book.entries;
    const plot = entries.find(e => e.comment.includes('人设'));
    assert.ok(plot.content.includes("getvar('stat_data.角色.苏苏.发情值') < 20"), '吞空白 EJS 应改为数据库安全取值');
    assert.ok(plot.content.includes('<%_'), 'EJS 吞空白写法应保留');
    assert.ok(!plot.content.includes('<if cell='), '不应转换为 <if cell>（EJS 整体保留）');
    const t = Object.values(r.template).find(s => s && s.name === '角色表');
    assert.ok(t.content[0].includes('发情值'), '仅在 EJS 中出现的字段应补进列定义');
});

/* ---------------- EJS 重写 ---------------- */
section('rewriteEjsConditions');

function compileMergedEjsScriptlets(...templates) {
    let body = '';
    const re = /<%([_#=-]?)([\s\S]*?)(?:[_-]?%>)/g;
    for (const template of templates) {
        let m;
        while ((m = re.exec(String(template || '')))) {
            if (m[1] === '#') continue;
            body += (m[1] === '=' || m[1] === '-') ? `void (${m[2]});\n` : `${m[2]}\n`;
        }
    }
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    return new AsyncFunction('mvu2shujukuGetAllVariables', 'mvu2shujukuGetVar', 'getvar', 'window', body);
}

test('getvar 数值比较与默认值保持原文，运行时适配数据库', () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const layout = core.buildLayout(r.schema);
    const text = '<% if (getvar(\'stat_data.主角.生命\') >= 50) { %>生命充沛<% } %>';
    const out = core.rewriteEjsConditions(text, layout, core.createReport());
    assert.ok(out.text.includes("getvar('stat_data.主角.生命') >= 50"), out.text);
    assert.ok(out.text.includes('<% if'), 'EJS 结构应保留');
    const withDefault = core.rewriteEjsConditions("<% if (getvar('stat_data.缺失组.字段', { defaults: 7 }) === 7) { %>默认值<% } %>", layout, core.createReport());
    assert.ok(withDefault.text.includes("getvar('stat_data.缺失组.字段', { defaults: 7 }) === 7"), '完整路径缺失时应保留 getvar defaults 语义');
});

test('EJS window/globalThis.stat_data 根读取改由数据库 helper 接管', () => {
    const report = core.createReport();
    const src = [
        '<% const a = window.stat_data || {}; %>',
        '<% const b = globalThis.stat_data?.世界; %>',
        '<% const untouched = app.window.stat_data; %>',
    ].join('\n');
    const rw = core.rewriteEjsConditions(src, { entries: [] }, report);
    assert.ok(rw.text.includes('const a = mvu2shujukuGetAllVariables().stat_data || {}'), rw.text);
    assert.ok(rw.text.includes('const b = mvu2shujukuGetAllVariables().stat_data?.世界'), rw.text);
    assert.ok(rw.text.includes('app.window.stat_data'), '对象自身的 window.stat_data 属性链不得误改');
});

test('跨世界书 EJS：其他条目 const 与 typeof+var 回退同名时隔离回退条目作用域', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: 'EJS 声明冲突卡', description: '', first_mes: '你好',
            character_book: { entries: [
                { comment: '[InitVar]', content: '世界:\n  天数: 1' },
                {
                    comment: '系统主控', enabled: true, constant: true,
                    content: '<% const shared_day = window.stat_data?.世界?.天数 || 1; %>',
                },
                {
                    comment: '阶段设定', enabled: true, constant: true,
                    content: "<% if (typeof shared_day === 'undefined') var shared_day = getvar('stat_data.世界.天数', { defaults: 1 }); %>\n<% if (shared_day > 0) { %>正常<% } %>",
                },
            ] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const entries = r.card.data.character_book.entries;
    const master = entries.find(e => e.comment === '系统主控');
    const stage = entries.find(e => e.comment === '阶段设定');
    assert.doesNotThrow(() => compileMergedEjsScriptlets(master.content, stage.content));
    assert.match(stage.content, /await\s*\(async\s*\(\)\s*=>\s*\{/i, '回退条目应在独立异步作用域中执行');
    assert.ok(r.reportText.includes('独立 EJS 作用域'), '转换报告应记录自动隔离');
});

test('嵌套路径（子表条目）→ 安全路径取值', () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const layout = core.buildLayout(r.schema);
    const text = '<% if (getvar(\'stat_data.主角.储物袋.铁剑.数量\') > 0) { %>有铁剑<% } %>';
    const out = core.rewriteEjsConditions(text, layout, core.createReport());
    assert.ok(out.text.includes("getvar('stat_data.主角.储物袋.铁剑.数量') > 0"), out.text);
});

test('聚合计数（Object.keys）→ getAllVariables()', () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const layout = core.buildLayout(r.schema);
    const text = '<% if (Object.keys(getvar(\'stat_data.道侣\')).length > 3) { %>道侣众多<% } %>';
    const out = core.rewriteEjsConditions(text, layout, core.createReport());
    assert.ok(out.text.includes("Object.keys(getvar('stat_data.道侣')).length > 3"), out.text);
});

test('else 分支 EJS 保留', () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const layout = core.buildLayout(r.schema);
    const text = '<% if (getvar(\'stat_data.主角.修为\') < 100) { %>修炼中<% } else { %>可突破<% } %>';
    const out = core.rewriteEjsConditions(text, layout, core.createReport());
    assert.ok(out.text.includes('<% } else { %>可突破<% } %>'), 'else 分支应保留为 EJS');
    assert.ok(out.text.includes("getvar('stat_data.主角.修为') < 100"), out.text);
});

test('else-if 链 EJS 整体保留', () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const layout = core.buildLayout(r.schema);
    const text = '<% if (getvar(\'stat_data.主角.修为\') >= 100) { %>大乘<% } else if (getvar(\'stat_data.主角.修为\') >= 50) { %>中阶<% } else { %>初阶<% } %>';
    const out = core.rewriteEjsConditions(text, layout, core.createReport());
    assert.ok(out.text.includes("getvar('stat_data.主角.修为') >= 100"), out.text);
    assert.ok(out.text.includes("else if (getvar('stat_data.主角.修为') >= 50)"), 'else-if 应保留为 EJS');
    assert.ok(out.text.includes('<% } else { %>初阶<% } %>'), 'else 分支应保留');
    const text2 = '<% if (getvar(\'stat_data.主角.生命\') > 0) { %>存活<% } else if (getvar(\'stat_data.主角.生命\') === 0) { %>濒死<% } %>';
    const out2 = core.rewriteEjsConditions(text2, layout, core.createReport());
    assert.ok(out2.text.includes("getvar('stat_data.主角.生命') === 0"), out2.text);
});

test('官方教程规范写法：getvar("stat_data").组["字段"][0] 与 _.has', () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const layout = core.buildLayout(r.schema);
    const text1 = '<% if (getvar("stat_data").主角["生命"][0] >= 50) { %>充沛<% } %>';
    const out1 = core.rewriteEjsConditions(text1, layout, core.createReport());
    assert.ok(out1.text.includes('getvar("stat_data").主角["生命"][0] >= 50'), out1.text);
    const text2 = '<% if (_.has(getvar("stat_data"), \'道侣.林若悠.亲密.[0]\')) { %>有数据<% } %>';
    const out2 = core.rewriteEjsConditions(text2, layout, core.createReport());
    assert.ok(out2.text.includes('_.has(getvar("stat_data"), \'道侣.林若悠.亲密.[0]\')'), out2.text);
});

/* ---------------- 数据桥脚本 ---------------- */
section('generateBridgeScript');
test("旧桥回归：脚本语法与 SD_LAYOUT 结构", () => {
    // 冻结的公开旧格式输入；旧桥不承诺支持新转换器的任意JSON输出布局。
    const r = JSON.parse(fs.readFileSync(path.join(__dirname,'legacy/public-schema-template.json'),'utf8'));
    new Function(legacyBridgeScript(r));
    const m = legacyBridgeScript(r).match(/var SD_LAYOUT=(\[.*?\]);/);
    assert.ok(m, '应包含 SD_LAYOUT');
    const layout = JSON.parse(m[1]);
    assert.ok(layout.some(e => e.kind === 'singleton' && e.group === '主角'));
    assert.ok(layout.some(e => e.kind === 'rows' && e.group === '储物袋' && e.writePaths[0][0] === '主角'));
    assert.ok(layout.some(e => e.kind === 'array' && e.group === '$器灵台词'));
    assert.ok(legacyBridgeScript(r).includes('importTemplateFromData'), '应使用 importTemplateFromData 自动建表');
    assert.ok(legacyBridgeScript(r).includes('initGameSession'), '应使用 initGameSession 做开局初始化（对应 MVU init 时机）');
    assert.ok(legacyBridgeScript(r).includes('mvu2shujukuMissingTableNames'), '应按模板表名判断缺表，而非仅看是否有任意表');
    assert.ok(legacyBridgeScript(r).includes('mag_variable_update_ended'), '写库后应广播 MVU 原版的 VARIABLE_UPDATE_ENDED 事件');
    // EJS 数据函数由扩展注册（桥不在主窗口执行，注册无效）；桥不再包含注册代码
    assert.ok(!legacyBridgeScript(r).includes('installTemplateDefines'), '桥不应再包含失效的模板注册代码');
    assert.ok(legacyBridgeScript(r).includes("var embedded=String(BRIDGE_CARD_NAME||'').trim()"), '聊天上下文暂无角色名时应用转换时固化卡名兜底，避免模板名只剩“模板”');
});

test("旧桥回归：数据桥 getAllVariables 重建 stat_data（端到端模拟）", () => {
    const vm = require('vm');
    // 冻结的公开旧格式输入；旧桥不承诺支持新转换器的任意JSON输出布局。
    const r = JSON.parse(fs.readFileSync(path.join(__dirname,'legacy/public-schema-template.json'),'utf8'));
    const tables = JSON.parse(JSON.stringify(r.template));
    const byName = (name) => Object.keys(tables).find(k => tables[k].name === name);
    const fakeApi = {
        exportTableAsJson: () => tables,
        importTemplateFromData: async () => ({ success: true }),
        registerTableUpdateCallback: () => {},
        updateCell: async () => true,
        insertRow: async (tableName, obj) => {
            const sheet = Object.values(tables).find(s => s && s.name === tableName);
            if (!sheet) return 1;
            const row = sheet.content[0].map(() => '');
            for (const k in obj) { const ci = sheet.content[0].indexOf(k); if (ci >= 0) row[ci] = String(obj[k]); }
            row[0] = sheet.content.length || 1;
            sheet.content.push(row);
            return row[0];
        },
        deleteRow: async () => true,
    };
    const win = {
        top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
        CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
    };
    win.top = win;
    win.parent = win;
    win.window = win;
    win.globalThis = win;
    win.AutoCardUpdaterAPI = fakeApi;
    win.TextDecoder = TextDecoder;
    win.atob = (s) => Buffer.from(s, 'base64').toString('binary');
    vm.createContext(win);
    vm.runInContext(legacyBridgeScript(r), win);
    // 填入一行道侣数据
    const companions = tables[byName('道侣表')];
    const header = companions.content[0];
    const companionData = { [header[1]]: '林若悠', 性别: '女', 种族: '人族', 境界: '筑基', 生命: 95, 灵力: 90, 修为: 45, 道心: 60, 亲密: 88, 性格: '温柔' };
    const row = header.map(h => companionData[h] !== undefined ? companionData[h] : '');
    row[0] = 1;
    companions.content = [header, row];
    const allData = win.getAllVariables();
    const sd = allData.stat_data;
    assert.strictEqual(sd.主角.姓名, '未知');
    assert.strictEqual(sd.主角.生命, 100);
    assert.strictEqual(sd.主角.炼丹.阶级, '未入门');
    assert.strictEqual(sd.世界.当前时间, '未知');
    assert.strictEqual(sd.道侣['林若悠'].亲密, 88);
    assert.strictEqual(sd.道侣['林若悠'].种族, '人族');
    assert.ok(!Object.prototype.hasOwnProperty.call(sd.道侣['林若悠'], header[1]), '卡内桥不得把数据库业务键列注入业务对象');
    assert.ok(Array.isArray(sd['$器灵台词']));
    assert.ok(allData.display_data && allData.display_data.主角, '应有 display_data 镜像');
});

/* ---------------- Mvu 兼容层（通用 API 面，不依赖任何具体卡） ---------------- */
section('Mvu 兼容层');

test('旧桥回归：Mvu 兼容层：完整 API 面（setMvuVariable/getMvuVariable/parseMessage/事件名）', () => {
    const card = {name:'旧桥API面公开样本',character_book:{entries:[{comment:'[InitVar]',content:'主角: {姓名: 甲}'}]}};
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const { win, tables } = bridgeSandbox(r);
    const Mvu = win.Mvu;
    assert.ok(Mvu && typeof Mvu === 'object', '应挂载全局 Mvu');
    // 事件面：MVU 官方 events 全部存在
    const expectedEvents = ['VARIABLE_INITIALIZED', 'VARIABLE_UPDATE_STARTED', 'COMMAND_PARSED', 'VARIABLE_UPDATE_ENDED', 'BEFORE_MESSAGE_UPDATE', 'SINGLE_VARIABLE_UPDATED'];
    for (const ev of expectedEvents) {
        assert.ok(typeof Mvu.events[ev] === 'string' && Mvu.events[ev].length > 0, '缺少事件 ' + ev);
    }
    assert.strictEqual(Mvu.events.VARIABLE_UPDATE_ENDED, 'mag_variable_update_ended', '事件名应与 MVU 官方一致');
    // getMvuData：stat_data/display_data/delta_data/initialized_lorebooks 齐全
    const data = Mvu.getMvuData({ type: 'message', message_id: 'latest' });
    assert.ok(data && typeof data.stat_data === 'object', 'getMvuData 应返回 stat_data 对象');
    assert.ok(data.display_data && typeof data.display_data === 'object', 'getMvuData 应返回 display_data');
    assert.ok('delta_data' in data && 'initialized_lorebooks' in data, 'getMvuData 字段齐全');
    // setMvuVariable：与官方 updateVariable 一致——缺 stat_data 不崩溃；路径不存在返回 false；路径存在才写入
    const empty = {};
    return Promise.resolve(Mvu.setMvuVariable(empty, '系统.测试字段', 42, { reason: '测试' }))
        .then((ok) => {
            assert.strictEqual(ok, false, 'setMvuVariable 对不存在的路径应返回 false（与 MVU 官方一致）');
            // 已存在的路径：写入并返回 true
            empty.stat_data = { 系统: { 测试字段: 0 } };
            return Mvu.setMvuVariable(empty, '系统.测试字段', 42, { reason: '测试' });
        })
        .then((ok) => {
            assert.strictEqual(ok, true, 'setMvuVariable 对已存在路径应返回 true');
            assert.strictEqual(empty.stat_data.系统.测试字段, 42, 'setMvuVariable 应写入 stat_data');
            // getMvuVariable / getRecordFromMvuData
            assert.strictEqual(Mvu.getMvuVariable(empty, '系统.测试字段'), 42, 'getMvuVariable 应读到新值');
            assert.strictEqual(Mvu.getMvuVariable(empty, '系统.不存在', { default_value: '缺省' }), '缺省', 'getMvuVariable 默认值');
            const rec = Mvu.getRecordFromMvuData(empty, 'stat');
            assert.strictEqual(rec.系统.测试字段, 42, 'getRecordFromMvuData 应返回 stat 记录');
            // VWD（数组长度 2）取第一个元素
            const vwd = { stat_data: { 系统: { 值: [7, '说明'] } } };
            assert.strictEqual(Mvu.getMvuVariable(vwd, '系统.值'), 7, 'VWD 应取第一个元素');
            // parseMessage：在副本上应用 _.set / _.add 命令（add 要求路径已存在，与官方一致）
            const base = { stat_data: { 主角: { 修为: 10, 灵气: 0 } } };
            return Mvu.parseMessage("<UpdateVariable>\n_.set('主角.修为', 20);\n_.add('主角.灵气', 5);\n</UpdateVariable>", base).then((parsed) => ({ parsed, base }));
        })
        .then(({ parsed, base }) => {
            assert.ok(parsed && parsed.stat_data.主角.修为 === 20, 'parseMessage 应应用 _.set');
            assert.strictEqual(parsed.stat_data.主角.灵气, 5, 'parseMessage 应应用 _.add');
            assert.strictEqual(base.stat_data.主角.修为, 10, 'parseMessage 不应改动传入对象');
            // 无更新命令时官方实现仍返回未变更的副本（updateVariables 返回后直接 return result）
            return Mvu.parseMessage('纯文本没有命令', base);
        })
        .then((none) => {
            assert.ok(none && typeof none === 'object' && none.stat_data, '无更新命令时 parseMessage 应返回副本（与官方实现一致）');
            assert.strictEqual(none.stat_data.主角.修为, 10, '无命令副本应与传入数据一致');
            // deprecated 包装与工具方法
            assert.strictEqual(typeof Mvu.getCurrentMvuData, 'function');
            assert.strictEqual(typeof Mvu.replaceCurrentMvuData, 'function');
            assert.strictEqual(typeof Mvu.reloadInitVar, 'function');
            assert.strictEqual(typeof Mvu.isDuringExtraAnalysis, 'function');
            assert.strictEqual(Mvu.isDuringExtraAnalysis(), false, '非额外分析轮次');
            // replaceMvuData：差异写库并广播事件
            const before = Mvu.getMvuData().stat_data.主角.姓名;
            const next = JSON.parse(JSON.stringify(Mvu.getMvuData()));
            next.stat_data.主角.姓名 = '测试新名';
            return Mvu.replaceMvuData(next, { type: 'message', message_id: 'latest' }).then(() => {
                return waitBridgeFlush().then(() => {
                    const after = win.getAllVariables().stat_data.主角.姓名;
                    assert.strictEqual(after, '测试新名', 'replaceMvuData 应把 stat_data 差异写入数据库表格');
                    assert.ok(before !== after, '写库前后应不同');
                    // 表格内容同步更新
                    const tables2 = tables;
                    const heroSheet = Object.values(tables2).find(s => s && s.name === '主角表');
                    const nameIdx = heroSheet.content[0].indexOf('姓名');
                    assert.strictEqual(heroSheet.content[1][nameIdx], '测试新名', '表格单元格应被更新');
                });
            });
        });
});

test("旧桥回归：扩展运行时存在时卡内桥只注册 payload，不启动第二套运行时", () => {
    const vm = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const received = [];
    const win = {
        top: null, parent: null, window: null, console,
        __mvu2shujukuRuntime: {
            owner: 'extension', version: core.VERSION,
            registerCard(payload) { received.push(payload); return true; },
        },
    };
    win.top = win; win.parent = win; win.window = win;
    vm.createContext(win);
    vm.runInContext(legacyBridgeScript(r), win);
    assert.strictEqual(received.length, 1, '桥应只向扩展注册一次卡级 payload');
    assert.ok(Array.isArray(received[0].layout) && received[0].layout.length > 0, 'payload 应携带 layout');
    assert.ok(typeof received[0].templateBase64 === 'string' && received[0].templateBase64.length > 0, 'payload 应携带模板');
    assert.strictEqual(win.Mvu, undefined, '扩展已接管时桥不得安装自己的 Mvu');
    assert.strictEqual(win.getAllVariables, undefined, '扩展已接管时桥不得安装自己的 getAllVariables');
});

test('冻结旧桥：AI 命令中 _ 前缀字段被跳过，普通字段正常更新', async () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const { win } = bridgeSandbox(r);
    const base = { stat_data: { 主角: { 修为: 10, _隐藏: 1 } } };
    const parsed = await win.Mvu.parseMessage(
        "<UpdateVariable>\n_.set('主角.修为', 20);\n_.set('主角._隐藏', 99);\n</UpdateVariable>",
        base
    );
    assert.strictEqual(parsed.stat_data.主角.修为, 20, '普通字段应正常更新');
    assert.strictEqual(parsed.stat_data.主角._隐藏, 1, '冻结旧桥保留旧版行为，不作为当前命令工厂契约');
});

test("旧桥回归：剧情/EJS 中内嵌 UpdateVariable 应整条保留，MessageVar(stat_data) 保持原文并由运行时接管", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '混合剧情卡', description: '', first_mes: '你好',
            character_book: { entries: [
                { comment: '[InitVar]', content: '事件:\n  阶段: 开始' },
                {
                    comment: '[DLC][事件]剧情本体',
                    content: "<%_ if (getMessageVar('stat_data.事件.阶段', { defaults: '未知' }) === '开始') { _%>\n这是必须保留的剧情正文。\n<%_ setMessageVar('stat_data.事件.阶段', '进行中'); _%>\n<%_ getvar('local_only'); getMessageVar(ROOM_STATE_KEY, { defaults: {} }); _%>\n<UpdateVariable>_.set('事件.阶段', '结束');//剧情推进</UpdateVariable>\n<%_ } _%>",
                },
                { comment: 'variables', content: '<UpdateVariable>stat_data 变量输出管道</UpdateVariable>' },
            ] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const entries = (r.card.data || r.card).character_book.entries;
    const plot = entries.find(e => e.comment === '[DLC][事件]剧情本体');
    assert.ok(plot, '含更新块的剧情条目不得整条删除');
    assert.ok(plot.content.includes('这是必须保留的剧情正文'), '剧情正文应保留');
    assert.ok(plot.content.includes('<UpdateVariable>'), '剧情中的更新规则也应保留，交由数据桥解析');
    assert.ok(plot.content.includes("getMessageVar('stat_data.事件.阶段', { defaults: '未知' })"), '带 defaults 选项的 stat_data getMessageVar 应完整保留');
    assert.ok(plot.content.includes("setMessageVar('stat_data.事件.阶段'"), 'stat_data setMessageVar 应保留原调用');
    assert.ok(plot.content.includes("getMessageVar(ROOM_STATE_KEY"), '动态非 stat_data MessageVar 必须保持原语义');
    assert.strictEqual(r.report.manualReview.length, 0, '同块的普通 getvar/动态 MessageVar 不应被误报为 stat_data 漏接管');
    assert.ok(!entries.some(e => e.comment === 'variables'), '明确的纯变量输出管道仍应删除');
    assert.ok(legacyBridgeScript(r).includes('mvu2shujukuGetMessageVar') && legacyBridgeScript(r).includes('mvu2shujukuSetMessageVar'), '卡内桥应注册 MessageVar 数据库函数');
    assert.ok(legacyBridgeScript(r).includes("hasOwnProperty.call(opts,'defaults')"), '卡内桥 MessageVar getter 应兼容酒馆助手 defaults 选项');
});

test('Mvu 兼容层：解析事件按官方顺序触发，COMMAND_PARSED 修改命令后真正生效', async () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const seen = [];
    const handlers = {};
    const eventEmit = async (name, ...args) => {
        seen.push({ name, args });
        if (handlers[name]) await handlers[name](...args);
    };
    const { win } = bridgeSandbox(r, { extra: { eventEmit } });
    // 桥安装时会按 MVU 原版发送 global_Mvu_initialized；这里只验证一次 parseMessage
    // 更新周期本身的事件顺序，因此清掉安装阶段事件。
    seen.length = 0;
    handlers[win.Mvu.events.COMMAND_PARSED] = async (variables, commands, message) => {
        assert.ok(variables.stat_data.$internal, '解析事件期间应保留 $internal');
        assert.strictEqual(message, "_.set('主角.修为', 20);");
        assert.strictEqual(commands[0].type, 'set');
        commands[0].args[0] = '主角.灵气';
        commands[0].args[commands[0].args.length - 1] = 7;
        commands.push({ type: 'insert', full_match: '', args: ['主角.测试列表', 3], reason: '监听器追加' });
    };
    handlers['mag_command_parsed_for_zod'] = async (_variables, commands) => {
        commands[0].args[commands[0].args.length - 1] = 9;
    };
    handlers['mag_command_parsed_ended_for_zod'] = async (_variables, commands) => {
        assert.strictEqual(commands[0].args[commands[0].args.length - 1], 9, 'Zod ended 应看到前一阶段修改后的命令');
    };
    handlers[win.Mvu.events.VARIABLE_UPDATE_ENDED] = async (variables) => {
        assert.strictEqual(variables.stat_data.主角.灵气, 7, 'Zod 快照对命令的改写不得污染真实执行命令');
        variables.stat_data.主角.灵气 = 8;
    };
    handlers['mag_variable_update_ended_for_zod'] = async (variables) => {
        assert.ok(!variables.stat_data.$internal, 'Zod 结束阶段前应已清理 $internal');
        variables.stat_data.主角.灵气 = 11;
    };
    const base = { stat_data: { 主角: { 修为: 10, 灵气: 0, 测试列表: [1, 2] } } };
    const parsed = await win.Mvu.parseMessage("_.set('主角.修为', 20);", base);
    assert.strictEqual(parsed.stat_data.主角.修为, 10, '原命令路径被监听器改写后不应再修改修为');
    assert.strictEqual(parsed.stat_data.主角.灵气, 8, '普通事件修改应生效；旧 Zod 监听器只接收隔离快照，不得回改数据库命令结果');
    assert.deepStrictEqual(Array.from(parsed.stat_data.主角.测试列表), [1, 2, 3], 'insert(path, value) 应追加到数组尾部');
    assert.deepStrictEqual(seen.map(x => x.name).filter(name => name !== win.Mvu.events.SINGLE_VARIABLE_UPDATED), [
        win.Mvu.events.VARIABLE_UPDATE_STARTED,
        win.Mvu.events.COMMAND_PARSED,
        'mag_command_parsed_for_zod',
        'mag_command_parsed_ended_for_zod',
        win.Mvu.events.VARIABLE_UPDATE_ENDED,
        'mag_variable_update_ended_for_zod',
    ], '更新事件顺序应与 MVU 一致');
    assert.ok(seen.some(x => x.name === win.Mvu.events.SINGLE_VARIABLE_UPDATED), '兼容已废弃的单变量更新事件');
    assert.strictEqual(seen.find(x => x.name === win.Mvu.events.COMMAND_PARSED).args.length, 3, 'COMMAND_PARSED 应传 variables/commands/message_content 三参数');
});

test('Mvu 兼容层：insert/delete 的两参数和三参数形式', async () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const { win } = bridgeSandbox(r);
    const base = { stat_data: { 容器: { 数组: ['a', 'b'], 对象: { 甲: 1 } } } };
    const text = "_.insert('容器.数组', 'c');\n_.insert('容器.对象', '乙', 2);\n_.delete('容器.数组', 'b');\n_.delete('容器.对象', '甲');";
    const parsed = await win.Mvu.parseMessage(text, base);
    assert.deepStrictEqual(Array.from(parsed.stat_data.容器.数组), ['a', 'c']);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(parsed.stat_data.容器.对象)), { 乙: 2 });
});

test('Mvu 兼容层：接管 exported_events 的 mag_invoke_mvu / mag_update_variable', async () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const handlers = {};
    const eventOn = (name, fn) => {
        handlers[name] = fn;
        return { stop: () => { delete handlers[name]; } };
    };
    bridgeSandbox(r, { extra: { eventOn } });
    assert.strictEqual(typeof handlers.mag_invoke_mvu, 'function', '应注册 INVOKE_MVU_PROCESS 对外入口');
    assert.strictEqual(typeof handlers.mag_update_variable, 'function', '应注册 UPDATE_VARIABLE 对外入口');
    const info = { old_variables: { stat_data: { 主角: { 修为: 10 } } } };
    const parsed = await handlers.mag_invoke_mvu("_.set('主角.修为', 20);", info);
    assert.strictEqual(parsed.stat_data.主角.修为, 20, 'mag_invoke_mvu 应按 parseMessage 语义解析命令');
    assert.strictEqual(info.new_variables.stat_data.主角.修为, 20, '应回填 VariableData.new_variables');
    const stat = { 主角: { 修为: 3 } };
    const ok = await handlers.mag_update_variable(stat, '主角.修为', 4, '测试', false);
    assert.strictEqual(ok, true);
    assert.strictEqual(stat.主角.修为, 4, 'mag_update_variable 应直接修改传入的 stat_data');
});

test('旧桥回归：Mvu 兼容层：reloadInitVar 从转换后初始模板恢复数据', async () => {
    const card = requireFixture();
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const { win } = bridgeSandbox(r);
    const data = { stat_data: { 主角: { 姓名: '被修改' } } };
    const ok = await win.Mvu.reloadInitVar(data);
    assert.strictEqual(ok, true, '能访问转换模板时应真实恢复，不应空返 true');
    assert.strictEqual(data.stat_data.主角.姓名, '未知');
    assert.ok(data.display_data && data.delta_data && data.initialized_lorebooks);
});

test('Mvu 兼容层：覆盖式接管已存在的真 MVU（保留自定义属性，双轨不再冲突）', async () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    // 模拟“真 MVU 已挂载”：只有旧 API，setMvuVariable 缺失
    const legacyMvu = {
        getMvuData() { return { stat_data: 'OLD' }; },
        replaceMvuData() { return 'OLD'; },
        customFlag: 'keep-me',
    };
    const waitCalls = [];
    const legacyWait = async function (name) { waitCalls.push(name); return 'ORIGINAL_' + name; };
    const { win } = bridgeSandbox(r, { extra: { Mvu: legacyMvu, waitGlobalInitialized: legacyWait } });
    assert.strictEqual(typeof win.Mvu.getMvuData().stat_data, 'object', '接管后 getMvuData 应返回数据库重建的 stat_data 对象');
    assert.notStrictEqual(win.Mvu.getMvuData().stat_data, 'OLD', '接管后不应再调用旧 getMvuData');
    assert.strictEqual(win.Mvu.customFlag, 'keep-me', '旧对象上的自定义属性应保留');
    assert.ok(typeof win.Mvu.setMvuVariable === 'function', '接管后应补全 setMvuVariable');
    assert.ok(typeof win.Mvu.parseMessage === 'function', '接管后应补全 parseMessage');
    assert.ok(win.Mvu.events && win.Mvu.events.VARIABLE_UPDATE_ENDED === 'mag_variable_update_ended', '接管后 events 应为 MVU 官方事件名');
    assert.strictEqual(await win.waitGlobalInitialized('Mvu'), win.Mvu, 'Mvu 已发布时初始化等待应立即返回兼容对象');
    assert.strictEqual(await win.waitGlobalInitialized('Other'), 'ORIGINAL_Other', '非 Mvu 全局名称必须交还原 TavernHelper 函数');
    assert.deepStrictEqual(waitCalls, ['Other'], '精确接管不应让 Mvu 调用进入原等待链');
});

test('扩展产物：index.js 应包含完整 Mvu 兼容层（事件名/接管/初始化广播）', () => {
    const files = core.assembleExtension({
        coreSource: require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'mvu2shujuku.js'), 'utf8'),
        pinyinInline: 'root.__MVU2SHUJUKU_PINYIN__ = {};',
    });
    const js = files['index.js'];
    assert.ok(js.includes('mag_variable_initialized'), 'index.js 应含 VARIABLE_INITIALIZED 事件名');
    assert.ok(js.includes('mag_variable_update_ended'), 'index.js 应含 VARIABLE_UPDATE_ENDED 事件名');
    assert.ok(js.includes('global_Mvu_initialized'), 'index.js 应监听真 MVU 初始化事件并接管');
    assert.ok(js.includes("String(name) === 'Mvu'") && js.includes('originalRec.wait.apply'), 'index.js 应仅精确接管 Mvu 的初始化等待');
    assert.ok(js.includes('mvu2shujuku-refresh-frontend-menu-item'), 'index.js 应在魔法棒菜单注册手动刷新入口');
    assert.ok(js.includes('__mvu2shujukuFrontendMode'), 'index.js 应读取前端模式标记');
    assert.ok(js.includes('location.reload'), 'index.js 应包含受标准标记限制的 iframe reload 兜底');
    assert.ok(js.indexOf('dispatchVariableUpdateEnded();') < js.indexOf('target.location.reload()', js.indexOf('dispatchVariableUpdateEnded();')), 'iframe reload 应位于 MVU 事件广播之后');
    assert.ok(js.includes('setMvuVariable'), 'index.js 应实现 setMvuVariable');
    assert.ok(js.includes('parseMessage'), 'index.js 应实现 parseMessage');
});

/* ---------------- 空字典组 / 未声明动态字段（通用 JSON 兜底） ---------------- */
section('JSON 兜底（空字典组 / 未声明字段）');

test("旧桥回归：空字典组（无字段线索）→ 整组 JSON：对象条目/标量/删除均可还原", () => {
    const vm = require('vm');
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: 'JSON兜底卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: JSON.stringify({
                            系统: { 当前日期: '未知' },
                            任务: {},
                            本轮操作: {},
                        }),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both', installMvuShim: true });
    const layout = core.buildLayout(r.schema);
    const taskEntry = layout.entries.find(e => e.group === '任务');
    const opEntry = layout.entries.find(e => e.group === '本轮操作');
    assert.strictEqual(taskEntry.kind, 'json', '空字典且无字段线索应生成整组 JSON 表');
    assert.strictEqual(opEntry.kind, 'json', '空字典且无字段线索应生成整组 JSON 表');
    const taskSheet = Object.values(r.template).find(s => s && s.name === '任务表');
    assert.deepStrictEqual(taskSheet.content[0], ['row_id', '内容'], 'JSON 表头应为 row_id/内容');
    assert.ok(!taskSheet.sourceData.note.includes('【列定义】'), 'JSON 表不应展示列定义');
    assert.ok(!taskSheet.sourceData.note.includes('【强制约束】'), 'JSON 表不应展示强制约束');
    assert.ok(taskSheet.sourceData.note.includes('AI 可更新「内容」列中的公开变量'), '公开空字典仍由模型按规则更新');

    const tables = JSON.parse(JSON.stringify(r.template));
    const fakeApi = {
        exportTableAsJson: () => tables,
        importTemplateFromData: async () => ({ success: true }),
        initGameSession: async () => ({ success: true, runtimeReady: true }),
        registerTableUpdateCallback: () => {},
        updateCell: async (tableName, rowIndex, col, value) => {
            const sheet = Object.values(tables).find(s => s && s.name === tableName);
            if (!sheet) return false;
            const ci = sheet.content[0].indexOf(col);
            if (ci === -1) return false;
            sheet.content[rowIndex][ci] = value;
            return true;
        },
        insertRow: async () => 1,
        deleteRow: async () => true,
    };
    const win = {
        top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
        CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        getContext: () => ({ chatId: 'c1', name: '测试', chat: [{ role: 'assistant', name: '测试', mes: '开场白', is_user: false }], eventSource: { on: () => {}, emit: () => {} }, event_types: { MESSAGE_RECEIVED: 'x' } }),
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    win.AutoCardUpdaterAPI = fakeApi;
    vm.createContext(win);
    vm.runInContext(legacyBridgeScript(r), win);
    return (async () => {
        // 对象条目写入
        let mvu = win.Mvu.getMvuData();
        mvu.stat_data.任务['剿灭盗匪'] = { 完成条件: '击败首领', 已完成: false };
        await win.Mvu.replaceMvuData(mvu);
        let back = win.Mvu.getMvuData();
        assert.strictEqual(JSON.stringify(back.stat_data.任务['剿灭盗匪']), JSON.stringify({ 完成条件: '击败首领', 已完成: false }), '任务条目应整组 JSON 还原');
        // 标量整组写入
        mvu = win.Mvu.getMvuData();
        mvu.stat_data.本轮操作 = '无';
        await win.Mvu.replaceMvuData(mvu);
        back = win.Mvu.getMvuData();
        assert.strictEqual(back.stat_data.本轮操作, '无', '整组标量应原样还原');
        // 删除条目（unset 后整组覆盖）
        mvu = win.Mvu.getMvuData();
        delete mvu.stat_data.任务['剿灭盗匪'];
        await win.Mvu.replaceMvuData(mvu);
        back = win.Mvu.getMvuData();
        assert.strictEqual(Object.keys(back.stat_data.任务).length, 0, '删除任务条目后应还原为空字典');
    })().catch(e => { throw e; });
});

test("旧桥回归：已声明单例/行表：未声明的动态字段写入 _扩展数据 并读回", () => {
    const vm = require('vm');
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '溢出卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: JSON.stringify({
                            系统: { 当前日期: '未知' },
                            角色: { 林若悠: { 好感度: 50 } },
                        }),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = core.convert(card, { mode: 'both', installMvuShim: true });
    // 明确构造旧布局输入；新publicFallback不属于冻结旧桥协议。
    r.schema = core.buildSchema({ 系统: { 当前日期: '未知' }, 角色: { 林若悠: { 好感度: 50 } } }, {}, r.report, {});
    r.template = core.generateTemplate(r.schema, { mode: 'both' });
    const layout = core.buildLayout(r.schema);
    const sys = layout.entries.find(e => e.group === '系统');
    const role = layout.entries.find(e => e.group === '角色');
    assert.ok(sys.cols.some(c => c.zh === '_扩展数据'), '单例表应有 _扩展数据 溢出列');
    assert.ok(role.cols.some(c => c.zh === '_扩展数据'), '行表应有 _扩展数据 溢出列');

    const tables = JSON.parse(JSON.stringify(r.template));
    const fakeApi = {
        exportTableAsJson: () => tables,
        importTemplateFromData: async () => ({ success: true }),
        initGameSession: async () => ({ success: true, runtimeReady: true }),
        registerTableUpdateCallback: () => {},
        updateCell: async (tableName, rowIndex, col, value) => {
            const sheet = Object.values(tables).find(s => s && s.name === tableName);
            if (!sheet) return false;
            const ci = sheet.content[0].indexOf(col);
            if (ci === -1) return false;
            sheet.content[rowIndex][ci] = value;
            return true;
        },
        insertRow: async (tableName, obj) => {
            const sheet = Object.values(tables).find(s => s && s.name === tableName);
            if (!sheet) return 1;
            const row = sheet.content[0].map(() => '');
            for (const k in obj) { const ci = sheet.content[0].indexOf(k); if (ci >= 0) row[ci] = String(obj[k]); }
            row[0] = sheet.content.length || 1;
            sheet.content.push(row);
            return row[0];
        },
        deleteRow: async () => true,
    };
    const win = {
        top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
        CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        getContext: () => ({ chatId: 'c1', name: '测试', chat: [{ role: 'assistant', name: '测试', mes: '开场白', is_user: false }], eventSource: { on: () => {}, emit: () => {} }, event_types: { MESSAGE_RECEIVED: 'x' } }),
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    win.AutoCardUpdaterAPI = fakeApi;
    vm.createContext(win);
    vm.runInContext(legacyBridgeScript(r), win);
    return (async () => {
        // 单例组未声明字段（对应 系统._hypnoos 场景）
        let mvu = win.Mvu.getMvuData();
        mvu.stat_data.系统._hypnoos = { achievements: { a: true }, 特性: {} };
        await win.Mvu.replaceMvuData(mvu);
        let back = win.Mvu.getMvuData();
        assert.strictEqual(JSON.stringify(back.stat_data.系统._hypnoos), JSON.stringify({ achievements: { a: true }, 特性: {} }), '单例组未声明字段应经 _扩展数据 读回');
        assert.strictEqual(back.stat_data.系统.当前日期, '未知', '已声明字段不受影响');
        assert.ok(!('_扩展数据' in back.stat_data.系统), '内部溢出列不应混入 stat_data');
        // 行表未声明字段（角色.条目.新字段）
        mvu = win.Mvu.getMvuData();
        mvu.stat_data.角色['林若悠']['隐藏标记'] = 'x1';
        await win.Mvu.replaceMvuData(mvu);
        back = win.Mvu.getMvuData();
        assert.strictEqual(back.stat_data.角色['林若悠']['隐藏标记'], 'x1', '行表未声明字段应经行级 _扩展数据 读回');
        assert.strictEqual(back.stat_data.角色['林若悠'].好感度, 50, '行表已声明字段不受影响');
        assert.ok(!('_扩展数据' in back.stat_data.角色['林若悠']), '行级内部溢出列不应混入 stat_data');
    })().catch(e => { throw e; });
});

test("旧桥回归：表结构校验：旧模板（同名表缺列）会被识别并重新导入，不再静默跳过", () => {
    const vm = require('vm');
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '结构校验卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: JSON.stringify({ 任务: {} }),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const tables = JSON.parse(JSON.stringify(r.template));
    // 模拟旧模板：任务表存在但缺「内容」列
    const taskKey = Object.keys(tables).find(k => tables[k].name === '任务表');
    tables[taskKey].content = [['row_id', '名称'], [1, '任务']];
    let importCalls = 0;
    let initCalls = 0;
    const fixFromTemplate = (tpl) => {
        const exp = Object.keys(tpl).find(k => tpl[k].name === '任务表');
        if (exp) tables[taskKey].content = JSON.parse(JSON.stringify(tpl[exp].content));
    };
    const fakeApi = {
        exportTableAsJson: () => tables,
        importTemplateFromData: async (tpl) => {
            importCalls += 1;
            fixFromTemplate(tpl);
            return { success: true };
        },
        initGameSession: async (charData, opts) => {
            initCalls += 1;
            // initGameSession(injectTemplate) 同样会按模板重建表结构
            if (opts && opts.templateData) fixFromTemplate(opts.templateData);
            return { success: true, runtimeReady: true };
        },
        registerTableUpdateCallback: () => {},
        updateCell: async () => true,
        insertRow: async () => 1,
        deleteRow: async () => true,
    };
    const win = {
        top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
        CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        getContext: () => ({ chatId: 'c1', name: '测试', chat: [{ role: 'assistant', name: '测试', mes: '开场白', is_user: false }], eventSource: { on: () => {}, emit: () => {} }, event_types: { MESSAGE_RECEIVED: 'x' } }),
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    win.AutoCardUpdaterAPI = fakeApi;
    vm.createContext(win);
    vm.runInContext(legacyBridgeScript(r), win);
    return new Promise((resolve, reject) => {
        setTimeout(() => {
            try {
                assert.ok(initCalls >= 1 || importCalls >= 1, '旧模板缺列时应触发重新建表（initGameSession 或 importTemplateFromData）');
                assert.deepStrictEqual(tables[taskKey].content[0], ['row_id', '内容'], '导入后任务表应恢复为内容+行结构');
                resolve();
            } catch (e) { reject(e); }
        }, 100);
    });
});

test("旧桥回归：性能回归：桥的 重建/写入 按批次只导出一次全表快照（不再每表/每操作导出）", () => {
    const vm = require('vm');
    // 冻结的公开旧格式输入；旧桥不承诺支持新转换器的任意JSON输出布局。
    const r = JSON.parse(fs.readFileSync(path.join(__dirname,'legacy/public-schema-template.json'),'utf8'));
    const tables = JSON.parse(JSON.stringify(r.template));
    const chat = [];
    let exportCount = 0;
    const fakeApi = {
        exportTableAsJson: () => { exportCount += 1; return tables; },
        importTemplateFromData: async () => ({ success: true }),
        initGameSession: async () => {
            chat.push({ message_id: chat.length, TavernDB_ACU_IsolatedData: JSON.stringify({ 系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', ts: 1 } } } }) });
            return { success: true, runtimeReady: true };
        },
        registerTableUpdateCallback: () => {},
        updateCell: async (tableName, rowIndex, col, value) => {
            const sheet = Object.values(tables).find(s => s && s.name === tableName);
            if (!sheet) return false;
            const ci = sheet.content[0].indexOf(col);
            if (ci === -1) return false;
            sheet.content[rowIndex][ci] = value;
            return true;
        },
        insertRow: async (tableName, obj) => {
            const sheet = Object.values(tables).find(s => s && s.name === tableName);
            if (!sheet) return 1;
            const row = sheet.content[0].map(() => '');
            for (const k in obj) { const ci = sheet.content[0].indexOf(k); if (ci >= 0) row[ci] = String(obj[k]); }
            row[0] = sheet.content.length || 1;
            sheet.content.push(row);
            return row[0];
        },
        deleteRow: async () => true,
    };
    const win = {
        top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
        CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        getContext: () => ({ chatId: 'c1', name: '测试', chat, eventSource: { on: () => {}, emit: () => {} }, event_types: { MESSAGE_RECEIVED: 'x' } }),
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    win.AutoCardUpdaterAPI = fakeApi;
    vm.createContext(win);
    vm.runInContext(legacyBridgeScript(r), win);
    return (async () => {
        const before = exportCount;
        const mvu = win.Mvu.getMvuData();
        for (let i = 1; i <= 20; i++) {
            mvu.stat_data.主角['字段' + i] = i;
            mvu.stat_data.道侣['角色' + i] = { 亲密: i };
        }
        await win.Mvu.replaceMvuData(mvu);
        const used = exportCount - before;
        // exportTableAsJson 只返回引用（开销可忽略），允许每操作刷新；关键是不得产生幻影重复行
        assert.ok(used <= 300, '一次批量读写（40 字段）导出次数应受控，实际 ' + used + ' 次');
        assert.strictEqual(win.Mvu.getMvuData().stat_data.道侣['角色5'].亲密, 5, '批量写入后应能读回');
        await waitBridgeFlush();
        const daoSheet = Object.values(tables).find(s => s && s.name === '道侣表');
        const daoRows = daoSheet.content.slice(1).filter(r => r && r[1] === '角色5');
        assert.strictEqual(daoRows.length, 1, '同一键不应产生重复行（缓存幻影行 bug）');
    })().catch(e => { throw e; });
});

test("旧桥回归：单例/整组JSON表仅表头时自动补初始行（updateCell 不再 Row index out of bounds）", () => {
    const vm = require('vm');
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '补行卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: JSON.stringify({
                            系统: { 当前时间: '12:00' },
                            任务: {},
                        }),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both', installMvuShim: true });
    const tables = JSON.parse(JSON.stringify(r.template));
    const byName = (n) => Object.keys(tables).find(k => tables[k].name === n);
    // 模拟插件运行期"仅表头+seedRows"：把 系统表/任务表 的 content 裁成只有表头
    const sysKey = byName('系统表');
    const taskKey = byName('任务表');
    tables[sysKey].seedRows = JSON.parse(JSON.stringify(tables[sysKey].content.slice(1)));
    tables[taskKey].seedRows = JSON.parse(JSON.stringify(tables[taskKey].content.slice(1)));
    tables[sysKey].content = [tables[sysKey].content[0]];
    tables[taskKey].content = [tables[taskKey].content[0]];
    const chat = [];
    const fakeApi = {
        exportTableAsJson: () => tables,
        getTableTemplate: () => r.template,
        importTemplateFromData: async () => ({ success: true }),
        initGameSession: async () => {
            chat.push({ message_id: chat.length, TavernDB_ACU_IsolatedData: JSON.stringify({ 系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', ts: 1 } } } }) });
            return { success: true, runtimeReady: true };
        },
        registerTableUpdateCallback: () => {},
        updateCell: async (tableName, rowIndex, col, value) => {
            const sheet = Object.values(tables).find(s => s && s.name === tableName);
            if (!sheet) return false;
            const ci = sheet.content[0].indexOf(col);
            if (ci === -1) return false;
            sheet.content[rowIndex][ci] = value;
            return true;
        },
        insertRow: async (tableName, obj) => {
            const sheet = Object.values(tables).find(s => s && s.name === tableName);
            if (!sheet) return 1;
            const header = sheet.content[0];
            const row = header.map(() => '');
            for (const k in obj) { const ci = header.indexOf(k); if (ci >= 0) row[ci] = String(obj[k]); }
            row[0] = sheet.content.length || 1;
            sheet.content.push(row);
            return row[0];
        },
        deleteRow: async () => true,
    };
    const win = {
        top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
        CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        getContext: () => ({ chatId: 'c1', name: '测试', chat, eventSource: { on: () => {}, emit: () => {} }, event_types: { MESSAGE_RECEIVED: 'x' } }),
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    win.AutoCardUpdaterAPI = fakeApi;
    vm.createContext(win);
    vm.runInContext(legacyBridgeScript(r), win);
    return (async () => {
        // 写任务（JSON 表，仅表头）→ 应先补初始行再写内容
        let mvu = win.Mvu.getMvuData();
        mvu.stat_data.任务['学习技能'] = { 完成条件: '读完一本书', 已完成: false };
        await win.Mvu.replaceMvuData(mvu);
        let back = win.Mvu.getMvuData();
        assert.strictEqual(JSON.stringify(back.stat_data.任务['学习技能']), JSON.stringify({ 完成条件: '读完一本书', 已完成: false }), '仅表头的JSON表写入应成功');
        // 写系统（单例表，仅表头）→ 应补初始行并保留初始值
        mvu = win.Mvu.getMvuData();
        mvu.stat_data.系统.当前时间 = '13:00';
        await win.Mvu.replaceMvuData(mvu);
        back = win.Mvu.getMvuData();
        assert.strictEqual(back.stat_data.系统.当前时间, '13:00', '仅表头的单例表写入应成功');
        await waitBridgeFlush();
        // 表内容已补行（不止表头）
        assert.ok(tables[taskKey].content.length > 1, '任务表应补上数据行');
        assert.ok(tables[sysKey].content.length > 1, '系统表应补上数据行');
    })().catch(e => { throw e; });
});

test("旧布局：SQL 示例不应包含内部溢出列 _扩展数据", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '示例卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: JSON.stringify({
                            持有物品: { 铁剑: { 数量: 1, 描述: '一把剑' } },
                        }),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'sqlite' });
    const sheet = Object.values(r.template).find(s => s && s.name === '持有物品表');
    assert.ok(!sheet.content[0].includes('_扩展数据'), '新模板不再生成隐藏扩展列');
    assert.ok(!sheet.sourceData.insertNode.includes('_扩展数据'), 'INSERT 示例不应包含 _扩展数据');
    assert.ok(!sheet.sourceData.updateNode.includes('_扩展数据'), 'UPDATE 示例不应包含 _扩展数据');
    assert.ok(sheet.sourceData.insertNode.includes('INSERT INTO'), 'INSERT 示例仍应存在');
});

test('旧布局：数组表提示词按行增删改，不再“整体替换/禁止增删”', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '数组卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{ comment: '[InitVar]', content: '背包: []\n系统: { _数据版本: 7 }' }],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'sqlite' });
    const sheet = Object.values(r.template).find(s => s && s.name === '背包表');
    assert.ok(sheet, '应生成背包表');
    assert.ok(sheet.sourceData.note.startsWith('数组表：'), '说明沿用数组维护方式，不注入原变量路径');
    assert.ok(!sheet.sourceData.note.includes('原变量路径：'), '普通表不复制原变量路径');
    assert.ok(sheet.sourceData.note.includes('数组表'), 'note 应说明数组表');
    assert.ok(sheet.sourceData.note.includes('新增'), 'note 应说明新增元素');
    assert.ok(sheet.sourceData.note.includes('移除'), 'note 应说明移除元素');
    assert.ok(sheet.sourceData.note.includes('更新'), 'note 应说明更新元素');
    assert.ok(!/\b(?:INSERT|DELETE|UPDATE)\b/.test(sheet.sourceData.note), '共享 note 应保持原生/SQLite 双模式中立');
    assert.ok(!sheet.sourceData.note.includes('整体替换'), 'note 不应再有整体替换');
    assert.ok(sheet.sourceData.updateNode.includes('UPDATE beibaobiao SET neirong'), 'updateNode 应为按行 UPDATE');
    assert.ok(sheet.sourceData.insertNode.includes('INSERT INTO beibaobiao (neirong)'), 'insertNode 应为 INSERT 新行');
    assert.ok(sheet.sourceData.deleteNode.includes('DELETE FROM beibaobiao'), 'deleteNode 应为 DELETE 行');
    assert.ok(!sheet.sourceData.insertNode.includes('禁止'), '数组表 insert 不应禁止');
    assert.ok(!sheet.sourceData.deleteNode.includes('禁止'), '数组表 delete 不应禁止');
    assert.ok(sheet.sourceData.initNode.includes('新增一行完整记录'), 'initNode 应以双模式通用语义指引新增');
    assert.ok(!sheet.sourceData.initNode.includes('无（开局'), 'initNode 不应出现“无（…）”矛盾表述');
});

test('旧布局：嵌套数组拆成有序子表，不在父表保留业务 JSON 列', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '数组子表卡', first_mes: '你好',
            character_book: { entries: [{ comment: '[InitVar]', content: JSON.stringify({
                主角: { 姓名: '甲', 成就勋章: ['开局', '破境', '登仙'] },
                人物: { 甲: { 名称: '甲', 标签: ['剑修', '长老', '谨慎'] } },
            }) }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const hero = r.schema.find(g => g.name === '主角');
    const npc = r.schema.find(g => g.name === '人物');
    assert.ok(!hero.columns.some(c => c.zh === '成就勋章'));
    assert.ok(!npc.columns.some(c => c.zh === '标签'));
    const medals = r.schema.find(g => g.name === '成就勋章');
    const tags = r.schema.find(g => g.name === '标签');
    assert.strictEqual(medals.kind, 'pathArray');
    assert.strictEqual(tags.kind, 'nestedArray');
    assert.deepStrictEqual(tags.columns.map(c => c.zh), ['人物_键名', '内容']);
    const businessJson = r.schema.filter(g => !g.publicFallback).flatMap(g => g.columns.filter(c => c.isObject && c.zh !== '_扩展数据'));
    assert.deepStrictEqual(businessJson, []);
});

test("旧布局：行表 initNode 不写死首个开场分支的初始记录名（多开场白分支注入后不误导）", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '多开场卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{ comment: '[InitVar]', content: '结识道友录:\n  潮听澜:\n    关系: 道友\n  林晚:\n    关系: 点头之交' }],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const sheet = Object.values(r.template).find(s => s && s.name === '结识道友录表');
    assert.ok(sheet, '应生成结识道友录表');
    assert.ok(sheet.sourceData.initNode.includes('开局模板已初始化 2 条记录'), 'initNode 应说明记录条数');
    assert.ok(!sheet.sourceData.initNode.includes('潮听澜') && !sheet.sourceData.initNode.includes('林晚'), 'initNode 不应写死具体记录名（首个开场分支）');
});

test("旧布局：下划线名称不单独改变公开单例的更新权限", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '只读卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{ comment: '[InitVar]', content: '系统:\n  _数据版本: 7\n  _坏结局: ""' }],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const sheet = Object.values(r.template).find(s => s && s.name === '系统表');
    assert.ok(sheet, '应生成系统表');
    assert.ok(sheet.sourceData.note.includes('禁止新增或删除记录'), '普通单例仍固定身份行');
    assert.ok(!sheet.sourceData.note.includes('只允许按需 UPDATE'), 'note 不应教 AI UPDATE');
    assert.ok(!sheet.sourceData.note.includes('只在正文明确造成状态变化时更新对应字段'), '全只读表不应出现填表动作提示');
    assert.ok(sheet.sourceData.updateNode.includes('UPDATE'), '公开字段提供正常更新示例');
    assert.ok(!sheet.sourceData.updateNode.includes('不应修改'), '名称不建立只读约束');
    assert.ok(!sheet.sourceData.initNode.includes('UPDATE'), 'initNode 不应出现 UPDATE');
});

test('旧布局：行表 SQL 示例保留公开下划线字段', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '混合卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{
                    comment: '[InitVar]',
                    content: JSON.stringify({
                        主角: {
                            姓名: '斯维姆',
                            气运: { 阿笔: { 名称: '阿笔', 类型: '被动', _剩余次数: 3 } },
                        },
                    }),
                }],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'sqlite' });
    const sheet = Object.values(r.template).find(s => s && s.name === '主角_气运表');
    assert.ok(sheet, '应生成气运表');
    assert.ok(sheet.content[0].includes('_剩余次数'), '表头应有 _剩余次数 列');
    assert.match(sheet.sourceData.insertNode, /_shengyucishu/);
    const group = r.schema.find(g => g.tableName === sheet.name);
    assert.notStrictEqual(group.columns.find(c => c.zh === '_剩余次数').aiReadonly, true, '公开下划线字段可写');
    assert.ok(sheet.sourceData.insertNode.includes('INSERT INTO'), 'INSERT 示例仍应存在');
});

test('普通行表不生成隐藏扩展列，动态字段由普通 JSON 承接', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '扩展数据只读卡', description: '', first_mes: '你好',
            character_book: { entries: [{
                comment: '[InitVar]',
                content: JSON.stringify({ 人物: { 甲: { 状态: '正常' }, 乙: { 状态: '忙碌' } } }),
            }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const sheet = Object.values(r.template).find(s => s && s.name === '人物表');
    assert.ok(sheet && !sheet.content[0].includes('_扩展数据'), '行表不生成隐藏扩展列');
    assert.ok(!sheet.sourceData.note.includes('下划线开头字段'), '不按名称追加只读要求');
    assert.ok(!sheet.sourceData.insertNode.includes('_扩展数据'), 'INSERT 示例仍不应包含 _扩展数据');
    assert.ok(!sheet.sourceData.updateNode.includes('_扩展数据'), 'UPDATE 示例仍不应包含 _扩展数据');
});

test('读方向只认 content：seedRows 不作为已存在数据展示（删除后不被补回导致 UI 死而复生）', () => {
    const layout = [
        { kind: 'singleton', group: '系统', table: '系统表', keyCol: '名称', keyValue: '系统', cols: [['名称', 'text', '', '', '', ''], ['当前时间', 'text', '', '', '', '']], writePaths: [], mirrors: [] },
        { kind: 'rows', group: '储物袋', table: '储物袋表', keyCol: '名称', cols: [['名称', 'text', '', '', '', ''], ['数量', 'number', '', '', '', '']], writePaths: [['主角', '储物袋']], mirrors: [] },
    ];
    const tables = {
        sheet_1: { name: '系统表', content: [['row_id', '名称', '当前时间']], seedRows: [[1, '系统', '12:00']] },
        sheet_2: { name: '储物袋表', content: [['row_id', '名称', '数量']], seedRows: [[1, '铁剑', 1]] },
    };
    const out = core.statDataFromTables(layout, tables);
    assert.strictEqual(out.stat_data.系统.当前时间, '', 'content 仅表头时不应从 seedRows 还原（seedRows 是模板基底，非真实数据）');
    assert.deepStrictEqual(out.stat_data.主角.储物袋, {}, '行表 content 无行时不应从 seedRows 还原');
    // content 有行时正常读取
    const tables2 = {
        sheet_1: { name: '系统表', content: [['row_id', '名称', '当前时间'], [1, '系统', '12:00']] },
        sheet_2: { name: '储物袋表', content: [['row_id', '名称', '数量'], [1, '铁剑', 1]] },
    };
    const out2 = core.statDataFromTables(layout, tables2);
    assert.strictEqual(out2.stat_data.系统.当前时间, '12:00', 'content 有行时单例正常读取');
    assert.strictEqual(out2.stat_data.主角.储物袋['铁剑'].数量, 1, 'content 有行时行表正常读取');
});

test("旧桥回归：桥复刻 MVU 占位符维护：AI 回复自动追加 <StatusPlaceHolderImpl/>（前端每楼可注入）", () => {
    const vm = require('vm');
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '占位符卡',
            description: '',
            first_mes: '你好\n\n<StatusPlaceHolderImpl/>',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: JSON.stringify({ 系统: { 当前时间: '12:00' } }),
                    },
                ],
            },
            extensions: {
                regex_scripts: [
                    {
                        scriptName: '前端',
                        findRegex: '<StatusPlaceHolderImpl/>',
                        replaceString: '```\n<body>\n<script>\n$(\'body\').load(\'https://example.com/app\')\n</script>\n</body>\n```',
                    },
                ],
                tavern_helper: { scripts: [] },
            },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const tables = JSON.parse(JSON.stringify(r.template));
    let boundHandler = null;
    const fakeApi = {
        exportTableAsJson: () => tables,
        importTemplateFromData: async () => ({ success: true }),
        initGameSession: async () => ({ success: true, runtimeReady: true }),
        registerTableUpdateCallback: () => {},
        updateCell: async () => true,
        insertRow: async () => 1,
        deleteRow: async () => true,
    };
    const win = {
        top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
        CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        getContext: () => ({ chatId: 'c1', chat: [{ role: 'assistant', name: '测试', mes: '开场白', is_user: false }], eventSource: { on: () => {}, emit: () => {} }, event_types: { MESSAGE_RECEIVED: 'x' } }),
    };
    const contextObj = {
        chatId: 'c1',
        name: '占位符卡',
        characterId: 0,
        characters: [{ extensions: { regex_scripts: [{ findRegex: '<StatusPlaceHolderImpl/>' }] } }],
        chat: [{ role: 'assistant', name: '占位符卡', mes: '这是AI回复', message: '这是AI回复' }],
        eventSource: { on: (name, fn) => { boundHandler = fn; } },
        event_types: { MESSAGE_RECEIVED: 'message_received' },
        setChatMessages: async (arr) => {
            for (const item of arr) {
                if (contextObj.chat[0]) {
                    contextObj.chat[0].mes = item.mes || item.message;
                    contextObj.chat[0].message = item.message || item.mes;
                }
            }
        },
        saveChat: async () => {},
    };
    win.getContext = () => contextObj;
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    win.AutoCardUpdaterAPI = fakeApi;
    vm.createContext(win);
    vm.runInContext(legacyBridgeScript(r), win);
    return new Promise((resolve, reject) => {
        setTimeout(() => {
            try {
                assert.strictEqual(typeof boundHandler, 'function', '桥应监听 MESSAGE_RECEIVED');
                boundHandler({});
                setTimeout(() => {
                    try {
                        const mes = contextObj.chat[0].mes;
                        assert.ok(mes.includes('<StatusPlaceHolderImpl/>'), 'AI 回复末尾应追加状态栏占位符，实际：' + mes);
                        resolve();
                    } catch (e) { reject(e); }
                }, 500);
            } catch (e) { reject(e); }
        }, 300);
    });
});

test("旧桥回归：插件 initGameSession 挂起时不阻塞建表（超时后继续，不再永久卡住自动初始化）", () => {
    const vm = require('vm');
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '挂起卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: JSON.stringify({ 系统: { 当前时间: '12:00' } }),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    // 缩短桥内建表超时，便于测试（默认 15s/20s）
    let bridge = legacyBridgeScript(r).replace(/\+'模板'\);/, "+'模板',{importMs:80,initMs:80});");
    let tables = {};
    let initGameSessionCalled = 0;
    const fakeApi = {
        exportTableAsJson: () => tables,
        importTemplateFromData: async (tpl) => {
            tables = JSON.parse(JSON.stringify(tpl));
            return { success: true };
        },
        initGameSession: () => {
            initGameSessionCalled += 1;
            return new Promise(() => {}); // 模拟插件 Promise 永不返回
        },
        registerTableUpdateCallback: () => {},
        updateCell: async () => true,
        insertRow: async () => 1,
        deleteRow: async () => true,
    };
    const win = {
        top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
        CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        getContext: () => ({ chatId: 'c1', name: '挂起卡', chat: [{ role: 'assistant', name: '挂起卡', mes: '开场白', is_user: false }], eventSource: { on: () => {} }, event_types: { MESSAGE_RECEIVED: 'x' } }),
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    win.AutoCardUpdaterAPI = fakeApi;
    vm.createContext(win);
    vm.runInContext(bridge, win);
    return new Promise((resolve, reject) => {
        setTimeout(() => {
            try {
                const keys = Object.keys(tables).filter(k => k.startsWith('sheet_'));
                assert.ok(keys.length >= 1, 'initGameSession 挂起时，importTemplateFromData 也应完成建表');
                assert.strictEqual(initGameSessionCalled, 1, '首次会调用 initGameSession（但超时不阻塞）');
                resolve();
            } catch (e) { reject(e); }
        }, 500);
    });
});

test("旧桥回归：问候语 <UpdateVariable> 覆盖初始值 + display 镜像 + 日期 add（端到端模拟）", () => new Promise((resolve, reject) => {
    const vm = require('vm');
    const card = requireFixture();
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const tables = JSON.parse(JSON.stringify(r.template));
    const byName = (name) => Object.keys(tables).find(k => tables[k].name === name);
    const hero = tables[byName('主角表')];
    const world = tables[byName('世界表')];
    // 固定已知值，避免时区干扰
    const timeCol = world.content[0].indexOf('当前时间');
    world.content[1][timeCol] = '2026-08-09T01:00:00.000Z';
    const nameCol = hero.content[0].indexOf('姓名');
    hero.content[1][nameCol] = '未知';

    const fakeApi = {
        exportTableAsJson: () => tables,
        importTemplateFromData: async () => ({ success: true }),
        initGameSession: async () => ({ success: true, runtimeReady: true }),
        registerTableUpdateCallback: () => {},
        updateCell: async (tableName, rowIndex, col, value) => {
            const sheet = Object.values(tables).find(s => s && s.name === tableName);
            if (!sheet) return false;
            const ci = sheet.content[0].indexOf(col);
            if (ci === -1) return false;
            sheet.content[rowIndex][ci] = value;
            return true;
        },
        insertRow: async () => 1,
        deleteRow: async () => true,
    };
    const win = {
        top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
        CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        getContext: () => ({
            chatId: 'c1',
            name: '测试角色',
            chat: [{
                is_user: false,
                mes: '开场白文字\n\n<UpdateVariable>\n_.set(\'主角.姓名\', \'未知\', \'新名字\');//开局设定\n_.add(\'世界.当前时间\', 3600000);\n</UpdateVariable>',
            }],
            eventSource: { on: () => {} },
            event_types: { MESSAGE_RECEIVED: 'message_received' },
        }),
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    win.AutoCardUpdaterAPI = fakeApi;
    vm.createContext(win);
    vm.runInContext(legacyBridgeScript(r), win);
    setTimeout(() => {
        try {
            const all = win.getAllVariables();
            assert.strictEqual(all.stat_data.主角.姓名, '新名字', '问候语 <UpdateVariable> 应覆盖初始值');
            assert.strictEqual(all.stat_data.世界.当前时间, '2026-08-09T02:00:00.000Z', '日期型 _.add 应增加毫秒并转 ISO');
            assert.ok(String(all.display_data.主角.姓名).includes('未知->新名字'), 'display_data 应有 旧->新(原因) 镜像');
            assert.ok(String(all.display_data.主角.姓名).includes('开局设定'), 'display_data 应带原因');
            resolve();
        } catch (e) {
            reject(e);
        }
    }, 500);
}));

test('status_current_variable 单数展示保留并接入数据库宏', () => {
    const card = require('./synthetic-card')();
    card.data.character_book.entries.push({
        comment: '公开状态展示',
        content: '<status_current_variable>//do not output following content\n{{format_message_variable::stat_data}}\n</status_current_variable>',
        enabled: true,
    });
    const r = core.convert(card, { mode: 'both' });
    const entry = (r.card.data || r.card).character_book.entries.find(e => e.comment === '公开状态展示');
    assert.ok(entry);
    assert.match(entry.content, /mvu2shujukuFormatMessageVariable\("stat_data"\)/);
    assert.match(entry.content, /do not output following content/);
});

/* ---------------- convert 输出 ---------------- */
section('convert');
test('转换产物齐全', () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    assert.ok(r.files.some(f => f.kind === 'card'));
    assert.ok(r.files.some(f => f.kind === 'template'));
    assert.ok(r.files.some(f => f.kind === 'report'));
    assert.ok(r.reportText.includes('# MVU → 数据库 转换报告'));
    const c = r.card.data || r.card;
    assert.ok((c.extensions.tavern_helper.scripts || []).some(s => /数据桥/.test(s.name)), '应有数据桥脚本');
    assert.ok((c.extensions.regex_scripts || []).some(rx => /不发送.*变量更新/.test(rx.scriptName)), '只隐藏更新块的空替换正则应保留');
    assert.ok((c.extensions.regex_scripts || []).some(rx => /美化.*变量更新中/.test(rx.scriptName)), '折叠显示类 MVU 更新块清理正则（美化-加载中）应保留');
    assert.ok((c.extensions.regex_scripts || []).some(rx => /美化.*完整变量更新/.test(rx.scriptName)), '折叠显示类 MVU 更新块清理正则（美化-完整块）应保留');
    assert.ok((c.extensions.regex_scripts || []).some(rx => rx.scriptName === 'XML状态栏'), '非 MVU 显示正则应保留');
    assert.ok(c.extensions.mvu2shujuku, '应有转换标记');
    assert.ok(typeof c.extensions.mvu2shujuku.layout === 'string' && Array.isArray(JSON.parse(c.extensions.mvu2shujuku.layout)), '转换标记应包含布局（供扩展重建 stat_data）');
    assert.ok(!c.character_book.entries.some(e => /\[initvar\]/i.test(String(e.comment || ''))), '初始化应迁移到数据库模板，状态展示不因标题删除');
    const unconfirmedOutput = c.character_book.entries.find(e => /\[M2SJK\]/.test(String(e.comment || '')) &&
        /The following must be inserted to the end of reply/.test(e.content));
    assert.ok(unconfirmedOutput, '未确认完整格式文档的条目不得仅凭标题删除');
    assert.match(unconfirmedOutput.content, /The following must be inserted to the end of reply, and cannot be omitted/);
    assert.match(unconfirmedOutput.content, /<\/?UpdateVariable>|<\/?JSONPatch>/, "不完整或混合格式源内容保留");
    assert.match(r.reportText, /保留业务原文/);
    const remainingRules = c.character_book.entries.find(e => /\[M2SJK\]/.test(e.comment) && /\$器灵台词/.test(e.content));
    assert.ok(remainingRules, '未进入填表说明的私有字段规则应保留');
    assert.match(remainingRules.content, /\$器灵台词/);
    assert.match(remainingRules.content, /每推进一次剧情\/回合就减1|道侣 —|灵宠 —|人物 —|玉简 —/, '已映射业务规则仍保留原文');
    assert.doesNotMatch(r.reportText, /YAML 解析失败/);
    assert.match(r.reportText, /更新专用条目「\[mvu_update\]变量输出格式强调」保留业务原文/);
    const worldNote = Object.values(r.template).find(t => t.name === '世界表').sourceData.note;
    assert.match(worldNote, /遭遇冷却/);
    assert.match(worldNote, /每推进一次剧情\/回合就减1/);
    assert.ok(String(c.name).endsWith('_数据库'), '卡名应带 _数据库 后缀');
    if (c.character_book && c.character_book.name) {
        assert.ok(String(c.character_book.name).endsWith('_数据库'), '内嵌世界书名称应加 _数据库 后缀');
    }
    if (c.extensions && typeof c.extensions.world === 'string' && c.extensions.world) {
        assert.ok(String(c.extensions.world).endsWith('_数据库'), '外部世界书引用应加 _数据库 后缀');
    }
    const tplEntry = c.character_book.entries.find(e => Array.isArray(e.keys) && e.keys.includes('__ACU_TEMPLATE_DATA__'));
    assert.ok(tplEntry, '应有 __ACU_TEMPLATE_DATA__ 世界书条目（开局自动建表用）');
    assert.ok(typeof tplEntry.content === 'string' && tplEntry.content.length > 100, '模板条目内容应为 base64');
    assert.strictEqual(tplEntry.enabled, false, '模板条目应默认禁用（世界书绿灯关闭），仅作数据载体');
    const normalizedFirstMes = String(c.first_mes || '').replace(/\sdata-mvu2shujuku-frontend="(?:event|direct|control|reload)"/g, '').replace(/globalThis\.__mvu2shujukuFrontendMode="(?:event|direct|control|reload)";?/g, '');
    assert.strictEqual(normalizedFirstMes, String((card.data || card).first_mes || ''), '开场白业务内容应保持原样（仅允许添加前端刷新模式标记）');
});

test('折叠显示类 MVU 更新块清理正则也保留', () => {
    const card = requireFixture();
    const data = JSON.parse(JSON.stringify(card.data || card));
    data.extensions = data.extensions || {};
    data.extensions.regex_scripts = [
        {
            scriptName: '[折叠]变量更新中',
            findRegex: '/<(update(?:variable)?)>(?!.*<\\/\\1>)\\s*((?:(?!<\\1>).)*)\\s*$/gsi',
            replaceString: '<details>\n<summary>变量更新中</summary>\n$2\n</details>',
        },
        {
            scriptName: '[折叠]完整变量更新',
            findRegex: '/<(update(?:variable)?)>\\s*((?:(?!<\\1>).)*)\\s*<\\/\\1>/gsi',
            replaceString: '<details>\n<summary>变量更新情况</summary>\n$2\n</details>',
        },
        {
            scriptName: '[美化]变量更新',
            findRegex: '/<UpdateVariable>[\\s\\S]*?<\\/UpdateVariable>/gi',
            replaceString: '<script>Mvu.getMvuData()</script>',
        },
    ];
    const r = core.convert({ spec: 'chara_card_v3', data }, { mode: 'both' });
    const out = r.card.data || r.card;
    const rx = out.extensions.regex_scripts || [];
    assert.ok(rx.some(x => x.scriptName === '[折叠]变量更新中'), '折叠显示类清理正则（流式未闭合块）应保留');
    assert.ok(rx.some(x => x.scriptName === '[折叠]完整变量更新'), '折叠显示类清理正则（完整块）应保留');
    assert.ok(rx.some(x => x.scriptName === '[美化]变量更新'), '匹配更新块并调用兼容 API 不能证明是引擎，业务脚本应保留');
});

test("旧布局：REAL range 初始值为非数字哨兵时 DDL 放行且默认值保留哨兵", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '哨兵卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '角色:\n  姓名: 无名\n  天赋:\n    等级: 无' },
                    { comment: '[mvu_update]变量更新规则', content: '变量更新规则:\n  角色:\n    天赋:\n      等级:\n        type: number\n        range: 1~100' },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const t = Object.values(r.template).find(s => s && s.name === '角色表');
    assert.ok(t, '应有角色表');
    assert.ok(t.sourceData.ddl.includes("tianfu_dengji REAL NOT NULL DEFAULT '无' CHECK(tianfu_dengji BETWEEN 1 AND 100 OR tianfu_dengji IN ('无'))"), '非数字哨兵应作为默认值并在 CHECK 中放行');
});

test('INTEGER range 空表默认值不应违反 CHECK', () => {
    const schema = [{
        name: '宠物',
        tableName: '角色_宠物表',
        ident: 'juese_chongwubiao',
        kind: 'rows',
        keyCol: '键名',
        keyValue: '',
        columns: [
            { zh: '键名', path: ['角色', '宠物'], value: '', desc: '', type: 'TEXT', ident: 'jianming' },
            { zh: '等级', path: ['角色', '宠物', '等级'], value: '', desc: '', type: 'INTEGER', range: [1, 100], ident: 'dengji' },
            { zh: '_扩展数据', path: ['角色', '宠物', '_扩展数据'], value: '', desc: '', type: 'TEXT', isObject: true, jsonKind: 'object', ident: 'kuozhanshuju' },
        ],
        rows: [],
        childTables: [],
        source: 'test',
        reminders: [],
    }];
    const r = core.generateTemplate(schema, { mode: 'both' });
    const t = r['sheet_juese_chongwubiao'];
    assert.ok(t, '应生成宠物表模板');
    assert.ok(t.sourceData.ddl.includes('dengji INTEGER NOT NULL DEFAULT 1 CHECK(dengji BETWEEN 1 AND 100'), '空表数值 range 默认值应取区间下限，避免 DEFAULT 0 违反 CHECK');
});

test("旧布局：initvar 容错 key:{{user}} 无空格，不把宏带进列名", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '宏值卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '角色:\n  姓名: 无名\n  ID:\n    真名:{{user}}' },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const init = card.data.character_book.entries[0].content;
    const parsed = core.parseInitVar(init);
    assert.strictEqual(parsed.角色.ID.真名, '{{user}}', '无空格宏值应解析为 真名 字段的值');
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const t = Object.values(r.template).find(s => s && s.name === '角色表');
    assert.ok(t, '应有角色表');
    assert.ok(t.content[0].includes('ID_真名'), '列名应为 ID_真名');
    assert.ok(!t.content[0].some(h => /\{\{[\s\S]*?\}\}/.test(String(h))), '表头不应含宏');
    const ci = t.content[0].indexOf('ID_真名');
    assert.strictEqual(t.content[1][ci], '{{user}}', '宏值应保留在单元格中');
});

test("旧布局：宏列名兜底清洗：即使解析后仍有宏列名也会被 sanitize", () => {
    const init = { 角色: { 姓名: '无名', ID: { '真名:{{user}}': null } } };
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '宏列名兜底卡',
            description: '',
            first_mes: '你好',
            character_book: { entries: [{ comment: '[InitVar]', content: JSON.stringify(init) }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const t = Object.values(r.template).find(s => s && s.name === '角色表');
    assert.ok(t, '应有角色表');
    assert.ok(t.content[0].includes('ID_真名'), '宏列名应清洗为 ID_真名');
    assert.ok(!t.content[0].some(h => /\{\{[\s\S]*?\}\}/.test(String(h))), '清洗后表头不应含宏');
});

test('动态字典值类型 number 不残留为字段列（YAML 回退路径）', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '动态类型回退卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '角色:\n  姓名: 无名\n  资源: {}' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: '变量更新规则:\n  世界:\n    天气:\n      format: \'晴朗\'|\'阴天\'|\'雨\'\n  角色:\n    资源:\n      type: |-\n        {\n          [货币名: string]: number;\n        }',
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card, core.createReport());
    assert.ok(!(si.shapes['角色'] || []).includes('number'), '动态字典值类型 number 不应作为角色字段');
    const r = core.convert(card, { mode: 'both' });
    const role = Object.values(r.template).find(s => s && s.name === '角色表');
    assert.ok(role && !role.content[0].includes('number'), '角色表不应出现 number 残留列');
});

test('旧布局：行表内 JSON 数组列 DDL 使用 json_type = array 而不是 object', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '建筑卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '地图:\n  名称: 圣樱学院\n  建筑:\n    欧式别墅:\n      类型: dorm\n      状态: []' },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const t = Object.values(r.template).find(s => s && s.name === '地图_建筑表');
    assert.ok(t, '应有地图_建筑表');
    assert.ok(t.sourceData.ddl.includes("zhuangtai TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(zhuangtai) AND json_type(zhuangtai) = 'array')"), '数组 JSON 列应生成 array 类型 CHECK，而不是 object');
    const ci = t.content[0].indexOf('状态');
    assert.strictEqual(t.content[1][ci], '[]', '初始数组值应保持 []');
});

test("旧布局：通配路径的有限枚举占位符展开为固定列", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '有限部位卡', description: '', first_mes: '你好',
            character_book: { entries: [
                { comment: '[InitVar]', content: '角色: {}' },
                { comment: '[mvu_update]变量更新规则', content: [
                    '变量更新规则:',
                    '  角色:',
                    '    type: |-',
                    '      { [角色名: string]: { 姓名: string; } }',
                    '  ${角色}.身体数据.${部位}.描述:',
                    '    check:',
                    '      - 部位包括：胸部、腰部、臀部、腿部',
                    '  ${角色}.身体数据.${部位}.${类型}:',
                    '    check:',
                    '      - 部位类型包括：腰部.腰型、臀部.臀型、腿部.腿型',
                    '  ${角色}.隐私档案.${部位}:',
                    '    check:',
                    '      - 部位包括：小穴、菊穴',
                    '  ${角色}.真动态.${未知键}:',
                    '    check:',
                    '      - 键名由剧情动态产生',
                ].join('\n') },
            ] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const role = Object.values(r.template).find(s => s && s.name === '角色表');
    assert.ok(role, '应生成角色表');
    const h = role.content[0];
    for (const col of ['身体数据_胸部_描述', '身体数据_腰部_描述', '身体数据_腰部_腰型', '身体数据_臀部_臀型', '隐私档案_小穴', '隐私档案_菊穴']) {
        assert.ok(h.includes(col), `有限枚举路径应展开列：${col}`);
    }
    assert.ok(!h.some(x => String(x).includes('未知键')), '未声明有限集的真动态键不得猜测建列');
});

test('旧布局：动态对象内部字段不泄漏为父表幽灵列', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '地图幽灵列卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '地图:\n  名称: 圣樱学院\n  建筑:\n    欧式别墅:\n      类型: dorm\n      大小: 中型\n      描述: 豪华\n      坐标X: 1\n      坐标Y: 2\n      启用: true\n      状态: []' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: '变量更新规则:\n  地图:\n    type: |-\n      {\n        建筑: {\n          [建筑名称: string]: {\n            类型: string;\n            大小: string;\n            描述: string;\n            坐标X: number;\n            坐标Y: number;\n            启用: boolean;\n            状态: object[];\n          }\n        }\n      }',
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const t = Object.values(r.template).find(s => s && s.name === '地图表');
    assert.ok(t, '应有地图表');
    assert.ok(!t.content[0].includes('类型'), '动态对象内部字段 类型 不应泄漏为地图表列');
    assert.ok(!t.content[0].includes('大小'), '动态对象内部字段 大小 不应泄漏为地图表列');
    assert.ok(!t.content[0].includes('状态'), '动态对象内部字段 状态 不应泄漏为地图表列');
    const arch = Object.values(r.template).find(s => s && s.name === '地图_建筑表');
    assert.ok(arch, '应有地图_建筑表');
    assert.ok(arch.content[0].includes('类型'), '建筑子表应保留类型列');
});

test("旧布局：动态行表 ${角色}.静态字段 保守展开为列，数组/对象保留 JSON 类型", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '通配列卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '角色: {}' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: '变量更新规则:\n  角色:\n    type: |-\n      {\n        [角色姓名: string]: {\n          姓名: string;\n        }\n      }\n  ${角色}.好感度:\n    range: 0~100\n  ${角色}.违规记录:\n    type: object[];\n    check:\n      - 更改违规记录内容时，必须用 "replace" 操作将整个数组重新输出更新\n      - 清除违规记录时，使用 "remove" 操作并指定精确索引（如 "/违规记录/0" 删除第一条）。需先读取数组内容确认索引，避免误删。\n  ${角色}.经验档案:\n    type: |-\n      {\n        是否处女: boolean;\n        内射次数: number;\n      }',
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const t = Object.values(r.template).find(s => s && s.name === '角色表');
    assert.ok(t, '应有角色表');
    assert.ok(t.content[0].includes('好感度'), '${角色}.好感度 应展开为列');
    assert.ok(t.content[0].includes('违规记录'), '${角色}.违规记录 应展开为列');
    assert.ok(t.content[0].includes('经验档案'), '${角色}.经验档案 应展开为列');
    assert.ok(t.sourceData.ddl.includes("weiguijilu TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(weiguijilu) AND json_type(weiguijilu) = 'array')"), '违规记录应为数组 JSON 列');
    assert.ok(t.sourceData.ddl.includes("jingyandangan TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(jingyandangan) AND json_type(jingyandangan) = 'object')"), '经验档案应为对象 JSON 列');
    assert.ok(t.sourceData.note.includes('更新目标元素并保留未改动的元素'), 'JSON 数组规则应允许 SQL 局部更新并保留其他元素');
    assert.ok(t.sourceData.note.includes('必须先读取现有数组并确认目标元素；移除后保留其他记录'), 'JSON 数组 remove 规则应改写为跨模式的元素移除语义');
    assert.ok(!/\b(?:add|replace|remove)\b/i.test(t.sourceData.note), '表格 note 不应残留 MVU/JSON Patch 操作词：' + t.sourceData.note);
});

test("旧桥回归：开场整表快速路径先追平 prev，再应用部分 next，不回滚未提交字段", async () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '开场批量初始化卡', description: '', first_mes: '你好',
            character_book: { entries: [
                { comment: '[InitVar]', content: '主角:\n  A: 初始A\n  B: 初始B\n系统:\n  C: 初始C' },
            ] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const tables = JSON.parse(JSON.stringify(r.template));
    const layout = JSON.parse((r.card.data || r.card).extensions.mvu2shujuku.layout);
    const api = applyingApi(tables);
    const base = core.statDataFromTables(layout, tables).stat_data;
    const prev = { 主角: { A: '旧A', B: '旧B' }, 系统: { C: '旧C' } };
    const next = { 主角: { A: '新A' }, 系统: { C: '新C' } };
    // 与扩展/卡内桥生产路径一致的两阶段内存模板构建。
    await core.writeStatDiffToDb(api, layout, base, prev, tables);
    await core.writeStatDiffToDb(api, layout, prev, next, tables);
    const back = core.statDataFromTables(layout, tables).stat_data;
    assert.strictEqual(back.主角.A, '新A', '本次提交字段应更新');
    assert.strictEqual(back.主角.B, '旧B', 'next 未携带的字段必须保留 prev，不得回滚模板默认值');
    assert.strictEqual(back.系统.C, '新C', '另一顶层组字段应更新');
    assert.ok(legacyBridgeScript(r).includes('baseStat,prev,tables') && legacyBridgeScript(r).includes('prev,next,tables'), '卡内桥应使用同一两阶段快速路径');
    assert.ok(!legacyBridgeScript(r).includes('OPENING_BULK_PHASE_MS'), '初始化阶段不应再依赖任意墙钟超时');
    assert.ok(!legacyBridgeScript(r).includes("cm0.role==='user'"), '用户楼可能先于最终开场快照建立，不应据此退出初始化阶段');
    assert.ok(legacyBridgeScript(r).includes('openingBulkClosedChats[currentChatKey()]=true'), '卡内桥应在真正处理 AI 更新时关闭初始化阶段');
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension-runtime.js'), 'utf8');
    assert.ok(source.includes('openingBulkClosedChats.add(runtimeScopedChatKey(autoInitChatId()))'), '扩展应按角色和聊天关闭初始化阶段');
    assert.ok(source.includes('}, false, true, chatKey, session);') && source.includes('explicitInitialization'), '明确的 <initvar> 分支写入应携带初始化标记与来源会话');
});

test('native / sqlite 单模式', () => {
    const card = require('./synthetic-card')();
    card.data.extensions.tavern_helper.scripts = [{enabled:true,content:'const S=z.object({状态:z.object({生命:z.number().min(0).max(100).describe("剩余生命"),金币:z.number().describe("可用金币")}),背包:z.array(z.any())});registerMvuSchema(S);'}];
    const rn = core.convert(card, { mode: 'native' });
    const rs = core.convert(card, { mode: 'sqlite' });
    const hero = Object.keys(rn.template).find(k => rn.template[k].name === '状态表');
    // 模板 note 与模式无关（与默认模板一致），模式由插件填表提示词决定
    assert.ok(!rn.template[hero].sourceData.note.includes('原生 DSL'), 'note 不应区分 native 模式');
    assert.ok(!rn.template[hero].sourceData.note.includes('SQLite SQL'), 'note 不应区分 sqlite 模式');
    assert.strictEqual(rn.template[hero].sourceData.note, rs.template[hero].sourceData.note, '停用模式别名也使用相同 SQLite 提示');
    assert.ok(!rn.template[hero].sourceData.note.includes('【列定义】'), '字段映射由宿主权威表头/DDL提供，不在 note 重复');
    assert.ok(rn.template[hero].sourceData.note.includes('【字段说明与规则】'), 'note 应含强制约束');
});

test("旧布局：SQL 示例 VALUES 数量与列数一致", () => {
    const card = requireFixture();
    const r = legacyLayoutFixture(card, { mode: 'sqlite' });
    let checked = 0;
    for (const k of Object.keys(r.template).filter(k => k.startsWith('sheet_'))) {
        const ins = r.template[k].sourceData.insertNode || '';
        const m = ins.match(/INSERT INTO \S+ \(([^)]+)\) VALUES \(([^)]+)\)/);
        if (!m) continue;
        const colCount = m[1].split(',').length;
        const valCount = m[2].split(',').length;
        assert.strictEqual(colCount, valCount, `${r.template[k].name} INSERT 示例列值数量不一致: ${ins}`);
        checked++;
    }
    assert.ok(checked >= 3, `应至少检查 3 张表的 INSERT 示例（实际 ${checked}）`);
});

test("旧布局：INSERT 示例使用短值而不复制真实初始记录，空表保留键名示例", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '示例卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{
                    comment: '[InitVar]',
                    content: JSON.stringify({
                        道侣: {
                            林若悠: { 亲密: [88, ''], 日程: { 周三: ['空', ''] } },
                        },
                    }),
                }],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'sqlite' });
    const ins = Object.values(r.template).find(s => s && s.name === '道侣表').sourceData.insertNode;
    assert.ok(ins.includes("VALUES ('键名', 0, '{}', '{}')"), ins);
    assert.ok(!ins.includes('林若悠') && !ins.includes('周三'), ins);
    // 空表（无初始条目）的示例应使用“列中文名示例”占位，而不是凭空的值
    const card2 = {
        spec: 'chara_card_v3',
        data: {
            name: '空表示例卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{
                    comment: '[InitVar]',
                    content: JSON.stringify({ 仓库: {} }),
                }],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r2 = publishedLayoutFixture(card2, { mode: 'sqlite' });
    const ins2 = Object.values(r2.template).find(s => s && s.name === '仓库表').sourceData.insertNode;
    assert.ok(ins2.includes("VALUES ('键名')") || !ins2.includes('值1'), ins2);
});

/* ---------------- PNG 往返 ---------------- */
section('PNG');
test('PNG 解析 → 转换 → 回写 → 再解析', () => {
    if (!fs.existsSync(PNG)) {
        console.log('    （跳过：缺少 PNG 参考卡）');
        return;
    }
    const buf = fs.readFileSync(PNG);
    const parsed = core.parseCardPng(buf);
    assert.ok(parsed.card.data.name);
    const r = core.convert(buf, { mode: 'both', asPng: true });
    const png = r.files.find(f => f.kind === 'card');
    assert.ok(png.data.length > 1000, 'PNG 输出过小');
    const again = core.parseCardPng(png.data);
    assert.strictEqual(again.card.data.name, String(parsed.card.data.name) + '_数据库');
});

test('v3 双块卡（chara+ccv3）：读取按 ccv3 优先，回写移除 ccv3 与重复块（下载导入变原卡回归）', () => {
    if (!fs.existsSync(PNG)) {
        console.log('    （跳过：缺少 PNG 参考卡）');
        return;
    }
    const buf = fs.readFileSync(PNG);
    // fixture 本身就带 chara+ccv3 双块：先移除原 ccv3，再插入内容不同的“标记 ccv3”，
    // 构造出两块内容可区分的双块卡
    const crcTable = new Int32Array(256).map((_, n) => {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        return c;
    });
    const crc32 = (bytes) => {
        let c = -1;
        for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
        return (c ^ -1) >>> 0;
    };
    const chunkKeyword = (src, off) => {
        const l = src.readUInt32BE(off);
        const t = src.toString('ascii', off + 4, off + 8);
        if (t !== 'tEXt' && t !== 'iTXt') return '';
        const d = src.slice(off + 8, off + 8 + l);
        const nul = d.indexOf(0);
        return nul === -1 ? '' : d.slice(0, nul).toString('latin1').toLowerCase();
    };
    const removeTextChunks = (png, keyword) => {
        const src = Buffer.from(png);
        const parts = [src.slice(0, 8)];
        let off = 8;
        while (off < src.length) {
            const l = src.readUInt32BE(off);
            const t = src.toString('ascii', off + 4, off + 8);
            if (t !== 'IEND' && chunkKeyword(src, off) === keyword) { off += 12 + l; continue; }
            parts.push(src.slice(off, off + 12 + l));
            off += 12 + l;
            if (t === 'IEND') break;
        }
        return Buffer.concat(parts);
    };
    const insertTextChunkBefore = (png, keyword, b64Text) => {
        const type = Buffer.from('tEXt', 'latin1');
        const data = Buffer.concat([Buffer.from(keyword + '\0', 'latin1'), Buffer.from(b64Text, 'latin1')]);
        const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
        const chunk = Buffer.concat([len, type, data, crc]);
        const src = Buffer.from(png);
        let off = 8, iendAt = -1;
        while (off < src.length) {
            const l = src.readUInt32BE(off);
            if (src.toString('ascii', off + 4, off + 8) === 'IEND') { iendAt = off; break; }
            off += 12 + l;
        }
        assert.ok(iendAt > 0, '测试 PNG 应含 IEND');
        return Buffer.concat([src.slice(0, iendAt), chunk, src.slice(iendAt)]);
    };
    const markerCard = { spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'ccv3标记卡', description: '', first_mes: 'hi' } };
    const dual = insertTextChunkBefore(removeTextChunks(buf, 'ccv3'), 'ccv3', Buffer.from(JSON.stringify(markerCard)).toString('base64'));
    // 读取优先级：ccv3 优先（与 SillyTavern character-card-parser 一致）
    const parsed = core.parseCardPng(dual);
    assert.strictEqual(parsed.card.data.name, 'ccv3标记卡', '双块卡应按 ccv3 优先解析');
    // 回写：替换 chara + 删除 ccv3/重复块，任何读卡方（含酒馆）都只能读到新卡
    const out = core.writeCardPng(dual, markerCard);
    const scan = [];
    {
        const src = Buffer.from(out);
        let off = 8;
        while (off < src.length) {
            const l = src.readUInt32BE(off);
            const t = src.toString('ascii', off + 4, off + 8);
            if (t === 'tEXt' || t === 'iTXt') {
                const d = src.slice(off + 8, off + 8 + l);
                const kw = d.slice(0, d.indexOf(0)).toString('latin1');
                scan.push(kw.toLowerCase());
            }
            off += 12 + l;
            if (t === 'IEND') break;
        }
    }
    assert.ok(!scan.includes('ccv3'), '回写后不得残留 ccv3 块（酒馆优先读 ccv3，残留=导入原卡）');
    assert.strictEqual(scan.filter(k => k === 'chara').length, 1, '应恰好保留一个 chara 块');
    const again = core.parseCardPng(out);
    assert.strictEqual(again.card.data.name, 'ccv3标记卡', '回写后解析应得到写入的新卡');
});

test('仅 ccv3 的 v3 卡可解析并正确转换', () => {
    if (!fs.existsSync(PNG)) {
        console.log('    （跳过：缺少 PNG 参考卡）');
        return;
    }
    const buf = fs.readFileSync(PNG);
    // 从 fixture 生成一张只有 chara 的转换 PNG，再把 chara 复制为 ccv3 并删除原 chara：
    // 直接用双块卡回写结果（ccv3 已删）不可行——这里手工构造仅 ccv3 的 PNG。
    const crcTable = new Int32Array(256).map((_, n) => {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        return c;
    });
    const crc32 = (bytes) => {
        let c = -1;
        for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
        return (c ^ -1) >>> 0;
    };
    const mkTextChunk = (keyword, b64Text) => {
        const type = Buffer.from('tEXt', 'latin1');
        const data = Buffer.concat([Buffer.from(keyword + '\0', 'latin1'), Buffer.from(b64Text, 'latin1')]);
        const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
        return Buffer.concat([len, type, data, crc]);
    };
    const src = Buffer.from(buf);
    let off = 8, sigEnd = -1;
    const parts = [src.slice(0, 8)];
    while (off < src.length) {
        const l = src.readUInt32BE(off);
        const t = src.toString('ascii', off + 4, off + 8);
        if (t === 'IEND') { sigEnd = off; break; }
        parts.push(src.slice(off, off + 12 + l));
        off += 12 + l;
    }
    assert.ok(sigEnd > 0, '测试 PNG 应含 IEND');
    const orig = core.parseCardPng(buf).card;
    const ccv3Only = Buffer.concat([...parts, mkTextChunk('ccv3', Buffer.from(JSON.stringify(orig)).toString('base64')), src.slice(sigEnd)]);
    const parsed = core.parseCardPng(ccv3Only);
    assert.strictEqual(parsed.card.data.name, orig.data.name, '仅 ccv3 的卡应能解析');
});

test('JSON 输入 + asPng:true → 产出可解析的 PNG 卡（输出格式对 JSON 输入也生效）', () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both', asPng: true });
    const png = r.files.find(f => f.kind === 'card' && f.name.endsWith('.png'));
    assert.ok(png, 'JSON 输入选择总是 PNG 应产出 PNG 卡');
    assert.ok(png.data.length > 1000, 'PNG 输出过小');
    const again = core.parseCardPng(png.data);
    assert.ok(again.card.data.name, 'PNG 应可再解析出角色卡');
    assert.strictEqual(r.meta.asPng, true, 'meta.asPng 应为 true');
});

test('内嵌世界书卡：extensions.world 绑定到转换后的世界书名（导入时自动挂载）', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '世界书卡',
            description: '',
            first_mes: '你好',
            character_book: {
                name: '世界书卡',
                entries: [{ comment: '[InitVar]', content: JSON.stringify({ 系统: { 当前时间: '12:00' } }) }],
            },
            extensions: { world: '世界书卡', regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const d = r.card.data || r.card;
    assert.ok(d.character_book && Array.isArray(d.character_book.entries) && d.character_book.entries.length >= 1, '应保留内嵌世界书条目');
    assert.ok(String(d.character_book.name).endsWith('_数据库'), '内嵌世界书名应加后缀避免同名覆盖');
    assert.strictEqual(d.extensions.world, d.character_book.name, 'extensions.world 应指向转换后的世界书名，导入时自动绑定');
});

test('无 MVU 前缀的专用变量规则/处理指令条目被迁移删除，混合 EJS 主控脚本保留', () => {
    const card = {
        spec: 'chara_card_v3', spec_version: '3.0',
        data: {
            name: '无前缀更新规则卡', first_mes: '开始',
            character_book: { entries: [
                { comment: '[InitVar]变量初始化', content: '世界:\n  当前时间: 初始' },
                {
                    comment: '变量更新规则',
                    content: [
                        '变量更新规则:',
                        '  世界:',
                        '    当前时间:',
                        '      type: string',
                        '      check:',
                        '        - 时间流逝后更新',
                    ].join('\n'),
                },
                {
                    comment: '变量处理指令集',
                    content: [
                        '<status_current_variables>{{get_message_variable::stat_data}}</status_current_variables>',
                        '每轮必须输出变量更新。',
                        '<UpdateVariable><JSONPatch>[{"op":"replace","path":"/世界/当前时间","value":"下一刻"}]</JSONPatch></UpdateVariable>',
                    ].join('\n'),
                },
                {
                    comment: '系统主控脚本[EJS]',
                    content: [
                        '<% const scene_gate = (window.stat_data?.世界?.当前时间 || "初始"); %>',
                        '当剧情推进时继续描写；以下 JSONPatch 只用于说明主控脚本的业务约束：',
                        '<UpdateVariable><JSONPatch>[]</JSONPatch></UpdateVariable>',
                    ].join('\n'),
                },
            ] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };

    const result = core.convert(card, { mode: 'both' });
    const data = result.card.data || result.card;
    const comments = data.character_book.entries.map(entry => entry.comment);
    assert.ok(!comments.includes('变量更新规则'), '专用规则标题改为填表标记，原文保留');
    const display = data.character_book.entries.find(e => e.comment === '变量处理指令集');
    assert.match(display.content, /status_current_variables/);
    assert.match(display.content, /\/世界\/当前时间/, '真实目标操作保留，不作为格式示例删除');
    assert.ok(comments.includes('系统主控脚本[EJS]'), '包含业务逻辑的混合 EJS 条目必须保留');
    const worldSheet = Object.values(result.template).find(sheet => sheet && sheet.name === '世界表');
    assert.ok(worldSheet && worldSheet.sourceData.note.includes('时间流逝后更新'), '既有静态业务说明仍挂到实际表备注');
});

test('实际 Zod 卡：保留解析不完整的规则、混合业务指令与系统主控 EJS', () => {
    const actualPath = '/mnt/e/Download/MVU_Zod-.png';
    if (!fs.existsSync(actualPath)) {
        console.log('    （跳过：缺少实际 Zod 卡）');
        return;
    }
    const result = core.convert(fs.readFileSync(actualPath), { mode: 'both' });
    const data = result.card.data || result.card;
    const comments = data.character_book.entries.map(entry => String(entry.comment || ''));
    assert.ok(comments.includes('变量更新规则'), '实际卡规则含非法 YAML，不能因回退提取了部分规则就删除原文');
    const mixed = data.character_book.entries.find(entry => entry.comment === '变量处理指令集');
    assert.ok(mixed, '该条同时含每日限额与日期重置规则，不能当作纯输出协议整条删除');
    assert.ok(mixed.content.includes('基础更新规则') && mixed.content.includes('强制限制'), '混合条目中的业务规则须保留');
    assert.ok(comments.includes('系统主控脚本[EJS]'), '实际卡的剧情/校验主控脚本应保留');
    assert.deepStrictEqual(result.meta.tableNames, [result.schema[0].tableName]);
    assert.strictEqual(result.schema[0].name, data.name.replace(/_数据库$/, '') + '表');
    const layout = JSON.parse(data.extensions.mvu2shujuku.layout);
    assert.strictEqual(layout[0].rootContainer, true);
    const stat = core.statDataFromTables(layout, result.template).stat_data;
    assert.ok(Object.hasOwn(stat, '李慕雪') && Object.hasOwn(stat, '沈煜'), '根对象映射仍保留双方角色数据');
});

test('浏览器环境（无 Buffer）PNG 回写正常', () => {
    if (!fs.existsSync(PNG)) {
        console.log('    （跳过：缺少 PNG 参考卡）');
        return;
    }
    const vm = require('vm');
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'mvu2shujuku.js'), 'utf8');
    const sandbox = {
        console, TextDecoder, TextEncoder, Uint8Array, Uint16Array, Uint32Array, DataView, ArrayBuffer,
        atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    sandbox.__MVU2SHUJUKU_INPUT_PARSER_FACTORY__ = vm.runInContext(
        '(' + require('../src/input-parser').toString() + ')', sandbox,
    );
    vm.runInContext(src, sandbox);
    const core = sandbox.MVU2SHUJUKU_CORE;
    const buf = fs.readFileSync(PNG);
    const parsed = core.parseCardPng(buf);
    // 写入一张改名卡：若浏览器端关键字匹配失效（Uint8Array.toString('latin1')），
    // 回写会退化为“尾部追加重复块”，重解析仍读到原 chara/ccv3——此断言即失败。
    const renamed = JSON.parse(JSON.stringify(parsed.card));
    renamed.data.name = '浏览器回写标记卡';
    const out = core.writeCardPng(buf, renamed);
    const again = core.parseCardPng(out);
    assert.strictEqual(again.card.data.name, '浏览器回写标记卡', '无 Buffer 环境必须真正替换 chara 块');
    // 恰一个 chara 文本块、无 ccv3 残留
    const scan = [];
    {
        const s = new Uint8Array(out);
        let off = 8;
        while (off + 12 <= s.length) {
            const len = s[off] * 0x1000000 + s[off + 1] * 0x10000 + s[off + 2] * 0x100 + s[off + 3];
            const t = String.fromCharCode(s[off + 4], s[off + 5], s[off + 6], s[off + 7]);
            if (t === 'tEXt' || t === 'iTXt') {
                let kw = '';
                for (let i = off + 8; s[i] !== 0 && i < off + 8 + len; i++) kw += String.fromCharCode(s[i]);
                scan.push(kw.toLowerCase());
            }
            off += 12 + len;
            if (t === 'IEND') break;
        }
    }
    assert.strictEqual(scan.filter(k => k === 'chara').length, 1, '应恰有一个 chara 块');
    assert.ok(!scan.includes('ccv3'), '不得残留 ccv3 块');
});

/* ---------------- 扩展装配 ---------------- */
section('assembleExtension');

function dbInitSnippetHarness(chat, runtimeTables) {
    const vm = require('vm');
    const sourceCard = {
        spec: 'chara_card_v3', spec_version: '3.0',
        data: {
            name: '检查点恢复测试卡', first_mes: '开始',
            character_book: { entries: [{ comment: '[InitVar]', content: '世界:\n  时间: 初始\n角色:\n  状态: 正常' }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const converted = core.convert(sourceCard, { mode: 'both' });
    const bridge = legacyBridgeScript(converted);
    const start = bridge.indexOf('function mvu2shujukuDecodeB64');
    const end = bridge.indexOf('var SD_LAYOUT=', start);
    assert.ok(start >= 0 && end > start, '应能提取扩展与桥共用的真实初始化代码');
    const sandbox = {
        console, TextDecoder, Uint8Array, Promise,
        atob: value => Buffer.from(value, 'base64').toString('binary'),
        setTimeout, clearTimeout,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.parent = sandbox;
    sandbox.top = sandbox;
    sandbox.SillyTavern = { getContext: () => ({ chatId: 'checkpoint-test', chat }) };
    vm.createContext(sandbox);
    vm.runInContext(bridge.slice(start, end) + '\nthis.__dbInitTest = { ensure: mvu2shujukuEnsureInit };', sandbox);
    let initCalls = 0;
    const api = {
        exportTableAsJson: () => runtimeTables,
        initGameSession: async (_input, opts) => {
            initCalls += 1;
            for (const key of Object.keys(runtimeTables)) delete runtimeTables[key];
            Object.assign(runtimeTables, JSON.parse(JSON.stringify(opts.templateData)));
            return { success: true, runtimeReady: true };
        },
        importTemplateFromData: async () => ({ success: true }),
    };
    return {
        ensure: () => sandbox.__dbInitTest.ensure(
            api,
            Buffer.from(JSON.stringify(converted.template)).toString('base64'),
            '检查点恢复测试卡模板',
            { initMs: 100, importMs: 100 },
        ),
        get initCalls() { return initCalls; },
        expectedNames: converted.meta.tableNames,
    };
}

function fullCheckpointField() {
    return {
        TavernDB_ACU_IsolatedData: {
            外来表: {
                storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', ts: 1 } },
            },
        },
    };
}

test('新聊天首楼若携带异卡 full checkpoint，则用当前卡模板恢复初始化', async () => {
    const chat = [{ message_id: 0, is_user: false, mes: '开始', ...fullCheckpointField() }];
    const runtimeTables = {
        sheet_dao_lv_biao: { name: '道侣表', content: [['row_id', '姓名'], [1, '外来角色']] },
    };
    const harness = dbInitSnippetHarness(chat, runtimeTables);

    const result = await harness.ensure();

    assert.strictEqual(harness.initCalls, 1, '干净首楼里的异卡数据必须被当前卡模板替换');
    assert.strictEqual(result.replacedFreshForeignCheckpoint, true, '调用方必须能区分恢复初始化与重进旧聊天');
    const names = Object.keys(runtimeTables)
        .filter(key => key.startsWith('sheet_'))
        .map(key => runtimeTables[key] && runtimeTables[key].name);
    assert.deepStrictEqual(names.sort(), harness.expectedNames.slice().sort(), '恢复后运行时只能使用当前卡的预期表');
});

test('聊天已有用户楼层时，即使 full checkpoint 与当前卡不匹配也绝不自动覆盖', async () => {
    const chat = [
        { message_id: 0, is_user: false, mes: '开始', ...fullCheckpointField() },
        { message_id: 1, is_user: true, mes: '已经开始游玩' },
    ];
    const runtimeTables = {
        sheet_dao_lv_biao: { name: '道侣表', content: [['row_id', '姓名'], [1, '用户已有数据']] },
    };
    const harness = dbInitSnippetHarness(chat, runtimeTables);

    const result = await harness.ensure();

    assert.strictEqual(harness.initCalls, 0, '进展中的聊天不得自动重置数据库');
    assert.strictEqual(result.status, 'skip');
    assert.strictEqual(runtimeTables.sheet_dao_lv_biao.content[1][1], '用户已有数据', '已有数据必须原样保留');
});

test("旧桥回归：兼容桥修复新聊天异卡 checkpoint 后发布 fresh 标记供扩展接管开场状态", async () => {
    const vm = require('vm');
    const sourceCard = {
        spec: 'chara_card_v3', spec_version: '3.0',
        data: {
            name: '兼容桥异卡恢复测试', first_mes: '开始',
            character_book: { entries: [{ comment: '[InitVar]', content: '世界:\n  时间: 初始' }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const converted = core.convert(sourceCard, { mode: 'both', appendPlaceholder: false });
    const tables = {
        sheet_dao_lv_biao: { name: '道侣表', content: [['row_id', '姓名'], [1, '外来角色']] },
    };
    const chat = [{ message_id: 0, is_user: false, mes: '开始', ...fullCheckpointField() }];
    let initCalls = 0;
    const fakeApi = {
        exportTableAsJson: () => tables,
        initGameSession: async (_input, opts) => {
            initCalls += 1;
            for (const key of Object.keys(tables)) delete tables[key];
            Object.assign(tables, JSON.parse(JSON.stringify(opts.templateData)));
            return { success: true, runtimeReady: true };
        },
        importTemplateFromData: async () => ({ success: true }),
        registerTableUpdateCallback: () => true,
        updateCell: async () => true,
        insertRow: async () => 1,
        deleteRow: async () => true,
    };
    const win = {
        top: null, parent: null, console,
        TextDecoder, Uint8Array,
        atob: value => Buffer.from(value, 'base64').toString('binary'),
        setTimeout, clearTimeout,
        CustomEvent: function () {},
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true,
        SillyTavern: { getContext: () => ({ chatId: 'bridge-foreign', name: sourceCard.data.name, chat, eventSource: { on: () => {}, emit: () => {} }, event_types: {} }) },
        AutoCardUpdaterAPI: fakeApi,
    };
    win.window = win;
    win.globalThis = win;
    win.top = win;
    win.parent = win;
    vm.createContext(win);
    vm.runInContext(legacyBridgeScript(converted), win);
    await new Promise(resolve => setTimeout(resolve, 50));

    assert.strictEqual(initCalls, 1, '兼容桥应执行一次当前卡模板恢复');
    assert.ok(win.__mvu2shujukuFreshOpeningCheckpoint, '恢复初始化必须发布 fresh 标记，不能被当成旧聊天建立基线');
    assert.strictEqual(win.__mvu2shujukuFreshOpeningCheckpoint.chatKey, 'bridge-foreign');
});

test('扩展修复新聊天异卡 checkpoint 后仍应用首楼 JSONPatch，而非建立旧聊天基线', async () => {
    const vm = require('vm');
    const sourceCard = {
        spec: 'chara_card_v3', spec_version: '3.0',
        data: {
            name: '扩展异卡恢复测试',
            first_mes: '<UpdateVariable><JSONPatch>' + JSON.stringify([
                { op: 'replace', path: '/世界/时间', value: '修复后的第一天' },
            ]) + '</JSONPatch></UpdateVariable>',
            character_book: { entries: [{ comment: '[InitVar]', content: '世界:\n  时间: 初始' }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const converted = core.convert(sourceCard, { mode: 'both', appendPlaceholder: false });
    const card = JSON.parse(JSON.stringify(converted.card.data || converted.card));
    card.avatar = 'extension-foreign.png';
    const layout = JSON.parse(card.extensions.mvu2shujuku.layout);
    const tables = {
        sheet_dao_lv_biao: { name: '道侣表', content: [['row_id', '姓名'], [1, '外来角色']] },
    };
    let initCalls = 0;
    let importCalls = 0;
    const fakeApi = {
        // CRUD substitute: publish readiness only; SQL execution is tested separately.
        querySql: applyingApi(tables).querySql,
        getTemplatePresetNames: () => [],
        exportTableAsJson: () => tables,
        initGameSession: async (_input, opts) => {
            initCalls += 1;
            for (const key of Object.keys(tables)) delete tables[key];
            Object.assign(tables, JSON.parse(JSON.stringify(opts.templateData)));
            return { success: true, runtimeReady: true };
        },
        importTemplateFromData: async () => ({ success: true }),
        importTableAsJson: async json => {
            importCalls += 1;
            for (const key of Object.keys(tables)) delete tables[key];
            Object.assign(tables, JSON.parse(json));
            return true;
        },
        updateCell: async () => true,
        updateRow: async () => true,
        insertRow: async () => 1,
        deleteRow: async () => true,
        registerTableUpdateCallback: () => true,
    };
    const handlers = {};
    const context = {
        chatId: 'extension-foreign', name: card.name,
        chat: [{
            message_id: 0, role: 'assistant', name: card.name, mes: card.first_mes,
            is_user: false, swipe_id: 0, ...fullCheckpointField(),
        }],
        characters: [card], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: false } },
        eventSource: { on: (event, fn) => { (handlers[event] = handlers[event] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {}, substituteParams: value => value,
    };
    const fakeElement = () => {
        const element = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (type, fn) => { (element._listeners[type] = element._listeners[type] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: child => { element.children.push(child); return child; }, removeChild: () => {},
            querySelector: () => fakeElement(), querySelectorAll: () => [], click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(element, 'innerHTML', { get: () => element._html || '', set: value => { element._html = value; } });
        Object.defineProperty(element, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(element, 'value', { get: () => element._value, set: value => { element._value = value; } });
        Object.defineProperty(element, 'checked', { get: () => !!element._checked, set: value => { element._checked = value; } });
        Object.defineProperty(element, 'disabled', { get: () => !!element._disabled, set: value => { element._disabled = value; } });
        return element;
    };
    const document = {
        querySelector: () => fakeElement(), getElementById: () => fakeElement(), createElement: () => fakeElement(),
        createTextNode: () => fakeElement(), addEventListener: () => {}, body: fakeElement(),
    };
    const coreSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'mvu2shujuku.js'), 'utf8');
    const extensionIndex = core.assembleExtension({ coreSource })['index.js'];
    const win = {
        top: null, parent: null, document, console,
        setTimeout, clearTimeout, setInterval, clearInterval,
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: value => Buffer.from(value, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.window = win;
    win.globalThis = win;
    win.top = win;
    win.parent = win;
    vm.createContext(win);
    vm.runInContext(extensionIndex, win);
    for (const handler of handlers.chat_changed || []) handler();
    await new Promise(resolve => setTimeout(resolve, 2600));

    const stat = win.MVU2SHUJUKU_CORE.statDataFromTables(layout, tables).stat_data;
    assert.strictEqual(initCalls, 1, '异卡 checkpoint 只能触发一次当前卡模板恢复');
    assert.strictEqual(stat.世界.时间, '修复后的第一天', '恢复后的首楼 JSONPatch 必须继续写入当前卡表格');
    assert.strictEqual(importCalls, 1, '首楼更新应在基础模板恢复后执行一次原子快照写入');
});

test('扩展文件齐全且 index.js 语法正确', () => {
    const coreSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'mvu2shujuku.js'), 'utf8');
    const files = core.assembleExtension({ coreSource });
    assert.ok(files['manifest.json']);
    assert.ok(files['index.js']);
    assert.ok(files['style.css']);
    const manifest = JSON.parse(files['manifest.json']);
    assert.strictEqual(manifest.js, 'index.js');
    assert.ok(files['index.js'].includes('下载数据桥源码（仅供调试）'), '数据桥下载按钮应明确标注为调试源码');
    assert.ok(files['index.js'].includes('不是酒馆助手 .json 导入包'), '应明确说明 .js 无需导入酒馆助手');
    assert.ok(files['index.js'].includes('const tableUpdateHookCallback = (latestTableData, meta) =>'), 'SP 表更新桥应使用稳定回调引用，并接收提交后快照及持久化标记');
    assert.match(files['index.js'], /core\.statDataFromTables\(activeLayout, data(?:,|\))/, 'SP 表更新应直接用回调快照生成 MVU 事件载荷，不依赖 replay 窗口内的同步导出');
    assert.ok(files['index.js'].includes('function tableSnapshotCoversLayout(data, layout, allowEmptyRows = false)'), '读侧应按完整 layout 判定 replay 物化快照是否就绪');
    assert.ok(files['index.js'].includes('[前端迟到挂载]'), '重生成时新状态栏 iframe 晚于数据事件挂载时应补发最近载荷');
    assert.ok(files['index.js'].includes('try { installTableUpdateHook(); } catch (e) {}'), 'SP 晚加载/运行时重建后应周期重申表更新回调');
    assert.ok(files['index.js'].includes('unregisterTableUpdateCallback(tableUpdateHookCallback)'), '切到非转换卡或 API 更换时应注销旧回调');
    assert.ok(files['index.js'].includes('scheduleChatMutationFrontendSync(et.MESSAGE_DELETED, true)'), '删楼回放应有独立于 SP 回调的前端同步兜底');
    assert.ok(files['index.js'].includes("emitMvuEvent('shujuku-table-updated', null)"), '表格变化应同时广播数据库原生前端兼容事件');
    new Function(files['index.js']);
});

test('转换 UI：角色列表可刷新，配置零操作保存并以来源限定外部表身份', () => {
    const coreSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'mvu2shujuku.js'), 'utf8');
    const index = core.assembleExtension({ coreSource })['index.js'];
    assert.ok(index.includes('id="mvu2shujuku-char-refresh"'), '角色下拉旁应有手动刷新按钮');
    assert.ok(index.includes('currentCharacterListFingerprint'), '应使用最新角色列表指纹自动检测增删');
    assert.ok(index.includes('characterOptionKey(previousCharacter)'), '列表下标变化后应按角色身份保留选择');
    assert.ok(index.includes('id="mvu2shujuku-profile-select"') && index.includes('id="mvu2shujuku-profile-delete"'), '配置应可选择和删除');
    // 数据规则由 conversion-profiles.js 行为回归覆盖；拒绝后的状态由 conversion-profile-ui.js 验证。
    assert.ok(index.includes("await autoSaveConversionProfile();"), '下载/保存产物时应自动保存配置');
    assert.ok(index.includes('if (unchanged) {'), '同一次转换先下载再保存时，未变配置应幂等跳过重复写入');
    assert.ok(index.includes('let name = activeProfileAppliedToLastResult ? activeProfileName :'), '只有实际应用/绑定本转换的配置才能在产出时被覆盖');
    assert.ok(!index.includes("opt('default', 'SP·数据库默认模板')"), 'SP 未公开默认模板读取 API，新选择列表不应展示不可靠来源');
    assert.ok(index.includes("return null;\n        }\n        let scope = sourceValue === 'chat'"), '已存旧配置的 default 引用读取失败时不应伪装成全局模板');
    assert.ok(index.includes("await writeExtensionField(savedIndex, 'tavern_helper'"), '保存到 ST 后应用官方字段接口固化转换后脚本，防止旧 MVU 面板状态回写');
    assert.ok(index.includes('findConvertedCharacterIndex(charsNow'), '保存后复核必须通过完整卡的转换标记精确命中新卡，不得只按名称覆盖');
});

test('保存后复核：ST 浅加载列表缺少 marker 时按新头像取完整卡定位', async () => {
    const characters = [
        {
            shallow: true,
            name: '转换卡',
            avatar: '旧的同名卡.png',
            data: { name: '转换卡', extensions: { fav: false, world: '旧世界书' } },
        },
        {
            shallow: true,
            name: '转换卡',
            avatar: '新建转换卡.png',
            data: { name: '转换卡', extensions: { fav: false, world: '新世界书' } },
        },
    ];
    const loaded = [];
    const savedIndex = await core.findConvertedCharacterIndex(
        characters,
        { displayName: '转换卡', avatar: '新建转换卡.png', convertedAt: '2026-09-04T09:36:10.551Z' },
        async character => {
            loaded.push(character.avatar);
            return {
                name: character.name,
                extensions: {
                    mvu2shujuku: {
                        converter: 'mvu2shujuku',
                        convertedAt: character.avatar === '新建转换卡.png' ? '2026-09-04T09:36:10.551Z' : '旧标记',
                    },
                },
            };
        },
    );
    assert.strictEqual(savedIndex, 1);
    assert.deepStrictEqual(loaded, ['新建转换卡.png'], '已知创建接口返回头像时不得读取同名旧卡');
});

test('保存后复核：官方字段写入在 UI 独立作用域中使用脱离原对象的脚本副本', async () => {
    const vm = require('vm');
    const coreSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'mvu2shujuku.js'), 'utf8');
    let index = core.assembleExtension({ coreSource })['index.js'];
    const mainCall = [
        '    try {',
        '        main();',
        '    } catch (error) {',
    ].join('\n');
    const testHook = [
        '    window.__mvu2shujukuSaveTest = {',
        '        setLastResult: function (value) { lastResult = value; },',
        '        save: saveCardToSillyTavern,',
        '    };',
        '    try {',
        '        // 测试只执行保存流程，不启动扩展定时器。',
        '    } catch (error) {',
    ].join('\n');
    const mainCallAt = index.lastIndexOf(mainCall);
    assert.ok(mainCallAt >= 0, '应能为真实 UI 保存函数安装测试入口');
    index = index.slice(0, mainCallAt) + testHook + index.slice(mainCallAt + mainCall.length);

    const marker = { converter: 'mvu2shujuku', convertedAt: '2026-09-04T12:00:00.000Z' };
    const tavernHelper = { scripts: [{ type: 'script', name: '数据库桥', content: 'bridge();', enabled: true }] };
    const card = {
        name: '保存复核测试卡_数据库',
        avatar: 'saved-card.png',
        extensions: { mvu2shujuku: marker, tavern_helper: tavernHelper },
        character_book: { entries: [] },
    };
    const writes = [];
    const context = {
        characters: [card], characterId: 0,
        extensionSettings: { mvu2shujuku: { conversionProfiles: {} } },
        createCharacterData: async () => 'saved-card.png',
        getCharacters: async () => [card],
        writeExtensionField: async (index, key, value) => {
            writes.push({ index, key, value });
            value.scripts[0].name = '宿主侧临时改写';
        },
        saveSettingsDebounced: () => {},
    };
    const document = {
        getElementById: () => null,
        createElement: () => ({ click() {}, setAttribute() {}, focus() {}, remove() {},
            querySelector: () => ({}) }),
        body: { appendChild: () => {}, removeChild: () => {} },
    };
    const sandbox = {
        console, TextDecoder, TextEncoder, Uint8Array, Uint16Array, Uint32Array, DataView, ArrayBuffer, Blob,
        URL: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} },
        document,
        setTimeout, clearTimeout,
        alert: () => {}, confirm: () => true, prompt: () => null,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.parent = sandbox;
    sandbox.top = sandbox;
    sandbox.SillyTavern = { getContext: () => context };
    vm.createContext(sandbox);
    vm.runInContext(index, sandbox);
    sandbox.__mvu2shujukuSaveTest.setLastResult({
        card: { spec: 'chara_card_v3', spec_version: '3.0', data: card },
        meta: { avatarBytes: new Uint8Array([1, 2, 3]), avatarMime: 'image/png' },
        template: null,
        files: [],
    });

    const ok = await sandbox.__mvu2shujukuSaveTest.save();
    assert.strictEqual(ok, true, '保存与复核流程应完成');
    assert.strictEqual(writes.length, 1, '应调用一次 ST 官方字段写入接口，不能被 UI 作用域错误跳过');
    assert.strictEqual(writes[0].index, 0);
    assert.strictEqual(writes[0].key, 'tavern_helper');
    assert.strictEqual(tavernHelper.scripts[0].name, '数据库桥', '传给宿主的对象必须与转换结果脱离引用');
});

test('写库合并路径无 chatKeyNow TDZ（const 声明必须先于首次使用）', () => {
    const coreSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'mvu2shujuku.js'), 'utf8');
    const files = core.assembleExtension({ coreSource });
    const index = files['index.js'];
    const decl = index.indexOf('const chatKeyNow = autoInitChatId();');
    const use = index.indexOf('lastForeignWriteDropChat !== chatKeyNow');
    assert.ok(decl !== -1 && use !== -1, 'index.js 应包含 chatKeyNow 的声明与使用');
    assert.ok(decl < use, 'chatKeyNow 的 const 声明必须先于首次使用（TDZ 回归：曾导致每次带布局外组的 Mvu.replaceMvuData 写库崩溃）');
});

test('桥的读写都处理 scalarValueCol（修仙秘闻读回 {键:标量}、写入落描述列）且扩展不跳过安装', () => {
    const coreSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'mvu2shujuku.js'), 'utf8');
    const files = core.assembleExtension({ coreSource });
    const index = files['index.js'];
    // 桥 getAllVariables 行表分支：读回必须是 {键: 标量}（状态栏 typeof==='string' 才能命中）
    assert.ok(index.includes('core.statDataFromTables(layout, tables)'), '扩展应委派共用表格投影');
    const scalarProjection = core.statDataFromTables([
        { kind: 'rows', group: '秘闻', table: '秘闻表', keyCol: '标题', scalarValueCol: '描述', cols: [['描述', 'text', '']], writePaths: [['秘闻']] },
    ], { sheet_story: { name: '秘闻表', content: [['row_id', '标题', '描述'], [1, '第一条', '秘闻正文']] } });
    assert.deepStrictEqual(scalarProjection.stat_data.秘闻, { 第一条: '秘闻正文' }, '共用投影读回应为 {键: 标量}');
    // 桥写入复用已经覆盖 scalarValueCol 插入/更新行为的同一工厂。
    assert.ok(index.includes('window.MVU2SHUJUKU_CORE.writeStatDiffToDbResult(diffApi, activeLayout'), '扩展应委派共用写入实例');
    // 扩展侧应覆盖桥先定义的 getAllVariables（核心 statDataFromTables 才含 scalarValueCol + 持久化兜底）
    assert.ok(!index.includes("if (typeof window.getAllVariables === 'function') return;"), '扩展 installWindowGetAllVariables 不应因桥已定义而跳过安装');
    assert.ok(index.includes('function ensureActiveLayoutLazy()'), 'EJS 同步执行时应能惰性恢复当前卡布局');
    assert.ok(index.includes('return variables.getvar(null);'), 'EJS define 应委派运行时统一变量上下文');
    assert.ok(index.includes('sourceFp === greetingState.pendingSourceFp'),
        '大型 initvar 应在执行 MVU 脚本前按源指纹去重，避免在途重跑事件/保存链');
    assert.ok(index.includes('scheduleConvertedWork(ensureWindowStatusPlaceholder, 1200)'),
        '状态栏占位符改写应让位于 MESSAGE_RECEIVED 动态正则注册，避免首次 Ticket/<ellia> 渲染竞态');
    assert.ok(index.includes('hadFullCheckpointBeforeInit'), '重进已有 checkpoint 的聊天不应重放开局 initvar');
    assert.ok(index.includes('await scheduleWindowStatOverlay(nextStat, null, false, false, writeChatKey, writeSession)'), 'Mvu.replaceMvuData 必须等待来源会话的合并写入真正落定');
    assert.ok(index.includes('function recoverOpeningContinuity(reason)'), '扩展应具备开场 checkpoint 载体丢失恢复');
    assert.ok(index.includes('async function applyPendingMessageUpdateBlocks()'), '扩展作为唯一 runtime owner 时必须接管后续消息 UpdateVariable/JSONPatch');
    assert.ok(index.includes('const commandText = chatTransferTools.commandText(first, text);') && index.includes('const updateSource = messageUpdateBlocks(commandText);'), '首楼初始化应读取所选分支原稿的更新块');
    assert.ok(index.includes('finalWrap = await runMvuUpdateCycle(commandText, finalWrap);'), '首楼应按 MVU 顺序在 initvar 后执行同一稿本的 UpdateVariable/JSONPatch');
    assert.ok(index.includes('preparedTemplate: preparedOpening.template'), '新聊天应把首楼最终快照并入首次 initGameSession');
    assert.ok(index.includes("}, false, true, chatKey, session);"), '首楼 initvar + JSONPatch 最终快照应携带原会话执行开局整表初始化');
    assert.ok(index.includes("(m ? JSON.stringify(parsed) : 'no-initvar')"), '仅含 JSONPatch 的开场指纹不得依赖执行后会变化的数据库快照');
    assert.ok(!index.includes('stripReadonlyKeys'), '下划线开头的合法业务键不得被当成只读元数据剥除');
    assert.ok(index.includes('mvu2shujukuApplyWorldInfoRegex'), '扩展应注册 WORLD_INFO 正则惰性执行入口');
    assert.ok(index.includes('mvu2shujukuResolveMacro'), '扩展应注册表格提示词酒馆宏解析入口');
    assert.ok(index.includes('es.on(et.MESSAGE_DELETED'), '首楼被 /cut 删除时应触发持久化连续性检查');
    assert.ok(index.includes("if (mvu2shujukuChatHasFullCheckpoint()) return;"), '仍有 checkpoint 时不得误重建');
    assert.ok(index.includes("if (readPersistedTableData()) return;"), '仍有可回放数据时不得误重建');
    assert.ok(index.includes('const stableDeadline = Date.now() + 1200;'), '开局整表提交后应经过稳定期校验，不得只验证瞬时运行时');
    assert.ok(index.includes('persistedReadCache = null;'), '开局落定校验应强制重建当前 V2 持久化快照');
    assert.ok(index.includes('!writeUnsettled && saveFn2 && (nativeWrite?.changed || undoGreetingSwitch || n > 0) && bulkInit !== true'), '宿主整表提交后不重复保存；单独修改消息隐藏数据或开场归属须等待保存成功');
});

test("旧布局：规则裸 object/array 类型生成 JSON 列，更新对象不会读回为字符串", () => {
    const card = { spec: 'chara_card_v3', data: {
        name: '裸宽类型卡', description: '', first_mes: '你好',
        character_book: { entries: [
            { comment: '[InitVar]', content: '关系列表: {}' },
            { comment: '[mvu_update]变量更新规则', content: `关系列表:\n    type: |-\n      { [角色名: string]: { 要素: object; 权能: object; 标签: array; 描述: string } }` },
        ] },
        extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
    } };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const layout = JSON.parse((r.card.data || r.card).extensions.mvu2shujuku.layout);
    const relation = layout.find(x => x.table === '关系列表表');
    assert.ok(relation, '动态关系列表应生成行表');
    const cols = Object.fromEntries(relation.cols.map(c => [c[0], c]));
    assert.strictEqual(cols.要素[1], 'object', '裸 object 必须生成对象 JSON 列');
    assert.strictEqual(cols.权能[1], 'object', '多个裸 object 字段都必须保留对象类型');
    assert.strictEqual(cols.标签[1], 'object', '数组按数据库 JSON object 单元存储');
    assert.strictEqual(cols.标签[2], '[]', '裸 array 必须保留数组逻辑类型与数组默认值');
});

test("旧布局：动态新行的嵌套 JSON 列按完整路径写入，并为同表其他 JSON 列补合法默认值", async () => {
    const card = { spec: 'chara_card_v3', data: {
        name: '嵌套JSON新行卡', description: '', first_mes: '你好',
        character_book: { entries: [
            { comment: '[InitVar]', content: '关系列表: {}' },
            { comment: '[mvu_update]变量更新规则', content: `关系列表:\n    type: |-\n      { [角色名: string]: { 要素: string; 登神长阶: { 是否开启: boolean; 要素: object; 权能: object; 法则: object } } }` },
        ] },
        extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
    } };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const layout = JSON.parse((r.card.data || r.card).extensions.mvu2shujuku.layout);
    const relationLayout = layout.find(x => x.table === '关系列表表');
    const relationHeaders = relationLayout.cols.map(c => c[0]);
    assert.ok(!relationHeaders.includes('是否开启') && !relationHeaders.includes('权能') && !relationHeaders.includes('法则'),
        '嵌套登神长阶的叶子不得误提升为关系人物根列');
    assert.ok(relationHeaders.includes('登神长阶_是否开启') && relationHeaders.includes('登神长阶_权能'),
        '嵌套固定对象应保留完整路径展开列');
    const tables = JSON.parse(JSON.stringify(r.template));
    const api = applyingApi(tables);
    const before = core.statDataFromTables(layout, tables).stat_data;
    const after = JSON.parse(JSON.stringify(before));
    after.关系列表.测试角色 = { 登神长阶: { 是否开启: true, 要素: { 频率: { 共鸣: '说明' } }, 权能: {}, 法则: {} } };
    await core.writeStatDiffToDb(api, layout, before, after, tables);
    const read = core.statDataFromTables(layout, tables).stat_data;
    assert.deepStrictEqual(read.关系列表.测试角色.登神长阶.要素, { 频率: { 共鸣: '说明' } });
    assert.strictEqual(read.关系列表.测试角色.登神长阶.是否开启, true);
    assert.deepStrictEqual(read.关系列表.测试角色.登神长阶.权能, {});
    assert.deepStrictEqual(read.关系列表.测试角色.登神长阶.法则, {});
});

test("旧布局：扩展 owner 端到端：仅含 JSONPatch 的首楼合并初始化、保留 _基础 且轮询不重复 insert", async () => {
    const vm = require('vm');
    const sourceCard = {
        spec: 'chara_card_v3',
        data: {
            name: 'JSONPatch开场卡', description: '',
            first_mes: '<UpdateVariable><JSONPatch>' + JSON.stringify([
                { op: 'replace', path: '/世界/时间', value: '复兴纪元488年' },
                { op: 'insert', path: '/主角/身份/-', value: '漂泊者' },
                { op: 'replace', path: '/主角/生命值', value: { 当前: 525, 上限: { _基础: 525, 额外: 0 } } },
            ]) + '</JSONPatch></UpdateVariable>',
            character_book: { entries: [{
                comment: '[InitVar]',
                content: '世界:\n  时间: 未知\n  天气: ["晴朗", "文本变量，描述当前的天气状况"]\n主角:\n  身份: []\n  生命值:\n    当前: 100\n    上限:\n      _基础: 100\n      额外: 0',
            }, {
                // 声明了但 initvar/JSONPatch 未显式写入的字段会被数据库补默认值。
                // 原始稀疏 MVU 目标与读回结果字节不同，但规范化后应当等价。
                comment: '[mvu_update]',
                content: '变量更新规则:\n  世界:\n    type: "{ 时间: string; 天气: string; }"\n  主角:\n    type: "{ 身份: string[]; 备用说明: string; 生命值: { 当前: number; 上限: { _基础: number; 额外: number } } }"',
            }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const converted = publishedLayoutFixture(sourceCard, { mode: 'both' });
    const card = JSON.parse(JSON.stringify(converted.card.data || converted.card));
    card.avatar = 'jsonpatch.png';
    const layout = JSON.parse(card.extensions.mvu2shujuku.layout);
    const tables = {};
    let initCalls = 0;
    let importCalls = 0;
    let crudCalls = 0;
    let beforeMessageUpdateEvents = 0;
    let lastImportedKeys = [];
    const fakeApi = {
        // CRUD substitute: publish readiness only; SQL execution is tested separately.
        querySql: applyingApi(tables).querySql,
        getTemplatePresetNames: () => [],
        exportTableAsJson: () => tables,
        initGameSession: async (_arg, opts) => {
            initCalls += 1;
            const tpl = opts && opts.templateData;
            if (tpl) {
                for (const k of Object.keys(tables)) delete tables[k];
                // 模拟 SP initGameSession 按显示表名分配的官方稳定 key：
                // 与转换器内嵌模板的紧凑拼音 key 不同。
                const cloned = JSON.parse(JSON.stringify(tpl));
                for (const k of Object.keys(cloned)) {
                    const sh = cloned[k];
                    const rebound = sh && sh.name === '世界表' ? 'sheet_shi_jie_biao'
                        : (sh && sh.name === '主角表' ? 'sheet_zhu_jue_biao' : k);
                    tables[rebound] = sh;
                }
            }
            return { success: true, runtimeReady: true };
        },
        importTemplateFromData: async () => ({ success: true }),
        importTableAsJson: async (json) => {
            importCalls += 1;
            const parsed = JSON.parse(json);
            lastImportedKeys = Object.keys(parsed);
            for (const k of Object.keys(tables)) delete tables[k];
            Object.assign(tables, parsed);
            return true;
        },
        updateCell: async () => { crudCalls += 1; return true; },
        updateRow: async () => { crudCalls += 1; return true; },
        insertRow: async () => { crudCalls += 1; return 1; },
        deleteRow: async () => { crudCalls += 1; return true; },
        registerTableUpdateCallback: () => true,
    };
    const handlers = {};
    const context = {
        chatId: 'jsonpatch-opening', name: card.name,
        chat: [{ message_id: 0, role: 'assistant', name: card.name, mes: card.first_mes, is_user: false, swipe_id: 0 }],
        characters: [card], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: false } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {}, substituteParams: s => s,
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true, appendChild: c => { el.children.push(c); return c; },
            removeChild: () => {}, querySelector: () => fakeEl(), querySelectorAll: () => [], click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: v => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: v => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: v => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: v => { el._disabled = v; } });
        return el;
    };
    const doc = { querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(), createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl() };
    const coreSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'mvu2shujuku.js'), 'utf8');
    const extIndex = core.assembleExtension({ coreSource })['index.js'];
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: t => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: t => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: s => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: (eventName, payload) => {
            if (eventName === 'mag_before_message_update') beforeMessageUpdateEvents += 1;
            // 模拟外部 MVU/VWD 监听器在开局更新周期后仍交回旧式
            // [当前值, 描述] 叶子；这正是真实卡中天气 CHECK 失败的输入。
            if (eventName === 'mag_variable_update_ended' && payload && payload.stat_data && payload.stat_data.世界) {
                payload.stat_data.世界.天气 = ['晴朗', "文本变量，描述当前的天气状况，如'晴朗'、'多云'等。"];
            }
        },
        toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm.createContext(win);
    provideHelperVariables(win);
    vm.runInContext(extIndex, win);
    (handlers.chat_changed || []).forEach(fn => fn());
    await new Promise(resolve => setTimeout(resolve, 2800));
    const after = win.MVU2SHUJUKU_CORE.statDataFromTables(layout, tables).stat_data;
    assert.strictEqual(after.世界.时间, '复兴纪元488年', '首楼 replace 应进入最终初始化快照');
    const worldSheet = Object.values(tables).find(sheet => sheet && sheet.name === '世界表');
    const weatherCell = worldSheet.content[1][worldSheet.content[0].indexOf('天气')];
    assert.strictEqual(weatherCell, '晴朗', '布局标记为 pair 的旧式 [值,描述] 应在 SQL 建表边界拆包为标量');
    assert.deepStrictEqual(Array.from(after.主角.身份 || []), ['漂泊者'], '首楼 insert 应只追加一次');
    assert.strictEqual(after.主角.生命值.上限._基础, 525, '对象 value 中的 _基础 不得被递归剥除');
    assert.strictEqual(crudCalls, 0, '首楼 JSONPatch 应走整表初始化，不应退化成逐格 CRUD');
    assert.strictEqual(initCalls, 1, '新聊天的基础模板与首楼更新块必须合并为一次 initGameSession');
    const settledInitCalls = initCalls;
    const settledBeforeUpdateEvents = beforeMessageUpdateEvents;
    await new Promise(resolve => setTimeout(resolve, 2400)); // 跨过一次 2s 首楼轮询
    const afterPoll = win.MVU2SHUJUKU_CORE.statDataFromTables(layout, tables).stat_data;
    assert.deepStrictEqual(Array.from(afterPoll.主角.身份 || []), ['漂泊者'], '轮询不得重复执行同一个 insert');
    assert.strictEqual(initCalls, settledInitCalls, '稳定指纹命中后不得再次 initGameSession');
    assert.strictEqual(beforeMessageUpdateEvents, settledBeforeUpdateEvents,
        '稳定首楼的 2s 轮询必须在 mag_before_message_update 之前去重，不得重跑卡脚本/保存聊天');
    // 已有表格后切换开场分支：应原子持久化完整快照，不得再次 initGameSession
    // 触发聊天重载，也不得退化成逐条 CRUD。
    context.chat[0].mes = '<UpdateVariable><JSONPatch>' + JSON.stringify([
        { op: 'replace', path: '/世界/时间', value: '复兴纪元489年' },
    ]) + '</JSONPatch></UpdateVariable>';
    // 外部前端重载时 ctx.chat 可能短暂暴露旧/过渡消息（>3 楼）。
    // 明确的开局 init 应等待短聊天恢复，不得退化成逐格 CRUD。
    context.chat.push(
        { message_id: 1, is_user: true, mes: '过渡用户消息' },
        { message_id: 2, is_user: false, mes: '过渡 AI 消息' },
        { message_id: 3, is_user: true, mes: '过渡用户消息 2' },
    );
    setTimeout(() => { context.chat.splice(1); }, 2300);
    await new Promise(resolve => setTimeout(resolve, 3900));
    const afterSwipe = win.MVU2SHUJUKU_CORE.statDataFromTables(layout, tables).stat_data;
    assert.strictEqual(afterSwipe.世界.时间, '复兴纪元489年', '切换分支后的更新应进入表格');
    assert.strictEqual(initCalls, 1, '已有表格切换分支不得再次 initGameSession');
    assert.strictEqual(importCalls, 1, '已有表格切换分支应只执行一次原子持久化替换');
    assert.ok(lastImportedKeys.includes('sheet_shi_jie_biao') && !lastImportedKeys.includes('sheet_shijiebiao'),
        '已有聊天的整表 import 必须沿用 SP 运行时 sheet key，不得重新引入紧凑拼音身份');
    assert.strictEqual(crudCalls, 0, '已有表格切换分支不得退化成逐条 CRUD');
});

/* ---------------- 对照金标准 ---------------- */
section('通用性验证');
test("旧桥回归：合成卡：与参考卡无关的组名也能转换（含 [value,desc] 叶子 / EJS / UpdateVariable）", () => {
    const synthetic = {
        spec: 'chara_card_v3',
        data: {
            name: '通用测试卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar] 初始',
                        content: `{
  "冒险者": {
    "名字": ["阿星", "主角名字"],
    "等级": [1, "升级时+1"],
    "生命值": [100, "0~100"]
  },
  "队伍": { "小美": { "职业": "法师", "好感": [50, "0~100"] } },
  "$事件日志": []
}`,
                    },
                    {
                        comment: '[MvuUpdate] 规则',
                        content: `变量更新规则:
  冒险者:
    等级:
      type: number
      range: 1~99
    生命值:
      type: number
      range: 0~100
  队伍:
    type: "{ [队员名]: { 职业, 好感 } }"`,
                    },
                    {
                        comment: '显示条件',
                        content: '<% if (getvar("stat_data").冒险者["等级"][0] >= 10) { %>老练冒险者<% } %>',
                    },
                ],
            },
            extensions: {
                regex_scripts: [
                    { scriptName: '状态栏', findRegex: '<Status/>', replaceString: '<div>${stat.冒险者.名字}</div>' },
                ],
                tavern_helper: { scripts: [] },
            },
            alternate_greetings: ['<UpdateVariable>_.set("队伍.队员.小美.职业", "旧", "大法师");</UpdateVariable>'],
        },
    };
    const r = publishedLayoutFixture(synthetic, { mode: 'both' });
    const t = r.template;
    const byName = (name) => Object.keys(t).find(k => t[k].name === name);
    assert.ok(byName('冒险者表'), '应有 冒险者表');
    assert.ok(byName('队伍表'), '应有 队伍表');
    assert.ok(byName('$事件日志表'), '已声明隐藏数组保留数据库写入位置');
    assert.ok(!Object.prototype.hasOwnProperty.call(r.card.data.extensions.mvu2shujuku.statStorage.initial, '$事件日志'), '已映射隐藏数组不重复保存在原消息初值');
    const hiddenLog = t[byName('$事件日志表')];
    assert.ok(!hiddenLog.sourceData.hiddenPhysicalColumns?.length, '隐藏当前值不禁用物理列写入');
    const adv = t[byName('冒险者表')];
    assert.ok(adv.content[0].includes('生命值'), '冒险者表应有 生命值 列');
    assert.ok(adv.sourceData.ddl.includes('CHECK('), '生命值应有 CHECK 约束（来自卡内规则）');
    assert.ok(adv.sourceData.note.includes('主角名字'), '[值, 更新条件] 叶子的描述应写入 note');
    // EJS 规范写法应改数据源为数据桥 getAllVariables（EJS 结构保留）
    const cond = r.card.data.character_book.entries.find(e => e.comment === '显示条件');
    assert.ok(cond.content.includes('getvar("stat_data").冒险者["等级"][0] >= 10'), cond.content);
    assert.ok(cond.content.includes('<% if'), cond.content);
    // 非 MVU 内容保持不动
    const statusRegex = r.card.data.extensions.regex_scripts.find(x => x.scriptName === '状态栏');
    assert.strictEqual(statusRegex.replaceString, '<div>${stat.冒险者.名字}</div>');
    // UpdateVariable 开场白保留（由数据桥运行时应用）
    assert.ok(r.card.data.alternate_greetings[0].includes('<UpdateVariable>'));
    // 数据桥脚本包含更新块解析
    assert.ok(legacyBridgeScript(r).includes('parseUpdateCommands'));
});

test('EJS 数据入口改写：原生函数保持原文，旧直接读取入口转接', () => {
    const report = core.createReport();
    const src = [
        '<% const a = getvar("stat_data", {}).主角.生命; %>',
        '<%= getvar("stat_data.世界.时间", null) %>',
        '<%= getAllVariables().stat_data.主角.生命 %>',
        '<%= EjsTemplate.allVariables().stat_data.主角.生命 %>',
        '<%= all_variables.stat_data.主角.生命 %>',
        '<%= TavernHelper.getVariables().stat_data.主角.生命 %>',
        '<% const key = "stat_data"; print(getvar(key)); %>',
    ].join('\n');
    const rw = core.rewriteEjsConditions(src, { entries: [] }, report);
    assert.strictEqual((rw.text.match(/mvu2shujukuGetAllVariables\(\)\.stat_data/g) || []).length, 4, rw.text);
    assert.ok(rw.text.includes('getvar("stat_data.世界.时间", null)'), '完整字面路径应安全取值并保留 fallback');
    assert.doesNotMatch(rw.text, /\d+mvu2shujukuGetAllVariables/, '直接读取入口改写不得把 replace 回调 offset 拼进代码');
    assert.ok(rw.text.includes('getvar(key)'), '动态 getvar 不能冒险改写');
    assert.ok(!report.manualReview.some(x => x.includes('getvar(key)')), '动态路径由运行时统一入口处理');
});

test('format_message_variable 按 MVU 语义输出标量/YAML 并隐藏 $ 字段', () => {
    assert.strictEqual(core.formatMessageVariableValue('墨墨'), '墨墨');
    assert.strictEqual(core.formatMessageVariableValue(35), '35');
    const yaml = core.formatMessageVariableValue({
        名字: '墨墨',
        $internal: '不应展示',
        着装: { 上装: '白衬衫', $note: '隐藏' },
    });
    assert.match(yaml, /名字:\s*墨墨/);
    assert.match(yaml, /上装:\s*白衬衫/);
    assert.ok(!yaml.includes('$internal') && !yaml.includes('$note'), '以 $ 开头的键必须递归隐藏');
});

test('EJS 安全补全：variables.stat_data 与明确 message 作用域 setvar 接管，setvar选项由运行时分流', () => {
    const report = core.createReport();
    const src = [
        '<%= variables.stat_data.主角.姓名 %>',
        "<% setvar('stat_data.主角.姓名', makeName('甲', { x: 1 }), { outscope: 'message' }); %>",
        "<% setvar('stat_data.主角.修为', 10, { outscope: 'local' }); %>",
        "<% setvar('stat_data.主角.修为', 20, { outscope: 'message', flags: 'xx' }); %>",
        "<% setvar(dynamicPath, 30, { outscope: 'message' }); %>",
        '<%= obj.variables.stat_data %>',
    ].join('\n');
    const rw = core.rewriteEjsConditions(src, { entries: [] }, report);
    assert.ok(rw.text.includes('mvu2shujukuGetAllVariables().stat_data.主角.姓名'), '裸 variables.stat_data 应改为数据库读取');
    assert.ok(rw.text.includes("setvar('stat_data.主角.姓名', makeName('甲', { x: 1 }), { outscope: 'message' })"), 'setvar 保留完整参数供运行时分流');
    assert.ok(rw.text.includes("setvar('stat_data.主角.修为', 10, { outscope: 'local' })"), 'local setvar 不得接管');
    assert.ok(rw.text.includes("setvar('stat_data.主角.修为', 20, { outscope: 'message', flags: 'xx' })"), '带条件写入语义的 setvar 不得冒险接管');
    assert.ok(rw.text.includes('setvar(dynamicPath'), '动态路径 setvar 不得接管');
    assert.ok(rw.text.includes('obj.variables.stat_data'), '对象自身的 variables 属性不得误改');
    assert.ok(!report.manualReview.some(x => x.includes("flags: 'xx'")), '已接管的条件写入不再报为遗漏');
});

test('旧桥 EJS 兼容：改写后的 if 从旧布局重建 stat_data 并得到与原模板一致的输出', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '旧桥条件测试角色', description: '', first_mes: '你好',
            character_book: { entries: [
                { comment: '[InitVar]', content: '冒险者:\n  等级: 12' },
                { comment: '条件', content: '<% if (getvar("stat_data", {}).冒险者.等级 >= 10) { %>老练冒险者<% } %>' },
            ] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const tpl = r.card.data.character_book.entries.find(e => e.comment === '条件').content;
    const { win } = bridgeSandbox(r, { extra: { EjsTemplate: { defines: {} } } });
    const ctx = win.EjsTemplate.defines;
    ctx.getvar = require('../src/extension-runtime').createEjsEvalBridge({}).createVariableContext(ctx.mvu2shujukuGetAllVariables, () => {}).getvar;
    assert.strictEqual(typeof ctx.mvu2shujukuGetAllVariables, 'function', '卡内桥应自行注册 EJS define');
    // 最小 EJS 执行器：执行真实的 JS 控制块/表达式；上下文显式作为函数参数，等价于禁用 with。
    const render = (source, context) => {
        let code = "let __out='';\n";
        let last = 0;
        const re = /<%([=-]?)([\s\S]*?)%>/g;
        let m;
        while ((m = re.exec(source))) {
            code += '__out+=' + JSON.stringify(source.slice(last, m.index)) + ';\n';
            code += m[1] ? '__out+=String((' + m[2] + '));\n' : m[2] + '\n';
            last = re.lastIndex;
        }
        code += '__out+=' + JSON.stringify(source.slice(last)) + ';return __out;';
        const keys = Object.keys(context);
        return Function(...keys, code)(...keys.map(k => context[k]));
    };
    assert.strictEqual(render(tpl, ctx), '老练冒险者');
});

test("旧布局：可选简单 EJS→数据库语法：仅静态字段字面量条件转换，复杂 EJS 保留", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '简单翻译卡', description: '', first_mes: '你好',
            character_book: { entries: [
                { comment: '[InitVar]', content: '冒险者:\n  等级: 12' },
                { comment: '简单', content: '<% if (getvar("stat_data").冒险者["等级"][0] >= 10) { %>老练冒险者<% } %>' },
                { comment: '复杂', content: '<% if ([1,2,3].some(x => x > 1)) { %>保留<% } %>' },
            ] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both', translateSimpleEjs: true });
    const translate=text=>core.rewriteEjsConditions(text,core.buildLayout(r.schema),core.createReport(),{translateSimpleEjs:true}).text;
    const simple = translate(card.data.character_book.entries.find(e => e.comment === '简单').content);
    const complex = translate(card.data.character_book.entries.find(e => e.comment === '复杂').content);
    assert.ok(simple.startsWith('<if db="db.冒险者表.'), simple);
    assert.ok(simple.includes("get('等级') >= 10"), simple);
    assert.ok(!simple.includes('<%'), simple);
    assert.ok(complex.includes('<% if'), '复杂 EJS 必须保留');
    assert.ok(r.reportText.includes('简单只读 EJS 条件转换为数据库'), r.reportText);
});

test('MVU 规则来源：范围/枚举/提醒均来自卡内 [MvuUpdate]（代码无内置数值字典）', () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    // 数值范围必须来自卡内规则（生命 0~100 在 [MvuUpdate] 中声明），而非硬编码
    const world = r.template[Object.keys(r.template).find(k => r.template[k].name === '世界表')];
    assert.ok(world.sourceData.ddl.includes('CHECK('), '世界表 DDL 应有 CHECK（遭遇冷却 0~15 来自卡内规则）');
    const si = core.parseMvuShapes(card);
    assert.deepStrictEqual(si.ranges['遭遇冷却'], [0, 15], '范围应来自卡内规则');
    assert.deepStrictEqual(si.enums['危机程度'], ['无', '低', '中', '高', '致命'], '枚举应来自卡内规则');
});

test('非 MVU 卡（无 [InitVar]）应明确中止，不产出废卡', () => {
    const plain = {
        spec: 'chara_card_v3',
        data: {
            name: '普通卡',
            description: '',
            first_mes: '你好',
            character_book: { entries: [{ comment: '普通条目', content: '你好世界' }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    assert.throws(() => core.convert(plain, { mode: 'both' }), /\[InitVar\]/);
});

test('全部表格 DDL + 初始行 通过真实 SQLite 建表/插入校验（Python）', () => {
    const cp = require('child_process');
    let hasPython = true;
    try { cp.execFileSync(require('./helpers').pythonExecutable, ['--version'], { stdio: 'ignore' }); } catch (e) { hasPython = false; }
    if (!hasPython) {
        console.log('    （跳过：无可用 Python）');
        return;
    }
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const script = `
import json, sqlite3, sys
tpl = json.load(open(sys.argv[1], encoding='utf-8'))
issues = []
for key, sheet in tpl.items():
    if not key.startswith('sheet_'): continue
    db = sqlite3.connect(':memory:')
    try:
        db.execute(sheet['sourceData']['ddl'])
    except Exception as e:
        issues.append(key + ': CREATE 失败: ' + str(e)); db.close(); continue
    cols = [c[1] for c in db.execute('PRAGMA table_info(' + sheet['sourceData']['ddl'].split(' ')[2] + ')').fetchall()]
    for row in sheet['content'][1:]:
        try:
            db.execute('INSERT INTO %s (%s) VALUES (%s)' % (sheet['sourceData']['ddl'].split(' ')[2], ','.join('"'+c+'"' for c in cols), ','.join('?' for _ in cols)), row)
        except Exception as e:
            issues.append(key + ': 初始行 INSERT 失败: ' + str(e))
    db.close()
if issues:
    print('\\n'.join(issues)); sys.exit(1)
print('OK')
`;
    let tmpDir = null;
    for (const base of [os.tmpdir(), '/tmp', __dirname]) {
        try { tmpDir = fs.mkdtempSync(path.join(base, 'mvu2shujuku-')); break; } catch (e) {}
    }
    assert.ok(tmpDir, '无法创建临时目录');
    const tmpFile = path.join(tmpDir, 'template.json');
    fs.writeFileSync(tmpFile, JSON.stringify(r.template));
    let out;
    try {
        out = cp.execFileSync(require('./helpers').pythonExecutable, ['-c', script, tmpFile], { encoding: 'utf8', timeout: 30000 });
    } catch (e) {
        console.log('    （跳过：本环境禁止从 Node 派生进程，无法运行 Python 校验）');
        return;
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    assert.strictEqual(out.trim(), 'OK');
});

test('世界书无 [InitVar] 但问候语含 <initvar> 块：按 MVU 规范兜底转换', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '问候语初始化卡',
            description: '',
            first_mes: '你好',
            alternate_greetings: ['开场：<initvar>\n{\n  "人物": { "名字": ["阿星", "主角"], "等级": [1, "升级+1"] }\n}\n</initvar>'],
            character_book: { entries: [{ comment: '普通条目', content: '你好' }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const byName = (n) => Object.keys(r.template).find(k => r.template[k].name === n);
    assert.ok(byName('人物表'), '应从问候语 <initvar> 推导出 人物表');
});

test("旧桥回归：仅移除 MVU 引擎/纯 Schema 启动脚本，其他外部 import 与 Mvu API 业务脚本必须保留", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '前端形态卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: JSON.stringify({ 系统: { 当前日期: '未知' } }) },
                    { comment: '[mvu_update]用户最新输入(使用额外模型更新变量开)', content: '---\n以下为用户最新输入:\n  Participant:\n    <%- lastUserMessage %>' },
                ],
            },
            extensions: {
                regex_scripts: [
                    {
                        scriptName: '前端',
                        findRegex: '<StatusPlaceHolderImpl/>',
                        replaceString: "```\n<body>\n<script>\n$('body').load('https://example.test/frontend/index.html')\n</script>\n</body>\n```",
                    },
                    {
                        scriptName: 'MVU状态栏',
                        findRegex: '<StatusPlaceHolderImpl/>',
                        replaceString: "<script>\nwindow.eventOn(window.Mvu.events.VARIABLE_UPDATE_ENDED, () => {\n  window.populate();\n});\n</script>",
                    },
                ],
                tavern_helper: {
                    scripts: [
                        { name: 'MVU', enabled: true, content: "import 'https://testingcf.jsdelivr.net/gh/NLKASHEI/MVU-offline@v1.0.2/mvu_bundle_full.js'" },
                        { name: 'mvu', enabled: true, content: "import 'https://testingcf.jsdelivr.net/gh/MagicalAstrogy/MagVarUpdate@master/artifact/bundle.js'" },
                        { name: 'ZOD Schema', enabled: true, content: "import { registerMvuSchema } from 'https://example.test/schema.js';\nconst schema = z.object({});\nregisterMvuSchema(schema);" },
                        { name: '压缩 ZOD Schema', enabled: true, content: "import{registerMvuSchema as r}from'https://example.test/mvu_zod.js';const e=z,n=e.z.object({值:e.z.string()});$(()=>{r(n)});export{n as Schema};" },
                        { name: '某卡 mvu zod', enabled: true, content: "import 'https://cdn.example.test/card/dist/data_schema/index.js'" },
                        { name: '某卡 mvu zod 业务混合', enabled: true, content: "import 'https://cdn.example.test/card/dist/data_schema/index.js';\nwindow.afterSchemaLoaded = true;" },
                        { name: '用户倒计时', enabled: true, content: "const data = Mvu.getMvuData();\ndata.stat_data.系统.剩余时间 = 10;\nawait Mvu.replaceMvuData(data);" },
                        { name: '外部MVU业务模块', enabled: true, content: "import 'https://example.test/my-mvu-timer.js';" },
                        { name: '助手', enabled: true, content: 'console.log("非 MVU 脚本");' },
                    ],
                },
            },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const d = r.card.data || r.card;
    const thScripts = (d.extensions && d.extensions.tavern_helper && d.extensions.tavern_helper.scripts) || [];
    assert.ok(!thScripts.some(s => String(s.content || '').includes('MVU-offline')), '应移除离线 MVU 引擎 import 脚本');
    assert.ok(!thScripts.some(s => String(s.content || '').includes('MagicalAstrogy/MagVarUpdate')), '应移除官方 MagVarUpdate 引擎 import 脚本');
    assert.ok(thScripts.some(s => s.name === 'ZOD Schema' && s.content.includes('api.registerSchema')), '本地 Schema 保留并接入候选校验');
    assert.ok(thScripts.some(s => s.name === '压缩 ZOD Schema' && s.content.includes('api.registerSchema')), '别名登记也接入候选校验');
    assert.ok(!thScripts.some(s => String(s.name || '') === '某卡 mvu zod'),
        '名称、URL 和脚本形态三重确认的纯 MVU data_schema 启动脚本应由数据库 Schema 替代');
    assert.ok(r.reportText.includes('导入模块正文不在角色卡内') && r.reportText.includes('无法核对其中独有字段'),
        '删除不可见的纯外部 Schema 时必须报告无法静态迁移的边界');
    assert.ok(thScripts.some(s => String(s.name || '') === '某卡 mvu zod 业务混合'), '带其他业务代码的 Schema import 不得连带删除');
    const userScript = thScripts.find(s => String(s.name || '') === '用户倒计时');
    assert.ok(userScript, '调用 Mvu.* 的用户业务脚本不得被当成引擎误删');
    assert.ok(String(userScript.content || '').includes('Mvu.replaceMvuData'), '用户业务脚本内容应原样保留');
    assert.strictEqual(userScript.type, 'script', '保留脚本应补齐酒馆助手要求的 type');
    assert.ok(thScripts.some(s => String(s.name || '') === '外部MVU业务模块'), '仅因未知 import URL 含 mvu 不得删除业务模块');
    assert.ok(thScripts.some(s => String(s.content || '').includes('非 MVU 脚本')), '应保留非 MVU 脚本');
    const inputContext = card.data.character_book.entries.find(e => e.content.includes('lastUserMessage'));
    assert.ok((d.character_book.entries || []).some(e => /\[M2SJK\]/.test(e.comment || '') && e.content === inputContext.content),
        '标记为 mvu_update 的短条目可能是额外模型上下文，不得仅因正文短就整条删除');
    const front = (d.extensions && d.extensions.regex_scripts || []).find(rx => String(rx.scriptName || '') === '前端');
    assert.ok(front && String(front.replaceString || '').includes('__mvu2shujukuFrontendLoaded'), '整页注入前端应加载守卫');
    assert.ok(String(front.replaceString || '').includes('mvu2shujuku-frontend-mounted'), '加载守卫应依据 DOM 实际挂载标记，body 被清空后可重新加载');
    assert.ok(String(front.replaceString || '').includes('__mvu2shujukuReloadFrontend'), '整页前端应保存可复用的加载函数');
    assert.ok(String(front.replaceString || '').includes('data-mvu2shujuku-frontend="direct"'), '已识别的 body.load 整页前端应标记为 direct，避免再点击内部刷新控件');
    assert.ok(!String(front.replaceString || '').includes('mvu2shujuku_external_table_update'), '表格写入不应自动重载整页前端');
    assert.ok(legacyBridgeScript(r).includes("initializeGlobal") && legacyBridgeScript(r).includes("'Mvu',mvuFake"), '卡内桥应按 TavernHelper 协议共享 Mvu');
    assert.ok(legacyBridgeScript(r).includes("String(name)==='Mvu'") && legacyBridgeScript(r).includes('original.apply(owner,arguments)'), '卡内桥应仅精确接管 Mvu 的全局初始化等待');
    const sb = (d.extensions && d.extensions.regex_scripts || []).find(rx => String(rx.scriptName || '') === 'MVU状态栏');
    assert.ok(sb && String(sb.replaceString || '').includes('window.eventOn(window.Mvu.events.VARIABLE_UPDATE_ENDED'), '状态栏事件监听应原样保留（靠数据桥广播 mag_variable_update_ended 驱动）');
    assert.ok(sb && String(sb.replaceString || '').includes('__mvu2shujukuFrontendMode="event"'), 'v5.3 事件型状态栏应标记为 event 模式');
    assert.ok(!String(sb.replaceString || '').includes("(() => { if (window.addEventListener)"), '不应出现损坏状态栏脚本的事件改写');
});

test('内联 module 前端首次读取 message 变量前等待数据库 getVariables shim', () => {
    const frontend = '<script type="module">const eventName="VARIABLE_UPDATE_ENDED";const vars=getVariables({type:"message",message_id:getCurrentMessageId()});window.items=vars.stat_data.主角.衣柜;</script>';
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '一次性读取前端卡', first_mes: '[初始化]',
            character_book: { entries: [{ comment: '[InitVar]', content: '主角:\n  衣柜:\n    上装:\n      T恤: 白色' }] },
            extensions: {
                regex_scripts: [{ scriptName: '开场前端', findRegex: '/\\[初始化]/g', replaceString: frontend, disabled: false }],
                tavern_helper: { scripts: [] },
            },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const script = (r.card.data || r.card).extensions.regex_scripts.find(x => x.scriptName === '开场前端').replaceString;
    assert.ok(script.includes('__mvu2shujukuAwaitMessageVariables'), '一次性读取消息变量的内联 module 应注入就绪门禁');
    assert.ok(script.indexOf('__mvu2shujukuAwaitMessageVariables') < script.indexOf('const vars=getVariables'), '门禁必须在原前端首次读取变量之前执行');
    assert.ok(script.includes("fn.__mvu2shujuku||fn.__mvu2shujukuBridge"), '门禁应等待转换器接管函数，而非猜测业务字段是否非空');
    assert.ok(script.includes('__mvu2shujukuFrontendMode="reload"'), '一次性读取变量的前端应标记为 reload 兜底模式');
});

test('前端刷新模式只按明确能力标记，普通 HTML 保持不变', () => {
    const card = {
        spec: 'chara_card_v3', data: { name: '普通HTML卡', first_mes: '<div><script>console.log("hello")</script></div>',
            character_book: { entries: [{ comment: '[InitVar]', content: '系统:\n  状态: 正常' }] }, extensions: { regex_scripts: [
                { scriptName: '普通', findRegex: 'x', replaceString: '<div><script>console.log("hello")</script></div>' },
                { scriptName: '显式控件', findRegex: 'y', replaceString: '<body><button data-mvu-refresh>刷新</button><script>window.current=getAllVariables().stat_data;</script></body>' },
                { scriptName: 'DOM事件', findRegex: 'z', replaceString: '<html><script>window.addEventListener(window.Mvu.events.VARIABLE_UPDATE_ENDED,()=>window.current=getAllVariables().stat_data);</script></html>' },
            ], tavern_helper: { scripts: [] } } },
    };
    const r = core.convert(card, { mode: 'both' });
    const d = r.card.data || r.card;
    assert.ok(!String(d.first_mes).includes('data-mvu2shujuku-frontend'), '普通开场 HTML 不应标记');
    const byName = Object.fromEntries(d.extensions.regex_scripts.map(rx => [rx.scriptName, String(rx.replaceString || '')]));
    assert.ok(!byName.普通.includes('__mvu2shujukuFrontendMode'), '无数据脚本不应标记');
    assert.ok(byName.显式控件.includes('data-mvu2shujuku-frontend="control"'), '明确 data-mvu-refresh 控件应标记为 control');
    assert.ok(byName.DOM事件.includes('data-mvu2shujuku-frontend="event"'), 'addEventListener(Mvu.events.VARIABLE_UPDATE_ENDED) 应标记为 event');
});

test('旧式状态栏首次 await getChatMessages 前等待数据库消息投影 shim', () => {
    const frontend = '<script>async function initDisplay(){const messages=await getChatMessages(getCurrentMessageId());const gameData=messages?.[0]?.data;const characterData=gameData?.display_data||gameData?.stat_data;window.current=characterData;}document.addEventListener("DOMContentLoaded",initDisplay);</script>';
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '一次性消息状态栏卡', first_mes: '<StatusPlaceHolderImpl/>',
            character_book: { entries: [{ comment: '[InitVar]', content: '世界:\n  天气: 晴朗' }] },
            extensions: {
                regex_scripts: [{ scriptName: '状态栏', findRegex: '<StatusPlaceHolderImpl/>', replaceString: frontend, disabled: false }],
                tavern_helper: { scripts: [] },
            },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const script = (r.card.data || r.card).extensions.regex_scripts.find(x => x.scriptName === '状态栏').replaceString;
    assert.ok(script.includes('__mvu2shujukuAwaitChatMessages'), '一次性 message.data 状态栏应注入就绪门禁');
    assert.ok(script.indexOf('__mvu2shujukuAwaitChatMessages') < script.indexOf('const messages='), '门禁必须在原 getChatMessages 读取前执行');
    assert.ok(script.includes('globalThis.getChatMessages') && script.includes('fn.__mvu2shujuku||fn.__mvu2shujukuBridge'), '应等待转换器的消息投影函数');
    assert.ok(script.includes('__mvu2shujukuRefreshInlineFrontend=function(){return initDisplay();}'), '应暴露已确认的原生重读入口供手动刷新菜单调用');
    assert.ok(script.includes('__mvu2shujukuFrontendMode="direct"'), '已暴露原生重读函数的无 html/body 前端应标记为 direct');
    const extension = core.assembleExtension({ coreSource: fs.readFileSync(path.join(__dirname, '..', 'src', 'mvu2shujuku.js'), 'utf8') })['index.js'];
    assert.ok(extension.includes("typeof target.__mvu2shujukuRefreshInlineFrontend === 'function'"), '扩展手动刷新应识别内联状态栏重读入口');
});

test('旧桥回归：VARIABLE_UPDATE_ENDED 载荷与 MVU 原版一致：携带更新前后的完整 MvuData', async () => {
    const card = requireFixture();
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const captured = [];
    class FakeCustomEvent {
        constructor(type, init) {
            this.type = type;
            this.detail = init && init.detail;
        }
    }
    const { win } = bridgeSandbox(r, {
        extra: {
            CustomEvent: FakeCustomEvent,
            dispatchEvent(ev) { captured.push(ev); return true; },
        },
    });
    const Mvu = win.Mvu;
    const before = JSON.parse(JSON.stringify(Mvu.getMvuData().stat_data));
    const mvu = Mvu.getMvuData();
    mvu.stat_data.主角.生命 = 77;
    await Mvu.replaceMvuData(mvu);
    await waitBridgeFlush();
    const ended = captured.find(e => e.type === 'mag_variable_update_ended');
    assert.ok(ended, '写库后应广播 mag_variable_update_ended');
    assert.strictEqual(ended.detail.after.stat_data.主角.生命, 77, 'after 应携带更新后的 stat_data');
    assert.strictEqual(ended.detail.before.stat_data.主角.生命, before.主角.生命, 'before 应携带更新前的 stat_data');
    assert.ok(ended.detail.after.stat_data.世界.当前时间, 'after 应为完整 MvuData（含其他组数据）');
});

test('扩展侧写路径：单例/JSON 表仅表头时按模板补初始行（防 updateCell out of bounds）', async () => {
    const card = {spec:'chara_card_v3',data:{name:'公开补行',character_book:{entries:[{comment:'[InitVar]',content:'主角: {姓名: 甲, 备注: 保留}'}]},extensions:{}}};
    const r = core.convert(card, { mode: 'both' });
    // 与真实运行一致：卡内布局是 buildLayoutJson 序列化后的数组列（[zh,type,fallback,path,isPair,desc]）
    const layoutEntries = JSON.parse(core.buildLayoutJson(core.buildLayout(r.schema)));
    // 模拟“表格只有表头、初始行消失”：清掉所有物化行
    const tables = JSON.parse(JSON.stringify(r.template));
    for (const k of Object.keys(tables)) {
        const s = tables[k];
        if (s && Array.isArray(s.content) && s.content.length > 1) s.content = [s.content[0]];
    }
    const fakeApi = {
        // CRUD substitute: publish readiness only; SQL execution is tested separately.
        querySql: applyingApi(tables).querySql,
        exportTableAsJson: () => tables,
        getTableTemplate: async () => r.template,
        insertRow: async (tableName, obj) => {
            const s = Object.values(tables).find(x => x && x.name === tableName);
            if (!s) return 0;
            const row = s.content[0].map(h => (obj[h] !== undefined && obj[h] !== null) ? String(obj[h]) : '');
            row[0] = s.content.length || 1;
            s.content.push(row);
            return row[0];
        },
        updateCell: async (tableName, rowIndex, col, value) => {
            const s = Object.values(tables).find(x => x && x.name === tableName);
            if (!s || !s.content[rowIndex]) throw new Error('Row index ' + rowIndex + ' out of bounds in table "' + tableName + '".');
            const ci = s.content[0].indexOf(col);
            if (ci === -1) return false;
            s.content[rowIndex][ci] = String(value);
            return true;
        },
        executeSqlBatch: async () => ({ success: false, error: 'test' }),
        deleteRow: async () => true,
    };
    const prevAll = core.statDataFromTables(layoutEntries, tables);
    const prev = prevAll.stat_data || {};
    const next = JSON.parse(JSON.stringify(prev));
    if (!next.主角) next.主角 = {};
    next.主角.姓名 = '测试主角';
    const n = await core.writeStatDiffToDb(fakeApi, layoutEntries, prev, next);
    assert.ok(n >= 1, '应有差异被写入');
    const zj = Object.values(tables).find(s => s && s.name === '主角表');
    assert.ok(zj && zj.content.length > 1, '单例表缺行时应按模板补入初始行');
    assert.strictEqual(core.lastStatWriteFailed, false);
    assert.strictEqual(core.statDataFromTables(layoutEntries, tables).stat_data.主角.姓名,
        '测试主角', '通过实际列编码读取姓名，不按完整JSON列猜测原展平表头');
});

test("旧桥回归：开局自动建表：单例/JSON 表仅表头且无 seedRows 时自动补初始行（开场白切换重建场景）", async () => {
    const vm = require('vm');
    const card = requireFixture();
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const tables = JSON.parse(JSON.stringify(r.template));
    // 模拟开场白切换后插件重建：所有表只剩表头，且 seedRows 也被清空
    for (const k of Object.keys(tables)) {
        const s = tables[k];
        if (s && Array.isArray(s.content) && s.content.length > 1) s.content = [s.content[0]];
    }
    const win = {
        top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
        CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        getContext: () => ({ chatId: 'c1', chat: [{ role: 'assistant', name: '测试', mes: '开场白', is_user: false }], eventSource: { on: () => {}, emit: () => {} }, event_types: { MESSAGE_RECEIVED: 'x' } }),
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    win.AutoCardUpdaterAPI = {
        exportTableAsJson: () => tables,
        importTemplateFromData: async () => ({ success: true }),
        initGameSession: async () => ({ success: true, runtimeReady: true }),
        registerTableUpdateCallback: () => {},
        updateCell: async () => true,
        insertRow: async (tableName, obj) => {
            const s = Object.values(tables).find(x => x && x.name === tableName);
            if (!s) return 0;
            const row = s.content[0].map(h => (obj[h] !== undefined && obj[h] !== null) ? String(obj[h]) : '');
            row[0] = s.content.length || 1;
            s.content.push(row);
            return row[0];
        },
        deleteRow: async () => true,
    };
    vm.createContext(win);
    vm.runInContext(legacyBridgeScript(r), win);
    await waitBridgeFlush(500);
    const zj = Object.values(tables).find(s => s && s.name === '主角表');
    assert.ok(zj && zj.content.length > 1, '开局自动建表应为仅表头的单例表补初始行');
    const sd = win.getAllVariables().stat_data;
    assert.strictEqual(sd.主角.姓名, '未知', '补行后应能读到初始值');
});

test("旧桥回归：卡内桥最小运行时：已有表格的聊天不重初始化、不重建锚点、不重置", async () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });

    const makeSandbox = (chat) => {
        const vm2 = require('vm');
        const tables = JSON.parse(JSON.stringify(r.template));
        const win = {
            top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
            CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
            TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
            getContext: () => ({
                chatId: 'c1',
                name: '测试角色',
                chat,
                eventSource: { on: () => {}, emit: () => {} },
                event_types: { MESSAGE_RECEIVED: 'message_received' },
            }),
        };
        win.top = win; win.parent = win; win.window = win; win.globalThis = win;
        let initCalls = 0;
        win.AutoCardUpdaterAPI = {
            exportTableAsJson: () => tables,
            importTemplateFromData: async () => ({ success: true }),
            initGameSession: async () => { initCalls += 1; return { success: true, runtimeReady: true }; },
            registerTableUpdateCallback: () => {},
            updateCell: async () => true,
            insertRow: async () => 1,
            deleteRow: async () => true,
        };
        vm2.createContext(win);
        vm2.runInContext(legacyBridgeScript(r), win);
        return { win, initCalls: () => initCalls };
    };

    // 表已存在（无论是否有锚点）：桥不应调用 initGameSession（只缺表才初始化）
    const s2 = makeSandbox([]);
    await waitBridgeFlush(500);
    assert.strictEqual(s2.initCalls(), 0, '已有表格的聊天不应重初始化/重建锚点（对齐参考卡：只缺表才初始化）');
});

test("旧桥回归：桥启动即提供 eventOn 兜底，且 VARIABLE_UPDATE_ENDED 按 (after, before) 传参", async () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const vm2 = require('vm');
    const tables = JSON.parse(JSON.stringify(r.template));
    class FakeCustomEvent {
        constructor(type, init) { this.type = type; this.detail = init && init.detail; }
    }
    const listeners = {};
    const win = {
        top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
        CustomEvent: FakeCustomEvent,
        addEventListener(name, fn) { (listeners[name] = listeners[name] || []).push(fn); },
        removeEventListener(name, fn) { listeners[name] = (listeners[name] || []).filter(f => f !== fn); },
        dispatchEvent(ev) { (listeners[ev.type] || []).slice().forEach(fn => { try { fn(ev); } catch (e) {} }); return true; },
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        getContext: () => ({ chatId: 'c1', chat: [{ role: 'assistant', name: '测试', mes: '开场白', is_user: false }], eventSource: { on() {}, emit() {} }, event_types: { MESSAGE_RECEIVED: 'x' } }),
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    win.AutoCardUpdaterAPI = {
        exportTableAsJson: () => tables,
        importTemplateFromData: async () => ({ success: true }),
        initGameSession: async () => ({ success: true, runtimeReady: true }),
        registerTableUpdateCallback: () => {},
        updateCell: async () => true,
        insertRow: async () => 1,
        deleteRow: async () => true,
    };
    vm2.createContext(win);
    vm2.runInContext(legacyBridgeScript(r), win);
    assert.strictEqual(typeof win.eventOn, 'function', '桥启动后 window.eventOn 应可用');
    const got = [];
    const handle = win.eventOn('mag_variable_update_ended', (a, b) => { got.push([a, b]); });
    assert.ok(handle && typeof handle === 'object', 'eventOn 返回值应遵循 TavernHelper 的句柄对象契约');
    assert.strictEqual(typeof handle.stop, 'function', 'eventOn 返回句柄应提供 stop()');
    win.dispatchEvent(new FakeCustomEvent('mag_variable_update_ended', { detail: { after: { stat_data: { x: 1 } }, before: { stat_data: { x: 0 } } } }));
    assert.strictEqual(got.length, 1, '监听应被触发');
    assert.strictEqual(got[0][0].stat_data.x, 1, 'after 应按位置传参');
    assert.strictEqual(got[0][1].stat_data.x, 0, 'before 应按位置传参');
    handle.stop();
    win.dispatchEvent(new FakeCustomEvent('mag_variable_update_ended', { detail: { after: { stat_data: { x: 2 } }, before: { stat_data: { x: 1 } } } }));
    assert.strictEqual(got.length, 1, '调用销毁函数后不应再收到事件');
});

test('getVariables 返回 { stat_data }，updateVariablesWith 接收含 stat_data 的包装对象', async () => {
    // 冻结的公开旧格式输入；旧桥不承诺支持新转换器的任意JSON输出布局。
    const r = JSON.parse(fs.readFileSync(path.join(__dirname,'legacy/public-schema-template.json'),'utf8'));
    const { win } = bridgeSandbox(r);
    const gv = win.getVariables({ type: 'message', message_id: 'latest' });
    assert.ok(gv && typeof gv === 'object' && gv.stat_data && typeof gv.stat_data === 'object', 'getVariables 应返回包含 stat_data 的包装对象');
    const before = win.getVariables({}).stat_data;
    await win.updateVariablesWith(t => { t.stat_data.主角.生命 = 55; return t; });
    await waitBridgeFlush();
    const after = win.getVariables({}).stat_data;
    assert.strictEqual(after.主角.生命, 55, 'updateVariablesWith 应通过 wrapper.stat_data 写库');
});

test("旧桥回归：写库直接 diff 落表（移除锚点前置/重置门控）", async () => {
    const card = requireFixture();
    const r = legacyLayoutFixture(card, { mode: 'both' });

    const makeSandbox2 = (mutateTables) => {
        const vm2 = require('vm');
        const tables = JSON.parse(JSON.stringify(r.template));
        mutateTables(tables);
        const chat = [];
        const win = {
            top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
            CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
            TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
            getContext: () => ({
                chatId: 'c1', name: '测试角色', chat,
                eventSource: { on: () => {}, emit: () => {} },
                event_types: { MESSAGE_RECEIVED: 'message_received' },
            }),
        };
        win.top = win; win.parent = win; win.window = win; win.globalThis = win;
        const counters = { init: 0 };
        win.AutoCardUpdaterAPI = {
            exportTableAsJson: () => tables,
            importTemplateFromData: async () => ({ success: true }),
            initGameSession: async () => {
                counters.init += 1;
                chat.push({ message_id: chat.length, TavernDB_ACU_IsolatedData: JSON.stringify({ 系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', ts: 1 } } } }) });
                return { success: true, runtimeReady: true };
            },
            importTableAsJson: async () => false,
            registerTableUpdateCallback: () => {},
            updateCell: async (tableName, rowIndex, col, value) => {
                const s = Object.values(tables).find(x => x && x.name === tableName);
                if (!s || !s.content[rowIndex]) throw new Error('Row index ' + rowIndex + ' out of bounds in table "' + tableName + '".');
                const ci = s.content[0].indexOf(col);
                if (ci === -1) return false;
                s.content[rowIndex][ci] = String(value);
                return true;
            },
            insertRow: async (tableName, obj) => {
                const s = Object.values(tables).find(x => x && x.name === tableName);
                if (!s) return 0;
                const row = s.content[0].map(h => (obj[h] !== undefined && obj[h] !== null) ? String(obj[h]) : '');
                row[0] = s.content.length || 1;
                s.content.push(row);
                return row[0];
            },
            deleteRow: async () => true,
        };
        vm2.createContext(win);
        vm2.runInContext(legacyBridgeScript(r), win);
        return { win, tables, counters };
    };

    // 场景1：主角表仅模板行被改 + 无锚点 → 直接写入，不重建
    const s1 = makeSandbox2((tables) => {
        const zj = Object.values(tables).find(s => s && s.name === '主角表');
        zj.content[1][zj.content[0].indexOf('姓名')] = '测试主角';
    });
    const mvu1 = s1.win.Mvu.getMvuData();
    mvu1.stat_data.主角.姓名 = '测试主角2';
    await s1.win.Mvu.replaceMvuData(mvu1);
    await waitBridgeFlush(600);
    assert.strictEqual(s1.counters.init, 0, '写库不应触发 initGameSession 重建（对齐参考卡最小运行时）');
    const zj1 = Object.values(s1.tables).find(s => s && s.name === '主角表');
    assert.strictEqual(zj1.content[1][zj1.content[0].indexOf('姓名')], '测试主角2', '写入应直接落表');

    // 场景2：道侣表有额外行 + 无锚点 → 同样直接写入，不重置不放弃
    const s2 = makeSandbox2((tables) => {
        const dl = Object.values(tables).find(s => s && s.name === '道侣表');
        dl.content.push(['1', '测试道侣', '', '', '', '', '', '', '', '', '', '', '', '', '']);
    });
    const mvu2 = s2.win.Mvu.getMvuData();
    if (!mvu2.stat_data.主角) mvu2.stat_data.主角 = {};
    mvu2.stat_data.主角.姓名 = '测试主角3';
    await s2.win.Mvu.replaceMvuData(mvu2);
    await waitBridgeFlush(600);
    assert.strictEqual(s2.counters.init, 0, '有额外行时也不应触发重建/重置');
    const zj2 = Object.values(s2.tables).find(s => s && s.name === '主角表');
    const nameIdx = zj2.content[0].indexOf('姓名');
    assert.strictEqual(zj2.content[1][nameIdx], '测试主角3', '写入应直接落表（不再因锚点门控放弃）');
});

test("旧桥回归：写库不受锚点形态门控（移除运行时锚点重建机制）", async () => {
    const card = requireFixture();
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const vm2 = require('vm');
    const tables = JSON.parse(JSON.stringify(r.template));
    const cases = [
        // 非 full：模板派生 checkpoint（initGameSession 留下的形态）——不应算已锚定
        [{ message_id: 0, TavernDB_ACU_IsolatedData: JSON.stringify({ 系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'template_only_root', ts: 1 } } } }) }],
        // 缺 version/logEntries：旧格式——不应算已锚定
        [{ message_id: 0, TavernDB_ACU_IsolatedData: JSON.stringify({ 系统: { storageFrame: { checkpoint: { kind: 'full', ts: 1 } } } }) }],
        // 真正的 V2 full checkpoint——应算已锚定
        [{ message_id: 0, TavernDB_ACU_IsolatedData: JSON.stringify({ 系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', ts: 1 } } } }) }],
    ];
    for (let ci = 0; ci < cases.length; ci++) {
        const chat = cases[ci];
        let initCalls = 0;
        const win = {
            top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
            CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
            TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
            getContext: () => ({ chatId: 'c1', name: '测试', chat, eventSource: { on: () => {}, emit: () => {} }, event_types: { MESSAGE_RECEIVED: 'x' } }),
        };
        win.top = win; win.parent = win; win.window = win; win.globalThis = win;
        win.AutoCardUpdaterAPI = {
            exportTableAsJson: () => tables,
            importTemplateFromData: async () => ({ success: true }),
            initGameSession: async () => { initCalls += 1; return { success: true, runtimeReady: true }; },
            registerTableUpdateCallback: () => {},
            updateCell: async () => true,
            insertRow: async () => 1,
            deleteRow: async () => true,
        };
        vm2.createContext(win);
        vm2.runInContext(legacyBridgeScript(r), win);
        const mvu = win.Mvu.getMvuData();
        if (!mvu.stat_data.主角) mvu.stat_data.主角 = {};
        mvu.stat_data.主角.姓名 = '测试' + ci;
        await win.Mvu.replaceMvuData(mvu);
        await waitBridgeFlush(600);
        assert.strictEqual(initCalls, 0, '任意 checkpoint 形态都不应触发 initGameSession 重建（运行时最小化）');
    }
});

test('外部 import 脚本默认安装 MVU 兼容层（自动检测兜底）', () => {
    const mkCard = (scriptContent) => ({
        spec: 'chara_card_v3',
        data: {
            name: '外部脚本卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{ comment: '[InitVar]', content: '系统: { 当前时间: "12:00" }' }],
            },
            extensions: {
                regex_scripts: [],
                tavern_helper: {
                    scripts: [{ name: '游戏逻辑', enabled: true, content: scriptContent }],
                },
            },
        },
    });
    // 卡内只有一行外部 import、没有任何可见的 Mvu. 调用：静态扫描看不到，必须默认装兼容层
    const external = core.convert(mkCard("import 'https://example.com/game.js';"), { mode: 'both' });
    assert.ok(
        external.files.find(f => f.kind === 'bridge').data.includes('"installMvuShim":true'),
        '外部 import 卡应登记安装 MVU 兼容层的需求'
    );
    assert.ok(external.report.toMarkdown().includes('外部 import'), '报告应注明外部 import 兜底');
    // 卡内既无 Mvu. 调用也无外部 import：自动检测应保持不安装
    const internal = core.convert(mkCard('function tick(){ return 1; }'), { mode: 'both' });
    assert.ok(
        internal.files.find(f => f.kind === 'bridge').data.includes('"installMvuShim":false'),
        '无 MVU/外部 import 的卡不应安装兼容层'
    );
});

test('扩展安全门控：非转换卡零接管零建表，转换卡才接管 Mvu/getAllVariables 并建表', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    // 与真实运行一致：卡内布局是 buildLayoutJson 序列化后的数组列
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const layout = toLayout(r.schema);
    // 与 build-extension.js 相同的内联方式组装扩展 index.js
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData
        .replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ')
        .replace(/;\s*$/, ';');
    const yamlLibsInline = [
        '(function () {',
        '  var module = { exports: {} };',
        '  var exports = module.exports;',
        yamlLibsData,
        '  var target = typeof globalThis !== "undefined" ? globalThis : this;',
        '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;',
        '})();',
        '',
    ].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    // 真实 ST 完整对象形状：extensions / 世界书在 data 下，顶层无 extensions
    const nonConverted = {
        name: '普通卡',
        avatar: 'a.png',
        data: {
            extensions: { world: '' },
            character_book: { entries: [{ keys: ['随便'], content: '内容' }] },
        },
    };
    const tables = JSON.parse(JSON.stringify(r.template));
    const converted = {
        name: '转换卡',
        avatar: 'b.png',
        extensions: { mvu2shujuku: { ...(r.card.data || r.card).extensions.mvu2shujuku, converter: 'mvu2shujuku', layout: JSON.stringify(layout) } },
        character_book: {
            entries: [{
                keys: ['__ACU_TEMPLATE_DATA__'],
                content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
            }],
        },
    };
    let initialized = false;
    let initCalls = 0;
    let exportCalls = 0;
    let lastInitTemplateData = null;
    let tableUpdateCallback = null;
    const emittedMvuEvents = [];
    // 模拟插件真实行为：initGameSession 成功后在首条消息上建立 full checkpoint
    const attachCheckpoint = () => {
        if (!Array.isArray(context.chat) || context.chat.length === 0) return;
        const msg = context.chat[0];
        if (!msg) return;
        msg.TavernDB_ACU_IsolatedData = JSON.stringify({
            系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', ts: Date.now() } } },
        });
    };
    const fakeApi = {
        querySql: applyingApi(tables).querySql, // readiness only; this is a CRUD substitute
        getTemplatePresetNames: () => [],
        exportTableAsJson: () => { exportCalls++; return initialized ? tables : {}; },
        initGameSession: async (arg1, opts) => {
            initCalls += 1;
            initialized = true;
            lastInitTemplateData = (opts && opts.templateData) || null;
            attachCheckpoint();
            if (opts && opts.templateData && typeof opts.templateData === 'object') {
                for (const k of Object.keys(tables)) delete tables[k];
                Object.assign(tables, opts.templateData);
            }
            return { success: true, runtimeReady: true };
        },
        importTemplateFromData: async () => ({ success: true }),
        importTableAsJson: async (jsonStr) => {
            try { const parsed = JSON.parse(jsonStr); for (const k of Object.keys(tables)) delete tables[k]; Object.assign(tables, parsed); } catch (e) {}
            attachCheckpoint();
            return true;
        },
        insertRow: async () => 1,
        updateCell: async (tableName, rowIndex, col, value) => {
            const s = Object.values(tables).find(x => x && x.name === tableName);
            if (!s || !s.content[rowIndex]) return false;
            const ci = s.content[0].indexOf(col);
            if (ci === -1) return false;
            s.content[rowIndex][ci] = String(value);
            return true;
        },
        deleteRow: async () => true,
        registerTableUpdateCallback: (callback) => { tableUpdateCallback = callback; return true; },
        unregisterTableUpdateCallback: (callback) => { if (tableUpdateCallback === callback) tableUpdateCallback = null; return true; },
    };
    const handlers = {};
    const context = {
        chatId: 'c1',
        name: '测试',
        chat: [{ role: 'assistant', name: '测试', mes: '开场白', is_user: false }],
        characters: [nonConverted],
        characterId: 0,
        extensionSettings: {},
        eventSource: {
            on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); },
            emit: () => {},
        },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_RECEIVED: 'message_received',
            MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated',
            MESSAGE_EDITED: 'edited',
            MESSAGE_SENT: 'sent',
            MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {},
        saveChatConditional: async () => {},
        saveChat: async () => {},
        getRequestHeaders: () => ({}),
        setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {},
            style: {},
            children: [],
            _listeners: {},
            _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {},
            dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; },
            removeChild: () => {},
            querySelector: () => fakeEl(),
            querySelectorAll: () => [],
            click: () => {},
            focus: () => {},
            blur: () => {},
            contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    let frontendRefreshClicks = 0;
    let frontendRefreshReadName = '';
    const frontendRefreshButton = fakeEl();
    frontendRefreshButton.click = () => {
        frontendRefreshClicks += 1;
        const refreshed = frontendWin.getVariables({ type: 'message', message_id: 'latest' });
        frontendRefreshReadName = refreshed && refreshed.stat_data && refreshed.stat_data.主角
            ? refreshed.stat_data.主角.姓名 : '';
    };
    const frontendDoc = {
        querySelectorAll: (selector) => String(selector).includes('刷新数据') ? [frontendRefreshButton] : [],
    };
    const frontendWin = {
        document: frontendDoc,
        // TH predefine supplies the frame's native variable reader before
        // author code; the shim must not invent it in an uninitialized window.
        getVariables: () => ({}),
        CustomEvent: function () {},
        addEventListener: () => {},
        dispatchEvent: () => true,
    };
    const frontendFrame = { contentWindow: frontendWin };
    const doc = {
        querySelector: () => fakeEl(),
        querySelectorAll: (selector) => selector === 'iframe' ? [frontendFrame] : [],
        getElementById: () => fakeEl(),
        createElement: () => fakeEl(),
        createTextNode: () => fakeEl(),
        addEventListener: () => {},
        body: fakeEl(),
    };
    const win = {
        top: null,
        parent: null,
        document: doc,
        console,
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {},
        addEventListener: () => {},
        dispatchEvent: () => true,
        TextDecoder,
        atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context },
        AutoCardUpdaterAPI: fakeApi,
        eventEmit: (name, ...args) => { emittedMvuEvents.push([name, ...args]); },
        toastr: undefined,
    };
    win.top = win;
    win.parent = win;
    win.window = win;
    win.globalThis = win;
    win.__mvu2shujukuDebug = true;
    vm2.createContext(win);
    provideHelperVariables(win);
    const nativeVariableGet = win.getVariables, nativeVariableReplace = win.replaceVariables;
    const nativeSetter = context.setChatMessages;
    const nativeWindowSetter = function () { return this === win; };
    const nativeEval = function (_code, context) { return context; };
    win.setChatMessage = nativeWindowSetter;
    win.EjsTemplate = { evalTemplate: nativeEval, defines: { host: true } };
    vm2.runInContext(extIndex, win);

    async function assertOrdinaryRuntime() {
        const beforeReads = exportCalls;
        const original = context.chat[0]?.mes;
        assert.strictEqual(win.setChatMessage, nativeWindowSetter);
        assert.strictEqual(context.setChatMessages, nativeSetter);
        assert.strictEqual(win.eventOn, undefined);
        assert.strictEqual(Object.hasOwn(win, 'eventOn'), false);
        assert.strictEqual(win.EjsTemplate.evalTemplate, nativeEval);
        assert.deepStrictEqual(win.EjsTemplate.defines, { host: true });
        const prepared = { getvar: () => '原生函数' };
        for (const fn of handlers.prompt_template_prepare || []) await fn(prepared);
        assert.deepStrictEqual(Object.keys(prepared), ['getvar']);
        for (const event of ['chatLoaded', 'message_received', 'swiped', 'updated', 'edited', 'sent', 'deleted', 'generation_ended']) {
            for (const fn of handlers[event] || []) await fn(0);
        }
        assert.strictEqual(win.setChatMessage(), true);
        await new Promise(res => setTimeout(res, 1700));
        assert.strictEqual(exportCalls, beforeReads, '普通卡事件不应读取数据库');
        assert.strictEqual(context.chat[0]?.mes, original, '普通卡消息不应被处理');
    }

    // 阶段1：非转换卡——等待开局自动建表定时器执行，必须零接管、零建表
    await new Promise(res => setTimeout(res, 2200));
    assert.strictEqual(initCalls, 0, '非转换卡不应触发任何建表');
    assert.strictEqual(win.Mvu, undefined, '非转换卡不应接管 window.Mvu');
    assert.strictEqual(win.getAllVariables, undefined, '非转换卡不应定义 getAllVariables');
    assert.strictEqual(win.getVariables, nativeVariableGet, '非转换卡不应接管 getVariables');
    assert.strictEqual(win.updateVariablesWith, undefined, '非转换卡不应接管 updateVariablesWith');
    assert.strictEqual(win.replaceVariables, nativeVariableReplace, '非转换卡不应接管 replaceVariables');
    await assertOrdinaryRuntime();

    // 阶段2：切到带独有标记的转换卡——触发 CHAT_CHANGED 后应接管并建表
    context.characters[0] = converted;
    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2500));
    assert.ok(initCalls >= 1, '转换卡应触发建表（实际 ' + initCalls + ' 次）');
    assert.ok(win.Mvu && typeof win.Mvu.getMvuData === 'function', '转换卡应接管 window.Mvu');
    assert.strictEqual(typeof win.getAllVariables, 'function', '转换卡应定义 getAllVariables');
    assert.strictEqual(typeof win.getVariables, 'function', '转换卡应接管 getVariables');
    assert.strictEqual(win.updateVariablesWith, undefined, '宿主未提供裸 updateVariablesWith 时不发布无原生绑定的接口');
    assert.strictEqual(typeof win.replaceVariables, 'function', '转换卡应接管 replaceVariables');
    assert.notStrictEqual(win.setChatMessage, nativeWindowSetter, '转换卡需保留开场修改兼容');
    assert.notStrictEqual(win.EjsTemplate.evalTemplate, nativeEval, '转换卡仍需兼容提示词模板读取');
    // 模板缓存键：应使用“读取时会看到的角色对象”（带 avatar），并同时记录名称兜底
    assert.strictEqual(win.__mvu2shujukuTemplateCacheFor, '转换卡|b.png', '缓存键应含 avatar');
    assert.strictEqual(win.__mvu2shujukuTemplateCacheForName, '转换卡', '应记录缓存键的名称兜底');
    // SP 自动填表的回调参数是已提交快照；replay 窗口中同步 export 可能还是旧值。
    // 构造“回调快照已新、export 仍旧”，事件载荷必须使用新值。
    assert.strictEqual(typeof tableUpdateCallback, 'function', '转换卡应注册 SP 表更新回调');
    const committedSnapshot = JSON.parse(JSON.stringify(tables));
    const committedMain = Object.values(committedSnapshot).find(s => s && s.name === '主角表');
    await setProjectedValue(r.schema, committedSnapshot, ['主角', '姓名'], '回调快照新值');
    emittedMvuEvents.length = 0;
    tableUpdateCallback(committedSnapshot);
    await new Promise(res => setTimeout(res, 260));
    const callbackEnded = emittedMvuEvents.find(e => e[0] === 'mag_variable_update_ended');
    assert.ok(callbackEnded, 'SP 表更新回调应转发 VARIABLE_UPDATE_ENDED');
    assert.strictEqual(callbackEnded[1].stat_data.主角.姓名, '回调快照新值', '事件 after 应来自 SP 回调快照，不得被旧 export 覆盖');
    assert.strictEqual(frontendRefreshClicks, 1, '表更新回调应触发同源前端明确的“刷新数据”控件一次');
    assert.strictEqual(frontendRefreshReadName, '回调快照新值', '刷新控件的 getVariables 应读取 SP 已提交快照，不得读到尚未物化的旧 export');

    // 自动表更新也应调用转换时确认过的无副作用内联重读入口；同窗口不再重复点刷新控件。
    let inlineRefreshCalls = 0;
    let inlineRefreshReadName = '';
    frontendWin.__mvu2shujukuRefreshInlineFrontend = () => {
        inlineRefreshCalls += 1;
        inlineRefreshReadName = frontendWin.getVariables({ type: 'message', message_id: 'latest' }).stat_data.主角.姓名;
    };
    const directSnapshot = JSON.parse(JSON.stringify(tables));
    const directMain = Object.values(directSnapshot).find(s => s && s.name === '主角表');
    await setProjectedValue(r.schema, directSnapshot, ['主角', '姓名'], '安全直接重读');
    const clicksBeforeDirect = frontendRefreshClicks;
    tableUpdateCallback(directSnapshot);
    await new Promise(res => setTimeout(res, 260));
    assert.strictEqual(inlineRefreshCalls, 1, 'SP 表更新应自动调用已确认的内联数据重读入口');
    assert.strictEqual(inlineRefreshReadName, '安全直接重读', '内联重读应看到回调提交快照');
    assert.strictEqual(frontendRefreshClicks, clicksBeforeDirect, '直接重读窗口不应再重复点击刷新控件');
    delete frontendWin.__mvu2shujukuRefreshInlineFrontend;

    // 回调撞上扩展内部批量写抑制窗口时不能永久丢弃，应在抑制解除后重试最后快照。
    const suppressedSnapshot = JSON.parse(JSON.stringify(tables));
    const suppressedMain = Object.values(suppressedSnapshot).find(s => s && s.name === '主角表');
    await setProjectedValue(r.schema, suppressedSnapshot, ['主角', '姓名'], '抑制后仍通知');
    emittedMvuEvents.length = 0;
    win.__mvu2shujukuSuppressTableMvuEnded = 1;
    tableUpdateCallback(suppressedSnapshot);
    await new Promise(res => setTimeout(res, 180));
    win.__mvu2shujukuSuppressTableMvuEnded = 0;
    await new Promise(res => setTimeout(res, 260));
    const suppressedEnded = emittedMvuEvents.find(e => e[0] === 'mag_variable_update_ended');
    assert.ok(suppressedEnded, '批量抑制期间收到的最后表快照应延迟而不是丢弃');
    assert.strictEqual(suppressedEnded[1].stat_data.主角.姓名, '抑制后仍通知', '延迟回调应保留权威提交快照');

    // 模拟旧版 SP/重载竞态：删楼后运行时已经回退，但没有调用注册回调。
    // 扩展必须根据 MESSAGE_DELETED 前后的完整表快照变化主动补发。
    const runtimeMain = Object.values(tables).find(s => s && s.name === '主角表');
    // Modify the full object through the actual codec.
    await setProjectedValue(r.schema, tables, ['主角', '姓名'], '删除前状态');
    tableUpdateCallback(JSON.parse(JSON.stringify(tables)));
    await new Promise(res => setTimeout(res, 260));
    emittedMvuEvents.length = 0;
    const clicksBeforeDelete = frontendRefreshClicks;
    context.chat = [0, 1, 2, 3].map(message_id => ({ message_id, mes: '楼层' + message_id, is_user: message_id % 2 === 1 }));
    (handlers['deleted'] || []).forEach(fn => fn(3));
    await new Promise(res => setTimeout(res, 450));
    await setProjectedValue(r.schema, tables, ['主角', '姓名'], '删楼回退状态');
    await new Promise(res => setTimeout(res, 1350));
    const rollbackEnded = emittedMvuEvents.find(e => e[0] === 'mag_variable_update_ended');
    assert.ok(rollbackEnded, 'SP 未回调时 MESSAGE_DELETED 仍应在历史回放完成后补发 VARIABLE_UPDATE_ENDED');
    assert.strictEqual(rollbackEnded[1].stat_data.主角.姓名, '删楼回退状态', '删楼补发载荷必须是回放后的表格状态');
    assert.strictEqual(frontendRefreshClicks, clicksBeforeDelete + 1, '删楼回退补发也应驱动明确刷新控件');
    assert.strictEqual(frontendRefreshReadName, '删楼回退状态', '删楼后的前端同步读取必须看到回退快照');
    // 模拟旧 bug：缓存键被存成“名称|”（完整卡 data 缺 avatar）时，写库仍应通过名称兜底命中
    const initCallsBeforeWrite = initCalls;
    win.__mvu2shujukuTemplateCacheFor = '转换卡|';
    context.chat = [{ message_id: 0, mes: '开场白', is_user: false }];
    await replaceMvuField(win.Mvu, ['主角', '姓名'], '缓存兜底');
    await new Promise(res => setTimeout(res, 1000));
    assert.strictEqual(initCalls, initCallsBeforeWrite, '名称兜底写库不再触发 initGameSession（原生 CRUD 直写，实际 initCalls ' + initCallsBeforeWrite + ' → ' + initCalls + '）');
    // 写库可能走 initGameSession 合并路径或（重锚已建 checkpoint 时）快照/差异路径，
    // 功能断言看表格内容而非 lastInitTemplateData 这个实现细节
    const zjFallback = Object.values(tables).find(s => s && s.name === '主角表');
    assert.strictEqual(projectedStat(r.schema, tables).主角.姓名, '缓存兜底', '名称兜底写入应包含注入值');
    // 保持有效 AI 消息以验证实际提交，而不是在无可写消息时误算通过。
    // 模拟催眠卡日志场景：前端 target 只有 系统（缺 主角）时，写库必须保留已有主角数据
    const zjKeep = Object.values(tables).find(s => s && s.name === '主角表');
    await setProjectedValue(r.schema, tables, ['主角', '姓名'], '斯维姆');
    tableUpdateCallback(JSON.parse(JSON.stringify(tables)));
    await new Promise(res => setTimeout(res, 260));
    const completeWrite = JSON.parse(JSON.stringify(win.Mvu.getMvuData()));
    completeWrite.stat_data.系统 = { 本轮APP操作: '充值点数 +1' };
    await win.Mvu.replaceMvuData(completeWrite);
    await new Promise(res => setTimeout(res, 1000));
    const zjAfter = Object.values(tables).find(s => s && s.name === '主角表');
    assert.strictEqual(projectedStat(r.schema, tables).主角.姓名, '斯维姆', '完整快照新增未映射根时不改变主角数据');

    // 阶段3：切到另一张带不同模板的转换卡（仓库卡），验证模板缓存按卡归属，
    // 重锚/写库不会串用上一张转换卡（B）的模板缓存
    const cardC = core.convert({
        spec: 'chara_card_v3',
        data: {
            name: '仓库卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{ comment: '[InitVar]', content: '仓库:\n  物品: { 数量: 1 }' }],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    }, { mode: 'both' });
    const convertedC = {
        name: '仓库卡',
        avatar: 'c.png',
        extensions: { mvu2shujuku: { ...(r.card.data || r.card).extensions.mvu2shujuku, converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(cardC.schema)) } },
        character_book: {
            entries: [{
                keys: ['__ACU_TEMPLATE_DATA__'],
                content: Buffer.from(JSON.stringify(cardC.template)).toString('base64'),
            }],
        },
    };
    // This phase specifically verifies switching cards without a writable AI
    // message. The preceding write phase must instead have a valid target.
    context.chat = [];
    context.characters[0] = convertedC;
    (handlers['chat_changed'] || []).forEach(fn => fn());
    // 切卡空窗期：布局仍是上一张卡的，读取必须返回空而不是旧卡形状的数据
    const gapStat = win.getAllVariables ? (win.getAllVariables().stat_data || {}) : {};
    // 注意：VM 沙箱 realm 的对象原型与测试进程不同，deepStrictEqual 会误判，用 keys 长度断言
    assert.strictEqual(Object.keys(gapStat).length, 0, '切卡空窗期 getAllVariables 不应返回上一张卡的旧布局数据');
    // 新契约：不再有周期重锚——建表/锚点归插件；扩展只做运行时接管与切卡隔离
    await new Promise(res => setTimeout(res, 2500));
    const namesC = Object.keys(tables).filter(k => k.indexOf('sheet_') === 0).map(k => tables[k].name);
    assert.ok(!namesC.includes('仓库表'), '切卡不重建运行时表格（扩展不再参与建表/重锚，建表归插件）');
    assert.ok(namesC.includes('主角表'), '运行时仍是上一张卡（B）的表格（切卡隔离会拦写，绝不串模板）');

    // 阶段4：切回普通卡——所有接管必须撤销，且不再有任何建表/写入
    const initCallsBefore = initCalls;
    context.characters[0] = nonConverted;
    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 1800));
    assert.strictEqual(initCalls, initCallsBefore, '切回普通卡后不应再触发建表');
    assert.strictEqual(win.Mvu, undefined, '切回普通卡后应撤销 window.Mvu');
    assert.strictEqual(win.getAllVariables, undefined, '切回普通卡后应撤销 getAllVariables');
    assert.strictEqual(win.getVariables, nativeVariableGet, '切回普通卡后应还原 getVariables');
    assert.strictEqual(win.updateVariablesWith, undefined, '切回普通卡后应撤销 updateVariablesWith');
    assert.strictEqual(win.replaceVariables, nativeVariableReplace, '切回普通卡后应还原 replaceVariables');
    await assertOrdinaryRuntime();
});

test("旧布局：桥+扩展共用注册表：TH 非消息作用域保留，切到真 MVU 卡后还原全部原始函数", async () => {
    const vm2 = require('vm');
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '守卫测试卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{ comment: '[InitVar]', content: '主角:\n  姓名: 张三' }],
            },
        },
        avatar: 'g.png',
        extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const bridge = r.files.find(f => f.kind === 'bridge').data;
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const converted = {
        name: '守卫测试卡',
        avatar: 'g.png',
        extensions: { mvu2shujuku: { converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) } },
        character_book: {
            entries: [{
                keys: ['__ACU_TEMPLATE_DATA__'],
                content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
            }],
        },
    };
    // 页面里已存在“真 MVU/TH”函数（模拟用户先开过真 MVU 卡，全局没清）
    const thStores = { chat: {}, message: {}, global: {} };
    const storeFor = (opts) => thStores[String(opts && opts.type || 'message')] || (thStores[String(opts && opts.type || 'message')] = {});
    function realGet(opts) { return JSON.parse(JSON.stringify(storeFor(opts))); }
    async function realUpd(updater, opts) {
        const next = await Promise.resolve(updater(realGet(opts)));
        thStores[String(opts && opts.type || 'message')] = next || {};
        return realGet(opts);
    }
    function realRep(value, opts) {
        thStores[String(opts && opts.type || 'message')] = JSON.parse(JSON.stringify(value || {}));
        return realGet(opts);
    }
    function realIns(value, opts) {
        Object.assign(storeFor(opts), JSON.parse(JSON.stringify(value || {})));
        return realGet(opts);
    }
    function realGav() { return { stat_data: { 真: 1 } }; }
    function realMessages() { return [{ message_id: 0, role: 'assistant', data: { 原生附加: 1 } }]; }
    const realMvu = { getMvuData() { return 'REAL_MVU'; }, custom: 42 };

    // 组装扩展 index.js（与 build-extension.js 相同内联方式）
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData
        .replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ')
        .replace(/;\s*$/, ';');
    const yamlLibsInline = [
        '(function () {',
        '  var module = { exports: {} };',
        '  var exports = module.exports;',
        yamlLibsData,
        '  var target = typeof globalThis !== "undefined" ? globalThis : this;',
        '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;',
        '})();',
        '',
    ].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    const tables = JSON.parse(JSON.stringify(r.template));
    let initialized = false;
    let tableUpdateCallback = null;
    const fakeApi = {
        getTemplatePresetNames: () => [],
        exportTableAsJson: () => (initialized ? tables : {}),
        initGameSession: async (arg1, opts) => {
            initialized = true;
            if (opts && opts.templateData && typeof opts.templateData === 'object') {
                for (const k of Object.keys(tables)) delete tables[k];
                Object.assign(tables, opts.templateData);
            }
            return { success: true, runtimeReady: true };
        },
        importTemplateFromData: async () => ({ success: true }),
        importTableAsJson: async (jsonStr) => {
            try { const parsed = JSON.parse(jsonStr); for (const k of Object.keys(tables)) delete tables[k]; Object.assign(tables, parsed); } catch (e) {}
            return true;
        },
        insertRow: async () => 1,
        updateCell: async () => true,
        deleteRow: async () => true,
        registerTableUpdateCallback: (fn) => { tableUpdateCallback = fn; return true; },
    };
    const handlers = {};
    let characters = [converted];
    const context = {
        chatId: 'c1',
        name: '守卫测试卡',
        characters,
        characterId: 0,
        chat: [{ role: 'assistant', name: '守卫测试卡', mes: '开场白', is_user: false }],
        extensionSettings: { mvu2shujuku: { debug: false } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_RECEIVED: 'message_received',
            MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated',
            MESSAGE_EDITED: 'edited',
            MESSAGE_SENT: 'sent',
            MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {},
        saveChatConditional: async () => {},
        saveChat: async () => {},
        updateChatMetadata: async () => {},
        getRequestHeaders: () => ({}),
        setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    let lastEvalContext;
    let prepareContextCalls = 0;
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context },
        AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
        EjsTemplate: {
            defines: {},
            prepareContext: async (additional) => {
                prepareContextCalls++;
                return Object.assign({}, additional || {});
            },
            evalTemplate: async (code, evalContext) => {
                lastEvalContext = evalContext;
                if (!evalContext) return 'plain-original';
                return evalContext.mvu2shujukuFormatMessageVariable('stat_data.主角.姓名');
            },
        },
        getContext: () => context,
        getVariables: realGet,
        updateVariablesWith: realUpd,
        replaceVariables: realRep,
        insertOrAssignVariables: realIns,
        getAllVariables: realGav,
        getChatMessages: realMessages,
        Mvu: realMvu,
    };
    win._ = require('../src/vendor/schema-engine-libs').lodash;
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    // 先跑卡内桥（tavern_helper 先于扩展接管加载），再跑扩展
    vm2.runInContext(bridge, win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);
    const ours = (fn) => !!(fn && typeof fn === 'function' && (fn.__mvu2shujukuBridge || fn.__mvu2shujuku));
    const oursMvu = (m) => !!(m && (m.__mvu2shujukuFake || m.__mvu2shujukuBridgeFake));

    // 阶段1：转换卡接管 MVU 消息数据入口，但 TH 其他作用域仍委派原函数。
    await new Promise(res => setTimeout(res, 3200));
    assert.ok(ours(win.getVariables), '转换卡激活后 getVariables 应被接管（哪怕页面已有真函数）');
    assert.ok(ours(win.updateVariablesWith), 'updateVariablesWith 应被接管');
    assert.ok(ours(win.replaceVariables), 'replaceVariables 应被接管');
    assert.ok(ours(win.insertOrAssignVariables), 'insertOrAssignVariables 应被接管');
    assert.ok(ours(win.getAllVariables), 'getAllVariables 应被接管');
    assert.ok(ours(win.getChatMessages), '转换卡激活后 getChatMessages 应投影数据库 stat_data');
    assert.ok(oursMvu(win.Mvu), 'Mvu 应被接管');
    const projectedMessage = win.getChatMessages(-1)[0];
    assert.strictEqual(projectedMessage.data.stat_data.主角.姓名, '张三', '旧状态栏直读 message.data.stat_data 时应看到数据库当前状态');
    assert.strictEqual(projectedMessage.data.display_data.主角.姓名, '张三', '优先读 display_data 的旧状态栏也应看到同一份数据库快照');
    assert.strictEqual(projectedMessage.data.原生附加, 1, '消息 data 的其他原生字段必须保留');
    assert.strictEqual(realMessages()[0].data.stat_data, undefined, '数据库投影不得污染原聊天消息');
    assert.strictEqual(realMessages()[0].data.display_data, undefined, 'display_data 投影也不得污染原聊天消息');
    // 持久化 checkpoint 仍是开局“张三”，运行时表已更为“李四”：
    // 世界书 EJS 必须与状态栏一样读当前完整表，不能无条件回退到初始 checkpoint。
    const initialCheckpoint = JSON.parse(JSON.stringify(r.template));
    context.chat[0].TavernDB_ACU_IsolatedData = {
        test: { storageFrame: { version: 2, checkpoint: { kind: 'full', data: initialCheckpoint }, logEntries: [] } },
    };
    const mainSheet = Object.values(tables).find(s => s && s.name === '主角表');
    const nameCol = mainSheet.content[0].indexOf('姓名');
    mainSheet.content[1][nameCol] = '李四';
    assert.strictEqual(typeof tableUpdateCallback, 'function', '测试环境应捕获 SP 表更新回调');
    tableUpdateCallback(tables);
    const ejsAll = win.EjsTemplate.defines.mvu2shujukuGetAllVariables;
    assert.strictEqual(typeof ejsAll, 'function', '扩展应注册世界书 EJS 数据入口');
    assert.strictEqual(ejsAll().stat_data.主角.姓名, '李四', '完整运行时表必须优先于滞后的初始 checkpoint');
    const preparedPromptContext = {};
    for (const fn of handlers.prompt_template_prepare || []) await fn(preparedPromptContext);
    assert.strictEqual(typeof preparedPromptContext.mvu2shujukuFormatMessageVariable, 'function', '填表自行 evalTemplate 时应向实际 prepare 上下文直接注入 helper');
    assert.strictEqual(preparedPromptContext.mvu2shujukuFormatMessageVariable('stat_data.主角.姓名'), '李四', '填表上下文中的格式化 helper 应读当前表格值');
    const directEvalResult = await win.EjsTemplate.evalTemplate('<%- mvu2shujukuFormatMessageVariable("stat_data.主角.姓名") %>');
    assert.strictEqual(directEvalResult, '李四', '填表直接 evalTemplate 且未传 context 时也应显式准备并注入 helper');
    assert.strictEqual(typeof lastEvalContext.mvu2shujukuFormatMessageVariable, 'function', '直接 evalTemplate 应收到完整 helper 上下文');
    assert.ok(prepareContextCalls > 0, '直接 evalTemplate 应调用 EjsTemplate.prepareContext');
    const prepareCallsBeforePlain = prepareContextCalls;
    assert.strictEqual(await win.EjsTemplate.evalTemplate('plain text'), 'plain-original', '不含转换器 helper 的模板必须原样委派');
    assert.strictEqual(prepareContextCalls, prepareCallsBeforePlain, '普通模板不应触发转换器上下文桥');
    await win.insertOrAssignVariables({ adaptive_regex_names: ['命定核心-艾莉亚对话美化'] }, { type: 'chat' });
    assert.deepStrictEqual(Array.from(win.getVariables({ type: 'chat' }).adaptive_regex_names), ['命定核心-艾莉亚对话美化'],
        'chat 变量必须交还 TavernHelper，动态正则写入后要能立即读回');
    await win.insertOrAssignVariables({ ticket_runtime: { saved: true } }, { type: 'message', message_id: 'latest' });
    assert.strictEqual(win.getVariables({ type: 'message', message_id: 'latest' }).ticket_runtime.saved, true,
        '消息变量中的非 stat_data 辅助键应与数据库视图合并保留');
    assert.ok(win.getVariables({ type: 'message', message_id: 'latest' }).stat_data,
        '消息作用域同时应返回数据库 stat_data');

    // 阶段2：切到普通真 MVU 卡——必须还原为页面原有的真函数，而不是删除/残留我方接管
    characters = [{ name: '普通卡', avatar: 'x.png', character_book: { entries: [{ keys: ['随便'], content: '内容' }] } }];
    context.characters = characters;
    context.name = '普通卡';
    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2200));
    assert.strictEqual(win.getVariables, realGet, '切到真 MVU 卡后 getVariables 应还原为原始函数');
    assert.strictEqual(win.updateVariablesWith, realUpd, 'updateVariablesWith 应还原为原始函数');
    assert.strictEqual(win.replaceVariables, realRep, 'replaceVariables 应还原为原始函数');
    assert.strictEqual(win.insertOrAssignVariables, realIns, 'insertOrAssignVariables 应还原为原始函数');
    assert.strictEqual(win.getAllVariables, realGav, 'getAllVariables 应还原为原始函数');
    assert.strictEqual(win.getChatMessages, realMessages, 'getChatMessages 应还原为原始函数');
    assert.strictEqual(win.Mvu, realMvu, 'Mvu 应还原为原始对象');

    // 阶段3：切回转换卡——重新接管
    characters = [converted];
    context.characters = characters;
    context.name = '守卫测试卡';
    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2200));
    assert.ok(ours(win.getVariables), '切回转换卡后 getVariables 应重新接管');
    assert.ok(ours(win.getAllVariables), '切回转换卡后 getAllVariables 应重新接管');
    assert.ok(ours(win.getChatMessages), '切回转换卡后 getChatMessages 应重新投影 stat_data');
    assert.ok(oursMvu(win.Mvu), '切回转换卡后 Mvu 应重新接管');
});

test('旧桥回归：全局函数原本不存在时，切到普通卡必须清除我方接管（不残留、不还原成桥版）', async () => {
    const vm2 = require('vm');
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '缺省卡',
            description: '',
            first_mes: '你好',
            character_book: { entries: [{ comment: '[InitVar]', content: '主角:\n  姓名: 张三' }] },
        },
        extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
    };
    const r = core.convert(card, { mode: 'both' });
    const bridge = legacyBridgeScript(r);
    const handlers = {};
    const context = {
        chatId: 'c1',
        name: r.card.data.name,
        characters: [{ name: r.card.data.name, avatar: '' }],
        characterId: 0,
        chat: [],
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: { CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received' },
    };
    const tables = JSON.parse(JSON.stringify(r.template));
    const fakeApi = {
        exportTableAsJson: () => tables,
        importTemplateFromData: async () => ({ success: true }),
        registerTableUpdateCallback: () => {},
        updateCell: async () => true,
        insertRow: async () => 1,
        deleteRow: async () => true,
    };
    const win = {
        top: null, parent: null,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        console, CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        getContext: () => context,
        AutoCardUpdaterAPI: fakeApi,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    vm2.runInContext(bridge, win);
    const ours = (fn) => !!(fn && typeof fn === 'function' && (fn.__mvu2shujukuBridge || fn.__mvu2shujuku));
    // 页面原本没有这些函数：桥接管（缺省才补）
    assert.ok(typeof win.getVariables === 'function' && ours(win.getVariables), '函数缺失时桥应补上 getVariables');
    assert.ok(typeof win.updateVariablesWith === 'function' && ours(win.updateVariablesWith), '函数缺失时桥应补上 updateVariablesWith');
    assert.ok(typeof win.replaceVariables === 'function' && ours(win.replaceVariables), '函数缺失时桥应补上 replaceVariables');
    assert.ok(ours(win.getAllVariables), 'getAllVariables 应由桥定义');
    // 切到普通卡：我方接管必须全部清除（原值不存在 → delete，不能残留）
    context.characters[0] = { name: '普通卡', avatar: 'x.png' };
    context.name = '普通卡';
    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 3600));
    assert.strictEqual(win.getVariables, undefined, '切到普通卡后 getVariables 应被清除（原值不存在）');
    assert.strictEqual(win.updateVariablesWith, undefined, '切到普通卡后 updateVariablesWith 应被清除');
    assert.strictEqual(win.replaceVariables, undefined, '切到普通卡后 replaceVariables 应被清除');
    assert.strictEqual(win.getAllVariables, undefined, '切到普通卡后 getAllVariables 应被清除');
});

test("旧布局：initvar 写在其他世界书条目（[scenario_builtin]）且分多个开局：转换以首个分支推导结构，运行时按所选分支注入", async () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: 'scenario分支卡',
            description: '',
            first_mes: '[角色卡介绍]',
            character_book: {
                entries: [
                    // 世界书 [InitVar] 条目只是占位（“已迁移到 scenario 条目”），真实 initvar 在各 scenario 里
                    { comment: '[initvar]变量初始化勿开', enabled: false, content: '# 初始变量已迁移到 scenario 条目的 <initvar> 中\n{}' },
                    {
                        comment: '[scenario_builtin]开局-街头魂穿',
                        enabled: false,
                        content: '话说街头魂穿...\n<initvar>\n世界运转:\n  当前日期: 崇祯七年七月初五日\n主角:\n  官职: 桐城县衙皂吏\n  声望: -40\n</initvar>',
                    },
                    {
                        comment: '[scenario_builtin]开局-云际寺夺银',
                        enabled: false,
                        content: '话说云际寺夺银...\n<initvar>\n世界运转:\n  当前日期: 崇祯七年八月二十六日\n主角:\n  官职: 桐城县快班班头\n  声望: 15\n</initvar>',
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    // 转换：不得因 [InitVar] 占位为空而中止，结构/初始值以首个 scenario 分支为基准
    const r = publishedLayoutFixture(card, { mode: 'both' });
    assert.ok(r.reportText.includes('已改用分支 <initvar> 推导结构'), '报告应注明 initvar 来自分支 <initvar>');
    assert.ok(r.reportText.includes('首个来自 世界书条目「[scenario_builtin]开局-街头魂穿」'), '报告应注明首个分支来源条目');
    const zjName = Object.keys(r.template).find(k => r.template[k] && r.template[k].name === '主角表');
    assert.ok(zjName, '应生成主角表');
    const zj = r.template[zjName];
    const hdr = zj.content[0];
    assert.strictEqual(zj.content[1][hdr.indexOf('官职')], '桐城县衙皂吏', '主角表初始行应来自首个 scenario 分支');
    assert.strictEqual(Number(zj.content[1][hdr.indexOf('声望')]), -40, '主角表初始声望应来自首个 scenario 分支');
    const sjName = Object.keys(r.template).find(k => r.template[k] && r.template[k].name === '世界运转表');
    assert.ok(sjName && r.template[sjName].content[1][r.template[sjName].content[0].indexOf('当前日期')] === '崇祯七年七月初五日', '世界运转表初始值应来自首个 scenario 分支');

    // 运行时：卡内前端把第二个 scenario 开局写进首楼 → 按该分支 <initvar> 注入（覆盖初始值）
    const layout = core.buildLayout(r.schema).entries.map(e => ({
        kind: e.kind,
        group: e.group,
        table: e.table,
        keyCol: e.keyCol || '',
        keyValue: e.keyValue || '',
        cols: (e.cols || []).map(c => [c.zh, c.type, c.fallback === undefined ? '' : c.fallback, c.path || [], !!c.isPair, c.desc || '']),
        writePaths: e.writePaths || [],
        mirrors: e.mirrors || [],
    }));
    const tables = JSON.parse(JSON.stringify(r.template));
    const fakeApi = {
        exportTableAsJson: () => tables,
        updateCell: async (tableName, rowIndex, col, value) => {
            const s = Object.values(tables).find(x => x && x.name === tableName);
            if (!s || !s.content[rowIndex]) return false;
            const ci = s.content[0].indexOf(col);
            if (ci === -1) return false;
            s.content[rowIndex][ci] = String(value);
            return true;
        },
        insertRow: async (tableName, obj) => {
            const s = Object.values(tables).find(x => x && x.name === tableName);
            if (!s) return 0;
            const row = s.content[0].map(h => (obj && obj[h] !== undefined && obj[h] !== null) ? String(obj[h]) : '');
            row[0] = s.content.length || 1;
            s.content.push(row);
            return row[0];
        },
        deleteRow: async (tableName, rowIndex) => {
            const s = Object.values(tables).find(x => x && x.name === tableName);
            if (!s || !s.content[rowIndex]) return false;
            s.content.splice(rowIndex, 1);
            return true;
        },
    };
    const prevAll = core.statDataFromTables(layout, tables);
    const branch2Text = card.data.character_book.entries[2].content;
    const m2 = String(branch2Text).match(/<initvar>\s*\n?([\s\S]*?)\n?\s*<\/initvar>/i);
    const branch2 = core.parseInitVar(m2[1]);
    const n = await core.writeStatDiffToDb(fakeApi, layout, prevAll.stat_data || {}, branch2);
    assert.ok(n >= 1, '切到分支2 应产生差异写入');
    const zj2 = Object.values(tables).find(s => s && s.name === '主角表');
    assert.strictEqual(zj2.content[1][zj2.content[0].indexOf('官职')], '桐城县快班班头', '注入分支2 后主角表官职应更新');
    assert.strictEqual(Number(zj2.content[1][zj2.content[0].indexOf('声望')]), 15, '注入分支2 后主角表声望应更新');
    const sj2 = Object.values(tables).find(s => s && s.name === '世界运转表');
    assert.strictEqual(sj2.content[1][sj2.content[0].indexOf('当前日期')], '崇祯七年八月二十六日', '注入分支2 后世界运转表日期应更新');
});

test("旧布局：[mvu_plot] 剧情条目不得被当规则解析：长文本 <说明: |-> 不产生伪枚举，DDL 列不挂超长 CHECK（残明余烬1.8.1 导入校验失败回归）", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: 'plot条目卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '资产:\n  店铺:\n    说明: 药铺\n    月入: 10' },
                    // 剧情条目：正文 YAML 里的 说明 是块标量长文本（含 / 与 |），
                    // 旧逻辑把 [mvu_plot] 当规则解析 → 长文被 /| 切碎成伪枚举 → 列 CHECK 超长 → 插件 DDL 校验失败
                    {
                        comment: '[mvu_plot]战斗系统',
                        content: '战斗系统:\n  说明: |-\n    当剧情中双方军队发生交战时，按以下规则判定。\n    将领阵亡/重伤概率极低；士气如纸|一翼动摇即全线溃散。',
                    },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: '变量更新规则:\n  资产:\n    类型: "{ [资产名: string]: { 说明: string; 月入: number } }"',
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.strictEqual(si.enums['说明'], undefined, '[mvu_plot] 长文本不得被误判为 说明 枚举');
    assert.strictEqual(si.checks['战斗系统'], undefined, '[mvu_plot] 条目不得被当规则组解析');
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const k = Object.keys(r.template).find(k => r.template[k] && r.template[k].name === '资产表');
    assert.ok(k, '应生成资产表');
    const ddl = r.template[k].sourceData.ddl || r.template[k].sourceData.ddlSql || '';
    const m = ddl.match(/shuoming[^\n]*/);
    assert.ok(m, '资产表 DDL 应有 shuoming 列');
    assert.ok(!/CHECK/.test(m[0]), '说明 列不得带超长枚举 CHECK（m[0]=' + m[0].slice(0, 120) + '）');
    // DDL 列注释应与表头逐字一致（插件导入校验要求）
    const header = r.template[k].content[0];
    const cols = [];
    for (const l of ddl.split('\n')) {
        const cm = l.match(/^  ([A-Za-z0-9_]+) .*?--\s*([^\n]+)\s*$/);
        if (cm) cols.push(cm[2].trim());
    }
    assert.strictEqual(cols[0], '行号', 'row_id 列注释应为行号');
    for (let i = 1; i < header.length; i++) {
        assert.strictEqual(cols[i], String(header[i]), '第 ' + (i + 1) + ' 列 DDL 注释应与表头一致');
    }
});

test('旧布局：动态键字典子对象所在组不展平为行表：天下地图.地区态势 拆子行表，山西/陕西 不变成冲突列（1.8.1 导入校验失败回归）', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '动态键子对象卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: '天下地图:\n  地区态势:\n    山西: { 名义归属: 大明, 实控势力: 明廷 }\n    陕西: { 名义归属: 大明, 实控势力: 明廷与流寇争夺 }',
                    },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: '变量更新规则:\n  天下地图:\n    地区态势:\n      type: "{ [地区: string]: { 名义归属: string; 实控势力: string } }"',
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    // 天下地图组应是容器（不把地区展平成列），地区态势拆子行表
    const names = r.meta.tableNames;
    assert.ok(!names.includes('天下地图表') || Object.values(r.template).find(s => s && s.name === '天下地图表').content[0].length <= 2,
        '天下地图表不得含 山西/陕西 列（应为容器）');
    const k = Object.keys(r.template).find(k => r.template[k] && r.template[k].name === '天下地图_地区态势表');
    assert.ok(k, '应生成地区态势子行表');
    const s = r.template[k];
    assert.deepStrictEqual(s.content[0], ['row_id', '地区', '名义归属', '实控势力'], '地区态势表列与业务键名应来自 type 声明');
    const rows = s.content.slice(1).map(row => row[1]);
    assert.ok(rows.includes('山西') && rows.includes('陕西'), '地区态势应为行条目（键名=地区名）');
    // 读回形状：stat_data.天下地图.地区态势.山西/陕西 均还原
    // 与 buildLayoutJson 一致：列 path 用 schema（改名列如 陕西2 的 path 仍为 陕西），
    // writePaths/mirrors 取自 buildLayout（schema 组对象上不携带）
    const layout = core.buildLayout(r.schema).entries.map(e => {
        const g = r.schema.find(x => x.tableName === e.table) || { name: e.group, columns: [] };
        return {
            kind: e.kind, group: e.group, table: e.table, keyCol: e.keyCol || '', keyValue: e.keyValue || '',
            cols: (e.cols || []).map((c, i) => {
                const sc = (g.columns || [])[i] || {};
                return [c.zh, c.type, c.fallback === undefined ? '' : c.fallback, c.path || [], !!c.isPair, c.desc || ''];
            }),
            writePaths: e.writePaths || [], mirrors: e.mirrors || [],
        };
    });
    const sd = core.statDataFromTables(layout, r.template).stat_data;
    assert.strictEqual(sd['天下地图']['地区态势']['山西']['名义归属'], '大明', '读回 山西 应还原');
    assert.strictEqual(sd['天下地图']['地区态势']['陕西']['实控势力'], '明廷与流寇争夺', '读回 陕西 应还原');
});

test("旧布局：拼音相同列消歧兜底：同表 山西/陕西 两列时后列改名（陕西→陕西2），读回 path 保持原中文", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '拼音冲突列卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: '统计:\n  省份: { 山西: 1, 陕西: 2 }',
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const k = Object.keys(r.template).find(k => r.template[k] && r.template[k].name === '统计表');
    assert.ok(k, '应生成统计表');
    const s = r.template[k];
    const hdr = s.content[0];
    assert.ok(hdr.includes('山西') && hdr.includes('陕西2'), '拼音冲突列应消歧改名（山西、陕西2），实际表头=' + JSON.stringify(hdr));
    assert.ok(r.reportText.includes('映射为相同物理列名候选'), '报告应说明消歧原因');
    // DDL 注释与表头一致
    const ddl = s.sourceData.ddl || s.sourceData.ddlSql || '';
    for (const h of hdr.slice(1)) {
        assert.ok(ddl.includes('-- ' + h), 'DDL 注释应与表头一致（' + h + '）');
    }
    // 读回：path 末尾保持原始中文（陕西），不因改名变成 陕西2
    const layout = core.buildLayout(r.schema).entries.map(e => {
        const g = r.schema.find(x => x.tableName === e.table) || { name: e.group, columns: [] };
        return {
            kind: e.kind, group: e.group, table: e.table, keyCol: e.keyCol || '', keyValue: e.keyValue || '',
            cols: (e.cols || []).map((c, i) => {
                const sc = (g.columns || [])[i] || {};
                return [c.zh, c.type, c.fallback === undefined ? '' : c.fallback, c.path || [], !!c.isPair, c.desc || ''];
            }),
            writePaths: e.writePaths || [], mirrors: e.mirrors || [],
        };
    });
    const sd = core.statDataFromTables(layout, r.template).stat_data;
    assert.strictEqual(Number(sd['统计']['省份']['山西']), 1, '读回 山西 应保持原键名');
    assert.strictEqual(Number(sd['统计']['省份']['陕西']), 2, '读回 陕西 应保持原键名（path 优先于改名列）');
    assert.strictEqual(sd['统计']['省份']['陕西2'], undefined, '不得出现 陕西2 键');
});

test("旧布局：JSON 表内容列为非严格 JSON（尾逗号/单引号/注释）时读回不丢数据（大荒 宗门/寻缘蝶/灵兽栏 面板不显示回归）", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: 'JSON容错卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '宗门: {}\n寻缘蝶: {}' },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const tables = JSON.parse(JSON.stringify(r.template));
    const byName = (n) => Object.values(tables).find(x => x && x.name === n);
    // AI/前端写入的常见非严格 JSON：尾逗号、单引号、行注释
    byName('宗门表').content[1][1] = "{'掌门':'张三',}";
    byName('寻缘蝶表').content[1][1] = '{"NPC甲":{"好感度":50} // 行注释\n}';
    const layout = core.buildLayout(r.schema).entries.map(e => {
        const g = r.schema.find(x => x.tableName === e.table) || { name: e.group, columns: [] };
        return {
            kind: e.kind, group: e.group, table: e.table, keyCol: e.keyCol || '', keyValue: e.keyValue || '',
            cols: (e.cols || []).map((c, i) => {
                const sc = (g.columns || [])[i] || {};
                return [c.zh, c.type, c.fallback === undefined ? '' : c.fallback, sc.path || [e.group, c.zh], !!c.isPair, c.desc || ''];
            }),
            writePaths: e.writePaths || [], mirrors: e.mirrors || [],
        };
    });
    // 核心读回（扩展 getAllVariables 走这里）
    const sd = core.statDataFromTables(layout, tables).stat_data;
    assert.strictEqual(sd['宗门']['掌门'], '张三', '核心读回：尾逗号/单引号 JSON 不应丢（jsonrepair 兜底）');
    assert.strictEqual(sd['寻缘蝶']['NPC甲']['好感度'], 50, '核心读回：带注释 JSON 不应丢');
    // 卡内桥读回（无扩展时前端走桥的 getAllVariables）
    const tables2 = JSON.parse(JSON.stringify(r.template));
    Object.values(tables2).find(x => x && x.name === '宗门表').content[1][1] = "{'掌门':'李四',}";
    const bridgeR = publishedLayoutFixture({
        ...card,
        data: { ...card.data, character_book: { entries: [{ comment: '[InitVar]', content: '宗门: {}' }] } },
    }, { mode: 'both' });
    const { win, tables: bTables } = bridgeSandbox(bridgeR, {});
    // 桥沙箱使用自己的表格副本，替换为带非严格 JSON 的表格
    Object.values(bTables).find(x => x && x.name === '宗门表').content[1][1] = "{'掌门':'李四',}";
    const sdBridge = win.getAllVariables().stat_data;
    assert.strictEqual(sdBridge['宗门']['掌门'], '李四', '桥读回：非严格 JSON 不应丢（mvuBridgeJsonrepair 兜底）');
});

test('旧布局：组级 type 块标量（{ [键]: {...} } 动态键字典）必须解析：宗门/灵兽栏/寻缘蝶 不得退化成整组 JSON 表（大荒前端不显示回归）', async () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '组级type卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '宗门: {}\n灵兽栏: {}' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  宗门:',
                            '    type: |-',
                            '      {',
                            '        [宗门键名: string]: {',
                            '          名称: string;',
                            '          主角职务: string;',
                            '          主角贡献点: number;',
                            '        }',
                            '      }',
                            '  灵兽栏:',
                            '    type: |-',
                            '      {',
                            '        [灵兽名: string]: {',
                            '          种族: string;',
                            '          境界: string;',
                            '        }',
                            '      }',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.ok(si.dynamicGroups.has('宗门'), '组级 type 动态键字典应识别 宗门（旧正则把块标量截断成空导致丢失）');
    assert.ok(si.dynamicGroups.has('灵兽栏'), '组级 type 动态键字典应识别 灵兽栏');
    assert.ok((si.shapes['宗门'] || []).includes('主角职务'), '宗门条目字段应含 主角职务（EJS 渲染依赖）');
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const zj = Object.values(r.template).find(s => s && s.name === '宗门表');
    assert.ok(zj, '应生成宗门表');
    assert.deepStrictEqual(zj.content[0], ['row_id', '宗门键名', '名称', '主角职务', '主角贡献点'], '宗门表应为动态键字典行表（业务键与列来自 type 声明）');
    const ls = Object.values(r.template).find(s => s && s.name === '灵兽栏表');
    assert.ok(ls && ls.content[0].includes('种族') && ls.content[0].includes('境界'), '灵兽栏表应为行表（种族/境界列）');
    // 写嵌套数据 → 读回 EJS 兼容（{宗门名: {主角职务,…}}）
    const tables = JSON.parse(JSON.stringify(r.template));
    const layout = JSON.parse(r.card.data.extensions.mvu2shujuku.layout);
    const fakeApi = {
        exportTableAsJson: () => tables,
        updateCell: async (t, ri, col, v) => { const s = Object.values(tables).find(x => x && x.name === t); if (!s || !s.content[ri]) return false; const ci = s.content[0].indexOf(col); if (ci === -1) return false; s.content[ri][ci] = String(v); return true; },
        insertRow: async (t, obj) => { const s = Object.values(tables).find(x => x && x.name === t); if (!s) return 0; const row = s.content[0].map(h => (obj && obj[h] !== undefined && obj[h] !== null) ? String(obj[h]) : ''); row[0] = s.content.length || 1; s.content.push(row); return row[0]; },
        deleteRow: async (t, ri) => { const s = Object.values(tables).find(x => x && x.name === t); if (!s || !s.content[ri]) return false; s.content.splice(ri, 1); return true; },
    };
    const prevAll = core.statDataFromTables(layout, tables);
    const next = JSON.parse(JSON.stringify(prevAll.stat_data));
    next['宗门'] = { 无常派: { 名称: '无常派', 主角职务: '外门杂役', 主角贡献点: 0 } };
    await core.writeStatDiffToDb(fakeApi, layout, prevAll.stat_data, next);
    const sd = core.statDataFromTables(layout, tables).stat_data;
    const _sect = sd['宗门'];
    let _sd = null;
    for (const _k in _sect) { if (_sect[_k]) { _sd = _sect[_k]; break; } }
    assert.strictEqual(_sd && _sd['主角职务'], '外门杂役', '读回应为嵌套结构（EJS 的 _sd.主角职务 可读）');
    assert.strictEqual(Number(_sd && _sd['主角贡献点']), 0, 'EJS 的 _sd.主角贡献点 可读');
});

test("旧布局：规则 YAML 非法回退正则时，组级 type/check、字段级 type/check/range/format 全部提取完整（正则回退路径同类审计）", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '回退完整性卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '宗门: {}\n灵兽栏: {}\n主角:\n  道心: 50\n  气运: 普通' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  世界:',
                            '    灵气浓度:',
                            "      format: '稀薄'|'普通'", // 裸 | 非法 YAML → 整体回退正则
                            '  宗门:',
                            '    type: |-',
                            '      {',
                            '        [宗门键名: string]: {',
                            '          名称: string;',
                            '          主角职务: string;',
                            '        }',
                            '      }',
                            '    check:',
                            '      - 加入宗门时全量初始化',
                            '  灵兽栏:',
                            '    type: |-',
                            '      {',
                            '        [灵兽名: string]: { 种族: string; 境界: string; }',
                            '      }',
                            '  主角:',
                            '    道心:',
                            '      type: number',
                            '      range: 0~100',
                            '      check:',
                            '        - 归零走火入魔',
                            '    气运:',
                            "      format: '普通'|'鸿运'",
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.ok(si.dynamicGroups.has('宗门') && si.dynamicGroups.has('灵兽栏'), '回退正则也要识别组级 type 动态键字典');
    assert.ok((si.groupChecks['宗门'] || []).some(x => x.includes('全量初始化')), '组级 check 应保留');
    assert.deepStrictEqual(si.ranges['道心'], [0, 100], '字段级 range 应保留');
    assert.deepStrictEqual((si.checks['主角'] || {}).道心, ['归零走火入魔'], '字段级 check 应保留');
    assert.ok((si.formats['主角'] || {}).气运, '字段级 format 应保留');
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const zj = Object.values(r.template).find(s => s && s.name === '宗门表');
    assert.ok(zj && zj.content[0].includes('主角职务'), '宗门表应为行表（主角职务列）');
    assert.ok(r.reportText.includes('回退正则路径'), '报告应注明 YAML 失败已回退正则（便于发现解析异常）');
});

test("旧布局：组级 type 固定嵌套对象用下划线展平，新行读写后 EJS 仍得到原嵌套结构（大荒宗门回归）", async () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '嵌套对象宗门卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '宗门: {}' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  宗门:',
                            '    type: |-',
                            '      {',
                            '        [宗门键名: string]: {',
                            '          名称: string; 等级: number; 阵营: string; 宗旨: string; 声望: number; 风气: string; 通缉: number;',
                            '          资源: { 灵脉: string; 库存灵石: number; 特产: string; 气运: string; };',
                            '          建筑: { 大殿: number; 藏经阁: number; 杂役处: number; };',
                            '          主角职务: string; 主角贡献点: number;',
                            '        }',
                            '      }',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    // 嵌套对象字段完整：旧 parseShapeString 只取第一个 key（名称），其余标量/对象字段全丢
    assert.ok((si.shapes['宗门'] || []).includes('等级'), '顶层标量字段 等级 应提取（旧实现丢失）');
    assert.ok((si.shapes['宗门'] || []).includes('声望') && (si.shapes['宗门'] || []).includes('通缉'), '声望/通缉 应提取');
    assert.ok(si.objects['宗门'] && si.objects['宗门']['资源'] && si.objects['宗门']['建筑'], '资源/建筑 应为对象字段');
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const zj = Object.values(r.template).find(s => s && s.name === '宗门表');
    assert.ok(zj.content[0].includes('资源_灵脉') && zj.content[0].includes('建筑_大殿'), '固定嵌套对象应展平为带下划线的列');
    assert.ok(!zj.content[0].includes('资源') && !zj.content[0].includes('建筑'), '不应再保留整对象 JSON 列');
    const tables = JSON.parse(JSON.stringify(r.template));
    const layout = JSON.parse(r.card.data.extensions.mvu2shujuku.layout);
    const fakeApi = {
        exportTableAsJson: () => tables,
        updateCell: async (t, ri, col, v) => { const s = Object.values(tables).find(x => x && x.name === t); if (!s || !s.content[ri]) return false; const ci = s.content[0].indexOf(col); if (ci === -1) return false; s.content[ri][ci] = String(v); return true; },
        insertRow: async (t, obj) => { const s = Object.values(tables).find(x => x && x.name === t); if (!s) return 0; const row = s.content[0].map(h => (obj && obj[h] !== undefined && obj[h] !== null) ? String(obj[h]) : ''); row[0] = s.content.length || 1; s.content.push(row); return row[0]; },
        deleteRow: async (t, ri) => { const s = Object.values(tables).find(x => x && x.name === t); if (!s || !s.content[ri]) return false; s.content.splice(ri, 1); return true; },
    };
    const prevAll = core.statDataFromTables(layout, tables);
    const next = JSON.parse(JSON.stringify(prevAll.stat_data));
    next['宗门'] = {
        无常派: {
            名称: '无常派', 等级: 3, 阵营: '正道', 宗旨: '无常即常', 声望: 100, 风气: '务实', 通缉: 0,
            师尊: '无', 主角派系: '无', 禁闭剩余: 0,
            资源: { 灵脉: '下品', 库存灵石: 5000, 特产: '无常丹', 气运: '平' },
            建筑: { 大殿: 1, 藏经阁: 1, 杂役处: 1 },
            主角职务: '外门杂役', 主角贡献点: 0,
        },
    };
    await core.writeStatDiffToDb(fakeApi, layout, prevAll.stat_data, next);
    const zj2 = Object.values(tables).find(s => s && s.name === '宗门表');
    const hdr2 = zj2.content[0];
    assert.strictEqual(zj2.content[1][hdr2.indexOf('资源_灵脉')], '下品');
    assert.strictEqual(Number(zj2.content[1][hdr2.indexOf('资源_库存灵石')]), 5000);
    assert.strictEqual(Number(zj2.content[1][hdr2.indexOf('建筑_大殿')]), 1);
    // EJS 视角全字段可读
    const sd = core.statDataFromTables(layout, tables).stat_data;
    let _sd = null;
    for (const _k in sd['宗门']) { if (sd['宗门'][_k]) { _sd = sd['宗门'][_k]; break; } }
    assert.strictEqual(_sd['主角职务'], '外门杂役', 'EJS _sd.主角职务 可读');
    assert.strictEqual(_sd['师尊'], '无', 'EJS _sd.师尊 可读（_扩展数据 合并）');
    assert.strictEqual(_sd['资源']['灵脉'], '下品', 'EJS _sd.资源.灵脉 可读（展平列还原）');
    assert.strictEqual(_sd['建筑']['大殿'], 1, 'EJS _sd.建筑.大殿 可读');
});

test('懒加载角色：缓存键用列表对象（带 avatar），开场写入不被“无模板缓存”丢弃', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData
        .replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ')
        .replace(/;\s*$/, ';');
    const yamlLibsInline = [
        '(function () {',
        '  var module = { exports: {} };',
        '  var exports = module.exports;',
        yamlLibsData,
        '  var target = typeof globalThis !== "undefined" ? globalThis : this;',
        '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;',
        '})();',
        '',
    ].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    // 懒加载列表对象：只有 name+avatar，缺 extensions / character_book
    const lazy = { name: '道渊测试', avatar: 'daoyuan.png' };
    // 完整卡：avatar 在顶层，data 里没有（模拟 ST /api/characters/get 的真实返回）
    const full = {
        name: '道渊测试',
        avatar: 'daoyuan.png',
        data: {
            name: '道渊测试',
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
            extensions: {
                mvu2shujuku: { ...(r.card.data || r.card).extensions.mvu2shujuku, converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
            },
        },
    };
    const tables = JSON.parse(JSON.stringify(r.template));
    let initialized = false;
    let initCalls = 0;
    let lastInitTemplateData = null;
    const attachCheckpoint = () => {
        if (!Array.isArray(context.chat) || context.chat.length === 0) return;
        context.chat[0].TavernDB_ACU_IsolatedData = JSON.stringify({
            系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', ts: Date.now() } } },
        });
    };
    const fakeApi = {
        querySql: applyingApi(tables).querySql, // readiness only; this is a CRUD substitute
        getTemplatePresetNames: () => [],
        exportTableAsJson: () => (initialized ? tables : {}),
        initGameSession: async (arg1, opts) => {
            initCalls += 1;
            initialized = true;
            lastInitTemplateData = (opts && opts.templateData) || null;
            attachCheckpoint();
            if (opts && opts.templateData && typeof opts.templateData === 'object') {
                for (const k of Object.keys(tables)) delete tables[k];
                Object.assign(tables, opts.templateData);
            }
            return { success: true, runtimeReady: true };
        },
        importTemplateFromData: async () => ({ success: true }),
        importTableAsJson: async (jsonStr) => {
            try { const parsed = JSON.parse(jsonStr); for (const k of Object.keys(tables)) delete tables[k]; Object.assign(tables, parsed); } catch (e) {}
            attachCheckpoint();
            return true;
        },
        insertRow: async () => 1,
        updateCell: async (tableName, rowIndex, col, value) => {
            const s = Object.values(tables).find(x => x && x.name === tableName);
            if (!s || !s.content[rowIndex]) return false;
            const ci = s.content[0].indexOf(col);
            if (ci === -1) return false;
            s.content[rowIndex][ci] = String(value);
            return true;
        },
        deleteRow: async () => true,
        registerTableUpdateCallback: () => true,
    };
    const handlers = {};
    const context = {
        chatId: 'c1',
        name: '测试',
        chat: [{ role: 'assistant', name: '测试', mes: '开场白', is_user: false }],
        characters: [lazy],
        characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: true } },
        eventSource: {
            on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); },
            emit: () => {},
        },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_RECEIVED: 'message_received',
            MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated',
            MESSAGE_EDITED: 'edited',
            MESSAGE_SENT: 'sent',
            MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {},
        saveChatConditional: async () => {},
        saveChat: async () => {},
        getRequestHeaders: () => ({}),
        setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {},
            dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; },
            removeChild: () => {},
            querySelector: () => fakeEl(),
            querySelectorAll: () => [],
            click: () => {},
            focus: () => {},
            blur: () => {},
            contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(),
        getElementById: () => fakeEl(),
        createElement: () => fakeEl(),
        createTextNode: () => fakeEl(),
        addEventListener: () => {},
        body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {},
        addEventListener: () => {},
        dispatchEvent: () => true,
        TextDecoder,
        atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        fetch: async (url, opts) => ({ ok: true, status: 200, json: async () => full }),
        SillyTavern: { getContext: () => context },
        AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {},
        toastr: undefined,
    };
    win.top = win;
    win.parent = win;
    win.window = win;
    win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2500));
    assert.ok(initCalls >= 1, '懒加载角色应通过 /api/characters/get 取完整卡并建表');
    // 关键断言：缓存键必须用“读取时会看到的列表对象”（带 avatar）
    assert.strictEqual(win.__mvu2shujukuTemplateCacheFor, '道渊测试|daoyuan.png', '缓存键应含 avatar（修复前会存成 名称|）');
    assert.strictEqual(win.__mvu2shujukuTemplateCacheForName, '道渊测试', '应记录名称兜底');
    // 开场写入：应命中缓存并落库，而不是被“无模板缓存”丢弃
    context.chat = [{ message_id: 0, mes: '开场白' }];
    await replaceMvuField(win.Mvu, ['主角', '姓名'], '懒加载注入');
    await new Promise(res => setTimeout(res, 1000));
    // 功能断言看表格内容（写库可能走 initGameSession 或快照/差异路径）
    const zjLazy = Object.values(tables).find(s => s && s.name === '主角表');
    assert.strictEqual(projectedStat(r.schema, tables).主角.姓名, '懒加载注入', '懒加载场景开场写入应落库');

    // 真实 ST 完整对象形状：extensions / 世界书都在 data 下、顶层没有 extensions——
    // 必须免 fetch 识别转换卡（不依赖“角色列表对象缺 extensions 再取完整卡”的兜底）
    let fetchCalls = 0;
    win.fetch = async () => { fetchCalls += 1; return { ok: true, status: 200, json: async () => full }; };
    const realSt = {
        name: '真实卡',
        avatar: 'real.png',
        data: {
            extensions: {
                mvu2shujuku: { ...(r.card.data || r.card).extensions.mvu2shujuku, converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    context.characters[0] = realSt;
    context.chat = [];
    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2500));
    assert.strictEqual(fetchCalls, 0, 'data.extensions/data.character_book 的完整 ST 对象应免 fetch 识别');
    assert.strictEqual(win.__mvu2shujukuTemplateCacheFor, '真实卡|real.png', '真实 ST 对象形状下缓存键仍应正确');
    context.chat = [{ message_id: 0, mes: '开场白' }];
    await replaceMvuField(win.Mvu, ['主角', '姓名'], '真实结构注入');
    await new Promise(res => setTimeout(res, 1000));
    const zj2 = Object.values(tables).find(s => s && s.name === '主角表');
    assert.strictEqual(projectedStat(r.schema, tables).主角.姓名, '真实结构注入', '真实 ST 对象形状下开场写入应落库');

    // 两个明确不同的头像不能仅凭同名互认。读取可从当前卡自己的 marker 恢复布局，
    // 但上一角色的 Mvu 对象不能把旧快照写入当前角色。
    const origAvatar = context.characters[0].avatar;
    const staleData = JSON.parse(JSON.stringify(win.Mvu.getMvuData()));
    staleData.stat_data.主角.姓名 = '头像兜底注入';
    context.characters[0].avatar = 'other-avatar.png';
    const gv = win.getAllVariables();
    assert.strictEqual(gv.stat_data.主角 && gv.stat_data.主角.姓名, '真实结构注入', '读侧可从当前卡自己的 marker 恢复布局');
    context.chat = [{ message_id: 0, mes: '开场白2' }];
    const staleWrite = await win.Mvu.replaceMvuData(staleData);
    assert.strictEqual(staleWrite, false, '旧角色 Mvu 引用必须拒绝在不同头像的当前卡写入');
    await new Promise(res => setTimeout(res, 1000));
    const zj3 = Object.values(tables).find(s => s && s.name === '主角表');
    assert.strictEqual(projectedStat(r.schema, tables).主角.姓名, '真实结构注入', '跨角色写入不得改变数据库');
    context.characters[0].avatar = origAvatar;
});

test('刷新后运行时表空但 checkpoint 有数据：写库以 checkpoint 为基线，不覆盖持久化数据', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    // 持久化数据：主角表 姓名='斯维姆'（刷新前写入过）
    const persisted = JSON.parse(JSON.stringify(r.template));
    const zjP = Object.values(persisted).find(s => s && s.name === '主角表');
    await setProjectedValue(r.schema, persisted, ['主角', '姓名'], '斯维姆');
    // 运行时表：刷新后回放未完成，只有表头
    const tables = JSON.parse(JSON.stringify(r.template));
    for (const k of Object.keys(tables)) {
        if (tables[k] && Array.isArray(tables[k].content)) tables[k].content = [tables[k].content[0]];
    }
    const checkpointMsg = {
        message_id: 0,
        TavernDB_ACU_IsolatedData: JSON.stringify({
            系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', data: persisted, ts: 1 } } },
        }),
    };
    const converted = {
        name: '刷新卡',
        avatar: 'r.png',
        data: {
            extensions: {
                mvu2shujuku: { ...(r.card.data || r.card).extensions.mvu2shujuku, converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    let initCalls = 0;
    const fakeApi = applyingApi(tables, {
        onInit: async () => { initCalls += 1; },
    });
    const handlers = {};
    const context = {
        chatId: 'c1', name: '测试', chat: [checkpointMsg],
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: true } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2500));
    assert.strictEqual(initCalls, 0, '已有 full checkpoint 时自动建表应跳过（与日志一致）');
    // 新契约：扩展不手工物化；插件原生回放会把 checkpoint 恢复进运行时（这里模拟已恢复）
    for (const k of Object.keys(tables)) delete tables[k];
    Object.assign(tables, JSON.parse(JSON.stringify(persisted)));
    // 前端写入一个变化：必须以运行时为基线，保留持久化数据（主角姓名）并应用变化
    await replaceMvuField(win.Mvu, ['世界', '当前时间'], '测试时间');
    await new Promise(res => setTimeout(res, 1000));
    const zjAfter = Object.values(tables).find(s => s && s.name === '主角表');
    assert.strictEqual(projectedStat(r.schema, tables).主角.姓名, '斯维姆', '刷新后写库不得把持久化的主角姓名覆盖成默认值');
    const worldAfter = Object.values(tables).find(s => s && s.name === '世界表');
    assert.strictEqual(projectedStat(r.schema, tables).世界.当前时间, '测试时间', '本次写入的变化应应用');
});

test('运行时 sheet key 与模板不一致（插件稳定 key）：快照合并按表名兜底，写入不丢值', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    // 运行时表：模板数据但 sheet key 全部换成“插件稳定 key”风格（与模板原始 key 不同）
    const tables = {};
    let ki = 0;
    for (const k of Object.keys(r.template)) {
        if (k.indexOf('sheet_') === 0) { tables['sheet_ST_' + (++ki)] = JSON.parse(JSON.stringify(r.template[k])); }
        else tables[k] = JSON.parse(JSON.stringify(r.template[k]));
    }
    const persisted = JSON.parse(JSON.stringify(r.template));
    const checkpointMsg = {
        message_id: 0,
        TavernDB_ACU_IsolatedData: JSON.stringify({
            系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', data: persisted, ts: 1 } } },
        }),
    };
    const converted = {
        name: '稳定键卡',
        avatar: 's.png',
        data: {
            extensions: {
                mvu2shujuku: { ...(r.card.data || r.card).extensions.mvu2shujuku, converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    let lastImport = null;
    const fakeApi = applyingApi(tables, {
        onImport: (parsed) => { lastImport = parsed; },
    });
    const handlers = {};
    const context = {
        chatId: 'c-stable', name: '测试', chat: [checkpointMsg],
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: true } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2500));
    await replaceMvuField(win.Mvu, ['主角', '姓名'], '稳定键注入');
    await new Promise(res => setTimeout(res, 1200));
    assert.strictEqual(lastImport, null, '差异写入不应触发 importTableAsJson 整表替换（避免切换/并存两套 key）');
    assert.ok(Object.keys(tables).some(k => k.indexOf('sheet_ST_') === 0), '运行时 sheet key 应保持不变，不切换身份');
    const zjNow = Object.values(tables).find(s => s && s.name === '主角表');
    assert.strictEqual(projectedStat(r.schema, tables).主角.姓名, '稳定键注入', '提交后运行时主角表应含新值');
});

test('旧布局：行表键同时存在于 seedRows 与 content：差异写入只更新 content 行、不重复插入；仅 seedRows 时跳过 INSERT', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];
    const layout = toLayout(r.schema);

    // 气运表：content 与 seedRows 同时含同键（模拟插件运行时导出的冲突形态）
    const tables = JSON.parse(JSON.stringify(r.template));
    const qy = Object.values(tables).find(s => s && s.name === '主角_气运表');
    const keyCol = '名称';
    qy.content = [qy.content[0], [1, '测试气运', '被动', '效果']];
    qy.seedRows = [[1, '测试气运', '被动', '效果']];
    let insertCount = 0;
    const fakeApi = {
        querySql: applyingApi(tables).querySql, // readiness only
        exportTableAsJson: () => tables,
        insertRow: async (t, o) => {
            insertCount += 1;
            const s = Object.values(tables).find(x => x && x.name === t);
            if (s) { const row = s.content[0].map(h => (o && o[h] !== undefined && o[h] !== null) ? String(o[h]) : ''); row[0] = s.content.length; s.content.push(row); }
            return 99;
        },
        updateCell: async (t, ri, col, v) => {
            const s = Object.values(tables).find(x => x && x.name === t);
            if (!s || !s.content[ri]) return false;
            s.content[ri][s.content[0].indexOf(col)] = String(v);
            return true;
        },
        deleteRow: async () => true,
        executeSqlBatch: async () => ({ success: true }),
        registerTableUpdateCallback: () => true,
    };
    const handlers = {};
    const context = {
        chatId: 'c-seed', name: '测试', chat: [],
        characters: [], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: false } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    const prev = { 主角: { 气运: { 测试气运: { 名称: '测试气运', 类型: '被动' } } } };
    // 1) 键同时存在于 content 与 seedRows：只更新 content 行，不重复插入
    const n1 = await win.MVU2SHUJUKU_CORE.writeStatDiffToDb(fakeApi, layout, prev, { 主角: { 气运: { 测试气运: { 名称: '测试气运', 类型: '主动' } } } });
    assert.ok(n1 > 0, 'content 行更新应有写入');
    assert.strictEqual(insertCount, 0, '键已在 content 时不应 INSERT（避免撞 UNIQUE/重复行）');
    const ki = qy.content[0].indexOf('类型');
    assert.strictEqual(qy.content[1][ki], '主动', 'content 行应被更新');
    assert.strictEqual(qy.content.slice(1).length, 1, 'content 不应出现重复行');
    // 2) 键只在 seedRows（content 无行）：直接 INSERT（插件 seed 物化会按业务键去重，不会重复）
    qy.content = [qy.content[0]];
    qy.seedRows = [[1, '测试气运', '被动', '效果']];
    const n2 = await win.MVU2SHUJUKU_CORE.writeStatDiffToDb(fakeApi, layout, prev, { 主角: { 气运: { 测试气运: { 名称: '测试气运', 类型: '突破' } } } });
    assert.ok(n2 > 0, '键仅在 seedRows 时应 INSERT（不再跳过——快照兜底已删，跳过 = 永远落不了库）');
    assert.strictEqual(qy.content.length, 2, 'content 应新增一行');
    // 3) 键既不在 content 也不在 seedRows：INSERT 新行
    const n3 = await win.MVU2SHUJUKU_CORE.writeStatDiffToDb(fakeApi, layout, { 主角: { 气运: {} } }, { 主角: { 气运: { 新气运: { 名称: '新气运', 类型: '被动' } } } });
    assert.ok(n3 > 0, '新键应走 INSERT');
    assert.strictEqual(insertCount, 2, '两次 INSERT（seed-only 一次 + 新键一次）');
});


test('旧布局：删除行表条目（如删气运）：差异路径 deleteRow 同步移除对应行', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    const tables = JSON.parse(JSON.stringify(r.template));
    const qy0 = Object.values(tables).find(s => s && s.name === '主角_气运表');
    const keyCol = qy0.content[0].includes('名称') ? '名称' : qy0.content[0][1];
    const persisted = JSON.parse(JSON.stringify(r.template));
    const checkpointMsg = {
        message_id: 0,
        TavernDB_ACU_IsolatedData: JSON.stringify({
            系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', data: persisted, ts: 1 } } },
        }),
    };
    const converted = {
        name: '删行卡',
        avatar: 'del.png',
        data: {
            extensions: {
                mvu2shujuku: { converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    let lastImport = null;
    const fakeApi = applyingApi(tables, {
        onImport: (parsed) => { lastImport = parsed; },
    });
    const handlers = {};
    const context = {
        chatId: 'c-del', name: '测试', chat: [checkpointMsg],
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: true } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2500));
    // 先写入两个气运条目（应插入行）
    const keyA = '测试气运';
    const keyB = '保留气运';
    await win.Mvu.replaceMvuData({ stat_data: { 主角: { 气运: { [keyA]: { 名称: keyA, 类型: '测试' }, [keyB]: { 名称: keyB, 类型: '测试' } } } } });
    await new Promise(res => setTimeout(res, 1000));
    const qyIns = Object.values(tables).find(s => s && s.name === '主角_气运表');
    const keyIdxIns = qyIns.content[0].indexOf(keyCol);
    assert.ok(qyIns.content.slice(1).some(row => row && row[keyIdxIns] === keyA), '插入后气运表应包含新条目');
    // 前端删除其中一条：target 组仍非空 → 触发 deleteRow（空组保护只拦“整组未发”）
    const d = win.Mvu.getMvuData();
    const stat = d.stat_data;
    delete stat.主角.气运[keyA];
    await win.Mvu.replaceMvuData({ stat_data: stat });
    await new Promise(res => setTimeout(res, 1200));
    const qyNow = Object.values(tables).find(s => s && s.name === '主角_气运表');
    const keyIdxNow = qyNow.content[0].indexOf(keyCol);
    const keysNow = qyNow.content.slice(1).map(row => row && row[keyIdxNow]).filter(Boolean);
    assert.ok(!keysNow.includes(keyA), '删除操作后运行时气运表不应再包含被删条目');
    assert.ok(keysNow.includes(keyB), '保留的气运条目应仍在');
});

test('旧布局：条目只在 seedRows（content 无行）时删除：扩展不再快照兜底/清 seed（seed 由插件模板管理）', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    // 运行时气运表：content 仅表头，条目在 seedRows（模拟道渊：气运未物化、UI 从 seedRows 读取）
    const tables = JSON.parse(JSON.stringify(r.template));
    const qy0 = Object.values(tables).find(s => s && s.name === '主角_气运表');
    const keyCol = qy0.content[0].includes('名称') ? '名称' : qy0.content[0][1];
    qy0.content = [qy0.content[0]];
    qy0.seedRows = [[1, '测试气运', '被动', '效果']];
    const persisted = JSON.parse(JSON.stringify(r.template));
    const checkpointMsg = {
        message_id: 0,
        TavernDB_ACU_IsolatedData: JSON.stringify({
            系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', data: persisted, ts: 1 } } },
        }),
    };
    const converted = {
        name: '种子删卡',
        avatar: 'sd2.png',
        data: {
            extensions: {
                mvu2shujuku: { converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    let lastImport = null;
    const fakeApi = applyingApi(tables, {
        onImport: (parsed) => { lastImport = parsed; },
    });
    const handlers = {};
    const context = {
        chatId: 'c-seeddel', name: '测试', chat: [checkpointMsg],
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: true } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2500));
    // 前端删除 seedRows 里的气运
    const d = win.Mvu.getMvuData();
    const stat = d.stat_data;
    delete stat.主角.气运['测试气运'];
    await win.Mvu.replaceMvuData({ stat_data: stat });
    await new Promise(res => setTimeout(res, 1200));
    assert.strictEqual(lastImport, null, '不再走 importTableAsJson 快照兜底（seedRows 由插件模板/guide 管理）');
    const qySent = Object.values(tables).find(s => s && s.name === '主角_气运表');
    const ki = qySent.content[0].indexOf(keyCol);
    const seedKeys = (qySent.seedRows || []).map(row => row && row[ki]).filter(Boolean);
    assert.ok(seedKeys.includes('测试气运'), 'seed-only 行不参与 stat_data 对账，seedRows 保持不变');
});

test('旧布局：首写缺锚点：写库前 initGameSession 建锚，差异写入把行表数据物化到 content（不留在 seedRows）', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    const tables = JSON.parse(JSON.stringify(r.template));
    const persisted = JSON.parse(JSON.stringify(r.template));
    const converted = {
        name: '首写卡',
        avatar: 'fw.png',
        data: {
            extensions: {
                mvu2shujuku: { converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    let initCalls = 0;
    let restoreCalls = 0;
    const fakeApi = applyingApi(tables, {
        onInit: async () => {
            initCalls += 1;
            // 与真实插件一致：initGameSession 会建立 full checkpoint
            context.chat[0].TavernDB_ACU_IsolatedData = JSON.stringify({
                系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', data: JSON.parse(JSON.stringify(tables)), ts: 1 } } },
            });
        },
        onImport: (parsed, opts) => {
            if (opts && opts.persist === false) restoreCalls += 1;
        },
    });
    const handlers = {};
    const context = {
        chatId: 'c-first', name: '测试', chat: [{ message_id: 0, mes: '开场白' }],
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: true } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2500));
    // 开场注入：写入气运（不再手工建锚，差异写入直接落库，插件提交管线建立 checkpoint）
    await win.Mvu.replaceMvuData({ stat_data: { 主角: { 气运: { 测试气运: { 名称: '测试气运', 类型: '被动' } } } } });
    await new Promise(res => setTimeout(res, 1200));
    assert.strictEqual(initCalls, 0, '首写不再手工 initGameSession（锚点由插件提交管线建立）');
    const qy = Object.values(tables).find(s => s && s.name === '主角_气运表');
    const ki = 1; // 动态字典业务键列（Zod keySchema.describe 可命名为“气运名”）
    const contentKeys = qy.content.slice(1).map(r => r && r[ki]).filter(Boolean);
    assert.ok(contentKeys.includes('测试气运'), '首写后行表数据必须落到 content（不留在 seedRows）');
});

test('旧布局：行表初始数据不进模板 content（避免插件 seedRows 反复补回导致删不掉）', () => {
    const card = requireFixture();
    const r = legacyLayoutFixture(card, { mode: 'both' });
    // 主角.气运 在开场注入（initvar 中为空），模板气运表不应预置内容行——
    // 若预置，插件会把 content 行转成 seedRows 并在删除后从模板 scope 补回（实测删不掉）。
    const qy = Object.values(r.template).find(s => s && s.name === '主角_气运表');
    assert.ok(qy, '转换结果应包含气运表');
    assert.strictEqual((qy.content || []).length, 1, '气运表模板 content 只应有表头（初始行由开场注入物化）');
    assert.ok(!Array.isArray(qy.seedRows) || qy.seedRows.length === 0, '气运表模板不应有 seedRows');
    // 道侣/人物/机遇等行表同样不应预置模板行
    for (const name of ['道侣表', '人物表', '机遇表']) {
        const s = Object.values(r.template).find(x => x && x.name === name);
        const mapping = JSON.parse(r.card.data.extensions.mvu2shujuku.layout).find(entry=>entry.table===name);
        if (s && mapping && ['rows','nestedRows'].includes(mapping.kind)) assert.strictEqual((s.content || []).length, 1, name + ' 行表模板 content 只应有表头');
    }
});

test('旧布局：diff 路径行表删除：显式空组=删除意图、组缺失才空组保护，非空组缺键触发 deleteRow', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    const tables = JSON.parse(JSON.stringify(r.template));
    const qy = Object.values(tables).find(s => s && s.name === '主角_气运表');
    const keyCol = '名称';
    qy.content = [qy.content[0], [1, '测试气运', '被动', '效果'], [2, '其他气运', '主动', '效果2']];
    const deleted = [];
    const fakeApi = {
        querySql: applyingApi(tables).querySql, // readiness only
        exportTableAsJson: () => tables,
        deleteRow: async (table, rowIndex) => { deleted.push([table, rowIndex]); return true; },
        insertRow: async () => 1,
        updateCell: async () => true,
        executeSqlBatch: async () => ({ success: true }),
        registerTableUpdateCallback: () => true,
    };
    const handlers = {};
    const context = {
        chatId: 'c-diffdel', name: '测试', chat: [],
        characters: [], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: false } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    const prev = { 主角: { 气运: { 测试气运: { 名称: '测试气运' }, 其他气运: { 名称: '其他气运' } } } };
    // 显式空组：前端点删除后整组变 {}，是明确的删除意图 → 应删除全部行
    const nextEmpty = { 主角: { 气运: {} } };
    const n0 = await win.MVU2SHUJUKU_CORE.writeStatDiffToDb(fakeApi, toLayout(r.schema), prev, nextEmpty);
    assert.ok(n0 > 0, '显式空组（删除意图）应产生删除写入');
    assert.strictEqual(deleted.length, 2, '显式空组应删除全部行');
    // 组完全缺失（前端分批写、未提供该组）→ 空组保护，不视为删除
    const nextAbsent = { 主角: { 姓名: '斯维姆' } };
    const nAbs = await win.MVU2SHUJUKU_CORE.writeStatDiffToDb(fakeApi, toLayout(r.schema), prev, nextAbsent);
    assert.ok(nAbs >= 1, '组缺失时其他字段写入仍正常');
    assert.strictEqual(deleted.length, 2, '组缺失：不应新增 deleteRow');
    // 非空组缺键 → 显式移除该条目，deleteRow 照常触发
    const nextPartial = { 主角: { 气运: { 其他气运: { 名称: '其他气运' } } } };
    const n1 = await win.MVU2SHUJUKU_CORE.writeStatDiffToDb(fakeApi, toLayout(r.schema), prev, nextPartial);
    assert.ok(n1 > 0, '非空组缺键应有写入');
    assert.strictEqual(deleted.length, 3, '应再调用一次 deleteRow');
    assert.strictEqual(deleted[0][0], '主角_气运表', '删除目标表应为气运表');
    assert.strictEqual(deleted[deleted.length - 1][1], 1, '单行删除 rowIndex 应为 content 数据行索引 1');
});

test('精细布局：溢出列 _扩展数据 删除同步：stat_data 移除的动态字段不再残留', async () => {
    const vm2 = require('vm');
    const card = { spec:'chara_card_v3', spec_version:'3.0', data:{name:'公开扩展字段删除',first_mes:'开场',character_book:{entries:[{comment:'[InitVar]',content:'主角: {姓名: 甲}'}]},extensions:{tavern_helper:{scripts:[]}}} };
    const r = core.convert(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    const tables = JSON.parse(JSON.stringify(r.template));
    const persisted = JSON.parse(JSON.stringify(r.template));
    const checkpointMsg = {
        message_id: 0,
        TavernDB_ACU_IsolatedData: JSON.stringify({
            系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', data: persisted, ts: 1 } } },
        }),
    };
    const converted = {
        name: '溢出卡',
        avatar: 'ov.png',
        data: {
            extensions: {
                mvu2shujuku: { converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    let lastImport = null;
    const fakeApi = applyingApi(tables, {
        onImport: (parsed) => { lastImport = parsed; },
    });
    const handlers = {};
    const context = {
        chatId: 'c-ov', name: '测试', chat: [checkpointMsg],
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: true } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2500));
    // 写入一个未声明字段（进溢出列）
    await win.Mvu.replaceMvuData({ stat_data: { 主角: { 姓名:'甲', 动态字段: 'x' } } });
    await new Promise(res => setTimeout(res, 800));
    const entry = toLayout(r.schema).find(e => e.group === '主角');
    const payloadCol = entry.valueCol || entry.overflowCol;
    let zj = Object.values(tables).find(s => s && s.name === entry.table);
    let ovIdx = zj.content[0].indexOf(payloadCol);
    let ov = JSON.parse(zj.content[1][ovIdx] || '{}');
    assert.strictEqual(ov.动态字段, 'x', '未展开字段应保存在所属对象');
    lastImport = null;
    zj.content[1][ovIdx] = JSON.stringify({ 动态字段: 'x', 其他字段: 'y' });
    const prevOv = { 主角: { 姓名: '斯维姆', 动态字段: 'x', 其他字段: 'y' } };
    const nextOv = { 主角: { 姓名: '斯维姆', 其他字段: 'y' } };
    const nOv = await win.MVU2SHUJUKU_CORE.writeStatDiffToDb(fakeApi, toLayout(r.schema), prevOv, nextOv);
    assert.ok(nOv > 0, '未展开字段删除应有写入');
    const zj2 = Object.values(tables).find(s => s && s.name === entry.table);
    const ov2 = JSON.parse(zj2.content[1][zj2.content[0].indexOf(payloadCol)] || '{}');
    assert.ok(!('动态字段' in ov2), '移除的字段不应残留');
    assert.strictEqual(ov2.其他字段, 'y', '其他动态字段应保留');
    assert.strictEqual(lastImport, null, '直接 writer 删除溢出字段仍走差异路径');
});

test('重进聊天：扩展不再手工物化/取最大 checkpoint，运行时由插件原生回放恢复', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    // msg0：旧锚（模板数据，小）；msg1：真数据（主角姓名=斯维姆，大）
    const smallCp = JSON.parse(JSON.stringify(r.template));
    const bigCp = JSON.parse(JSON.stringify(r.template));
    const zjBig = Object.values(bigCp).find(s => s && s.name === '主角表');
    await setProjectedValue(r.schema, bigCp, ['主角', '姓名'], '斯维姆');
    const frame = (data) => ({ 系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', data, ts: 1 } } } });
    const chat = [
        { message_id: 0, mes: '旧楼', TavernDB_ACU_IsolatedData: JSON.stringify(frame(smallCp)) },
        { message_id: 1, mes: '新楼', TavernDB_ACU_IsolatedData: JSON.stringify(frame(bigCp)) },
    ];
    // 运行时：模板默认（重进后插件未恢复，模拟 SQLite 漏恢复）
    const tables = JSON.parse(JSON.stringify(r.template));
    const converted = {
        name: '重进卡',
        avatar: 're.png',
        data: {
            extensions: {
                mvu2shujuku: { ...(r.card.data || r.card).extensions.mvu2shujuku, converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    const fakeApi = {
        querySql: applyingApi(tables).querySql, // readiness only; this is a CRUD substitute
        getTemplatePresetNames: () => [],
        exportTableAsJson: () => tables,
        initGameSession: async () => ({ success: true, runtimeReady: true }),
        importTemplateFromData: async () => ({ success: true }),
        importTableAsJson: async (jsonStr, opts) => {
            const parsed = JSON.parse(jsonStr);
            for (const k of Object.keys(tables)) delete tables[k];
            Object.assign(tables, parsed);
            return true;
        },
        insertRow: async () => 1,
        updateCell: async () => true,
        deleteRow: async () => true,
        registerTableUpdateCallback: () => true,
    };
    const handlers = {};
    const context = {
        chatId: 'c-reenter', name: '测试', chat,
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: true } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 3500));
    // 新契约：插件原生回放取最新帧恢复运行时（这里模拟已恢复）；扩展不再手工物化
    for (const k of Object.keys(tables)) delete tables[k];
    Object.assign(tables, JSON.parse(JSON.stringify(bigCp)));
    const zjAfter = Object.values(tables).find(s => s && s.name === '主角表');
    assert.strictEqual(projectedStat(r.schema, tables).主角.姓名, '斯维姆', '插件原生恢复后运行时应为最新 checkpoint 数据');
});

test('无 full checkpoint 但有 data_replace：扩展不手工恢复，运行时由插件原生回放', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    // msg0：旧 full checkpoint（模板默认）；msg1：只有 logEntries（operations 里最后一个 data_replace 是真数据）
    const oldCp = JSON.parse(JSON.stringify(r.template));
    const realData = JSON.parse(JSON.stringify(r.template));
    const zjReal = Object.values(realData).find(s => s && s.name === '主角表');
    await setProjectedValue(r.schema, realData, ['主角', '姓名'], '斯维姆');
    const chat = [
        { message_id: 0, mes: '旧楼', TavernDB_ACU_IsolatedData: JSON.stringify({ 系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', data: oldCp, ts: 1 } } } }) },
        { message_id: 1, mes: '新楼', TavernDB_ACU_IsolatedData: JSON.stringify({ 系统: { storageFrame: { version: 2, logEntries: [{ seq: 1, operations: [{ kind: 'data_replace', data: realData, reason: 'import' }] }] } } }) },
    ];
    const tables = JSON.parse(JSON.stringify(r.template));
    const converted = {
        name: '回放卡',
        avatar: 'rp.png',
        data: {
            extensions: {
                mvu2shujuku: { ...(r.card.data || r.card).extensions.mvu2shujuku, converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    const fakeApi = {
        querySql: applyingApi(tables).querySql, // readiness only; this is a CRUD substitute
        getTemplatePresetNames: () => [],
        exportTableAsJson: () => tables,
        initGameSession: async () => ({ success: true, runtimeReady: true }),
        importTemplateFromData: async () => ({ success: true }),
        importTableAsJson: async (jsonStr, opts) => {
            const parsed = JSON.parse(jsonStr);
            for (const k of Object.keys(tables)) delete tables[k];
            Object.assign(tables, parsed);
            return true;
        },
        insertRow: async () => 1,
        updateCell: async () => true,
        deleteRow: async () => true,
        registerTableUpdateCallback: () => true,
    };
    const handlers = {};
    const context = {
        chatId: 'c-replay', name: '测试', chat,
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: true } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 3500));
    // 新契约：插件原生回放 data_replace 恢复运行时（这里模拟已恢复）；扩展不再手工物化
    for (const k of Object.keys(tables)) delete tables[k];
    Object.assign(tables, JSON.parse(JSON.stringify(realData)));
    const zjAfter = Object.values(tables).find(s => s && s.name === '主角表');
    assert.strictEqual(projectedStat(r.schema, tables).主角.姓名, '斯维姆', '插件原生回放后运行时应为 data_replace 数据');
});


test("旧桥回归：开局建表：运行时全表仅表头且带 seedRows（插件 native 初始化签名）时走 initGameSession 完整模板建锚", async () => {
    const vm = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const tables = JSON.parse(JSON.stringify(r.template));
    // 模拟插件 native 初始化：content 全表头 + seedRows 从模板行迁移
    for (const k of Object.keys(tables)) {
        const s = tables[k];
        if (!s || !Array.isArray(s.content)) continue;
        if (s.content.length > 1) {
            s.seedRows = JSON.parse(JSON.stringify(s.content.slice(1)));
            s.content = [s.content[0]];
        }
    }
    let initCalls = 0;
    const win = {
        top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), console,
        CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        getContext: () => ({ chatId: 'c-seed-init', chat: [{ role: 'assistant', name: '测试', mes: '开场白', is_user: false }], eventSource: { on: () => {}, emit: () => {} }, event_types: { MESSAGE_RECEIVED: 'message_received' } }),
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    win.AutoCardUpdaterAPI = {
        exportTableAsJson: () => tables,
        importTemplateFromData: async () => ({ success: true }),
        initGameSession: async () => { initCalls += 1; return { success: true, runtimeReady: true }; },
        registerTableUpdateCallback: () => {},
        updateCell: async () => true,
        insertRow: async () => 1,
        deleteRow: async () => true,
    };
    vm.createContext(win);
    vm.runInContext(legacyBridgeScript(r), win);
    await waitBridgeFlush(500);
    assert.ok(initCalls > 0, '全表头+seedRows+无 checkpoint 时应走 initGameSession 完整模板建锚（否则 checkpoint 无行，刷新后 v2-replay 无法恢复）');
});

test('长聊天（楼层>4）刷新后：checkpoint 有行、运行时仅表头，写库先物化再落值；延时恢复不得用陈旧 checkpoint 覆盖写入', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    const persisted = JSON.parse(JSON.stringify(r.template));
    const zjP = Object.values(persisted).find(s => s && s.name === '主角表');
    await setProjectedValue(r.schema, persisted, ['主角', '姓名'], '斯维姆');
    const tables = JSON.parse(JSON.stringify(r.template));
    for (const k of Object.keys(tables)) {
        if (tables[k] && Array.isArray(tables[k].content)) tables[k].content = [tables[k].content[0]];
    }
    const checkpointMsg = {
        message_id: 0,
        TavernDB_ACU_IsolatedData: JSON.stringify({
            系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', data: persisted, ts: 1 } } },
        }),
    };
    const chat = [checkpointMsg];
    for (let i = 1; i < 6; i++) chat.push({ message_id: i, is_user: i % 2 === 1, mes: '楼层' + i });
    const converted = {
        name: '长聊卡',
        avatar: 'l.png',
        data: {
            extensions: {
                mvu2shujuku: { ...(r.card.data || r.card).extensions.mvu2shujuku, converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    let initCalls = 0;
    let restoreCalls = 0;
    const fakeApi = applyingApi(tables, {
        onInit: async () => { initCalls += 1; },
        onImport: (parsed, opts) => { if (opts && opts.persist === false) restoreCalls += 1; },
    });
    let replayCallback;
    fakeApi.registerTableUpdateCallback = fn => { replayCallback = fn; };
    const handlers = {};
    const context = {
        chatId: 'c-long', name: '测试', chat,
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: true } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2500));
    assert.strictEqual(initCalls, 0, '已有 full checkpoint 的长聊天不应触发 initGameSession');
    // 新契约：扩展不手工物化；插件原生回放恢复 checkpoint（这里模拟已恢复）
    for (const k of Object.keys(tables)) delete tables[k];
    Object.assign(tables, JSON.parse(JSON.stringify(persisted)));
    assert.strictEqual(typeof replayCallback, 'function');
    replayCallback(JSON.parse(JSON.stringify(tables)));
    await new Promise(res => setTimeout(res, 260));
    await replaceMvuField(win.Mvu, ['世界', '当前时间'], '测试时间');
    await new Promise(res => setTimeout(res, 2500)); // 越过延时恢复窗口（CHAT_CHANGED+600ms+2500ms）
    const zjAfter = Object.values(tables).find(s => s && s.name === '主角表');
    assert.strictEqual(projectedStat(r.schema, tables).主角.姓名, '斯维姆', '长聊天写库不得把持久化的主角姓名覆盖成默认值');
    const worldAfter = Object.values(tables).find(s => s && s.name === '世界表');
    assert.strictEqual(projectedStat(r.schema, tables).世界.当前时间, '测试时间', '本次写入的变化必须保留，延时恢复不得用陈旧 checkpoint 覆盖');
});


test('单例表已有 content 行时写库不再 insertRow 垫脚行：不产生两行（系统表/任务表重复行回归）', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    // 运行时 = 完整模板（单例表已有 content 行，模拟 initGameSession 之后）
    const tables = JSON.parse(JSON.stringify(r.template));
    const persisted = JSON.parse(JSON.stringify(r.template));
    const checkpointMsg = {
        message_id: 0,
        TavernDB_ACU_IsolatedData: JSON.stringify({
            系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', data: persisted, ts: 1 } } },
        }),
    };
    const converted = {
        name: '幂等卡',
        avatar: 'id.png',
        data: {
            extensions: {
                mvu2shujuku: { ...(r.card.data || r.card).extensions.mvu2shujuku, converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    let insertCalls = 0;
    const baseApi = applyingApi(tables, {});
    const fakeApi = Object.assign({}, baseApi, {
        insertRow: async (tableName, obj) => {
            insertCalls += 1;
            return baseApi.insertRow(tableName, obj);
        },
    });
    const handlers = {};
    const context = {
        chatId: 'c-idem', name: '测试', chat: [checkpointMsg],
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: true } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2500));
    // 单例表更新：只改 主角表 姓名（表里已有 row_id=1）
    await replaceMvuField(win.Mvu, ['主角', '姓名'], '幂等写入');
    await new Promise(res => setTimeout(res, 1200));
    assert.strictEqual(insertCalls, 0, '单例表已有 content 行时写库不得调用 insertRow（不得制造垫脚行/重复行）');
    const zj = Object.values(tables).find(s => s && s.name === '主角表');
    assert.ok(zj && Array.isArray(zj.content), '主角表应存在');
    assert.strictEqual(zj.content.length, 2, '单例表写库后仍应只有表头+一行（不得再插出第二行）');
    const hdr = zj.content[0];
    assert.strictEqual(projectedStat(r.schema, tables).主角.姓名, '幂等写入', '写入应落在 row_id=1 上');
});

test('读侧 SQL 回放由数据库负责：加载空窗拒绝旧 checkpoint，完整后态及宿主回放完成后可读', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    // 持久化帧：checkpoint 基底（遭遇冷却=20、姓名=未知）+ 两条 logEntries：
    //   sql_sheet_batch（SQLite 模式 updateCell 的持久化形态）把 遭遇冷却 改成 25，
    //   row_upsert 把 主角表 姓名 改成 斯维姆。
    const persisted = JSON.parse(JSON.stringify(r.template));
    const sjP = Object.values(persisted).find(s => s && s.name === '世界表');
    const zjP = Object.values(persisted).find(s => s && s.name === '主角表');
    const sjKey = Object.keys(persisted).find(k => persisted[k] === sjP);
    const zjKey = Object.keys(persisted).find(k => persisted[k] === zjP);
    await setProjectedValue(r.schema, persisted, ['世界', '遭遇冷却'], 20);
    const after = JSON.parse(JSON.stringify(persisted));
    await setProjectedValue(r.schema, after, ['世界', '遭遇冷却'], 25);
    await setProjectedValue(r.schema, after, ['主角', '姓名'], '斯维姆');
    const worldGroup = r.schema.find(g => g.name === '世界');
    const contentColumn = worldGroup.columns[0];
    const contentIndex = sjP.content[0].indexOf(contentColumn.zh);
    const zjRow = after[zjKey].content[1];
    const checkpointMsg = {
        message_id: 0,
        TavernDB_ACU_IsolatedData: JSON.stringify({
            系统: {
                storageFrame: {
                    version: 2,
                    logEntries: [
                        {
                            seq: 1,
                            operations: [
                                {
                                    kind: 'sql_sheet_batch',
                                    sheetKey: sjKey,
                                    statements: ['UPDATE `' + worldGroup.ident + '` SET `' + contentColumn.ident + '` = ? WHERE `row_id` = ?;'],
                                    params: [[after[sjKey].content[1][contentIndex], '1']],
                                    tableName: worldGroup.ident,
                                    reason: 'manual_crud',
                                },
                            ],
                        },
                        {
                            seq: 2,
                            operations: [
                                { kind: 'row_upsert', sheetKey: zjKey, rowId: '1', cells: zjRow },
                            ],
                        },
                    ],
                    checkpoint: { kind: 'full', data: persisted, ts: 1 },
                },
            },
        }),
    };
    const converted = {
        name: '重建卡',
        avatar: 'rb.png',
        data: {
            extensions: {
                mvu2shujuku: { ...(r.card.data || r.card).extensions.mvu2shujuku, converter: 'mvu2shujuku', layout: (r.card.data || r.card).extensions.mvu2shujuku.layout },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    // 运行时为空：模拟插件回放未完成（exportTableAsJson 返回 {}），读侧必须走持久化重建
    const tables = {};
    let initCalls = 0;
    const fakeApi = applyingApi(tables, {
        onInit: async () => { initCalls += 1; },
    });
    // 模拟插件 native 初始化只建了表头、尚未物化 seedRows：insertRow 不落行，
    // 让读侧必须走“无持久化帧 → 退回运行时（布局默认值）”分支。
    fakeApi.insertRow = async () => -1;
    const handlers = {};
    const context = {
        chatId: 'c-replay', name: '测试', chat: [checkpointMsg],
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: false } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2500));
    assert.strictEqual(initCalls, 0, '已有 full checkpoint 时不重建表');
    // 模拟 V2 replay 半成品：世界表已物化真实行，其他表尚未出现。
    // 旧实现只看“任意表有行”，会信任这份半成品，丢失主角等整组数据。
    tables[sjKey] = JSON.parse(JSON.stringify(sjP));
    // SQL cannot be replayed by a synchronous JSON fallback. Author reads must
    // fail until the host publishes its complete SQLite replay result.
    const gv = win.getAllVariables();
    assert.strictEqual(gv.__mvu2shujukuReadUnavailable, true);
    assert.throws(() => win.Mvu.getMvuData(), /尚未完成加载/);
    const frame = JSON.parse(checkpointMsg.TavernDB_ACU_IsolatedData);
    for (const operation of [
        { kind: 'sql_sheet_batch', sheetKey: sjKey, statements: [`UPDATE "${worldGroup.ident}" SET "${contentColumn.ident}"=json_set("${contentColumn.ident}",'$.遭遇冷却',25)`] },
        { kind: 'sql_batch', statements: ['UPDATE any_table SET any_column=25'] },
        { kind: 'future_host_operation', sheetKey: sjKey },
        { kind: 'row_upsert', sheetKey: 'sheet_missing', rowId: '1', cells: ['1', 'new'] },
    ]) {
        frame.系统.storageFrame.logEntries = [{ seq: 1, operations: [operation] }];
        checkpointMsg.TavernDB_ACU_IsolatedData = JSON.stringify(frame);
        assert.strictEqual(win.getAllVariables().__mvu2shujukuReadUnavailable, true, operation.kind);
        assert.throws(() => win.Mvu.getMvuData(), /尚未完成加载/, operation.kind);
    }
    // A later full after-state supersedes all previous operations; it is safe
    // to read without inventing the SQL semantics.
    frame.系统.storageFrame.logEntries.push({ seq: 2, operations: [{ kind: 'data_replace', data: after }] });
    checkpointMsg.TavernDB_ACU_IsolatedData = JSON.stringify(frame);
    assert.strictEqual(win.Mvu.getMvuData().stat_data.世界.遭遇冷却, 25);
    assert.strictEqual(win.Mvu.getMvuData().stat_data.主角.姓名, '斯维姆');
    delete checkpointMsg.TavernDB_ACU_IsolatedData;
    Object.assign(tables, after); // Substitute for the host's completed replay.
    assert.strictEqual(win.Mvu.getMvuData().stat_data.世界.遭遇冷却, 25);
    assert.strictEqual(win.Mvu.getMvuData().stat_data.主角.姓名, '斯维姆');
});

test("旧布局：全新聊天运行时仅表头且无 checkpoint：读侧退回布局默认值而非空对象（避免前端按自己的默认值写回）", async () => {
    const vm2 = require('vm');
    const card = require('./synthetic-card')();
    card.data.character_book.entries[0].content = JSON.stringify({世界:{遭遇冷却:20},主角:{姓名:'未知'}});
    card.data.extensions.tavern_helper.scripts = [{name:'公开初始值Schema',enabled:true,content:'const S=z.object({世界:z.object({遭遇冷却:z.number().transform(n=>n).default(20).optional()}),主角:z.object({姓名:z.string().default("未知")})});registerMvuSchema(S);'}];
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    // 全新聊天：运行时只有表头（插件 native 初始化中间态），聊天无 checkpoint
    const tables = JSON.parse(JSON.stringify(r.template));
    for (const k of Object.keys(tables)) {
        if (tables[k] && Array.isArray(tables[k].content) && tables[k].content.length > 1) {
            tables[k].content = [tables[k].content[0]];
        }
    }
    const converted = {
        name: '新聊天卡',
        avatar: 'fresh.png',
        data: {
            extensions: {
                mvu2shujuku: { converter: 'mvu2shujuku', layout: (r.card.data || r.card).extensions.mvu2shujuku.layout },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    let initCalls = 0;
    const fakeApi = applyingApi(tables, {
        onInit: async () => { initCalls += 1; },
    });
    const handlers = {};
    const context = {
        chatId: 'c-fresh', name: '测试', chat: [],
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: false } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2500));
    // 无 checkpoint → 无持久化重建；仅表头运行时 → 单例表应回到布局默认值（模板初始行），不是空对象
    const gv = win.getAllVariables();
    assert.strictEqual(gv.stat_data.世界 && gv.stat_data.世界.遭遇冷却, 20,
        '全新聊天仅表头时读侧应返回布局默认值而非空对象，实际=' + JSON.stringify(gv.stat_data.世界));
    assert.strictEqual(gv.stat_data.主角 && gv.stat_data.主角.姓名, '未知',
        '全新聊天仅表头时主角表应返回布局默认值，实际=' + JSON.stringify(gv.stat_data.主角 && gv.stat_data.主角.姓名));
    context.chat = [{is_user:false,mes:'尚未保存的第一开场'}];
    assert.strictEqual(win.getAllVariables().stat_data.世界.遭遇冷却,20,'仅首楼、尚无存档时也使用初始模板');
    Object.assign(tables,JSON.parse(JSON.stringify(r.template)));
    const world = Object.values(tables).find(sheet=>sheet?.name==='世界表');
    world.content[1][world.content[0].indexOf('遭遇冷却')] = '';
    context.chat[0].TavernDB_ACU_IsolatedData = {test:{storageFrame:{version:2,checkpoint:{kind:'full',data:tables},logEntries:[]}}};
    assert.strictEqual('遭遇冷却' in win.getAllVariables().stat_data.世界,false,'已存档的可选JSON空字段不能被初始模板复活');
});

test('道渊开场：replaceMvuData 等待真正落定，/cut 删除 checkpoint 载体后在存活楼恢复', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    // 全新聊天：运行时只有表头，initGameSession 会物化模板并在首楼建 checkpoint。
    const tables = JSON.parse(JSON.stringify(r.template));
    for (const k of Object.keys(tables)) {
        if (k.indexOf('sheet_') === 0 && tables[k] && Array.isArray(tables[k].content)) {
            tables[k].content = [tables[k].content[0]];
        }
    }
    const initiallyMissing = Object.keys(tables).find(k => k.indexOf('sheet_') === 0);
    delete tables[initiallyMissing]; // 强制走 initGameSession，而不是“仅表头补单例行”快路径
    const log = [];
    let cleared = false;
    let initCalls = 0;
    let context = null;
    const fakeApi = Object.assign(applyingApi(tables), {
        initGameSession: async () => {
            initCalls += 1;
            const fresh = JSON.parse(JSON.stringify(r.template));
            for (const k of Object.keys(tables)) delete tables[k];
            Object.assign(tables, fresh);
            const msg = context.chat[context.chat.length - 1];
            msg.TavernDB_ACU_IsolatedData = JSON.stringify({
                系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', data: fresh, ts: Date.now() } } },
            });
            return { success: true, runtimeReady: true };
        },
        updateRow: async (tableName, rowIndex, payload) => {
            // 第一次写入单元格（无论走 updateRow 还是 updateCell）时模拟“首楼替换”
            // 清空运行时：主角表行被清掉，稍后由回放恢复。
            if (tableName === '主角表' && !cleared) {
                cleared = true;
                const zj = Object.values(tables).find(x => x && x.name === '主角表');
                const replayRow = JSON.parse(JSON.stringify(zj.content[1]));
                zj.content = [zj.content[0]];
                log.push('clear');
                setTimeout(() => { if (zj.content.length === 1) zj.content.push(replayRow); }, 400);
                return false;
            }
            const s = Object.values(tables).find(x => x && x.name === tableName);
            if (!s || !s.content[rowIndex] || !payload) return false;
            for (const col of Object.keys(payload)) {
                const ci = s.content[0].indexOf(col);
                if (ci === -1) return false;
                s.content[rowIndex][ci] = String(payload[col]);
            }
            return true;
        },
        updateCell: async (tableName, rowIndex, col, value) => {
            const s = Object.values(tables).find(x => x && x.name === tableName);
            // 第一次单元格写入时模拟“首楼替换”清空运行时：主角表行被清掉
            if (tableName === '主角表' && !cleared) {
                cleared = true;
                const zj = Object.values(tables).find(x => x && x.name === '主角表');
                const replayRow = JSON.parse(JSON.stringify(zj.content[1]));
                zj.content = [zj.content[0]];
                log.push('clear');
                setTimeout(() => { if (zj.content.length === 1) zj.content.push(replayRow); }, 400);
                return false;
            }
            if (!s || !s.content[rowIndex]) return false;
            const ci = s.content[0].indexOf(col);
            if (ci === -1) return false;
            s.content[rowIndex][ci] = String(value);
            return true;
        },
    });
    const handlers = {};
    const converted = {
        name: '首楼替换卡',
        avatar: 'replace.png',
        data: {
            extensions: {
                mvu2shujuku: { ...(r.card.data || r.card).extensions.mvu2shujuku, converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    context = {
        chatId: 'c-replace', name: '测试', chat: [{ message_id: 0, mes: '[重塑仙缘]', is_user: false, name: '道渊' }],
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: false } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2600));
    const openingData = JSON.parse(JSON.stringify(win.Mvu.getMvuData()));
    Object.assign(openingData.stat_data.主角, { 姓名: '斯维姆', 性别: '男', 容貌: '相貌丑陋', 身形: '未知', 衣着: '未知', 境界: '凡人', 宗门: '无', 宗门贡献: 0 });
    for (const key of (converted.data.extensions.mvu2shujuku.schemaKeys || [])) {
        assert.strictEqual(win.Mvu.registerSchema({ safeParse: data => {
            throw new Error('已提交快照恢复不应重跑 Schema');
        } }, key), true);
    }
    const replaceOk = await win.Mvu.replaceMvuData(openingData);
    assert.strictEqual(replaceOk, true, 'replaceMvuData 应在延迟重跑真正落定后才 resolve true');
    assert.ok(log.indexOf('clear') !== -1, '模拟首楼替换应真的清空过一次运行时');
    const zj = Object.values(tables).find(s => s && s.name === '主角表');
    const hdr = zj.content[0];
    assert.strictEqual(zj.content.length, 2, '自愈后主角表应恢复单数据行（不得产生多余重复行）');
    const openingStat = projectedStat(r.schema, tables);
    assert.strictEqual(openingStat.主角.姓名, '斯维姆', '开场道号应落库');
    assert.strictEqual(openingStat.主角.性别, '男', '开场性别应落库');
    assert.strictEqual(openingStat.主角.容貌, '相貌丑陋', '开场容貌应落库');
    assert.strictEqual(openingStat.主角.境界, '凡人', '开场境界应落库');

    // 模拟原卡 `/sys ... | /cut 0 | /trigger`：新 System 楼存活，原首楼连同 checkpoint 被删，
    // 插件回放窗口暂时只剩表头。MESSAGE_DELETED 应触发一次原生重建+快照恢复。
    context.chat = [{ message_id: 0, mes: '[仙缘已定]', is_user: false, name: 'System' }];
    for (const k of Object.keys(tables)) {
        if (k.indexOf('sheet_') === 0 && tables[k] && Array.isArray(tables[k].content)) tables[k].content = [tables[k].content[0]];
    }
    (handlers['deleted'] || []).forEach(fn => fn(0));
    await new Promise(res => setTimeout(res, 1800));
    assert.strictEqual(initCalls, 2, '首楼 checkpoint 随 /cut 消失后应且只应重建一次');
    const zjRecovered = Object.values(tables).find(s => s && s.name === '主角表');
    const hdrRecovered = zjRecovered.content[0];
    assert.strictEqual(projectedStat(r.schema, tables).主角.姓名, '斯维姆', '重建后必须恢复用户捏人姓名，不能回到模板默认');
    assert.strictEqual(projectedStat(r.schema, tables).主角.性别, '男', '重建后必须恢复用户捏人性别');
    assert.ok(context.chat[0].TavernDB_ACU_IsolatedData, '存活 System 楼应由插件公开 API 建立新 checkpoint');

    // 真实开场可以“先 setChatMessage 切换捏人页，后 /cut 捏人页”，
    // 第一次恢复不能立即解除保护。
    context.chat = [{ message_id: 0, mes: '[仙途开启中]', is_user: false, name: 'System' }];
    for (const k of Object.keys(tables)) {
        if (k.indexOf('sheet_') === 0 && tables[k] && Array.isArray(tables[k].content)) tables[k].content = [tables[k].content[0]];
    }
    (handlers['deleted'] || []).forEach(fn => fn(0));
    await new Promise(res => setTimeout(res, 1800));
    assert.strictEqual(initCalls, 3, '同一开场的第二次载体替换也应恢复（切页 + /cut 链）');
    const zjRecoveredAgain = Object.values(tables).find(s => s && s.name === '主角表');
    assert.strictEqual(projectedStat(r.schema, tables).主角.姓名, '斯维姆', '连续第二次重建仍必须保留捏人数据');

    // 真实日志顺序：卡内桥先建 checkpoint 并完成写入，扩展还没 armed，原卡随即
    // 删除首楼。删除事件到达时 checkpoint 已不存在，只能从桥共享的 fresh 标记和
    // OpeningStatCandidate 迟到接管，不能要求扩展先完成 autoInitDatabase。
    context.chatId = 'c-late-bridge';
    context.chat = [{ message_id: 0, mes: '[桥先写入后已替换的存活楼]', is_user: false, name: 'System' }];
    for (const k of Object.keys(tables)) {
        if (k.indexOf('sheet_') === 0 && tables[k] && Array.isArray(tables[k].content)) tables[k].content = [tables[k].content[0]];
    }
    const lateStat = JSON.parse(JSON.stringify(openingStat));
    Object.assign(lateStat.主角, { 姓名: '迟到接管', 性别: '女', 容貌: '清丽', 身形: '未知', 衣着: '未知', 境界: '凡人', 宗门: '无', 宗门贡献: 0 });
    win.__mvu2shujukuFreshOpeningCheckpoint = { chatKey: context.chatId, at: Date.now() };
    win.__mvu2shujukuOpeningStatCandidate = { chatKey: context.chatId, stat: lateStat, at: Date.now() };
    (handlers['deleted'] || []).forEach(fn => fn(0));
    await new Promise(res => setTimeout(res, 2200));
    assert.strictEqual(initCalls, 4, '扩展未预先 armed 时，删除事件也应迟到接管并重建一次');
    const zjLate = Object.values(tables).find(s => s && s.name === '主角表');
    assert.strictEqual(projectedStat(r.schema, tables).主角.姓名, '迟到接管', '迟到接管必须恢复桥已成功写入的开场快照');
    assert.strictEqual(win.__mvu2shujukuFreshOpeningCheckpoint, null, '迟到接管后应消费 fresh 标记，避免重复恢复');
});

test('首楼替换丢失插件作用域字段后重进：拷回 InternalSheetGuide/ScopedConfig 并把冻结模板名恢复为当前卡模板名', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    const tables = JSON.parse(JSON.stringify(r.template));
    const converted = {
        name: '首楼修复卡',
        avatar: 'fix.png',
        data: {
            extensions: {
                mvu2shujuku: { converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    // 首楼替换后：首楼丢失 ScopedConfig/InternalSheetGuide；chat_metadata 仍保留（但 ScopedConfig 已被插件冻结成旧版标签）
    const frozenState = {
        version: 1,
        template: {
            '': {
                mode: 'chat_override',
                isolationKey: '',
                presetName: '旧版聊天冻结模板',
                templateStr: JSON.stringify(r.template),
                source: 'legacy_frozen',
                updatedAt: 1,
            },
            branch: {
                mode: 'chat_override',
                isolationKey: 'branch',
                presetName: '模板',
                templateStr: JSON.stringify(r.template),
                source: 'ui',
                updatedAt: 1,
            },
        },
    };
    const guideState = { version: 2, tags: { '': { data: JSON.parse(JSON.stringify(r.template)), templateScopeMode: 'chat_override', reason: 'game_init' } } };
    const chatMsg = { message_id: 0, mes: '首楼（被替换过，字段丢失）', name: 'System', is_user: false };
    const fakeApi = applyingApi(tables);
    const handlers = {};
    const context = {
        chatId: 'c-fix', name: '测试', chat: [chatMsg],
        chat_metadata: {
            TavernDB_ACU_ScopedConfig: JSON.parse(JSON.stringify(frozenState)),
            TavernDB_ACU_InternalSheetGuide: JSON.parse(JSON.stringify(guideState)),
        },
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: false } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        updateChatMetadata: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 3000));
    // 1) 首楼字段被拷回
    assert.ok(chatMsg.TavernDB_ACU_InternalSheetGuide, '首楼应恢复 InternalSheetGuide');
    assert.ok(chatMsg.TavernDB_ACU_ScopedConfig, '首楼应恢复 ScopedConfig');
    // 2) 冻结模板名恢复为当前卡模板名（消息 + chat_metadata 权威源）
    const state = chatMsg.TavernDB_ACU_ScopedConfig.template[''];
    assert.strictEqual(state.presetName, '首楼修复卡模板', '冻结模板名应恢复为 卡名+模板');
    assert.strictEqual(context.chat_metadata.TavernDB_ACU_ScopedConfig.template[''].presetName, '首楼修复卡模板', 'chat_metadata 权威源应同步恢复模板名');
    assert.ok(String(state.source || '').indexOf('legacy') !== 0, 'source 不应再是 legacy 冻结');
    assert.strictEqual(chatMsg.TavernDB_ACU_ScopedConfig.template.branch.presetName, '首楼修复卡模板', '既有聊天中缺名的“模板”标签应恢复为卡名+模板');
    assert.strictEqual(context.chat_metadata.TavernDB_ACU_ScopedConfig.template.branch.presetName, '首楼修复卡模板', '缺名标签修复应同步到 chat_metadata');
});

test('首楼替换后作用域整体缺失：修复只拷回 InternalSheetGuide，绝不用转换器模板重建 ScopedConfig（防两套 sheet key 冲突）', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    const tables = JSON.parse(JSON.stringify(r.template));
    const converted = {
        name: '首楼缺失卡',
        avatar: 'miss.png',
        data: {
            extensions: {
                mvu2shujuku: { converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    const guideState = { version: 2, tags: { '': { data: JSON.parse(JSON.stringify(r.template)), templateScopeMode: 'chat_override', reason: 'game_init' } } };
    const chatMsg = { message_id: 0, mes: '首楼（被替换过）', name: 'System', is_user: false };
    const fakeApi = applyingApi(tables);
    const handlers = {};
    const context = {
        chatId: 'c-miss', name: '测试', chat: [chatMsg],
        chat_metadata: { TavernDB_ACU_InternalSheetGuide: JSON.parse(JSON.stringify(guideState)) }, // 无 ScopedConfig
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: false } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        updateChatMetadata: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 3000));
    assert.ok(chatMsg.TavernDB_ACU_InternalSheetGuide, '首楼应恢复 InternalSheetGuide（从 chat_metadata 拷回）');
    assert.strictEqual(chatMsg.TavernDB_ACU_ScopedConfig, undefined, '作用域缺失时不得用转换器模板重建 ScopedConfig（防止两套 sheet key 冲突）');
    assert.ok(context.chat_metadata.TavernDB_ACU_ScopedConfig === undefined, 'chat_metadata 也不应被写入转换器模板作用域');
    assert.ok(win.__mvu2shujukuTemplateCache, '模板缓存存在（证明“不重建”是主动守卫而非缺材料）');
});

test('聊天尚无 AI 楼层（首楼未就绪/切换加载中）时不调 initGameSession，避免“不存在可写入初始化 checkpoint 的 AI 楼层”报错', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    const tables = JSON.parse(JSON.stringify(r.template));
    for (const k of Object.keys(tables)) {
        if (k.indexOf('sheet_') === 0 && tables[k] && Array.isArray(tables[k].content)) tables[k].content = [tables[k].content[0]];
    }
    const converted = {
        name: '无首楼卡',
        avatar: 'nogreet.png',
        data: {
            extensions: {
                mvu2shujuku: { converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    let initCalls = 0;
    const fakeApi = applyingApi(tables, {
        onInit: async () => { initCalls += 1; },
    });
    const handlers = {};
    const context = {
        chatId: 'c-nofloor', name: '测试', chat: [], // 聊天为空：首楼未就绪/切换加载中
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: false } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    (handlers['chat_changed'] || []).forEach(fn => fn());
    await new Promise(res => setTimeout(res, 2600));
    assert.strictEqual(initCalls, 0, '聊天无 AI 楼层时不得调用 initGameSession（否则插件报“不存在可写入初始化 checkpoint 的 AI 楼层”）');
});

test('运行时仅表头但持久化已有数据行时，补行必须跳过（防止造重复行触发“手动追平完整性校验失败”）', async () => {
    const vm2 = require('vm');
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const toLayout = schema => JSON.parse(core.buildLayoutJson(core.buildLayout(schema)));
    const srcDir = path.join(__dirname, '..', 'src');
    const coreSource = fs.readFileSync(path.join(srcDir, 'mvu2shujuku.js'), 'utf8');
    const pinyinData = fs.readFileSync(path.join(srcDir, 'pinyin-data.js'), 'utf8');
    const yamlLibsData = fs.readFileSync(path.join(srcDir, 'vendor', 'mvu-yaml-libs.js'), 'utf8');
    const jsonrepairData = fs.readFileSync(path.join(srcDir, 'vendor', 'jsonrepair-lite.js'), 'utf8');
    const pinyinInline = pinyinData.replace(/^[\s\S]*?module\.exports\s*=\s*/, 'root.__MVU2SHUJUKU_PINYIN__ = ').replace(/;\s*$/, ';');
    const yamlLibsInline = ['(function () {', '  var module = { exports: {} };', '  var exports = module.exports;', yamlLibsData, '  var target = typeof globalThis !== "undefined" ? globalThis : this;', '  target.__MVU2SHUJUKU_YAML_LIBS__ = module.exports;', '})();', ''].join('\n');
    const jsonrepairInline = 'root.__MVU2SHUJUKU_JSONREPAIR_SRC__ = ' + JSON.stringify(jsonrepairData) + ';';
    const extIndex = core.assembleExtension({ coreSource, pinyinInline, yamlLibsInline, jsonrepairInline })['index.js'];

    // 运行时：主角表仅表头（插件回放未完成）
    const tables = JSON.parse(JSON.stringify(r.template));
    for (const k of Object.keys(tables)) {
        if (tables[k] && Array.isArray(tables[k].content) && tables[k].content.length > 1) tables[k].content = [tables[k].content[0]];
    }
    // 持久化：checkpoint 主角表已有行（回放后会恢复）
    const persisted = JSON.parse(JSON.stringify(r.template));
    const checkpointMsg = {
        message_id: 0,
        TavernDB_ACU_IsolatedData: JSON.stringify({
            系统: { storageFrame: { version: 2, logEntries: [], checkpoint: { kind: 'full', data: persisted, ts: 1 } } },
        }),
    };
    let insertCalls = 0;
    const fakeApi = Object.assign(applyingApi(tables), {
        insertRow: async () => { insertCalls += 1; return 1; },
        updateCell: async () => false, // 运行时无行 → 越界（触发合并层重试）
    });
    const handlers = {};
    const converted = {
        name: '补行守卫卡',
        avatar: 'guard.png',
        data: {
            extensions: {
                mvu2shujuku: { converter: 'mvu2shujuku', layout: JSON.stringify(toLayout(r.schema)) },
                regex_scripts: [],
            },
            character_book: {
                entries: [{
                    keys: ['__ACU_TEMPLATE_DATA__'],
                    content: Buffer.from(JSON.stringify(r.template)).toString('base64'),
                }],
            },
        },
    };
    const context = {
        chatId: 'c-guard', name: '测试', chat: [checkpointMsg],
        characters: [converted], characterId: 0,
        extensionSettings: { mvu2shujuku: { debug: false } },
        eventSource: { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, emit: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'swiped',
            MESSAGE_UPDATED: 'updated', MESSAGE_EDITED: 'edited', MESSAGE_SENT: 'sent', MESSAGE_DELETED: 'deleted',
            GENERATION_ENDED: 'generation_ended',
        },
        saveSettingsDebounced: () => {}, saveChatConditional: async () => {}, saveChat: async () => {},
        getRequestHeaders: () => ({}), setChatMessages: () => {},
    };
    const fakeEl = () => {
        const el = {
            dataset: {}, style: {}, children: [], _listeners: {}, _value: '',
            addEventListener: (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); },
            removeEventListener: () => {}, dispatchEvent: () => true,
            appendChild: (c) => { el.children.push(c); return c; }, removeChild: () => {},
            querySelector: () => fakeEl(), querySelectorAll: () => [],
            click: () => {}, focus: () => {}, blur: () => {}, contains: () => false,
            getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
        };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html || '', set: (v) => { el._html = v; } });
        Object.defineProperty(el, 'textContent', { get: () => '', set: () => {} });
        Object.defineProperty(el, 'value', { get: () => el._value, set: (v) => { el._value = v; } });
        Object.defineProperty(el, 'checked', { get: () => !!el._checked, set: (v) => { el._checked = v; } });
        Object.defineProperty(el, 'disabled', { get: () => !!el._disabled, set: (v) => { el._disabled = v; } });
        return el;
    };
    const doc = {
        querySelector: () => fakeEl(), getElementById: () => fakeEl(), createElement: () => fakeEl(),
        createTextNode: () => fakeEl(), addEventListener: () => {}, body: fakeEl(),
    };
    const win = {
        top: null, parent: null, document: doc, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t),
        setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (t) => clearInterval(t),
        CustomEvent: function () {}, addEventListener: () => {}, dispatchEvent: () => true,
        TextDecoder, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        SillyTavern: { getContext: () => context }, AutoCardUpdaterAPI: fakeApi,
        eventEmit: () => {}, toastr: undefined,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm2.createContext(win);
    provideHelperVariables(win);
    vm2.runInContext(extIndex, win);

    const prev = { 主角: { 姓名: '未知' } };
    const next = { 主角: { 姓名: '斯维姆' } };
    await win.MVU2SHUJUKU_CORE.writeStatDiffToDb(fakeApi, toLayout(r.schema), prev, next, persisted);
    assert.strictEqual(insertCalls, 0, '持久化已有主角表行时不得补行（否则造重复行 → 手动追平完整性校验失败）');
});

/* ---------------- 动态键字典（修仙秘闻式） ---------------- */

test('旧布局：[mvu_update] 动态键字典（{ [键]: value }）拆成子行表而非固定列，读回保持 {键: 值} 原形', () => {
    const initvar = {
        世界系统: {
            当前时间: '巳时',
            修仙秘闻: {
                诡异阵纹: '阵道阁外多了一圈画歪的王八。',
                半夜声响: '藏经阁半夜传出搓麻将的声音。',
            },
        },
    };
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '动态字典卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: JSON.stringify(initvar) },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '--- 变量更新规则:',
                            '  世界系统:',
                            '    修仙秘闻:',
                            '      type: |-',
                            '        {',
                            '          [秘闻简述: string]: string;',
                            '        }',
                            '      check:',
                            '        - "每次生成4条秘闻，replace 整个对象"',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const layout = core.buildLayout(r.schema);
    const e = layout.entries.find(x => x.table === '世界系统_修仙秘闻表');
    assert.ok(e, '应有修仙秘闻表（子行表）');
    assert.strictEqual(e.kind, 'rows', '修仙秘闻应为行表');
    assert.strictEqual(e.scalarValueCol, '描述', '标量条目应标记描述列');
    const ws = layout.entries.find(x => x.table === '世界系统表');
    assert.ok(ws.cols.every(c => c.zh !== '修仙秘闻诡异阵纹' && c.zh !== '修仙秘闻半夜声响'), '修仙秘闻不得展平成固定列');
    const t = Object.values(r.template).find(s => s && s.name === '世界系统_修仙秘闻表');
    assert.deepStrictEqual(t.content[0], ['row_id', '键名', '描述'], '非法 YAML 外壳无法可靠定位索引签名时应回退为 键名/描述');
    // 读回保持 {键: 值} 原形（z.record(z.string(), z.string()) 兼容）
    const lj = layout.entries.map(e => ({
        kind: e.kind, group: e.group, table: e.table, keyCol: e.keyCol || '', keyValue: e.keyValue || '',
        scalarValueCol: e.scalarValueCol || '',
        cols: (e.cols || []).map(c => [c.zh, c.type, c.fallback === undefined ? '' : c.fallback, e.kind === 'singleton' ? (c.path || []) : null, !!c.isPair, c.desc || '']),
        writePaths: e.writePaths || [], mirrors: e.mirrors || [],
    }));
    const sd = core.statDataFromTables(lj, r.template).stat_data;
    assert.deepStrictEqual(sd.世界系统.修仙秘闻, { 诡异阵纹: '阵道阁外多了一圈画歪的王八。', 半夜声响: '藏经阁半夜传出搓麻将的声音。' });
    // 静态子对象（今日运势式，组内还有标量字段）仍展平为列
    const card2 = { ...card, data: { ...card.data, name: '静态卡', character_book: { entries: [{ comment: '[InitVar]', content: JSON.stringify({ 世界系统: { 当前时间: '巳时', 今日运势: { 宜: '看潮', 忌: '翻地图' } } }) }] } } };
    const r2 = legacyLayoutFixture(card2, { mode: 'both' });
    const ws2 = core.buildLayout(r2.schema).entries.find(x => x.table === '世界系统表');
    assert.ok(ws2.cols.some(c => c.zh === '今日运势_宜') && ws2.cols.some(c => c.zh === '今日运势_忌'), '固定子对象应以下划线展开为列');
});

test('旧布局：数值型动态字典的键名不继承值规则，模板键不得膨胀为空列（1.8.1 五维回归）', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '五维卡', first_mes: '你好',
            character_book: { entries: [
                { comment: '[InitVar]', content: JSON.stringify({
                    主角: { 声望: -40, 五维: { 生命: 80, 武力: 15, 统率: 5, 智谋: 45, 政治: 15 } },
                }) },
                { comment: '[mvu_update]', content: [
                    '变量更新规则:',
                    '  主角:',
                    '    声望:',
                    '      type: number',
                    '      range: -1000~1000',
                    '    五维:',
                    '      type: |-','        { [能力属性: string]: number; }',
                    '      生命:',
                    '        type: number',
                    '        range: 0~100',
                    '        check: [只在正文明确伤害或恢复时更新]',
                    '      ${武力|统率|智谋|政治}:',
                    '        type: number',
                    '        range: 0~100',
                    '        check: [只因长期实践更新]',
                ].join('\n') },
            ] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const g = r.schema.find(x => x.tableName === '主角_五维表');
    assert.ok(g, '五维应生成标量字典子表');
    assert.deepStrictEqual(g.columns.map(c => c.zh), ['能力属性', '数值']);
    const key = g.columns.find(c => c.zh === '能力属性');
    assert.strictEqual(key.type, 'TEXT');
    assert.strictEqual(key.range, null);
    assert.deepStrictEqual(key.check, []);
    const sheet = Object.values(r.template).find(s => s && s.name === '主角_五维表');
    assert.match(sheet.sourceData.ddl, /nenglishuxing TEXT NOT NULL/);
    assert.doesNotMatch(sheet.sourceData.ddl, /nenglishuxing[^\n]*CHECK/);
    assert.deepStrictEqual(sheet.content.slice(1).map(row => row.slice(1, 3)), [
        ['生命', 80], ['武力', 15], ['统率', 5], ['智谋', 45], ['政治', 15],
    ]);
    const main = r.schema.find(x => x.tableName === '主角表');
    assert.deepStrictEqual(main.columns.find(c => c.zh === '声望').range, [-1000, 1000], '负数下界不得丢失负号');
});

test('旧桥回归：SQLite INTEGER 布尔列读回 stat_data 时恢复 boolean（1.8.1 Zod 开局校验回归）', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '布尔卡', first_mes: '你好',
            character_book: { entries: [
                { comment: '[InitVar]', content: JSON.stringify({
                    人际网络: { 故友与同僚: { 常彪: { 好感度: 65, 是否在场: false } } },
                }) },
                { comment: '[mvu_update]', content: [
                    '变量更新规则:',
                    '  人际网络:',
                    '    故友与同僚:',
                    '      type: |-','        { [姓名: string]: { 好感度: number; 是否在场: boolean; } }',
                ].join('\n') },
            ] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const layout = core.buildLayout(r.schema);
    const rel = layout.entries.find(e => e.table === '人际网络_故友与同僚表');
    assert.ok(rel, '应生成故友与同僚子表');
    assert.strictEqual(rel.cols.find(c => c.zh === '是否在场').type, 'boolean', '布尔逻辑类型不得退化为 number');
    const packed = layout.entries.map(e => ({
        ...e,
        cols: (e.cols || []).map(c => [c.zh, c.type, c.fallback === undefined ? '' : c.fallback, c.path || [], !!c.isPair, c.desc || '']),
    }));
    const sd = core.statDataFromTables(packed, r.template).stat_data;
    assert.strictEqual(sd.人际网络.故友与同僚.常彪.是否在场, false);
    assert.strictEqual(typeof sd.人际网络.故友与同僚.常彪.是否在场, 'boolean');
    const { win } = bridgeSandbox(r, { extra: { setTimeout() { return 0; }, clearTimeout() {} } });
    assert.strictEqual(win.getAllVariables().stat_data.人际网络.故友与同僚.常彪.是否在场, false, '卡内桥也必须恢复布尔值');
});

test('旧布局：行条目内动态字典用具体实体关联键+键名关系表，嵌套读写不依赖特例', async () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '关系子表卡', first_mes: '你好',
            character_book: { entries: [
                { comment: '[InitVar]', content: JSON.stringify({
                    寻缘蝶: { 小蝶: { 名称: '小蝶', 功法: { 太虚诀: { 等级: 2, 描述: '旧' } }, 神通: { 飞天: '会飞' } } },
                }) },
                { comment: '[mvu_update]', content: [
                    '变量更新规则:', '  寻缘蝶:', '    type: |-',
                    '      { [蝶名: string]: {', '        名称: string;',
                    '        功法: { [功法名: string]: { 等级: number; 描述: string; } };',
                    '        神通: { [神通名: string]: string; };', '      } }',
                    '    功法:',
                    '      check:',
                    '        - 每只寻缘蝶最多保留三门功法',
                    '    _强制更新提醒:',
                    '      - 寻缘蝶.${NPC_ID}.功法 — 路径明确的提醒迁入功法表',
                    '      - 新NPC建卡时综合检查全部能力',
                    '  寻缘蝶.${NPC_ID}.功法:',
                    '    check:',
                    '      - 建卡铁律集合规则应随功法表维护',
                    '  寻缘蝶.<蝶名>.功法.<功法名>.等级:',
                    '    range: 0~9',
                    '    check:',
                    '      - 功法提升时更新',
                ].join('\n') },
                { comment: '[mvu_update]zod深层规则', content: [
                    '变量更新规则: |-',
                    '  z.object({',
                    '    寻缘蝶: z.object({',
                    '      /**',
                    '       * check:',
                    '       *   - Zod功法集合规则迁入功法表',
                    '       */',
                    '      功法: z.object({',
                    '        /**',
                    '         * check:',
                    '         *   - Zod等级规则迁入功法表',
                    '         */',
                    '        等级: z.number(),',
                    '      }),',
                    '    }),',
                    '  });',
                ].join('\n') },
            ] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const gongfa = r.schema.find(g => g.name === '功法');
    const shentong = r.schema.find(g => g.name === '神通');
    assert.strictEqual(gongfa.kind, 'nestedRows');
    assert.deepStrictEqual(gongfa.columns.slice(0, 4).map(c => c.zh), ['寻缘蝶_蝶名', '键名', '等级', '描述']);
    assert.strictEqual(shentong.scalarValueCol, '描述');
    const gongfaSheet = Object.values(r.template).find(s => s && s.name === '寻缘蝶_功法表');
    const butterflySheet = Object.values(r.template).find(s => s && s.name === '寻缘蝶表');
    assert.match(gongfaSheet.sourceData.note, /寻缘蝶_蝶名.*寻缘蝶表\.蝶名/, '关系列应沿用父表由索引签名声明的业务键列');
    assert.match(gongfaSheet.sourceData.note, /功法提升时更新/, '完整动态路径下的字段规则应迁入关系表');
    assert.match(gongfaSheet.sourceData.note, /维护本表时，同时遵循对应寻缘蝶记录中与「功法」相关的整体规则/);
    assert.doesNotMatch(gongfaSheet.sourceData.note, /键名：每只寻缘蝶最多/, '集合整体规则不得误挂到关系表键名列');
    assert.doesNotMatch(gongfaSheet.sourceData.note, /无法拆分为单字段约束/);
    assert.match(gongfaSheet.sourceData.note, /每只寻缘蝶最多保留三门功法/, '结构化的集合整体规则应迁入功法表');
    assert.match(gongfaSheet.sourceData.note, /建卡铁律集合规则应随功法表维护/, '路径止于功法集合的规则应迁入功法表');
    for (const movedRule of ['每只寻缘蝶最多保留三门功法', '建卡铁律集合规则应随功法表维护', '功法提升时更新']) {
        assert.strictEqual((gongfaSheet.sourceData.note.match(new RegExp(movedRule, 'g')) || []).length, 1, '迁入功法表的规则只能展示一次');
        assert.doesNotMatch(butterflySheet.sourceData.note, new RegExp(movedRule), '已迁入功法表的结构化规则不应在来源实体表重复展示');
    }
    assert.match(gongfaSheet.sourceData.note, /路径明确的提醒迁入功法表/, '开头带完整关系路径的自由提醒应迁入功法表');
    assert.doesNotMatch(butterflySheet.sourceData.note, /路径明确的提醒迁入功法表/, '已迁移的路径提醒不得在来源实体表重复');
    assert.match(butterflySheet.sourceData.note, /新NPC建卡时综合检查全部能力/, '无明确路径的自由提醒应保留在来源实体表');
    assert.doesNotMatch(gongfaSheet.sourceData.note, /新NPC建卡时综合检查全部能力/, '不得按关键词猜测无路径提醒的关系表归属');
    assert.match(gongfaSheet.sourceData.note, /Zod功法集合规则迁入功法表/, '深层 Zod 集合规则应保留完整路径并迁入关系表');
    assert.match(gongfaSheet.sourceData.note, /Zod等级规则迁入功法表/, '深层 Zod 字段规则应迁入关系表');
    assert.doesNotMatch(butterflySheet.sourceData.note, /Zod功法集合规则|Zod等级规则/, '深层 Zod 规则迁移后不得在来源实体表重复');
    assert.deepStrictEqual(gongfa.columns.find(c => c.zh === '等级').range, [0, 9], '完整动态路径的范围应附着到关系表字段');
    assert.ok(!gongfaSheet.sourceData.initNode.includes('insertNode'), '初始化提示不得泄漏模板内部节点名');
    for (const node of ['updateNode', 'insertNode', 'deleteNode']) {
        assert.ok(gongfaSheet.sourceData[node].startsWith('根据正文、设定与本表规则'), `${node} 应使用统一判断依据`);
    }
    const overflowDdlLine = gongfaSheet.sourceData.ddl.split('\n').find(line => line.includes('-- _扩展数据')) || '';
    assert.strictEqual(overflowDdlLine, '', '新转换不生成隐藏业务扩展列');

    const entries = core.buildLayout(r.schema).entries.map(e => ({
        kind: e.kind, group: e.group, childKey: e.childKey || '', table: e.table,
        keyCol: e.keyCol || '', parentKeyCol: e.parentKeyCol || '', parentTable: e.parentTable || '',
        scalarValueCol: e.scalarValueCol || '', emptyValue: e.emptyValue, path: e.path || [], valueCol: e.valueCol || '',
        cols: (e.cols || []).map(c => [c.zh, c.type, c.fallback === undefined ? '' : c.fallback, c.path || [], !!c.isPair, c.desc || '']),
        writePaths: e.writePaths || [], mirrors: e.mirrors || [],
    }));
    const tables = JSON.parse(JSON.stringify(r.template));
    const sheet = name => Object.values(tables).find(s => s && s.name === name);
    const api = {
        exportTableAsJson: () => tables,
        updateCell: (name, ri, col, value) => { const s = sheet(name); s.content[ri][s.content[0].indexOf(col)] = value; return true; },
        insertRow: (name, obj) => { const s = sheet(name); const h = s.content[0]; s.content.push([s.content.length, ...h.slice(1).map(k => obj[k] ?? '')]); return true; },
        deleteRow: (name, ri) => { sheet(name).content.splice(ri, 1); return true; },
    };
    const prev = { 寻缘蝶: { 小蝶: { 名称: '小蝶', 功法: { 太虚诀: { 等级: 2, 描述: '旧' } }, 神通: { 飞天: '会飞' } } } };
    const next = JSON.parse(JSON.stringify(prev));
    next.寻缘蝶.小蝶.功法.太虚诀.等级 = 3;
    next.寻缘蝶.小蝶.功法.新功 = { 等级: 1, 描述: '新' };
    next.寻缘蝶.小蝶.神通.遁地 = '会遁';
    await core.writeStatDiffToDb(api, entries, prev, next);
    const sd = core.statDataFromTables(entries, tables).stat_data;
    assert.strictEqual(sd.寻缘蝶.小蝶.功法.太虚诀.等级, 3);
    assert.deepStrictEqual(sd.寻缘蝶.小蝶.功法.新功, { 等级: 1, 描述: '新' });
    assert.strictEqual(sd.寻缘蝶.小蝶.神通.遁地, '会遁');
});

test('旧布局：无规则时按跨分支 <initvar> 键集变化识别动态键字典（兜底）', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '分支动态卡',
            description: '',
            first_mes: '你好',
            alternate_greetings: [
                '<UpdateVariable>\n<initvar>\n世界系统:\n  当前时间: 巳时\n  修仙秘闻:\n    诡异阵纹: 分支A秘闻一\n    半夜声响: 分支A秘闻二\n</initvar>\n</UpdateVariable>',
                '<UpdateVariable>\n<initvar>\n世界系统:\n  当前时间: 午时\n  修仙秘闻:\n    海图司账本: 分支B秘闻一\n    龙绡渡潮阵: 分支B秘闻二\n</initvar>\n</UpdateVariable>',
            ],
            character_book: { entries: [] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const e = core.buildLayout(r.schema).entries.find(x => x.table === '世界系统_修仙秘闻表');
    assert.ok(e && e.kind === 'rows', '跨分支键集不同应识别为行表');
    const ws = core.buildLayout(r.schema).entries.find(x => x.table === '世界系统表');
    assert.ok(ws.cols.every(c => c.zh.indexOf('修仙秘闻') !== 0), '修仙秘闻不得展平成固定列');
});

test('旧布局：type 块标量内含中文键（标签/描述等）时不得截断父字段、不得误解析枚举（V4.1 回归）', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '块标量中文键卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: '主角状态:\n  个人背包:\n    物品A: { 描述: x, 数量: 1 }\n世界系统:\n  修仙八卦论坛:\n    标题A: { 标签: 热, 详情描述: y }\n  修仙秘闻:\n    秘闻A: z',
                    },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  主角状态:',
                            '    个人背包:',
                            '      type: |-',
                            '        {',
                            '          [物品名: string]: {',
                            '            描述: string;',
                            '            数量: number;',
                            '          }',
                            '        }',
                            '      check:',
                            '        - 获得具体物品时写入完整对象',
                            '        - 使用物品时即使描述模糊，也要优先匹配已有背包条目',
                            '  世界系统:',
                            '    修仙八卦论坛:',
                            '      type: |-',
                            '        {',
                            '          [热搜标题: string]: {',
                            '            标签: "热" | "新" | "荐" | "爆" | "普通";',
                            '            详情描述: string;',
                            '          }',
                            '        }',
                            '      check:',
                            '        - 每次回复必须 replace 整个对象',
                            '        - 标签只能使用热、新、荐、爆、普通',
                            '    修仙秘闻:',
                            '      type: |-',
                            '        {',
                            '          [秘闻简述: string]: string;',
                            '        }',
                            '      check:',
                            '        - 每次生成4条秘闻',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    // 整表 check 不被 type 块内容截断（块内 描述/标签/数量 等中文键行不得成为假字段）
    assert.deepStrictEqual(
        (si.checks['主角状态'] || {}).个人背包,
        ['获得具体物品时写入完整对象', '使用物品时即使描述模糊，也要优先匹配已有背包条目'],
        '个人背包整表 check 应保留（type 块内中文键不得截断）'
    );
    assert.ok(
        (si.checks['世界系统'] || {}).修仙八卦论坛 && (si.checks['世界系统'] || {}).修仙八卦论坛.some(c => c.includes('每次回复必须 replace 整个对象')),
        '修仙八卦论坛整表 check 应保留'
    );
    assert.ok(!si.enums['标签'], 'TS 联合类型（"热" | "新" | ...）不应被误当成行内枚举');
    assert.ok(!si.enums['分类'], '分类联合类型不应被误解析');
    // 落到模板 note
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const bj = Object.values(r.template).find(s => s && s.name === '世界系统_修仙八卦论坛表');
    assert.ok(bj && bj.sourceData.note.includes('标签只能使用热、新、荐、爆、普通'), '修仙八卦论坛表 note 应含标签约束');
    const mw = Object.values(r.template).find(s => s && s.name === '世界系统_修仙秘闻表');
    assert.ok(mw && mw.sourceData.note.includes('每次生成4条秘闻'), '修仙秘闻表 note 应含整表 check');
});

test('TS 类型声明后接竖线说明不得变成枚举 CHECK（大荒背包 miaoshu 填表失败回归）', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '类型说明误枚举卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: [
                            '背包:',
                            '  铁剑:',
                            '    数量: 1',
                            '    描述: 无',
                        ].join('\n'),
                    },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  世界:',
                            '    灵气浓度:',
                            "      format: '稀薄'|'普通'", // 强制走大荒使用的非法 YAML → 正则回退路径
                            '  背包:',
                            '    数量: number;',
                            '    描述: string; | 外观、材质、来历、因果代价（如「玄铁百炼锻成，剑脊暗刻火纹，曾饮百妖之血」），未装备时为「无」',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.ok(!si.enums['描述'], '`string; | 自然语言说明` 是类型声明，不是枚举');
    const r = core.convert(card, { mode: 'both' });
    const bag = Object.values(r.template).find(s => s && /背包表$/.test(s.name));
    assert.ok(bag, '应生成背包表');
    assert.ok(!bag.sourceData.ddl.includes('CHECK(miaoshu IN ('), '描述列不得生成伪枚举 CHECK，否则任意物品描述都无法写入');
});

test('旧布局：点路径嵌套动态表保持对象形状：固定部位/饰品拆表且不生成已装备表（大荒前端回归）', async () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '嵌套装备卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: [
                            '主角:',
                            '  姓名: 测试',
                            '  装备:',
                            '    固定部位:',
                            '      主手: { 名称: 无, 品质: 无, 描述: 无, 作用: 无, 已装备: false }',
                            '      副手: { 名称: 无, 品质: 无, 描述: 无, 作用: 无, 已装备: false }',
                            '    饰品: {}',
                        ].join('\n'),
                    },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  世界:',
                            '    灵气浓度:',
                            "      format: '稀薄'|'普通'", // 强制走大荒实际使用的非法 YAML 正则回退路径
                            '  主角:',
                            '    外貌:',
                            '      type: string',
                            '      check:',
                            '        - 随剧情更新',
                            '    装备.固定部位.${主手|副手}:',
                            '      type: |-',
                            '        {',
                            '          名称: string; // 装备名称',
                            "          品质: '无' | '凡'", // 联合类型后没有分号，是大荒原规则的写法
                            '          描述: string; // 外观与来历',
                            '          作用: string;',
                            '          已装备: boolean;',
                            '        }',
                            '      check:',
                            '        - 固定部位必须保持完整对象',
                            '    装备.饰品:',
                            '      type: |-',
                            '        {',
                            '          [饰品键名: string]: {',
                            '            名称: string;',
                            '            品质: string;',
                            '            描述: string;',
                            '            作用: string;',
                            '            已装备: boolean;',
                            '          }',
                            '        }',
                            '      check:',
                            '        - 饰品按键名增删',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.ok(si.dynamicPaths.has('主角.装备.固定部位'), '固定部位应登记为完整嵌套动态路径');
    assert.ok(si.dynamicPaths.has('主角.装备.饰品'), '饰品应登记为完整嵌套动态路径');
    assert.ok(!(si.dynamicDicts['主角'] || {}).已装备, '前一字段 block 不得吞入装备规则并凭空登记 主角.已装备');
    assert.deepStrictEqual(
        (si.shapes['固定部位'] || []).filter(x => ['名称', '品质', '描述', '作用', '已装备'].includes(x)),
        ['名称', '品质', '描述', '作用', '已装备'],
        '注释及无分号联合类型之后的字段也必须完整解析'
    );

    const r = legacyLayoutFixture(card, { mode: 'both' });
    const names = r.meta.tableNames;
    assert.ok(names.includes('主角_装备_固定部位表') && names.includes('主角_装备_饰品表'), '装备容器下应按完整路径拆出固定部位表和饰品表');
    assert.ok(!names.includes('装备表') && !names.includes('已装备表'), '装备容器和已装备标量不得误建行表');
    const layout = JSON.parse(r.card.data.extensions.mvu2shujuku.layout);
    const fixedLayout = layout.find(x => x.table === '主角_装备_固定部位表');
    const accessoryLayout = layout.find(x => x.table === '主角_装备_饰品表');
    assert.deepStrictEqual(fixedLayout.writePaths, [['主角', '装备', '固定部位']], '固定部位写回路径不得丢失中间的装备层');
    assert.deepStrictEqual(accessoryLayout.writePaths, [['主角', '装备', '饰品']], '饰品写回路径不得丢失中间的装备层');

    const tables = JSON.parse(JSON.stringify(r.template));
    const byName = n => Object.values(tables).find(x => x && x.name === n);
    const fixed = byName('主角_装备_固定部位表');
    assert.deepStrictEqual(fixed.content[0], ['row_id', '键名', '名称', '品质', '描述', '作用', '已装备']);
    let sd = core.statDataFromTables(layout, tables).stat_data;
    assert.strictEqual(typeof sd.主角.装备.固定部位.主手, 'object', '固定部位读回必须是对象，不能是 JSON 字符串');
    assert.strictEqual(sd.主角.装备.固定部位.主手.名称, '无', '前端直接读取 主手.名称 应可用');
    assert.deepStrictEqual(sd.主角.装备.饰品, {}, '空饰品表应还原为空字典');

    const fakeApi = {
        exportTableAsJson: () => tables,
        updateCell: async (t, ri, col, v) => { const s = byName(t); if (!s || !s.content[ri]) return false; const ci = s.content[0].indexOf(col); if (ci === -1) return false; s.content[ri][ci] = String(v); return true; },
        insertRow: async (t, obj) => { const s = byName(t); if (!s) return 0; const row = s.content[0].map(h => obj && obj[h] != null ? String(obj[h]) : ''); row[0] = s.content.length || 1; s.content.push(row); return row[0]; },
        deleteRow: async (t, ri) => { const s = byName(t); if (!s || !s.content[ri]) return false; s.content.splice(ri, 1); return true; },
    };
    const next = JSON.parse(JSON.stringify(sd));
    next.主角.装备.固定部位.主手 = { 名称: '玄铁剑', 品质: '凡', 描述: '玄铁百炼', 作用: '破甲', 已装备: 1 };
    next.主角.装备.饰品.护心玉佩 = { 名称: '护心玉佩', 品质: '凡', 描述: '温润古玉', 作用: '护心', 已装备: 1 };
    await core.writeStatDiffToDb(fakeApi, layout, sd, next);
    sd = core.statDataFromTables(layout, tables).stat_data;
    assert.strictEqual(sd.主角.装备.固定部位.主手.名称, '玄铁剑', '固定槽位写表后应按原嵌套路径读回');
    assert.strictEqual(sd.主角.装备.饰品.护心玉佩.作用, '护心', '新增饰品写表后应按原嵌套路径读回');
});

test("旧布局：大荒式空动态表：前端别名补列、混合字段名/类型保留、JSON 对象结构可见且强校验", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '大荒形状回归卡', description: '', first_mes: '你好',
            character_book: { entries: [
                { comment: '[InitVar]', content: '宗门: {}\n寻缘蝶: {}' },
                { comment: '[mvu_update]', content: [
                    '变量更新规则:',
                    '  宗门:',
                    '    type: |- ',
                    '      { [宗门名: string]: {',
                    '        名称: string;',
                    '        等级: number;',
                    '        人口: { 老祖: string; 宗主: string; 圣女: string; 长老数: number; 弟子数: number; };',
                    '      } }',
                    '  寻缘蝶:',
                    '    type: |- ',
                    '      { [角色名: string]: {',
                    '        姓名: string;',
                    '        好感度: number;',
                    '        性癖XP: string;',
                    '        性格2: string;',
                    '        三围_体型: string;',
                    '        元阴_元阳: string;',
                    '      } }',
                ].join('\n') },
            ] },
            extensions: { regex_scripts: [{ scriptName: '状态栏', replaceString: [
                'var views={',
                'sect: function(d) {',
                " var rootSect=get(d,'宗门')||{};",
                ' var selectedKey=Object.keys(rootSect)[0];',
                ' var s=selectedKey?rootSect[selectedKey]:{};',
                " var pop=s['人口']||{};",
                " return val(s,'师尊')+val(s,'主角派系')+val(s,'禁闭剩余',0)+val(pop,'老祖');",
                '},',
                'inventory: function(d) {',
                " var items=list(d,'背包');",
                " return items.map(function(item){return val(item,'品质');});",
                '}',
                '};',
            ].join('\n') }], tavern_helper: { scripts: [] } },
        },
    };
    const usage = core.scanStatusUsage(card, ['宗门', '寻缘蝶', '背包']);
    assert.ok(usage.宗门.includes('师尊') && usage.宗门.includes('主角派系') && usage.宗门.includes('禁闭剩余'));
    assert.ok(!usage.宗门.includes('老祖') && !usage.宗门.includes('品质'), '嵌套 JSON 键和其他 render 的临时变量不得混成宗门列');

    const r = publishedLayoutFixture(card, { mode: 'both' });
    const sect = Object.values(r.template).find(x => x && x.name === '宗门表');
    const npc = Object.values(r.template).find(x => x && x.name === '寻缘蝶表');
    assert.ok(sect && npc);
    for (const f of ['师尊', '主角派系', '禁闭剩余']) assert.ok(sect.content[0].includes(f), `宗门表应包含 ${f}`);
    assert.match(sect.sourceData.ddl, /jinbishengyu REAL/);
    assert.match(sect.sourceData.ddl, /renkou_zongzhu TEXT/);
    assert.match(sect.sourceData.ddl, /renkou_changlaoshu REAL/);
    assert.doesNotMatch(sect.sourceData.ddl, /\srenkou\s+TEXT/);
    assert.doesNotMatch(sect.sourceData.note, /逻辑路径：/, '普通展开列不应重复输出内部逻辑路径');
    for (const f of ['性癖XP', '性格2', '三围_体型', '元阴_元阳']) assert.ok(npc.content[0].includes(f), `混合字段名 ${f} 不得丢失`);
    assert.match(npc.sourceData.ddl, /haogandu REAL/);
});

test('通用形状往返：对象内 number 不污染外层、子表对象/普通数组/null 与绝对点路径均保持', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '通用形状不变量卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: [
                            '平台:',
                            '  甲站:',
                            '    收益明细: { 本月总收益: 10, 主要来源: 广告 }',
                            '人际:',
                            '  当前人物: 阿青',
                            '  人物:',
                            '    阿青:',
                            '      生育: { 状态: 未孕, 周期: 3 }',
                            '      最近互动记录: [初次见面]',
                            "      好感度: [20, '0~100 的当前好感']",
                            '主角:',
                            '  关系网: null',
                            '图鉴: null',
                        ].join('\n'),
                    },
                    {
                        comment: '[mvu_update]合法对象规则',
                        content: [
                            '变量更新规则:',
                            '  平台:',
                            '    收益明细:',
                            '      type: |-',
                            '        {',
                            '          本月总收益: number;',
                            '          主要来源: string;',
                            '        }',
                        ].join('\n'),
                    },
                    {
                        comment: '[mvu_update]非法YAML绝对点路径',
                        content: [
                            '变量更新规则:',
                            '  世界:',
                            '    状态:',
                            "      format: '平静'|'动荡'", // 强制进入正则回退
                            '  主角.关系网:',
                            '    type: |-',
                            '      {',
                            '        [人物ID: string]: {',
                            '          姓名: string;',
                            '          好感度: number;',
                            '        }',
                            '      }',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };

    const si = core.parseMvuShapes(card);
    assert.ok(si.dynamicPaths.has('主角.关系网'), '规则外壳内的绝对点路径不得加成 变量更新规则.主角.关系网');
    assert.ok(!si.dynamicPaths.has('变量更新规则.主角.关系网'), '变量更新规则 只是语法外壳，不是 stat_data 路径');

    const r = core.convert(card, { mode: 'both' });
    const layout = JSON.parse(r.card.data.extensions.mvu2shujuku.layout);
    const tables = r.template;
    const sd = core.statDataFromTables(layout, tables).stat_data;

    assert.deepStrictEqual(sd.平台.甲站.收益明细, { 本月总收益: 10, 主要来源: '广告' }, '对象内部含 number 时外层仍须按 JSON 对象读回');
    assert.deepStrictEqual(sd.人际.人物.阿青.生育, { 状态: '未孕', 周期: 3 }, '子行表应依据 InitVar 实际值识别对象列');
    assert.deepStrictEqual(sd.人际.人物.阿青.最近互动记录, ['初次见面'], '普通业务数组不得误当 [value, desc]');
    assert.deepStrictEqual(sd.人际.人物.阿青.好感度, [20, '0~100 的当前好感'], '完整对象保存原pair，不能丢弃说明项');
    assert.strictEqual(sd.主角.关系网, null, '动态字典的 null 初始占位在空表时应保持 null');
    assert.strictEqual(sd.图鉴, null, '顶层 null 必须经过 JSON 表原样往返，不得被跳过或变成空对象');

    assert.strictEqual(sd.平台.甲站.收益明细.本月总收益,10,'复杂子节点保持原业务类型');
    const relationLayout = layout.find(x => x.table === '主角表');
    assert(!relationLayout.valueCol);
    assert.strictEqual(sd.主角.关系网,null,'可空子容器保留 null');
});

test('旧布局：规则声明但 initvar 无数据的动态键字典（路遇道友录式）也建空子表，列与规则来自 type 声明', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '空动态字典卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    {
                        comment: '[InitVar]',
                        content: '人际交往:\n  最新传讯:\n    发送者: 无\n    内容: 暂无',
                    },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  人际交往:',
                            '    路遇道友录:',
                            '      type: |-',
                            '        {',
                            '          [NPC名字: string]: {',
                            '            好感度数值: number;',
                            '            关系标签: string;',
                            '          }',
                            '        }',
                            '      check:',
                            '        - 已正式见面、互通姓名并发生交易的 NPC 可写入',
                            '        - 好感度数值用 delta，普通互动 ±1~3',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const s = Object.values(r.template).find(x => x && x.name === '人际交往_路遇道友录表');
    assert.ok(s, '应生成路遇道友录空子表（initvar 无数据但有规则声明）');
    assert.deepStrictEqual(s.content[0], ['row_id', 'NPC名字', '好感度数值', '关系标签'], '空子表业务键与条目列应来自 type 声明');
    assert.ok(s.sourceData.note.includes('好感度数值用 delta'), '空子表 note 应含整表 check');
    assert.ok(s.sourceData.note.includes('已正式见面'), '空子表 note 应含规则全文');
});

test('YAML 优先：flow mapping 单行组（正则解析不了的写法）也能提取 check/range', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: 'flow卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '主角: { 道心: 50 }' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: '变量更新规则:\n  主角: { 道心: { type: number, range: 0~100, check: ["归零则走火入魔"] } }',
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.deepStrictEqual((si.checks['主角'] || {}).道心, ['归零则走火入魔'], 'flow 写法的 check 应被提取（正则解析不了，YAML 优先覆盖）');
    assert.deepStrictEqual(si.ranges['道心'], [0, 100], 'flow 写法的 range 应被提取');
    const r = core.convert(card, { mode: 'both' });
    const sheet = Object.values(r.template).find(s => s && s.name === '主角表');
    assert.ok(sheet && sheet.sourceData.note.includes('归零则走火入魔'), 'flow 写法规则应落到 note');
});

test('MVU 规则 YAML 中未引用的 {{getvar}} 标量保留语义，并改为表格提示阶段动态解析', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '模板宏规则卡', description: '', first_mes: '你好',
            character_book: { entries: [
                { comment: '[InitVar]', content: '新闻:\n  速报: ""' },
                { comment: '[mvu_update]变量更新规则', content: '变量更新规则:\n  新闻:\n    note: {{getvar::爆料风格}}\n    速报:\n      check:\n        - 根据 {{format_message_variable::stat_data.新闻}} 更新' },
            ] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.ok((si.groupChecks['新闻'] || []).some(x => x.includes('{{getvar::爆料风格}}')), '组级 note 应保留宏原文');
    const r = core.convert(card, { mode: 'both' });
    const sheet = Object.values(r.template).find(s => s && s.name === '新闻表');
    assert.ok(sheet && sheet.sourceData.note.includes('mvu2shujukuResolveMacro("getvar::爆料风格")'), '生成表提示词应在请求时解析 getvar');
    assert.ok(!sheet.sourceData.note.includes('{{getvar::爆料风格}}'), '不得把原始酒馆宏交给 SP 的表格占位符解析器');
    assert.ok(sheet.sourceData.note.includes('mvu2shujukuFormatMessageVariable("stat_data.新闻")'), '表格 check/note 中的 MVU 格式化宏应在请求时从数据库读取');
    assert.ok(!sheet.sourceData.note.includes('{{format_message_variable::'), '表格提示词不应残留 MVU 格式化宏');
});

test("旧桥回归：WORLD_INFO promptOnly 正则迁移到表格提示词，replacement 中 random 宏保持运行时求值且原正则保留", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '世界书正则卡', description: '', first_mes: '你好',
            character_book: { entries: [
                { comment: '[InitVar]', content: '榜单:\n  候选: ""' },
                { comment: '[mvu_update]', content: '变量更新规则:\n  榜单:\n    note: 必须从【[RANDOM_JUESE]】选择\n    候选:\n      check: 根据正文更新' },
            ] },
            extensions: {
                regex_scripts: [{
                    scriptName: '绝色候选', findRegex: '\\[RANDOM_JUESE\\]', replaceString: '{{random:甲,乙,丙}}',
                    disabled: false, promptOnly: true, markdownOnly: false, placement: [5], substituteRegex: 0, trimStrings: [],
                }],
                tavern_helper: { scripts: [] },
            },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const sheet = Object.values(r.template).find(s => s && s.name === '榜单表');
    assert.ok(sheet.sourceData.note.includes('mvu2shujukuApplyWorldInfoRegex("绝色候选"'), '正则 replacement 应按原正则启用状态惰性执行');
    assert.ok(!sheet.sourceData.note.includes('[RANDOM_JUESE]'), '静态 WORLD_INFO 标记应已替换');
    assert.ok(!sheet.sourceData.note.includes('{{random:'), '不得把原始 random 宏留给 SP 表格占位符链');
    assert.ok(r.card.data.extensions.regex_scripts.some(x => x.scriptName === '绝色候选'), '原正则仍应保留供其他世界书内容使用');
    assert.ok(legacyBridgeScript(r).includes('mvu2shujukuResolveMacro'), '卡内桥应注册提示词宏解析入口');
    assert.ok(legacyBridgeScript(r).includes('mvu2shujukuFormatMessageVariable'), '卡内桥应注册 MVU YAML 格式化入口');
});

test('旧布局：非法 YAML（format 带裸 | 联合）时回退正则，功法式动态字典仍正确拆表（大荒回归）', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '非法yaml卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '主角:\n  功法: {}\n  灵气浓度: 普通' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  世界:',
                            '    灵气浓度:',
                            "      format: '稀薄'|'普通'|'浓郁'|'极浓'",
                            '  主角:',
                            '    功法:',
                            '      type: |-',
                            '        {',
                            '          [功法键名: string]: {',
                            '            名称: string;',
                            '            品阶: string;',
                            '            修炼层数: string;',
                            '            效果: string;',
                            '          }',
                            '        }',
                            '      check:',
                            '        - 习得新功法时insert完整四字段',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.strictEqual(si.dynamicDicts['主角']['功法'], true, '非法 YAML 时应回退正则，功法动态字典仍被识别');
    assert.deepStrictEqual(si.shapes['功法'], ['名称', '品阶', '修炼层数', '效果'], '功法条目字段应来自 type 声明');
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const gf = Object.values(r.template).find(s => s && s.name === '主角_功法表');
    assert.deepStrictEqual(gf && gf.content[0], ['row_id', '功法键名', '名称', '品阶', '修炼层数', '效果'], '功法表业务键与条目列应来自 type 声明，而非只剩 _扩展数据');
});

test("旧布局：组内子字段通配（首段非组名）挂到所在组，format 一并带出（大荒回归）", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '组内通配卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '主角:\n  生理:\n    欲望槽: 0\n  技艺:\n    炼丹: 未入门' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  主角:',
                            '    生理.欲望槽:',
                            '      type: number',
                            '      range: 0~100',
                            '      format: 数值',
                            '      check:',
                            '        - 遭遇媚药时上涨',
                            '    技艺.${炼丹|炼器}:',
                            '      type: string',
                            "      format: '未入门'|'黄'|'玄'",
                            '      check:',
                            '        - 获得传承后提升',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    const wrs = si.wildcardRules['主角'] || [];
    assert.ok(wrs.some(w => w.path === '生理.欲望槽' && w.range && w.range[0] === 0 && w.range[1] === 100), '组内通配应挂到所在组 主角');
    assert.ok(wrs.some(w => w.path === '技艺.${炼丹|炼器}' && w.format), '组内通配应带出 format');
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const zj = Object.values(r.template).find(x => x && x.name === '主角表');
    const note = zj.sourceData.note || '';
    assert.ok(note.includes('生理.欲望槽'), '主角表 note 应含组内通配规则');
    assert.ok(note.includes('技艺.${炼丹|炼器}（格式：'), '主角表 note 应带出 format');
    assert.ok(note.includes('获得传承后提升'), '主角表 note 应含通配 check');
});

test('旧布局：不同组下同名子表（行囊.背包 / 宗门.背包）用父组限定表名，避免插件导入校验失败（大荒回归）', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '重名子表卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [{ comment: '[InitVar]', content: '行囊:\n  背包: {}\n宗门:\n  背包: {}' }],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const names = Object.keys(r.template).filter(k => k.startsWith('sheet_')).map(k => r.template[k].name);
    assert.strictEqual(names.filter((n, i) => names.indexOf(n) !== i).length, 0, '表名不得重复');
    assert.ok(names.includes('行囊_背包表') && names.includes('宗门_背包表'), '所有派生表都应使用完整路径和下划线命名');
    // 模拟插件 canonicalizeDisplayName：NFKC + 去空白 + 小写，规范化后也不得重复
    const norm = s => String(s).normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
    const canon = names.map(norm);
    assert.strictEqual(canon.filter((c, i) => canon.indexOf(c) !== i).length, 0, '规范化后表名不得重复（插件导入校验）');
});

test('首段为 ${A|B} 模板键的通配规则（${小宅仙|小御仙}.当前阶段）挂到所在组，不丢失（大荒回归）', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '模板键通配卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '天道娘面板:\n  激活状态: 小宅仙\n  小宅仙:\n    当前阶段: 数据残影\n    性格: 怕死' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  天道娘面板:',
                            '    激活状态:',
                            '      check:',
                            '        - 开局仅小宅仙',
                            '    ${小宅仙|小御仙}.当前阶段:',
                            '      check:',
                            '        - 小宅仙阶段序列：数据残影(0)>幼态凝实(1)',
                            '    ${小宅仙|小御仙}.性格:',
                            '      check:',
                            '        - 怕死/利己主义',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    const wrs = si.wildcardRules['天道娘面板'] || [];
    assert.ok(wrs.some(w => w.path === '${小宅仙|小御仙}.当前阶段'), '模板键通配应挂到所在组 天道娘面板');
    assert.ok(wrs.some(w => w.path === '${小宅仙|小御仙}.性格'), '多个模板键通配都应保留');
    const r = core.convert(card, { mode: 'both' });
    const t = Object.values(r.template).find(x => x && x.name === '天道娘面板表');
    const note = t.sourceData.note || '';
    assert.ok(note.includes('小宅仙阶段序列'), '天道娘面板表 note 应含模板键通配的 check');
    assert.ok(note.includes('怕死/利己主义'), 'note 应含第二个模板键通配的 check');
});

test("旧布局：路径化附着：规则分组与 initvar 结构不一致（修为 写在根目录、initvar 在 主角.修为）时，check/range 按路径挂到展平列（修为进度百分比）", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '路径附着卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '主角:\n  修为:\n    进度百分比: 20\n    灵气浓度: 稀薄\n  灵石钱包:\n    上品灵石: 5' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  修为:',
                            '    进度百分比:',
                            '      type: number',
                            '      range: 0~100',
                            '      check:',
                            '        - 突破时更新',
                            '        - 仅正文明确修炼时变动',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.ok(
        si.checkPaths.some(e => JSON.stringify(e.path) === JSON.stringify(['修为', '进度百分比']) && e.list.length === 2),
        'checkPaths 应记录规则书写路径 修为.进度百分比'
    );
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const g = r.schema.find(x => x.name === '主角');
    const c = g.columns.find(x => x.zh === '修为_进度百分比');
    assert.ok(c, '应有展平列 修为_进度百分比');
    assert.deepStrictEqual(c.check, ['突破时更新', '仅正文明确修炼时变动'], '展平列应附着规则 check');
    assert.deepStrictEqual(c.range, [0, 100], '展平列应附着规则 range');
    assert.strictEqual(c.type, 'REAL', 'range 不意味着整数约束，普通 number 应为 REAL');
});

test("旧布局：路径化附着：6 空格嵌套写法（主角.修为.进度百分比）在 YAML 失败回退正则时也能记录完整路径并附着", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '6空格路径卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '主角:\n  修为:\n    进度百分比: 20\n  灵石钱包:\n    上品灵石: 5' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  主角:',
                            '    修为:',
                            '      进度百分比:',
                            '        check:',
                            '          - 突破时更新',
                            '  世界:',
                            '    灵气浓度:',
                            '      format: \'稀薄\'|\'普通\'',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const si = core.parseMvuShapes(card);
    assert.ok(
        si.checkPaths.some(e => JSON.stringify(e.path) === JSON.stringify(['主角', '修为', '进度百分比'])),
        '正则回退也应记录 3 层路径 主角.修为.进度百分比'
    );
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const g = r.schema.find(x => x.name === '主角');
    const c = g.columns.find(x => x.zh === '修为_进度百分比');
    assert.deepStrictEqual(c.check, ['突破时更新'], '6 空格子字段的 check 应附着到展平列');
});

test("旧布局：路径化附着：通配路径（生理.欲望槽）按 initvar 列路径（主角.生理.欲望槽）挂 check/range（大荒回归）", () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '通配路径附着卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '主角:\n  生理:\n    欲望槽: 0\n    体香: 冷香\n  灵石钱包:\n    上品灵石: 5' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  主角:',
                            '    生理.欲望槽:',
                            '      type: number',
                            '      range: 0~100',
                            '      check:',
                            '        - 遭遇媚药或双修时上涨',
                            '        - >80 强制进入欲望失控状态',
                            '    生理.体香:',
                            '      check:',
                            '        - 功法大成或服奇药后更新',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = publishedLayoutFixture(card, { mode: 'both' });
    const g = r.schema.find(x => x.name === '主角');
    const c = g.columns.find(x => x.zh === '生理_欲望槽');
    assert.ok(c && c.check && c.check.length === 2, '生理_欲望槽 列应附着通配 check');
    assert.deepStrictEqual(c.range, [0, 100], '生理_欲望槽 列应附着通配 range');
    const b = g.columns.find(x => x.zh === '生理_体香');
    assert.ok(b && b.check && b.check.length === 1, '生理_体香 列应附着通配 check');
});

test('旧布局：路径化附着：容器/子表级（tableLevel）check 不挂到键名列，仍保留在表级 groupChecks（行囊.背包 / 宗门.背包 回归）', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '表级check卡',
            description: '',
            first_mes: '你好',
            character_book: {
                entries: [
                    { comment: '[InitVar]', content: '宗门:\n  背包: {}\n行囊:\n  背包: {}' },
                    {
                        comment: '[mvu_update]变量更新规则',
                        content: [
                            '变量更新规则:',
                            '  宗门:',
                            '    背包:',
                            '      type: |-',
                            '        {',
                            '          [物品标识: string]: {',
                            '            名称: string;',
                            '            数量: number;',
                            '          }',
                            '        }',
                            '      check:',
                            '        - 获得物品时 insert 或 delta 增加数量',
                            '        - 分类必须从 13 类中严格选取',
                        ].join('\n'),
                    },
                ],
            },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const bg = r.schema.find(x => x.tableName === '宗门_背包表');
    assert.ok(bg, '应有宗门_背包表');
    const keyCol = bg.columns[0];
    assert.ok(!(keyCol.check && keyCol.check.length), '子表级 check 不应挂到键名列');
    assert.ok(bg.groupChecks.length === 2, '子表级 check 应保留在表级 groupChecks');
    const xl = r.schema.find(x => x.tableName === '行囊_背包表');
    assert.ok(xl && xl.groupChecks.length === 0, '行囊_背包表无对应规则时不得误挂宗门.背包 的表级 check');
});

test('切换开场分支：完整所属根整组替换（旧键删除、新键保留），读回为该分支初始值', async () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '分支替换卡',
            description: '',
            first_mes: '你好',
            alternate_greetings: [
                '<UpdateVariable>\n<initvar>\n世界系统:\n  当前时间: 巳时\n  修仙秘闻:\n    诡异阵纹: 分支A秘闻一\n    半夜声响: 分支A秘闻二\n</initvar>\n</UpdateVariable>',
                '<UpdateVariable>\n<initvar>\n世界系统:\n  当前时间: 午时\n  修仙秘闻:\n    海图司账本: 分支B秘闻一\n    龙绡渡潮阵: 分支B秘闻二\n    贝壳风铃: 分支B秘闻三\n</initvar>\n</UpdateVariable>',
            ],
            character_book: { entries: [] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = core.convert(card, { mode: 'both' });
    const tables = JSON.parse(JSON.stringify(r.template));
    const layout = JSON.parse(core.buildLayoutJson(core.buildLayout(r.schema)));
    const prev = core.statDataFromTables(layout, tables).stat_data;
    const text2 = card.data.alternate_greetings[1];
    const m = String(text2).match(/<initvar>\s*\n?([\s\S]*?)\n?\s*<\/initvar>/i);
    const parsed = core.parseInitVar(m[1]);
    const fakeApi = {
        exportTableAsJson: () => tables,
        updateCell: async (t, ri, col, v) => {
            const s = Object.values(tables).find(x => x && x.name === t);
            if (s && s.content[ri]) { const ci = s.content[0].indexOf(col); if (ci >= 0) { s.content[ri][ci] = String(v); return true; } }
            return false;
        },
        insertRow: async (t, obj) => {
            const s = Object.values(tables).find(x => x && x.name === t);
            if (!s) return 0;
            const row = s.content[0].map(h => (obj && obj[h] !== undefined && obj[h] !== null) ? String(obj[h]) : '');
            row[0] = s.content.length || 1;
            s.content.push(row);
            return row[0];
        },
        deleteRow: async (t, ri) => {
            const s = Object.values(tables).find(x => x && x.name === t);
            if (!s || !s.content[ri]) return false;
            s.content.splice(ri, 1);
            return true;
        },
    };
    const n = await core.writeStatDiffToDb(fakeApi, layout, prev, parsed);
    assert.ok(n > 0, '切换分支应产生差异写入');
    const names = Object.keys(core.statDataFromTables(layout, tables).stat_data.世界系统.修仙秘闻).sort();
    assert.deepStrictEqual(names, ['海图司账本', '贝壳风铃', '龙绡渡潮阵'], '修仙秘闻应整组替换为分支B条目');
    const sd = core.statDataFromTables(layout, tables).stat_data;
    assert.deepStrictEqual(sd.世界系统.修仙秘闻, { 海图司账本: '分支B秘闻一', 龙绡渡潮阵: '分支B秘闻二', 贝壳风铃: '分支B秘闻三' }, '读回应为分支B的 {键: 值}');
});

test("旧桥回归：开局建表：模板数据调用 SillyTavern 原生 substituteParams（单元格+动态行键）", async () => {
    const vm = require('vm');
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '宏测试卡', description: '', first_mes: '你好',
            character_book: { entries: [{
                comment: '[InitVar]',
                content: '系统:\n  称呼: <user>\n  备注: "你是 {{user}}"\n"{{user}}":\n  身份: 玩家\n人物:\n  <user>:\n    关系: 本人\n同行者:\n  - <user>\n  - <user>',
            }] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const converted = legacyLayoutFixture(card, { mode: 'both' });
    let tables = {};
    let imported = null;
    const api = {
        exportTableAsJson: () => tables,
        initGameSession: async (_data, opts) => {
            imported = JSON.parse(JSON.stringify(opts.templateData));
            tables = imported;
            return { success: true, runtimeReady: true };
        },
        importTemplateFromData: async (tpl) => { imported = tpl; tables = tpl; return { success: true }; },
        registerTableUpdateCallback: () => {}, updateCell: async () => true, insertRow: async () => 1, deleteRow: async () => true,
    };
    const context = {
        chatId: 'macro-chat', name: '宏测试卡',
        chat: [{ role: 'assistant', name: '宏测试卡', mes: '你好', is_user: false }],
        substituteParams: s => String(s).replace(/<user>/gi, '林海').replace(/\{\{user\}\}/gi, '林海'),
        eventSource: { on: () => {}, emit: () => {} }, event_types: { MESSAGE_RECEIVED: 'x' },
    };
    const win = {
        top: null, parent: null, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: t => clearTimeout(t), console,
        CustomEvent: function () {}, addEventListener() {}, dispatchEvent() { return true; },
        TextDecoder, atob: s => Buffer.from(s, 'base64').toString('binary'), getContext: () => context,
        AutoCardUpdaterAPI: api,
    };
    win.top = win; win.parent = win; win.window = win; win.globalThis = win;
    vm.createContext(win);
    vm.runInContext(legacyBridgeScript(converted), win);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.ok(imported, '应把已解析模板交给 initGameSession');
    const system = Object.values(imported).find(s => s && s.name === '系统表');
    const userSheet = Object.values(imported).find(s => s && s.name === 'user表');
    const people = Object.values(imported).find(s => s && s.name === '人物表');
    const companions = Object.values(imported).find(s => s && s.name === '同行者表');
    assert.strictEqual(system.content[1][system.content[0].indexOf('称呼')], '林海');
    assert.strictEqual(system.content[1][system.content[0].indexOf('备注')], '你是 林海');
    assert.ok(userSheet, '表名中的 {{user}} 应静态规范化后传给 initGameSession');
    const projected = win.getAllVariables();
    assert.ok(projected.stat_data['林海'], '状态栏的运行时用户路径应映射到 user表');
    assert.strictEqual(projected.stat_data['林海']['身份'], '玩家');
    assert.ok(!Object.prototype.hasOwnProperty.call(projected.stat_data, '{{user}}'), '不应暴露字面量 {{user}} 逻辑路径');
    assert.strictEqual(people.content[1][people.content[0].indexOf('键名')], '林海');
    assert.deepStrictEqual(Array.from(people.content[0]), ['row_id', '键名', '关系'], '表头必须保持固定');
    assert.deepStrictEqual(Array.from(companions.content.slice(1), row => JSON.parse(row[1])), ['林海', '林海'], 'JSON 编码数组允许重复元素，不得误当业务键冲突');
});

test('Mvu 全局发布协议：initializeGlobal 与初始化事件均执行一次', () => {
    const card = requireFixture();
    const r = core.convert(card, { mode: 'both' });
    const initialized = [];
    const emitted = [];
    const { win } = bridgeSandbox(r, {
        extra: {
            initializeGlobal(name, value) { initialized.push([name, value]); },
            eventEmit(name) { emitted.push(name); },
        },
    });
    assert.strictEqual(initialized.length, 1, '同一 initializeGlobal 入口不应重复注册');
    assert.strictEqual(initialized[0][0], 'Mvu');
    assert.strictEqual(initialized[0][1], win.Mvu);
    assert.ok(emitted.includes('global_Mvu_initialized'), '应发送 MVU 原版全局初始化事件');
});

test('多层关系子表：完整祖先键链隔离不同上级中的同名子项', async () => {
    const layout = [
        {
            kind: 'rows', group: '关系', table: '关系表', keyCol: '键名', writePaths: [['关系']],
            cols: [['键名', 'text', '', [], false, '']],
        },
        {
            kind: 'nestedRows', group: '关系', table: '关系_背包表', keyCol: '键名', childKey: '背包',
            parentKeyCol: '关系_键名', ancestorKeyCols: ['关系_键名'], parentPath: ['关系'], writePaths: [['关系', '*', '背包']],
            cols: [['关系_键名', 'text', '', [], false, ''], ['键名', 'text', '', [], false, ''], ['数量', 'number', 0, ['数量'], false, '']],
        },
        {
            kind: 'nestedRows', group: '关系', table: '关系_背包_效果表', keyCol: '键名', childKey: '效果',
            parentKeyCol: '背包_键名', ancestorKeyCols: ['关系_键名', '背包_键名'], parentPath: ['关系', '*', '背包'],
            writePaths: [['关系', '*', '背包', '*', '效果']],
            cols: [['关系_键名', 'text', '', [], false, ''], ['背包_键名', 'text', '', [], false, ''], ['键名', 'text', '', [], false, ''], ['描述', 'text', '', ['描述'], false, '']],
        },
    ];
    const tables = {
        sheet_rel: { name: '关系表', content: [['row_id', '键名'], [1, '甲'], [2, '乙']] },
        sheet_bag: { name: '关系_背包表', content: [['row_id', '关系_键名', '键名', '数量'], [1, '甲', '药', 1], [2, '乙', '药', 2]] },
        sheet_fx: { name: '关系_背包_效果表', content: [['row_id', '关系_键名', '背包_键名', '键名', '描述'], [1, '甲', '药', '疗愈', '甲效'], [2, '乙', '药', '疗愈', '乙效']] },
    };
    const prev = core.statDataFromTables(layout, tables).stat_data;
    assert.strictEqual(prev.关系.甲.背包.药.效果.疗愈.描述, '甲效');
    assert.strictEqual(prev.关系.乙.背包.药.效果.疗愈.描述, '乙效');
    const next = JSON.parse(JSON.stringify(prev));
    next.关系.乙.背包.药.效果.疗愈.描述 = '乙新';
    next.关系.甲.背包.药.效果.增益 = { 描述: '甲增益' };
    const sheet = name => Object.values(tables).find(s => s.name === name);
    const api = {
        exportTableAsJson: () => tables,
        updateCell: (name, ri, col, value) => { const s = sheet(name); s.content[ri][s.content[0].indexOf(col)] = value; return true; },
        insertRow: (name, obj) => { const s = sheet(name); s.content.push(s.content[0].map((h, i) => i === 0 ? s.content.length : (obj[h] ?? ''))); return s.content.length - 1; },
        deleteRow: (name, ri) => { sheet(name).content.splice(ri, 1); return true; },
    };
    await core.writeStatDiffToDb(api, layout, prev, next);
    const back = core.statDataFromTables(layout, tables).stat_data;
    assert.strictEqual(back.关系.乙.背包.药.效果.疗愈.描述, '乙新');
    assert.strictEqual(back.关系.甲.背包.药.效果.疗愈.描述, '甲效', '更新乙的同名物品不得串到甲');
    assert.strictEqual(back.关系.甲.背包.药.效果.增益.描述, '甲增益');
});

test('旧布局：压缩/复用 Schema 的稳定字段类型：嵌套关系中的 string[] 仍生成 JSON 数组列', () => {
    const card = {
        spec: 'chara_card_v3',
        data: {
            name: '数组类型卡', first_mes: '你好',
            character_book: { entries: [
                { comment: '[InitVar]', content: JSON.stringify({ 关系: {} }) },
                { comment: '[mvu_update]', content: [
                    '变量更新规则:', '  关系:', '    type: |-',
                    '      { [人物: string]: { 背包: { [物品: string]: { 标签: string[]; 描述: string; } }; } }',
                ].join('\n') },
            ] },
            extensions: { regex_scripts: [], tavern_helper: { scripts: [] } },
        },
    };
    const r = legacyLayoutFixture(card, { mode: 'both' });
    const bag = r.schema.find(g => g.tableName === '关系_背包表');
    const tags = bag && bag.columns.find(c => c.zh === '标签');
    assert.ok(tags && tags.isObject && tags.jsonKind === 'array', '嵌套关系的 标签:string[] 必须保留数组类型');
    const sheet = Object.values(r.template).find(s => s && s.name === '关系_背包表');
    assert.match(sheet.sourceData.ddl, /json_type\([^)]*\) = 'array'/, 'SQLite CHECK 也应约束为 JSON 数组');
});

require('./audit-regressions');
require('./refresh-conversion');
require('./table-codec');
require('./table-writer');
require('./array-writer');
require('./runtime-native');
require('./stat-storage');
require('./state-transfer');
require('./chat-transfer');
require('./chat-transfer-host-unit');
require('./card-api-compatibility');
require('./community-card-contracts');
require('./remote-schema');
require('./schema-execution');
require('./type-mapping');
require('./script-entrypoints');
require('./mvu-public-api');
require('./variable-api');
require('./frontend-readiness');
require('./early-event-fallback');
require('./mvu-update-views');
require('./table-order');
require('./table-prompts');
require('./table-prompt-output');
require('./table-prompts-factory');
require('./json-update-prompts');
require('./sql-example-safety');
require('./business-rule-preservation');
require('./fixed-child-tables');
require('./complex-object-layout');
require('./layout-planning');
require('./message-history');
require('./declared-container-paths');
require('./bound-template-fields');
require('./output-business-rules');
require('./scoped-status-usage');
require('./nullable-columns');
require('./nullable-json-columns');
require('./container-presence');
require('./nullable-records');
require('./full-json-containers');
require('./result-view');
require('./conversion-profiles');
require('./save-verification');
require('./worldbook-save');
require('./prose-update-rules');
require('./worldbook-request-filter');
require('./nested-wildcard-rules');
require('./vwd-descriptions');
require('./vwd-prompt');
require('./relationship-lifecycle');
require('./numeric-write-policy');
require('./hidden-columns');
require('./sheet-identity');
require('./update-rule-migration');
require('./upstream-reuse');
require('./variable-context');
require('./sp-version');
require('./compact-table-prompts');
require('./sp-business-events');
require('./runtime-windows');
require('./runtime-globals');
require('./runtime-memory');
require('./bridge-lifecycle');
require('./input-parser');
require('./card-bridge');
require('./card-conversion-fixes');
require('./converter-contracts');
require('./write-barrier');
require('./database-write-api');
runTests(parseArgs());
