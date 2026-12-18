// Manual benchmarks only. The provider profile comes from the ROOK_MODEL_* environment or from a
// private JSON file passed with --config. Values are never printed; errors name only the setting.
import { readFile } from 'node:fs/promises'
import { readLimits } from '../apps/cli/src/limits'
import type { ModelConfig } from '../packages/reviewer/src/index'
import { isJsonObject } from './json'

/** Parse `{ baseUrl, model, apiKey }` from a private config file. Never echoes a value. */
export const parseConfigFile = (
  text: string,
): Pick<ModelConfig, 'baseUrl' | 'model' | 'apiKey'> => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('The benchmark config is not valid JSON')
  }
  if (!isJsonObject(value)) {
    throw new Error('The benchmark config must be an object')
  }
  const { baseUrl, model, apiKey } = value
  if (typeof baseUrl !== 'string' || !baseUrl.startsWith('https://')) {
    throw new Error('The benchmark config needs an HTTPS baseUrl')
  }
  if (typeof model !== 'string' || !model.trim()) {
    throw new Error('The benchmark config needs a model')
  }
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error('The benchmark config needs an apiKey')
  }
  return { baseUrl, model: model.trim(), apiKey: apiKey.trim() }
}

/** Load the profile from `--config <file>` when given, otherwise from the environment. */
export async function loadModelConfig(
  configFile: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ModelConfig> {
  if (configFile) {
    return { ...parseConfigFile(await readFile(configFile, 'utf8')), ...readLimits({}, env) }
  }
  const { ROOK_MODEL_BASE_URL: baseUrl, ROOK_MODEL: name, ROOK_MODEL_API_KEY_FILE: keyFile } = env
  if (!baseUrl || !name || !keyFile || !baseUrl.startsWith('https://')) {
    throw new Error('Set ROOK_MODEL_BASE_URL (HTTPS), ROOK_MODEL and ROOK_MODEL_API_KEY_FILE')
  }
  const key = (await readFile(keyFile, 'utf8')).trim()
  if (!key) {
    throw new Error('Empty key')
  }
  return { baseUrl, model: name, apiKey: key, ...readLimits({}, env) }
}

/** Remove the key and endpoint from any text that leaves the process. */
export const redact = (text: string, model: ModelConfig | undefined) =>
  model?.apiKey
    ? text.replaceAll(model.apiKey, '[redacted]').replaceAll(model.baseUrl, '[private]')
    : text
