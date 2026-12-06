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
        'splitReflectionDocument', 'validateRevisionEdits', 'reviseTextByInstruction', 'assertNoRevisionContextEcho', 'reviseSelectedText', 'buildRevisionPreview', 'setEntryBusy', 'runEntryRevision', 'runSourceRevision', 'runTranslationRevision',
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

test('selected revision detects added neighboring sentences despite whitespace, case or punctuation changes', () => {
    const f = fixture();
    try {
        const before = 'He waited outside.\n그는 문을 열었다.\n';
        const after = '\nShe stayed home.\n그녀는 차를 마셨다.';
        for (const reply of ['He waited outside. He smiled.', 'HE\nWAITED OUTSIDE! He smiled.', '그는문을열었다! He smiled.', 'He smiled. She stayed home.', 'He smiled.\n그녀는 차를\n마셨다!', 'He smiled. He waited outside.']) {
            assert.throws(() => f.context.assertNoRevisionContextEcho('He frowned.', reply, before, after), /주변 문장/);
        }
    } finally { f.close(); }
});

test('word selections detect expansion into the surrounding sentence or copied boundary phrases', async () => {
    const f = fixture();
    try {
        for (const [before, selected, after, reply] of [
            ['She has very ', 'blue', ' eyes.', 'She has very green eyes.'],
            ['She has ', 'blue', ' eyes.', 'green eyes.'],
            ['Her ', 'blue eyes', ' sparkled.', 'Her green eyes'],
            ['In the morning, she said I live in ', 'Paris', '.', 'I live in London'],
            ['그는 아주 ', '슬픈', ' 표정으로 돌아섰다.', '그는 아주 기쁜 표정으로 돌아섰다.'],
        ]) assert.throws(() => f.context.assertNoRevisionContextEcho(selected, reply, before, after), /주변 문장/);
    } finally { f.close(); }
});

test('legitimate expansion, existing repeated text and shared names are preserved without trimming', async () => {
    const f = fixture();
    try {
        for (const [selected, reply, before, after] of [
            ['sad', 'deeply disappointed by what had happened', 'She was ', ' today.'],
            ['He smiled.', 'He smiled. Then he laughed.', 'He smiled.\n', '\nShe left.'],
            ['He', 'Alexander', 'Alexander\n', ' smiled.'],
            ['고개를 끄덕였다.', '고개를 끄덕였다. 그리고 조용히 웃었다.', '고개를 끄덕였다.\n', ''],
            ['blue', 'green', 'She has very ', ' eyes.'],
            ['good', 'smart', 'He makes ', ' art.'],
        ]) f.context.assertNoRevisionContextEcho(selected, reply, before, after);
        f.request(async () => '  deeply disappointed  ');
        const text = 'She was sad today.', start = text.indexOf('sad');
        const result = await f.context.reviseSelectedText(text, start, start + 3, 'expand', 'source');
        assert.equal(result.text, 'She was   deeply disappointed   today.');
        assert.equal(f.calls.filter(c => c[0] === 'request').length, 1);
    } finally { f.close(); }
});

for (const kind of ['source', 'translation']) test(`${kind}: suspected echo prompts once and only explicit approval saves the exact response`, async () => {
    const f = fixture();
    try {
        f.settings.autoTranslateSource = f.settings.autoSyncToSource = true;
        const field = f.ui[kind], original = field.value, start = original.indexOf('26');
        const reply = kind === 'source' ? '28. Likes tea.' : '28. 차를 좋아한다.';
        f.request(async () => reply);
        f.confirm(async (title, html, options) => {
            assert.match(title, /중복/); assert.match(html, /정상적인 수정일 수도/);
            assert.match(html, /적용 후 주변 문장/); assert.match(html, /slb-revision-replacement/);
            assert.equal(options.defaultResult, null);
            assert.equal(field.value, original);
            assert.equal(f.calls.some(c => ['input', 'saveTranslation', 'translate', 'reflect'].includes(c[0])), false);
            return 1;
        });
        await f.context.runEntryRevision(f.ui, kind, { start, end: start + 2 });
        assert.equal(field.value, original.slice(0, start) + reply + original.slice(start + 2));
        assert.equal(f.calls.filter(c => c[0] === 'request').length, 1, 'no automatic regeneration');
        assert.equal(f.calls.filter(c => c[0] === 'preview').length, 1);
        assert.equal(f.calls.filter(c => c[0] === (kind === 'source' ? 'input' : 'saveTranslation')).length, 1);
        assert.equal(f.calls.filter(c => c[0] === (kind === 'source' ? 'translate' : 'reflect')).length, 1);
        assert.equal(f.ui.flags.revising, false);
    } finally { f.close(); }
});

for (const kind of ['source', 'translation']) test(`${kind}: cancelling or dismissing a suspected-echo preview preserves both fields and schedules nothing`, async () => {
    for (const answer of [0, null, undefined]) {
        const f = fixture();
        try {
            f.settings.autoTranslateSource = f.settings.autoSyncToSource = true;
            const original = [f.ui.source.value, f.ui.translation.value];
            const start = f.ui[kind].value.indexOf('26');
            f.request(async () => kind === 'source' ? '28. Likes tea.' : '28. 차를 좋아한다.');
            f.confirm(async () => answer);
            await f.context.runEntryRevision(f.ui, kind, { start, end: start + 2 });
            assert.deepEqual([f.ui.source.value, f.ui.translation.value], original);
            assert.equal(f.calls.filter(c => c[0] === 'request').length, 1);
            assert.equal(f.calls.some(c => ['input', 'saveTranslation', 'translate', 'reflect'].includes(c[0])), false);
            assert.equal(f.ui.flags.revising, false); assert.equal(f.ui.root.classList.contains('slb-busy'), false);
        } finally { f.close(); }
    }
});

for (const kind of ['source', 'translation']) test(`${kind}: an approved echo cannot overwrite edits or a different book/editor/language while previewing`, async () => {
    for (const mutate of [f => { f.ui.source.value = 'new source'; }, f => { f.ui.translation.value = 'new translation'; }, f => { f.ui.flags.deleted = true; }, f => f.ui.root.remove(), f => f.switchBook(), f => { f.ui.translationLanguage = 'en'; }]) {
        const f = fixture();
        try {
            const start = f.ui[kind].value.indexOf('26');
            f.request(async () => kind === 'source' ? '28. Likes tea.' : '28. 차를 좋아한다.');
            f.confirm(async () => { mutate(f); return 1; });
            await f.context.runEntryRevision(f.ui, kind, { start, end: start + 2 });
            assert.equal(f.calls.filter(c => c[0] === 'preview').length, 1);
            assert.equal(f.calls.some(c => ['input', 'saveTranslation', 'translate', 'reflect'].includes(c[0])), false);
            assert.equal(f.ui.flags.revising, false);
        } finally { f.close(); }
    }
});

test('a stale suspected-echo response does not even open the preview', async () => {
    const f = fixture();
    try {
        const start = f.ui.source.value.indexOf('26');
        f.request(async () => { f.ui.source.value = 'new manual edit'; return '28. Likes tea.'; });
        await f.context.runSourceRevision(f.ui, { start, end: start + 2 });
        assert.equal(f.ui.source.value, 'new manual edit');
        assert.equal(f.calls.some(c => c[0] === 'preview' || c[0] === 'input'), false);
        assert.equal(f.ui.flags.revising, false);
    } finally { f.close(); }
});

test('surrounding-context preview renders markup as text and marks only the exact replacement', () => {
    const f = fixture();
    try {
        const replacement = '<img src=x onerror=alert(1)>';
        const preview = f.context.buildRevisionPreview({ contextEchoSuspected: true,
            contextBefore: '<script>before</script>', contextAfter: '<svg onload=alert(1)>',
            changes: [{ before: 'selected', after: replacement }],
        }, '번역문', '');
        assert.equal(preview.querySelector('img, script, svg'), null);
        const mark = preview.querySelector('mark');
        assert.equal(mark.textContent, replacement);
        assert.equal(mark.parentElement.textContent, '<script>before</script>' + replacement + '<svg onload=alert(1)>');
    } finally { f.close(); }
});

test('tag and macro protection still prevents corrupted selected revisions', async () => {
    const f = fixture();
    try {
        const start = f.ui.source.value.indexOf('{{char}}');
        f.request(async () => 'Alice');
        await f.context.runSourceRevision(f.ui, { start, end: start + '{{char}}'.length });
        assert.match(f.ui.source.value, /\{\{char\}\}/);
        assert.equal(f.calls.some(c => c[0] === 'input' || c[0] === 'preview'), false);
        assert.equal(f.ui.flags.revising, false);
    } finally { f.close(); }
});
