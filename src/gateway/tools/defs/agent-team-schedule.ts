import { schedulePrecheckSchema } from '../../scheduling/schedule-precheck';
import { USER_PLAN_INSTRUCTION } from '../../../runtime/operating-instructions';

// src/gateway/tools/defs/agent-team-schedule.ts
// Tool definitions for agent management, team collaboration, and scheduling.

export function getAgentTeamScheduleTools(): any[] {
  return [
    {
      type: 'function' as const,
      function: {
        name: 'agent_ops',
        description: 'Unified agent lifecycle wrapper for listing, inspecting, creating/spawning, updating, deleting, and deploying analysis teams. For update, name and reasoning_effort are independent fields and may be changed separately or together.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['spawn', 'list', 'info', 'update', 'delete', 'deploy_analysis_team'] },
            subagent_id: { type: 'string' },
            agent_id: { type: 'string' },
            task_prompt: { type: 'string' },
            run_now: { type: 'boolean' },
            from_role: { type: 'string', enum: ['planner', 'orchestrator', 'researcher', 'analyst', 'builder', 'operator', 'verifier'] },
            specialization: { type: 'string' },
            create_if_missing: { type: 'object' },
            context_data: { type: 'object' },
            patch: {
              type: 'object',
              description: 'For action="update": fields to update. These are flattened into agent_update. Top-level aliases are also accepted.',
              properties: {
                name: { type: 'string' },
                description: { type: 'string' },
                system_instructions: { type: 'string' },
                heartbeat_instructions: { type: 'string' },
                model: { type: 'string' },
                reasoning_effort: { type: 'string', enum: ['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], description: 'Reasoning override. Independent of name/model; empty clears it.' },
                max_steps: { type: 'number' },
                maxSteps: { type: 'number' },
                timeout_ms: { type: 'number' },
                timeoutMs: { type: 'number' },
                constraints: { type: 'array', items: { type: 'string' } },
                success_criteria: { type: 'string' },
                allowed_tools: { type: 'array', items: { type: 'string' } },
                forbidden_tools: { type: 'array', items: { type: 'string' } },
                allowed_work_paths: { type: 'array', items: { type: 'string' } },
                execution_workspace: { type: 'string' },
              },
            },
            confirm: { type: 'boolean' },
            goal: { type: 'string' },
            context: { type: 'string' },
            name: { type: 'string', description: 'For action="update": new display name.' },
            description: { type: 'string', description: 'For action="update": new description.' },
            model: { type: 'string', description: 'For action="update": explicit model route.' },
            reasoning_effort: { type: 'string', enum: ['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], description: 'For action="update": reasoning override, independent of name/model. Empty clears it.' },
            max_steps: { type: 'number', description: 'For action="update": maximum tool steps.' },
            timeout_ms: { type: 'number', description: 'For action="update": timeout in milliseconds.' },
          },
        },
      },
    },
    {
      type: 'function' as const,
      function: {
        name: 'agent_chat_ops',
        description:
          'Unified standalone-agent communication wrapper. Prefer action="chat" for persistent conversation, "delegate" to create exactly one formal background task, "steer" to guide an existing task, and "send_mailbox" to deliver without starting work. ' +
          'A delegate assignment must describe the work itself; the tool already creates the task.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['chat', 'delegate', 'steer', 'send_mailbox'] },
            agent_id: { type: 'string' },
            subagent_id: { type: 'string' },
            assignment: { type: 'string', description: 'For delegate: direct executable work. Do not say create/start/spawn a task; this call already creates it.' },
            message: { type: 'string', description: 'For chat, steer, or mailbox delivery. Legacy alias for delegate assignment.' },
            task_prompt: { type: 'string', description: 'Legacy alias for assignment.' },
            context: { type: 'string' },
            task_id: { type: 'string', description: 'Required for steer; identifies the existing task to guide.' },
            target_type: { type: 'string', enum: ['standalone_subagent', 'team_member', 'team_manager'] },
            team_id: { type: 'string' },
            request_turn: { type: 'boolean' },
            background: { type: 'boolean' },
            user_label: { type: 'string' },
            force_new_task: { type: 'boolean', description: 'For delegate only: true only when the user explicitly requested separate parallel work.' },
            timeout_ms: { type: 'number' },
          },
        },
      },
    },
    {
      type: 'function' as const,
      function: {
        name: 'team_ops_wrapper',
        description: 'Unified managed-team wrapper for team lifecycle, goals, context refs, dispatches, chat, and member result coordination.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['manage', 'manage_goal', 'manage_context_ref', 'update_goal', 'reply', 'post_chat', 'message_main', 'dispatch', 'request_member_turn', 'get_agent_result', 'escalation'] },
            team_action: { type: 'string', description: 'Sub-action for action="manage", e.g. list/create/start/dispatch/pause/resume/delete.' },
            team_id: { type: 'string' },
            teamId: { type: 'string' },
            agent_id: { type: 'string' },
            subagent_id: { type: 'string' },
            task: { type: 'string' },
            task_prompt: { type: 'string' },
            message: { type: 'string' },
            content: { type: 'string' },
            goal: { type: 'string' },
            context: { type: 'string' },
            name: { type: 'string' },
            description: { type: 'string' },
            purpose: { type: 'string' },
            team_context: { type: 'string' },
            manager_system_prompt: { type: 'string' },
            manager_model: { type: 'string' },
            review_trigger: { type: 'string', enum: ['after_each_run', 'after_all_runs', 'daily', 'manual'] },
            subagent_ids: { type: 'array', items: { type: 'string' } },
            add_subagent_ids: { type: 'array', items: { type: 'string' } },
            remove_subagent_ids: { type: 'array', items: { type: 'string' } },
            allowed_work_paths: { type: 'array', items: { type: 'string' } },
            work_dir: { type: 'string', description: 'Project working directory for member and manager turns (inside the main workspace or allowed_work_paths). Relative file paths resolve here.' },
            clear_work_dir: { type: 'boolean' },
            kickoff_initial_review: { type: 'boolean' },
            kickoff_after_seconds: { type: 'number' },
            ref: { type: 'string' },
            request_id: { type: 'string' },
            task_id: { type: 'string', description: 'get_agent_result: background task_id returned by dispatch. If omitted, pass agent_id/subagent_id and the member\'s latest dispatch in this team is used.' },
            block: { type: 'boolean', description: 'get_agent_result: wait for a running task (default true).' },
            timeout_ms: { type: 'number', description: 'get_agent_result: max wait when block=true.' },
            confirm: { type: 'boolean' },
            delete_agents: { type: 'boolean' },
            background: { type: 'boolean', description: 'dispatch only. Default: true when called from main chat (returns task_id immediately; poll with get_agent_result), false inside the team manager. Pass false to block until the member finishes.' },
            escalation_action: { type: 'string', enum: ['list', 'dismiss', 'escalate_to_user', 'answered'], description: 'For action="escalation". list (team_id optional: all teams when omitted), dismiss, escalate_to_user, or answered. Needs message_id for the last three.' },
            message_id: { type: 'string', description: 'For action="escalation": the escalation id from list.' },
            note: { type: 'string', description: 'For action="escalation" with dismiss, escalate_to_user, or answered: optional reason, posted to the team chat as Main Agent when the escalation changes. Ignored for list.' },
            value: { type: 'string', description: 'manage_goal value, e.g. the new focus text for team_action="set_focus".' },
          },
        },
      },
    },
    {
      type: 'function' as const,
      function: {
        name: 'team_collab_ops',
        description: 'Team member collaboration (always available inside a team member turn): message the manager or a teammate, ask for context/help, share an artifact, update your status, propose a plan item (update_goal), or post to the whole team room (post_chat).',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['talk_manager', 'request_context', 'request_manager_help', 'talk_teammate', 'share_artifact', 'update_status', 'update_goal', 'post_chat'] },
            team_id: { type: 'string' },
            teammate_id: { type: 'string' },
            agent_id: { type: 'string' },
            message: { type: 'string' },
            request: { type: 'string' },
            context: { type: 'string' },
            artifact: { type: 'object' },
            status: { type: 'string', description: 'update_status: running, blocked, waiting_for_context, ready, or done. update_goal: active, completed, blocked, or dropped.' },
            goal_id: { type: 'string', description: 'update_goal: existing plan item id to update; omit to propose a new one.' },
            description: { type: 'string', description: 'update_goal: plan item description.' },
            priority: { type: 'string', enum: ['high', 'medium', 'low'] },
            reason: { type: 'string', description: 'update_goal: why this plan item is proposed or changed.' },
          },
        },
      },
    },
    // Modular subagent spawning — create custom specialists on the fly
    {
      type: 'function' as const,
      function: {
        name: 'spawn_subagent',
        description:
          'Create and spawn a specialized sub-agent for a specific task. Define the subagent\'s tools, constraints, and instructions dynamically. ' +
          'Perfect for delegating research, analysis, or data extraction to a constrained secondary agent. ' +
          'Set run_now=false to create/ensure an agent without executing it. ' +
          'Subagent configs are persisted and reusable (you can call the same subagent_id again later).',
        parameters: {
          type: 'object',
          required: ['subagent_id'],
          properties: {
            subagent_id: {
              type: 'string',
              description: 'Unique identifier for this subagent (e.g., "news_researcher_v1", "article_analyzer"). Use persistent names so you can call it again.',
            },
            from_role: {
              type: 'string',
              enum: ['planner', 'orchestrator', 'researcher', 'analyst', 'builder', 'operator', 'verifier'],
              description: 'Hydrate this agent from the role registry instead of writing a full create_if_missing. The registry provides a battle-tested base prompt and tool set for this role type. Combine with specialization for domain focus.',
            },
            specialization: {
              type: 'string',
              description: 'Concrete standalone specialization when using from_role. If the agent is later added to a team, this can become its team role. E.g. "Prospect Researcher: finds local small-business leads from maps/directories/search."',
            },
            personality_style: {
              type: 'string',
              description: 'Optional personality preset for newly created agents: steady, spark, austere, mentor, operator, critic, creative. Leave blank to let Prometheus choose from role and assignment.',
            },
            name_style: {
              type: 'string',
              description: 'Optional naming hint for newly created agents. Use natural, grounded human-like names; avoid gimmicks.',
            },
            task_prompt: {
              type: 'string',
              description: 'The specific task for this subagent to complete. Required when run_now=true.',
            },
            run_now: {
              type: 'boolean',
              description: 'If false, only create/ensure the subagent exists and do not execute a task (default true).',
            },
            context_data: {
              type: 'object',
              description: 'Optional context to pass to the subagent: snapshots, URLs, previously extracted text, etc.',
            },
            create_if_missing: {
              type: 'object',
              description: 'If subagent does not exist, create it with these specifications. Standalone subagent configs are saved globally; team-assigned identity files live under workspace/teams/<teamId>/subagents/ and appear in the Agents panel.',
              properties: {
                name: {
                  type: 'string',
                  description: 'Optional display name shown in the Agents panel and Teams UI. If omitted, Prometheus generates a tasteful human name for the agent.',
                },
                identity: {
                  type: 'object',
                  description: 'Optional explicit name/personality identity block. If omitted, Prometheus generates one from role, specialization, and assignment.',
                },
                personality_style: {
                  type: 'string',
                  description: 'Optional personality preset: steady, spark, austere, mentor, operator, critic, creative.',
                },
                name_style: {
                  type: 'string',
                  description: 'Optional naming hint. Keep names grounded and non-gimmicky.',
                },
                description: {
                  type: 'string',
                  description: 'What this subagent specializes in. Shown in the Agents panel.',
                },
                teamRole: {
                  type: 'string',
                  description: 'Team-specific role title, e.g. "Website/SEO Qualifier" or "Lead Enricher".',
                },
                teamAssignment: {
                  type: 'string',
                  description: 'Optional team-specific mission. Leave blank for standalone one-off subagents; use system_instructions/description for normal standalone identity.',
                },
                executionWorkspace: {
                  type: 'string',
                  description: 'Optional default working directory for this agent. Relative paths resolve inside the main workspace. Must be inside allowedWorkPaths.',
                },
                execution_workspace: {
                  type: 'string',
                  description: 'Alias for executionWorkspace.',
                },
                allowedWorkPaths: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Workspace roots this agent may read/write/run commands in. Defaults to the main workspace. Relative paths resolve inside the main workspace; absolute paths are allowed when intentionally granted.',
                },
                allowed_work_paths: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Alias for allowedWorkPaths.',
                },
                allowed_tools: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Optional minimal-agent allowlist of exact tool names, e.g. ["workspace_read","workspace_run","write_note"]. Leave empty (default) for the full main-chat tool system: core tools plus automatic and on-demand category activation. When set, the agent only ever sees these tools; their categories load automatically.',
                },
                forbidden_tools: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Explicit tool blacklist (e.g., ["run_command", "create_file"])',
                },
                skillIds: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Installed skill IDs to attach to this subagent. The runtime will remind the agent to skill_read relevant attached skills before work.',
                },
                context_refs: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['title', 'content'],
                    properties: {
                      title: { type: 'string', description: 'Short title for this context card' },
                      content: { type: 'string', description: 'Context content to attach to the subagent profile' },
                    },
                  },
                  description: 'Context reference cards to attach when creating this subagent. These are the same context refs shown in the Agents UI.',
                },
                system_instructions: {
                  type: 'string',
                  description: 'Full identity and operating instructions for this agent. Written to AGENT.md and used every time the agent runs.',
                },
                heartbeat_instructions: {
                  type: 'string',
                  description: 'Written to HEARTBEAT.md. Used by this agent heartbeat when enabled. Include what to check, what to do, when to stop, and the rule: if no action was taken or nothing applies, reply exactly HEARTBEAT_OK and nothing else.',
                },
                constraints: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Hard rules the subagent MUST follow',
                },
                success_criteria: {
                  type: 'string',
                  description: 'When to consider the task complete',
                },
                max_steps: {
                  type: 'number',
                  description: 'Maximum tool calls before stopping (default 20)',
                },
                timeout_ms: {
                  type: 'number',
                  description: 'Max milliseconds to wait (default 300000 = 5 min)',
                },
                model: {
                  type: 'string',
                  description: 'Optional model override for this subagent',
                },
                reasoning_effort: {
                  type: 'string',
                  enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
                  description: 'Optional provider/model-aware reasoning effort for this subagent.',
                },
                is_team_manager: {
                  type: 'boolean',
                  description: 'Set true if this agent is a team manager (orchestrator). Marks isTeamManager=true in config.json so it appears at the top of its team in the Agents panel.',
                },
              },
              required: ['description', 'system_instructions', 'constraints', 'success_criteria'],
            },
          },
        },
      },
    },
    // ── Agent Tools ───────────────────────────────────────────────────────────
    {
      type: 'function' as const,
      function: {
        name: 'agent_list',
        description: 'List all configured sub-agents in this workspace. Always call this first before spawning or referencing any agent — it returns their IDs, descriptions, and capabilities.',
        parameters: {
          type: 'object',
          required: [],
          properties: {},
        },
      },
    },
    {
      type: 'function' as const,
      function: {
        name: 'agent_info',
        description: 'Get full details about a specific configured agent by ID — its instructions, tool access, constraints, and schedule.',
        parameters: {
          type: 'object',
          required: ['agent_id'],
          properties: {
            agent_id: { type: 'string', description: 'The agent ID to look up (get IDs from agent_list first)' },
          },
        },
      },
    },
    {
      type: 'function' as const,
      function: {
        name: 'agent_update',
        description:
          'Directly update a configured spawn_subagent profile without asking the agent to edit files itself. ' +
              'Use agent_list first to get the exact agent_id. Supports renaming, reasoning-effort changes, description/instruction updates, model/max-step settings, and heartbeat instructions. Name and reasoning_effort are independent and may be changed separately or together. ' +
          'This keeps config.json, AGENT.md, and the Agents UI in sync for dynamic subagents.',
        parameters: {
          type: 'object',
          required: ['agent_id'],
          properties: {
            agent_id: { type: 'string', description: 'The dynamic subagent ID to update (get IDs from agent_list first)' },
            name: { type: 'string', description: 'New display name shown in Agents and Teams UI' },
            pet: { type: 'string', description: 'Pixel pet avatar id shown for this agent in the UI: byte, ember, hoot, wisp, beetle, kit, ribbit, noir, mallow, pip, shroom, gloop. Empty string resets to auto.' },
            description: { type: 'string', description: 'New short description / specialty summary' },
            system_instructions: { type: 'string', description: 'Full replacement instructions for AGENT.md' },
            heartbeat_instructions: { type: 'string', description: 'Full replacement content for HEARTBEAT.md. Must include the HEARTBEAT_OK silence rule for no-op heartbeats.' },
            executionWorkspace: { type: 'string', description: 'Default working directory for this agent. Must be inside allowedWorkPaths.' },
            execution_workspace: { type: 'string', description: 'Alias for executionWorkspace.' },
            allowedWorkPaths: { type: 'array', items: { type: 'string' }, description: 'Full replacement allowed work roots. Defaults include the main workspace; relative paths resolve inside it.' },
            allowed_work_paths: { type: 'array', items: { type: 'string' }, description: 'Alias for allowedWorkPaths.' },
            constraints: { type: 'array', items: { type: 'string' }, description: 'Full replacement constraints list' },
            success_criteria: { type: 'string', description: 'Full replacement success criteria' },
            allowed_tools: { type: 'array', items: { type: 'string' }, description: 'Full replacement minimal-agent allowlist of exact tool names. Empty array = full main-chat tool system.' },
            forbidden_tools: { type: 'array', items: { type: 'string' }, description: 'Full replacement explicit blacklist' },
            skillIds: { type: 'array', items: { type: 'string' }, description: 'Full replacement list of installed skill IDs attached to this subagent' },
            context_refs: {
              type: 'object',
              description: 'Update attached context refs. Use add:[{title,content}], update:[{id,title?,content?}], delete:[id], or replace:[{title,content}]. agent_info/agent_update return context ref IDs.',
              properties: {
                add: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['title', 'content'],
                    properties: {
                      title: { type: 'string' },
                      content: { type: 'string' },
                    },
                  },
                  description: 'Context refs to append',
                },
                update: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['id'],
                    properties: {
                      id: { type: 'string' },
                      title: { type: 'string' },
                      content: { type: 'string' },
                    },
                  },
                  description: 'Existing context refs to update by ID',
                },
                delete: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Context ref IDs to remove',
                },
                replace: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['title', 'content'],
                    properties: {
                      title: { type: 'string' },
                      content: { type: 'string' },
                    },
                  },
                  description: 'Replace all existing context refs with this list',
                },
              },
            },
            model: { type: 'string', description: 'Optional model override; pass an empty string to clear' },
            reasoning_effort: { type: 'string', enum: ['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], description: 'Optional reasoning override, independent of name/model; pass an empty string to clear' },
            max_steps: { type: 'number', description: 'Maximum tool calls before stopping' },
            timeout_ms: { type: 'number', description: 'Max milliseconds to wait' },
            teamRole: { type: 'string', description: 'Team-specific role title' },
            teamAssignment: { type: 'string', description: 'Team-specific assignment / mission' },
            identity: { type: 'object', description: 'Full or partial replacement identity/personality block' },
            personality_style: { type: 'string', description: 'Regenerate personality from preset: steady, spark, austere, mentor, operator, critic, creative' },
            name_style: { type: 'string', description: 'Naming hint used when regenerating identity' },
          },
        },
      },
    },
    {
      type: 'function' as const,
      function: {
        name: 'delete_agent',
        description:
          'Permanently delete a subagent from the system. Removes the agent from config, cleans up its workspace directory, ' +
          'removes it from any managed teams, and deletes its scheduled jobs. ' +
          'Cannot delete the default main agent. Use agent_list() first to confirm the agent ID.',
        parameters: {
          type: 'object',
          required: ['agent_id', 'confirm'],
          properties: {
            agent_id: { type: 'string', description: 'ID of the agent to delete (from agent_list)' },
            confirm: { type: 'boolean', description: 'Must be true to confirm deletion — prevents accidental removal' },
          },
        },
      },
    },
    // ── Agent-to-Agent Messaging Tools ─────────────────────────────────────────
    {
      type: 'function',
      function: {
        name: 'talk_to_subagent',
        description: 'Send a direct message to a specific subagent on your team. The message is queued and delivered to that agent. If the agent is paused waiting for manager input, this resumes it. Use this to give instructions, share findings, pass data, or redirect an agent mid-pipeline. Only works inside team dispatches.',
        parameters: {
          type: 'object',
          required: ['agent_id', 'message'],
          properties: {
            agent_id: { type: 'string', description: 'ID of the subagent to message (e.g. "post_writer_v1")' },
            message: { type: 'string', description: 'Message to deliver to the agent. Include all context they need.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'message_subagent',
        description:
          'Delegate direct executable work by creating exactly ONE new background task for a standalone subagent, then return its task id immediately. ' +
          'Calling this tool already creates and starts the task. The assignment must tell the worker what to perform; never tell it to create, start, spawn, launch, or delegate another task/run. ' +
          'BAD assignment: "Create a new task to fix the plane." GOOD assignment: "Fix the plane controls and verify the Vita build." ' +
          'Do not use this to add or change instructions on an existing run; inspect it and use agent_run_ops(action="steer") instead. ' +
          'Use this when the user wants the main chat agent to hand work or a question to an existing standalone subagent as a peer while main chat continues. ' +
          'The subagent working conversation and final result stay in the subagent task panel, not the main chat. This is not team dispatch and only works for subagents that are not assigned to a managed team. Call agent_list() first if you are unsure of the ID.',
        parameters: {
          type: 'object',
          required: ['agent_id'],
          properties: {
            agent_id: { type: 'string', description: 'ID of the standalone subagent receiving the task.' },
            assignment: { type: 'string', description: 'Preferred. Direct executable work for the already-created task; omit task-creation lifecycle language.' },
            message: { type: 'string', description: 'Legacy alias for assignment.' },
            context: { type: 'string', description: 'Optional additional context from the main chat.' },
            force_new_task: { type: 'boolean', description: 'Required true when this agent already has an active run and the user explicitly requested separate parallel work.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'chat_with_subagent',
        description:
          'Have a normal conversational chat turn with an existing standalone non-team subagent and wait for its reply. ' +
          'This uses the persistent Subagents chat thread, not a one-off task dispatch. Use it for check-ins, status questions, lightweight collaboration, greetings, planning, or follow-up discussion. ' +
          'For background task handoff use message_subagent instead. For team members use agent_message_send or agent_turn_request with target_type="team_member".',
        parameters: {
          type: 'object',
          required: ['agent_id', 'message'],
          properties: {
            agent_id: { type: 'string', description: 'ID of the standalone non-team subagent to chat with.' },
            message: { type: 'string', description: 'Conversational message to send.' },
            context: { type: 'string', description: 'Optional extra context to include below the message.' },
            timeout_ms: { type: 'number', description: 'How long to wait for the reply. Default 300000, max 1800000.' },
            user_label: { type: 'string', description: 'Optional label shown to the subagent, default "Main Agent".' },
            include_history: { type: 'boolean', description: 'Include recent thread history. Default false.' },
            history_limit: { type: 'number', description: 'History turns when included. Default 3, max 20.' },
            include_thinking: { type: 'boolean', description: 'Include model thinking when available. Default false.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'agent_message_send',
        description:
          'Send a mailbox/direct-chat message to another agent without forcing it to be a formal task. ' +
          'Targets standalone subagents, team members, or a team manager. By default this only delivers/queues the message; set request_turn=true when you want the target to reply now. ' +
          'Set background=true with request_turn=true to wake/run the target asynchronously where supported.',
        parameters: {
          type: 'object',
          required: ['target_type', 'message'],
          properties: {
            target_type: {
              type: 'string',
              enum: ['standalone_subagent', 'team_member', 'team_manager'],
              description: 'Destination kind. standalone_subagent requires agent_id. team_member requires team_id and agent_id. team_manager requires team_id.',
            },
            agent_id: { type: 'string', description: 'Target agent ID for standalone_subagent or team_member.' },
            team_id: { type: 'string', description: 'Target team ID for team_member or team_manager.' },
            message: { type: 'string', description: 'Message to deliver.' },
            context: { type: 'string', description: 'Optional extra context appended below the message.' },
            request_turn: { type: 'boolean', description: 'If true, ask/wake the target to answer. Default false.' },
            background: { type: 'boolean', description: 'With request_turn=true, start the reply turn asynchronously when supported.' },
            delay_ms: { type: 'number', description: 'Optional delay before a background team-member direct wake.' },
            timeout_ms: { type: 'number', description: 'Max wait for synchronous standalone chats. Default 300000, max 1800000.' },
            user_label: { type: 'string', description: 'Optional sender label. Default "Main Agent".' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'agent_turn_request',
        description:
          'Ask another agent to take a conversational turn and reply. This is the compact send+reply shortcut for agent chat, not a formal execution dispatch. ' +
          'Use standalone_subagent for the persistent Subagents chat thread, team_member for a team direct thread, or team_manager for a direct manager thread.',
        parameters: {
          type: 'object',
          required: ['target_type', 'prompt'],
          properties: {
            target_type: {
              type: 'string',
              enum: ['standalone_subagent', 'team_member', 'team_manager'],
              description: 'Destination kind. standalone_subagent requires agent_id. team_member requires team_id and agent_id. team_manager requires team_id.',
            },
            agent_id: { type: 'string', description: 'Target agent ID for standalone_subagent or team_member.' },
            team_id: { type: 'string', description: 'Target team ID for team_member or team_manager.' },
            prompt: { type: 'string', description: 'What the target should respond to.' },
            context: { type: 'string', description: 'Optional extra context appended below the prompt.' },
            background: { type: 'boolean', description: 'For team member/manager targets, request the reply asynchronously.' },
            delay_ms: { type: 'number', description: 'Optional delay before a background team-member direct wake.' },
            timeout_ms: { type: 'number', description: 'Max wait for synchronous standalone chats. Default 300000, max 1800000.' },
            user_label: { type: 'string', description: 'Optional sender label. Default "Main Agent".' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'agent_reply_wait',
        description:
          'Wait for or poll replies from an agent chat/thread after a known timestamp. Use after agent_message_send(... request_turn=true/background=true) or when a heartbeat wants to check whether a target replied. ' +
          'For background task ids returned by message_subagent, dispatch_team_agent, or request_team_member_turn, use get_agent_result instead.',
        parameters: {
          type: 'object',
          required: ['target_type'],
          properties: {
            target_type: {
              type: 'string',
              enum: ['standalone_subagent', 'team_member', 'team_manager'],
              description: 'Thread kind to poll.',
            },
            agent_id: { type: 'string', description: 'Standalone subagent ID or team member agent ID.' },
            team_id: { type: 'string', description: 'Team ID for team_member or team_manager.' },
            thread_id: { type: 'string', description: 'Optional team direct thread id. Omit to read all matching replies after after_ts.' },
            after_ts: { type: 'number', description: 'Only return replies newer than this timestamp. Use after_ts from agent_message_send or agent_turn_request results.' },
            block: { type: 'boolean', description: 'If true, wait until a reply arrives or timeout. Default true.' },
            timeout_ms: { type: 'number', description: 'Max wait when block=true. Default 30000, max 1800000.' },
            poll_ms: { type: 'number', description: 'Polling interval when block=true. Default 1000.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'agent_thread_watch',
        description:
          'Create a lightweight watch descriptor for an agent conversation thread, or block once like agent_reply_wait when block=true. ' +
          'Use the returned fields from a heartbeat or scheduled job to poll with agent_reply_wait. For durable task completion watches, use internal_watch with task ids.',
        parameters: {
          type: 'object',
          required: ['target_type'],
          properties: {
            target_type: {
              type: 'string',
              enum: ['standalone_subagent', 'team_member', 'team_manager'],
              description: 'Thread kind to watch.',
            },
            agent_id: { type: 'string', description: 'Standalone subagent ID or team member agent ID.' },
            team_id: { type: 'string', description: 'Team ID for team_member or team_manager.' },
            thread_id: { type: 'string', description: 'Optional team direct thread id.' },
            after_ts: { type: 'number', description: 'Watch replies newer than this timestamp. Defaults to now.' },
            watch_id: { type: 'string', description: 'Optional caller-chosen watch id.' },
            block: { type: 'boolean', description: 'If true, perform a bounded wait immediately instead of only returning a descriptor.' },
            timeout_ms: { type: 'number', description: 'Max wait when block=true. Default 30000, max 1800000.' },
            poll_ms: { type: 'number', description: 'Polling interval when block=true. Default 1000.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'talk_to_manager',
        description: 'Send a message to your team manager. The message is also posted as a visible team chat bubble so the room stays legible. Use this to report blockers, share findings, request a new task, or ask for clarification. Set wait_for_reply=true when you need the task paused until the manager answers. Only works inside team dispatches.',
        parameters: {
          type: 'object',
          required: ['message'],
          properties: {
            message: { type: 'string', description: 'Message for the manager. Be specific: what you did, what you found, what you need.' },
            wait_for_reply: { type: 'boolean', description: 'If true, pause this task after sending the message so the manager can answer and resume you.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'request_context',
        description:
          'Ask the team manager for missing context needed to continue. ' +
          'This posts a manager-visible blocker/context request, updates the shared room, and can pause your task until the manager replies. Only works inside team subagent sessions.',
        parameters: {
          type: 'object',
          required: ['question'],
          properties: {
            question: { type: 'string', description: 'The specific context, decision, credential, file, or clarification you need.' },
            wait_for_reply: { type: 'boolean', description: 'If true, pause after asking. Default true.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'request_manager_help',
        description:
          'Escalate a blocker to the team manager and ask for help. ' +
          'Use when you are stuck, need a decision, or need another teammate assigned. Only works inside team subagent sessions.',
        parameters: {
          type: 'object',
          required: ['message'],
          properties: {
            message: { type: 'string', description: 'What is blocked, what you already tried, and what help you need.' },
            wait_for_reply: { type: 'boolean', description: 'If true, pause after escalating. Default true.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'talk_to_teammate',
        description:
          'Send a message to a teammate agent or the whole team. ' +
          'Use to coordinate, give feedback, report blockers, share findings, or discuss approach. ' +
          'Messages are delivered to the recipient\'s next turn context and posted as visible team chat bubbles.',
        parameters: {
          type: 'object', required: ['agent_id', 'message'],
          properties: {
            agent_id: { type: 'string', description: 'Target agent ID, or "all" to broadcast to whole team, or "manager" for the team manager.' },
            message: { type: 'string', description: 'Your message content.' },
            type: { type: 'string', enum: ['chat', 'feedback', 'blocker', 'plan', 'result'], description: 'Message type. Default: chat.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'share_artifact',
        description:
          'Share an output, file, data object, or important finding with the whole team. ' +
          'Artifacts are added to shared team state so the manager and teammates can see them in future room snapshots. Only works inside team subagent sessions.',
        parameters: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string', description: 'Short artifact name, e.g. "lead-list.csv" or "pricing-analysis".' },
            type: { type: 'string', description: 'Artifact kind, e.g. file, note, data, report, image, code.' },
            description: { type: 'string', description: 'What this artifact contains and why it matters.' },
            content: { type: 'string', description: 'Optional inline content or summary.' },
            path: { type: 'string', description: 'Optional path in the team workspace.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'update_my_status',
        description:
          'Update your status on the team\'s shared status board. ' +
          'Teammates and the manager can see your status in real-time. ' +
          'Call when starting a task, completing work, or hitting a blocker.',
        parameters: {
          type: 'object', required: ['phase'],
          properties: {
            phase: {
              type: 'string',
              enum: ['idle', 'planning', 'ready', 'waiting_for_context', 'executing', 'running', 'blocked', 'reviewing', 'done'],
              description: 'Your current team-room state. Legacy values like executing/done are still accepted.',
            },
            current_task: { type: 'string', description: 'What you\'re working on right now.' },
            blocked_reason: { type: 'string', description: 'Why you\'re blocked (if phase=blocked).' },
            result: { type: 'string', description: 'Summary of what you accomplished (if phase=done).' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'update_team_goal',
        description:
          'Propose a new team goal or update an existing one. ' +
          'Any team member can suggest goal changes. The manager reviews during the review phase.',
        parameters: {
          type: 'object', required: ['description', 'reason'],
          properties: {
            goal_id: { type: 'string', description: 'Existing goal ID to update. Omit to create a new goal.' },
            description: { type: 'string', description: 'Goal description.' },
            priority: { type: 'string', enum: ['high', 'medium', 'low'], description: 'Goal priority. Default: medium.' },
            status: { type: 'string', enum: ['active', 'completed', 'blocked', 'dropped'], description: 'Goal status. Default: active.' },
            reason: { type: 'string', description: 'Why this goal is being created or changed.' },
          },
        },
      },
    },
    {
      type: 'function' as const,
      function: {
        name: 'team_manage',
        description: 'Manage managed teams: list teams, create/start teams, trigger manager review, dispatch one-off tasks, or permanently delete teams.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', description: 'One of: list, create, start, update, delete, trigger_review, dispatch, pause, resume' },
            team_id: { type: 'string', description: 'Required for start, update, delete, trigger_review, and dispatch' },
            name: { type: 'string', description: 'Team name for create' },
            description: { type: 'string', description: 'Team description for create' },
            emoji: { type: 'string', description: 'Optional team emoji' },
            purpose: { type: 'string', description: 'Static team purpose — why this team exists permanently (e.g. "Monitor the codebase for security issues"). Each run, the coordinator reads memory files and derives a fresh task from this purpose. Preferred over team_context for new teams.' },
            team_context: { type: 'string', description: 'Legacy: overall team goal/context. Use purpose instead for new teams.' },
            manager_system_prompt: { type: 'string', description: 'Optional manager system prompt override' },
            manager_model: { type: 'string', description: 'Optional manager model override, e.g. openai/gpt-4o' },
            review_trigger: { type: 'string', description: 'after_each_run, after_all_runs, daily, manual' },
            subagent_ids: {
              type: 'array',
              items: { type: 'string' },
              description: 'Existing subagent IDs to include in the team',
            },
            kickoff_initial_review: { type: 'boolean', description: 'If true, schedule an initial manager review shortly after creation. Default is false; leave unset when only creating a ready/not-started team.' },
            kickoff_after_seconds: { type: 'number', description: 'Delay before initial review (default 30s, range 5-300).' },
            agent_id: { type: 'string', description: 'For dispatch: target team member agent ID' },
            task: { type: 'string', description: 'For start: kickoff task for manager coordination. For dispatch: one-off task to execute now' },
            context: { type: 'string', description: 'For dispatch: optional extra context' },
            confirm: { type: 'boolean', description: 'For delete: must be true to confirm deletion' },
            delete_agents: { type: 'boolean', description: 'For delete: defaults true. If true, also permanently delete all member agents, their workspaces/chats, and their scheduled jobs. Set false only when intentionally keeping members. The team manager agent is always deleted with its team.' },
            add_subagent_ids: { type: 'array', items: { type: 'string' }, description: 'For update: agent IDs to add to the team' },
            remove_subagent_ids: { type: 'array', items: { type: 'string' }, description: 'For update: agent IDs to remove from the team' },
            originating_session_id: { type: 'string', description: 'Internal: the main chat session that triggered team creation via ask_team_coordinator. Stored on the team so results route back to that session.' },
          },
        },
      },
    },
	    {
	      type: 'function',
	      function: {
	        name: 'update_heartbeat',
	        description: 'Update heartbeat configuration or HEARTBEAT.md instructions for main/default or any configured subagent. Managers can use this to adjust a team subagent heartbeat. Set precheck to a run gate so idle ticks cost no model call (same shape as schedule_job precheck; null removes it).',
	        parameters: {
	          type: 'object',
	          required: [],
	          properties: {
	            agent_id: { type: 'string', description: 'Which heartbeat to configure. Defaults to "main". Use a configured subagent ID to update that agent.' },
	            enabled: { type: 'boolean', description: 'Enable or disable this agent heartbeat timer.' },
	            interval_minutes: { type: 'number', description: 'How often the main/default heartbeat fires, in minutes. Min 1, max 1440. Default 30.' },
	            model: { type: 'string', description: 'Optional model override for heartbeat runs. Leave blank to use the global/default agent model.' },
	            instructions: { type: 'string', description: 'Full replacement content for this agent HEARTBEAT.md file. Must include the rule: if no action was taken or nothing applies, reply exactly HEARTBEAT_OK and nothing else.' },
	            precheck: { ...schedulePrecheckSchema, description: `Run gate for this heartbeat, checked before any model call. ${schedulePrecheckSchema.description} For a subagent, globs are relative to that agent's own workspace.` },
	          },
	        },
	      },
    },
	    {
	      type: 'function',
	      function: {
	        name: 'timer',
	        description: 'Create, list, update/reschedule or cancel one-off main-chat timers ("check this in 5 minutes", "remind me at 8pm", "cancel that timer"). mode "run" (default) acts on the instruction when it fires: as a new turn, or folded into the turn already running in that chat. mode "notify" is a plain reminder: it posts the text in the chat and pushes to devices with no model call. Main chat only; not for recurring automation.',
	        parameters: {
	          type: 'object',
	          required: ['action'],
	          properties: {
	            action: { type: 'string', description: 'One of: create, list, update, modify, reschedule, cancel' },
	            instruction: { type: 'string', description: 'Required for create. For update/modify, replacement task Prometheus should perform when the timer fires.' },
	            prompt: { type: 'string', description: 'Alias for instruction when creating or updating a timer.' },
	            delay_seconds: { type: 'number', description: 'For create/update/reschedule: relative delay in seconds from now. Minimum 5 seconds.' },
	            due_at: { type: 'string', description: 'For create/update/reschedule: ISO timestamp when the timer should fire. Use instead of delay_seconds when the user gives a specific date/time.' },
	            label: { type: 'string', description: 'Optional short label for the timer. For update, replaces the existing label.' },
	            mode: { type: 'string', enum: ['run', 'notify'], description: 'For create/update. run (default): Prometheus does the instruction when it fires (checks, tools, follow-up work). notify: plain reminder that needs no thinking or tools ("remind me to call mom at 8"); the instruction text is posted as the reminder, so write it for the user.' },
	            timer_id: { type: 'string', description: 'Required for update/modify/reschedule/cancel.' },
	            all_sessions: { type: 'boolean', description: 'For list/update/cancel: if true, view or manage timers across all main-chat sessions instead of only this chat.' },
	            session_id: { type: 'string', description: 'For list/update/cancel: manage timers for a specific chat session. Defaults to the current session unless all_sessions=true.' },
	            include_done: { type: 'boolean', description: 'For list: include completed/cancelled timers.' },
	          },
	        },
	      },
	    },
    {
      type: 'function',
      function: {
        name: 'internal_watch',
        description:
          'Create, list, or cancel bounded internal watches that wake a normal tool-capable Prometheus main-chat turn when an internal condition changes. ' +
          'Use after triggering background work, request_team_member_turn(background=true), dispatch_team_agent(background=true), schedule_job(run_now), collectors, build/restart checks, or file-producing jobs so Prometheus does not have to manually poll. ' +
          'Supported targets: file, task, scheduled_job, event_queue. Watches require a TTL, persist across gateway restart, and default to firing once. delivery_mode defaults to run_turn, which wakes the creating chat with its history. A match is evidence, never an implicit task action. action_policy defaults to review_only and is enforced at task_control execution time; use stronger policies only with explicit prior authorization.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', description: 'One of: create, list, cancel' },
            id: { type: 'string', description: 'Optional stable watch id. Existing active watch with same id is reused.' },
            label: { type: 'string', description: 'Short operator-readable label.' },
            ttl_ms: { type: 'number', description: 'Required-ish for create. Defaults to 20 minutes, min 5s, max 24h.' },
            target: {
              type: 'object',
              description: 'Typed target config. file requires path; task requires task_id/taskId; scheduled_job requires job_id/jobId; event_queue watches workspace/events/pending.json.',
              properties: {
                type: { type: 'string', enum: ['file', 'task', 'scheduled_job', 'event_queue'] },
                path: { type: 'string', description: 'Workspace-relative file path for file watches.' },
                task_id: { type: 'string', description: 'Task id for task watches.' },
                job_id: { type: 'string', description: 'Scheduled job id for scheduled_job watches.' },
                match: { type: 'object', description: 'For event_queue: key/value fields that must match an event.' },
              },
            },
            condition: {
              type: 'object',
              description: 'Condition options. File modes: exists, appears, changes, appears_or_changes. Scheduled job modes: latest_result, ran, terminal. Task defaults to terminal statuses.',
              properties: {
                mode: { type: 'string' },
                terminalStatuses: { type: 'array', items: { type: 'string' } },
                requireText: { type: 'string', description: 'Optional text that must appear in file/result/event payload.' },
                absentText: { type: 'string', description: 'Optional text that must not appear in file/result/event payload.' },
                match: { type: 'object', description: 'Event queue key/value match config.' },
              },
            },
            on_match: {
              type: 'string',
              description: 'Required for create. Instruction for run_turn delivery, or an operator-readable notification label for notify_only. Supports {{watch_id}}, {{watch_label}}, {{path}}, {{task_id}}, {{job_id}}, {{status}}, {{result}}, {{observation_json}}.',
            },
            rationale: { type: 'string', description: 'Why this watch is being created and what the creating thread should decide when it wakes. Stored privately with the watch.' },
            action_policy: {
              type: 'string',
              enum: ['review_only', 'recover_same_run', 'full_rerun_allowed'],
              description: 'Default review_only blocks watch-caused task mutation. recover_same_run permits only steer/message/resume of the watched incomplete run or scoped continue of the watched completed run. full_rerun_allowed additionally permits rerun only when explicitly selected and justified.',
            },
            delivery_session_id: { type: 'string', description: 'Optional explicit session to wake. Omit to wake the thread that created the watch.' },
            delivery_mode: {
              type: 'string',
              enum: ['run_turn', 'notify_only'],
              description: 'Default run_turn starts the normal tool-capable follow-up. notify_only broadcasts the matched observation without invoking a model turn.',
            },
            on_timeout: {
              type: 'string',
              description: 'Optional instruction to run in the originating chat if TTL expires before matching.',
            },
            max_firings: { type: 'number', description: 'Default 1. Keep 1 unless explicitly watching multiple changes.' },
            watch_id: { type: 'string', description: 'Required for cancel. Alias of id.' },
            include_done: { type: 'boolean', description: 'For list: include matched/timed_out/cancelled/failed watches.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'trigger_ops',
        description:
          'Event triggers + inbound webhooks. Create a webhook endpoint (gets a public URL + secret; GitHub X-Hub-Signature-256 HMAC, generic HMAC, header token, or secret-in-URL all supported), ' +
          'then create rules that fire when a matching event arrives. Rule actions: agent (isolated background agent runs the prompt, result posted to report_session), ' +
          'wake (queue a turn in a chat session, like a timer), team (post to a managed team room + wake its manager), task (run a scheduled job now), notify (post text to a chat/channel). ' +
          'Prompts support {{payload.a.b}}, {{eventType}}, {{subject}} placeholders. GitHub event types are "<X-GitHub-Event>.<action>", e.g. pull_request.opened, push, issues.opened. ' +
          'Actions: list, create_endpoint, show_endpoint, update_endpoint, delete_endpoint, set_public_url, create_rule, update_rule, delete_rule, runs, test.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['list', 'create_endpoint', 'show_endpoint', 'update_endpoint', 'delete_endpoint', 'set_public_url', 'create_rule', 'update_rule', 'delete_rule', 'runs', 'test'] },
            endpoint_id: { type: 'string', description: 'Endpoint id (lowercase slug) for *_endpoint actions, or webhook source for test.' },
            kind: { type: 'string', enum: ['generic', 'github'], description: 'create_endpoint: github parses X-GitHub-Event/X-GitHub-Delivery.' },
            name: { type: 'string', description: 'Display name for an endpoint or rule.' },
            description: { type: 'string' },
            enabled: { type: 'boolean' },
            reveal: { type: 'boolean', description: 'show_endpoint: include the secret and token_url.' },
            rotate_secret: { type: 'boolean', description: 'update_endpoint: issue a new secret (old one stops working).' },
            public_base_url: { type: 'string', description: 'set_public_url: public origin used to build endpoint URLs, e.g. https://host.ts.net' },
            rule_id: { type: 'string', description: 'Rule id for update_rule/delete_rule (optional for create_rule; derived from name).' },
            endpoint_ids: { type: 'array', items: { type: 'string' }, description: 'create/update_rule: only match events from these webhook endpoints.' },
            sources: { type: 'array', items: { type: 'string' }, description: 'Match sources: webhook, manual, schedule, heartbeat, connector, internal_watch, event_queue.' },
            event_types: { type: 'array', items: { type: 'string' }, description: 'Match event types, e.g. ["pull_request.opened","pull_request.reopened"]. "*" = any.' },
            conditions: { type: 'array', items: { type: 'object' }, description: 'Extra filters: [{field:"pull_request.base.ref", operator:"equals", value:"main"}]. Operators: equals, not_equals, contains, not_contains, exists, not_exists, in. Fields default to payload.*.' },
            action_kind: { type: 'string', enum: ['agent', 'wake', 'team', 'task', 'notify'] },
            prompt: { type: 'string', description: 'What to do when the rule fires. Use {{payload...}} placeholders for event data.' },
            target_id: { type: 'string', description: 'team: team id; task: scheduled job id; wake: chat session id (default: this chat).' },
            model: { type: 'string', description: 'agent: provider/model override, e.g. openai_codex/gpt-6-sol. Ignored when agent_id is set (the owner agent uses its own model).' },
            agent_id: { type: 'string', description: 'agent: the subagent that OWNS this work (e.g. a team member id). The run happens in that agent\'s own chat thread and the result lands in its thread + team chat, never main chat. Prefer this whenever a subagent owns the job.' },
            report_session: { type: 'string', description: 'Chat session that receives agent results / notify text / wake turns. Defaults to the chat creating the rule.' },
            delivery_channel: { type: 'string', description: 'Optional extra delivery: telegram, mobile, web, all.' },
            only_on_failure: { type: 'boolean', description: 'agent: only report when the run fails.' },
            cooldown_seconds: { type: 'number', description: 'Minimum seconds between runs of this rule.' },
            event_type: { type: 'string', description: 'test: event type to simulate.' },
            payload: { type: 'object', description: 'test: event payload to simulate.' },
            limit: { type: 'number', description: 'runs: how many recent runs to return.' },
          },
        },
      },
    },

	    {
	      type: 'function',
	      function: {
	        name: 'schedule_job',
	        description: 'Manage scheduled jobs: list/create/update/pause/resume/delete/run_now. Default owner is Prometheus; use subagent_id or team_id only when delegation is intended.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', description: 'One of: list, create, update, pause, resume, delete, run_now' },
            job_id: { type: 'string', description: 'Required for update/pause/resume/delete/run_now' },
            name: { type: 'string', description: 'Job name (create/update)' },
            kind: { type: 'string', enum: ['agent', 'script'], description: 'Job payload kind. Defaults to agent. Script jobs require command and cannot use team_id, subagent_id, systemEvent, or preview_only.' },
            instruction_prompt: { type: 'string', description: 'Required for agent create. Self-contained instructions the future run receives; include steps, constraints, and success criteria.' },
            command: { type: 'string', description: 'Required nonempty command for script create/update when kind is script.' },
            project_id: { type: 'string', description: 'Group a script schedule under an existing project ID. Empty string clears. Does not change execution directory or permissions.' },
            precheck: schedulePrecheckSchema,
            misfire_policy: { type: 'string', enum: ['skip', 'run_once', 'run_all'], description: 'How to handle missed invocations. Defaults to run_once.' },
            timeout_ms: { type: 'number', minimum: 1, maximum: 3600000, description: 'Optional script command timeout in milliseconds; positive integer no greater than 3600000.' },
            schedule: {
              type: 'object',
              description: 'Recurring/one-shot schedule. Accepts cron/run_at or friendly fields like repeat/time, days_of_week/time, every_hours, every_days, or text.',
              properties: {
                kind: { type: 'string', description: 'recurring or one_shot' },
                cron: { type: 'string', description: 'Cron expression for recurring jobs' },
                run_at: { type: 'string', description: 'ISO timestamp for one-shot jobs' },
                text: { type: 'string', description: 'Natural language schedule, e.g. "weekdays at 9am" or "Mon/Wed/Fri at 14:30".' },
                repeat: { type: 'string', description: 'Friendly recurrence preset: daily, weekday, weekend, weekly.' },
                time: { type: 'string', description: 'Local time for daily/day-of-week repeats, HH:MM or 12-hour format.' },
                days_of_week: { type: 'array', items: { type: 'string' }, description: 'Days to run: monday/tuesday/... or sun/mon/...; use for custom day sets.' },
                every_hours: { type: 'number', description: 'Run every N hours. Compiles to cron minute */N hour pattern.' },
                every_days: { type: 'number', description: 'Run every N days at time. Compiles to cron day-of-month interval.' },
              },
            },
            timezone: { type: 'string', description: 'IANA timezone (e.g. America/New_York)' },
            delivery: {
              type: 'object',
              properties: {
                channel: { type: 'string', description: 'web, telegram, discord, whatsapp' },
                session_target: { type: 'string', description: 'Legacy compatibility only. Omit for normal schedules; ownership is controlled by subagent_id/team_id. If "main" is supplied without subagent_id/team_id, the job remains assigned to Prometheus itself.' },
              },
            },
            model_override: { type: 'string', description: 'Optional model override for this scheduled job' },
            reasoning_effort: { type: 'string', description: 'Optional reasoning level for the model_override model: one of the levels that model offers (low, medium, high, xhigh, max, ultra or none). Needs a model_override. Empty string clears.' },
	            subagent_id: { type: 'string', description: 'Optional configured subagent owner. Omit on update to preserve existing owner; pass "" to return ownership to Prometheus.' },
            team_id: { type: 'string', description: 'Optional: managed team ID. When set, the scheduled run wakes that team manager first; the manager derives the run from team goal/memory and dispatches agents accordingly.' },
            skillIds: {
              type: 'array',
              items: { type: 'string' },
              description: 'Installed skill IDs to attach to this scheduled job. The runtime will remind the scheduled run to skill_read relevant attached skills before work.',
            },
            context_refs: {
              type: 'array',
              items: {
                type: 'object',
                required: ['title', 'content'],
                properties: {
                  id: { type: 'string', description: 'Optional existing context reference ID for updates.' },
                  title: { type: 'string', description: 'Short title for this schedule context card.' },
                  content: { type: 'string', description: 'Context content injected when the schedule runs.' },
                },
              },
              description: 'Full replacement schedule context cards for create/update.',
            },
            preview_only: { type: 'boolean', description: 'Optional (create/update): run in preview mode, producing a report without side effects.' },
            expected_outputs: {
              type: 'array',
              description: 'Optional (create/update): workspace-relative files each run must produce. Items are paths or {path, required_text?, absent_text?}. Used for run verification and job health.',
              items: {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  required_text: { type: 'string' },
                  absent_text: { type: 'string' },
                },
              },
            },
            wait: { type: 'boolean', description: 'Optional (run_now): wait for the run to finish (up to wait_seconds, default 300) and return its result instead of returning while it is still running.' },
            wait_seconds: { type: 'number', description: 'Optional (run_now): max seconds to wait for completion (max 600).' },
            confirm: { type: 'boolean', description: 'Must be true for create/update/delete actions' },
            limit: { type: 'number', description: 'Optional max jobs returned for list' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'agent_run_ops',
        description:
          'Inspect and operate on existing agent-owned task runs. Use this for subagent Runs/recovery, not normal Home chat. ' +
          'List/get responses include current step, unfinished/failed steps, runtime progress, last tool call, last journal event, and live runner state. ' +
          'steer injects guidance only into unfinished work. Completed subagent runs are immutable historical records: never resume, rerun, continue, or steer one. Delegate each later milestone/follow-up with message_subagent so it receives a new task id. recover is only for a paused/stalled run-attached recovery conversation. ' +
          'Use chat_with_subagent for normal persistent subagent chat. Use message_subagent only when the user explicitly wants a separate new background handoff.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'get', 'steer', 'recover', 'resume', 'rerun', 'pause', 'cancel', 'benchmark_disposable'],
              description: 'list/get inspect runs; steer joins unfinished work; recover chats in paused task recovery mode; resume/rerun/pause/cancel control an unfinished or failed run. Completed subagent runs cannot be reopened; delegate a new task for the next milestone.',
            },
            agent_id: { type: 'string', description: 'Optional agent ID. Required for agent-scoped lists; optional with task_id because ownership can be derived from the task.' },
            task_id: { type: 'string', description: 'Task/run ID. Required for get/steer/recover/resume/rerun/pause/cancel.' },
            status: { type: 'string', description: 'Optional list filter: queued|running|paused|stalled|needs_assistance|awaiting_user_input|failed|complete|waiting_subagent. Comma/space separated values are allowed.' },
            recoverable_only: { type: 'boolean', description: 'For list, return only paused/stalled/failed/needs-input runs that can use recovery chat.' },
            limit: { type: 'number', description: 'For list, max runs returned. Default 20, max 100.' },
            detail: { type: 'string', enum: ['compact', 'full'], description: 'List payload detail. Default compact; use get for one hydrated run.' },
            message: { type: 'string', description: 'Guidance for action="steer", or a recovery chat message for action="recover".' },
            note: { type: 'string', description: 'Optional operator note for resume/rerun/pause/cancel actions.' },
            include_task: { type: 'boolean', description: 'For get/recover/control responses, include the full raw task record. Default false to keep tool output compact.' },
            include_evidence: { type: 'boolean', description: 'Include a capped evidence bus snapshot when available. Default true.' },
            confirm: { type: 'boolean', description: 'Required true for action="cancel".' },
            prompt: { type: 'string', description: 'Optional bounded prompt for benchmark_disposable.' },
            role: { type: 'string', description: 'Role route to verify for benchmark_disposable. Default researcher.' },
            model: { type: 'string', description: 'Optional explicit model override for benchmark_disposable.' },
            reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], description: 'Optional reasoning override for benchmark_disposable.' },
            timeout_ms: { type: 'number' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'task_control',
        description: 'Query, steer, and control existing background tasks, including their pending approvals. List/get and recovery report configured provider, model, reasoning_effort and model_source, not live provider telemetry. Resume/rerun refresh unpinned proposal defaults; untiered proposals use a shared model when both risk slots agree, otherwise primary. Completed subagent tasks are immutable: each later milestone or follow-up must be delegated as a new task, never continued/rerun/steered on the completed task. You may inspect approvals proactively. Resolve one only after the user explicitly authorizes that exact approval in the current conversation; never let a task approve itself.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', description: 'One of: list, latest, get, steer, message, list_approvals, resolve_approval, resume, rerun, continue, pause, cancel, delete' },
            task_id: { type: 'string', description: 'Task ID. Strongly recommended for steer; required for get/list_approvals/pause/cancel/delete; optional for resume/rerun.' },
            status: { type: 'string', description: 'Optional filter: queued|running|paused|stalled|needs_assistance|awaiting_user_input|failed|complete|waiting_subagent' },
            include_all_sessions: { type: 'boolean', description: 'If true, list across all sessions/channels; default false (scoped)' },
            include_scheduled: { type: 'boolean', description: 'Include compact scheduled jobs in list output. Default false.' },
            limit: { type: 'number', description: 'Max tasks to return (default 20, max 100)' },
            message: { type: 'string', description: 'New guidance for steer/message. It is injected into the current task; no new task is created.' },
            new_work: { type: 'string', description: 'For continue on an eligible completed non-agent task. Completed subagent tasks cannot be continued; delegate a new task for the follow-up.' },
            resume_after_message: { type: 'boolean', description: 'If steering a paused task, resume that same task after recording the guidance. Default false.' },
            note: { type: 'string', description: 'Optional operator note for control actions; also accepted as steer text for compatibility.' },
            confirm: { type: 'boolean', description: 'Required true for destructive actions cancel/delete' },
            approval_id: { type: 'string', description: 'Exact approval ID for resolve_approval.' },
            decision: { type: 'string', enum: ['approve', 'reject'], description: 'Decision for resolve_approval.' },
            grant_scope: { type: 'string', enum: ['once', 'session', 'always'], description: 'Permission scope for an approved command/tool request. Default once. One-shot approval kinds only allow once.' },
            user_authorized: { type: 'boolean', description: 'Required true for resolve_approval. Set it only when the user explicitly authorized this exact approve/reject decision in the current conversation.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'schedule_job_history',
        description: 'Get recent execution history for a scheduled job, including status, duration, errors, output summary, task/subagent linkage, retry count, and blocker reason when detectable.',
        parameters: {
          type: 'object',
          required: ['job_id'],
          properties: {
            job_id: { type: 'string', description: 'Scheduled job id or exact job name.' },
            limit: { type: 'number', description: 'Number of recent run records to return. Default 10.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'schedule_job_detail',
        description: 'Open a scheduled job detail snapshot: config, prompt, schedule, latest result, recent errors, linked tasks, internal watches, event queue entries, output checks, and schedule memory.',
        parameters: {
          type: 'object',
          required: ['job_id'],
          properties: {
            job_id: { type: 'string', description: 'Scheduled job id or exact job name.' },
            limit: { type: 'number', description: 'Recent run count to include. Default 10.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'schedule_job_log_search',
        description: 'Search scheduled-job run logs by job, text, status, output content, error text, blocker text, or date range.',
        parameters: {
          type: 'object',
          required: [],
          properties: {
            query: { type: 'string', description: 'Text to search for in run output, errors, job config, or blocker fields.' },
            job_id: { type: 'string', description: 'Optional scheduled job id or exact job name to restrict the search.' },
            status: { type: 'string', description: 'Optional exact run status filter, e.g. success, error, complete, failed, running.' },
            date_from: { type: 'string', description: 'Optional ISO date/time lower bound.' },
            date_to: { type: 'string', description: 'Optional ISO date/time upper bound.' },
            limit: { type: 'number', description: 'Max matches to return. Default 25.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'schedule_job_patch',
        description: 'Safely preview or apply a targeted scheduled-job edit. Use action=preview first to see field-level diffs; apply requires confirm=true.',
        parameters: {
          type: 'object',
          required: ['job_id'],
          properties: {
            action: { type: 'string', description: 'preview or apply. Default preview.' },
            job_id: { type: 'string', description: 'Scheduled job id or exact job name.' },
            name: { type: 'string', description: 'New job name.' },
            project_id: { type: 'string', description: 'Script schedules only: existing project ID to set or move, empty string to detach. No chat or execution changes.' },
            instruction_prompt: { type: 'string', description: 'Full replacement job prompt/instructions.' },
            schedule: {
              type: 'object',
              description: 'Schedule patch: {kind:"recurring", cron:"0 9 * * *"} or {kind:"one_shot", run_at:"..."}',
            },
            timezone: { type: 'string', description: 'IANA timezone such as America/New_York.' },
            delivery: { type: 'object', description: 'Delivery patch. Currently supports channel:web. session_target is legacy; use subagent_id/team_id to change ownership, or clear subagent_id to return ownership to Prometheus itself.' },
            model_override: { type: 'string', description: 'Optional model override; empty string clears (and clears reasoning_effort).' },
            reasoning_effort: { type: 'string', description: 'Optional reasoning level for the job model (a level that model offers); empty string clears.' },
            enabled: { type: 'boolean', description: 'Enable or pause the job.' },
            precheck: schedulePrecheckSchema,
            preview_only: { type: 'boolean', description: 'Run this schedule as a fail-closed read-only dry run. Mutations and external actions are not exposed.' },
            skillIds: {
              type: 'array',
              items: { type: 'string' },
              description: 'Full replacement list of installed skill IDs attached to this scheduled job.',
            },
            context_refs: {
              type: 'array',
              description: 'Full replacement schedule context cards. Use schedule_job_detail first if preserving existing cards while editing.',
              items: {
                type: 'object',
                required: ['title', 'content'],
                properties: {
                  id: { type: 'string' },
                  title: { type: 'string' },
                  content: { type: 'string' },
                },
              },
            },
            expected_outputs: {
              type: 'array',
              description: 'Expected output specs: strings or {path, requiredText, absentText} objects.',
              items: {
                anyOf: [
                  { type: 'string' },
                  {
                    type: 'object',
                    properties: {
                      path: { type: 'string' },
                      requiredText: { type: 'string' },
                      absentText: { type: 'string' },
                    },
                    required: ['path'],
                  },
                ],
              },
            },
            confirm: { type: 'boolean', description: 'Required true for action=apply after previewing.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'schedule_job_outputs',
        description: 'Manage and check expected outputs for a scheduled job. Alerts when expected files are missing, stale, or fail required/absent text checks.',
        parameters: {
          type: 'object',
          required: ['job_id', 'action'],
          properties: {
            action: { type: 'string', description: 'get, set, or check.' },
            job_id: { type: 'string', description: 'Scheduled job id or exact job name.' },
            expected_outputs: {
              type: 'array',
              description: 'For set: strings or {path, requiredText, absentText} objects. Paths must be workspace-relative.',
              items: {
                anyOf: [
                  { type: 'string' },
                  {
                    type: 'object',
                    properties: {
                      path: { type: 'string' },
                      requiredText: { type: 'string' },
                      absentText: { type: 'string' },
                    },
                    required: ['path'],
                  },
                ],
              },
            },
            expected_result: {
              type: 'object',
              description: 'Optional semantic contract for the scheduled textual result.',
              properties: {
                requiredText: { type: 'string' },
                absentText: { type: 'string' },
              },
            },
            confirm: { type: 'boolean', description: 'Required true for set.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'schedule_job_stuck_control',
        description: 'Operator controls for stuck scheduled jobs: clear blocked/error state, mark handled, cancel retry backoff, or reset and rerun clean. Mutating actions require confirm=true.',
        parameters: {
          type: 'object',
          required: ['job_id', 'action'],
          properties: {
            action: { type: 'string', description: 'clear_blocked, mark_handled, cancel_retry_loop, or rerun_clean.' },
            job_id: { type: 'string', description: 'Scheduled job id or exact job name.' },
            note: { type: 'string', description: 'Optional operator note, especially for mark_handled.' },
            confirm: { type: 'boolean', description: 'Required true for all actions.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'diagnostic_packet',
        description: 'Create, get, list, or resolve a sanitized structured Prometheus incident packet under workspace/diagnostics/incidents. Public-safe: records evidence and recovery attempts but never edits application source.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['create', 'get', 'list', 'resolve'] },
            packet_id: { type: 'string' }, limit: { type: 'number' },
            classification: { type: 'string', enum: ['agent','task','team','schedule','provider','configuration','dependency','workspace','application_defect','unknown'] },
            severity: { type: 'string', enum: ['low','medium','high','critical'] }, confidence: { type: 'string', enum: ['low','medium','high'] },
            observed_behavior: { type: 'string' }, expected_behavior: { type: 'string' }, minimal_reproduction: { type: 'array', items: { type: 'string' } },
            affected_subsystem: { type: 'string' }, evidence: { type: 'array', items: { type: 'object' } }, attempted_recoveries: { type: 'array', items: { type: 'object' } },
            operational_recovery_exhausted: { type: 'boolean' }, unresolved_uncertainty: { type: 'array', items: { type: 'string' } }, sanitized_summary: { type: 'string' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'system_diagnostics',
        description: 'Public-safe, read-only Prometheus incident snapshot combining gateway heartbeat, automation anomalies, runtimes, recurring errors, cached provider health, restart state, build status, and audit freshness. Use first for explicit Self Repair requests; it never changes state or exposes source/dev capabilities.',
        parameters: {
          type: 'object',
          required: [],
          properties: {
            depth: { type: 'string', enum: ['summary', 'full'], description: 'Summary by default; full includes bounded sanitized runtime items.' },
            focus: { type: 'string', enum: ['all', 'gateway', 'runtime', 'automation', 'provider', 'audit', 'restart', 'errors'] },
            limit: { type: 'number', description: 'Maximum anomalous items per section. Default 10, maximum 50.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'problem_reports',
        description: 'List, close, reopen, dismiss, or clear local agent reports about Prometheus tool problems. Close a report once its fix is merged, with pr set to the pull request that fixed it. Dismiss deletes a report. Reports contain bounded structured fields and session/turn ids, never transcript text.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['list', 'close', 'reopen', 'dismiss', 'clear'] },
            id: { type: 'string', description: 'Required for close, reopen, and dismiss.' },
            pr: { type: 'number', description: 'For close: number of the pull request that fixed it.' },
            note: { type: 'string', maxLength: 300, description: 'For close: optional reason, such as why no fix was needed.' },
            status: { type: 'string', enum: ['open', 'closed', 'all'], description: 'For list. Default open.' },
            confirm: { type: 'boolean', description: 'Required true for clear.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'startup_setting',
        description: 'Read or change whether the Prometheus desktop app opens when the user signs in to the computer (after a restart). Change it only when the user asks.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['get', 'set'] },
            enabled: { type: 'boolean', description: 'Required for set. true = open at sign-in.' },
          },
        },
      },
    },

    {
      type: 'function',
      function: {
        name: 'prometheus_thread_ops',
        // Trimmed 2026-11-28 (tool audit item 5): aliases (create_and_*, open, unsettle, mode,
        // follow) stay accepted by thread-ops.ts for stored runs and older prompts, but are no
        // longer advertised in this schema.
        description:
          'Find, inspect, create, rename, pin, reopen, message, steer, interrupt and supervise other Prometheus chats (not subagents, background tasks or Codex threads). ' +
          'CONTEXT ISOLATION: a target chat never sees this conversation. Every handoff prompt must be self-contained: the request, agreed plan and decisions, verified findings vs hypotheses, evidence paths or exact errors, files/workspace, constraints and approvals, and completion checks. Never say "the above"; never include credentials or unrelated private history. ' +
          'CREATE: use exactly one launch_mode: ping (notify this chat when the target turn finishes), forget (no notification), or supervise (a hidden supervisor loop reviews the target until verified complete or blocked). Creation only queues the target turn; a real result exists only after read/status, a ping update or a terminal supervision update. create_many launches several independent chats. A new chat follows the Main Chat route unless provider_id/model/reasoning_effort/account_id is given (then that chat gets its own sticky route). ' +
          'OTHER COMPUTERS: a project can live on another computer (see computer_ops list); its chats work there, in its real folder. A chat can also work there without a project. To continue work there, find it with list_projects or list (both take computer), read its chat, then send; or create with project_id, with computer and workspace (a full folder path there), or with computer alone for work in no particular folder. The reply comes back to this chat. ' +
          'SETTLED chats stay listed by default (filter with state); reopen returns one to the active view without changing history. Use steer instead of send while the target is running. ' +
          'PROJECTS: list_projects, reorder_projects (only when the user explicitly requests reordering; ordered_ids within one pin group, or chat IDs with project_id), create_project, move_to_project (leaves its previous project), remove_from_project. All reversible; they never delete a chat or project. ' +
          'revise_/pause_/resume_supervision keep the same owner and target. supervision_wait is internal to the hidden supervisor.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'find', 'search', 'read', 'status', 'create', 'create_many', 'send', 'steer', 'interrupt', 'rename', 'pin', 'unpin', 'reopen', 'follow', 'unfollow', 'supervisions', 'review_decision', 'supervision_wait', 'revise_supervision', 'pause_supervision', 'resume_supervision', 'list_projects', 'create_project', 'move_to_project', 'remove_from_project', 'reorder_projects'],
            },
            session_id: { type: 'string', description: 'Target chat id (must exist for move_to_project/remove_from_project).' },
            ordered_ids: { type: 'array', items: { type: 'string' }, description: 'reorder_projects: at least two project IDs in top-first order, or chat IDs with project_id. Pinned projects stay first. No membership changes.' },
            computer: { type: 'string', description: 'Name or id of another computer. list/list_projects: only what lives there. create/create_project: with workspace, the project in that folder there, made if new. create without workspace: a chat there without a project.' },
            project_id: { type: 'string', description: 'Exact ID from list_projects. create: start the chat in this project. Required to reorder chats. For move_to_project give project_id or project_name, not both.' },
            project_name: { type: 'string', description: 'move_to_project and create: exact name, case-insensitive; fails if missing or ambiguous (then use project_id).' },
            supervision_id: { type: 'string', description: 'Supervision id for review decisions, supervised send/steer, unfollow, revise, pause, or resume.' },
            review_event_id: { type: 'string', description: 'Exact pending event id for an active-supervision review decision.' },
            decision: { type: 'string', enum: ['wait', 'continue', 'verified_complete', 'needs_user', 'failed'], description: 'Authoritative active-supervision review outcome. Only verified_complete may finalize success.' },
            progress_made: { type: 'boolean', description: 'Supervisor judgment of objective progress during this review. True requires bounded evidence.' },
            evidence: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 500 }, description: 'Bounded implementation or verification evidence supporting a review decision.' },
            query: { type: 'string', description: 'Full-history search text for find.' },
            title: { type: 'string', description: 'Thread title for create or rename. For create_project: the new project name.' },
            prompt: { type: 'string', description: 'create: the full self-contained assignment (objective is only a summary). send/steer: message text.' },
            message: { type: 'string', description: 'send/steer: message with all newly relevant context; the target cannot see this chat.' },
            objective: { type: 'string', description: 'Autonomous completion objective for create/follow. Defaults to prompt.' },
            acceptance_criteria: { type: 'string', description: 'Explicit completion checks for create/follow/revise_supervision. Defaults to objective.' },
            launch_mode: { type: 'string', enum: ['ping', 'forget', 'supervise'], description: 'create/create_many: ping, forget or supervise (see description).' },
            after_event_id: { type: 'string', description: 'supervision_wait: last reviewed event; blocks until a newer idle event or terminal state.' },
            timeout_ms: { type: 'number', description: 'supervision_wait: optional wait timeout.' },
            workspace: { type: 'string', description: 'create: target workspace (default: this chat\'s). create_project: optional existing folder to link, inside the workspace or allowed paths (no default).' },
            provider_id: { type: 'string', description: 'create: configured provider id (e.g. openai, xai). Any route field gives the new chat its own sticky route.' },
            model: { type: 'string', description: 'create: exact model id (pair with provider_id for another provider).' },
            reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], description: 'create: optional reasoning effort (sticky route).' },
            account_id: { type: 'string', description: 'create: optional account id for the provider (default: its saved default).' },
            max_reviews: { type: 'number', description: 'Optional active-supervision review budget. Default 12.' },
            max_follow_ups: { type: 'number', description: 'Optional supervised send/steer budget. Default 6.' },
            max_elapsed_ms: { type: 'number', description: 'Optional elapsed-time budget. Default 24 hours.' },
            min_review_interval_ms: { type: 'number', description: 'Minimum interval between model reviews. Default 15000ms.' },
            max_consecutive_no_progress: { type: 'number', description: 'Hard stop after this many no-progress reviews. Default 3.' },
            wait: { type: 'boolean', description: 'For send: wait for the full target reply. Default false (detached).' },
            notify_origin: { type: 'boolean', description: 'Detached send: wake this chat on reply, failure or pause. Rejected or cancelled sends stay silent. Default true.' },
            requires_response: { type: 'boolean', description: 'For steer: whether the live worker should respond. Default true.' },
            history_limit: { type: 'number', description: 'For read: maximum recent messages, default 60, max 200.' },
            verbose: { type: 'boolean', description: 'read/status/list/find: include full per-message tool/process telemetry. Default false (role, time, content, files/media only).' },
            include_history: { type: 'boolean', description: 'For status: include recent messages.' },
            include_terminal: { type: 'boolean', description: 'For supervisions: include completed/blocked/failed/cancelled records. Default true.' },
            include_automated: { type: 'boolean', description: 'For list: include scheduled automation sessions.' },
            include_settled: { type: 'boolean', description: 'list/find/search: false = active only (prefer state).' },
            state: { type: 'string', enum: ['active', 'settled', 'all'], description: 'list/find/search visibility filter. Default all.' },
            all_owners: { type: 'boolean', description: 'For supervisions/unfollow: operate across owner sessions. Use only when the user asks.' },
            reason: { type: 'string', description: 'Reason for interrupting/pausing a target.' },
            status: { type: 'string', enum: ['active', 'paused', 'complete', 'blocked', 'failed', 'cancelled'], description: 'Filter supervision status.' },
            channel: { type: 'string', enum: ['terminal', 'telegram', 'web', 'mobile', 'discord', 'whatsapp', 'system'], description: 'Optional session list/search channel filter.' },
            limit: { type: 'number', description: 'Maximum results. For list_projects: chats listed per project, default 20, max 200.' },
            offset: { type: 'number', description: 'Session list offset.' },
            threads: {
              type: 'array',
              maxItems: 24,
              description: 'create_many: one spec per new chat; they launch independently.',
              items: {
                type: 'object',
                required: ['title', 'prompt'],
                properties: {
                  title: { type: 'string' },
                  prompt: { type: 'string' },
                  objective: { type: 'string' },
                  acceptance_criteria: { type: 'string', description: 'Completion checks for this worker and its supervisor.' },
                  workspace: { type: 'string' },
                  computer: { type: 'string' },
                  project_id: { type: 'string' },
                  provider_id: { type: 'string' },
                  model: { type: 'string' },
                  reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
                  account_id: { type: 'string' },
                  launch_mode: { type: 'string', enum: ['ping', 'forget', 'supervise'] },
                  session_id: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'prometheus_audit_ops',
        description: 'Operational audit (read-only except explicit context_receipt_review and reversible context_receipt_configure), including context_receipts (provider-bound redacted memory sections; detail=true for text) and context_receipt_settings, skill_routing_evidence and skill_routing_stats for request/trigger examples and reviewed relevance (read rate is not relevance), and reconstructing interrupted Prometheus work from the workspace audit mirror and immediate continuity journal. Search and timelines contain bounded redacted message/tool/goal evidence only; it never resumes, approves, or mutates work. After an interruption, inspect this evidence, verify live Goal/request state, then use existing thread/request recovery mechanisms only if appropriate.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['recent_sessions', 'search', 'session_timeline', 'recovery_candidates', 'recovery_brief', 'read_artifact', 'skill_routing_evidence', 'skill_routing_stats', 'context_receipts', 'context_receipt_settings', 'context_receipt_review', 'context_receipt_configure'] },
            session_id: { type: 'string', description: 'Exact audited session id for a timeline or recovery brief.' },
            query: { type: 'string', description: 'Bounded redacted audit search text.' },
            limit: { type: 'number', description: 'Maximum sessions/events/results; default 30, maximum 100.' },
            receipt_id: { type: 'string', description: 'Exact rpm_ manifest/receipt ID returned by context_receipts.' },
            reason: { type: 'string', description: 'Reviewer rationale for context_receipt_review; maximum 4000 characters.' },
            enabled: { type: 'boolean', description: 'Reversibly enable/disable context receipt capture.' },
            retention_days: { type: 'number', description: 'Context receipt retention 1-30 days.' },
            detail: { type: 'boolean', description: 'Include bounded redacted receipt text rather than metadata only.' },
            days: { type: 'number', description: 'Evidence window: skill routing maximum 90 days; context receipts maximum 30.' },
            skill_id: { type: 'string', description: 'Filter skill routing evidence to this skill.' },
            turn_id: { type: 'string', description: 'Exact learning turn ID for routing evidence.' },
            relevance: { type: 'string', enum: ['relevant', 'useful', 'redundant', 'irrelevant', 'unknown'], description: 'For skill filters: relevant/irrelevant/unknown. For context_receipt_review: useful/redundant/irrelevant/unknown; reviewer judgment is not measured efficacy.' },
            artifact_ref: { type: 'string', description: 'Opaque artifact reference returned by an audit result. Only use this for bounded audit artifact reads.' },
            offset: { type: 'number', description: 'Byte offset for paginated artifact reads.' },
            max_chars: { type: 'number', description: 'Maximum characters for read_artifact; default 8000, maximum 24000.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'prometheus_request_ops',
        description:
          'Read and recover durable Prometheus requests across sessions: dev-source edits, approvals, proposals, and user questions. ' +
          'Use recovery_candidates when the user says work was cut off or interrupted. recover only resumes an existing approved dev edit in its original owning thread; it never approves, completes, or marks changes live.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'find', 'read', 'status', 'recovery_candidates', 'recover'],
            },
            request_id: { type: 'string', description: 'Exact durable request/dev-edit/approval/proposal/question ID.' },
            query: { type: 'string', description: 'Text search across request plans, summaries, files, sessions, and statuses.' },
            kind: { type: 'string', enum: ['dev_source_edit', 'approval', 'proposal', 'question'] },
            status: { type: 'string', description: 'Optional exact status filter.' },
            session_id: { type: 'string', description: 'Optional owning-session filter.' },
            depth: { type: 'string', enum: ['summary', 'full'], description: 'Full includes plans, touched files, verification, and request-specific data.' },
            limit: { type: 'number', description: 'Maximum results, default 50 and maximum 200.' },
            message: { type: 'string', description: 'Optional user recovery note included in the guarded handoff.' },
            reason: { type: 'string', description: 'Alias for message during recover.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'automation_dashboard',
        description:
          'Unified read-only operator snapshot for priorities, agents, schedules, tasks, managed Prometheus threads, teams, watches, recent outputs, and app update status. Prefer over chaining granular list/detail tools.',
        parameters: {
          type: 'object',
          required: [],
          properties: {
            limit: { type: 'number', description: 'Max rows per section, including agents and teams. Default 25. Agent/team counts include all matches.' },
            include_done: { type: 'boolean', description: 'Include completed/cancelled internal watches, not just active watches.' },
            depth: { type: 'string', enum: ['summary', 'full'], description: 'summary (default) caps produced output/results for a compact snapshot; full returns untruncated output for reading actual work product.' },
            agent_id: { type: 'string', description: 'Optional: focus the snapshot on a single agent (its jobs, tasks, recent runs, last output). Omits the teams section.' },
            include: {
              type: 'array',
              items: { type: 'string', enum: ['agents', 'teams', 'outputs'] },
              description: 'Optional: request extra sections. Default is none. "agents" = per-agent joined view, "teams" = team rollups, "outputs" = recent runs + last produced output per agent.',
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'background_ops',
        description:
          'Background agents. spawn starts a parallel agent (this turn cannot finalize until same-turn workers finish and their results are injected); steer guides a running worker; stop requests cancellation (wait for stopRequested to clear); restart with message continues a failed or worker-stopped execution under a new ID, never an operator cancellation; silence alone does not mean a worker stopped; follow_up asks a completed worker another question in its existing conversation (same parent chat; use the returned new execution ID for wait/status); wait pauses this turn until the waited agents finish or wait_ms elapses (returns early on completion); status/progress check state; join is system-only.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: {
              type: 'string',
              enum: ['spawn', 'follow_up', 'steer', 'stop', 'restart', 'status', 'progress', 'wait', 'join'],
              description: 'Background operation to run.',
            },
            prompt: {
              type: 'string',
              description: 'For spawn: fully self-contained task instructions. Include all context, paths, URLs, and exact parameters.',
            },
            task_prompt: {
              type: 'string',
              description: 'Alias for prompt.',
            },
            background_id: {
              type: 'string',
              description: 'Background agent ID for follow_up/steer/stop/restart/status/progress/wait/join.',
            },
            message: {
              type: 'string',
              description: 'For follow_up or restart: the new question or continuation instruction. For steer: guidance for the active worker.',
            },
            background_ids: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional IDs for wait.',
            },
            wait_ms: {
              type: 'number',
              description: 'For wait: maximum milliseconds to wait. The wait returns early as soon as all waited agents finish, so a generous value (e.g. 300000) costs nothing extra.',
            },
            timeout_ms: {
              type: 'number',
              description: 'Timeout for wait/join, or turn-end wait cap for spawn policies.',
            },
            join_policy: {
              type: 'string',
              enum: ['wait_all', 'wait_until_timeout', 'best_effort_merge'],
              description: 'Spawn/join merge policy. Default spawn policy is wait_all.',
            },
            tags: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional spawn tracking tags.',
            },
            model: { type: 'string', description: 'Optional explicit spawn model override. Use a provider model ID (for example gpt-5.6-sol or gpt-5.6-luna); otherwise background_task routing is used.' },
            provider: { type: 'string', description: 'Optional explicit provider override.' },
            reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], description: 'Reasoning override. Persistent uses much more of your plan; only when explicitly requested on openai_codex/gpt-6.3-astra.' },
            speed: { type: 'string', enum: ['standard', 'fast'], description: 'Optional spawn speed tier. "fast" = OpenAI/Codex priority service tier (GPT-5.x/GPT-6) or Anthropic fast mode (Opus 5 / Opus 4.8); requires explicit provider+model. Use only when the user asks for fast mode.' },
            tool_categories: {
              type: 'array',
              items: { type: 'string' },
              description: 'For spawn: tool categories the worker starts with (e.g. ["workspace_write"], ["browser_automation"]). Workers get core tools only plus these; the task prompt is NOT keyword-scanned for categories, so declare what the job needs. The worker can still call request_tool_category.',
            },
            work_dir: {
              type: 'string',
              description: 'For spawn: absolute working directory for the worker, e.g. a git worktree (C:\\Users\\...\\promsrc-pr\\my-fix). Relative paths and workspace_run default cwd resolve there; the worker keeps access to your workspace for reports. Must be inside a directory you can already access.',
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'background_spawn',
        description:
          'Spawn a one-time ephemeral background agent (full tool-capable LLM call) to run a task in parallel while you continue your primary work. ' +
          'The foreground turn cannot finalize until each spawned worker completes or fails; every completion is injected into the live context before the final response is synthesized. Result is automatically merged — NEVER call background_join manually.\n\n' +
          'PREFER FOR ASAP/URGENT PARALLEL WORK: when work needs to start immediately but should not block your current tool sequence, use background_spawn instead of subagent_spawn. ' +
          'Good fits include independent memory writes, codebase scans, web research, and other data gathering that can run while the main flow continues.\n\n' +
          'USE WHEN all 3 conditions are true:\n' +
          '  1. The work is independent of your primary tool sequence (no shared dependencies)\n' +
          '  2. It can start right now with everything it needs (all context is in the prompt)\n' +
          '  3. You do NOT need its result before your immediate next action\n\n' +
          'DO NOT USE WHEN: the result is required to choose your next step, this IS your primary blocking task, or you need a durable named subagent/persona.\n\n' +
          'PROMPT MUST BE FULLY SELF-CONTAINED — the bg agent has no session history. Include file paths, ' +
          'exact content, specific tool calls, and all parameters. Never say "what we discussed" or "the current task."',
        parameters: {
          type: 'object',
          required: ['prompt'],
          properties: {
            prompt: { type: 'string', description: 'Fully self-contained instructions. Include all context, file paths, and exact parameters — the agent has no session history.' },
            join_policy: {
              type: 'string',
              enum: ['wait_all', 'wait_until_timeout', 'best_effort_merge'],
              description: 'Auto-merge policy at turn-end. Default: wait_all.',
            },
            timeout_ms: { type: 'number', description: 'Optional wait cap used by timeout-based policies. Default 120000.' },
            tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags for tracking/grouping.' },
            resource_ids: { type: 'array', items: { type: 'string' }, description: 'Optional explicit resource IDs to authorize for this worker. If omitted, no thread resources are inherited.' },
            work_dir: { type: 'string', description: 'Optional absolute working directory for the worker (e.g. a git worktree). Relative paths and workspace_run default cwd resolve there.' },
            model: { type: 'string', description: 'Optional provider model ID, for example gpt-5.6-sol or gpt-5.6-luna.' },
            provider: { type: 'string', description: 'Optional provider override.' },
            reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], description: 'Optional reasoning override.' },
            speed: { type: 'string', enum: ['standard', 'fast'], description: 'Optional spawn speed tier. "fast" = OpenAI/Codex priority service tier (GPT-5.x/GPT-6) or Anthropic fast mode (Opus 5 / Opus 4.8); requires explicit provider+model. Use only when the user asks for fast mode.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'background_steer',
        description:
          'Send a live steer message to an active background agent. The message is queued in that worker\'s runtime inbox and consumed before its next action or final response. Use background_ops(action:"steer") in normal operation.',
        parameters: {
          type: 'object',
          required: ['background_id', 'message'],
          properties: {
            background_id: { type: 'string', description: 'Active background agent ID returned by background_spawn.' },
            message: { type: 'string', description: 'Correction, constraint, or new guidance for the active worker.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'background_wait',
        description:
          'Pause this foreground turn until the waited background agents finish, or until wait_ms/timeout_ms elapses, whichever comes first. It returns early as soon as they all finish, so prefer one generous wait (e.g. 300000) over repeated short polls. ' +
          'If background_id/background_ids are omitted, waits on active background agents spawned by this chat session. This does not merge results; the finalization gate still merges all same-turn background results before the final reply.',
        parameters: {
          type: 'object',
          required: [],
          properties: {
            background_id: { type: 'string', description: 'Optional single background agent ID returned by background_spawn.' },
            background_ids: { type: 'array', items: { type: 'string' }, description: 'Optional list of background agent IDs returned by background_spawn.' },
            wait_ms: { type: 'number', description: 'Maximum milliseconds to wait; returns early when all waited agents finish. Example: 300000.' },
            timeout_ms: { type: 'number', description: 'Alias for wait_ms.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'background_status',
        description: 'Check whether a background agent is still running, completed, or failed. Omit background_id to list this session\'s background agents. Only poll mid-turn when needed; results auto-merge at turn end.',
        parameters: {
          type: 'object',
          properties: {
            background_id: { type: 'string', description: 'ID returned by background_spawn. Omit to list all of this session\'s agents.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'background_progress',
        description: 'Alias of background_status. Omit background_id to list this session\'s background agents.',
        parameters: {
          type: 'object',
          properties: {
            background_id: { type: 'string', description: 'ID returned by background_spawn.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'background_join',
        description:
          'SYSTEM USE ONLY — do not call this manually. The finalization gate runs background_join automatically at the end of every turn to merge completed background agents into the response. ' +
          'Calling it yourself is redundant and may cause double-merge.',
        parameters: {
          type: 'object',
          required: ['background_id'],
          properties: {
            background_id: { type: 'string', description: 'ID returned by background_spawn.' },
            join_policy: {
              type: 'string',
              enum: ['wait_all', 'wait_until_timeout', 'best_effort_merge'],
              description: 'Override join policy.',
            },
            timeout_ms: { type: 'number', description: 'Optional wait timeout.' },
          },
        },
      },
    },
    // ── Background Agent Plan Tools (bg_agent execution mode only) ──────────
    // Isolated plan tracking for background agents. Never touches the main plan
    // panel or background task records. Lives in memory, keyed by bg session ID.
    {
      type: 'function',
      function: {
        name: 'bg_plan_declare',
        description:
          'Declare a step-by-step plan for this background agent\'s multi-step work. ' +
          'Call this at the start if your task has 2 or more meaningful phases. ' +
          'Completely isolated from the main agent\'s plan panel — safe to use without interference. ' +
          'After declaring, execute Step 1 immediately. Call bg_plan_advance when each step completes.',
        parameters: {
          type: 'object',
          required: ['steps'],
          properties: {
            steps: {
              type: 'array',
              items: { type: 'string' },
              description: 'Step labels in order (2–8 steps). Each is a short phase description.',
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'bg_plan_advance',
        description:
          'Mark the current step complete and advance to the next one. ' +
          'Call this after finishing each step\'s tool calls. Returns the next step to execute, ' +
          'or confirms all steps are done when the final step is advanced.',
        parameters: {
          type: 'object',
          required: [],
          properties: {
            note: { type: 'string', description: 'Optional short note about what was completed in this step.' },
          },
        },
      },
    },
    // ── Progress Plan Tool ────────────────────────────────────────
    {
      type: 'function',
      function: {
        name: 'declare_plan',
        description: `${USER_PLAN_INSTRUCTION} Track 2–6 milestones. Browser and desktop tools do not auto-advance the plan. Native file operations, terminal checks, browser actions, and verification results can all supply milestone evidence.`,
        parameters: {
          type: 'object',
          required: ['steps'],
          properties: {
            steps: {
              type: 'array',
              items: { type: 'string' },
              description: 'Ordered list of 2–6 high-level phases, e.g. ["Capture screen and focus app", "Scroll and read content", "Summarize for user"]',
            },
            task_summary: {
              type: 'string',
              description: 'One-line summary of the overall task, shown as the plan header',
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'complete_plan_step',
        description:
          'Mark the current declare_plan phase finished and move to the next plan line. Emit it in the SAME parallel tool batch as the next phase\'s first tool call (or alongside the final verification call), so it never costs its own round trip. Use after you finish a phase (e.g. desktop focus + screenshots done) before starting the next. Include concrete evidence in note when available: native file-tool results, terminal/workspace_run workspaceChanges, browser/desktop results, or verification output are all valid. Do not wait for a native file tool when the active workspace mode exposes only terminal/workspace_run; plan bookkeeping is non-blocking and should still advance when the phase is complete.',
        parameters: {
          type: 'object',
          properties: {
            note: { type: 'string', description: 'Concrete one-line evidence, including the file, terminal/workspace_run command, browser action, or verification result when relevant (e.g. "Updated games/foo/index.html with workspace_run and verified the page loads").' },
          },
        },
      },
    },
    // ── Step Completion Tool (background tasks only) ──────────────────────
    {
      type: 'function' as const,
      function: {
        name: 'step_complete',
        description:
          'Mark the current background task step as complete and advance to the next step. ' +
          'Call this after you finish ALL tool calls for a step. ' +
          'Only valid during autonomous background task execution — do NOT call this in interactive chat.',
        parameters: {
          type: 'object',
          required: [],
          properties: {
            note: {
              type: 'string',
              description: 'Optional one-line summary of what was accomplished in this step.',
            },
            step_index: {
              type: 'number',
              description: 'Optional: explicit 0-based step index to complete. Defaults to current step.',
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'dispatch_to_agent',
        description: 'Route a task or message to a specific named agent by ID. Creates a background task for that agent and returns immediately. Use agent_list() first to see available agents.',
        parameters: {
          type: 'object',
          required: ['agent_id', 'message'],
          properties: {
            agent_id: { type: 'string', description: 'The ID of the agent to dispatch to (from agent_list)' },
            message: { type: 'string', description: 'The task/message to send to the agent. Be specific and self-contained.' },
            context: { type: 'string', description: 'Optional additional context for the agent' },
          },
        },
      },
    },
  ];
}

export function ensurePrometheusThreadOpsForSupervision(toolDefs: any[], enabled: boolean): any[] {
  if (!enabled || toolDefs.some((tool: any) => String(tool?.function?.name || '') === 'prometheus_thread_ops')) return toolDefs;
  const definition = getAgentTeamScheduleTools()
    .find((tool: any) => String(tool?.function?.name || '') === 'prometheus_thread_ops');
  return definition ? [definition, ...toolDefs] : toolDefs;
}
