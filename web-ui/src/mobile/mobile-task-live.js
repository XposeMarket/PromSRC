// The phone never synthesizes a task, a screen, or an ownership acknowledgement.
import {mountCuaPointer} from '../components/cua-pointer.js';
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
  const marks=new WeakMap();
  let lastPaintedId; // Shared across preview, fullscreen and remounts; a repaint is not a click.
  function paintMotion(img) {
    const m=marks.get(img), p=frame?.motion;
    if(!m)return;
    if(!p||state?.held||document.hidden||!img.naturalWidth||!img.isConnected){m.clear();return;}
    const b=img.getBoundingClientRect(),root=img.parentNode.getBoundingClientRect();
    const scale=Math.min(b.width/img.naturalWidth,b.height/img.naturalHeight),w=img.naturalWidth*scale,h=img.naturalHeight*scale;
    m.show(b.left-root.left+(b.width-w)/2+p.x*w,b.top-root.top+(b.height-h)/2+p.y*h,p.id,[state?.run,selected,p.space,w,h].join(':'),p.clicked===true && lastPaintedId!==p.id);
    lastPaintedId=p.id;
  }
  function resetFrame() {
    frame = null;
    for (const img of page.querySelectorAll('.pm-task-live-image'))
      { img.removeAttribute('src'); marks.get(img)?.clear(); }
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
    const btn = button('', action, 'pm-task-live-feed');
    btn.setAttribute(
      'aria-label',
      action === 'open'
        ? 'Open live view'
        : action === 'expand'
          ? 'Watch full screen'
          : 'Live screen',
    );
    const img = new Image();
    img.className = 'pm-task-live-image';
    img.alt = '';
    if (frame) img.src = frame.image;
    btn.append(img);
    btn.style.position='relative';
    marks.set(img,mountCuaPointer(btn,stage==='chat'));
    img.onload=()=>paintMotion(img);
    root.append(btn);
  }
  function layout() {
    if (dock.hidden) return;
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
    if (tops.length)
      dock.style.bottom =
        Math.max(8, window.innerHeight - Math.min(...tops) + 8) + 'px';
  }
  function render() {
    dock.hidden = !state || stage !== 'chat';
    dock.replaceChildren();
    view.replaceChildren();
    if (!state) return;
    const label = name(selected);
    if (stage === 'chat') {
      if (folded) {
        const p = button(label, 'unfold', 'pm-main-plan-pill');
        p.prepend(document.createElement('i'));
        dock.append(p);
      } else {
        const row = document.createElement('div');
        row.className = 'pm-task-live-card';
        const heading = button(label, 'open', 'pm-task-live-label');
        const close = button('×', 'fold', 'pm-icon-btn');
        close.setAttribute('aria-label', 'Collapse live view');
        row.append(heading, close);
        feed(row, 'open');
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
    if (stage === 'overview')
      for (const surface of ['browser', 'desktop']) {
        const tab = button(name(surface), surface);
        tab.disabled = !state.surfaces.includes(surface) || state.held;
        tab.setAttribute('aria-pressed', String(selected === surface));
        bar.append(tab);
      }
    view.append(bar);
    feed(
      view,
      stage === 'overview' ? 'expand' : state.held ? 'input' : 'watch',
    );
    const footer = document.createElement('footer');
    if (error) {
      const msg = document.createElement('span');
      msg.setAttribute('role', 'status');
      msg.textContent = error;
      footer.append(msg);
    }
    if (state.held && stage === 'full') {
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
      state.held ? 'Hand back to Prom' : 'Take over',
      state.held ? 'release' : 'take',
      'pm-task-live-primary',
    );
    toggle.disabled = pending || (!state.held && !frame);
    footer.append(toggle);
    view.append(footer);
  }
  async function act(action, extra = {}) {
    if (pending || !state) return;
    pending = true;
    epoch++;
    const id = state.run;
    try {
      await requestAction(action, extra);
      if (stopped || state?.run !== id) return;
      error = '';
      if (action === 'take') {
        state.held = true;
        stageTo('full');
      }
      if (action === 'release') {
        state.held = false;
        resetFrame();
        render();
      }
      if (action === 'input') resetFrame();
    } catch {
      error =
        action === 'take'
          ? 'Action in progress. Try again.'
          : 'Screen changed. Try again.';
      resetFrame();
    } finally {
      pending = false;
      if (!stopped && state?.run === id) render();
    }
  }
  function click(e) {
    const a = e.target.closest('[data-act]')?.dataset.act;
    if (!a || !state) return;
    if (a === 'back') back();
    else if (a === 'open') stageTo('overview');
    else if (a === 'expand') stageTo('full');
    else if (a === 'fold' || a === 'unfold') {
      folded = a === 'fold';
      epoch++;
      resetFrame();
      render();
    } else if (a === 'take' || a === 'release') act(a);
    else if (a === 'browser' || a === 'desktop') {
      selected = a;
      epoch++;
      resetFrame();
      render();
    } else if (a === 'input' && frame) {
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
  function clear() {
    epoch++;
    state = null;
    selected = null;
    folded = false;
    error = '';
    resetFrame();
    stageTo('chat');
  }
  async function loop() {
    if (stopped) return;
    if (!page.isConnected) {
      dispose();
      return;
    }
    const sid = currentSession(),
      gen = epoch;
    try {
      if (!document.hidden && !pending && sid) {
        flight = true;
        const s = await requestAction('state');
        if (stopped || gen !== epoch || sid !== currentSession()) return;
        if (!s.active) {
          if (state) clear();
          return;
        }
        const changed = s.run !== state?.run;
        const old = state;
        state = s;
        if (changed) {
          stage = 'chat';
          if (view.open) view.close();
          folded = false;
          selected = s.surface;
          resetFrame();
        } else if (
          stage === 'chat' ||
          (old?.surface !== s.surface && !s.held)
        ) {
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
        if (folded && stage === 'chat') return;
        const image = await requestAction('frame', {
          expanded: stage !== 'chat',
        });
        if (
          stopped ||
          gen !== epoch ||
          sid !== currentSession() ||
          document.hidden
        )
          return;
        if (!/^data:image\/jpeg;base64,/.test(image.image)) throw Error();
        frame = image;
        for (const im of page.querySelectorAll('.pm-task-live-image'))
          { if(im.getAttribute('src')!==image.image) im.src=image.image; else paintMotion(im); }
        const take = q(view, '[data-act=take]');
        if (take) take.disabled = false;
      }
    } catch {
      if (!stopped && gen === epoch) {
        resetFrame();
        if (state && !document.hidden) {
          const btn = q(view, '[data-act=take]');
          if (btn) btn.disabled = true;
        }
      }
    } finally {
      flight = false;
      if (!stopped)
        timer = setTimeout(
          loop,
          document.hidden ? 4000 : state && !folded ? 750 : 2200,
        );
    }
  }
  function visibility() {
    epoch++;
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
  function dispose() {
    stopped = true;
    clearTimeout(timer);
    ro.disconnect();
    document.removeEventListener('visibilitychange', visibility);
    window.visualViewport?.removeEventListener('resize', layout);
    dock.remove();
    view.remove();
  }
  document.addEventListener('visibilitychange', visibility);
  window.visualViewport?.addEventListener('resize', layout);
  timer = setTimeout(loop, 500);
  return dispose;
}
