// After scanning another computer's pairing code: add it to this Prometheus, so
// both work as one, or keep it as a separate one. Adding goes through this
// Prometheus, which asks that computer itself; the phone gets no access to it.
import { api } from '../api.js';
import { plainError } from '../features/computers/computers-view.js';
import { gatewayDisplayName, isCurrentGateway, loadGatewayCatalog, rememberComputers } from './mobile-gateway-catalog.js';

const STARTED = 'pm_adding_computer';
const started = (code) => { try { const kept = JSON.parse(sessionStorage.getItem(STARTED)); return kept?.code === code ? kept.id : ''; } catch { return ''; } };
const keep = (code, id) => { try { if (id) sessionStorage.setItem(STARTED, JSON.stringify({ code, id })); else sessionStorage.removeItem(STARTED); } catch { /* it then asks again after a reload */ } };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Resolves true when the owner chose to keep it separate, so the usual pairing goes on.
 * `stage` shows a title, text and buttons, and resolves with the button that was pressed.
 */
export async function addScannedComputer({ code, address, name, stage, navigate, alive }) {
  const here = loadGatewayCatalog().find(isCurrentGateway);
  const home = gatewayDisplayName(here) || 'this Prometheus';
  const other = name || 'that computer';
  let id = started(code);
  const choice = id ? 'add' : await stage({
    title: `Add ${name || 'this computer'}?`,
    sub: `Use it from ${home}: one chat list, and you choose the computer when you start a chat or project. Your chats may then run commands and change files there. You can turn that off at any time.`,
    buttons: [['add', `Add to ${home}`], ['separate', 'Keep it as a separate Prometheus'], ['cancel', 'Cancel']],
  });
  if (choice === 'separate') return true;
  if (choice !== 'add') { navigate('#mobile/gateways'); return false; }

  const failed = async (message) => {
    keep(code, '');
    const next = await stage({ title: `${other} was not added`, sub: message, buttons: [['again', 'Try a new code'], ['back', 'Gateway Connections']] });
    navigate(next === 'again' ? '#mobile/pair/add' : '#mobile/gateways');
    return false;
  };
  if (!id) {
    void stage({ title: `Adding ${other}…`, sub: 'Asking that computer.', buttons: [], waiting: true });
    let answer;
    try { answer = await api('/api/computers/pair', { method: 'POST', body: JSON.stringify({ code, address }), timeoutMs: 30000 }); } catch (error) {
      return failed(/^API 404/.test(error?.message) ? `Update Prometheus on ${home} first.` : plainError(error));
    }
    if (!answer?.pairing) {
      await stage({ title: `Approve it on ${home}`, sub: `This phone may not give owner approvals there. Approve it in its Prometheus app, then press Allow on ${other}.`, buttons: [['done', 'Gateway Connections']] });
      navigate('#mobile/gateways');
      return false;
    }
    id = answer.pairing.id;
    keep(code, id);
  }

  let shown = '';
  let cancelled = false;
  while (!cancelled && alive()) {
    // A moment without an answer is not an ending.
    const data = await api('/api/computers').catch(() => null);
    if (cancelled || !alive()) break;
    if (data) {
      const now = (data.pairings || []).find((item) => item.id === id);
      if (now?.state === 'failed') { void api(`/api/computers/pair/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }).catch(() => {}); return failed(now.error); }
      if (!now) return failed(`It was stopped before it was ready. If ${other} is not in Gateway Connections, show a new code there and try again.`);
      if (now.state === 'done') {
        keep(code, '');
        if (here) rememberComputers(here.gatewayId, data.computers);
        const next = await stage({ title: `${other} is added`, sub: 'Choose it when you start a chat or a project.', buttons: [['chat', 'Start a chat'], ['done', 'Done']] });
        navigate(next === 'chat' ? '#mobile/chat' : '#mobile/gateways');
        return false;
      }
      if (now.state !== shown) {
        shown = now.state;
        void stage(shown === 'joining' ? { title: 'Almost ready', sub: `${other} said yes and is getting ready.`, buttons: [], waiting: true }
          : { title: `Press Allow on ${other}`, sub: 'Its Prometheus shows the request in Settings > Devices.', buttons: [['cancel', 'Cancel']], waiting: true })
          .then((pressed) => {
            if (pressed !== 'cancel') return;
            cancelled = true;
            keep(code, '');
            void api(`/api/computers/pair/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }).catch(() => {});
            navigate('#mobile/gateways');
          });
      }
    }
    await pause(1500);
  }
  return false;
}
