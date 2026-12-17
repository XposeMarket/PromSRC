
import { buildVoiceThreadOpsDefinition, VOICE_HIDDEN_COMPAT_TOOL_NAMES } from './tool-helpers';


export function buildVoiceToolDefinitions(only?: ReadonlySet<string>): any[] {
  const tools = [
    buildVoiceThreadOpsDefinition(),
    {
      type: 'function',
      function: {
        name: 'voice_ops',
        description: 'Unified voice operations wrapper for quick conversational operations and constrained standalone-subagent chat/dispatch/run control. First-class thread creation, steering, and supervision belong to voice_thread_ops.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: {
              type: 'string',
              enum: ['web_search', 'web_fetch', 'write_note', 'agent_memory', 'set_wake_phrase', 'enter_quiet_mode', 'set_quiet_until', 'memory_search', 'timer', 'automation_dashboard', 'worker_status', 'agent_directory', 'agent_control', 'send_screenshot', 'generate_image', 'generate_video'],
            },
            query: { type: 'string' },
            url: { type: 'string' },
            content: { type: 'string' },
            phrase: { type: 'string' },
            reason: { type: 'string' },
            mode: { type: 'string' },
            tool_action: { type: 'string', description: 'Inner operation for wrapped tools that also need an action, such as agent_memory or timer.' },
            memory_action: { type: 'string', enum: ['read', 'append', 'replace'], description: 'Inner action when action is agent_memory.' },
            timer_action: { type: 'string', enum: ['create', 'list', 'update', 'reschedule', 'cancel'], description: 'Inner action when action is timer.' },
            task_action: { type: 'string', enum: ['status', 'resume', 'pause', 'rerun', 'cancel', 'message'], description: 'Inner action when action is task_control.' },
            watch_action: { type: 'string', enum: ['create', 'list', 'cancel'], description: 'Inner action when action is task_watch.' },
            agent_action: { type: 'string', enum: ['chat', 'dispatch', 'run_status', 'run_message', 'run_resume', 'run_pause', 'run_rerun', 'run_cancel'], description: 'Inner action when action is agent_control.' },
            task_id: { type: 'string', description: 'Optional exact task id for task_control. If omitted, defaults to latest unfinished voice workgroup tasks.' },
            task_ids: { type: 'array', items: { type: 'string' }, description: 'Optional exact task ids for task_control.' },
            workgroup_id: { type: 'string', description: 'Optional voice workgroup id for task_control.' },
            scope: { type: 'string', enum: ['voice_workgroup', 'all_voice_workgroups', 'all_tasks'], description: 'Task discovery/control scope. all_tasks searches outside voice workgroups.' },
            status: { type: 'string', description: 'Optional task status filter.' },
            owner_type: { type: 'string', enum: ['prometheus', 'standalone_subagent', 'team_member', 'team_manager', 'voice_worker'], description: 'Optional task owner filter.' },
            notify_on: { type: 'string', enum: ['completion', 'attention', 'terminal', 'milestones'], description: 'Events for a task watch.' },
            watch_id: { type: 'string' },
            expires_in_seconds: { type: 'number' },
            message: { type: 'string', description: 'Guidance/note for task_control, especially "tell the worker..." or resume with new direction.' },
            resume_after_message: { type: 'boolean', description: 'For task_control action=message, resume after injecting the message. Default false.' },
            allow_multiple: { type: 'boolean', description: 'Set true only when the user explicitly asks to control several matching tasks.' },
            timer_id: { type: 'string' },
            instruction: { type: 'string' },
            label: { type: 'string' },
            delay_seconds: { type: 'number' },
            due_at: { type: 'string' },
            delivery: { type: 'object', additionalProperties: true },
            source: { type: 'string', enum: ['desktop_new', 'desktop_last', 'browser_new', 'browser_last'] },
            target: { type: 'string', enum: ['origin', 'mobile', 'telegram', 'web', 'all'] },
            caption: { type: 'string' },
            prompt: { type: 'string' },
            reference_images: { type: 'array', items: { type: 'string' } },
            image: { type: 'string' },
            video: { type: 'string' },
            aspect_ratio: { type: 'string', enum: ['landscape', 'square', 'portrait'] },
            count: { type: 'integer', minimum: 1, maximum: 4 },
            duration: { type: 'number' },
            resolution: { type: 'string', enum: ['480p', '720p'] },
            capture: { type: 'string', enum: ['all', 'primary'] },
            monitor_index: { type: 'number' },
            name: { type: 'string' },
            handle: { type: 'number' },
            window_token: { type: 'string', description: 'Strong window identity token from desktop_list_windows.' },
            active: { type: 'boolean' },
            focus_first: { type: 'boolean' },
            padding: { type: 'number' },
            skip_ocr: { type: 'boolean', description: 'Vision-first default is true; set false only when OCR text is explicitly needed.' },
            ocr: { type: 'boolean', description: 'Opt in to OCR for this screenshot; slower than the image-only path.' },
            include_ocr: { type: 'boolean', description: 'Alias for ocr=true.' },
            provider: { type: 'string' },
            multi_engine: { type: 'boolean', description: 'Match the worker web_search option. Set true only when wide multi-provider search is wanted.' },
            fetch_top_k: { type: 'number', description: 'Optional number of top result pages to fetch for preview metadata.' },
            fetch_max_chars: { type: 'number', description: 'Optional max characters per fetched preview page.' },
            provider_timeout_ms: { type: 'number', description: 'Optional per-provider timeout in milliseconds.' },
            model: { type: 'string' },
            output_dir: { type: 'string' },
            save_to_workspace: { type: 'boolean' },
            max_results: { type: 'number' },
            max_chars: { type: 'number' },
            limit: { type: 'number' },
            include_recent_events: { type: 'boolean' },
            include_done: { type: 'boolean' },
            include: { type: 'array', items: { type: 'string' } },
            agent_id: { type: 'string', description: 'Standalone subagent id. In a selected subagent Voice/Live session this defaults to that same subagent, so "your agent" routes to its own worker.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_browser',
        description: 'Unified live browser wrapper using the same Prometheus browser runtime as regular chat. Supports open, snapshot, screenshot, page_text, focused_item, click, vision_click, fill, type, vision_type, press_key, scroll, drag, wait, and close.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['open', 'snapshot', 'screenshot', 'page_text', 'focused_item', 'click', 'vision_click', 'fill', 'type', 'vision_type', 'press_key', 'scroll', 'drag', 'wait', 'close'] },
            url: { type: 'string' },
            query: { type: 'string' },
            ref: { type: 'number' },
            element: { type: 'string' },
            selector: { type: 'string' },
            text: { type: 'string' },
            x: { type: 'number' },
            y: { type: 'number' },
            from_ref: { type: 'number' },
            to_ref: { type: 'number' },
            from_x: { type: 'number' },
            from_y: { type: 'number' },
            to_x: { type: 'number' },
            to_y: { type: 'number' },
            steps: { type: 'number' },
            button: { type: 'string', enum: ['left', 'right'] },
            key: { type: 'string' },
            direction: { type: 'string', enum: ['up', 'down'] },
            amount: { type: 'number' },
            ms: { type: 'number' },
            max_chars: { type: 'number' },
            include_screenshot: { type: 'boolean' },
            include_summary: { type: 'boolean' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_desktop',
        description: 'Unified live desktop wrapper using the same Prometheus desktop runtime as regular chat. Supports screenshots, monitors, app/window discovery, focus/launch/window control, click, drag, scroll, type, raw type, key press, wait, clipboard, and window-scoped actions.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['screenshot', 'monitors', 'click', 'drag', 'scroll', 'type', 'type_raw', 'press_key', 'wait', 'get_clipboard', 'set_clipboard', 'window_control', 'focus_window', 'launch_app', 'find_app', 'list_windows', 'window_click', 'window_type', 'window_press_key', 'window_scroll'] },
            window_action: { type: 'string', enum: ['minimize', 'maximize', 'restore', 'close'], description: 'Inner action when action is window_control.' },
            capture: { type: 'string', enum: ['all', 'primary'] },
            monitor_index: { type: 'number' },
            mode: { type: 'string', enum: ['normal', 'som'] },
            som: { type: 'boolean' },
             name: { type: 'string' },
             title: { type: 'string' },
             handle: { type: 'number' },
             window_token: { type: 'string', description: 'Strong window identity token from desktop_list_windows.' },
             active: { type: 'boolean' },
             focus_first: { type: 'boolean' },
             padding: { type: 'number' },
             skip_ocr: { type: 'boolean', description: 'Vision-first default is true; set false only when OCR text is explicitly needed.' },
             ocr: { type: 'boolean', description: 'Opt in to OCR for a screenshot; slower than the image-only path.' },
             include_ocr: { type: 'boolean', description: 'Alias for ocr=true.' },
            x: { type: 'number' },
            y: { type: 'number' },
            from_x: { type: 'number' },
            from_y: { type: 'number' },
            to_x: { type: 'number' },
            to_y: { type: 'number' },
            steps: { type: 'number' },
            element: { type: 'number' },
            coordinate_space: { type: 'string', enum: ['capture', 'monitor', 'virtual', 'window'] },
            screenshot_id: { type: 'string' },
            window_id: { type: 'string' },
            window_handle: { type: 'number' },
            window_name: { type: 'string' },
            app_id: { type: 'string' },
            app: { type: 'string' },
             process_name: { type: 'string' },
             filter: { type: 'string' },
            query: { type: 'string' },
            text: { type: 'string' },
            raw: { type: 'boolean' },
            key: { type: 'string' },
            direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
            amount: { type: 'number' },
            button: { type: 'string', enum: ['left', 'right'] },
            double_click: { type: 'boolean' },
            modifier: { type: 'string', enum: ['none', 'shift', 'ctrl', 'alt'], default: 'none', description: 'Default none. Only use shift/ctrl/alt when explicitly requested.' },
            verify: { type: 'string' },
            include_screenshot: { type: 'boolean' },
            capture_after: { type: 'boolean', description: 'Capture a follow-up desktop screenshot after an input action. Default false to match Worker.' },
            include_summary: { type: 'boolean' },
            wait_ms: { type: 'number' },
            ms: { type: 'number' },
            max_chars: { type: 'number' },
            limit: { type: 'number' },
            refresh: { type: 'boolean' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_web_search',
        description: 'Fast voice wrapper around the canonical Prometheus web_search path. Uses the configured preferred provider by default; pass mode="multi" or provider="multi" only when wide multi-provider search is explicitly wanted. Escalate deep research to handoff_new_work.',
        parameters: {
          type: 'object',
          required: ['query'],
          properties: {
            query: { type: 'string' },
            mode: { type: 'string', enum: ['auto', 'single', 'multi'], description: 'auto/single use the configured preferred provider; use multi only when wide multi-provider search is explicitly wanted.' },
            max_results: { type: 'number', description: 'Small number, usually 3-5.' },
            provider: { type: 'string', enum: ['tinyfish', 'tavily', 'google', 'brave', 'ddg', 'xai', 'exa', 'serper', 'firecrawl', 'jina', 'linkup', 'serpapi', 'perplexity', 'searxng', 'multi'], description: 'Optional canonical web_search provider override.' },
            multi_engine: { type: 'boolean', description: 'Optional canonical web_search multi_engine flag.' },
            fetch_top_k: { type: 'number', description: 'Optional canonical web_search preview-fetch count.' },
            fetch_max_chars: { type: 'number', description: 'Optional canonical web_search preview-fetch character limit.' },
            provider_timeout_ms: { type: 'number', description: 'Optional canonical per-provider timeout in milliseconds.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_web_fetch',
        description: 'Fast voice wrapper around Prometheus web_fetch for one clean text/article/docs URL. Do not use for X/Twitter, TikTok, Instagram, YouTube, auth/browser/media-heavy URLs; hand those to Worker.',
        parameters: {
          type: 'object',
          required: ['url'],
          properties: {
            url: { type: 'string' },
            max_chars: { type: 'number', description: 'Default 4000, hard capped for voice.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_write_note',
        description: 'Fast voice wrapper around write_note. Use only when the user asks to remember, jot down, log, or save a short note. Never use this for runtime wake phrase, quiet mode, listening mode, voice provider, or other voice configuration changes; use a dedicated voice runtime tool or hand off to Worker.',
        parameters: {
          type: 'object',
          required: ['content'],
          properties: {
            content: { type: 'string' },
            tag: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_agent_memory',
        description: 'Read or update workspace/VOICEAGENT.md, the live voice-agent-only memory file. Use when the user explicitly asks to view, add, change, or remove live voice agent routing/spoken-behavior notes. This is not general user/soul/memory storage and must not be used for wake phrase runtime settings.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['read', 'append', 'replace'], description: 'read returns the current file, append adds one dated bullet, replace overwrites the file with supplied full content.' },
            content: { type: 'string', description: 'Required for append and replace. For append, this should be one concise voice-agent routing or behavior note. For replace, this must be the complete new VOICEAGENT.md content.' },
            category: { type: 'string', description: 'Optional short tag for appended notes, such as browser, routing, spoken_style, or handoff.' },
            max_chars: { type: 'number', description: 'Read cap. Default 5000, max 12000.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_set_wake_phrase',
        description: 'Set the mobile voice runtime wake phrase for always-listening mode. Use when the user asks to set/change/make their wake phrase or wake word. This is runtime voice configuration, not memory or notes.',
        parameters: {
          type: 'object',
          required: ['phrase'],
          properties: {
            phrase: { type: 'string', description: 'The spoken phrase that should wake Prometheus, e.g. "hey Prometheus".' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_enter_quiet_mode',
        description: 'Activate mobile quiet mode using the currently configured wake phrase. Use only when the user clearly asks Prometheus to be quiet, stop responding, sleep, or stop listening now. Do not use for mentions, examples, debugging, or questions about quiet mode.',
        parameters: {
          type: 'object',
          properties: {
            reason: { type: 'string', description: 'Brief reason/context for the quiet-mode request.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_set_quiet_until',
        description: 'Set a wake phrase and then activate mobile quiet mode after Prometheus acknowledges. Use when the user says not to respond/speak/listen until or unless they say a specific phrase.',
        parameters: {
          type: 'object',
          required: ['phrase'],
          properties: {
            phrase: { type: 'string', description: 'The spoken phrase that should wake Prometheus again.' },
            reason: { type: 'string', description: 'Brief reason/context for entering quiet mode.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'skill_list',
        description: 'Canonical compact skill discovery. Natural task-style queries are ranked across structured prompt signals, id/name/description/triggers/categories/requiredTools with weak candidates instead of brittle exact matching. Descriptions are omitted unless include_descriptions:true is needed.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Optional natural language task/query to rank against skill metadata.' },
            limit: { type: 'number', description: 'Maximum skills to return. Default 24, hard cap 80.' },
            include_descriptions: { type: 'boolean', description: 'Include short descriptions. Default false to keep prompt usage low.' },
            include_match_details: { type: 'boolean', description: 'Include matched terms/fields for trigger debugging. Default false.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'skill_read',
        description: 'Canonical Prometheus skill_read tool. Read full SKILL.md instructions for one relevant skill before acting. Follow skill instructions only through voice_* tools from Realtime; explicit user-authorized social posts/messages are allowed when content and destination are clear. Hand off to Worker for files, shell, uploads/downloads, credentials, source edits, purchases/payments, account settings/security changes, destructive, or durable actions.',
        parameters: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', description: 'Skill id from skill_list or trigger context.' },
            max_chars: { type: 'number', description: 'Optional cap for instructions, default 7000.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'skill_resource_list',
        description: 'Canonical Prometheus skill_resource_list tool. List static resources declared or discovered for a bundled skill.',
        parameters: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', description: 'Skill id.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'skill_resource_read',
        description: 'Canonical Prometheus skill_resource_read tool. Read one text resource from a bundled skill, such as an example/template/reference. Keep use narrow and hand off to Worker for non-text or execution-heavy resources.',
        parameters: {
          type: 'object',
          required: ['id', 'path'],
          properties: {
            id: { type: 'string', description: 'Skill id.' },
            path: { type: 'string', description: 'Resource path from skill_read or skill_resource_list.' },
            max_chars: { type: 'number', description: 'Optional cap for content, default 5000.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_memory_search',
        description: 'Fast read-only wrapper around memory_search and optional memory_read_record. Use for recall: previous decisions, project history, preferences, what was said before. Do not write memory.',
        parameters: {
          type: 'object',
          required: ['query'],
          properties: {
            query: { type: 'string' },
            mode: { type: 'string', enum: ['quick', 'deep', 'timeline', 'project'] },
            limit: { type: 'number' },
            read_record_id: { type: 'string', description: 'Optional record id from a prior result to read one record.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_timer',
        description: 'Fast voice wrapper around the existing Prometheus timer tool. Use to create/list/update/cancel one-shot main-chat timers. Timer execution is handled by the Worker when due.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['create', 'list', 'update', 'reschedule', 'cancel'] },
            timer_id: { type: 'string' },
            instruction: { type: 'string', description: 'What the Worker should do when the timer fires.' },
            label: { type: 'string' },
            delay_seconds: { type: 'number' },
            due_at: { type: 'string', description: 'ISO timestamp if known.' },
            delivery: {
              type: 'object',
              properties: {
                origin: { type: 'boolean' },
                telegram: { type: 'boolean' },
                voice_if_active: { type: 'boolean' },
              },
              additionalProperties: true,
            },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_browser_screenshot',
        description: 'Capture the current Prometheus-controlled browser viewport from the voice layer. Use for quick visual browser context before or after realtime browser control.',
        parameters: {
          type: 'object',
          properties: {
            include_summary: { type: 'boolean', description: 'Whether to include brief screenshot metadata in the spoken reply.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_browser_open',
        description: 'Open the Prometheus-controlled browser, a URL/domain, or a browser search query and return DOM plus screenshot observation context. Use this for "open browser", Chrome/Edge/browser/web/page/tab/site/URL/search requests. If the user says just "open the browser", open https://www.google.com. Hand off to Worker for uploads/downloads, files, purchases/payments, account settings/security changes, or durable work.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'URL/domain to open. Include protocol when known. Domains like example.com are accepted.' },
            query: { type: 'string', description: 'Browser search query when the user asks to open/search something without giving a URL.' },
            include_screenshot: { type: 'boolean', description: 'Capture a browser screenshot preview after opening. Default true.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_browser_scroll',
        description: 'Scroll the current Prometheus-controlled browser viewport up or down and observe the result. If the user asks to scroll the browser/page/site, call this tool immediately instead of saying you will. Do not use for file downloads/uploads or durable external actions; hand those to Worker.',
        parameters: {
          type: 'object',
          properties: {
            direction: { type: 'string', enum: ['up', 'down'], description: 'Scroll direction. Default down.' },
            amount: { type: 'number', description: 'Scroll amount multiplier from 0.5 to 4. Default 1.' },
            include_screenshot: { type: 'boolean', description: 'Capture a browser screenshot preview after scrolling. Default true.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_browser_snapshot',
        description: 'Return the current Prometheus browser DOM/accessibility snapshot with @ref targets. Use before browser_click/browser_fill when you need reliable element refs.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_browser_click',
        description: 'Click a browser element by @ref, saved element name, or CSS selector, then observe with fresh DOM and screenshot context. If the user asks to click/tap/select something in the browser, call this tool immediately instead of saying you will. Explicit user-authorized social posts/messages are allowed when the target and content are clear. For uploads/downloads, purchases/payments, destructive submits, or account settings/security changes, hand off to Worker.',
        parameters: {
          type: 'object',
          properties: {
            ref: { type: 'number', description: 'Preferred @ref from voice_browser_snapshot or a prior browser observation.' },
            element: { type: 'string', description: 'Optional saved/named browser element.' },
            selector: { type: 'string', description: 'Optional CSS selector when no @ref is available.' },
            include_screenshot: { type: 'boolean', description: 'Capture a browser screenshot preview after clicking. Default true.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_browser_vision_click',
        description: 'Click browser viewport coordinates from the latest screenshot, then observe with fresh DOM and screenshot context. Use when DOM refs are unavailable, such as canvas/SVG/WebGL UIs. Explicit user-authorized social posts/messages are allowed when the target and content are clear. For uploads/downloads, purchases/payments, destructive submits, or account settings/security changes, hand off to Worker.',
        parameters: {
          type: 'object',
          properties: {
            x: { type: 'number', description: 'Viewport x coordinate in pixels from the browser screenshot.' },
            y: { type: 'number', description: 'Viewport y coordinate in pixels from the browser screenshot.' },
            button: { type: 'string', enum: ['left', 'right'], description: 'Mouse button. Default left.' },
            include_screenshot: { type: 'boolean', description: 'Capture a browser screenshot preview after clicking. Default true.' },
          },
          required: ['x', 'y'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_browser_fill',
        description: 'Fill a browser field by @ref, saved element name, or CSS selector, then observe with fresh DOM and screenshot context. Use for live browser UI drafting/input, including explicitly requested social posts/messages. Do not use for passwords, payment data, uploads/downloads, or destructive/account-settings submits; hand those to Worker.',
        parameters: {
          type: 'object',
          properties: {
            ref: { type: 'number', description: 'Preferred @ref from voice_browser_snapshot or a prior browser observation.' },
            element: { type: 'string', description: 'Optional saved/named browser element.' },
            selector: { type: 'string', description: 'Optional CSS selector when no @ref is available.' },
            text: { type: 'string', description: 'Text to fill into the target field.' },
            include_screenshot: { type: 'boolean', description: 'Capture a browser screenshot preview after filling. Default true.' },
          },
          required: ['text'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_browser_type',
        description: 'Type text into the browser element that currently has focus, then observe with fresh DOM and screenshot context. Use after click/focus on fields, editors, or canvas input UIs, including explicitly requested social posts/messages. Do not use for passwords/payment data or destructive/account-settings submits; hand those to Worker.',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'Text to type into the currently focused browser element.' },
            include_screenshot: { type: 'boolean', description: 'Capture a browser screenshot preview after typing. Default true.' },
          },
          required: ['text'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_browser_vision_type',
        description: 'Click browser viewport coordinates from the latest screenshot and type text, then observe with fresh DOM and screenshot context. Use when DOM refs are unavailable, including explicitly requested social posts/messages. Do not use for passwords/payment data or destructive/account-settings submits; hand those to Worker.',
        parameters: {
          type: 'object',
          properties: {
            x: { type: 'number', description: 'Viewport x coordinate in pixels from the browser screenshot.' },
            y: { type: 'number', description: 'Viewport y coordinate in pixels from the browser screenshot.' },
            text: { type: 'string', description: 'Text to type after clicking the coordinate.' },
            include_screenshot: { type: 'boolean', description: 'Capture a browser screenshot preview after typing. Default true.' },
          },
          required: ['x', 'y', 'text'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_browser_press_key',
        description: 'Press a browser key such as Enter, Escape, Tab, ArrowDown, PageDown, or Backspace, then observe with fresh DOM and screenshot context. If the user asks to press a browser key, call this tool immediately instead of saying you will. Explicit user-authorized social posts/messages are allowed when pressing the key is the requested submit/send action. For purchases/payments, destructive submits, or account settings/security changes, hand off to Worker.',
        parameters: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Key to press, e.g. Enter, Escape, Tab, ArrowDown, PageDown, Backspace.' },
            include_screenshot: { type: 'boolean', description: 'Capture a browser screenshot preview after pressing the key. Default true.' },
          },
          required: ['key'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_browser_wait',
        description: 'Wait briefly for the current browser page/UI to settle, then observe with fresh DOM and screenshot context.',
        parameters: {
          type: 'object',
          properties: {
            ms: { type: 'number', description: 'Milliseconds to wait. Clamped to a short realtime-friendly delay.' },
            include_screenshot: { type: 'boolean', description: 'Capture a browser screenshot preview after waiting. Default true.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_desktop_screenshot',
        description: 'Capture a desktop screenshot from the voice layer. Use when the user asks for a desktop screenshot, app/window screenshot, or when realtime desktop control needs fresh visual context.',
        parameters: {
          type: 'object',
          properties: {
            capture: { type: 'string', enum: ['all', 'primary'], description: 'Default all. Use primary if the user asks for the main screen.' },
            monitor_index: { type: 'number', description: 'Optional monitor index; overrides capture when provided.' },
            name: { type: 'string', description: 'Optional app/window title or process name to capture as a single-window screenshot.' },
            handle: { type: 'number', description: 'Optional exact window handle to capture.' },
            window_token: { type: 'string', description: 'Optional strong window identity token from voice_desktop_list_windows.' },
            window_id: { type: 'string', description: 'Optional canonical window_id from voice_desktop_list_windows.' },
            window_handle: { type: 'number', description: 'Optional canonical window handle.' },
            app_id: { type: 'string', description: 'Optional canonical app selector.' },
            title: { type: 'string', description: 'Optional exact/partial window title selector.' },
            active: { type: 'boolean', description: 'Capture the current active window.' },
            focus_first: { type: 'boolean', description: 'Focus the target window before capture. Default true for window screenshots.' },
            padding: { type: 'number', description: 'Extra pixels around a window screenshot. Default 8.' },
            mode: { type: 'string', enum: ['normal', 'som'], description: 'Use som to overlay numbered clickable UI elements when preparing to click.' },
            som: { type: 'boolean', description: 'Shortcut for mode="som".' },
            skip_ocr: { type: 'boolean', description: 'Vision-first default is true; set false only when OCR text is explicitly needed.' },
            ocr: { type: 'boolean', description: 'Opt in to OCR for this screenshot; slower than the image-only path.' },
            include_ocr: { type: 'boolean', description: 'Alias for ocr=true.' },
            include_summary: { type: 'boolean', description: 'Whether to include brief screenshot metadata in the spoken reply.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_desktop_click',
        description: 'Click desktop coordinates using the same Prometheus desktop_click targeting model as the Worker. If the user asks to click the desktop/current screen and a screenshot coordinate or SOM element is available, call this tool immediately. Prefer voice_desktop_window_click when you already have a specific window_id/window_handle.',
        parameters: {
          type: 'object',
          properties: {
            x: { type: 'number', description: 'X coordinate from the screenshot/capture/monitor/virtual coordinate space.' },
            y: { type: 'number', description: 'Y coordinate from the screenshot/capture/monitor/virtual coordinate space.' },
            element: { type: 'number', description: 'Numbered SOM element from a screenshot taken with mode="som".' },
            coordinate_space: { type: 'string', enum: ['capture', 'monitor', 'virtual', 'window'], description: 'Coordinate space. Use capture with screenshot_id when clicking from screenshot pixels.' },
            screenshot_id: { type: 'string', description: 'Screenshot ID from voice_desktop_screenshot. Strongly recommended for capture/SOM clicks.' },
            monitor_index: { type: 'number', description: 'Monitor index for monitor coordinate space.' },
            window_name: { type: 'string', description: 'Optional target window name for window-relative coordinates.' },
            window_handle: { type: 'number', description: 'Optional target window handle for window-relative coordinates.' },
            button: { type: 'string', enum: ['left', 'right'], description: 'Mouse button. Default left.' },
            double_click: { type: 'boolean', description: 'Double click instead of single click. Default false.' },
            modifier: { type: 'string', enum: ['none', 'shift', 'ctrl', 'alt'], default: 'none', description: 'Default none. Only use shift/ctrl/alt when explicitly requested.' },
            verify: { type: 'string', description: 'Optional desktop verification mode supported by the underlying tool.' },
            include_screenshot: { type: 'boolean', description: 'Compatibility alias for capture_after. Default false.' },
            capture_after: { type: 'boolean', description: 'Capture a fresh desktop screenshot preview after clicking. Default false.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_desktop_window_control',
        description: 'Minimize, maximize, restore, or close a desktop window using the same Prometheus desktop_window_control path as the Worker. Prefer this over clicking window chrome.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['minimize', 'maximize', 'restore', 'close'], description: 'Window action to perform.' },
            name: { type: 'string', description: 'Optional app/window title or process name. If omitted, active window is used.' },
            handle: { type: 'number', description: 'Optional exact window handle.' },
            active: { type: 'boolean', description: 'Use the current active window. Default true when name/handle are omitted.' },
            include_screenshot: { type: 'boolean', description: 'Compatibility alias for capture_after. Default false. Minimize/close do not capture.' },
            capture_after: { type: 'boolean', description: 'Capture a fresh window screenshot preview after maximize/restore. Default false.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_desktop_focus_window',
        description: 'Focus one desktop app/window by partial title or process name, then verify the active title/process/monitor and capture a screenshot preview by default. Use for live desktop UI control setup. Do not use for files, shell commands, installs, or durable system changes; hand those to Worker.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Partial window title or process name to focus.' },
            title: { type: 'string', description: 'Window title selector.' },
            window_token: { type: 'string', description: 'Strong window identity token from voice_desktop_list_windows.' },
            window_id: { type: 'string', description: 'Canonical window_id from voice_desktop_list_windows.' },
            window_handle: { type: 'number', description: 'Exact window handle.' },
            app_id: { type: 'string', description: 'Canonical app selector.' },
            include_screenshot: { type: 'boolean', description: 'Capture a verification screenshot after focus. Default true.' },
            skip_ocr: { type: 'boolean', description: 'Vision-first default is true; set false only when OCR text is explicitly needed.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_desktop_launch_app',
        description: 'Launch a native desktop app by app_id or app name and wait for its window. Use only for non-browser desktop apps. NEVER use this for browser, Chrome, Edge, websites, URLs, pages, tabs, Google/search, installers, shell commands, files, or durable system changes; use voice_browser_open or Worker instead.',
        parameters: {
          type: 'object',
          properties: {
            app_id: { type: 'string', description: 'Stable installed app id when known.' },
            app: { type: 'string', description: 'Native app name or executable name, e.g. notepad, calculator, vscode. Do not pass browser/chrome/edge/web/url/search requests here.' },
            wait_ms: { type: 'number', description: 'Max milliseconds to wait for the window. Default 6000.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_desktop_find_app',
        description: 'Look up installed desktop apps by name and return ranked app_id candidates. Use before voice_desktop_launch_app when the app name is ambiguous.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'App name or fuzzy query.' },
            limit: { type: 'number', description: 'Maximum candidates. Default 8.' },
            refresh: { type: 'boolean', description: 'Refresh the installed app inventory before searching. Default false.' },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_desktop_list_windows',
        description: 'List open desktop windows in the canonical Prometheus window model. Use to find window_id/window_handle/app_id before window-scoped desktop control.',
        parameters: {
          type: 'object',
          properties: {
            app_id: { type: 'string', description: 'Optional app_id filter.' },
            process_name: { type: 'string', description: 'Optional process name filter.' },
             title: { type: 'string', description: 'Optional window title filter.' },
             filter: { type: 'string', description: 'Optional title/process/app filter.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_desktop_window_click',
         description: 'Click inside a specific desktop window using window/screenshot coordinates. A follow-up screenshot is opt-in with capture_after=true. If the user asks to click inside an identified app/window, call this tool immediately instead of saying you will. Explicit user-authorized social posts/messages are allowed when the target and content are clear. For file operations, installs, destructive confirmations, purchases/payments, or account settings/security changes, hand off to Worker.',
        parameters: {
          type: 'object',
          properties: {
            window_id: { type: 'string', description: 'Preferred canonical window_id from voice_desktop_list_windows.' },
            window_token: { type: 'string', description: 'Strong window identity token from voice_desktop_list_windows.' },
            window_handle: { type: 'number', description: 'Optional exact window handle from a window screenshot/list.' },
            app_id: { type: 'string', description: 'Optional app_id selector.' },
            title: { type: 'string', description: 'Optional window title selector.' },
            x: { type: 'number', description: 'X coordinate from the relevant screenshot/window.' },
            y: { type: 'number', description: 'Y coordinate from the relevant screenshot/window.' },
            coordinate_space: { type: 'string', enum: ['window', 'capture', 'monitor', 'virtual'], description: 'Coordinate space. Default window.' },
            screenshot_id: { type: 'string', description: 'Optional screenshot_id anchoring the coordinate.' },
            button: { type: 'string', enum: ['left', 'right'], description: 'Mouse button. Default left.' },
            double_click: { type: 'boolean', description: 'Double click instead of single click. Default false.' },
            modifier: { type: 'string', enum: ['none', 'shift', 'ctrl', 'alt'], default: 'none', description: 'Default none. Only use shift/ctrl/alt when explicitly requested.' },
            verify: { type: 'string', description: 'Optional desktop verification mode supported by the underlying tool.' },
             include_screenshot: { type: 'boolean', description: 'Compatibility alias for capture_after. Default false.' },
             capture_after: { type: 'boolean', description: 'Capture a window screenshot preview after clicking. Default false.' },
          },
          required: ['x', 'y'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_desktop_window_type',
         description: 'Type text into a specific focused desktop window. A follow-up screenshot is opt-in with capture_after=true. Use for live app UI input only, including explicitly requested social posts/messages. Do not use for passwords/payment data, file editing, shell commands, destructive submits, or account settings/security changes; hand those to Worker.',
        parameters: {
          type: 'object',
          properties: {
            window_id: { type: 'string' },
            window_token: { type: 'string' },
            window_handle: { type: 'number' },
            app_id: { type: 'string' },
            title: { type: 'string' },
            text: { type: 'string', description: 'Text to type into the target window.' },
            raw: { type: 'boolean', description: 'Use raw typing instead of clipboard paste. Default false.' },
             include_screenshot: { type: 'boolean', description: 'Compatibility alias for capture_after. Default false.' },
             capture_after: { type: 'boolean', description: 'Capture a window screenshot preview after typing. Default false.' },
          },
          required: ['text'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_desktop_window_press_key',
         description: 'Press a key in a specific focused desktop window. A follow-up screenshot is opt-in with capture_after=true. If the user asks to press a key in an app/window, call this tool immediately instead of saying you will. Explicit user-authorized social posts/messages are allowed when pressing the key is the requested submit/send action. For destructive confirmations, installs, file operations, purchases/payments, or account settings/security changes, hand off to Worker.',
        parameters: {
          type: 'object',
          properties: {
            window_id: { type: 'string' },
            window_token: { type: 'string' },
            window_handle: { type: 'number' },
            app_id: { type: 'string' },
            title: { type: 'string' },
            key: { type: 'string', description: 'Key to press, e.g. Enter, Escape, Tab, ArrowDown, PageDown, Backspace.' },
             include_screenshot: { type: 'boolean', description: 'Compatibility alias for capture_after. Default false.' },
             capture_after: { type: 'boolean', description: 'Capture a window screenshot preview after pressing the key. Default false.' },
          },
          required: ['key'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_desktop_window_scroll',
         description: 'Scroll inside a specific desktop window. A follow-up screenshot is opt-in with capture_after=true. If the user asks to scroll an app/window, call this tool immediately instead of saying you will.',
        parameters: {
          type: 'object',
          properties: {
            window_id: { type: 'string' },
            window_token: { type: 'string' },
            window_handle: { type: 'number' },
            app_id: { type: 'string' },
            title: { type: 'string' },
            direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction. Default down.' },
            amount: { type: 'number', description: 'Scroll amount multiplier. Default 1.' },
            x: { type: 'number', description: 'Optional x coordinate to move over before scrolling.' },
            y: { type: 'number', description: 'Optional y coordinate to move over before scrolling.' },
            coordinate_space: { type: 'string', enum: ['window', 'capture', 'monitor', 'virtual'], description: 'Coordinate space for x/y. Default window.' },
            screenshot_id: { type: 'string', description: 'Optional screenshot_id anchoring x/y.' },
             include_screenshot: { type: 'boolean', description: 'Compatibility alias for capture_after. Default false.' },
             capture_after: { type: 'boolean', description: 'Capture a window screenshot preview after scrolling. Default false.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_automation_dashboard',
        description: 'Read-only voice wrapper around automation_dashboard v2. Use for "what is going on", "what are my priorities", "what have the agents done", operator snapshots, scheduled-job/task/watch/team status, and morning/daily automation summaries. Prefer this over Worker handoff for quick internal-state questions. This only reads automation state; use Worker for mutations/control.',
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: 'Max jobs/tasks/watches/events per section. Default 12 for voice, capped at 50.' },
            include_done: { type: 'boolean', description: 'Include completed/cancelled internal watches, not just active watches.' },
            depth: { type: 'string', enum: ['summary', 'full'], description: 'summary is compact; full includes more produced output/result text.' },
            agent_id: { type: 'string', description: 'Optional agent id to focus the snapshot.' },
            include: {
              type: 'array',
              items: { type: 'string', enum: ['agents', 'teams', 'outputs'] },
              description: 'Optional sections to include. Default is all.',
            },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_worker_status',
        description: 'Read the freshest Prometheus worker/run status and current context packet. Use for status/update/progress questions like "what are you doing", "where are we", "what happened", or "how is the worker going". This is read-only and must NOT steer or interrupt the worker.',
        parameters: {
          type: 'object',
          properties: {
            include_recent_events: { type: 'boolean', description: 'Include recent stream/process events. Default true.' },
          },
          additionalProperties: false,
        },
      },
    },

    {
      type: 'function',
      function: {
        name: 'voice_send_screenshot',
        description: 'Capture or reuse a browser/desktop screenshot and deliver it through the origin-aware delivery router. Use only when the user asks to send, share, or show them a screenshot.',
        parameters: {
          type: 'object',
          required: ['source'],
          properties: {
            source: { type: 'string', enum: ['desktop_new', 'desktop_last', 'browser_new', 'browser_last'] },
            target: { type: 'string', enum: ['origin', 'mobile', 'telegram', 'web', 'all'], description: 'Default origin.' },
            caption: { type: 'string' },
            capture: { type: 'string', enum: ['all', 'primary'], description: 'Optional desktop capture mode when source is desktop_new.' },
            monitor_index: { type: 'number', description: 'Optional desktop monitor index when source is desktop_new.' },
            name: { type: 'string', description: 'Optional app/window title or process name to capture when source is desktop_new.' },
            handle: { type: 'number', description: 'Optional exact window handle to capture when source is desktop_new.' },
            active: { type: 'boolean', description: 'Capture the current active window when source is desktop_new.' },
            focus_first: { type: 'boolean', description: 'Focus the target window before capture. Default true for window screenshots.' },
            padding: { type: 'number', description: 'Extra pixels around a window screenshot. Default 8.' },
          },
          additionalProperties: false,
        },
      },
    },
    // â”€â”€ Rich artifact cards (render a visual card in chat while you speak) â”€â”€â”€â”€â”€â”€
    {
      type: 'function',
      function: {
        name: 'show_ui',
        description: 'Unified visual-card wrapper. Render a native card in the app while speaking only the gist. Use action weather, market, stocks, prediction_market, map, sources, comparison, chart, product_carousel, agent_work, run_result, or the live cards currency {from,to,amount}, clock {locations[]}, news {query}, gallery {query}, video {query|url}, sports {league,view?:scores|standings,team?} or {view:player,player}, places {query,near}, product {item,variant?}. For sources/news and product_carousel, pass query and this wrapper performs search, assembly, metadata enrichment, and image caching itself; items are optional when query is present.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['weather', 'market', 'stocks', 'prediction_market', 'map', 'sources', 'comparison', 'chart', 'product_carousel', 'agent_work', 'run_result', 'currency', 'clock', 'news', 'gallery', 'video', 'sports', 'places', 'product'] },
            from: { type: 'string' }, to: { type: 'string' }, amount: { type: 'number' }, locations: { type: 'array', items: { type: 'string' } }, league: { type: 'string' }, view: { type: 'string' }, team: { type: 'string' }, player: { type: 'string' }, near: { type: 'string' }, url: { type: 'string' }, item: { type: 'object' }, variant: { type: 'string' }, places: { type: 'array', items: { type: 'object' } },
            title: { type: 'string' }, source: { type: 'string' }, layout: { type: 'string', enum: ['cards', 'list'] },
            location: { type: 'string' }, latitude: { type: 'number' }, longitude: { type: 'number' }, unit: { type: 'string' }, days: { type: 'number' },
            coins: { type: 'array', items: { type: 'string' } }, symbols: { type: 'array', items: { type: 'string' } }, vs_currency: { type: 'string' }, sparkline: { type: 'boolean' }, range: { type: 'string' },
            query: { type: 'string', description: 'Natural-language lookup query. Sufficient by itself for sources or product_carousel.' }, slug: { type: 'string' }, limit: { type: 'number' }, max_results: { type: 'number' }, merchant: { type: 'string' }, zoom: { type: 'number' }, center: { type: 'object' }, markers: { type: 'array', items: { type: 'object' } },
            items: { type: 'array', items: { type: 'object' }, description: 'Source/news items or product items, depending on action.' },
            columns: { type: 'array', items: { type: 'object' } }, rows: { type: 'array', items: { type: 'object' } }, labelKey: { type: 'string' }, highlightColumn: { type: 'string' },
            chartType: { type: 'string', enum: ['line', 'bar', 'area', 'scatter', 'pie', 'doughnut'] }, series: { type: 'array', items: { type: 'object' } }, xLabel: { type: 'string' }, yLabel: { type: 'string' }, stacked: { type: 'boolean' }, updatedAt: { type: 'string' },
            greeting: { type: 'string' }, subtitle: { type: 'string' }, summaryRows: { type: 'array', items: { type: 'object' } }, priorities: { type: 'array', items: { type: 'object' } }, teams: { type: 'array', items: { type: 'object' } }, activeWork: { type: 'array', items: { type: 'object' } },
            taskId: { type: 'string' }, status: { type: 'string' }, summary: { type: 'string' }, files: { type: 'array', items: {} }, links: { type: 'array', items: { type: 'object' } },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'show_weather',
        description: 'Show a live weather forecast card (Open-Meteo, keyless) in chat and speak the gist. Use for weather/forecast questions. Pass a location name.',
        parameters: { type: 'object', properties: { location: { type: 'string' }, latitude: { type: 'number' }, longitude: { type: 'number' }, unit: { type: 'string', enum: ['F', 'C'] }, days: { type: 'number' } }, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'show_market',
        description: 'Show a live crypto/memecoin price card (CoinGecko, keyless). Use for bitcoin/eth/memecoin prices. Pass tickers or CoinGecko ids.',
        parameters: { type: 'object', required: ['coins'], properties: { coins: { type: 'array', items: { type: 'string' } }, vs_currency: { type: 'string' }, sparkline: { type: 'boolean' } }, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'show_stocks',
        description: 'Show a live stock/ETF/index quote card (Yahoo Finance, keyless). Use for equity prices/watchlists. Pass ticker symbols.',
        parameters: { type: 'object', required: ['symbols'], properties: { symbols: { type: 'array', items: { type: 'string' } }, range: { type: 'string' } }, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'show_prediction_market',
        description: 'Show a Polymarket prediction-market card (keyless, read-only) with outcome probabilities. Use for "odds of X" / prediction-market questions. Pass a query.',
        parameters: { type: 'object', properties: { query: { type: 'string' }, slug: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'show_map',
        description: 'Show a dark, interactive MapLibre map card with location markers. Use for local/place results. Markers take lat/lng or an address; addresses are geocoded keylessly through OpenStreetMap.',
        parameters: { type: 'object', required: ['markers'], properties: { title: { type: 'string' }, center: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } }, zoom: { type: 'number' }, markers: { type: 'array', items: { type: 'object', required: ['label'], properties: { label: { type: 'string' }, lat: { type: 'number' }, lng: { type: 'number' }, address: { type: 'string' }, category: { type: 'string' }, rating: { type: 'number' }, url: { type: 'string' } } } } }, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'show_sources',
        description: 'Show source/news cards. Missing page metadata and preview images are extracted from each URL and cached for reliable display.',
        parameters: { type: 'object', required: ['items'], properties: { title: { type: 'string' }, layout: { type: 'string', enum: ['cards', 'list'] }, items: { type: 'array', items: { type: 'object', required: ['url'], properties: { title: { type: 'string' }, publisher: { type: 'string' }, url: { type: 'string' }, imageUrl: { type: 'string' }, imagePath: { type: 'string' }, snippet: { type: 'string' }, publishedAt: { type: 'string' }, badge: { type: 'string' } } } } }, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'show_comparison',
        description: 'Show a side-by-side comparison table you assemble. Use to compare options/products/plans.',
        parameters: { type: 'object', required: ['columns', 'rows'], properties: { title: { type: 'string' }, columns: { type: 'array', items: { type: 'object', required: ['key', 'label'], properties: { key: { type: 'string' }, label: { type: 'string' } } } }, rows: { type: 'array', items: { type: 'object' } }, labelKey: { type: 'string' }, highlightColumn: { type: 'string' } }, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'show_chart',
        description: 'Show an interactive line, area, bar, scatter, pie, or doughnut chart from numeric data. Prefer series[].points[] with {x,y}; legacy series[].data[] is normalized for compatibility. Include source and updatedAt for live data.',
        parameters: { type: 'object', required: ['series'], properties: { title: { type: 'string' }, chartType: { type: 'string', enum: ['line', 'bar', 'area', 'scatter', 'pie', 'doughnut'] }, series: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, color: { type: 'string' }, points: { type: 'array', items: { type: 'object', required: ['x', 'y'], properties: { x: {}, y: { type: 'number' } } } }, data: { type: 'array', description: 'Legacy alias for points.', items: { type: 'object' } } } } }, xLabel: { type: 'string' }, yLabel: { type: 'string' }, unit: { type: 'string' }, stacked: { type: 'boolean' }, source: { type: 'string' }, updatedAt: { type: 'string' } }, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'show_product_carousel',
        description: 'Show product cards. Missing price/rating/review/image metadata is extracted from each product URL and images are cached locally.',
        parameters: { type: 'object', required: ['items'], properties: { title: { type: 'string' }, source: { type: 'string' }, items: { type: 'array', items: { type: 'object', required: ['title', 'productUrl'], properties: { title: { type: 'string' }, price: { type: 'string' }, listPrice: { type: 'string' }, description: { type: 'string' }, rating: { type: 'number' }, reviews: { type: 'number' }, reviewCount: { type: 'number' }, tag: { type: 'string' }, badge: { type: 'string' }, imageUrl: { type: 'string' }, imagePath: { type: 'string' }, productUrl: { type: 'string' }, merchant: { type: 'string' }, availability: { type: 'string' }, seller: { type: 'string' }, sku: { type: 'string' }, asin: { type: 'string' }, confidence: { type: 'number' } } } } }, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'show_agent_work',
        description: 'Show an operator-snapshot card (greeting, summary rows, priorities, teams, active work). Prefer voice_automation_dashboard to GATHER the data first, then render it here.',
        parameters: { type: 'object', properties: { greeting: { type: 'string' }, title: { type: 'string' }, subtitle: { type: 'string' }, summaryRows: { type: 'array', items: { type: 'object', properties: { icon: { type: 'string' }, title: { type: 'string' }, subtitle: { type: 'string' } } } }, priorities: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, subtitle: { type: 'string' }, status: { type: 'string' }, taskId: { type: 'string' } } } }, teams: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, detail: { type: 'string' }, status: { type: 'string' } } } }, activeWork: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, status: { type: 'string' }, progressLabel: { type: 'string' }, taskId: { type: 'string' } } } } }, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'show_run_result',
        description: 'Show a finished-task result card (summary, files, links) you assemble.',
        parameters: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, taskId: { type: 'string' }, status: { type: 'string' }, summary: { type: 'string' }, files: { type: 'array', items: {} }, links: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, href: { type: 'string' } } } } }, additionalProperties: false },
      },
    },
    // â”€â”€ Image & Video generation â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    {
      type: 'function',
      function: {
        name: 'voice_generate_image',
        description: 'Generate one or more raster images from a text prompt using OpenAI GPT image models or xAI Grok Imagine. Use background="transparent" and output_format="png" for true alpha transparency. For separate options/variations set count > 1. Supports reference images for editing/style transfer. Use when the user asks to generate, create, draw, or make an image/picture/photo. Hand off to Worker for creative canvas/HyperFrames/video timeline work.',
        parameters: {
          type: 'object',
          required: ['prompt'],
          properties: {
            prompt: { type: 'string', description: 'Text prompt describing the image(s) to generate. For count > 1, specify each output should be a separate standalone image.' },
            reference_images: {
              type: 'array',
              items: { type: 'string' },
              maxItems: 16,
              description: 'Optional reference images as local/workspace file paths, HTTPS URLs, or data URLs. Sent as actual image inputs for reference/edit generation.',
            },
            aspect_ratio: { type: 'string', enum: ['landscape', 'square', 'portrait'], description: 'Desired image aspect ratio.' },
            count: { type: 'integer', minimum: 1, maximum: 4, description: 'How many separate image outputs to generate (1-4). Use > 1 for options or variations.' },
            provider: { type: 'string', enum: ['auto', 'openai', 'openai_codex', 'xai'], description: 'Provider override. auto picks the best available. Use xai for Grok Imagine.' },
            model: { type: 'string', description: 'Optional model override, e.g. gpt-image-2-medium or grok-imagine-image-2.0.' },
            background: { type: 'string', enum: ['transparent', 'opaque', 'auto'], description: 'Background mode. Use transparent for real alpha; Prometheus also infers this when the prompt asks for a transparent/no background sprite or cutout.' },
            output_format: { type: 'string', enum: ['png', 'jpeg', 'webp'], description: 'Output format. Transparency requires png or webp; png is used when transparent is requested.' },
            quality: { type: 'string', enum: ['low', 'medium', 'high', 'auto'], description: 'Image generation quality.' },
            output_dir: { type: 'string', description: 'Optional workspace-relative output directory. Default: generated/images.' },
            save_to_workspace: { type: 'boolean', description: 'If false, keep the image only in Prometheus cache.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'voice_generate_video',
        description: 'Generate a short AI video (MP4) using xAI Grok Imagine Video. Supports text-to-video, image-to-video, reference-to-video, video editing, and video extension. Use when the user asks to generate, create, or make a video/clip/animation. Hand off to Worker for HyperFrames/timeline/multi-clip editing work.',
        parameters: {
          type: 'object',
          required: ['prompt'],
          properties: {
            prompt: { type: 'string', description: 'Text prompt describing the video to generate, edit, or extend.' },
            image: { type: 'string', description: 'Optional source image path, URL, or data URL for image-to-video.' },
            reference_images: {
              type: 'array',
              items: { type: 'string' },
              maxItems: 7,
              description: 'Optional reference images as local/workspace paths, HTTPS URLs, or data URLs for reference-to-video.',
            },
            video: { type: 'string', description: 'Optional source video path, URL, or data URL for edit/extend modes.' },
            mode: { type: 'string', enum: ['generate', 'edit', 'extend'], description: 'Video request mode. Defaults to generate, or edit when video is provided.' },
            aspect_ratio: { type: 'string', enum: ['landscape', 'square', 'portrait'], description: 'Desired video aspect ratio.' },
            duration: { type: 'number', minimum: 1, maximum: 15, description: 'Video duration in seconds. xAI supports 1-15 for generation, max 10 for reference/extension.' },
            resolution: { type: 'string', enum: ['480p', '720p'], description: 'Video resolution.' },
            provider: { type: 'string', enum: ['auto', 'xai'], description: 'Provider override. Default auto; use xai for Grok Imagine Video.' },
            model: { type: 'string', description: 'Optional video model override, e.g. grok-imagine-video.' },
            output_dir: { type: 'string', description: 'Optional workspace-relative output directory. Default: generated/videos.' },
            save_to_workspace: { type: 'boolean', description: 'If false, keep the video only in Prometheus cache.' },
          },
          additionalProperties: false,
        },
      },
    },
  ];
  return tools.filter((tool: any) => {
    const name = String(tool?.function?.name || tool?.name || '');
    return only ? only.has(name) : !VOICE_HIDDEN_COMPAT_TOOL_NAMES.has(name);
  });
}
