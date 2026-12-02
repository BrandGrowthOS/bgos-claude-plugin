import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { type SpoolLine } from './hook-intake.js'
import { mayReportMadeFolder, skillFolderOfWrite } from './skill-origins.js'
import {
  agentParentsSafe,
  computerRoots,
  FRONTMATTER_READ_MAX,
  overlaps,
  parseFrontmatter,
  readSkillHead,
  SKILL_DISPLAY_NAME_MAX,
} from './skills-inventory.js'
import { scanText } from './secret-scan.js'

type Options = {
  agentDir: string | null
  configDir: string
  home: string
  managedDir?: string
  originsFile: string
  connected(): boolean
  post(event: { id: string; name: string }, timeoutMs: number): Promise<unknown>
  now?: () => number
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The inventory parser reads scalar fields. Duplicate or merged provenance is ambiguous. */
function savedHeader(head: string) {
  const front = parseFrontmatter(head)
  if (front?.fields.origin !== 'made') return null
  const lines = head.replace(/^\uFEFF/u, '').split(/\r?\n/).slice(1)
  const header = lines.slice(0, lines.findIndex(line => /^---[ \t]*$/.test(line)))
  if (header.filter(line => /^(?:origin|"origin"|'origin')\s*:/.test(line)).length !== 1 ||
      header.filter(line => /^(?:name|"name"|'name')\s*:/.test(line)).length > 1 ||
      header.some(line => /^<<\s*:/.test(line))) return null
  return front
}

function savedName(p: Record<string, unknown>, opts: Options): string | null {
  const args = p.tool_input
  const result = p.tool_response
  if (!record(args) || !record(result) || result.type !== 'create' || typeof args.content !== 'string')
    return null
  const path = args.file_path
  if (typeof path !== 'string' || !isAbsolute(path) || !opts.agentDir) return null
  if (
    p.hoai_clipped === true
      ? result.confirmedCreate !== true
      : result.filePath !== path ||
        result.content !== args.content ||
        result.userModified !== false ||
        result.originalFile !== null
  )
    return null
  const folder = skillFolderOfWrite(path, opts.agentDir)
  if (!folder || !agentParentsSafe(opts.agentDir)) return null
  const root = join(opts.agentDir, '.claude', 'skills')
  if (
    computerRoots(opts.configDir, opts.home, opts.managedDir).some((r) => existsSync(r) && overlaps(root, r))
  )
    return null
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || !mayReportMadeFolder(opts.originsFile, dirname(path))) return null
  const written = savedHeader(args.content.slice(0, FRONTMATTER_READ_MAX))
  const actual = savedHeader(readSkillHead(path))
  if (
    !written ||
    !actual ||
    written.fields.name !== actual.fields.name
  )
    return null
  const name = actual.fields.name?.trim() || folder
  if (
    name.length > SKILL_DISPLAY_NAME_MAX ||
    /[\\/]/u.test(name) ||
    /^(?:[a-f0-9]{32,128}|\d+:\d+(?::\d+)?)$/i.test(name) ||
    /[\p{Cc}\p{Cf}]/u.test(name) ||
    scanText('name', name).length ||
    scanText('folder', folder).length
  )
    return null
  return name.replace(/\s+/gu, ' ')
}

export function createSkillSaveReporter(opts: Options) {
  const now = opts.now ?? Date.now
  const seen = new Map<string, number>()
  let enabledSince = Infinity
  let epoch = 0
  let pending = 0
  return {
    advertise(reply: unknown) {
      epoch++
      enabledSince = record(reply) && reply.skillSaveEvents === true ? now() : Infinity
    },
    async observe(line: SpoolLine | undefined, session: string | null, taught: boolean) {
      if (enabledSince === Infinity || !line || !session || taught || !opts.connected() || pending >= 4)
        return
      const at = now()
      const start = line.startedAt
      const p = line.payload
      if (
        !start ||
        start <= enabledSince ||
        start > line.receivedAt ||
        line.receivedAt > at ||
        at - start > 30000 ||
        line.event !== 'PostToolUse' ||
        p.hook_event_name !== line.event ||
        p.tool_name !== 'Write' ||
        p.session_id !== session ||
        p.agent_id !== undefined ||
        p.agent_type !== undefined ||
        p.agent_transcript_path !== undefined ||
        p.error !== undefined ||
        p.is_interrupt === true ||
        typeof p.tool_use_id !== 'string' ||
        !p.tool_use_id ||
        p.tool_use_id.length > 200
      )
        return
      for (const [key, expiry] of seen) if (expiry < at) seen.delete(key)
      const key = session + '/' + p.tool_use_id
      if (seen.has(key) || seen.size >= 128) return
      try {
        const name = savedName(p, opts)
        if (!name) return
        seen.set(key, at + 30000)
        const event = { id: randomUUID(), name }
        const generation = epoch
        pending++
        try {
          await opts.post(event, 2500)
        } catch (error) {
          if (record(error) && typeof error.status === 'number' && error.status < 500 && error.status !== 408 && error.status !== 429) return
          const remaining = 5000 - (now() - at)
          if (generation === epoch && opts.connected() && remaining > 0)
            await opts.post(event, Math.min(2500, remaining))
        } finally {
          pending--
        }
      } catch {
        /* Optional. An ambiguous save or a lost reply is quiet. */
      }
    },
  }
}
