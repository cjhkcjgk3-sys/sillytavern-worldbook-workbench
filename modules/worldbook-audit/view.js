export function render(root, issues) {
    root.replaceChildren();
    issues = Array.isArray(issues) ? issues : [];
    const kinds = ['title', 'key', 'empty'];
    const names = { title: '重复标题', key: '共用关键词', empty: '空正文' };
    let filter = 'all',
        query = '',
        page = 0;
    const expanded = new Map();
    const el = (tag, cls, txt) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (txt != null) n.textContent = txt;
        return n;
    };
    const controls = el('div', 'wba-controls');
    const label = el('label', '', '筛选 ');
    const select = el('select', 'text_pole');
    [['all', '全部'], ...kinds.map((k) => [k, names[k]])].forEach(([v, t]) => {
        const count = v === 'all' ? issues.length : issues.filter((i) => i.kind === v).length;
        const opt = el('option', '', t + ' (' + count + ')');
        opt.value = v;
        select.append(opt);
    });
    label.append(select);
    const searchLabel = el('label', '', '搜索 ');
    const input = el('input', 'text_pole');
    input.type = 'search';
    input.setAttribute('aria-label', '搜索线索、标题或 UID');
    input.placeholder = '线索、标题或 UID';
    searchLabel.append(input);
    controls.append(label, searchLabel);
    const summary = el('div', 'wba-row');
    summary.setAttribute('aria-live', 'polite');
    const list = el('div', '');
    const nav = el('div', 'wba-controls');
    const prev = el('button', 'menu_button', '上一页');
    const next = el('button', 'menu_button', '下一页');
    prev.type = next.type = 'button';
    const status = el('span', 'wba-row');
    nav.append(prev, status, next);
    root.append(controls, summary, list, nav);

    function update() {
        const q = query.trim().toLowerCase();
        const matches = (item) => item.uid.toLowerCase().includes(q) || item.title.toLowerCase().includes(q);
        const fullGroup = (issue) => !q || issue.value.toLowerCase().includes(q);
        const found = issues.filter(
            (i) => (filter === 'all' || i.kind === filter) && (fullGroup(i) || i.items.some(matches)),
        );
        const pages = Math.ceil(found.length / 20);
        page = Math.min(page, Math.max(0, pages - 1));
        summary.textContent = '当前显示 ' + found.length + ' 项线索';
        list.replaceChildren();
        if (!found.length) {
            list.append(el('div', 'wba-row', '没有符合条件的线索'));
        } else {
            found.slice(page * 20, page * 20 + 20).forEach((issue) => {
                const row = el('section', 'wba-row');
                const heading = el(
                    'h3',
                    '',
                    (names[issue.kind] || issue.kind || '线索') +
                        (issue.value ? ' · ' + issue.value + '（共 ' + issue.items.length + ' 条）' : ''),
                );
                row.append(heading);
                const members = el('div', 'wba-members');
                const items = fullGroup(issue) ? issue.items : issue.items.filter(matches);
                const shown = Math.min(items.length, expanded.get(issue) || 5);
                items.slice(0, shown).forEach((item) => {
                    const member = el('div', '');
                    member.append(
                        el('span', '', item.title || '未命名'),
                        document.createTextNode(' · UID: '),
                        el('span', '', item.uid ?? ''),
                    );
                    members.append(member);
                });
                row.append(members);
                if (shown < items.length) {
                    const more = el('button', 'menu_button', '展开更多（' + (items.length - shown) + '）');
                    more.type = 'button';
                    more.addEventListener('click', () => {
                        expanded.set(issue, Math.min(items.length, shown + 20));
                        update();
                    });
                    row.append(more);
                }
                list.append(row);
            });
        }
        prev.disabled = page <= 0;
        next.disabled = page >= pages - 1;
        status.textContent = pages ? '第 ' + (page + 1) + ' / ' + pages + ' 页' : '第 0 / 0 页';
    }
    select.addEventListener('change', () => {
        filter = select.value;
        page = 0;
        update();
    });
    input.addEventListener('input', () => {
        expanded.clear();
        query = input.value;
        page = 0;
        update();
    });
    prev.addEventListener('click', () => {
        if (page) {
            page--;
            update();
        }
    });
    next.addEventListener('click', () => {
        page++;
        update();
    });
    update();
}
