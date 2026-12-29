/**
 * Canonical model-facing desktop wrapper contract.
 *
 * Prometheus keeps granular desktop_* handlers for compatibility, macros, and
 * internal dispatch, but models should see only the five wrappers defined here.
 * Keep schemas, wrapper normalization, and public-name discovery in this file
 * so the main gateway, Reactor, voice adapters, and tests cannot drift.
 */

export const DESKTOP_WRAPPER_TOOL_NAMES = [
  'desktop_screen',
  'desktop_apps',
  'desktop_window',
  'desktop_input',
  'desktop_background',
] as const;

export type DesktopWrapperToolName = typeof DESKTOP_WRAPPER_TOOL_NAMES[number];

export const DESKTOP_WRAPPER_TOOL_NAME_SET = new Set<string>(DESKTOP_WRAPPER_TOOL_NAMES);

export const DESKTOP_WRAPPER_ACTION_MAP: Record<DesktopWrapperToolName, Record<string, string>> = {
  desktop_screen: {
    doctor: 'desktop_doctor',
    screenshot: 'desktop_screenshot',
    region_screenshot: 'desktop_screenshot',
    window_screenshot: 'desktop_window_screenshot',
    monitors: 'desktop_get_monitors',
    get_monitors: 'desktop_get_monitors',
    wait_for_change: 'desktop_wait_for_change',
    diff_screenshot: 'desktop_diff_screenshot',
    diff: 'desktop_diff_screenshot',
    pixel_watch: 'desktop_pixel_watch',
  },
  desktop_apps: {
    list_apps: 'desktop_list_apps',
    list_windows: 'desktop_list_windows',
    list_installed_apps: 'desktop_list_installed_apps',
    find_installed_app: 'desktop_find_installed_app',
    launch_app: 'desktop_launch_app',
    launch: 'desktop_launch_app',
    close_app: 'desktop_close_app',
    close: 'desktop_close_app',
    process_list: 'desktop_get_process_list',
    get_process_list: 'desktop_get_process_list',
  },
  desktop_window: {
    find: 'desktop_find_window',
    focus: 'desktop_focus_window',
    control: 'desktop_window_control',
    state: 'desktop_get_window_state',
    screenshot: 'desktop_window_screenshot',
    region_screenshot: 'desktop_window_screenshot',
    text: 'desktop_get_window_text',
    accessibility_tree: 'desktop_get_accessibility_tree',
    accessibility: 'desktop_get_accessibility_tree',
    accessibility_state: 'desktop_get_accessibility_state',
    invoke: 'desktop_accessibility_action',
    set_value: 'desktop_accessibility_action',
    select: 'desktop_accessibility_action',
    toggle: 'desktop_accessibility_action',
    expand: 'desktop_accessibility_action',
    collapse: 'desktop_accessibility_action',
    focus_element: 'desktop_accessibility_action',
    secondary_action: 'desktop_accessibility_action',
    find_and_act: 'desktop_accessibility_action',
    locate_text: 'desktop_locate_text',
    click_text: 'desktop_click_text',
    click: 'desktop_window_click',
    type: 'desktop_window_type',
    key: 'desktop_window_press_key',
    press_key: 'desktop_window_press_key',
    scroll: 'desktop_window_scroll',
    drag: 'desktop_window_drag',
  },
  desktop_input: {
    click: 'desktop_click',
    drag: 'desktop_drag',
    scroll: 'desktop_scroll',
    type: 'desktop_type',
    type_raw: 'desktop_type_raw',
    key: 'desktop_press_key',
    press_key: 'desktop_press_key',
    wait: 'desktop_wait',
    clipboard_get: 'desktop_get_clipboard',
    get_clipboard: 'desktop_get_clipboard',
    clipboard_set: 'desktop_set_clipboard',
    set_clipboard: 'desktop_set_clipboard',
  },
  desktop_background: {
    status: 'desktop_background_status',
    prepare_sandbox: 'desktop_background_prepare_sandbox',
    command: 'desktop_background_command',
  },
};

export interface NormalizedDesktopWrapperCall {
  name: string;
  args: Record<string, any>;
  error?: string;
}

function normalizeModifier(args: Record<string, any>): void {
  const modifier = String(args.modifier || '').trim().toLowerCase();
  if (modifier === 'shift' || modifier === 'ctrl' || modifier === 'alt') args.modifier = modifier;
  else delete args.modifier;
}

/** Convert one model-facing wrapper call to a granular compatibility handler. */
export function normalizeDesktopWrapperTool(
  name: string,
  rawArgs: any,
): NormalizedDesktopWrapperCall | null {
  if (!DESKTOP_WRAPPER_TOOL_NAME_SET.has(name)) return null;
  const wrapperName = name as DesktopWrapperToolName;
  const args: Record<string, any> = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
    ? { ...rawArgs }
    : {};
  const action = String(args.action || '').trim().toLowerCase();
  if (!action) return { name, args, error: `${name} requires action` };
  delete args.action;

  if (wrapperName === 'desktop_window' && action === 'sequence') {
    const error = validateSequence(args);
    return { name: 'desktop_window_sequence', args, ...(error ? { error } : {}) };
  }
  const mappedName = DESKTOP_WRAPPER_ACTION_MAP[wrapperName][action];
  if (!mappedName) return { name, args: rawArgs || {}, error: `Unsupported ${name} action "${action}".` };
  // Strict-schema clients can fill every optional array with tiny placeholder
  // coordinates. For an ordinary screenshot, a degenerate or 1x1 region means
  // "not supplied", not an intentional crop. Explicit region_screenshot keeps
  // its exact caller-provided region and validates it below.
  if (Array.isArray(args.region) && args.region.length === 4) {
    const region = args.region.map(Number);
    const width = region[2] - region[0];
    const height = region[3] - region[1];
    if (region.every(Number.isFinite) && (width <= 1 || height <= 1) && action !== 'region_screenshot') {
      delete args.region;
    }
  }
  if (action === 'region_screenshot' && (!Array.isArray(args.region) || args.region.length !== 4 || !args.region.every((value: any) => Number.isFinite(Number(value))))) {
    return { name, args, error: `${name}(action="region_screenshot") requires region=[x1,y1,x2,y2].` };
  }
  if ((action === 'locate_text' || action === 'click_text') && (!String(args.screenshot_id || '').trim() || !String(args.query || '').trim())) {
    return { name, args, error: `${name}(action="${action}") requires screenshot_id from a fresh exact-window crop and query.` };
  }
  // OCR follows desktop/ocr-policy.ts: skipped for vision models (fast path),
  // kept for text-only models. Only an explicit ocr:true forces it; strict
  // clients' placeholder skip_ocr values are dropped.
  if (mappedName === 'desktop_screenshot' || mappedName === 'desktop_window_screenshot' || mappedName === 'desktop_focus_window') {
    const wantsOcr = args.ocr === true;
    delete args.ocr;
    delete args.skip_ocr;
    delete args.skipOcr;
    if (wantsOcr) args.skip_ocr = false;
  }
  // Strict-schema clients routinely populate verify:"auto" even when the
  // model did not request verification. Keep ordinary wrapper pointer actions
  // on the fast path; strict remains an explicit opt-in contract.
  // Background window actions keep verify:auto: their cheap exact-window hash
  // check is what detects apps that silently ignore posted input.
  const backgroundWindowAction = mappedName.startsWith('desktop_window_') && String(args.dispatch || 'background').toLowerCase() !== 'foreground';
  if (!backgroundWindowAction && ['desktop_window_click', 'desktop_click', 'desktop_window_scroll', 'desktop_scroll', 'desktop_window_drag', 'desktop_drag'].includes(mappedName)
    && String(args.verify || '').toLowerCase() === 'auto') {
    args.verify = 'off';
  }

  if (wrapperName === 'desktop_window') {
    if (args.title != null && args.name == null) args.name = args.title;
    if (args.name != null && args.title == null) args.title = args.name;
    if (args.window_handle != null && args.handle == null) args.handle = args.window_handle;
    if (args.handle != null && args.window_handle == null) args.window_handle = args.handle;
    if (args.window_id != null && args.handle == null) {
      const match = String(args.window_id || '').trim().match(/^win_(\d+)$/i);
      if (match) args.handle = Number(match[1]);
    }
    normalizeModifier(args);
    if (mappedName === 'desktop_window_control') {
      if (args.control_action != null && args.action == null) args.action = args.control_action;
      delete args.control_action;
    }
    if ((mappedName === 'desktop_get_window_text' || mappedName === 'desktop_get_accessibility_tree') && args.name != null && args.window_name == null) {
      args.window_name = args.name;
    }
    if (mappedName === 'desktop_accessibility_action') {
      if (action === 'find_and_act') args.atomic = true;
      else args.semantic_action = action === 'focus_element' ? 'focus' : action;
    }
  }

  if (wrapperName === 'desktop_apps') {
    if (mappedName === 'desktop_close_app') {
      args.name = args.name ?? args.app ?? args.title ?? args.query;
    }
  }

  if (wrapperName === 'desktop_input') normalizeModifier(args);

  if (wrapperName === 'desktop_background' && mappedName === 'desktop_background_command') {
    if (args.command_action != null && args.action == null) args.action = args.command_action;
    delete args.command_action;
  }

  return { name: mappedName, args };
}

const windowSelectorProperties = {
  window_token: { type: 'string', description: 'Strong HWND+PID+process-start identity from a fresh state/list_windows response; preferred for actions.' },
  window_id: { type: 'string', description: 'Stable window id from desktop_apps(action="list_windows").' },
  window_handle: { type: 'number', description: 'Exact native window handle.' },
  app_id: { type: 'string', description: 'Stable app id from desktop_apps(action="list_apps").' },
  title: { type: 'string', description: 'Partial window title/process name; least precise selector.' },
};

/** The only five desktop schemas that should be presented to general models. */
export function getDesktopWrapperToolDefinitions(): any[] {
  const definitions: any[] = [
    {
      type: 'function',
      function: {
        name: 'desktop_screen',
        description: 'Unified desktop screen/state wrapper for diagnostics, screenshots, native-resolution region crops, monitor geometry, change waits, diffs, and pixel watches. Prefer region_screenshot when small text, icons, loading indicators, or dense controls matter.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['doctor', 'screenshot', 'region_screenshot', 'window_screenshot', 'monitors', 'wait_for_change', 'diff_screenshot', 'pixel_watch'] },
            deep: { type: 'boolean', description: 'Doctor only: run expensive live screenshot, OCR, and UI Automation probes. Defaults false.' },
            capture: { type: 'string', enum: ['all', 'primary'] },
            monitor_index: { type: 'integer' },
            region: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4, description: 'For region_screenshot/screenshot: [x1,y1,x2,y2] in virtual-desktop coordinates. The crop is taken before transport normalization, preserving native detail when under the screenshot size budget.' },
            save_path: { type: 'string', description: 'For screenshot/region_screenshot/window_screenshot: also save the image to this workspace file (e.g. "out/proof.png").' },
            ocr: { type: 'boolean', description: 'Also run OCR on the capture (~5 s). Off by default when you can see images; set true only when you need the screen text, e.g. before diff_screenshot text comparisons.' },
            mode: { type: 'string', enum: ['normal', 'som'] },
            som: { type: 'boolean' },
            name: { type: 'string' },
            handle: { type: 'number' },
            active: { type: 'boolean' },
            focus_first: { type: 'boolean' },
            padding: { type: 'number' },
            timeout_ms: { type: 'number' },
            poll_ms: { type: 'number' },
            x: { type: 'number' },
            y: { type: 'number' },
            target_color: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'desktop_apps',
        description: 'Unified desktop app/process/window discovery and lifecycle wrapper. Prefer list_apps/list_windows before targeting a window.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['list_apps', 'list_windows', 'list_installed_apps', 'find_installed_app', 'launch_app', 'close_app', 'process_list'] },
            filter: { type: 'string' },
            include_windows: { type: 'boolean' },
            scope: { type: 'string', enum: ['running', 'installed', 'all'], description: 'Defaults to running unless a filter is supplied.' },
            compact: { type: 'boolean', description: 'Compact output defaults to true.' },
            cursor: { type: 'number' },
            app_id: { type: 'string' },
            process_name: { type: 'string' },
            title: { type: 'string' },
            query: { type: 'string' },
            limit: { type: 'number', description: 'Page size. list_apps: default 25, max 100. list_windows: default 50, max 200; pass cursor to page.' },
            refresh: { type: 'boolean' },
            exact: { type: 'boolean', description: 'Require an exact app name, alias, or app_id match.' },
            app: { type: 'string' },
            args: { type: 'string' },
            wait_ms: { type: 'number' },
            enable_accessibility: { type: 'boolean', description: 'launch_app only: start a Chromium/Electron app with the flags that expose its page to accessibility actions.' },
            name: { type: 'string' },
            force: { type: 'boolean' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'desktop_window',
        description: 'After fresh state, use sequence for 2-12 known harmless steps in one window_token; use single actions when unsure. Unified exact-window wrapper for discovery, state, whole-window or native-resolution region screenshots, accessibility, native window control, and window-scoped input. For tiny UI details, use region_screenshot with a window-relative region before clicking. Native apps and ordinary Chrome (no debug port or restart needed): for a known, harmless named control, find_and_act (element_name [+ role/automation_id], match_mode contains for truncated labels) does capture+match+act in one call instead of accessibility_state then invoke; it refuses ambiguous matches. To read a large tree, page ONE snapshot with accessibility_state + the state_id and cursor from next_page (cursor alone re-captures). Verify the outcome afterward; consequential actions still go through final-action approval.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['find', 'focus', 'control', 'state', 'screenshot', 'region_screenshot', 'text', 'accessibility_tree', 'accessibility_state', 'invoke', 'set_value', 'select', 'toggle', 'expand', 'collapse', 'focus_element', 'secondary_action', 'find_and_act', 'locate_text', 'click_text', 'click', 'type', 'key', 'press_key', 'scroll', 'drag'] },
            ...windowSelectorProperties,
            name: { type: 'string' },
            handle: { type: 'number' },
            control_action: { type: 'string', enum: ['minimize', 'maximize', 'restore', 'close'] },
            active: { type: 'boolean' },
            include_screenshot: { type: 'boolean' },
            include_text: { type: 'boolean' },
            ocr: { type: 'boolean', description: 'Screenshot/focus only: also run OCR on the capture (~5 s). Off by default when you can see images; prefer action "text" or the accessibility actions for window text.' },
            focus_first: { type: 'boolean' },
            dispatch: { type: 'string', enum: ['background', 'foreground'], description: 'Input dispatch for click/type/key/scroll/drag. background (default) acts on this exact window via UI Automation/window messages without moving the user cursor or stealing focus, and returns BACKGROUND_UNAVAILABLE when the app needs real input. foreground uses the real mouse/keyboard (waits for the user to pause, then restores their window and cursor).' },
            padding: { type: 'number' },
            region: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4, description: 'For region_screenshot/screenshot: [x1,y1,x2,y2] relative to the target window top-left. Cropped from the native window image before scaling/OCR.' },
            mode: { type: 'string', enum: ['normal', 'som'] },
            som: { type: 'boolean' },
            x: { type: 'number' },
            y: { type: 'number' },
            from_x: { type: 'number' },
            from_y: { type: 'number' },
            to_x: { type: 'number' },
            to_y: { type: 'number' },
            text: { type: 'string' },
            key: { type: 'string' },
            raw: { type: 'boolean' },
            direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
            amount: { type: 'number' },
            coordinate_space: { type: 'string', enum: ['window', 'capture', 'virtual', 'monitor'], description: 'For x/y selected from a screenshot, use capture. Window means independently known logical coordinates relative to the window top-left.' },
            screenshot_id: { type: 'string', description: 'Fresh screenshot anchor. When present and coordinate_space is omitted, clicks default to capture space.' },
            query: { type: 'string', description: 'Visible text query. For text, filters returned lines; for locate_text/click_text, matches inside the exact screenshot crop.' },
            max_chars: { type: 'integer', description: 'Text only: maximum returned characters (default 4000).' },
            max_lines: { type: 'integer', description: 'Text only: maximum returned lines (default 200).' },
            min_confidence: { type: 'number', minimum: 0.5, maximum: 0.98, description: 'Minimum combined OCR/match confidence. Defaults to 0.72; low-confidence targets are never clicked.' },
            button: { type: 'string', enum: ['left', 'right'] },
            double_click: { type: 'boolean' },
            modifier: { type: 'string', enum: ['none', 'shift', 'ctrl', 'alt'], default: 'none' },
            verify: { type: 'string', enum: ['off', 'auto', 'strict'] },
            final_action_approval_id: { type: 'string' },
            max_depth: { type: 'integer' },
            max_nodes: { type: 'integer' },
            limit: { type: 'integer', description: 'Accessibility nodes returned per page.' },
            cursor: { type: 'integer', description: 'Accessibility node page offset. To page one stable snapshot, pass it with the state_id from next_page; cursor alone re-captures and element_ids change.' },
            compact: { type: 'boolean' },
            state_id: { type: 'string', description: 'state_id returned by accessibility_state. With accessibility_state (+cursor/limit) it pages that same snapshot without re-walking UIA; for invoke/set_value/etc. it scopes element_id. Same session only; STATE_STALE/STALE_WINDOW means capture a fresh accessibility_state.' },
            element_id: { type: 'string', description: 'Snapshot-scoped element_id returned by accessibility_state.' },
            automation_id: { type: 'string' },
            element_name: { type: 'string' },
            role: { type: 'string' },
            match_mode: { type: 'string', enum: ['exact', 'contains'], description: 'Semantic text matching mode. Use contains for truncated visible labels such as chat titles.' },
            semantic_action: { type: 'string', enum: ['invoke', 'set_value', 'select', 'toggle', 'expand', 'collapse', 'focus', 'secondary_action'] },
            atomic: { type: 'boolean', description: 'Internal normalized marker for find_and_act.' },
            value: { type: 'string', description: 'Value for set_value.' },
            steps: { type: 'number' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'desktop_input',
        description: 'Global clicks, drags, scrolling and typing use the real mouse or keyboard. Use desktop_window with background dispatch by default. Do not switch to real input on background failure without user permission. Also supports waits and clipboard actions. type sends keys to whatever currently has focus (often a page field), not a browser address bar: navigate with browser_session open instead, or press ctrl+l first and verify focus with a screenshot.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['click', 'drag', 'scroll', 'type', 'type_raw', 'key', 'press_key', 'wait', 'clipboard_get', 'clipboard_set'] },
            x: { type: 'number' },
            y: { type: 'number' },
            from_x: { type: 'number' },
            from_y: { type: 'number' },
            to_x: { type: 'number' },
            to_y: { type: 'number' },
            element: { type: 'number' },
            text: { type: 'string' },
            key: { type: 'string' },
            file_path: { type: 'string' },
            file_paths: { type: 'array', items: { type: 'string' } },
            mode: { type: 'string', enum: ['auto', 'text', 'image', 'files'] },
            button: { type: 'string', enum: ['left', 'right'] },
            double_click: { type: 'boolean' },
            modifier: { type: 'string', enum: ['none', 'shift', 'ctrl', 'alt'], default: 'none' },
            direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
            amount: { type: 'number' },
            axis: { type: 'string', enum: ['vertical', 'horizontal'] },
            coordinate_space: { type: 'string', enum: ['virtual', 'monitor', 'capture', 'window'] },
            screenshot_id: { type: 'string' },
            window_name: { type: 'string' },
            window_handle: { type: 'number' },
            monitor_relative: { type: 'boolean' },
            monitor_index: { type: 'integer' },
            verify: { type: 'string', enum: ['off', 'auto', 'strict'] },
            final_action_approval_id: { type: 'string' },
            capture_after: { type: 'boolean' },
            steps: { type: 'number' },
            ms: { type: 'number' },
            query: { type: 'string', description: 'Clipboard get only: return matching lines.' },
            max_chars: { type: 'integer', description: 'Clipboard get only: maximum returned text characters (default 1000).' },
            head: { type: 'integer', description: 'Clipboard get only: select the first N characters before max_chars.' },
            tail: { type: 'integer', description: 'Clipboard get only: select the last N characters before max_chars.' },
            metadata_only: { type: 'boolean', description: 'Clipboard get only: return presence and length without content.' },
            include_length: { type: 'boolean', description: 'Clipboard get only: include total character count. Defaults true.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'desktop_background',
        description: 'Unified isolated background-desktop wrapper targeting the sandbox/VM worker rather than the host input desktop.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['status', 'prepare_sandbox', 'command'] },
            command_action: { type: 'string', enum: ['screenshot', 'list_windows', 'get_window_state', 'accessibility_tree', 'click', 'window_click', 'type', 'window_type', 'key', 'window_key', 'wait', 'run'] },
            launch: { type: 'boolean' },
            networking: { type: 'string', enum: ['enable', 'disable', 'default'] },
            vgpu: { type: 'string', enum: ['enable', 'disable', 'default'] },
            memory_mb: { type: 'number' },
            window_id: { type: 'string' },
            title: { type: 'string' },
            x: { type: 'number' },
            y: { type: 'number' },
            text: { type: 'string' },
            key: { type: 'string' },
            command: { type: 'string' },
            include_screenshot: { type: 'boolean' },
            include_text: { type: 'boolean' },
            max_depth: { type: 'integer' },
            max_nodes: { type: 'integer' },
            ms: { type: 'number' },
            timeout_ms: { type: 'number' },
          },
          additionalProperties: false,
        },
      },
    },
  ];
  const props = definitions.find(d => d.function.name === 'desktop_window').function.parameters.properties;
  props.action.enum.push('sequence');
  // Preserve numeric interpolation steps for single drags and nested drag actions.
  const fields = Object.fromEntries(stepFields.map(key => [key, props[key]]));
  props.steps = { anyOf: [props.steps, { type: 'array', minItems: 2, maxItems: 12, items: {
    type: 'object', required: ['action'], additionalProperties: false, properties: {
      ...fields, action: { type: 'string', enum: sequenceActions }, timeout_ms: { type: 'integer', minimum: 500, maximum: 10000 },
      expect: { type: 'object', minProperties: 1, additionalProperties: false, properties: {
        element_name: props.element_name, role: props.role, text: props.text,
      } },
    },
  } }] };
  return definitions;
}

export function getDesktopWrapperToolNames(): string[] {
  return [...DESKTOP_WRAPPER_TOOL_NAMES];
}

const sequenceActions = ['click', 'type', 'key', 'press_key', 'scroll', 'drag', 'invoke', 'set_value', 'select', 'toggle', 'focus_element', 'find_and_act', 'wait_for_change'];
const stepFields = ['x', 'y', 'from_x', 'from_y', 'to_x', 'to_y', 'steps', 'dispatch', 'focus_first', 'text', 'raw', 'key', 'direction', 'amount', 'coordinate_space', 'screenshot_id', 'button', 'double_click', 'modifier', 'verify', 'state_id', 'element_id', 'automation_id', 'element_name', 'role', 'match_mode', 'semantic_action', 'value'];
type Fields = Record<string, any>;

function validateSequence({ window_token, steps }: Fields): string | undefined {
  if (typeof window_token !== 'string' || !window_token.trim()) return 'Sequence requires window_token.';
  if (!Array.isArray(steps) || steps.length < 2 || steps.length > 12) return 'Sequence requires 2-12 steps.';
  for (const step of steps) {
    if (!sequenceActions.includes(step?.action) || Object.keys(step).some(k => !stepFields.includes(k) && !['action', 'expect', 'timeout_ms', 'final_action_approval_id', 'finalActionApprovalId'].includes(k))) return 'Unsupported sequence action or argument.';
    if (step.steps != null && (step.action !== 'drag' || !Number.isFinite(step.steps))) return 'Only drag accepts numeric steps.';
    if (['key', 'press_key'].includes(step.action) && !(typeof step.key === 'string' && step.key.trim())) return 'Missing key.';
    if (step.action === 'type' && typeof step.text !== 'string') return 'Missing text.';
    if (step.action === 'click' && ![step.x, step.y].every(Number.isFinite)) return 'Missing click coordinates.';
    if (step.action === 'drag' && ![step.from_x, step.from_y, step.to_x, step.to_y].every(Number.isFinite)) return 'Missing drag coordinates.';
    if (step.action === 'find_and_act' && !['invoke', 'set_value', 'select', 'toggle', 'focus'].includes(step.semantic_action ?? 'invoke')) return 'Unsupported semantic action.';
    if (step.timeout_ms != null && (!Number.isInteger(step.timeout_ms) || step.timeout_ms < 500 || step.timeout_ms > 10000)) return 'Invalid wait timeout.';
    if (step.expect !== undefined && (!step.expect || !Object.keys(step.expect).length || Object.entries(step.expect).some(([k, v]) => !['element_name', 'role', 'text'].includes(k) || typeof v !== 'string' || !v.trim()))) return 'Invalid expectation.';
  }
}

/** Checks a sequence attaches to one dispatched call. Input steps carry all three. */
export interface DesktopSequenceStep {
  /** Stop the 30s clock while a person decides on an approval card. */
  holdClock(held: boolean): void;
  /** Runs after any approval and before input. Returns a reason to refuse. */
  beforeInput?(): Promise<string | undefined>;
  /** Classifies the control actually resolved, not the selector the model wrote. */
  guardTarget?(intent: string): string | undefined;
}
type SequenceCancellation = { aborted: boolean; signal?: AbortSignal };

/** Tie one step's approval cards to the sequence: they pause its clock and are rejected if it is cancelled. */
export function bindSequenceApprovals(step: DesktopSequenceStep, signal: AbortSignal, forward: (event: any) => void, reject: (approvalId: string) => void) {
  const open = new Set<string>();
  const rejectOpen = () => { for (const id of [...open]) reject(id); };
  signal.addEventListener('abort', rejectOpen);
  return {
    broadcastWS(event: any) {
      const id = String(event?.approvalId || '');
      if (event?.type === 'approval_created' && id) open.add(id);
      else if (event?.type === 'approval_approved' || event?.type === 'approval_denied') open.delete(id);
      step.holdClock(open.size > 0);
      forward(event);
      if (signal.aborted) rejectOpen();
    },
    dispose: () => signal.removeEventListener('abort', rejectOpen),
  };
}

/** Dispatch ordinary wrapper calls, never input primitives or approval grants. */
export async function runDesktopWindowSequence(args: Fields,
  dispatch: (tool: string, input: Fields, signal: AbortSignal, step: DesktopSequenceStep) => Promise<{ result: string; error?: boolean }>, parent?: SequenceCancellation) {
  const invalid = validateSequence(args);
  if (invalid) return { error: true, result: invalid };
  let deadline = Date.now() + 30_000;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  let timer = setTimeout(cancel, 30_000);
  let heldAt = 0;
  let waited = false;
  let finished = false;
  const holdClock = (held: boolean) => {
    if (finished || held === !!heldAt) return;
    clearTimeout(timer);
    if (held) { heldAt = Date.now(); waited = true; return; }
    deadline += Date.now() - heldAt;
    heldAt = 0;
    timer = setTimeout(cancel, Math.max(0, deadline - Date.now()));
  };
  // Most callers cancel through a plain `aborted` flag, not a native signal.
  const watch = setInterval(() => { if (parent?.aborted || parent?.signal?.aborted) cancel(); }, 100);
  parent?.signal?.addEventListener('abort', cancel, { once: true });
  const token = args.window_token;
  const statuses: Fields[] = [];
  let state: Fields | undefined;
  let stopped = '';
  let completed = 0;
  function checkTime() {
    if (parent?.aborted || parent?.signal?.aborted) throw new Error('cancelled');
    if (controller.signal.aborted || Date.now() >= deadline) throw new Error('30s deadline reached');
  }
  async function call(input: Fields, checks: Omit<DesktopSequenceStep, 'holdClock'> = {}) {
    checkTime();
    const wait = input.action === 'wait_for_change';
    // Always wait for the handler to settle: returning early could let input land after the result.
    const response = await dispatch(wait ? 'desktop_screen' : 'desktop_window', wait
      ? { action: input.action, timeout_ms: Math.min(input.timeout_ms ?? 3000, deadline - Date.now()) }
      : { ...input, window_token: token }, controller.signal, { holdClock, ...checks });
    const text = response.result.trim();
    if (response.error || !text || /^ERROR/i.test(text)) {
      checkTime(); // An interrupted handler reports its own error; name the real cause.
      throw new Error(text.split('\n')[0].replace(/^ERROR:\s*/i, '').slice(0, 180) || 'handler failed');
    }
    if (/^Verification:\s*(failed|likely_noop|uncertain|no_visible_change|not_checked)|"(?:verified|text_landed|input_reached_editable_control)":\s*false/im.test(text)) throw new Error('verification failed');
    if (wait && !text.startsWith('Screen changed')) throw new Error('change wait timed out');
    const body = text.replace(/^Note:.*\r?\n/, '');
    const packet = body.startsWith('{') ? JSON.parse(body) : undefined;
    if (packet?.ok === false || packet?.verification?.status === 'failed') throw new Error(packet.code || 'verification failed');
    return packet;
  }
  async function readState() {
    const packet = await call({ action: 'state', include_screenshot: false });
    if (packet?.window?.window_token !== token) throw new Error('stale window');
    return packet;
  }
  try {
    // require, not import(): these must be the same module instances the handlers update.
    const { getDesktopWindowGenerationByKey } = require('./desktop/state') as typeof import('./desktop/state');
    const { buildUiActionIntent, classifyFinalActionTarget, finalActionApprovalId } = require('./final-action-gate') as typeof import('./final-action-gate');
    const generation = () => getDesktopWindowGenerationByKey(token);
    let baseline = generation();
    const checkGeneration = () => {
      const now = generation();
      if (now.visual !== baseline.visual || now.accessibility !== baseline.accessibility || now.geometry !== baseline.geometry) throw new Error('stale generation');
    };
    state = await readState();
    for (const step of args.steps) {
      const { expect, ...input } = step;
      const normalized = normalizeDesktopWrapperTool('desktop_window', input);
      const semantic = normalized?.name === 'desktop_accessibility_action';
      let target: Fields | undefined;
      const meetsExpectation = (nodes: Fields[]) => !expect || nodes.some((n: Fields) =>
        (!expect.element_name || n.name === expect.element_name) && (!expect.role || n.role === expect.role) &&
        (!expect.text || [n.name, n.value].some(v => typeof v === 'string' && v.includes(expect.text))));
      if (expect || input.state_id) {
        const tree = await call({ action: 'accessibility_state', state_id: input.state_id, compact: false });
        if (tree?.window_token !== token || !Array.isArray(tree.nodes)) throw new Error('stale accessibility state');
        if (input.state_id) {
          target = tree.nodes.find((n: Fields) => n.element_id === input.element_id);
          if (!target) throw new Error('stale element');
        }
        if (!meetsExpectation(target ? [target] : tree.nodes)) throw new Error('expect mismatch');
      }
      const needsApproval = `step ${completed + 1} needs approval, call it on its own`;
      const guardTarget = (intent: string) => {
        // buildUiActionIntent cuts at 2000 characters, so a longer label may hide what the control does.
        if (intent.length >= 2000) return needsApproval;
        // The risk taxonomy recognizes window clicks, not the semantic handler alias.
        const risk = classifyFinalActionTarget({ surface: 'desktop', toolName: semantic ? 'desktop_window_click' : normalized?.name || 'desktop_wait_for_change', intent });
        return risk.level === 'handoff' ? 'manual handoff required' : risk.level === 'ordinary' ? undefined : needsApproval;
      };
      const refusal = finalActionApprovalId(args) || finalActionApprovalId(input) ? needsApproval
        : guardTarget(buildUiActionIntent([target?.name, target?.automation_id, input.element_name, input.automation_id, expect?.element_name, expect?.text]));
      if (refusal) throw new Error(refusal);
      if (semantic && !target && !input.element_name && !input.automation_id) throw new Error('missing semantic target');
      checkGeneration();
      state = undefined;
      waited = false;
      const beforeInput = async () => {
        try {
          checkTime();
          checkGeneration();
          if (waited && expect) {
            // The screen may have moved on while the approval card was open.
            const live = await call({ action: 'accessibility_state', compact: false });
            const nodes: Fields[] = live?.window_token === token && Array.isArray(live.nodes) ? live.nodes : [];
            const same = !target ? nodes : nodes.filter(n => target!.runtime_id ? n.runtime_id === target!.runtime_id
              : n.role === target!.role && n.automation_id === target!.automation_id);
            // Look-alike controls cannot vouch for each other.
            if ((target && same.length !== 1) || !meetsExpectation(same)) return 'expect mismatch';
            checkGeneration();
          }
        } catch (error) { return error instanceof Error ? error.message : 'check failed'; }
        return undefined;
      };
      await call({ ...input, verify: 'strict' }, { beforeInput, guardTarget });
      if (input.action === 'wait_for_change') checkGeneration();
      baseline = generation(); // A successful input invalidates its own prior snapshot.
      statuses.push({ action: input.action, status: 'ok' });
      completed++;
    }
    // Each handler re-resolves the token, so one packet after the last step is enough.
    state = await readState();
    checkGeneration();
  } catch (error) {
    stopped = error instanceof Error ? error.message : 'handler failed';
    if (completed < args.steps.length) statuses.push({ action: args.steps[completed].action, status: 'stopped' });
    if (!state && !parent?.aborted && !controller.signal.aborted) state = await readState().catch(() => undefined);
  } finally {
    finished = true;
    clearTimeout(timer);
    clearInterval(watch);
    parent?.signal?.removeEventListener('abort', cancel);
  }
  const summary = `${completed}/${args.steps.length} steps${stopped ? `, stopped at ${Math.min(completed + 1, args.steps.length)}: ${stopped}` : ''}`;
  return { error: !!stopped, result: `${summary}\n${JSON.stringify({ steps: statuses, state })}` };
}
