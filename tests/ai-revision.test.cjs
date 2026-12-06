const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const code = fs.readFileSync(require('node:path').join(__dirname, '../index.js'), 'utf8');
const fn = name => code.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))[0];
const plan = edits => JSON.stringify({ edits });
function fixture() {
    const dom = new JSDOM('<div id="root"><textarea id="source"></textarea><textarea id="translation"></textarea></div>');
    const document = dom.window.document;
    const ui = { root: document.getElementById('root'), source: document.getElementById('source'), translation: document.getElementById('translation'), flags: {}, status: {}, book: 'A', uid: '1', sourceLanguage: 'en', translationLanguage: 'ko' };
    ui.source.value = '# Profile\n{{char}} is 26.\nLikes tea.';
    ui.translation.value = '# 프로필\n{{char}}는 26살이다.\n차를 좋아한다.';
    ui.source.setSelectionRange(0, 0); ui.translation.setSelectionRange(0, 0);
    const calls = [], settings = { autoTranslateSource: false, autoSyncToSource: false };
    let book = 'A', request = async () => plan([{ before: 'is 26.', after: 'is 28.' }]), confirm = async () => 1;
    const context = vm.createContext({ document, window: { prompt: () => '나이를 28살로 바꿔주세요.' }, Event: dom.window.Event,
        getSettings: () => settings, currentBookName: () => book,
        createElement: (tag, cls, text) => { const el = document.createElement(tag); el.className = cls || ''; el.textContent = text || ''; return el; },
        requestWithProfile: async prompt => { calls.push(['request', prompt]); return request(prompt); },
        Popup: { show: { confirm: async (...args) => { calls.push(['preview', ...args]); return confirm(...args); } } },
        POPUP_RESULT: { AFFIRMATIVE: 1, CANCELLED: null },
        notify: (...args) => calls.push(['notify', ...args]),
        savePendingTranslation: (_, text) => calls.push(['saveTranslation', text]),
        scheduleSourceTranslation: () => calls.push(['translate']),
        scheduleTranslationReflection: () => calls.push(['reflect']),
    });
    ui.source.addEventListener('input', () => calls.push(['input', ui.source.value]));
    vm.runInContext(code.slice(code.indexOf('function protectedTextRules()'), code.indexOf('function canTranslate()')) + '\n' + [
        'splitReflectionDocument', 'validateRevisionEdits', 'reviseTextByInstruction', 'reviseSelectedText', 'buildRevisionPreview', 'setEntryBusy', 'runEntryRevision', 'runSourceRevision', 'runTranslationRevision',
    ].map(fn).join('\n'), context);
    return { context, ui, calls, settings, request: value => { request = value; }, confirm: value => { confirm = value; }, switchBook: () => { book = 'B'; }, close: () => dom.window.close() };
}

test('multiple exact replacements preserve all untouched text, unicode and line endings', () => {
    const f = fixture();
    try {
        const text = '# Profile\r\n{{char}}는 26살. 🐹\r\n차를 좋아한다.\r\n끝';
        const result = f.context.validateRevisionEdits(text, plan([{ before: '차를 좋아한다.', after: '커피를 좋아한다.' }, { before: '26살', after: '28살' }]));
        assert.equal(result.text, '# Profile\r\n{{char}}는 28살. 🐹\r\n커피를 좋아한다.\r\n끝');
        assert.equal(result.changes.length, 2);
        assert.equal(text.slice(result.start, result.start + 3), '26살');
        assert.equal(f.context.validateRevisionEdits('keep remove end', '```json\n' + plan([{ before: 'remove ', after: '' }]) + '\n```').text, 'keep end');
    } finally { f.close(); }
});

test('ambiguous, absent, overlapping and malformed patches fail without guessing', () => {
    const f = fixture();
    try {
        for (const response of ['broken', '{}', '{"edits":null}', plan([]), plan([{ before: '', after: 'x' }]), plan([{ before: 'absent', after: 'x' }]), plan([{ before: 'two', after: 'x' }]), plan([{ before: 'one', after: 'one' }]), plan([{ before: 'one two', after: 'x' }, { before: 'one', after: 'y' }]), plan([{ before: 'one', after: 1 }]), plan(Array(21).fill({ before: 'one', after: 'x' }))]) {
            assert.throws(() => f.context.validateRevisionEdits('one two two', response));
        }
        assert.throws(() => f.context.validateRevisionEdits('aaaa', plan([{ before: 'aa', after: 'b' }])));
        assert.equal(f.context.validateRevisionEdits('A: same\nB: same', plan([{ before: 'B: same', after: 'B: different' }])).text, 'A: same\nB: different');
    } finally { f.close(); }
});

test('macro/tag changes and structural deletions are rejected', () => {
    const f = fixture();
    try {
        for (const [before, after] of [['{{char}}', 'Alice'], ['<tag>x</tag>', '<other>x</other>'], ['# Title\nBody', 'Body']]) {
            assert.throws(() => f.context.validateRevisionEdits(before, plan([{ before, after }])));
        }
    } finally { f.close(); }
});

test('unselected source waits for preview approval, saves once, then follows auto-translation setting', async () => {
    const f = fixture();
    try {
        f.settings.autoTranslateSource = true;
        f.confirm(async (_, html, options) => {
            assert.ok(f.ui.source.value.includes('26'));
            assert.equal(f.calls.some(c => c[0] === 'input'), false);
            assert.match(html, /is 26\./); assert.match(html, /is 28\./); assert.match(html, /번역도 갱신/);
            assert.equal(options.defaultResult, null); return 1;
        });
        await f.context.runSourceRevision(f.ui);
        assert.equal(f.ui.source.value, '# Profile\n{{char}} is 28.\nLikes tea.');
        assert.equal(f.calls.filter(c => c[0] === 'input').length, 1);
        assert.equal(f.calls.filter(c => c[0] === 'translate').length, 1);
        assert.match(f.calls.find(c => c[0] === 'request')[1], /Likes tea/);
        assert.equal(f.ui.flags.revising, false); assert.equal(f.ui.root.classList.contains('slb-busy'), false);
    } finally { f.close(); }
});

test('unselected translation uses its own text and reflects only after approval when enabled', async () => {
    const f = fixture();
    try {
        f.settings.autoSyncToSource = true;
        f.request(async prompt => { assert.match(prompt, /차를 좋아한다/); assert.doesNotMatch(prompt, /Likes tea/); return plan([{ before: '26살', after: '28살' }]); });
        await f.context.runTranslationRevision(f.ui);
        assert.match(f.ui.translation.value, /28살/); assert.match(f.ui.source.value, /is 26/);
        assert.equal(f.calls.filter(c => c[0] === 'saveTranslation').length, 1);
        assert.equal(f.calls.filter(c => c[0] === 'reflect').length, 1);
        assert.match(f.calls.find(c => c[0] === 'preview')[2], /원문에도 반영/);
    } finally { f.close(); }
});

for (const kind of ['source', 'translation']) test(`${kind}: cancelling preview leaves both fields unchanged`, async () => {
    const f = fixture();
    try {
        const original = [f.ui.source.value, f.ui.translation.value];
        f.request(async () => plan([{ before: kind === 'source' ? '26' : '26살', after: '28' }]));
        f.confirm(async () => null);
        await f.context.runEntryRevision(f.ui, kind);
        assert.deepEqual([f.ui.source.value, f.ui.translation.value], original);
        assert.equal(f.calls.some(c => ['input', 'saveTranslation', 'translate', 'reflect'].includes(c[0])), false);
    } finally { f.close(); }
});

for (const stage of ['request', 'preview']) test(`stale ${stage} results cannot overwrite changed text, deleted entries, disconnected editors or switched books/languages`, async () => {
    for (const mutate of [f => { f.ui.source.value = 'new source'; }, f => { f.ui.translation.value = 'new translation'; }, f => { f.ui.flags.deleted = true; }, f => f.ui.root.remove(), f => f.switchBook(), f => { f.ui.sourceLanguage = 'ko'; }]) {
        const f = fixture();
        try {
            if (stage === 'request') f.request(async () => { mutate(f); return plan([{ before: '26', after: '28' }]); });
            else f.confirm(async () => { mutate(f); return 1; });
            await f.context.runSourceRevision(f.ui);
            assert.equal(f.calls.some(c => ['input', 'saveTranslation', 'translate', 'reflect'].includes(c[0])), false);
            if (stage === 'request') assert.equal(f.calls.some(c => c[0] === 'preview'), false);
            assert.equal(f.ui.flags.revising, false);
        } finally { f.close(); }
    }
});

test('selected editing still replaces just the chosen span without automatic-location preview', async () => {
    const f = fixture();
    try {
        const start = f.ui.source.value.indexOf('26');
        f.request(async prompt => { assert.match(prompt, /EXACT SELECTED SPAN/); return '28'; });
        await f.context.runSourceRevision(f.ui, { start, end: start + 2 });
        assert.equal(f.ui.source.value, '# Profile\n{{char}} is 28.\nLikes tea.');
        assert.equal(f.calls.some(c => c[0] === 'preview'), false);
    } finally { f.close(); }
});

test('preview displays model-provided markup as text, never executable HTML', () => {
    const f = fixture();
    try {
        const html = '<img src=x onerror=alert(1)><script>oops</script>';
        const preview = f.context.buildRevisionPreview({ changes: [{ before: html, after: html }] }, '원문', '');
        assert.equal(preview.querySelector('img, script'), null);
        assert.equal(preview.querySelector('pre').textContent, html);
        assert.match(preview.outerHTML, /&lt;img/);
    } finally { f.close(); }
});

test('empty text, cancelled instructions and duplicate clicks do not send requests; request failures release busy state', async () => {
    const f = fixture();
    try {
        f.ui.flags.revising = true; await f.context.runSourceRevision(f.ui); f.ui.flags.revising = false;
        f.ui.flags.translating = true; await f.context.runSourceRevision(f.ui); f.ui.flags.translating = false;
        f.ui.source.value = ' '; await f.context.runSourceRevision(f.ui);
        f.ui.source.value = 'hello'; f.context.window.prompt = () => null; await f.context.runSourceRevision(f.ui);
        assert.equal(f.calls.some(c => c[0] === 'request'), false);
        f.context.window.prompt = () => 'edit'; f.request(async () => { throw new Error('API failed'); });
        await f.context.runSourceRevision(f.ui);
        assert.equal(f.ui.source.value, 'hello'); assert.equal(f.ui.flags.revising, false);
        assert.equal(f.ui.root.classList.contains('slb-busy'), false); assert.equal(f.ui.status.textContent, 'API failed');
    } finally { f.close(); }
});
