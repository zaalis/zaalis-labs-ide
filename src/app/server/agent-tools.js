// @ts-check
'use strict';

// Browser, workspace and computer access given to an agent run.

const crypto = require('crypto');

const { PORT } = require('./environment');
const { macBuilds, workspaceTokens } = require('./services');
const { imageProvider } = require('./image-generation');
const { BROWSER_TOOL_TOKEN, browserHost, openInIntegratedBrowser } = require('./web-tools');

// The agent's browser tool exists only where the integrated browser does: in
// the desktop app, never for the phone remote.
function browserToolConfig(req) {
  if (req.isMobile || req.isBrowser || req.isTunnel || !browserHost.available()) return {};
  return { browserEndpoint: `http://127.0.0.1:${PORT}/api/internal/rust-browser`, browserToken: BROWSER_TOOL_TOKEN };
}

// Web searches made by the agent's server-side tools are replayed in the
// integrated browser so the user sees them happen (desktop only).
function mirrorWebTools(req, emit) {
  if (req.isMobile || req.isTunnel) return emit;
  let opened = 0;
  return (event) => {
    try {
      if (event && event.type === 'tool_started' && browserHost.available()) {
        const input = event.input || {};
        if ((event.tool === 'web_search' || event.tool === 'deep_search') && input.query) {
          browserHost.search(String(input.query), { newTab: true }).catch(() => {});
        } else if (event.tool === 'web_fetch' && input.url && opened < 6) {
          opened++;
          openInIntegratedBrowser(String(input.url), { background: true }).catch(() => {});
        }
      }
    } catch { /* mirroring is a courtesy: the agent’s own tool already ran */ }
    return emit(event);
  };
}

const computerTokens = new Map();

function stableWorkspaceConfig(req) {
  if (req.isMobile || req.isTunnel || req.isBrowser) return {};
  let entry = workspaceTokens.get(req.user.id);
  if (!entry) {
    entry = { token: crypto.randomBytes(32).toString('base64url'), agents: new Map() };
    workspaceTokens.set(req.user.id, entry);
  }
  return { workspaceEndpoint: `http://127.0.0.1:${PORT}/api/internal/rust-workspace`, workspaceToken: entry.token, macBuild: macBuilds.user(req.user.id).data.macs.length > 0, images: Boolean(imageProvider(req.user)) };
}

function stableComputerConfig(req) {
  if (req.isMobile || req.isTunnel || req.isBrowser) return {};
  let token = computerTokens.get(req.user.id);
  if (!token) {
    token = crypto.randomBytes(32).toString('base64url');
    computerTokens.set(req.user.id, token);
  }
  return { computerEndpoint: `http://127.0.0.1:${PORT}/api/internal/rust-computer`, computerToken: token };
}

module.exports = {
  browserToolConfig, mirrorWebTools, stableComputerConfig, stableWorkspaceConfig,
};
