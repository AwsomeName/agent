// Scrub diagnostic text before truncating it or placing it in an error envelope.
function redactCredentials(value) {
  return String(value || '')
    .replace(/(https?:\/\/)[^\s/?#@]+@/gi, '$1[redacted]@')
    .replace(/https?:\/\/[^\s"'<>]*[?&](?:token|signature|sign|sig|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token)=[^\s"'<>]+/gi, '[redacted_signed_url]')
    .replace(/\b(Bearer|Basic)\s+[a-z0-9+._~\/-]+=*/gi, '$1 ***')
    .replace(/(token|secret|password|passwd|api[-_]?key|authorization)["']?\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s"',}]+)/gi, '$1=***')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted_jwt]')
    .replace(/\b(sk|pk|ak)-[A-Za-z0-9_-]{12,}/g, '$1-***');
}

module.exports = { redactCredentials };
