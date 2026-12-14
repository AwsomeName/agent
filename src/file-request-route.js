const FILE_REQUESTS = new Map([
  ['file_tree_request', ['file_tree_response', 'handleTreeRequest']],
  ['file_read_request', ['file_read_response', 'handleReadRequest']],
  ['file_download_request', ['file_download_response', 'handleDownloadRequest']],
  ['file_search_request', ['file_search_response', 'handleSearchRequest']],
  ['file_mkdir_request', ['file_mkdir_response', 'handleMkdirRequest']],
]);

function fileSessionDeniedForStore(from, data = {}, sessionStore) {
  if (data.file_scope === 'server') return false;
  if (!data.session_id) return true;
  const session = sessionStore?.get(data.session_id) || null;
  return !session || session.clientID !== from;
}

function resolveFileConstraintForStore(data = {}, sessionStore) {
  if (data.file_scope === 'server' || !data.session_id) return null;
  const session = sessionStore?.get(data.session_id) || null;
  if (!session?.workspaceRestricted) return null;
  return { workspacePath: session.workspacePath };
}

async function handleFileRequest({
  imClient,
  fileService,
  markdownFileService,
  sessions,
  from,
  data = {},
}) {
  if (data.cc_type === 'permission_response') {
    fileService.handlePermissionResponse(data, from);
    return true;
  }

  const route = FILE_REQUESTS.get(data.cc_type);
  if (!route) return false;
  if (data.cc_type === 'file_download_request' && data.download_v === 2) {
    if (!markdownFileService) {
      await imClient.sendCustomMessage(from, 'file_download_response', {
        request_id: data.request_id,
        status: 'error',
        download_v: 2,
        code: 'FILE_MUTATION_UNAVAILABLE',
        message: 'Bound Markdown download is unavailable',
      }).catch(() => {});
      return true;
    }
    return markdownFileService.handleBoundDownload(from, data);
  }
  const [responseType, method] = route;
  if (fileSessionDeniedForStore(from, data, sessions)) {
    await imClient.sendCustomMessage(from, responseType, {
      request_id: data.request_id,
      error: 'Access denied',
    }).catch(() => {});
    return true;
  }

  const constraint = resolveFileConstraintForStore(data, sessions);
  await fileService[method](from, data, constraint);
  return true;
}

module.exports = {
  FILE_REQUESTS,
  fileSessionDeniedForStore,
  handleFileRequest,
  resolveFileConstraintForStore,
};
