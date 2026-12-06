const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const source = readFileSync(process.env.LORE_TEST_SOURCE || join(__dirname, '../index.js'), 'utf8');
const fn = name => source.match(new RegExp(`^function ${name}\\([^]*?^}`, 'm'))?.[0] || '';
// Run the actual previous interval body too, for before/after regression checks.
const syncFunction = fn('runLiveWorkspaceSync') || `function runLiveWorkspaceSync() {${
    source.match(/state\.liveSyncTimer = setInterval\(\(\) => \{([^]*?)\}, 1000\);/)[1]
}}`;

function workspace() {
    const rows = [{ uid: 1 }], calls = [], state = {}, settings = { showMobileEntryState: true };
    const document = { visibilityState: 'visible' };
    let open = true, scans = 0;
    const context = vm.createContext({ state, document, getSettings: () => settings,
        isWorldInfoDrawerOpen: () => open,
        renderedEntries: () => { scans++; return rows; },
    });
    for (const name of ['syncLiveEditorTokens', 'enforceActivationOverviewIntegrity', 'refreshBadgeThemeColors']) {
        context[name] = (entries = context.renderedEntries()) => { calls.push([name, entries]); };
    }
    vm.runInContext(syncFunction, context);
    return { context, rows, calls, state, settings, document, scans: () => scans,
        setOpen: value => { open = value; } };
}

test('closed, hidden, loading and dragging workspaces do no periodic DOM work and resume afterwards', () => {
    for (const reason of ['closed', 'hidden', 'bookSwitch', 'worldDrawerOpening', 'enhancing', 'sorting', 'navDragging']) {
        const f = workspace();
        if (reason === 'closed') f.setOpen(false);
        else if (reason === 'hidden') f.document.visibilityState = 'hidden';
        else f.state[reason] = true;
        for (let i = 0; i < 20; i++) f.context.runLiveWorkspaceSync();
        assert.equal(f.scans(), 0, `${reason}: no list discovery during 20 idle ticks`);
        assert.equal(f.calls.length, 0, `${reason}: no theme, token or repair work`);
        f.setOpen(true); f.document.visibilityState = 'visible'; f.state[reason] = false;
        f.context.runLiveWorkspaceSync();
        assert.equal(f.scans(), 1, `${reason}: next visible tick resumes`);
        assert.equal(f.calls.length, 3);
    }
});

test('visible maintenance shares one row snapshot and skips disabled badge themes', () => {
    const f = workspace();
    f.context.runLiveWorkspaceSync();
    assert.equal(f.scans(), 1);
    assert.equal(f.calls.length, 3);
    for (const [, entries] of f.calls) assert.equal(entries, f.rows);
    f.settings.showMobileEntryState = false;
    f.calls.length = 0;
    f.context.runLiveWorkspaceSync();
    assert.deepEqual(f.calls.map(([name]) => name), ['syncLiveEditorTokens', 'enforceActivationOverviewIntegrity']);
});

test('a newly detected programmatic book transition prevents repairs to the old page', () => {
    const f = workspace();
    f.context.syncLiveEditorTokens = () => { f.state.bookSwitch = { book: 'B' }; };
    f.context.runLiveWorkspaceSync();
    assert.equal(f.calls.length, 0);
    assert.equal(f.scans(), 1);
});

test('100 collapsed entries need no visibility measurements; open edits and activation still synchronize', () => {
    const dom = new JSDOM('<div id="rows"></div>');
    try {
        const rows = [], data = { entries: {} }, counts = new Map();
        let visibilityReads = 0, hashes = 0, summaries = 0;
        const scheduled = [];
        for (let uid = 0; uid < 101; uid++) {
            const row = dom.window.document.createElement('div');
            row.dataset.uid = String(uid);
            row.innerHTML = '<i name="entryKillSwitch" class="fa-toggle-on"></i>';
            if (uid === 100) row.insertAdjacentHTML('beforeend', '<textarea name="content">unchanged</textarea>');
            rows.push(row); data.entries[uid] = { uid, content: 'unchanged', disable: false };
            dom.window.document.getElementById('rows').append(row);
        }
        const state = { currentBook: 'A', currentBookData: data, liveActiveStates: new Map(),
            entryTokenTimers: new Map(), tokenContentHashes: new WeakMap() };
        const context = vm.createContext({ state, document: { visibilityState: 'visible' },
            currentBookName: () => 'A', renderedEntries: () => rows, getUid: row => row.dataset.uid,
            getBookTokenCache: () => counts, isEntryEditorRendered: () => { visibilityReads++; return true; },
            renderTokenSummary: () => { summaries++; },
            scheduleEntryTokenCount: (book, uid, content) => { scheduled.push([book, uid, content]); },
        });
        vm.runInContext(['hashText', 'entryContentHash', 'syncLiveEditorTokens'].map(fn).join('\n'), context);
        const hash = context.hashText;
        counts.set('100', { hash: hash('unchanged'), count: 10 });
        context.hashText = content => { hashes++; return hash(content); };
        for (let i = 0; i < 20; i++) context.syncLiveEditorTokens(rows);
        assert.equal(visibilityReads, 20, 'one open source instead of all 101 entries per tick');
        assert.equal(hashes, 1, 'unchanged open content is hashed once');
        assert.equal(scheduled.length, 0);
        const source = rows[100].querySelector('textarea');
        source.value = 'programmatic edit';
        context.syncLiveEditorTokens(rows);
        assert.deepEqual(scheduled, [['A', '100', 'programmatic edit']]);
        rows[0].firstElementChild.className = 'fa-toggle-off';
        context.syncLiveEditorTokens(rows);
        assert.equal(data.entries[0].disable, true, 'closed entry activation changes still synchronize');
        assert.equal(summaries, 1);
    } finally { dom.window.close(); }
});
