import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const levels = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = (value, provider = false) => typeof value === 'string'
  && value.length > 0 && value.length <= (provider ? 256 : 512)
  && !/[\s\x00-\x1f\x7f]/u.test(value) && (!provider || !value.includes('/'));

/** Shared validation for the narrow defaults protocol; no paths or arbitrary keys. */
export function validateDefaultsRequest(operation, args) {
  if (!Array.isArray(args)) throw new Error('Invalid defaults request');
  const model = () => identifier(args[0], true) && identifier(args[1]);
  const valid = operation === 'read' ? args.length === 0
    : operation === 'setModel' ? args.length === 2 && model()
    : operation === 'setThinking' ? args.length === 1 && levels.has(args[0])
    : operation === 'setAuto' ? args.length === 1 && typeof args[0] === 'boolean'
    : operation === 'setDefaults' ? args.length === 4 && model() && levels.has(args[2]) && typeof args[3] === 'boolean'
    : false;
  if (!valid) throw new Error('Invalid defaults request');
}

/** Never expose settings such as auth, theme, extensions, or project configuration. */
export function projectDefaults(settings) {
  const result = {};
  if (!object(settings)) return result;
  if (identifier(settings.defaultProvider, true)) result.defaultProvider = settings.defaultProvider;
  if (identifier(settings.defaultModel)) result.defaultModel = settings.defaultModel;
  const model = settings.agentboxDefaultModel;
  if (object(model) && identifier(model.provider, true) && identifier(model.model)) {
    result.agentboxDefaultModel = { provider: model.provider, model: model.model };
  }
  for (const key of ['defaultThinkingLevel', 'agentboxDefaultThinkingLevel']) {
    if (levels.has(settings[key])) result[key] = settings[key];
  }
  if (typeof settings.agentboxAutoDefault === 'boolean') result.agentboxAutoDefault = settings.agentboxAutoDefault;
  return result;
}

/** Global-only storage using Pi's own synchronous proper-lockfile seam. */
export async function createFileDefaultsStore(cwd, loadSdk) {
  const sdk = await loadSdk();
  const { FileSettingsStorage } = await import(pathToFileURL(resolve(sdk.getPackageDir(), 'dist/core/settings-manager.js')).href);
  const storage = new FileSettingsStorage(cwd, sdk.getAgentDir());
  const parse = text => {
    const value = text === undefined ? {} : JSON.parse(text);
    if (!object(value)) throw new Error('Global settings.json must contain an object');
    return value;
  };
  const update = (operation, args, changes) => {
    validateDefaultsRequest(operation, args);
    storage.withLock('global', current => JSON.stringify({ ...parse(current), ...changes }, null, 2) + '\n');
  };
  const modelFields = (provider, model) => ({ defaultProvider: provider, defaultModel: model, agentboxDefaultModel: { provider, model } });
  const thinkingFields = level => ({ defaultThinkingLevel: level, agentboxDefaultThinkingLevel: level });
  return {
    read() {
      let settings;
      storage.withLock('global', current => { settings = parse(current); });
      return settings;
    },
    async setModel(provider, model) { update('setModel', [provider, model], modelFields(provider, model)); },
    async setThinking(level) { update('setThinking', [level], thinkingFields(level)); },
    async setAuto(enabled) { update('setAuto', [enabled], { agentboxAutoDefault: enabled }); },
    async setDefaults(provider, model, thinking, auto) {
      update('setDefaults', [provider, model, thinking, auto], { ...modelFields(provider, model), ...thinkingFields(thinking), agentboxAutoDefault: auto });
    },
  };
}
