const ROUTES = [
  ['thread_interrupt_request', 'thread-protocol', 'thread_response', 'P0'],
  ['thread_respond_request', 'thread-protocol', 'thread_response', 'P0'],
  ['thread_close_request', 'thread-protocol', 'thread_response', 'P0'],
  ['thread_list_request', 'thread-protocol', 'thread_response', 'P1'],
  ['thread_open_request', 'thread-protocol', 'thread_response', 'P1'],
  ['thread_renew_request', 'thread-protocol', 'thread_response', 'P1'],
  ['thread_history_request', 'thread-protocol', 'thread_response', 'P1'],
  ['thread_item_request', 'thread-protocol', 'thread_response', 'P1'],
  ['thread_options_request', 'thread-protocol', 'thread_response', 'P1'],
  ['thread_send_request', 'thread-protocol', 'thread_response', 'P1'],
  ['thread_rename_request', 'thread-protocol', 'thread_response', 'P1'],
  ['ping', 'agent-message-router', 'pong', 'P0'],
  ['cancel_generation', 'agent-message-router', 'cancel_generation_ack/error-on-reject', 'P0'],
  ['tool_approval_response', 'agent-message-router', 'tool_approval_ack/error-on-reject', 'P0'],
  ['question_answer', 'agent-message-router', 'question_answer_ack/question_status/error-on-reject', 'P0'],
  ['terminal_input', 'terminal-request-route', 'terminal_output/state', 'P0'],
  ['terminal_cancel', 'terminal-request-route', 'terminal_output/state', 'P0'],
  ['terminal_pty_input', 'workspace-pty-manager', 'terminal_pty_error-on-reject', 'P0'],
  ['terminal_pty_interrupt', 'workspace-pty-manager', 'terminal_pty_interrupt_response', 'P0'],
  ['terminal_pty_keepalive', 'workspace-pty-manager', 'terminal_pty_error-on-reject', 'P0'],
  ['permission_response', 'file-request-route', 'pending-file-response', 'P0'],

  ['user_text', 'agent-message-router', 'stream_*', 'P1'],
  ['user_text_chunk', 'agent-message-router', 'stream_*', 'P1'],
  ['session_create', 'session-handler', 'session_response', 'P1'],
  ['session_update_settings', 'session-handler', 'session_update_settings_response', 'P1'],
  ['claude_session_list_request', 'session-handler', 'claude_session_list_response', 'P1'],
  ['session_sync_request', 'session-handler', 'session_sync_response', 'P1'],
  ['usage_sync_request', 'agent-message-router', 'usage_sync_response', 'P1'],
  ['usage_health_request', 'agent-message-router', 'usage_health_response', 'P1'],
  ['usage_subscriptions_request', 'agent-message-router', 'usage_subscriptions_response', 'P1'],
  ['session_delete', 'session-handler', 'none', 'P1'],
  ['clear_request', 'agent-message-router', 'clear_response', 'P1'],
  ['compact_request', 'agent-message-router', 'compact_response/stream_*', 'P1'],
  ['terminal_command', 'terminal-request-route', 'terminal_output/state', 'P1'],
  ['terminal_pty_open', 'workspace-pty-manager', 'terminal_pty_open_response', 'P1'],
  ['terminal_pty_resize', 'workspace-pty-manager', 'terminal_pty_resize_response', 'P1'],
  ['terminal_pty_close', 'workspace-pty-manager', 'terminal_pty_close_response', 'P1'],
  ['terminal_pty_attach', 'workspace-pty-manager', 'terminal_pty_attach_response', 'P1'],
  ['file_tree_request', 'file-request-route', 'file_tree_response', 'P1'],
  ['file_read_request', 'file-request-route', 'file_read_response', 'P1'],
  ['file_download_request', 'file-request-route', 'file_download_response', 'P1'],
  ['file_markdown_open_v3_request', 'markdown-file-service', 'file_markdown_open_v3_response', 'P1'],
  ['file_markdown_save_v3_request', 'markdown-file-service', 'file_markdown_save_v3_response', 'P1'],
  ['file_markdown_open_v4_request', 'markdown-file-service', 'file_markdown_open_v4_response', 'P1'],
  ['file_search_request', 'file-request-route', 'file_search_response', 'P1'],
  ['file_mkdir_request', 'file-request-route', 'file_mkdir_response', 'P1'],
  ['file_write_request', 'file-mutation-route', 'file_write_response', 'P1'],
  ['file_create_request', 'file-mutation-route', 'file_create_response', 'P1'],
  ['file_rename_request', 'file-mutation-route', 'file_rename_response', 'P1'],
  ['file_delete_request', 'file-mutation-route', 'file_delete_response', 'P1'],
  ['file_mutation_begin_request', 'file-mutation-route', 'file_mutation_begin_response', 'P1'],
  ['file_mutation_chunk_request', 'file-mutation-route', 'file_mutation_chunk_response', 'P1'],
  ['file_mutation_status_request', 'file-mutation-route', 'file_mutation_status_response', 'P1'],
  ['file_mutation_commit_request', 'file-mutation-route', 'file_mutation_commit_response', 'P1'],
  ['file_mutation_abort_request', 'file-mutation-route', 'file_mutation_abort_response', 'P1'],
  ['permission_grant', 'session-handler', 'permission_grant_ack', 'P1'],
  ['client_list', 'client-handler', 'client_list_response', 'P1'],
  ['client_remove', 'client-handler', 'client_remove_response', 'P1'],
  ['pairing_reconcile_request', 'agent-message-router', 'pairing_reconcile_response', 'P1'],
  ['workspace_list_request', 'workspace-discovery', 'workspace_list_response', 'P1'],

  ['server_meta_request', 'agent-message-router', 'server_meta', 'P2'],
  ['capability_probe_request', 'agent-message-router', 'capability_probe_response', 'P2'],
  ['capability_probe', 'agent-message-router', 'capability_probe_response', 'P2'],
  ['agent_probe_request', 'agent-probe', 'agent_probe_progress/result', 'P2'],
  ['skill_probe_request', 'skill-probe', 'skill_probe_response', 'P2'],
  ['glm_proxy_status_request', 'glm-proxy-route', 'glm_proxy_status_response', 'P2'],
  ['glm_proxy_configure_request', 'glm-proxy-route', 'glm_proxy_configure_response', 'P2'],
  ['glm_proxy_start_request', 'glm-proxy-route', 'glm_proxy_start_response', 'P2'],
  ['glm_proxy_probe_request', 'glm-proxy-route', 'glm_proxy_probe_response', 'P2'],
  ['glm_proxy_stop_request', 'glm-proxy-route', 'glm_proxy_stop_response', 'P2'],
  ['glm_proxy_delete_request', 'glm-proxy-route', 'glm_proxy_delete_response', 'P2'],
  ['restart_agent', 'agent-maintenance-service', 'restart_response', 'P2'],
  ['upgrade_agent', 'agent-maintenance-service', 'upgrade_response', 'P2'],
];

const AGENT_MESSAGE_CATALOG = Object.freeze(ROUTES.map(([ccType, handler, response, priority]) => (
  Object.freeze({ cc_type: ccType, handler, response, priority })
)));

const ROUTE_BY_TYPE = new Map(AGENT_MESSAGE_CATALOG.map(route => [route.cc_type, route]));

function routeDefinitionFor(ccType) {
  return ROUTE_BY_TYPE.get(ccType) || null;
}

function isThreadRequest(ccType) {
  return routeDefinitionFor(ccType)?.handler === 'thread-protocol';
}

module.exports = {
  isThreadRequest,
  AGENT_MESSAGE_CATALOG,
  routeDefinitionFor,
};
