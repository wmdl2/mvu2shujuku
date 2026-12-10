'use strict';
const assert = require('node:assert/strict');
const core = require('../src/mvu2shujuku');
const fixture = require('./synthetic-card');

// Two new synthetic cards in the isolated real-host profile.
async function install(page, label, waitCommittedGold) {
    const source = fixture();
    source.data.name = label + Date.now();
    source.data.character_book.name = source.data.name + '规则';
    source.data.extensions.regex_scripts.push({ id: '5991cbdc-6b6b-4ef2-a93f-82142ce0c373',
        scriptName: '验证状态栏', findRegex: '/<StatusPlaceHolderImpl\\/>/g',
        replaceString: ['可见状态栏', '', '```html', '<body><output id="revision-gold"></output>',
            '<script>document.querySelector("output").textContent = parent.Mvu.getMvuData().stat_data.状态.金币;</script></body>', '```'].join('\n'),
        trimStrings: [], placement: [2], disabled: false, markdownOnly: true, promptOnly: false, runOnEdit: true });
    const card = core.convert(source, { mode: 'both', installMvuShim: true }).card;
    const state = await page.evaluate(async card => {
        const ctx = SillyTavern.getContext(), st = await import('/script.js'), world = await import('/scripts/world-info.js');
        (await import('/scripts/power-user.js')).power_user.world_import_dialog = false;
        st.changeMainAPI('openai');
        const form = new FormData();
        form.append('avatar', new File([JSON.stringify(card)], 'fixture.json', { type: 'application/json' }));
        form.append('file_type', 'json');
        const token = (await (await fetch('/csrf-token')).json()).token;
        const res = await fetch('/api/characters/import', { method: 'POST', headers: { 'X-CSRF-Token': token }, body: form });
        if (!res.ok) throw new Error('导入失败 HTTP ' + res.status);
        const avatar = (await res.json()).file_name + '.png';
        const script = (ctx.extensionSettings.tavern_helper ||= {}).script ||= {};
        for (const key of ['enabled', 'popuped']) {
            const setting = script[key] ||= {};
            setting.characters = [...new Set([...(setting.characters || []), avatar])];
        }
        await st.saveSettings(); await st.getCharacters();
        const book = card.data.character_book;
        await world.saveWorldInfo(book.name, world.convertCharacterBook(book), true); await world.updateWorldInfoList();
        const index = ctx.characters.findIndex(ch => ch.avatar === avatar);
        (await import('/scripts/extensions/regex/engine.js')).allowScopedScripts(ctx.characters[index]);
        await ctx.selectCharacterById(index);
        await TavernHelper.rebindCharWorldbooks('current', { primary: book.name, additional: [] });
        await st.saveSettings();
        return { avatar, chat: SillyTavern.getContext().chatId };
    }, card);
    await waitCommittedGold(page, 10);
    await page.waitForFunction(() => SillyTavern.getContext().chat[0]?.TavernDB_ACU_IsolatedData);
    return state;
}

const slot = (originalContent, optimizedContent, activeVersion) => ({ version: 1, mode: 'rewrite',
    originalContent, optimizedContent, activeVersion, updatedAt: Date.now() });
async function switchTo(page, id, version) {
    return page.evaluate(({ id, version }) => AutoCardUpdaterAPI.contentReplace.switchVersion(version, id), { id, version });
}
async function read(page, id) {
    return page.evaluate(async id => {
        const c = SillyTavern.getContext(), api = AutoCardUpdaterAPI, ch = c.characters[c.characterId], msg = c.chat[id];
        const layout = MVU2SHUJUKU_CORE.resolveLayoutMacros(JSON.parse((ch.data?.extensions || ch.extensions).mvu2shujuku.layout), c.substituteParams.bind(c));
        const gold = data => MVU2SHUJUKU_CORE.statDataFromTables(layout, data).stat_data.状态.金币;
        const replay = await api.exportTableSnapshotsAtMessages([id]);
        if (!replay.success) throw Error('读取数据库楼层快照失败');
        const state = api.contentReplace.getMessageState(id);
        const element = document.querySelector('#chat .mes[mesid="' + id + '"] .mes_text');
        const rendered = element?.innerText || '';
        const frames = [...(element?.querySelectorAll('iframe') || [])].map(frame => frame.contentDocument?.getElementById('revision-gold')?.textContent);
        return { body: msg.mes, selected: msg.swipe_id ?? 0, swipes: msg.swipes, slots: msg.extra._acu_content_replace_revisions,
            manual: state.isManuallyEdited, active: state.activeVersion, statusBars: rendered.split('可见状态栏').length - 1, frames,
            values: [Mvu.getMvuData().stat_data.状态.金币, gold(api.exportTableAsJson()), gold(replay.snapshots.find(row => row.messageIndex === id).data)] };
    }, id);
}
async function exportChat(page, state) {
    return page.evaluate(async ({ avatar, chat }) => {
        const ctx = SillyTavern.getContext(), file = chat + '.jsonl';
        const r = await fetch('/api/chats/export', { method: 'POST', headers: ctx.getRequestHeaders(),
            body: JSON.stringify({ avatar_url: avatar, is_group: false, file, exportfilename: file, format: 'jsonl' }) });
        return (await r.json()).result;
    }, state);
}
module.exports = async function ({ page, setStorageMode, assertStorageMode, waitCommittedGold, openState, record }) {
    await setStorageMode(page, 'sqlite');
    const source = await install(page, '正文切稿来源', waitCommittedGold);
    await assertStorageMode(page, 'sqlite', '普通聊天切稿');
    const block = n => '<UpdateVariable>_.add("状态.金币",' + n + ');</UpdateVariable>';
    const original = '原稿' + block(2) + '<StatusPlaceHolderImpl/>', optimized = '优化稿' + block(3);
    const id = await page.evaluate(async revision => {
        await TavernHelper.createChatMessages([{ role: 'assistant', message: revision.originalContent }]);
        const c = SillyTavern.getContext(), id = c.chat.length - 1, msg = c.chat[id];
        (msg.extra ||= {})._acu_content_replace_revisions = { 0: revision };
        await c.saveChat(); await c.eventSource.emit(c.event_types.MESSAGE_RECEIVED, id, 'normal'); return id;
    }, slot(original, optimized, 'original'));
    await waitCommittedGold(page, 12);
    const verify = async (version, body) => {
        // Let pending update, placeholder and frontend refresh jobs all run.
        await page.waitForTimeout(3500);
        const row = await read(page, id);
        assert.equal(row.body, body); assert.equal(row.manual, false); assert.equal(row.active, version);
        assert.equal(row.statusBars, 1, JSON.stringify(row)); assert.deepEqual(row.values, [12, 12, 12]);
        assert.deepEqual(row.frames, ['12'], '酒馆助手应加载一个能读取当前金币的状态栏 iframe');
        assert.equal(row.slots[0].originalContent, original); assert.equal(row.slots[0].optimizedContent, optimized);
        return row;
    };
    await verify('original', original);
    assert.equal((await switchTo(page, id, 'optimized')).success, true);
    await verify('optimized', optimized);
    await page.reload({ waitUntil: 'domcontentloaded' }); await openState(page, source);
    await waitCommittedGold(page, 12); await verify('optimized', optimized);
    assert.equal((await switchTo(page, id, 'original')).success, true);
    record('revision-return', await verify('original', original));
    await page.evaluate(async id => TavernHelper.setChatMessages([{ message_id: id, message: '手动修改的正文' }]), id);
    await page.waitForTimeout(2500);
    const manual = await read(page, id);
    assert.equal(manual.manual, true); assert.equal(manual.body, '手动修改的正文');
    assert.equal((await switchTo(page, id, 'optimized')).success, false);
    record('revision-manual', { body: manual.body, values: manual.values });

    const a = slot('甲原稿', '甲优化稿', 'optimized'), b = slot('乙原稿', '乙优化稿', 'optimized');
    const last = await page.evaluate(async ({ a, b }) => {
        await TavernHelper.createChatMessages([{ role: 'assistant', message: a.optimizedContent }]);
        const c = SillyTavern.getContext(), id = c.chat.length - 1;
        await TavernHelper.setChatMessages([{ message_id: id, swipe_id: 1, swipes: [a.optimizedContent, b.optimizedContent] }]);
        const msg = c.chat[id];
        Object.assign(msg.extra ||= {}, { _acu_content_replace_revisions: { 0: a, 1: b }, _acu_original_content: a.originalContent });
        await c.saveChat(); return id;
    }, { a, b });
    assert.equal((await read(page, last)).active, 'optimized');
    const target = await install(page, '正文切稿目标', waitCommittedGold);
    const before = await exportChat(page, source);
    assert.equal(typeof before, 'string');
    const stored = core.getChatTransferFactory()().parse(before);
    assert.equal(stored.messages[id].mes, manual.body);
    assert.equal(Object.hasOwn(stored.messages[id].extra, 'display_text'), false);
    assert.deepEqual(stored.messages[last].extra._acu_content_replace_revisions, { 0: a, 1: b });
    const manager = page.locator('#mvu2shujuku-chat-manager');
    await manager.locator('details').evaluate(el => { el.open = true; });
    await manager.locator('[data-chat-refresh]').evaluate(el => el.click());
    await manager.locator('[data-chat-target]').selectOption(target.avatar, { force: true });
    await manager.locator('[data-chat-source]').selectOption(source.avatar, { force: true });
    await manager.getByLabel(source.chat + '.jsonl', { exact: true }).evaluate(el => { if (!el.checked) el.click(); });
    await manager.locator('[data-chat-run]').evaluate(el => el.click());
    await page.getByRole('button', { name: '迁移兼容聊天', exact: true }).click({ timeout: 120000 });
    const result = page.locator('.popup:visible').filter({ hasText: '聊天迁移结果' }).last();
    await result.waitFor({ timeout: 120000 }); assert.match(await result.innerText(), /已迁移 1 \/ 1/);
    await result.locator('.popup-button-ok').click();
    const copied = await page.evaluate(async target => {
        const c = SillyTavern.getContext(), response = await fetch('/api/characters/chats', { method: 'POST',
            headers: c.getRequestHeaders(), body: JSON.stringify({ avatar_url: target.avatar, simple: true }) });
        const rows = Object.values(await response.json()).filter(row => row.file_name && row.file_name !== target.chat + '.jsonl');
        if (rows.length !== 1) throw Error('新目标聊天数量 ' + rows.length);
        return rows[0].file_name.replace(/\.jsonl$/i, '');
    }, target);
    await openState(page, { ...target, chat: copied }); await waitCommittedGold(page, 12);
    const migrated = await read(page, last);
    assert.equal(migrated.body, b.optimizedContent); assert.equal(migrated.selected, 0); assert.deepEqual(migrated.swipes, [b.optimizedContent]);
    assert.deepEqual(migrated.slots, { 0: b }); assert.equal(migrated.manual, false);
    assert.equal((await switchTo(page, last, 'original')).success, true);
    assert.equal((await read(page, last)).body, b.originalContent);
    assert.equal((await switchTo(page, last, 'optimized')).success, true);
    assert.equal((await read(page, last)).body, b.optimizedContent);
    assert.equal(await exportChat(page, source), before);
    record('revision-cross-card', { body: migrated.body, original: b.originalContent, slots: Object.keys(migrated.slots), sourceIntact: true });
};
