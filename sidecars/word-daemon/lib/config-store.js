'use strict';

const { atomicWriteJson, readJsonSafe } = require('./paths');

const VALID_CATS = ['neon', 'hydrogen', 'carbon', 'argon'];
const VALID_MODELS = ['inherit', 'flash', 'pro', 'flash_lite'];
const VALID_BIND_MODES = ['auto', 'pinned'];

const DEFAULT_CONFIG = {
  widgetEnabled: true,
  activeCat: 'neon',
  aiModel: 'inherit', // 'inherit' = keep the bound Antigravity conversation's own model
  bindMode: 'auto', // 'auto' (follow latest/matching project conv) | 'pinned' (stick to boundConversationId)
  boundConversationId: '',
  trackChangesDefault: true,
  autoAttachWordContext: true,
  writingStylePrompt: '',
  widgetMode: 'bar',
  widgetOpacity: 0.96,
};

function sanitizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    widgetEnabled: typeof src.widgetEnabled === 'boolean' ? src.widgetEnabled : DEFAULT_CONFIG.widgetEnabled,
    activeCat: VALID_CATS.includes(src.activeCat) ? src.activeCat : DEFAULT_CONFIG.activeCat,
    aiModel: VALID_MODELS.includes(src.aiModel) ? src.aiModel : DEFAULT_CONFIG.aiModel,
    bindMode: VALID_BIND_MODES.includes(src.bindMode) ? src.bindMode : DEFAULT_CONFIG.bindMode,
    boundConversationId:
      typeof src.boundConversationId === 'string' ? src.boundConversationId.trim().slice(0, 128) : '',
    trackChangesDefault:
      typeof src.trackChangesDefault === 'boolean' ? src.trackChangesDefault : DEFAULT_CONFIG.trackChangesDefault,
    autoAttachWordContext:
      typeof src.autoAttachWordContext === 'boolean' ? src.autoAttachWordContext : DEFAULT_CONFIG.autoAttachWordContext,
    writingStylePrompt:
      typeof src.writingStylePrompt === 'string' ? src.writingStylePrompt.slice(0, 600) : DEFAULT_CONFIG.writingStylePrompt,
    widgetMode: src.widgetMode === 'ball' ? 'ball' : 'bar',
    widgetOpacity:
      typeof src.widgetOpacity === 'number' && Number.isFinite(src.widgetOpacity)
        ? Math.min(1, Math.max(0.7, src.widgetOpacity))
        : DEFAULT_CONFIG.widgetOpacity,
  };
}

class ConfigStore {
  constructor(files) {
    this.files = files;
    this.config = sanitizeConfig(readJsonSafe(files.configPath, DEFAULT_CONFIG));
  }

  getConfig() {
    return { ...this.config };
  }

  updateConfig(patch) {
    const next = sanitizeConfig({ ...this.config, ...(patch && typeof patch === 'object' ? patch : {}) });
    this.config = next;
    try {
      atomicWriteJson(this.files.configPath, this.config);
    } catch {}
    return this.getConfig();
  }
}

module.exports = {
  DEFAULT_CONFIG,
  VALID_CATS,
  VALID_MODELS,
  VALID_BIND_MODES,
  ConfigStore,
};
