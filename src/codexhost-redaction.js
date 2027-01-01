const { redactCredentials } = require('./redact-credentials');

function hostFilters({ web, external }) {
  const secrets = [web?.token, external?.token].filter(Boolean);
  const mask = value => secrets.reduce((s, token) => s.replaceAll(token, '[redacted]'),
    typeof value === 'string' ? value : '');
  return { clean: value => redactCredentials(mask(value)), filter: textFilter(secrets, mask) };
}

// Keep a possible token prefix across adjacent deltas. Offsets still refer
// to the original Host text, never its redacted representation.
function textFilter(secrets, mask) {
  let pending = '';
  return (value, final = false) => {
    const text = mask(pending + value);
    pending = '';
    if (!final) {
      // Hold incomplete credential-like words until the next separator.
      pending = /(?:\b(?:eyJ|[sap]k-)[\w.\-]*|\b(?:Bearer|Basic)\s+[\w.+~\/=\-]*|(?:token|secret|password|api[-_]?key)["']?\s*[:=]\s*["']?[^\s"',}]*)$/i.exec(text)?.[0] || '';
      const tail = /\b(?:e|ey|s|a|p|sk|ak|pk|b|be|bea|bear|beare|bearer|ba|bas|basi|basic)$/i.exec(text)?.[0];
      if (tail && tail.length > pending.length) pending = tail;
      for (const token of secrets) {
        for (let n = Math.min(text.length, token.length - 1); n > pending.length; n--) {
          if (text.endsWith(token.slice(0, n))) {
            pending = text.slice(-n);
            break;
          }
        }
      }
    }
    return redactCredentials(text.slice(0, text.length - pending.length));
  };
}

module.exports = { hostFilters };
