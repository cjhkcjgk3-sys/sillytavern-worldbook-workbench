import { buildFeedback, downloadFeedback, sendFeedback } from './feedback.js';

export function bindFeedback({ root, diagnostics, version, getTab, openManager, switchTab, getHeaders }) {
    const panel = root.querySelector('[data-diagnostics-panel]');
    const send = root.querySelector('[data-feedback-send]');
    const file = root.querySelector('[data-feedback-file]');
    const maintenance = root.querySelector('[data-maintenance]');
    const status = root.querySelector('[data-feedback-status]');
    const body = root.querySelector('[data-workbench-body]');
    const payload = () => buildFeedback(diagnostics.getSummary(), version);
    let request;
    let previous;

    function capabilities() {
        send.hidden = !window.MyTavern10;
        maintenance.hidden = typeof window.MyTavern10?.maintenance !== 'function';
    }

    function back() {
        if (getTab() !== '__modules__' || !panel.open) return false;
        panel.open = false;
        if (previous) {
            switchTab(previous.tab);
            body.scrollTop = previous.scroll;
        }
        previous = undefined;
        return true;
    }

    root.querySelector('[data-feedback-open]').addEventListener('click', () => {
        if (!panel.open || getTab() !== '__modules__') {
            previous = { tab: getTab(), scroll: body.scrollTop };
        }
        openManager();
        panel.open = true;
        body.scrollTop = 0;
        capabilities();
    });
    panel.addEventListener('toggle', () => {
        if (!panel.open) previous = undefined;
        capabilities();
    });
    maintenance.addEventListener('click', () => window.MyTavern10?.maintenance?.());
    file.addEventListener('click', () => downloadFeedback(payload()));
    send.addEventListener('click', async () => {
        if (request || !window.MyTavern10) return;
        send.disabled = true;
        request = new AbortController();
        const timeout = setTimeout(() => request.abort(), 12000);
        status.textContent = '正在生成本机诊断报告…';
        try {
            await sendFeedback(payload(), getHeaders(), request.signal);
            status.textContent = '报告已交给 App。若没有分享窗口，请查看下载文件。';
        } catch {
            status.textContent = '未确认分享，请检查本机服务。也可下载诊断文件。';
            diagnostics.recordError('kernel', 'request', '未确认诊断分享');
        } finally {
            clearTimeout(timeout);
            request = undefined;
            send.disabled = false;
        }
    });
    capabilities();
    return { back, destroy: () => request?.abort() };
}
