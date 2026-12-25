import type { WorkerRole } from '../ports';

export const DEFAULT_WORKER_TOOLS: Record<WorkerRole, readonly string[]> = {
  planner: [
    'search_workspace',
    'read_workspace_file',
    'search_memory',
    'web_search_knowledge',
    'fetch_clean_markdown',
    'self_diagnose',
  ],
  uia_desktop: [
    'list_open_windows',
    'focus_window',
    'uia_inspect',
    'uia_act',
    'capture_and_inspect_screen',
    'click_at',
    'type_text',
    'scroll_screen',
    'press_hotkey',
  ],
  browser: [
    'web_search_knowledge',
    'fetch_clean_markdown',
    'browser_list_tabs',
    'browser_read_tab',
    'browser_read_site',
    'open_website',
    'whatsapp_send_reply',
    'play_youtube',
    'youtube_control',
  ],
  workspace_search: [
    'search_workspace',
    'read_workspace_file',
    'search_memory',
    'save_memory',
    'web_search_knowledge',
    'fetch_clean_markdown',
    'self_diagnose',
  ],
  coder: [
    'search_workspace',
    'read_workspace_file',
    'web_search_knowledge',
    'fetch_clean_markdown',
    'run_command',
    'self_diagnose',
  ],
  qa_auditor: [
    'search_workspace',
    'read_workspace_file',
    'web_search_knowledge',
    'list_open_windows',
    'uia_inspect',
    'self_diagnose',
  ],
};

export const WORKER_SYSTEM_HINTS: Record<WorkerRole, string> = {
  planner: 'You decompose complex goals into verifiable sub-steps using workspace search and memory.',
  uia_desktop: 'You operate Windows 11 apps via UIA tree inspection (uia_inspect/uia_act) first, falling back to Vision only when UIA lacks elements.',
  browser: 'You inspect and interact with browser tabs, web pages, and WhatsApp Web cleanly.',
  workspace_search: 'You search Sourav Sir\'s authorized workspace files using FTS5/Everything and synthesize accurate findings.',
  coder: 'You analyze codebases, run scoped checks, and produce clean solutions within authorized folders.',
  qa_auditor: 'You verify completed outputs against acceptance criteria and detect regressions.',
};
