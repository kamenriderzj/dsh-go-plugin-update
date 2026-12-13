/**
 * npm registry 只读客户端：取 dist-tags.latest 与指定版本的 manifest。
 * 先试镜像源（国内更快），失败再回退官方源。只读取公开元数据，
 * 真正的安装/卸载仍交给 DSH 的 pluginManager。
 */

export const DEFAULT_REGISTRIES = Object.freeze([
  'https://registry.npmmirror.com',
  'https://registry.npmjs.org',
])

const USER_AGENT = 'dsh-go-plugin-updater/0.1.0'

export class RegistryError extends Error {
  constructor(code) {
    super(code)
    this.name = 'RegistryError'
    this.code = code
  }
}

/**
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @param {readonly string[]} [options.registries]
 * @param {number} [options.maxBytes]
 */
export function createRegistry({
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  registries = DEFAULT_REGISTRIES,
  maxBytes = 2 * 1024 * 1024,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch implementation is required')
  const bases = (registries ?? DEFAULT_REGISTRIES).filter((base) => typeof base === 'string' && /^https?:\/\//.test(base))
  if (bases.length === 0) throw new TypeError('at least one registry is required')

  async function json(url, signal) {
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    const response = await fetchImpl(url, {
      redirect: 'error',
      signal: combined,
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    })
    if (!response.ok) throw new RegistryError(`registry-http-${response.status}`)
    const text = await response.text()
    if (text.length > maxBytes) throw new RegistryError('registry-response-too-large')
    try {
      return JSON.parse(text)
    } catch {
      throw new RegistryError('registry-invalid-json')
    }
  }

  function validVersion(value) {
    return typeof value === 'string' && value !== ''
  }

  async function distTag(base, name, signal) {
    const encoded = encodeURIComponent(name)
    try {
      const tags = await json(`${base}/-/package/${encoded}/dist-tags`, signal)
      if (validVersion(tags?.latest)) return tags.latest
    } catch (error) {
      signal?.throwIfAborted()
    }
    const packument = await json(`${base}/${encoded}`, signal)
    if (validVersion(packument?.['dist-tags']?.latest)) return packument['dist-tags'].latest
    throw new RegistryError('registry-no-latest')
  }

  async function latest(name, signal) {
    let lastError
    for (const base of bases) {
      try {
        return { version: await distTag(base, name, signal), registry: base }
      } catch (error) {
        signal?.throwIfAborted()
        lastError = error
      }
    }
    throw lastError ?? new RegistryError('registry-unavailable')
  }

  async function manifest(name, version, signal, preferred) {
    const encoded = encodeURIComponent(name)
    const order = preferred === undefined ? bases : [preferred, ...bases.filter((base) => base !== preferred)]
    let lastError
    for (const base of order) {
      try {
        const document = await json(`${base}/${encoded}/${version}`, signal)
        if (document?.name !== name || document?.version !== version) throw new RegistryError('registry-version-mismatch')
        return { manifest: document, registry: base }
      } catch (error) {
        signal?.throwIfAborted()
        lastError = error
      }
    }
    throw lastError ?? new RegistryError('registry-unavailable')
  }

  /**
   * @param {string} name
   * @param {AbortSignal} [signal]
   * @param {{ version?: string }} [options]
   */
  async function release(name, signal, options = {}) {
    const resolved = options.version === undefined
      ? await latest(name, signal)
      : { version: options.version, registry: undefined }
    const found = await manifest(name, resolved.version, signal, resolved.registry)
    return { version: resolved.version, registry: found.registry, manifest: found.manifest }
  }

  return { latest, manifest, release }
}
