import { scan } from './scan.js';
import { render } from './view.js';

export function mount(ctx) {
    if (typeof document === 'undefined') return {};
    ctx.loadStyle(new URL('./style.css', import.meta.url).href);
    const panel = document.createElement('div');
    panel.className = 'wbw-module-panel wba';
    panel.dataset.modulePanel = ctx.id;
    panel.innerHTML = `
        <section class="wbw-card">
            <h3>世界书体检</h3>
            <p>只读检查。共用关键词可能是有意设置，不能据此判断实际触发冲突。</p>
            <div class="wba-controls">
                <select class="text_pole" aria-label="选择世界书"></select>
                <label><input type="checkbox"> 包含禁用条目</label>
                <button type="button" class="menu_button">开始体检</button>
            </div>
            <p role="status"></p>
            <div data-results></div>
        </section>`;
    const select = panel.querySelector('select');
    const disabled = panel.querySelector('input');
    const run = panel.querySelector('button');
    const status = panel.querySelector('[role=status]');
    const results = panel.querySelector('[data-results]');
    let revision = 0;

    function reset() {
        revision++;
        status.textContent = '';
        results.replaceChildren();
        run.disabled = !select.value;
    }
    function refresh() {
        const book = select.value;
        const names = ctx.worldbook.getNames();
        select.replaceChildren(new Option('请选择世界书', ''));
        for (const name of names) select.add(new Option(name, name));
        select.value = names.includes(book) ? book : '';
        if (!select.value) reset();
    }
    async function check() {
        if (!ctx.isCurrent() || !select.value || run.disabled) return;
        reset();
        const token = revision;
        const current = () => token === revision && ctx.isCurrent();
        run.disabled = true;
        status.textContent = '正在读取世界书…';
        try {
            const book = await ctx.worldbook.read(select.value);
            if (!current()) return;
            if (!book?.entries || typeof book.entries !== 'object') throw new Error('无条目数据');
            let skipped = 0;
            const { count, issues } = scan(book.entries, disabled.checked, () => skipped++);
            status.textContent =
                '已检查 ' +
                count +
                ' 条，发现 ' +
                issues.length +
                ' 项线索。' +
                (skipped ? '其中 ' + skipped + ' 条分片仅检查标题和关键词。' : '');
            if (issues.length) render(results, issues);
        } catch (error) {
            if (!current()) return;
            results.replaceChildren();
            status.textContent = '体检失败，请确认世界书可读取后重试。';
            console.error('[世界书体检]', error);
        } finally {
            if (current()) run.disabled = false;
        }
    }
    select.onchange = disabled.onchange = reset;
    run.onclick = check;
    refresh();
    ctx.mountPanel(panel);
    return {
        element: panel,
        onPopupOpen: refresh,
        onPopupClose: reset,
        unmount() {
            reset();
            panel.remove();
        },
    };
}
