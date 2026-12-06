const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');
const makeJQuery = require('jquery');
const source = readFileSync(join(__dirname, '../index.js'), 'utf8');
function productionFunction(name) {
    const match = source.match(new RegExp(`^function ${name}\\([^]*?^}`, 'm'));
    assert.ok(match, name);
    return match[0];
}
function fixture(linkedMode = false) {
    const dom = new JSDOM('<div id="world_popup_entries_list"></div>', { runScripts: 'outside-only' });
    const w = dom.window;
    w.jQuery = makeJQuery(w);
    w.linkedMode = linkedMode;
    w.eval(`
        const state = { workspace: null, observer: null, sorting: false, enhancing: false };
        let refreshes = 0, regenerations = 0;
        const isFoldyLinkedMode = () => window.linkedMode;
        const handleWorkspaceEntryInput = () => {};
        const handleWorkspaceEntryClick = () => {};
        const bindFoldyFolderDeleteDrawerGuards = () => {};
        const markFoldyLinkedPreparing = () => {};
        const scheduleBookSwitchReadyCheck = () => {};
        const syncMemoryBooksRegenerationButton = () => { regenerations++; };
        const scheduleEnhance = () => { refreshes++; };
        ${productionFunction('unbindWorkspaceEntries')}
        ${productionFunction('bindWorkspaceEntries')}
        bindWorkspaceEntries(document.getElementById('world_popup_entries_list'));
        window.result = () => ({ refreshes, regenerations, pending: state.enhancePending });
        window.reset = () => { refreshes = 0; regenerations = 0; };
        window.setEnhancing = value => { state.enhancing = value; };
    `);
    return { w, list: w.document.getElementById('world_popup_entries_list'),
        flush: () => new Promise(resolve => w.setTimeout(resolve, 0)), close: () => w.close() };
}

for (const linked of [false, true]) test(`own header assembly does not rerun the full list (Foldy=${linked})`, async () => {
    const f = fixture(linked);
    try {
        const fragment = f.w.document.createDocumentFragment();
        for (let i = 0; i < 100; i++) {
            const row = f.w.document.createElement('div');
            row.className = 'world_entry';
            row.innerHTML = '<div class="inline-drawer-header"><span class="drag-handle">☰</span></div>';
            fragment.append(row);
        }
        f.list.append(fragment);
        await f.flush(); f.w.reset();
        // Same moves as enhanceEntryHeader, including detached shell assembly.
        for (const row of f.list.children) {
            const header = row.firstElementChild;
            const shell = f.w.document.createElement('div');
            shell.className = 'slb-entry-header-shell';
            shell.innerHTML = '<div class="slb-header-toggles"></div>';
            shell.firstElementChild.append(header.firstElementChild);
            header.classList.add('slb-entry-header');
            header.append(shell);
            row.dataset.slbHeaderEnhanced = 'test';
        }
        await f.flush();
        assert.equal(f.w.result().refreshes, 0, 'manager-owned moves must not trigger a second full pass');
        // Moving the original handle inside a live shell is also manager work.
        const toggles = f.list.firstElementChild.querySelector('.slb-header-toggles');
        toggles.append(toggles.firstElementChild);
        await f.flush();
        assert.equal(f.w.result().refreshes, 0);
        const nativeHeader = f.w.document.createElement('div');
        nativeHeader.className = 'world_entry_thin_controls';
        f.list.firstElementChild.append(nativeHeader);
        await f.flush();
        assert.equal(f.w.result().refreshes, 1, 'late native header replacement still schedules recovery');
        f.w.reset();
        const editor = f.w.document.createElement('div');
        editor.className = 'world_entry_edit';
        f.w.setEnhancing(true);
        f.list.firstElementChild.append(editor);
        await f.flush();
        assert.equal(f.w.result().pending, true, 'native render arriving during enhancement is retained');
        f.w.setEnhancing(false);
        editor.innerHTML = '<button class="stmb-regenerate-entry"></button>';
        await f.flush();
        assert.equal(f.w.result().regenerations, 1, 'late Memory Books buttons remain supported');
    } finally { f.close(); }
});
