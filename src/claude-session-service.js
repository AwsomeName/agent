const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');

const MAX_SESSIONS = 3;
const MAX_LINES = 200;

const ClaudeSessionService = {
  async listSessions(workspacePath) {
    const encoded = encodeWorkspacePath(workspacePath);
    const projectDir = path.join(os.homedir(), '.claude', 'projects', encoded);

    let files;
    try {
      files = await fs.promises.readdir(projectDir);
    } catch {
      return [];
    }

    const jsonlFiles = files.filter(f => f.endsWith('.jsonl'));
    const results = [];

    for (const file of jsonlFiles) {
      try {
        const meta = await extractSessionMeta(path.join(projectDir, file), file);
        if (meta) results.push(meta);
      } catch {
        // skip unreadable/parsable files
      }
    }

    results.sort((a, b) => new Date(b.last_active) - new Date(a.last_active));
    return results.slice(0, MAX_SESSIONS);
  },
};

function encodeWorkspacePath(workspacePath) {
  const normalized = path.resolve(workspacePath);
  return normalized.replace(/\//g, '-');
}

async function extractSessionMeta(filePath, fileName) {
  const sessionId = fileName.replace(/\.jsonl$/, '');
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    return null;
  }

  let title = null;
  let firstPrompt = null;
  let createdAt = null;
  let lineCount = 0;

  const stream = fs.createReadStream(filePath, { encoding: 'utf-8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      lineCount++;
      if (lineCount > MAX_LINES) break;

      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      if (!createdAt && obj.timestamp) {
        createdAt = obj.timestamp;
      }

      if (obj.type === 'ai-title' && obj.aiTitle) {
        title = obj.aiTitle;
      }

      if (!firstPrompt && obj.type === 'user' && obj.message && obj.message.content) {
        firstPrompt = extractTextContent(obj.message.content);
      }
    }
  } finally {
    stream.destroy();
  }

  return {
    session_id: sessionId,
    title: title || null,
    first_prompt: firstPrompt ? String(firstPrompt).slice(0, 200) : null,
    created_at: createdAt,
    last_active: stat.mtime.toISOString(),
    message_count: lineCount > MAX_LINES ? -1 : lineCount,
  };
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const textBlock = content.find(b => b.type === 'text' && b.text);
    return textBlock ? textBlock.text : null;
  }
  return null;
}

module.exports = { ClaudeSessionService };
