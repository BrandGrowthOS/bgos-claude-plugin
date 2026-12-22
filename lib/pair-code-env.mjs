/**
 * The one time pair code handed over in the environment, never on a command line.
 *
 * The one click install from the HOAI site starts the plugin with the code in HOAI_CODE. Pairing
 * (bin/bgos-pair.mjs) and `hoai setup` / `hoai pair` (bin/hoai-core.mjs) read it from there when no
 * code argument is given; a code argument wins, with one line that says so. Whoever reads HOAI_CODE
 * takes it out of the environment at once, so no child it starts inherits it, and a parent that has to
 * pass the code on to the pairing child writes it to that child's standard input (--code-stdin).
 *
 * Plain JavaScript with node builtins only, like every file bin/bgos-pair.mjs imports.
 */

/** The environment variable the code arrives in. */
export const PAIR_CODE_ENV = 'HOAI_CODE'

/** The pairing flag that reads the code from standard input, one line. */
export const PAIR_CODE_STDIN_FLAG = '--code-stdin'

/** The one line printed when a code argument and HOAI_CODE are both given. Never holds either code. */
export const BOTH_CODES_NOTE = `a pair code was given as an argument and in ${PAIR_CODE_ENV}; using the argument.`

/** The one line printed when the code that is used came from HOAI_CODE. Names it, never holds the code. */
export const FROM_ENV_NOTE = `using the pair code from ${PAIR_CODE_ENV}.`

/** The refusal of a HOAI_CODE that holds no pair code. Names it, never quotes what it holds. */
export const NOT_A_CODE_IN_ENV = `${PAIR_CODE_ENV} does not hold a pair code`

/** How long pairing waits for the code on standard input before it gives up. */
export const PAIR_CODE_STDIN_MS = 30_000

/**
 * Take the code out of an environment: its trimmed text ('' when unset or blank), and the environment
 * every child is to get. The live process environment is changed in place (a child started with no env
 * option inherits it); any other object is copied without the key and left as it was.
 * @param {Record<string, string | undefined>} env
 * @returns {{ code: string, env: Record<string, string | undefined> }}
 */
export function takePairCodeFromEnv(env) {
  const source = env ?? {}
  const code = String(source[PAIR_CODE_ENV] ?? '').trim()
  if (source === process.env) {
    delete process.env[PAIR_CODE_ENV]
    return { code, env: process.env }
  }
  if (!Object.prototype.hasOwnProperty.call(source, PAIR_CODE_ENV)) return { code, env: source }
  const rest = { ...source }
  delete rest[PAIR_CODE_ENV]
  return { code, env: rest }
}

/**
 * The first line a stream carries, trimmed, read until its end or `timeoutMs`. '' when nothing came.
 * Never throws: a stream error reads as nothing. The text is returned and never printed here.
 * Once it has its line it lets go of the stream (unref, where the stream has one): a pipe that the
 * parent keeps open would otherwise hold this process open after its work is done.
 * @param {NodeJS.ReadableStream & { unref?: () => unknown }} stream
 * @param {number} [timeoutMs]
 * @returns {Promise<string>}
 */
export function readFirstLine(stream, timeoutMs = PAIR_CODE_STDIN_MS) {
  return new Promise((resolve) => {
    let text = ''
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      stream.removeListener?.('data', onData)
      stream.removeListener?.('end', finish)
      stream.removeListener?.('error', finish)
      stream.pause?.()
      stream.unref?.()
      resolve((text.split(/\r?\n/).find((line) => line.trim() !== '') ?? '').trim())
    }
    const onData = (chunk) => {
      text += String(chunk)
      if (/\r?\n/.test(text) && text.trim() !== '') finish()
    }
    const timer = setTimeout(finish, timeoutMs)
    stream.on('data', onData)
    stream.on('end', finish)
    stream.on('error', finish)
    stream.resume?.()
  })
}
