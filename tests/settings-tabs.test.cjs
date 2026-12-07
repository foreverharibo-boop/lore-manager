const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');
const code = readFileSync(join(__dirname, '../index.js'), 'utf8');
const fn = name => code.match(new RegExp(`^function ${name}\\([^]*?^}`, 'm'))[0];
const markup = code.slice(code.indexOf('function createAIBar()')).match(/bar.innerHTML = `([\s\S]*?)`;/)[1];
function fixture() {
    const dom = new JSDOM(`<div id="slb-ai-tools">${markup}</div>`, { runScripts: 'outside-only' });
    const w = dom.window;
    w.eval(`let backupReads = 0; const renderBackupList = () => { backupReads++; };
        ${fn('createElement')}
        ${fn('initializeSettingsTabs')}
        window.reads = () => backupReads;`);
    const bar = w.document.getElementById('slb-ai-tools');
    w.initializeSettingsTabs(bar);
    return { w, bar, tabs: [...bar.querySelectorAll('[role="tab"]')], panels: [...bar.querySelectorAll('[role="tabpanel"]')], close: () => w.close() };
}

test('category switches retain edited settings and their original change listeners', () => {
    const f = fixture();
    try {
        const { bar, tabs, panels, w } = f;
        assert.equal(tabs.length, 6);
        const prompt = bar.querySelector('#slb-translate-prompt');
        const checkbox = bar.querySelector('#slb-translate-title');
        let saved = 0;
        checkbox.addEventListener('change', () => saved++);
        tabs[1].click();
        prompt.value = '작성 중인 지시문';
        checkbox.checked = true;
        checkbox.dispatchEvent(new w.Event('change'));
        for (let index = 0; index < tabs.length; index++) {
            tabs[index].click();
            assert.deepEqual(panels.map(panel => panel.hidden), panels.map((_, i) => i !== index));
            assert.equal(tabs.filter(tab => tab.getAttribute('aria-selected') === 'true').length, 1);
            assert.equal(w.document.getElementById(tabs[index].getAttribute('aria-controls')), panels[index]);
            assert.equal(panels[index].getAttribute('aria-labelledby'), tabs[index].id);
        }
        tabs[1].click();
        assert.equal(bar.querySelector('#slb-translate-prompt'), prompt);
        assert.equal(prompt.value, '작성 중인 지시문');
        assert.equal(checkbox.checked, true);
        assert.equal(saved, 1, 'switching categories must not dispatch changes');
        checkbox.dispatchEvent(new w.Event('change'));
        assert.equal(saved, 2, 'original listener remains bound');
        f.w.initializeSettingsTabs(bar);
        assert.equal(bar.querySelectorAll('[role="tablist"]').length, 1);
        assert.equal(panels[1].hidden, false, 're-initialization keeps the selected view');
    } finally { f.close(); }
});

test('backup category refreshes on entry while data actions remain inert', () => {
    const f = fixture();
    try {
        let mutations = 0;
        f.bar.querySelectorAll('.slb-data-actions button').forEach(button => button.addEventListener('click', () => mutations++));
        assert.equal(f.w.reads(), 0);
        f.tabs[4].click();
        assert.equal(f.w.reads(), 1);
        f.tabs[4].click();
        assert.equal(f.w.reads(), 1, 'no repeated refresh of an already selected category');
        f.tabs[5].click();
        f.tabs[4].click();
        assert.equal(f.w.reads(), 2);
        assert.equal(mutations, 0);
        assert.equal(f.bar.querySelector('.slb-backup-settings').tagName, 'SECTION', 'backup content does not require a second expansion');
    } finally { f.close(); }
});

test('keyboard navigation wraps, updates focus, and leaves one tab in the tab order', () => {
    const f = fixture();
    try {
        const press = (index, key, target) => {
            f.tabs[index].dispatchEvent(new f.w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
            assert.equal(f.w.document.activeElement, f.tabs[target]);
            assert.equal(f.panels[target].hidden, false);
            assert.deepEqual(f.tabs.map(tab => tab.tabIndex), f.tabs.map((_, i) => i === target ? 0 : -1));
        };
        press(0, 'ArrowLeft', 5);
        press(5, 'ArrowRight', 0);
        press(0, 'End', 5);
        press(5, 'Home', 0);
        press(0, 'ArrowRight', 1);
    } finally { f.close(); }
});
