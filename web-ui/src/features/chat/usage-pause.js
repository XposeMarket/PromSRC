// The transcript keeps the readable notice for other clients. Only the gateway
// can confirm a real cutoff and issue an actionable pause id.
export function usagePauseHtml(text, session, mobile = false) {
  if (!session || !/^Usage limit reached\. [^\n]+\n\nType `continue` to resume\.$/.test(text)) return '';
  return `<prom-usage-pause data-session="${encodeURIComponent(session)}" ${mobile ? 'mobile' : ''}>${text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</prom-usage-pause>`;
}

const style = `:host{display:block;max-width:480px;white-space:normal;letter-spacing:normal}
section{margin:18px 2px 12px;padding:17px;background:var(--surface-2,#1c1c1e);border-radius:22px;color:var(--text,#f6f5f2);box-shadow:inset 0 0 0 1px #ffffff13;font:15px/1.4 Arial,sans-serif}
header{display:flex;gap:9px;align-items:center;font-size:17px;font-weight:600;letter-spacing:-.35px}
svg{color:#efbc77;width:22px;height:22px;flex:none}p{opacity:.76;margin:8px 0 17px;line-height:1.45;white-space:pre-line}
.row{display:flex;gap:8px;flex-wrap:wrap}button{border:0;border-radius:30px;background:color-mix(in srgb,currentColor 10%,transparent);color:inherit;font:600 14px Arial,sans-serif;min-height:45px;padding:0 14px;cursor:pointer}
button:disabled{opacity:.55;cursor:default}button:focus-visible{outline:2px solid currentColor;outline-offset:2px}
.switch{width:100%;margin-top:8px}.go{background:var(--text,#f4f3ef);color:var(--bg,#18181a);flex:1 0 auto}
.wait header{font-size:16px}.wait svg{color:#91d5bc}.wait button{margin-left:auto;background:none;opacity:.85;padding:0 3px;min-height:36px}.wait p{margin:5px 0 0}`;

if (globalThis.customElements && !customElements.get('prom-usage-pause')) {
  customElements.define('prom-usage-pause', class extends HTMLElement {
    connectedCallback() {
      queueMicrotask(() => this.update('status'));
      if (this.root) return;
      this.root = this.attachShadow({ mode: 'open' });
      this.root.addEventListener('click', async event => {
        const action = event.target.closest('button')?.value;
        if (!action) return;
        event.stopPropagation();
        if (action === 'switch') {
          if (this.hasAttribute('mobile')) (await import('../../mobile/mobile-model-badge.js')).openChatModelSelector();
          else document.getElementById('model-switcher-btn')?.click();
        } else this.update(action);
      });
    }
    disconnectedCallback() { clearTimeout(this.refresh); }
    async update(action) {
      if (!this.isConnected || this.busy) return;
      this.busy = true;
      clearTimeout(this.refresh);
      this.root.querySelectorAll('button').forEach(b => b.disabled = true);
      try {
        const request = this.hasAttribute('mobile') ? (await import('../../mobile/mobile-api.js')).requestUsagePause : window.api;
        const sessionId = decodeURIComponent(this.dataset.session);
        const { pause } = await request('/api/chat/usage-pause', { method: 'POST', body: JSON.stringify({ sessionId, action, id: this.pauseId, notice: this.textContent }) });
        if (!pause) { this.root.innerHTML = '<slot></slot>'; return; }
        this.pauseId = pause.id;
        this.draw(pause);
        if (this.isConnected && !pause.left) this.refresh = setTimeout(() => this.update('status'), 60000);
      } catch {
        this.root.innerHTML = `<style>${style}</style><slot></slot><br><button value="status">Refresh pause</button>`;
      } finally { this.busy = false; }
    }
    draw({ provider, reset, scheduled, running, enabled, left }) {
      if (left) { this.root.textContent = 'Paused here. Send “continue” when you’re ready.'; return; }
      const name = ({ anthropic: 'Claude', openai_codex: 'ChatGPT', xai: 'Grok', openai: 'OpenAI' })[provider] || 'Model';
      const date = new Date(reset);
      const time = reset ? date.toLocaleString(undefined, { ...(date.toDateString() !== new Date().toDateString() ? { month: 'short', day: 'numeric' } : {}), hour: 'numeric', minute: '2-digit' }) : '';
      const mins = Math.ceil((reset - Date.now()) / 60000);
      const remaining = mins > 0 ? ` · in ${mins >= 60 ? `${Math.floor(mins / 60)}h ` : ''}${mins % 60}m` : '';
      const icon = `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9.5"/><path d="${scheduled ? 'M12 6v6l4 2' : 'M9.5 9v6M14.5 9v6'}"/></svg>`;
      this.root.innerHTML = `<style>${style}</style><section class="${scheduled ? 'wait' : ''}" role="status"><header>${icon}<span></span>${scheduled && !running ? '<button value="cancel">Cancel</button>' : ''}</header><p></p>${scheduled ? '' : '<div class="row"><button value="leave">Leave here</button><button value="resume" class="go">Resume when reset</button></div><button value="switch" class="switch">Switch model</button>'}</section>`;
      this.root.querySelector('span').textContent = scheduled ? running ? 'Resuming now' : mins > 0 ? `Resume set for ${time}` : 'Waiting for capacity' : `${name} usage limit reached`;
      this.root.querySelector('p').textContent = scheduled ? `I’ll continue here when ${name} resets. You can close the app.` : enabled ? `Resets at ${time}${remaining}\nI can pick up where I left off.` : 'Automatic resume unavailable. Switch models or send “continue” later.';
      if (!scheduled) this.root.querySelector('.go').disabled = !enabled;
    }
  });
}
