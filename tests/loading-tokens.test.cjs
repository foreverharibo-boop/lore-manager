const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const source = readFileSync(process.env.LORE_TEST_SOURCE || join(__dirname, '../index.js'), 'utf8');
function fn(name) {
    return source.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))?.[0] || '';
}
function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
function fixture() {
    let book = 'A', hashCalls = 0;
    const elements = new Map(['total-tokens', 'selective-tokens', 'constant-tokens', 'vectorized-tokens', 'entry-count']
        .map(id => [`slb-${id}`, { textContent: 'waiting' }]));
    const state = { currentBook: '', currentBookData: null, tokenCache: new Map(),
        tokenCacheTouched: new Map(), tokenContentHashes: new WeakMap(), bookSwitchRunId: 1,
        tokenRunId: 0, tokenRefreshRunId: 0, pendingBookSwitch: 'A' };
    const timers = [];
    const context = vm.createContext({ state, currentBookName: () => book,
        document: { getElementById: id => elements.get(id) }, console: { warn() {} },
        setTimeout: callback => { timers.push(callback); return timers.length; }, clearTimeout() {},
        schedulePersistTokenCache() {}, queueTokenSummaryRender() {}, isNarrowEntryLayout: () => true,
        isFoldyLinkedMode: () => false,
        getTokenCountAsync: async () => 10, loadWorldInfo: async () => ({ entries: {} }),
    });
    vm.runInContext(['hashText', 'entryContentHash', 'lorebookEntries', 'getBookTokenCache',
        'renderTokenSummary', 'mapLimit', 'refreshTokenSummary', 'loadCurrentBookDataOnce',
        'scheduleTokenSummary', 'scheduleInitialTokenSummary', 'hydrateCurrentBookDataAfterReveal'].map(fn).join('\n'), context);
    const hash = context.hashText;
    context.hashText = text => { hashCalls++; return hash(text); };
    return { context, state, elements, timers, hash, hashes: () => hashCalls,
        switchBook(next) { book = next; state.bookSwitchRunId++; state.tokenRunId++;
            state.currentBook = ''; state.currentBookData = null; state.pendingBookSwitch = next; } };
}

test('unchanged 100-entry summaries reuse hashes while edits, state changes and replacements stay current', () => {
    const f = fixture();
    const data = { entries: Object.fromEntries(Array.from({ length: 100 }, (_, uid) => [uid,
        { uid, content: 'unchanged lore '.repeat(1000) + uid, constant: uid === 0, vectorized: uid === 1 }])) };
    const cache = f.context.getBookTokenCache('A');
    for (const entry of Object.values(data.entries)) cache.set(String(entry.uid), { hash: f.hash(entry.content), count: 10 });
    const original = JSON.stringify(data);
    for (let i = 0; i < 20; i++) f.context.renderTokenSummary('A', data);
    assert.equal(f.hashes(), 100, '20 summaries must not rehash 2,000 full entry bodies');
    assert.equal(JSON.stringify(data), original, 'memoization must not alter lorebook/export data');
    assert.equal(f.elements.get('slb-total-tokens').textContent, '1,000 토큰');
    data.entries[0].disable = true;
    f.context.renderTokenSummary('A', data);
    assert.equal(f.hashes(), 100);
    assert.equal(f.elements.get('slb-constant-tokens').textContent, '0 토큰');
    data.entries[1].content = 'edited body';
    f.context.renderTokenSummary('A', data);
    assert.equal(f.hashes(), 101);
    assert.match(f.elements.get('slb-total-tokens').textContent, /계산 중/);
    data.entries[1] = { uid: 1, content: 'replacement body' };
    f.context.renderTokenSummary('A', data);
    assert.equal(f.hashes(), 102, 'same UID with a different entry object must invalidate');
    cache.set('1', { hash: f.hash('replacement body'), count: 25 });
    delete data.entries[2];
    f.context.renderTokenSummary('A', data);
    assert.equal(f.elements.get('slb-total-tokens').textContent, '1,005 토큰');
});

for (const failure of [false, true]) test(`old tokenizer ${failure ? 'failure' : 'completion'} cannot alter the next book`, async () => {
    const f = fixture(), pending = deferred();
    f.context.getTokenCountAsync = () => pending.promise;
    const run = f.context.refreshTokenSummary({ entries: { 0: { uid: 0, content: 'A' } } });
    f.switchBook('B');
    f.state.tokenRefreshRunId = 99;
    for (const el of f.elements.values()) el.textContent = 'B loading';
    failure ? pending.reject(new Error('old request failed')) : pending.resolve(25);
    await run;
    assert.equal(f.state.pendingBookSwitch, 'B');
    assert.equal(f.state.tokenRefreshRunId, 99);
    for (const el of f.elements.values()) assert.equal(el.textContent, 'B loading');
    assert.equal(f.state.tokenCache.get('A').size, 0);
});

test('a superseded same-book summary cannot overwrite a newer completed summary', async () => {
    const f = fixture(), oldLoad = deferred();
    f.context.loadCurrentBookDataOnce = () => oldLoad.promise;
    const oldRun = f.context.refreshTokenSummary();
    const newer = { entries: {} };
    await f.context.refreshTokenSummary(newer);
    oldLoad.resolve({ entries: { 0: { uid: 0, content: 'stale' } } });
    await oldRun;
    assert.equal(f.state.currentBookData, newer);
    assert.equal(f.elements.get('slb-total-tokens').textContent, '0 토큰');
});

test('A to B to A starts a fresh hydration and drops the first visit result', async () => {
    const f = fixture(), loads = [];
    f.context.loadWorldInfo = () => { const task = deferred(); loads.push(task); return task.promise; };
    const old = f.context.loadCurrentBookDataOnce('A');
    assert.equal(f.context.loadCurrentBookDataOnce('A'), old, 'same visit shares one request');
    f.switchBook('B'); f.switchBook('A');
    const fresh = f.context.loadCurrentBookDataOnce('A');
    assert.notEqual(fresh, old);
    loads[0].resolve({ entries: { 0: { content: 'stale' } } });
    assert.equal(await old, null);
    assert.equal(f.state.currentBookData, null);
    const latest = { entries: { 0: { content: 'fresh' } } };
    loads[1].resolve(latest);
    assert.equal(await fresh, latest);
    assert.equal(f.state.currentBookData, latest);
});

test('hydration preserves newer data already received from a save event', async () => {
    const f = fixture(), pending = deferred();
    f.context.loadWorldInfo = () => pending.promise;
    const run = f.context.loadCurrentBookDataOnce('A');
    const saved = { entries: { 0: { content: 'just saved' } } };
    f.state.currentBook = 'A'; f.state.currentBookData = saved;
    pending.resolve({ entries: { 0: { content: 'before save' } } });
    assert.equal(await run, saved);
    assert.equal(f.state.currentBookData, saved);
});

test('a queued summary cannot use previous-visit data after switching away and back', () => {
    const f = fixture(); let runs = 0;
    f.context.refreshTokenSummary = () => { runs++; };
    f.context.scheduleTokenSummary({ entries: {} });
    f.switchBook('B'); f.switchBook('A');
    f.timers.shift()();
    assert.equal(runs, 0);
    f.context.scheduleTokenSummary({ entries: {} }); f.timers.shift()();
    assert.equal(runs, 1, 'the current visit still refreshes');
});

test('late post-reveal cleanup cannot clear the current return visit loading state', async () => {
    const f = fixture(), pending = deferred();
    f.context.loadCurrentBookDataOnce = () => pending.promise;
    f.context.hydrateCurrentBookDataAfterReveal('A');
    f.switchBook('B'); f.switchBook('A');
    pending.resolve(null);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.state.pendingBookSwitch, 'A');
});

test('queued token progress and initial work reject previous visits', () => {
    for (const initial of [false, true]) {
        const f = fixture(); let renders = 0;
        f.context.renderTokenSummary = () => { renders++; };
        f.context.refreshTokenSummary = () => { renders++; };
        if (initial) f.context.scheduleInitialTokenSummary({ entries: {} });
        else {
            vm.runInContext(fn('queueTokenSummaryRender'), f.context);
            f.context.queueTokenSummaryRender('A', { entries: {} });
        }
        f.switchBook('B'); f.switchBook('A');
        while (f.timers.length) f.timers.shift()();
        assert.equal(renders, 0);
    }
});
