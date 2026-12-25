// The phone never synthesizes a task, a screen, or an ownership acknowledgement.
import { mountCuaPointer } from '../components/cua-pointer.js';
export function mountTaskLive(page, currentSession, request) {
  const dock = document.createElement('div'),
    view = document.createElement('dialog');
  dock.className = 'pm-task-live-dock';
  view.className = 'pm-task-live-view';
  view.setAttribute('aria-label', 'Live view');
  dock.hidden = true;
  page.append(dock, view);
  let state = null,
    stage = 'chat',
    folded = false,
    selected = null,
    frame = null,
    timer,
    stopped = false,
    pending = false,
    epoch = 0,
    error = '',
    flight = false;
  let manualSurface = false, feedError = '', gesture = null;
  const rail = page.querySelector('#pm-mobile-runtime-pills');
  const composer = page.querySelector('#pm-composer');
  const question = page.querySelector('#pm-mobile-question-popover');
  let stateSession = '', nextStateAt = 0;
  const invalidateState = () => { nextStateAt = 0; };
  // Presentation only. Never persist a frame, receipt, selected surface or control grant.
  const foldKey = sid => 'pm:task-live:folded:' + sid;
  function wasFolded(sid, run) { try { return !!run && sessionStorage.getItem(foldKey(sid)) === run; } catch { return false; } }
  function saveFold(sid, run) { try { if (run) sessionStorage.setItem(foldKey(sid), run); else sessionStorage.removeItem(foldKey(sid)); } catch {} }
  function questionUp() { return !!question && !question.hidden && composer?.classList.contains('has-pending-question'); }
  // The thread renders this slot after the live turn's tool stream. While it
  // exists the card scrolls with the turn instead of floating over the composer.
  const slot = () => page.querySelector('#pm-chat-thread > .pm-task-live-slot');
  const inline = () => dock.parentNode?.classList?.contains('pm-task-live-slot') === true;
  function placeDock() {
    const home = slot();
    dock.classList.toggle('is-inline', !!home);
    if (home) {
      if (dock.parentNode !== home) home.append(dock);
      page.classList.remove('pm-task-live-shared');
      dock.style.removeProperty('bottom');
      return;
    }
    const compact = !dock.hidden && dock.firstElementChild?.matches('.pm-main-plan-pill');
    const expandedSibling = rail?.querySelector(':is(.pm-main-plan-dock,.pm-background-spawn-dock).is-open:not([hidden]), .pm-mobile-goal-strip[data-expanded="true"]:not([hidden])');
    const shared = !!(compact && rail && !expandedSibling && !questionUp());
    const host = shared ? rail : page;
    if (dock.parentNode !== host) host.append(dock);
    page.classList.toggle('pm-task-live-shared', shared);
    if (shared) dock.style.removeProperty('bottom');
  }
  function pill(label, action) {
    const p = button('', action, 'pm-main-plan-pill');
    const text = document.createElement('strong'); text.textContent = label;
    p.append(document.createElement('i'), text);
    p.setAttribute('aria-label', label + ' live view');
    return p;
  }
  function wake() {
    invalidateState();
    if (!flight && !pending && !stopped) { clearTimeout(timer); void loop(); }
  }
  const name = (s) => (s === 'desktop' ? 'Desktop' : 'Browser');
  const requestAction = (action, extra = {}) =>
    request('/api/task-live/' + action, {
      method: 'POST',
      timeoutMs: 10000,
      body: JSON.stringify({
        sessionId: currentSession(),
        run: state?.run,
        surface: selected,
        frame: frame?.id,
        ...extra,
      }),
    });
  const q = (root, sel) => root.querySelector(sel);
  const button = (label, action, cls = '') => {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = label;
    el.className = cls;
    el.dataset.act = action;
    return el;
  };
  const marks = new WeakMap();
  let lastClick;
  function positionCursor(img) {
    const el = img.nextElementSibling, p = frame?.cursor;
    if (!el) return;
    const motion = frame?.motion, mark = marks.get(img);
    if (mark && motion && !state?.held && !document.hidden && img.isConnected && img.naturalWidth) {
      const b = img.getBoundingClientRect(), root = img.parentNode.getBoundingClientRect();
      const scale = Math.min(b.width / img.naturalWidth, b.height / img.naturalHeight);
      const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
      if (w > 0 && h > 0) {
        el.hidden = true;
        const click = motion.clicked === true && lastClick !== motion.id;
        mark.show(b.left-root.left+(b.width-w)/2+motion.x*w, b.top-root.top+(b.height-h)/2+motion.y*h, motion.id, [state?.run,selected,motion.space,w,h].join(':'), click);
        if (click) lastClick = motion.id;
        return;
      }
    }
    mark?.clear();
    const located = Number.isFinite(p?.x) && Number.isFinite(p?.y);
    el.hidden = !(frame && selected === 'browser' && !state?.held && !document.hidden && img.naturalWidth);
    // Without coordinates the Prom mark is a parked status badge, not a fabricated click target.
    el.classList.toggle('is-parked', !located); el.title = located ? 'Prom pointer' : 'Prom is watching';
    if (!el.hidden && located) {
      el.style.left = (img.offsetLeft + img.offsetWidth * p.x) + 'px';
      el.style.top = (img.offsetTop + img.offsetHeight * p.y) + 'px';
    }
  }
  function resetFrame() {
    frame = null;
    gesture = null;
    for (const img of page.querySelectorAll('.pm-task-live-image'))
      { img.removeAttribute('src'); positionCursor(img); }
  }
  function stageTo(s) {
    epoch++;
    stage = s;
    if (s === 'chat') {
      if (view.open) view.close();
    } else if (!view.open) view.showModal();
    render();
  }
  function back() {
    stageTo(stage === 'full' ? 'overview' : 'chat');
  }
  view.oncancel = (e) => {
    e.preventDefault();
    back();
  };
  function feed(root, action) {
    // The chat card's picture is a preview only: its Open button is the one way in.
    const btn = action ? button('', action, 'pm-task-live-feed') : document.createElement('div');
    if (action) btn.setAttribute('aria-label', action === 'expand' ? 'Watch full screen' : 'Live screen');
    else btn.className = 'pm-task-live-feed';
    const img = new Image();
    img.className = 'pm-task-live-image';
    img.alt = '';
    if (frame) img.src = frame.image;
    const cursor = document.createElement('span'); cursor.className = 'pm-task-live-cursor'; cursor.hidden = true; cursor.setAttribute('aria-hidden','true');
    cursor.innerHTML = '<svg viewBox="0 0 68 41" fill="none" stroke-linejoin="round" paint-order="stroke fill"><path d="M6 6 L6.9 26 L11.55 21.5 L15.2 29.2 L19.1 27.35 L15.55 19.95 L22.05 19.9 Z"/><text x="26.5" y="31">Prom</text></svg>';
    img.onload = () => positionCursor(img);
    btn.append(img, cursor);
    marks.set(img,mountCuaPointer(btn,stage==='chat'));
    root.append(btn);
  }
  function layout() {
    placeDock();
    const reserve = !dock.hidden && !inline() && questionUp();
    page.classList.toggle('pm-task-live-above-question', !!reserve);
    if (reserve) {
      // The question scrolls inside its own box. Keep room for the whole Live View
      // entry, including in landscape or a keyboard-shortened visual viewport.
      const vv = window.visualViewport, start = vv?.offsetTop || 0;
      const bottom = Math.min(composer.getBoundingClientRect().bottom, start + (vv?.height || innerHeight));
      const cap = Math.max(44, Math.floor(bottom - start - dock.offsetHeight - 24)) + 'px';
      if (page.style.getPropertyValue('--pm-task-live-question-cap') !== cap) page.style.setProperty('--pm-task-live-question-cap', cap);
    } else page.style.removeProperty('--pm-task-live-question-cap');
    if (dock.hidden || dock.parentNode === rail || inline()) return;
    const tops = [
      '#pm-composer:not(.pm-composer-mode-hidden)',
      '#pm-chat-mode-launcher',
      '#pm-main-plan-dock',
      '#pm-background-spawn-dock',
      '#pm-tool-progress-dock',
      '#pm-mobile-queue-stack',
      '#pm-mobile-goal-strip',
    ]
      .map((s) => q(page, s))
      .filter(
        (el) =>
          el &&
          !el.hidden &&
          el.getAttribute('aria-hidden') !== 'true' &&
          el.getBoundingClientRect().height &&
          getComputedStyle(el).visibility !== 'hidden',
      )
      .map((el) => el.getBoundingClientRect().top);
    // A tall question or plan can reach above the visual viewport. Never place
    // the only entry to the viewer off-screen, including with the keyboard up.
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop || 0;
    const bottom = top + (viewport?.height || window.innerHeight);
    const anchor = Math.min(bottom, ...tops);
    const y = Math.max(top + 8, anchor - 8 - dock.offsetHeight);
    dock.style.bottom = Math.max(0, window.innerHeight - y - dock.offsetHeight) + 'px';
  }
  // The chat stream may advertise activity, never a frame or a control grant.
  let hint = '', hintSid = '', hintMessage = '', dismissed = false;
  function activity(sid, evt) {
    if (stopped || sid !== currentSession()) return;
    if (['done','error','final'].includes(evt.type)) {
      hint = hintSid = hintMessage = ''; dismissed = false;
      if (!state) render();
      return;
    }
    if (!['tool_call', 'tool_progress', 'tool_result'].includes(evt.type)) return;
    // Reconnect can deliver a result without the original call. Either is a
    // display hint only; the authenticated state endpoint grants the feed.
    const tool = String(evt.action || evt.name || evt.toolName || '');
    const surface = /^(?:functions\.)?(browser|desktop)_/.exec(tool)?.[1];
    if (!surface) return;
    hint = surface; hintSid = sid;
    if (!state) render();
    if (!flight && !pending) { clearTimeout(timer); void loop(); }
  }
  function render() {
    const waiting = !state && hint && hintSid === currentSession();
    dock.hidden = (!state && !waiting) || stage !== 'chat';
    dock.replaceChildren();
    view.replaceChildren();
    if (dock.hidden) layout();
    if (stage === 'chat' && slot()) {
      // In-stream card: header, preview, then a full-width open action.
      if (!state && !waiting) return;
      const surface = state ? selected : hint;
      const card = document.createElement('div');
      card.className = 'pm-task-live-card is-inline';
      // Tapping the header minimizes the card to just this row, and back.
      const head = state ? button('', folded ? 'unfold' : 'fold') : document.createElement('div');
      head.className = 'pm-task-live-head';
      const icon = document.createElement('span'); icon.className = 'pm-task-live-icon'; icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = surface === 'desktop'
        ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/></svg>';
      const text = document.createElement('div');
      const title = document.createElement('strong'); title.textContent = name(surface);
      const detail = document.createElement('small'); detail.setAttribute('role', 'status');
      detail.textContent = state ? (state.held ? 'You have control' : 'Live preview') : (hintMessage || 'Connecting to live screen…');
      text.append(title, detail); head.append(icon, text); card.append(head);
      if (state) {
        head.setAttribute('aria-expanded', String(!folded));
        head.insertAdjacentHTML('beforeend', '<svg class="pm-task-live-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>');
      }
      if (state && !folded) {
        feed(card);
        card.append(button('Open ' + name(surface).toLowerCase(), 'open', 'pm-task-live-open'));
      }
      dock.append(card);
      layout();
      return;
    }
    if (!state) {
      if (waiting) {
        if (dismissed) { const p = pill(name(hint), 'hint-open'); dock.append(p); }
        else {
          const row = document.createElement('div'); row.className = 'pm-task-live-card';
          const title = button(name(hint), 'hint-open', 'pm-task-live-label');
          const close = button('×','hint-fold','pm-icon-btn'); close.setAttribute('aria-label','Collapse live view');
          const message = document.createElement('small'); message.setAttribute('role','status'); message.style.gridColumn = '1 / -1';
          message.textContent = hintMessage || 'Connecting to live screen…';
          row.append(title,close,message); dock.append(row);
        }
        layout();
      }
      return;
    }
    const label = name(selected);
    if (stage === 'chat') {
      if (folded) {
        dock.append(pill(label, 'unfold'));
      } else {
        const row = document.createElement('div');
        row.className = 'pm-task-live-card';
        const heading = button(label, 'fold', 'pm-task-live-label');
        const detail = document.createElement('small'); detail.textContent = state.held ? 'You have control' : 'Live preview';
        heading.append(detail);
        const open = button('Open', 'open', 'pm-task-live-open');
        const close = button('×', 'fold', 'pm-icon-btn pm-task-live-collapse');
        close.setAttribute('aria-label', 'Collapse live view');
        row.append(heading, open, close);
        feed(row);
        dock.append(row);
      }
      layout();
      return;
    }
    view.dataset.stage = stage;
    const bar = document.createElement('header');
    const exit = button('‹', 'back', 'pm-icon-btn');
    exit.setAttribute('aria-label', 'Back');
    bar.append(exit);
    for (const surface of ['browser', 'desktop']) {
        const tab = button(name(surface), surface);
        tab.disabled = pending;
        tab.setAttribute('aria-pressed', String(selected === surface));
        bar.append(tab);
      }
    view.append(bar);
    feed(
      view,
      stage === 'overview' ? 'expand' : state.held ? 'input' : 'watch',
    );
    const footer = document.createElement('footer');
    const locked = !state.surfaces.includes(selected);
    const reason = locked ? (selected === 'desktop' ? 'This phone is paired, but Desktop Live View is not enabled for it.' : 'No browser tab is attached to this task yet.') : (error || feedError);
    if (reason) {
      const msg = document.createElement('span');
      msg.setAttribute('role', 'status');
      msg.textContent = reason;
      footer.append(msg);
    }
    if (state.held && !locked && stage === 'full') {
      const field = document.createElement('input');
      field.placeholder = 'Type on screen';
      field.setAttribute('aria-label', 'Text to send to screen');
      field.autocomplete = 'off';
      field.onkeydown = (e) => {
        if (e.key === 'Enter' && field.value) {
          const text = field.value;
          field.value = '';
          act('input', { kind: 'text', text });
        }
      };
      footer.append(field);
    }
    const toggle = button(
      pending ? 'One moment…' : state.held ? 'Hand back to Prom' : 'Take over',
      state.held ? 'release' : 'take',
      'pm-task-live-primary',
    );
    toggle.disabled = pending || (!state.held && !frame);
    footer.append(toggle);
    view.append(footer);
  }
  async function act(action, extra = {}) {
    if (pending || !state || (action === 'input' && (!state.held || !frame?.id))) return;
    pending = true;
    epoch++;
    const id = state.run, sid = currentSession();
    const isInput = action === 'input';
    let receiptOnly = false;
    if (!isInput) render();
    try {
      await requestAction(action, extra);
      if (stopped || state?.run !== id) return;
      error = '';
      if (action === 'take') {
        state.held = true;
        resetFrame();
        stageTo('full');
      }
      if (action === 'release') {
        state.held = false;
        resetFrame();
        render();
      }
      // A successful input consumes its receipt, not its visible pixels. Keep the
      // exact image and focused keyboard mounted until a fresh frame is ready.
      if (isInput && frame) {
        frame.id = null;
        q(view, 'footer [role=status]')?.remove();
      }
    } catch (err) {
      if (stopped || sid !== currentSession() || state?.run !== id) return;
      error = err?.body?.error || 'Could not reach Live View. Check your connection.';
      receiptOnly = isInput && err?.body?.code === 'FRAME_CHANGED' && !!frame;
      if (receiptOnly) {
        frame.id = null;
        const footer = q(view,'footer');
        if (footer) { const msg=q(footer,'[role=status]') || document.createElement('span'); msg.setAttribute('role','status'); msg.textContent=error; footer.prepend(msg); }
      } else resetFrame();
    } finally {
      pending = false;
      if (!stopped && state?.run === id && sid === currentSession()) { if (!isInput || (error && !receiptOnly)) render(); wake(); }
    }
  }
  function click(e) {
    const a = e.target.closest('[data-act]')?.dataset.act;
    if (!state && hint && (a === 'hint-open' || a === 'hint-fold')) { dismissed = a === 'hint-fold'; render(); return; }
    if (!a || !state || stateSession !== currentSession()) return;
    if (a === 'back') { back(); wake(); }
    else if (a === 'open') { stageTo('overview'); wake(); }
    else if (a === 'expand') { stageTo('full'); wake(); }
    else if (a === 'fold' || a === 'unfold') {
      folded = a === 'fold';
      saveFold(stateSession, folded ? state.run : null);
      epoch++;
      resetFrame();
      render(); wake();
    } else if (a === 'take' || a === 'release') act(a);
    else if (a === 'browser' || a === 'desktop') {
      if (pending || selected === a) return;
      selected = a; manualSurface = true; error = feedError = '';
      epoch++;
      resetFrame();
      render(); wake();
    } else if (a === 'input' && frame?.id && !window.PointerEvent) {
      const img = q(view, 'img'),
        b = img.getBoundingClientRect();
      if (
        e.clientX >= b.left &&
        e.clientX <= b.right &&
        e.clientY >= b.top &&
        e.clientY <= b.bottom
      )
        act('input', {
          kind: 'click',
          x: (e.clientX - b.left) / b.width,
          y: (e.clientY - b.top) / b.height,
        });
    }
  }
  dock.onclick = view.onclick = click;
  // Direct manipulation is confined to the held feed, never the overview or its controls.
  view.onpointerdown = (e) => {
    const feed = e.target.closest('[data-act=input]');
    if (!e.isPrimary) { gesture = null; return; }
    if (!feed || e.button !== 0 || pending || !frame?.id || !state?.held) return;
    const rect = q(feed, 'img').getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width, y = (e.clientY - rect.top) / rect.height;
    if (![x,y].every(n=>Number.isFinite(n) && n>=0 && n<=1)) return;
    gesture = { pointer:e.pointerId, receipt:frame.id, x,y, startX:e.clientX,startY:e.clientY, rect, moved:false };
    feed.setPointerCapture(e.pointerId);
  };
  view.onpointermove = e => { if (gesture?.pointer === e.pointerId && Math.hypot(e.clientX-gesture.startX,e.clientY-gesture.startY)>8) gesture.moved=true; };
  view.onpointercancel = view.onlostpointercapture = () => { gesture=null; };
  view.onpointerup = e => {
    const g=gesture; gesture=null;
    if (!g || g.pointer!==e.pointerId || g.receipt!==frame?.id || !state?.held || stage!=='full') return;
    const dx=g.startX-e.clientX, dy=g.startY-e.clientY;
    const clamp=n=>Math.max(-1,Math.min(1,n));
    if (Math.hypot(dx,dy)>8) void act('input',{kind:'scroll',x:g.x,y:g.y,dx:clamp(dx/g.rect.width),dy:clamp(dy/g.rect.height)});
    else if (!g.moved) void act('input',{kind:'click',x:g.x,y:g.y});
  };
  function clear() {
    epoch++;
    state = null;
    selected = null;
    manualSurface = false; feedError = '';
    folded = false;
    error = '';
    resetFrame();
    stageTo('chat');
  }
  async function loop() {
    if (stopped || flight) return;
    const started = performance.now();
    if (!page.isConnected) {
      // The chat route owns disposal; a temporarily detached mount is not teardown.
      timer = setTimeout(loop, 500);
      return;
    }
    const sid = currentSession();
    if (state && stateSession !== sid) clear();
    const gen = epoch;
    try {
      if (!document.hidden && !pending && sid) {
        flight = true;
        // Each frame is authorized afresh by the gateway. Avoid a second network trip for each image.
        const refreshState = !state || stateSession !== sid || !frame || performance.now() >= nextStateAt;
        const s = refreshState ? await requestAction('state') : state;
        if (stopped || gen !== epoch || sid !== currentSession()) return;
        if (refreshState) nextStateAt = performance.now() + 1100;
        if (!s.active) {
          saveFold(sid, null);
          if (state) { hint = hintSid = hintMessage = ''; dismissed = false; clear(); }
          if (hint && hintSid === sid) { hintMessage = s.reason === 'desktop_not_enabled' ? 'This phone is paired, but Desktop Live View is not enabled for it.' : 'No live screen attached to this turn yet.'; render(); }
          return;
        }
        const changed = s.run !== state?.run;
        const old = state;
        state = s;
        stateSession = sid;
        if (changed) {
          stage = 'chat';
          if (view.open) view.close();
          folded = (hintSid === sid && dismissed) || wasFolded(sid, s.run);
          hintMessage = '';
          manualSurface = false; error = feedError = '';
          selected = s.surface;
          resetFrame();
        } else if (!manualSurface && old?.surface !== s.surface && !s.held) {
          if (selected !== s.surface) {
            selected = s.surface;
            resetFrame();
          }
        }
        if (
          changed ||
          old?.held !== s.held ||
          old?.surface !== s.surface ||
          old?.surfaces.length !== s.surfaces.length
        )
          render();
        if (!s.surfaces.includes(selected)) { if (frame) { resetFrame(); render(); } return; }
        if ((folded && stage === 'chat') || gesture) return;
        const previous = frame;
        const image = await requestAction('frame', {
          reuseImage: !!previous?.image && !!previous.id,
          expanded: stage !== 'chat',
        });
        if (
          stopped ||
          gen !== epoch ||
          sid !== currentSession() ||
          document.hidden
        )
          return;
        if (image.unchanged === true && previous?.id && previous === frame) image.image = previous.image;
        if (!/^data:image\/jpeg;base64,/.test(image.image)) throw Error();
        if (frame?.image !== image.image) {
          const next = new Image(); next.src = image.image; await next.decode();
          if (stopped || gen !== epoch || sid !== currentSession() || document.hidden) return;
        }
        frame = image;
        if (feedError) { feedError = ''; render(); }
        for (const im of page.querySelectorAll('.pm-task-live-image'))
          { if (im.getAttribute('src') !== image.image) im.src = image.image; positionCursor(im); }
        const take = q(view, '[data-act=take]');
        if (take) take.disabled = false;
      }
    } catch (err) {
      if (!stopped && gen === epoch && sid === currentSession()) {
        if (state && (err?.status === 401 || err?.status === 403)) { hint = hintSid = hintMessage = ''; dismissed = false; clear(); return; }
        invalidateState(); resetFrame();
        if (!state && hint && sid === hintSid) {
          hintMessage = err?.status === 403 ? 'Open this chat on the paired phone that started the task, using its gateway’s HTTPS address.' : 'Live screen unavailable. Reconnecting…';
          render();
        }
        if (state && !document.hidden) {
          feedError = err?.body?.error || 'Waiting for the screen to reconnect…';
          render();
          const btn = q(view, '[data-act=take]');
          if (btn) btn.disabled = true;
        }
      }
    } finally {
      flight = false;
      if (!stopped)
        timer = setTimeout(
          loop,
          document.hidden ? 4000 : gen !== epoch && !pending ? 0 : feedError ? 1100 :
            !state && !hint && !window.__pmChat?.activeRuns?.[sid]?.busy ? 15000 :
            state && !(folded && stage === 'chat') && state.surfaces.includes(selected)
              ? Math.max(45, (selected === 'desktop' ? 360 : stage === 'chat' ? 275 : 190) - (performance.now() - started)) : 1800,
        );
    }
  }
  function visibility() {
    invalidateState(); epoch++;
    resetFrame();
    if (!document.hidden && !flight) {
      clearTimeout(timer);
      loop();
    }
  }
  const ro = new ResizeObserver(layout);
  for (const sel of [
    '#pm-composer',
    '#pm-chat-mode-launcher',
    '#pm-tool-progress-dock',
    '#pm-main-plan-dock',
    '#pm-background-spawn-dock',
  ]) {
    const el = q(page, sel);
    if (el) ro.observe(el);
  }
  const siblingChanges = new MutationObserver(layout);
  if (composer) siblingChanges.observe(composer, {attributes:true, attributeFilter:['class']});
  if (question) siblingChanges.observe(question, {attributes:true, attributeFilter:['hidden']});
  if (rail) for (const child of rail.children) siblingChanges.observe(child, {attributes:true, attributeFilter:['hidden','class','data-expanded']});
  // The slot comes and goes with the live turn, and a thread switch mounts a
  // new #pm-chat-thread. Re-home the card (and re-render its layout) when it does.
  let threadWatched = null, wasInline = false;
  const rehome = () => {
    const thread = page.querySelector('#pm-chat-thread');
    if (thread && thread !== threadWatched) { threadWatched = thread; threadChanges.observe(thread, {childList:true}); }
    const nowInline = !!slot();
    if (nowInline !== wasInline) { wasInline = nowInline; render(); }
    else if (nowInline && !dock.hidden && dock.parentNode !== slot()) placeDock();
  };
  const threadChanges = new MutationObserver(rehome);
  const chatBody = page.querySelector('#pm-chat-body');
  if (chatBody) threadChanges.observe(chatBody, {childList:true});
  rehome();
  function dispose() {
    stopped = true;
    siblingChanges.disconnect(); threadChanges.disconnect(); page.classList.remove('pm-task-live-shared');
    clearTimeout(timer);
    ro.disconnect();
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('online', wake);
    window.removeEventListener('pageshow', wake);
    window.visualViewport?.removeEventListener('scroll', layout);
    window.visualViewport?.removeEventListener('resize', layout);
    page.classList.remove('pm-task-live-above-question'); page.style.removeProperty('--pm-task-live-question-cap');
    dock.remove();
    view.remove();
  }
  document.addEventListener('visibilitychange', visibility);
  window.visualViewport?.addEventListener('resize', layout);
  window.visualViewport?.addEventListener('scroll', layout);
  window.addEventListener('online', wake);
  window.addEventListener('pageshow', wake);
  timer = setTimeout(loop, 0);
  dispose.reconnect = wake;
  dispose.activity = activity;
  return dispose;
}
