import { limitRanges } from '@rook/core'
import { defaultBudget } from '@rook/reviewer'
import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from './config'
import {
  LIMIT_KEYS,
  decodeStored,
  defaultLimits,
  loadExternalLimits,
  parseConfigFile,
  resolveSettings,
  SettingsError,
  validatePatch,
} from './settings'

const none = { file: {}, environment: {} }
const noFile = () => {
  throw new Error('unavailable')
}

describe('review limit resolution', () => {
  it('uses reviewer defaults, all within the advertised ranges', () => {
    const settings = resolveSettings(none, {})
    for (const key of LIMIT_KEYS) {
      const [min, max] = limitRanges[key]
      const entry = settings[key]
      expect(entry).toEqual({ value: defaultBudget[key], source: 'default' })
      expect(entry.value).toBeGreaterThanOrEqual(min)
      expect(entry.value).toBeLessThanOrEqual(max)
    }
  })

  it('applies default < database < file < environment per field', () => {
    const settings = resolveSettings(
      { file: { maxRequests: 20, maxToolCalls: 30 }, environment: { maxToolCalls: 40 } },
      { wallSeconds: 120, maxRequests: 10, maxToolCalls: 5 },
    )
    expect(settings.wallSeconds).toEqual({ value: 120, source: 'database' })
    expect(settings.maxRequests).toEqual({ value: 20, source: 'file' })
    expect(settings.maxToolCalls).toEqual({ value: 40, source: 'environment' })
    expect(settings.maxFindings).toEqual({ value: defaultLimits().maxFindings, source: 'default' })
  })

  it('ignores stored values that are malformed or out of range', () => {
    expect(decodeStored('{"wallSeconds":5,"maxFiles":12,"other":1,"maxTokens":"9000"}')).toEqual({
      maxFiles: 12,
    })
    expect(decodeStored('not json')).toEqual({})
    expect(decodeStored(undefined)).toEqual({})
  })
})

describe('external review limits', () => {
  it('reads strict YAML and environment values', () => {
    const files: Record<string, string> = {
      '/cfg/rook.yaml': 'review:\n  wallSeconds: 300\n  maxFindings: 5\n',
    }
    const limits = loadExternalLimits(
      { ROOK_CONFIG_FILE: '/cfg/rook.yaml', ROOK_REVIEW_MAX_TOKENS: '50000' },
      (path) => files[path] ?? noFile(),
    )
    expect(limits).toEqual({
      file: { wallSeconds: 300, maxFindings: 5 },
      environment: { maxTokens: 50_000 },
    })
    expect(parseConfigFile('')).toEqual({})
    expect(parseConfigFile('review:\n')).toEqual({})
  })

  it.each([
    ['unknown top-level key', 'auth:\n  mode: trusted-proxy\n'],
    ['unknown review key', 'review:\n  maxVerifications: 3\n'],
    ['out of range', 'review:\n  maxRequests: 241\n'],
    ['fraction', 'review:\n  maxRequests: 2.5\n'],
    ['quoted number', 'review:\n  maxRequests: "10"\n'],
    ['interpolation', 'review:\n  maxRequests: ${ROOK_SECRET}\n'],
    ['duplicate key', 'review:\n  maxRequests: 10\n  maxRequests: 11\n'],
    ['custom tag', 'review:\n  maxRequests: !env SECRET\n'],
    ['alias', 'base: &b 10\nreview:\n  maxRequests: *b\n'],
    ['sequence', '- 1\n- 2\n'],
    ['syntax', 'review: [\n'],
  ])('rejects %s in the config file', (_name, text) => {
    expect(() => parseConfigFile(text)).toThrow(SettingsError)
  })

  it.each([
    ['ROOK_REVIEW_WALL_SECONDS', '9'],
    ['ROOK_REVIEW_WALL_SECONDS', '3601'],
    ['ROOK_REVIEW_MAX_REQUESTS', '1.5'],
    ['ROOK_REVIEW_MAX_FILES', '-1'],
    ['ROOK_REVIEW_MAX_TOKENS', ''],
    ['ROOK_REVIEW_MAX_FINDINGS', '0x10'],
  ])('rejects %s=%s without echoing the value', (key, value) => {
    expect(() => loadExternalLimits({ [key]: value }, noFile)).toThrow(SettingsError)
    expect(() => loadConfig({ [key]: value })).toThrow(ConfigError)
    // The message names the variable and range only.
    expect(() => loadConfig({ [key]: value })).toThrow(
      new RegExp(`^${key} must be an integer between \\d+ and \\d+$`),
    )
  })

  it('stops startup when the config file is unreadable or invalid', () => {
    expect(() => loadConfig({ ROOK_CONFIG_FILE: '/missing.yaml' })).toThrow(
      'ROOK_CONFIG_FILE could not be read',
    )
    expect(() =>
      loadConfig({ ROOK_CONFIG_FILE: '/rook.yaml' }, () => 'review:\n  maxFiles: 0\n'),
    ).toThrow(ConfigError)
  })
})

describe('settings edits', () => {
  const current = resolveSettings({ file: { maxFiles: 50 }, environment: { maxTokens: 9000 } }, {})

  it('accepts valid unmanaged values', () => {
    expect(validatePatch({ wallSeconds: 60, maxFindings: 3 }, current)).toEqual({
      ok: true,
      values: { wallSeconds: 60, maxFindings: 3 },
    })
  })

  it.each([
    [{}, 400],
    [{ budget: 1 }, 400],
    [{ maxVerifications: 3 }, 400],
    [{ wallSeconds: 9 }, 400],
    [{ wallSeconds: '60' }, 400],
    [{ wallSeconds: 60.5 }, 400],
    [{ maxFiles: null }, 409],
    [{ maxFiles: 40 }, 409],
    [{ maxTokens: 5000 }, 409],
    [{ wallSeconds: 60, maxTokens: 5000 }, 409],
  ])('rejects %j with %i', (body, status) => {
    expect(validatePatch(body, current)).toMatchObject({ ok: false, status })
  })
})
