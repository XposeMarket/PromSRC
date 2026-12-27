import { createDesktopSourcesRenderers, resizeSources } from '../components/desktop-sources-renderers.js';
import { createSourcePanelData } from '../components/source-panel-data.js';
import { createSourceGitWorkspace } from '../components/source-git-workspace.js';
import { I } from '../components/desktop-sources-icons.js';
import { buildSourcePanelEnvironmentState } from '../source-panel-environment.mjs';
import { SOURCE_PANEL_SURFACE, sourcePanelResourceBelongsToContext } from '../source-panel-context.js';
import { escHtml as E } from '../utils.js';
import { renderProjectRailCard } from '../components/project-rail-card.js';

const tabs = ['Overview', 'Timeline', 'Files', 'Git'];
const action = (name, ...args) => `data-src-action="${name}" data-src-args="${E(JSON.stringify(args))}"`;
const button = (name, icon, label) => `<button type="button" class="ibtn" ${action(name)} aria-label="${label}">${I(icon)}</button>`;
const httpUrl = s => /^https?:\/\//i.test(s || '') ? s : '';
const section = (label, text) => `<section class="sec"><div class="sh"><h3>${E(label)}</h3></div>${text}</section>`;
const openUrl = url => { if (httpUrl(url)) window.open(url, '_blank', 'noopener,noreferrer'); };
const instances = new WeakMap();

export function openMobileSourcesPanel(dialog, { sid, request, session, openRun, openFile, navigate, report, onClose }) {
  if (dialog.open) return;
  if (!document.querySelector('link[data-sources-style]')) {
    const link = document.createElement('link'); link.rel = 'stylesheet'; link.dataset.sourcesStyle = '';
    const url = new URL('../styles/mobile-sources-panel.css', import.meta.url);
    if (url.pathname.includes('/build/')) url.pathname = '/static/styles/mobile-sources-panel.css';
    link.href = url.href; document.head.append(link);
  }
  const instance = {}; instances.set(dialog, instance);
  const active = () => dialog.isConnected && dialog.open && instances.get(dialog) === instance;
  const state = { activeSessionId: sid, surface: SOURCE_PANEL_SURFACE.MAIN_CHAT, scope: 'thread', query: '', diffRequestToken: 0 };
  let resources = [], records = new Map(), runState = 'loading', tab = 'overview', epoch = 0, loading = true, failure = '', remote;
  let projectNotes = null, projectNotesPath = '';
  // Same project card as the desktop rail. No menu: folder and Instructions open the project settings sheet.
  const projectCard = () => state.project?.id ? renderProjectRailCard(state.project, { notes: projectNotes, menu: false }) : '';
  function projectAction(kind) {
    const project = state.project;
    if (!project?.id) return;
    if (kind === 'notes') { if (projectNotesPath) file(projectNotesPath, 'CONTEXT.md'); else detail('Notes', projectNotes || 'No notes yet.'); return; }
    if (typeof window.__pmOpenProjectSettings !== 'function') { report('Project settings are unavailable here.', 'error'); return; }
    dialog.close(); window.__pmOpenProjectSettings(project);
  }
  const base = `sessionId=${encodeURIComponent(sid)}`;
  const getSession = () => session() || {};
  const data = createSourcePanelData({ sourcePanelState: state, getChatSessionById: getSession, sourceRecordsForThread: () => records,
    isAssistantLikeMessage: m => m?.role === 'assistant' || m?.role === 'ai', normalizeFileChangesPayload: p => Array.isArray(p?.files) ? p : null });
  const rows = xs => xs.filter(x => data.sourcePanelMatchesItem(x));
  function remoteMarkup(root) {
    if (!remote || remote.root !== root) return '';
    const list = (label, items, empty) => section(label, items?.length ? items.slice(0, 5).map(i => `<button class="r" type="button" ${action('url', i.url)}><span class="lbl trunc">${E(i.title || i.name)}</span><span class="val">${E(i.conclusion || i.state || i.status)}</span></button>`).join('') : `<div class="empty">${E(empty)}</div>`);
    return remote.error ? section('Remote review', `<div class="empty">${E(remote.error)}</div>`) : list('Pull requests', remote.prs, 'No open pull requests.') + list('Checks', remote.checks, 'No checks reported.');
  }
  const renderers = createDesktopSourcesRenderers({ ...data, sourcePanelState: state, SOURCE_PANEL_SURFACE, sourcePanelActiveSessionId: () => sid,
    getChatSessionById: getSession, sourcePanelWorkspaceRoot: () => state.codingContext?.root, runListState: () => runState,
    sourcePanelRemoteReviewMarkup: remoteMarkup, actionAttr: action, tabAttr: k => action('tab', k), browserAttr: id => action('browser', id) });
  const api = (path, opts = {}) => request(path, opts.body && typeof opts.body !== 'string' ? { ...opts, body: JSON.stringify(opts.body) } : opts);
  const file = (path, name, kind = 'file') => { dialog.close(); openFile(path, name || path.split(/[\\/]/).pop(), kind); };
  const git = createSourceGitWorkspace({ ...data, sourcePanelState: state, host: dialog, isActive: active, api, escHtml: E, canvasPresentFile: file,
    showToast: (title, msg, kind) => report(`${title}: ${msg}`, kind), loadSourcePanelGit: () => refresh(), loadSourcePanelRemoteData: () => refresh(),
    loadCodingDiffRenderer: () => import('../features/chat/optional/chat-detail-runtime.js').then(m => m.loadCodingDiffRenderer()) });
  dialog.dataset.sessionId = sid;
  dialog.innerHTML = `<header><strong>Sources</strong><div>${button('filter','search','Filter sources')}${button('refreshSourcePanel','refresh','Refresh sources')}${button('close','x','Close sources')}</div></header>
    <nav id="source-panel-tabs" aria-label="Source categories">${tabs.map(t => `<button type="button" ${action('tab', t.toLowerCase())}>${t}<span></span></button>`).join('')}</nav>
    <input type="search" placeholder="Filter sources" aria-label="Filter sources" hidden><section id="source-panel-body"></section>`;
  const body = dialog.querySelector('#source-panel-body'), search = dialog.querySelector('input');
  function render() {
    if (!active()) return;
    const items = rows(resources.map(data.sourcePanelResourceItem));
    const env = buildSourcePanelEnvironmentState({ context: state.codingContext, loaded: state.gitLoaded, loading: state.gitLoading, error: state.gitError, remoteData: remote });
    const model = renderers.panelModel({ recent: items.filter(i => i.bucket !== 'outputs').sort((a,b) => b.updatedAt-a.updatedAt),
      inputs: items.filter(i => i.bucket === 'inputs'), outputs: items.filter(i => i.bucket === 'outputs'), edits: rows(data.sourcePanelEditItems(sid)),
      workspaceFiles: rows(data.sourcePanelWorkspaceFiles()), processes: data.sourcePanelProcessItems(sid), browserItems: [],
      environment: [env.changesValue, env.localValue, env.branchValue, '', env.remoteValue].map((value,i) => ({ value, label: i === 2 ? env.branchLabel : '' })) });
    const expanded = new Set([...body.querySelectorAll('details[open]')].map(d => d.dataset.run || d.className));
    const scope = `<div class="scope"><span>Scope</span><div class="seg" role="group" aria-label="Source scope">${['thread','project'].map(k => `<button type="button" class="${k === state.scope ? 'on' : ''}" aria-pressed="${k === state.scope}" ${action('scope',k)}>${k === 'thread' ? 'Thread' : 'Project'}</button>`).join('')}</div></div>`;
    for (const [i,b] of [...dialog.querySelectorAll('nav button')].entries()) {
      const k = tabs[i].toLowerCase(); b.classList.toggle('is-active', k === tab); b.setAttribute('aria-pressed', String(k === tab)); b.lastElementChild.textContent = model.counts[k] == null ? '' : ' ' + model.counts[k];
    }
    body.innerHTML = (loading ? '<div class="empty" role="status">Loading sources…</div>' : failure ? `<div class="empty" role="status">${E(failure)}</div>` : '') +
      ({ overview: () => projectCard() + scope + renderers.renderSourcePanelOverview(model), timeline: () => renderers.renderSourcePanelTimeline(model), files: () => renderers.renderSourcePanelFiles(model), git: () => renderers.renderReferenceGit(model) })[tab]();
    for (const d of body.querySelectorAll('details')) if (expanded.has(d.dataset.run || d.className)) d.open = true;
  }
  async function refresh() {
    if (!active()) return;
    const token = ++epoch, valid = () => token === epoch && active();
    const scope = state.scope, projectId = getSession().projectId; let sessionRoot = '';
    loading = true; failure = ''; state.gitLoading = true; render();
    const failures = [];
    const load = async (label, path, apply, onFailure) => {
      try { const value = await api(path); if (valid()) apply(value); }
      catch (e) { if (valid()) { failures.push(label); onFailure?.(e); } }
    };
    await Promise.all([
      load('Sources', `/api/sessions/${encodeURIComponent(sid)}/resources?limit=100`, d => { resources = data.withAutomatedReplySources(sid, (d.resources || []).filter(r => r && sourcePanelResourceBelongsToContext(r, { surface: state.surface, sessionId: sid }))); }),
      load('Child runs', `/api/background?${base}`, d => { records = new Map((d.statuses || []).filter(r => r?.id && r.spawnerSessionId === sid).map(r => [r.id, { ...r, status: r.state, task: r.promptPreview, updatedAt: r.completedAt || r.startedAt, reasoningEffort: r.reasoningEffort || r.executor_reasoning_effort }])); runState = 'ready'; }, () => { runState = 'unavailable'; }),
      load('Processes', `/api/processes?limit=100&${base}`, d => { state.processRuns = d.runs || []; }),
      load('Session workspace', `/api/coding/session?${base}`, d => { sessionRoot = d.session?.root || ''; }),
      projectId && load('Project', `/api/projects/${encodeURIComponent(projectId)}`, d => { state.project = d; }),
      projectId && load('Project notes', `/api/projects/${encodeURIComponent(projectId)}/context`, d => { projectNotes = String(d?.content || ''); projectNotesPath = String(d?.path || ''); }),
    ]);
    if (!valid()) return;
    loading = false; failure = failures.length ? `${failures.join(', ')} unavailable. Refresh to retry.` : ''; render();
    const paths = [...new Set([...data.sourcePanelEditItems(sid).map(i => i.path), ...resources.map(data.chatResourceFilePath)].filter(Boolean))];
    const params = new URLSearchParams({ sessionId: sid, scope });
    const workspaceRoot = state.project?.workspacePath || state.project?.root || state.project?.rootPath || sessionRoot;
    if (workspaceRoot) params.set('root', workspaceRoot);
    if (paths.length) params.set('paths', paths.map(encodeURIComponent).join('|'));
    await load('Workspace', `/api/coding/context?${params}`, d => { state.codingContext = d; state.gitError = ''; }, e => { state.gitError = e.message || 'Workspace unavailable.'; state.codingContext = null; });
    if (!valid()) return;
    state.gitLoaded = true; state.gitLoading = false; remote = null; render();
    const root = data.sourcePanelRemoteRoot();
    if (root?.repository?.provider !== 'GitHub' || !root.repository.remoteUrl) return;
    const q = new URLSearchParams({ sessionId: sid, root: root.root }), result = {root: root.root};
    await Promise.all(['prs','checks'].map(k => load(k, `/api/coding/${k}?${q}${k === 'checks' ? '&ref=' + encodeURIComponent(root.repository.branch || '') : ''}`, d => { result[k] = d[k]; if (d.error || d.connected === false) result.error = d.error || 'GitHub is not connected.'; }, () => { result.error = 'Remote review unavailable. Refresh to retry.'; })));
    if (valid()) { remote = result; render(); }
  }
  function detail(title, text) {
    dialog.querySelector('.pm-source-detail')?.remove();
    const el = document.createElement('section'); el.className = 'pm-source-detail';
    el.innerHTML = `<button type="button" class="more" ${action('back')}>‹ Sources</button><h3>${E(title)}</h3><pre></pre>`; el.lastElementChild.textContent = text; dialog.append(el); el.querySelector('button').focus(); return el.lastElementChild;
  }
  function openItem(key) {
    const resource = resources.find(r => data.sourcePanelResourceItem(r).key === key);
    if (resource) {
      const url = data.chatResourceUrl(resource), path = data.chatResourceFilePath(resource);
      if (url) openUrl(url); else if (path) file(path, data.chatResourceTitle(resource), resource.kind); else detail(data.chatResourceTitle(resource), data.chatResourceLocatorLabel(resource) || data.sourcePanelResourceMeta(resource)); return;
    }
    const item = [...data.sourcePanelEditItems(sid), ...data.sourcePanelWorkspaceFiles()].find(i => i.key === key);
    if (item) { git.openCodingWorkspace(item.root, item); return; }
    for (const { repository: repo } of state.codingContext?.roots || []) {
      const c = repo?.commits?.find(c => 'git:commit:' + (c.hash || c.shortHash || c.message) === key);
      if (c) { if (httpUrl(repo.htmlUrl) && c.hash) openUrl(`${repo.htmlUrl}/commit/${encodeURIComponent(c.hash)}`); else detail(c.message, [c.hash, c.author, c.date].filter(Boolean).join('\n')); return; }
    }
  }
  const select = k => { if (tabs.some(t => t.toLowerCase() === k)) { tab = k; resizeSources(body, render); body.scrollTop = 0; } };
  const actions = { close: () => dialog.close(), back: () => dialog.querySelector('.pm-source-detail')?.remove(), tab: select, url: openUrl,
    filter: () => { search.hidden = !search.hidden; if (search.hidden) { search.value = state.query = ''; render(); } else search.focus(); },
    scope: k => { if (k !== state.scope) { state.scope = k; state.codingContext = remote = null; refresh(); } },
    refreshSourcePanel: refresh, setDockTimelineFilter: k => { state.timelineFilter = k; render(); }, openSourcePanelItem: openItem,
    openCodingWorkspace: root => git.openCodingWorkspace(root), openSourceRunInTimeline: id => { state.timelineFilter = 'Agents'; select('timeline'); const el = body.querySelector(`details[data-run="${CSS.escape(id)}"]`); if (el) { el.open = true; el.scrollIntoView({block:'nearest'}); } },
    openSourcePanelWork: (type, id) => { if (type === 'background') { if (openRun(id)) dialog.close(); else { const r = records.get(id); detail(r?.agentName || 'Child run', [r?.task,r?.result,r?.error].filter(Boolean).join('\n\n')); } } else { dialog.close(); navigate(`#mobile/${type === 'proposal' ? 'proposals' : 'tasks'}/${encodeURIComponent(id)}`); } },
    openSourcePanelProcess: async id => { const pre = detail('Process output', 'Loading…'); try { const d = await api(`/api/processes/${encodeURIComponent(id)}/log?maxChars=24000`); pre.textContent = d.combined || d.stdout || d.stderr || 'No output recorded.'; } catch (e) { pre.textContent = e.message; } },
  };
  dialog.onclick = e => { if (e.target === dialog) { const b = dialog.getBoundingClientRect(); if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) dialog.close(); return; } const pc = e.target.closest('[data-project-card-action]'); if (pc) { projectAction(pc.dataset.projectCardAction); return; } const b = e.target.closest('[data-src-action]'); if (b && Object.hasOwn(actions, b.dataset.srcAction)) actions[b.dataset.srcAction](...JSON.parse(b.dataset.srcArgs)); };
  search.oninput = () => { state.query = search.value; render(); };
  dialog.addEventListener('sources-changed', refresh);
  dialog.onclose = () => { ++epoch; dialog.removeEventListener('sources-changed', refresh); dialog.replaceChildren(); dialog.onclick = dialog.onclose = null; onClose?.(); };
  dialog.showModal(); refresh();
}
