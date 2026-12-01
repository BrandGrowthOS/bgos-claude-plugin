// ── Agent Boards: the boards_* MCP tool family ───────────────────────────────
//
// Boards are private tables the owner keeps in HOAI and grants to individual
// agents. The tools ride this daemon's existing pairing: no shared token, no
// board-wide key. An agent that was never granted a board cannot query it,
// cannot write to it, and cannot learn it exists.
//
// Everything in this file is pure except the four injected transports, so the
// whole surface is unit-testable:
//
//  - BOARDS_TOOL_DECLS   the 13 declarations server.ts spreads into ListTools
//  - handleBoardsTool()  validate -> build path/body -> call -> render
//
// Three rules this module is built around, all of them load-bearing:
//
//  1. Validation is instructive. A model that invents an argument, sends a
//     string where a number belongs, or forgets a required field gets told
//     exactly what is allowed, before anything reaches the network.
//  2. Backend error bodies pass through VERBATIM. The 404 and 403 bodies are
//     the leak-proof contract (a real-but-ungranted board answers byte for
//     byte the same as a board that does not exist), so re-wording or
//     re-stringifying them would be a security regression, not a cosmetic one.
//  3. Nothing the model sends is spliced raw into a URL. Board names are legal
//     identifiers, so the board segment is percent-encoded; row and field keys
//     are shape-checked against a safe-token pattern.

import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { guessOutboundMime } from './message-text.js'
import { boundedFetch, UPLOAD_DEADLINE_MS } from './bounded-fetch.js'
import {
  PAIRED_AGENT_UPLOAD_MAX_BYTES,
  bytesSource,
  fileSource,
  readUploadSession,
  sendAndComplete,
  cancelSession,
  tooLargeMessage,
  withoutLinks as uploadErrorText,
  type DirectUploadDeps,
  type UploadSource,
} from './direct-upload.js'
import { saveName } from './browser-downloads.mjs'

// ── Types ────────────────────────────────────────────────────────────────────

export interface BoardsToolDeps {
  bgosGet: (path: string) => Promise<unknown>
  bgosPost: (path: string, body: Record<string, unknown>) => Promise<unknown>
  bgosPatch: (path: string, body: Record<string, unknown>) => Promise<unknown>
  /** Only update_schema op delete_field needs it. */
  bgosDelete?: (path: string) => Promise<unknown>
  /** Presigned upload for attachments over the inline cap. Defaults to fetch. */
  putBytes?: (url: string, bytes: Uint8Array, mime: string) => Promise<void>
  /**
   * The direct upload session calls for a file over 25 MB (POST
   * uploads/sessions/:id/complete, /parts, DELETE): the agent's own
   * credential with NO acting-user header, since those routes act for the
   * credential's owner. Each part goes to its signed URL through `put`.
   * Defaults to bgosPost and bgosDelete, which tests use.
   */
  uploads?: DirectUploadDeps
  /**
   * The largest file boards_attach sends: 200 MB for an owner's pairing (the
   * default), 25 MB for an API key, which the server keeps at the old cap.
   */
  maxAttachBytes?: number
  /**
   * boards_download: the folder a fetched file is saved under, absolute, and
   * already the folder of the person this turn acts for (boardFilesFolder).
   * Absent, boards_download refuses before it mints anything.
   */
  downloadDir?: string
  /**
   * boards_download: fetch the signed download link, at most `maxBytes`.
   * Defaults to createBoardsDownloader(): no BGOS header, no redirect.
   */
  getBytes?: (url: string, maxBytes: number) => Promise<{ bytes: Uint8Array }>
  assistantId: string | number
}

// A type alias, not an interface: the MCP SDK's ServerResult union is indexed
// (`{ [x: string]: unknown; ... }`) and TypeScript only grants an implicit
// index signature to type aliases, so an interface here fails to assign at the
// CallTool handler.
export type BoardsToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

export interface BoardsCondition {
  id: string
  fieldKey: string
  op: string
  values: string[]
  dateMod?: string
}

export interface BoardsSortRule {
  id: string
  fieldKey: string
  dir: 'asc' | 'desc'
}

type Fail = { ok: false; error: string }

// ── Vocabulary (mirrors the board filter DSL and field model) ────────────────

const OPS = [
  'is',
  'is_not',
  'is_any_of',
  'is_none_of',
  'is_empty',
  'is_not_empty',
  'contains',
  'not_contains',
  'is_before',
  'is_after',
  'on_or_before',
  'on_or_after',
] as const

const DATE_MODS = [
  'today',
  'tomorrow',
  'yesterday',
  'week_ago',
  'week_from_now',
  'exact',
] as const

const FIELD_TYPES = [
  'text',
  'longtext',
  'select',
  'date',
  'datetime',
  'agent',
  'attachment',
] as const

const TONES = [
  'idle',
  'thinking',
  'working',
  'talking',
  'blocked',
  'done',
  'stale',
] as const

const SCHEMA_OPS = [
  'add_field',
  'rename_field',
  'delete_field',
  'set_description',
  'set_options',
  // Kanban phase 1 (0.56.0): what each column of a workflow select means.
  'set_column_lines',
  'move_field',
  // Multi-table boards: the table lifecycle, folded under update_schema so the
  // tool count stays 12. These address the /tables collection, not /fields.
  'add_table',
  'rename_table',
  'move_table',
  'delete_table',
] as const

const ROLES = ['read', 'write', 'admin'] as const

/**
 * The closed facts of a column line (Kanban phase 1). The server owns every
 * length and every cross reference (an option that exists, a sort field of the
 * same table, an answer only on a column that waits on the owner) and says so
 * in a sentence that reaches the model verbatim; this module checks the shape
 * and these enums so a typo is answered before anything leaves the machine.
 */
const WAITS_ON = ['you', 'agent', 'someone_else', 'nobody'] as const
const REST = ['open', 'parked', 'finished', 'dropped'] as const
const SORT_DIRS = ['asc', 'desc'] as const
const LINE_KEYS = ['means', 'waits_on', 'rest', 'sort_by', 'answers', 'does'] as const
const ANSWER_KEYS = ['label', 'move_to', 'ask_note'] as const
const SORT_BY_KEYS = ['field_key', 'dir'] as const
const RENAME_KEYS = ['from', 'to'] as const
// A line's instruction part (0.57.0, Kanban phase 2). Snake case in; the wire
// is the server's camel case, rebuilt key by key. The server's own keys
// (`approved`, `textHash`, `v`) and the owner's `paused` are not here, so the
// closed schema refuses them by name.
const DOES_KEYS = [
  'kind',
  'instruction',
  'starts_when',
  'who',
  'only_when',
  'needs',
  'ask_for_note',
  'fills',
  'lands_in',
  'plan_first',
] as const
const DOES_KINDS = ['start', 'tell'] as const
/** The one start an agent may suggest. A column that starts work when a card is created in it is set by the owner in the app. */
const DOES_STARTS = ['person_moves_in'] as const
const DOES_WHO_BY = ['agent', 'card_field', 'ask_at_drop'] as const
const DOES_WHO_KEYS = ['by', 'assistant_id', 'field_key'] as const
const DOES_ONLY_WHEN_KEYS = ['field_key', 'in', 'empty'] as const
const DOES_NEED_KEYS = ['field_key', 'in'] as const
const DOES_NOTE = ['offer', 'require'] as const
const DOES_PLAN_FIRST = ['ask', 'always', 'never'] as const

/** What a set_column_lines answer from a server that predates column lines means. */
export const COLUMN_LINES_UNSUPPORTED =
  'This BGOS server does not store column descriptions yet, so nothing was written.'

const MAX_LIMIT = 200
/**
 * Search caps lower than query. The backend refuses above this, and the engine
 * cannot produce more anyway: each ranking leg is capped before fusion, so a
 * larger number would promise hits that do not exist.
 */
const MAX_SEARCH_LIMIT = 100
const INLINE_ATTACH_BYTES = 1024 * 1024
/**
 * The largest content_base64 boards_attach takes. The bytes are already whole
 * in memory (they arrived as a tool argument), so they cannot be streamed: a
 * larger file goes as file_path, which is sent from disk a part at a time.
 */
const MAX_INLINE_ARG_BYTES = 25 * 1024 * 1024
/**
 * The largest file the server answers one signed PUT for (its board default).
 * Above it the attach answer is an upload session, sent in parts; a single
 * PUT is read whole, so it is never read for more than this.
 */
const SINGLE_PUT_MAX_BYTES = 25 * 1024 * 1024
/**
 * The largest file boards_download fetches. An owner's paired agent attaches
 * files up to 200 MB, so a board file can be that large: an agent must be
 * able to read back what it attached, while a runaway link still cannot fill
 * the disk.
 */
const MAX_DOWNLOAD_BYTES = PAIRED_AGENT_UPLOAD_MAX_BYTES
/** An attachment id. Files have no short key, so only the full uuid is accepted. */
const ATTACHMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/**
 * How long a saved board file is kept. Before person lanes every turn on a
 * shared agent runs in ONE session in ONE folder, so a copy saved for one
 * person is a file any later turn on this machine can read, whoever it is
 * for; the per person folders organise copies, they do not isolate them
 * (the plugin review of rows 01a14840-19e0). Keeping each copy only this long
 * bounds that exposure; the agent fetches a fresh copy whenever it needs one.
 */
export const BOARD_FILE_KEEP_MS = 60 * 60 * 1000
/** A saved name's ceiling in BYTES: ext4 and most file systems refuse a name over 255. */
const BOARD_FILE_NAME_MAX_BYTES = 200
/**
 * File names an agent's CLI may read as INSTRUCTIONS when it works in the
 * folder that holds them (Claude Code loads a nested CLAUDE.md; other agents
 * read AGENTS.md or GEMINI.md). The name comes from whoever attached the file,
 * so one of these is saved under a prefix and can never be taken as one.
 */
const INSTRUCTION_FILE_NAME = /^(claude(\.local)?|agents?|gemini|copilot-instructions)\.md$/i
/** A plain type/subtype (RFC 6838 restricted names). Anything else is not printed to the model. */
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i
/**
 * How much of a backend error body survives into the thrown Error. The shared
 * plugin transports cut at 200 chars, which truncates the ambiguous-board
 * error (it lists name (id) pairs) into invalid JSON before the passthrough
 * ever sees it. Boards gets its own transports with this ceiling instead.
 */
export const BOARDS_ERROR_BODY_MAX_CHARS = 2048
export const BOARDS_RESPONSE_MAX_BYTES = 4 * 1024 * 1024
/** Board ids, short row keys and field keys: never anything that can leave the path. */
const SAFE_TOKEN = /^[A-Za-z0-9_-]{1,64}$/
const SHORT_OR_UUID = /^[A-Za-z0-9-]{8,64}$/

// ── Declarations ─────────────────────────────────────────────────────────────

const BOARD_ARG = {
  type: 'string',
  description:
    'The board id, or its exact name. Names are resolved server-side; an ' +
    'ambiguous name comes back with the matching name (id) pairs so you can ' +
    'pick one. Call boards_list when you do not know what you can reach.',
}

const TABLE_ARG = {
  type: 'string',
  description:
    'Optional. A board can hold several tables (Airtable style); this is the ' +
    'one to act on, given as a table id or its exact name. Names are resolved ' +
    'server-side, and an ambiguous name comes back with the name (id) pairs ' +
    'so you can pick one. Omit it for the board\'s default table (Main). Read ' +
    'the tables and their ids with boards_describe. On boards_update_schema ' +
    'this names the table the rename_table, move_table and delete_table ops ' +
    'act on (use the id from boards_describe there).',
}

const RESPONSE_FORMAT_ARG = {
  type: 'string',
  enum: ['markdown', 'json'],
  description:
    'How you want the answer. "markdown" (default) is rendered for reading. ' +
    'Use "json" only when you are going to parse the result.',
}

/**
 * boards_insert and boards_update answer "minimal" unless asked otherwise.
 *
 * Why minimal is the DEFAULT for these two writes rather than an opt in: the
 * whole row plus its provenance is about 5 KB, so a 28 row sweep cost about
 * 140 KB of the agent's context and agents skipped updates to save it. An
 * opt in only helps an agent that reads this argument and remembers it on
 * every call; a default helps every sweep. A writer needs the row id, what
 * changed and that it landed; the whole row is one boards_get_row away, and
 * "json" or "markdown" still answer it exactly as before.
 */
const WRITE_FORMATS = ['minimal', 'markdown', 'json'] as const
type WriteFormat = (typeof WRITE_FORMATS)[number]

const WRITE_FORMAT_TOOLS = new Set(['boards_insert', 'boards_update'])

const WRITE_RESPONSE_FORMAT_ARG = {
  type: 'string',
  enum: [...WRITE_FORMATS],
  description:
    'How you want the answer. "minimal" (default) is one short line: ok, the ' +
    'row id, the keys of the cells this write changed and updatedAt. ' +
    '"json" or "markdown" answer the whole row with its history, about 5 KB, ' +
    'so ask for them only when you need the row back.',
}

const ROW_KEY_ARG = {
  type: 'string',
  description:
    'The row key exactly as a board answer printed it: either the short ' +
    '8-character key or the full row uuid. Do not reformat it.',
}

const CELLS_ARG = {
  type: 'object',
  additionalProperties: { type: 'string' },
  description:
    'Cell values keyed by the field label or field key, all of them strings. ' +
    'Use the board\'s own select options exactly as boards_describe prints ' +
    'them; never invent a new option here, add it with boards_update_schema.',
}

const FIELD_SPEC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    label: {
      type: 'string',
      description: 'The column heading humans read, for example "Owner agent".',
    },
    type: {
      type: 'string',
      enum: [...FIELD_TYPES],
      description:
        'text, longtext, select, date, datetime, agent (an agent in the ' +
        'fleet), or attachment (files live on the row, not in the cell).',
    },
    options: {
      type: 'array',
      items: { type: 'string' },
      description: 'select fields only: the allowed values, in display order.',
    },
    option_tones: {
      type: 'object',
      additionalProperties: { type: 'string', enum: [...TONES] },
      description:
        'select fields only: option name to tone (idle, thinking, working, ' +
        'talking, blocked, done, stale). Tones colour the chip.',
    },
    description: {
      type: 'string',
      description:
        'One line saying what belongs in this column. Humans see it as the ' +
        'column tooltip and agents read it in the board briefing, so it is ' +
        'the single source of truth. Write it.',
    },
    width: {
      type: 'number',
      description: 'Optional display width in pixels, between 40 and 800.',
    },
  },
  required: ['label', 'type'],
}

export const BOARDS_TOOL_DECLS = [
  {
    name: 'boards_list',
    description:
      'The boards this agent can see. Row-scoped grants list the board with ' +
      'scope: row. Boards you were never granted do not appear here and ' +
      'cannot be reached by any other tool, so start here whenever you do ' +
      'not already hold a board id.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {},
      required: [],
    },
  },
  {
    name: 'boards_describe',
    description:
      'Schema: fields, types, select options, and what each column is for. ' +
      'Never row counts or other agents. Call this before your first write ' +
      'to a board and never guess a column name or a select value: use the ' +
      'labels and options exactly as they come back.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: { board: BOARD_ARG },
      required: ['board'],
    },
  },
  {
    name: 'boards_create',
    description:
      'Make a new board for structured state that should outlive this chat, ' +
      'the kind of thing you would otherwise keep re-explaining. The board ' +
      'is private to the owner: the creator gets to use it, and the owner ' +
      'still grants every other agent by hand. Keep it to one row per real ' +
      'thing, and give every field a description.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        name: {
          type: 'string',
          description:
            'What the board is, in the owner\'s words, for example ' +
            '"Decisions Pending Kc".',
        },
        description: {
          type: 'string',
          description:
            'One or two lines on what belongs on this board and who acts on ' +
            'it. Agents read this line in the briefing they fetch.',
        },
        fields: {
          type: 'array',
          items: FIELD_SPEC_SCHEMA,
          description:
            'The columns, in display order. Omit to start with Item, Status ' +
            'and Notes and shape it later with boards_update_schema.',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'boards_update_schema',
    description:
      'Add a field, rename one, set its select options, or move it. Audited ' +
      'like any other write and signed with this agent\'s identity. Reach ' +
      'for this when the board\'s shape is wrong, not when a value is wrong. ' +
      'Adding a select option is the honest way to record a state the board ' +
      'does not have a word for yet. A board can also hold several tables ' +
      '(Airtable style): the add_table, rename_table, move_table and ' +
      'delete_table ops manage them, and boards_describe lists what exists. ' +
      'Describe what each column of a workflow select means with ' +
      'set_column_lines: one plain sentence per column, who a card there ' +
      'waits on, whether it is open, parked, finished or dropped, and which ' +
      'field sorts it. These lines only describe the board; nothing you ' +
      'write there starts work.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        board: BOARD_ARG,
        table: TABLE_ARG,
        op: {
          type: 'string',
          enum: [...SCHEMA_OPS],
          description:
            'add_field (needs field), rename_field (field_key + label), ' +
            'delete_field (field_key), set_description (field_key + ' +
            'description), set_options (field_key + options, optional ' +
            'option_tones and option_renames), set_column_lines (field_key + ' +
            'lines, optional clear_lines and workflow), move_field ' +
            '(field_key + position). Tables: ' +
            'add_table (label is the new table name), rename_table (table + ' +
            'label), move_table (table + position), delete_table (table).',
        },
        field: {
          ...FIELD_SPEC_SCHEMA,
          description: 'add_field only: the new column.',
        },
        field_key: {
          type: 'string',
          description:
            'The key of the column you are changing, as boards_describe ' +
            'prints it.',
        },
        label: { type: 'string', description: 'rename_field only: the new heading.' },
        description: {
          type: 'string',
          description: 'set_description only: the new one-line column description.',
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description:
            'set_options only: the FULL option list in display order, ' +
            'including the ones already there.',
        },
        option_tones: {
          type: 'object',
          additionalProperties: { type: 'string', enum: [...TONES] },
          description:
            'set_options only: option name to tone (idle, thinking, working, ' +
            'talking, blocked, done, stale).',
        },
        option_renames: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              from: { type: 'string', description: 'The option as it is now.' },
              to: { type: 'string', description: 'Its new name, which must be in options.' },
            },
            required: ['from', 'to'],
          },
          description:
            'set_options only: options you are renaming rather than replacing, ' +
            'so their cards and their column line follow the new name.',
        },
        lines: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            additionalProperties: false,
            properties: {
              means: {
                type: 'string',
                description:
                  'What a card in this column means, in one plain sentence of ' +
                  'at most 140 characters. People read it under the column title.',
              },
              waits_on: {
                type: 'string',
                enum: [...WAITS_ON],
                description: 'Who a card here is waiting on. "you" means the owner.',
              },
              rest: {
                type: 'string',
                enum: [...REST],
                description:
                  'Whether a card here is still open, parked, finished or ' +
                  'dropped. Only finished counts as done.',
              },
              sort_by: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  field_key: {
                    type: 'string',
                    description: 'A field of the same table, as boards_describe prints it.',
                  },
                  dir: { type: 'string', enum: [...SORT_DIRS], description: 'asc or desc.' },
                },
                required: ['field_key', 'dir'],
                description: 'Which field orders the cards in this column.',
              },
              answers: {
                type: 'array',
                maxItems: 4,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    label: {
                      type: 'string',
                      description:
                        'The answer as the owner would say it, at most 40 characters.',
                    },
                    move_to: {
                      type: 'string',
                      description: 'An option of this same field the card moves to.',
                    },
                    ask_note: {
                      type: 'boolean',
                      description: 'True to offer the owner a short note with this answer.',
                    },
                  },
                  required: ['label', 'move_to'],
                },
                description:
                  'Only with waits_on "you": up to four answers the owner can give.',
              },
              does: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  kind: {
                    type: 'string',
                    enum: [...DOES_KINDS],
                    description:
                      'start: the agent the card is handed to starts work on it. ' +
                      'tell: it is told about the card.',
                  },
                  instruction: {
                    type: 'string',
                    description:
                      'What the agent should always do with a card handed over ' +
                      'from this column, at most 1200 characters.',
                  },
                  starts_when: {
                    type: 'array',
                    items: { type: 'string', enum: [...DOES_STARTS] },
                    description:
                      'The only start you can suggest is person_moves_in: a person ' +
                      'moving a card here. Starting work when a card is created in ' +
                      'a column is a setting your owner turns on in the app. An ' +
                      'agent moving a card never starts anything.',
                  },
                  who: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      by: { type: 'string', enum: [...DOES_WHO_BY] },
                      assistant_id: { type: 'number' },
                      field_key: { type: 'string' },
                    },
                    required: ['by'],
                    description:
                      'Who gets the card: one agent, the agent a card field ' +
                      'names, or ask the owner at each drop.',
                  },
                  only_when: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      field_key: { type: 'string' },
                      in: { type: 'array', items: { type: 'string' } },
                      empty: { type: 'boolean' },
                    },
                    required: ['field_key'],
                    description: 'One condition on the card: a field in some values, or empty.',
                  },
                  needs: {
                    type: 'array',
                    maxItems: 20,
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        field_key: { type: 'string' },
                        in: { type: 'array', items: { type: 'string' } },
                      },
                      required: ['field_key'],
                    },
                    description: 'Fields that must be filled before the card can be handed over.',
                  },
                  ask_for_note: { type: 'string', enum: [...DOES_NOTE] },
                  fills: {
                    type: 'array',
                    maxItems: 20,
                    items: { type: 'string' },
                    description: 'Fields the agent is expected to fill.',
                  },
                  lands_in: {
                    type: 'array',
                    maxItems: 20,
                    items: { type: 'string' },
                    description: 'Columns of this same field finished work may move to.',
                  },
                  plan_first: { type: 'string', enum: [...DOES_PLAN_FIRST] },
                },
                description:
                  'What happens when the owner hands a card over from this ' +
                  'column. It is saved as a suggestion: nothing starts until ' +
                  'the owner approves these exact words in the app.',
              },
            },
          },
          description:
            'set_column_lines only: option name to the line that describes ' +
            'that column. Until the owner confirms the board, a line you ' +
            'send replaces your own line for that column. On a confirmed ' +
            'board, or on a column whose line the owner wrote, only the ' +
            'sentence (means) changes directly: any other change you send is ' +
            'not applied and the owner\'s setting stays, and a part you leave ' +
            'out keeps its current value. Columns you leave out keep theirs. ' +
            'A line\'s sentence and facts only describe the board; its does ' +
            'part is a suggestion until the owner approves it.',
        },
        clear_lines: {
          type: 'array',
          items: { type: 'string' },
          description: 'set_column_lines only: options whose line you remove.',
        },
        workflow: {
          type: 'boolean',
          description:
            'set_column_lines only: true proposes this select as the board\'s ' +
            'workflow; the Kanban stacks by it once the owner confirms the ' +
            'board. At most one select per table.',
        },
        position: {
          type: 'number',
          description: 'move_field only: the new zero-based column position.',
        },
      },
      required: ['board', 'op'],
    },
  },
  {
    name: 'boards_query',
    description:
      'Read rows with filters and sorts. Row scope returns the granted row ' +
      'only, with no hint of how many others exist. Filter by the board\'s ' +
      'own field labels and its select options as written, which you get ' +
      'from boards_describe. Query before you insert, so the board keeps one ' +
      'row per real thing. On a multi-table board, pass table to read one ' +
      'table; omit it for the default table.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        board: BOARD_ARG,
        table: TABLE_ARG,
        filter: {
          anyOf: [
            {
              type: 'object',
              additionalProperties: { type: 'string' },
              description:
                'Shorthand: field label or key to exact value, for example ' +
                '{"Status": "Pending"}.',
            },
            {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', description: 'Optional condition id.' },
                  fieldKey: {
                    type: 'string',
                    description: 'The field key or its label.',
                  },
                  op: {
                    type: 'string',
                    enum: [...OPS],
                    description: 'The operator for this condition.',
                  },
                  values: {
                    type: 'array',
                    items: { type: 'string' },
                    description:
                      'The values the operator compares against. Empty for ' +
                      'is_empty and is_not_empty.',
                  },
                  dateMod: {
                    type: 'string',
                    enum: [...DATE_MODS],
                    description:
                      'Date conditions only: today, tomorrow, yesterday, ' +
                      'week_ago, week_from_now, or exact with the date in ' +
                      'values.',
                  },
                },
                required: ['fieldKey', 'op'],
              },
              description: 'The full condition list when shorthand is not enough.',
            },
          ],
          description:
            'Either the shorthand map of field to exact value, or a full ' +
            'condition list. Leave it out to read the board as it stands.',
        },
        conjunction: {
          type: 'string',
          enum: ['and', 'or'],
          description: 'How the conditions combine. Defaults to and.',
        },
        sort: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', description: 'Optional sort rule id.' },
              fieldKey: { type: 'string', description: 'The field to sort on.' },
              dir: {
                type: 'string',
                enum: ['asc', 'desc'],
                description: 'asc or desc. select fields sort by option order.',
              },
            },
            required: ['fieldKey', 'dir'],
          },
          description: 'Sort rules, applied in order.',
        },
        search: {
          type: 'string',
          description:
            'Optional text narrowing, intersected with the filters. For a ' +
            'plain-language question use boards_search instead.',
        },
        limit: {
          type: 'number',
          description: `How many rows you want back, 1 to ${MAX_LIMIT}.`,
        },
        cursor: {
          type: 'string',
          description: 'The nextCursor from a previous answer, to read on.',
        },
        response_format: RESPONSE_FORMAT_ARG,
      },
      required: ['board'],
    },
  },
  {
    name: 'boards_get_row',
    description:
      'One row by key, with its attachments: each file\'s name, id, size and ' +
      'column, and boards_download takes that id. Anything not granted ' +
      'answers not_found, whether or not it exists. Read the row before you ' +
      'change it so you write against what is actually there.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        board: BOARD_ARG,
        row_key: ROW_KEY_ARG,
        response_format: RESPONSE_FORMAT_ARG,
      },
      required: ['board', 'row_key'],
    },
  },
  {
    name: 'boards_insert',
    description:
      'Add a row, signed with this agent\'s identity. Needs write access. ' +
      'One row per real thing: query the board first so you update the ' +
      'existing row instead of adding a second one about the same thing. ' +
      'Fill the cells with the board\'s own select options as written. On a ' +
      'multi-table board, pass table to choose which table the row lands in; ' +
      'omit it for the default table. Answers the new row\'s id and the ' +
      'cells written in one short line.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        board: BOARD_ARG,
        table: TABLE_ARG,
        cells: CELLS_ARG,
        response_format: WRITE_RESPONSE_FORMAT_ARG,
      },
      required: ['board', 'cells'],
    },
  },
  {
    name: 'boards_update',
    description:
      'Change cells on one row. Before and after values are kept in the ' +
      'board history. Needs write access, or a grant on that one row. ' +
      'Update your assigned rows when the work moves, so the owner never ' +
      'has to ask you where something stands. Send only the cells that ' +
      'changed; the rest are left alone. Answers in one short line which ' +
      'cells changed, so a sweep over many rows stays cheap.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        board: BOARD_ARG,
        row_key: ROW_KEY_ARG,
        cells: CELLS_ARG,
        response_format: WRITE_RESPONSE_FORMAT_ARG,
      },
      required: ['board', 'row_key', 'cells'],
    },
  },
  {
    name: 'boards_attach',
    description:
      'Put a file on a row. It is stored server-side, so every agent granted ' +
      'that row can fetch it later with boards_download. Attach the file ' +
      'instead of pasting its ' +
      'contents into a cell: cells are for the one-line truth, files are for ' +
      'the evidence. Give either file_path or content_base64 with a name. ' +
      'A file can be up to 200 MB; a big one is sent from disk in parts.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        board: BOARD_ARG,
        row_key: ROW_KEY_ARG,
        field_key: {
          type: 'string',
          description:
            'Optional attachment column to hang the file on, when the board ' +
            'has more than one.',
        },
        file_path: {
          type: 'string',
          description:
            'Absolute path to a file on this machine, up to 200 MB. It is ' +
            'uploaded for you straight from disk.',
        },
        name: {
          type: 'string',
          description:
            'File name to show. Required with content_base64, optional with ' +
            'file_path (the path\'s own name is used).',
        },
        content_base64: {
          type: 'string',
          description:
            'The file bytes, base64 encoded, when they are not already on ' +
            'disk: up to 25 MB, so save a bigger file and send file_path. ' +
            'Do not send this together with file_path.',
        },
        mime: {
          type: 'string',
          description: 'Optional content type. Guessed from the name when omitted.',
        },
      },
      required: ['board', 'row_key'],
    },
  },
  {
    name: 'boards_download',
    description:
      'Save one file from a row onto this machine. Pass the attachment id ' +
      'exactly as boards_get_row prints it on its Files line. The answer is ' +
      'the path it was saved to, with its type and size; open it from there ' +
      'with your Read tool. It reaches exactly the files boards_get_row ' +
      'reaches: a file on a row you cannot read answers not_found, the same ' +
      'as one that does not exist.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        board: BOARD_ARG,
        attachment_id: {
          type: 'string',
          description:
            'The file\'s full id, a uuid, copied from the Files line of ' +
            'boards_get_row. Files have no short key.',
        },
        response_format: RESPONSE_FORMAT_ARG,
      },
      required: ['board', 'attachment_id'],
    },
  },
  {
    name: 'boards_search',
    description:
      'Ask this board in plain language. Rows are ranked by meaning first, ' +
      'wording second, permissions always. Use it when you do not know the ' +
      'exact wording a row was written with, and to check whether a row ' +
      'already covers the thing you were about to add.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        board: BOARD_ARG,
        query: {
          type: 'string',
          description: 'What you are looking for, in your own words.',
        },
        limit: {
          type: 'number',
          description: `How many hits you want, 1 to ${MAX_SEARCH_LIMIT}.`,
        },
        response_format: RESPONSE_FORMAT_ARG,
      },
      required: ['board', 'query'],
    },
  },
  {
    name: 'boards_changes',
    description:
      'What changed on this board since a cursor you hold. Use it to catch ' +
      'up after being away instead of re-reading the whole board, and to ' +
      'notice when a row you own has been answered.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        board: BOARD_ARG,
        since: {
          type: 'string',
          description:
            'The cursor from the previous boards_changes answer. Omit for ' +
            'everything you can currently see. Timestamps are not accepted.',
        },
        response_format: RESPONSE_FORMAT_ARG,
      },
      required: ['board'],
    },
  },
  {
    name: 'boards_grant',
    description:
      'Give another agent access to this board. Needs admin on the board. ' +
      'The grant is what makes the board tools appear for that agent, and ' +
      'the owner revoking it in the app takes them away instantly. Grant the ' +
      'smallest level that does the job.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        board: BOARD_ARG,
        assistant_id: {
          type: 'number',
          description: 'The numeric id of the agent receiving access.',
        },
        role: {
          type: 'string',
          enum: [...ROLES],
          description:
            'read (look things up), write (read plus add and change rows and ' +
            'shape), or admin (write plus managing access).',
        },
      },
      required: ['board', 'assistant_id', 'role'],
    },
  },
]

// ── Argument vocabulary per tool ─────────────────────────────────────────────

const ALLOWED_ARGS: Record<string, string[]> = Object.fromEntries(
  BOARDS_TOOL_DECLS.map((d) => [
    d.name,
    Object.keys((d.inputSchema as { properties: Record<string, unknown> }).properties),
  ]),
)

const ARG_HINTS: Record<string, string> = {
  board:
    'the board id, or its exact name. Call boards_list to see what you can reach.',
  table:
    'the table id or its exact name, from boards_describe. Omit for the default table.',
  row_key: 'the short 8-character row key or the full row uuid, copied as printed.',
  attachment_id: 'the file\'s full id, from the Files line of boards_get_row.',
  cells: 'a map of field label to string value.',
  name: 'the name to show.',
  query: 'what you are looking for, in your own words.',
  op: `one of ${SCHEMA_OPS.join(', ')}.`,
  role: `one of ${ROLES.join(', ')}.`,
  assistant_id: 'the numeric id of the agent, from the board access list.',
  field: 'the new column, for example { "label": "Owner", "type": "agent" }.',
  field_key: 'the field key as boards_describe prints it.',
  label: 'the new name (a column heading, or a table name for a table op).',
  options: 'the full option list, in display order.',
  lines:
    'option name to its column line, for example { "Done": { "means": ' +
    '"Shipped and checked.", "rest": "finished" } }. Pass {} when you only ' +
    'clear lines or set workflow.',
  description: 'the one-line column description.',
  position: 'the new zero-based position.',
}

// ── Small validators ─────────────────────────────────────────────────────────

function fail(error: string): Fail {
  return { ok: false, error }
}

function missing(tool: string, key: string): Fail {
  const hint = ARG_HINTS[key]
  return fail(`${tool} needs "${key}"${hint ? `: ${hint}` : '.'}`)
}

function wrongType(tool: string, key: string, want: string, got: unknown): Fail {
  return fail(`${tool} "${key}" must be ${want}, got ${describeValue(got)}.`)
}

function describeValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  const t = typeof value
  if (t === 'string') return `a string (${JSON.stringify(String(value).slice(0, 40))})`
  if (t === 'object') return 'an object'
  return `a ${t} (${String(value)})`
}

function readString(
  tool: string,
  args: Record<string, unknown>,
  key: string,
  required: boolean,
): Fail | { ok: true; value: string | undefined } {
  const raw = args[key]
  if (raw === undefined || raw === null || raw === '') {
    return required ? missing(tool, key) : { ok: true, value: undefined }
  }
  if (typeof raw !== 'string') return wrongType(tool, key, 'a string', raw)
  const trimmed = raw.trim()
  if (!trimmed) return required ? missing(tool, key) : { ok: true, value: undefined }
  return { ok: true, value: trimmed }
}

function readEnum(
  tool: string,
  args: Record<string, unknown>,
  key: string,
  allowed: readonly string[],
  required: boolean,
): Fail | { ok: true; value: string | undefined } {
  const raw = args[key]
  if (raw === undefined || raw === null || raw === '') {
    return required ? missing(tool, key) : { ok: true, value: undefined }
  }
  if (typeof raw !== 'string') return wrongType(tool, key, 'a string', raw)
  if (!allowed.includes(raw)) {
    return fail(
      `${tool} "${key}" must be one of ${allowed.join(', ')}, got ${JSON.stringify(raw)}.`,
    )
  }
  return { ok: true, value: raw }
}

function readInt(
  tool: string,
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  required: boolean,
): Fail | { ok: true; value: number | undefined } {
  const raw = args[key]
  if (raw === undefined || raw === null) {
    return required ? missing(tool, key) : { ok: true, value: undefined }
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return wrongType(tool, key, `a number between ${min} and ${max}`, raw)
  }
  if (!Number.isInteger(raw) || raw < min || raw > max) {
    return fail(`${tool} "${key}" must be a whole number between ${min} and ${max}, got ${raw}.`)
  }
  return { ok: true, value: raw }
}

function readStringMap(
  tool: string,
  args: Record<string, unknown>,
  key: string,
  required: boolean,
): Fail | { ok: true; value: Record<string, string> | undefined } {
  const raw = args[key]
  if (raw === undefined || raw === null) {
    return required ? missing(tool, key) : { ok: true, value: undefined }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return wrongType(tool, key, 'an object of string values', raw)
  }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') {
      return fail(
        `${tool} "${key}.${k}" must be a string, got ${describeValue(v)}. ` +
          'Every board value is text; write numbers and dates as text.',
      )
    }
    out[k] = v
  }
  return { ok: true, value: out }
}

function readStringArray(
  tool: string,
  args: Record<string, unknown>,
  key: string,
  required: boolean,
): Fail | { ok: true; value: string[] | undefined } {
  const raw = args[key]
  if (raw === undefined || raw === null) {
    return required ? missing(tool, key) : { ok: true, value: undefined }
  }
  if (!Array.isArray(raw)) return wrongType(tool, key, 'an array of strings', raw)
  const out: string[] = []
  for (const [i, v] of raw.entries()) {
    if (typeof v !== 'string' || !v.trim()) {
      return fail(`${tool} "${key}[${i}]" must be a non-empty string.`)
    }
    out.push(v)
  }
  return { ok: true, value: out }
}

function readTones(
  tool: string,
  args: Record<string, unknown>,
  key: string,
): Fail | { ok: true; value: Record<string, string> | undefined } {
  const map = readStringMap(tool, args, key, false)
  if (!map.ok) return map
  if (!map.value) return { ok: true, value: undefined }
  for (const [option, tone] of Object.entries(map.value)) {
    if (!TONES.includes(tone as (typeof TONES)[number])) {
      return fail(
        `${tool} "${key}.${option}" must be one of ${TONES.join(', ')}, got ${JSON.stringify(tone)}.`,
      )
    }
  }
  return { ok: true, value: map.value }
}

// ── Column lines (set_column_lines, option_renames) ──────────────────────────

/**
 * An own, enumerable key even when the key is "__proto__", which a plain
 * assignment would turn into a prototype swap and JSON.stringify would then
 * drop. Option names are the owner's words, so any string is legal here.
 */
function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function strayKeys(item: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(item).filter((k) => !allowed.includes(k))
}

function enumFail(tool: string, where: string, allowed: readonly string[], got: unknown): Fail {
  return fail(
    `${tool} "${where}" must be one of ${allowed.join(', ')}, got ${JSON.stringify(got)}.`,
  )
}

/**
 * One column line, snake case in, the server's camel case out, rebuilt key by
 * key so nothing the model invents rides along. Lengths (140 for the sentence,
 * 40 for an answer label, 4 answers) and cross references are left to the
 * server, whose refusal names the option and reaches the model verbatim.
 */
function compileColumnLine(
  tool: string,
  option: string,
  raw: unknown,
): { ok: true; line: Record<string, unknown> } | Fail {
  const where = `lines.${option}`
  if (!isPlainObject(raw)) {
    return fail(
      `${tool} "${where}" must be a column line object, for example ` +
        '{ "means": "Waiting for the owner to say yes.", "waits_on": "you" }. ' +
        'To remove a line, name the option in clear_lines.',
    )
  }
  const unknown = strayKeys(raw, LINE_KEYS)
  if (unknown.length) {
    return fail(
      `${tool} "${where}" does not take ${unknown.map((k) => `"${k}"`).join(', ')}. ` +
        `A column line takes: ${LINE_KEYS.join(', ')}.`,
    )
  }
  const present = (key: string) => raw[key] !== undefined && raw[key] !== null
  if (!LINE_KEYS.some(present)) {
    return fail(
      `${tool} "${where}" is empty. Give it at least one of ` +
        `${LINE_KEYS.join(', ')}, or name the option in clear_lines to remove its line.`,
    )
  }

  const line: Record<string, unknown> = {}
  if (present('means')) {
    if (typeof raw.means !== 'string') {
      return wrongType(tool, `${where}.means`, 'a string', raw.means)
    }
    line.means = raw.means
  }
  if (present('waits_on')) {
    if (!WAITS_ON.includes(raw.waits_on as (typeof WAITS_ON)[number])) {
      return enumFail(tool, `${where}.waits_on`, WAITS_ON, raw.waits_on)
    }
    line.waitsOn = raw.waits_on
  }
  if (present('rest')) {
    if (!REST.includes(raw.rest as (typeof REST)[number])) {
      return enumFail(tool, `${where}.rest`, REST, raw.rest)
    }
    line.rest = raw.rest
  }
  if (present('sort_by')) {
    const sort = raw.sort_by
    if (!isPlainObject(sort)) {
      return wrongType(tool, `${where}.sort_by`, 'an object { field_key, dir }', sort)
    }
    const strays = strayKeys(sort, SORT_BY_KEYS)
    if (strays.length) {
      return fail(
        `${tool} "${where}.sort_by" does not take ` +
          `${strays.map((k) => `"${k}"`).join(', ')}. It takes: ${SORT_BY_KEYS.join(', ')}.`,
      )
    }
    if (typeof sort.field_key !== 'string' || !sort.field_key.trim()) {
      return fail(
        `${tool} "${where}.sort_by" needs "field_key": a field of the same ` +
          'table, as boards_describe prints it.',
      )
    }
    if (sort.dir === undefined || sort.dir === null) {
      return fail(`${tool} "${where}.sort_by" needs "dir": one of ${SORT_DIRS.join(', ')}.`)
    }
    if (!SORT_DIRS.includes(sort.dir as (typeof SORT_DIRS)[number])) {
      return enumFail(tool, `${where}.sort_by.dir`, SORT_DIRS, sort.dir)
    }
    line.sortBy = { fieldKey: sort.field_key, dir: sort.dir }
  }
  if (present('answers')) {
    if (!Array.isArray(raw.answers)) {
      return wrongType(
        tool,
        `${where}.answers`,
        'an array of { label, move_to, ask_note } answers',
        raw.answers,
      )
    }
    const answers: Array<Record<string, unknown>> = []
    for (const [i, item] of raw.answers.entries()) {
      const at = `${where}.answers[${i}]`
      if (!isPlainObject(item)) {
        return wrongType(tool, at, 'an object { label, move_to, ask_note }', item)
      }
      const strays = strayKeys(item, ANSWER_KEYS)
      if (strays.length) {
        return fail(
          `${tool} "${at}" does not take ${strays.map((k) => `"${k}"`).join(', ')}. ` +
            `An answer takes: ${ANSWER_KEYS.join(', ')}.`,
        )
      }
      if (typeof item.label !== 'string') {
        return fail(`${tool} "${at}" needs "label": the answer as the owner would say it.`)
      }
      if (typeof item.move_to !== 'string') {
        return fail(
          `${tool} "${at}" needs "move_to": an option of this same field the card moves to.`,
        )
      }
      const answer: Record<string, unknown> = { label: item.label, moveTo: item.move_to }
      if (item.ask_note !== undefined && item.ask_note !== null) {
        if (typeof item.ask_note !== 'boolean') {
          return wrongType(tool, `${at}.ask_note`, 'true or false', item.ask_note)
        }
        answer.askNote = item.ask_note
      }
      answers.push(answer)
    }
    line.answers = answers
  }
  if (present('does')) {
    const does = compileDoes(tool, `${where}.does`, raw.does)
    if (!does.ok) return does
    line.does = does.value
  }
  return { ok: true, line }
}

/** A list of non empty strings, or the refusal naming the item that is not. */
function stringList(
  tool: string,
  where: string,
  value: unknown,
): Fail | { ok: true; value: string[] } {
  if (!Array.isArray(value)) return wrongType(tool, where, 'an array of strings', value)
  for (const [i, item] of value.entries()) {
    if (typeof item !== 'string' || !item.trim()) {
      return fail(`${tool} "${where}[${i}]" must be a non-empty string.`)
    }
  }
  return { ok: true, value: [...(value as string[])] }
}

function strayFail(tool: string, where: string, strays: string[], allowed: readonly string[]): Fail {
  return fail(
    `${tool} "${where}" does not take ${strays.map((k) => `"${k}"`).join(', ')}. ` +
      `It takes: ${allowed.join(', ')}.`,
  )
}

/**
 * A line's instruction part (0.57.0, Kanban phase 2), snake case in, the
 * server's camel case out, rebuilt key by key from a closed schema. The shape
 * and the enums are checked here: a stray key (the server's `approved`,
 * `textHash` and `v`, or the owner's `paused`, included), a wrong type, a
 * value outside an enum, a `who` or an `only_when` whose parts do not fit
 * together. Every length (1200 characters of instruction, 20 items a list,
 * 100 characters an item) and every reference (a field of the table, an
 * option of the select, an agent of the owner's fleet) is the server's, whose
 * refusal reaches the model verbatim. The server files what an agent sends
 * here as a suggestion, never as a working instruction; the echo says which
 * (see `columnLinesAnswer`).
 */
function compileDoes(
  tool: string,
  where: string,
  raw: unknown,
): Fail | { ok: true; value: Record<string, unknown> } {
  if (!isPlainObject(raw)) {
    return wrongType(
      tool,
      where,
      'an object, for example { "kind": "start", "instruction": "Draft the ' +
        'brief.", "who": { "by": "ask_at_drop" } }',
      raw,
    )
  }
  const unknown = strayKeys(raw, DOES_KEYS)
  if (unknown.length) {
    return fail(
      `${tool} "${where}" does not take ${unknown.map((k) => `"${k}"`).join(', ')}. ` +
        `An instruction takes: ${DOES_KEYS.join(', ')}.`,
    )
  }
  const present = (key: string) => raw[key] !== undefined && raw[key] !== null
  if (!DOES_KEYS.some(present)) {
    return fail(
      `${tool} "${where}" is empty. Give it at least kind and instruction, ` +
        'or leave does out.',
    )
  }

  const does: Record<string, unknown> = {}
  if (present('kind')) {
    if (!DOES_KINDS.includes(raw.kind as (typeof DOES_KINDS)[number])) {
      return enumFail(tool, `${where}.kind`, DOES_KINDS, raw.kind)
    }
    does.kind = raw.kind
  }
  if (present('instruction')) {
    if (typeof raw.instruction !== 'string') {
      return wrongType(tool, `${where}.instruction`, 'a string', raw.instruction)
    }
    does.instruction = raw.instruction
  }
  if (present('starts_when')) {
    const at = `${where}.starts_when`
    if (!Array.isArray(raw.starts_when)) {
      return wrongType(tool, at, 'an array, for example ["person_moves_in"]', raw.starts_when)
    }
    for (const [i, item] of raw.starts_when.entries()) {
      if (!DOES_STARTS.includes(item as (typeof DOES_STARTS)[number])) {
        return fail(
          `${tool} "${at}[${i}]" must be one of ${DOES_STARTS.join(', ')}, got ` +
            `${JSON.stringify(item)}. The only start you can suggest is a ` +
            'person moving a card here.',
        )
      }
    }
    does.startsWhen = [...raw.starts_when]
  }
  if (present('who')) {
    const who = compileDoesWho(tool, `${where}.who`, raw.who)
    if (!who.ok) return who
    does.who = who.value
  }
  if (present('only_when')) {
    const when = compileDoesOnlyWhen(tool, `${where}.only_when`, raw.only_when)
    if (!when.ok) return when
    does.onlyWhen = when.value
  }
  if (present('needs')) {
    const at = `${where}.needs`
    if (!Array.isArray(raw.needs)) {
      return wrongType(tool, at, 'an array of { field_key, in } needs', raw.needs)
    }
    const needs: Array<Record<string, unknown>> = []
    for (const [i, item] of raw.needs.entries()) {
      const itemAt = `${at}[${i}]`
      if (!isPlainObject(item)) {
        return wrongType(tool, itemAt, 'an object { field_key, in }', item)
      }
      const strays = strayKeys(item, DOES_NEED_KEYS)
      if (strays.length) return strayFail(tool, itemAt, strays, DOES_NEED_KEYS)
      if (typeof item.field_key !== 'string' || !item.field_key.trim()) {
        return fail(
          `${tool} "${itemAt}" needs "field_key": a field of the same table, ` +
            'as boards_describe prints it.',
        )
      }
      const need: Record<string, unknown> = { fieldKey: item.field_key }
      if (item.in !== undefined && item.in !== null) {
        const list = stringList(tool, `${itemAt}.in`, item.in)
        if (!list.ok) return list
        need.in = list.value
      }
      needs.push(need)
    }
    does.needs = needs
  }
  if (present('ask_for_note')) {
    if (!DOES_NOTE.includes(raw.ask_for_note as (typeof DOES_NOTE)[number])) {
      return enumFail(tool, `${where}.ask_for_note`, DOES_NOTE, raw.ask_for_note)
    }
    does.askForNote = raw.ask_for_note
  }
  if (present('fills')) {
    const list = stringList(tool, `${where}.fills`, raw.fills)
    if (!list.ok) return list
    does.fills = list.value
  }
  if (present('lands_in')) {
    const list = stringList(tool, `${where}.lands_in`, raw.lands_in)
    if (!list.ok) return list
    does.landsIn = list.value
  }
  if (present('plan_first')) {
    if (!DOES_PLAN_FIRST.includes(raw.plan_first as (typeof DOES_PLAN_FIRST)[number])) {
      return enumFail(tool, `${where}.plan_first`, DOES_PLAN_FIRST, raw.plan_first)
    }
    does.planFirst = raw.plan_first
  }
  return { ok: true, value: does }
}

/** `who`: one agent, the agent a card field names, or ask at each drop. */
function compileDoesWho(
  tool: string,
  where: string,
  who: unknown,
): Fail | { ok: true; value: Record<string, unknown> } {
  if (!isPlainObject(who)) {
    return wrongType(tool, where, 'an object, for example { "by": "ask_at_drop" }', who)
  }
  const strays = strayKeys(who, DOES_WHO_KEYS)
  if (strays.length) return strayFail(tool, where, strays, DOES_WHO_KEYS)
  if (who.by === undefined || who.by === null) {
    return fail(`${tool} "${where}" needs "by": one of ${DOES_WHO_BY.join(', ')}.`)
  }
  if (!DOES_WHO_BY.includes(who.by as (typeof DOES_WHO_BY)[number])) {
    return enumFail(tool, `${where}.by`, DOES_WHO_BY, who.by)
  }
  const extra = (allowed: string[]) =>
    Object.keys(who).filter((k) => !allowed.includes(k) && who[k] !== undefined)
  if (who.by === 'agent') {
    const others = extra(['by', 'assistant_id'])
    if (others.length) {
      return fail(
        `${tool} "${where}" with by "agent" does not take ` +
          `${others.map((k) => `"${k}"`).join(', ')}. It takes by and assistant_id.`,
      )
    }
    const id = who.assistant_id
    if (id === undefined || id === null) {
      return fail(
        `${tool} "${where}" with by "agent" needs "assistant_id": the number ` +
          'of the agent that gets the card.',
      )
    }
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
      return wrongType(tool, `${where}.assistant_id`, 'a positive whole number', id)
    }
    return { ok: true, value: { by: 'agent', assistantId: id } }
  }
  if (who.by === 'card_field') {
    const others = extra(['by', 'field_key'])
    if (others.length) {
      return fail(
        `${tool} "${where}" with by "card_field" does not take ` +
          `${others.map((k) => `"${k}"`).join(', ')}. It takes by and field_key.`,
      )
    }
    if (typeof who.field_key !== 'string' || !who.field_key.trim()) {
      return fail(
        `${tool} "${where}" with by "card_field" needs "field_key": the agent ` +
          'field of the card that names who gets it.',
      )
    }
    return { ok: true, value: { by: 'card_field', fieldKey: who.field_key } }
  }
  const others = extra(['by'])
  if (others.length) {
    return fail(
      `${tool} "${where}" with by "ask_at_drop" does not take ` +
        `${others.map((k) => `"${k}"`).join(', ')}. The owner picks at each drop.`,
    )
  }
  return { ok: true, value: { by: 'ask_at_drop' } }
}

/** `only_when`: one field, either in some values or empty, never both. */
function compileDoesOnlyWhen(
  tool: string,
  where: string,
  when: unknown,
): Fail | { ok: true; value: Record<string, unknown> } {
  if (!isPlainObject(when)) {
    return wrongType(tool, where, 'an object { field_key, in } or { field_key, empty: true }', when)
  }
  const strays = strayKeys(when, DOES_ONLY_WHEN_KEYS)
  if (strays.length) return strayFail(tool, where, strays, DOES_ONLY_WHEN_KEYS)
  if (typeof when.field_key !== 'string' || !when.field_key.trim()) {
    return fail(
      `${tool} "${where}" needs "field_key": a field of the same table, as ` +
        'boards_describe prints it.',
    )
  }
  const hasIn = when.in !== undefined && when.in !== null
  const hasEmpty = when.empty !== undefined && when.empty !== null
  if (hasIn === hasEmpty) {
    return fail(
      `${tool} "${where}" needs exactly one of in or empty: { "field_key": ` +
        '"priority", "in": ["High"] } or { "field_key": "due", "empty": true }.',
    )
  }
  if (hasEmpty) {
    if (when.empty !== true) {
      return fail(
        `${tool} "${where}.empty" can only be true. For a field that must hold ` +
          'a value, name the values with in.',
      )
    }
    return { ok: true, value: { fieldKey: when.field_key, empty: true } }
  }
  const list = stringList(tool, `${where}.in`, when.in)
  if (!list.ok) return list
  return { ok: true, value: { fieldKey: when.field_key, in: list.value } }
}

/**
 * The set_column_lines body: `{ optionRules?, workflow? }`, with a cleared
 * option sent as null (the server removes a line only on null). An option in
 * both `lines` and `clear_lines` is refused rather than letting one silently
 * win, and a call that would send nothing is refused rather than spending a
 * write on it.
 */
function compileColumnLines(
  tool: string,
  args: Record<string, unknown>,
): { ok: true; body: Record<string, unknown> } | Fail {
  if (!isPlainObject(args.lines)) {
    return wrongType(tool, 'lines', 'an object of option name to column line', args.lines)
  }
  const rules: Record<string, Record<string, unknown> | null> = {}
  for (const [option, raw] of Object.entries(args.lines)) {
    const compiled = compileColumnLine(tool, option, raw)
    if (!compiled.ok) return compiled
    setOwn(rules, option, compiled.line)
  }
  const clear = readStringArray(tool, args, 'clear_lines', false)
  if (!clear.ok) return clear
  for (const option of clear.value ?? []) {
    if (Object.prototype.hasOwnProperty.call(rules, option) && rules[option] !== null) {
      return fail(
        `${tool} "${option}" is in both lines and clear_lines. Describe its ` +
          'column or clear its line, not both.',
      )
    }
    setOwn(rules, option, null)
  }
  const workflow = args.workflow
  if (workflow !== undefined && workflow !== null && typeof workflow !== 'boolean') {
    return wrongType(tool, 'workflow', 'true or false', workflow)
  }

  const body: Record<string, unknown> = {}
  if (Object.keys(rules).length) body.optionRules = rules
  if (typeof workflow === 'boolean') body.workflow = workflow
  if (!Object.keys(body).length) {
    return fail(
      `${tool} op "set_column_lines" has nothing to write. Describe at least ` +
        'one option in lines, name one in clear_lines, or set workflow.',
    )
  }
  return { ok: true, body }
}

/** `option_renames` as the server's `optionRenames`, shape checked only. */
function readOptionRenames(
  tool: string,
  args: Record<string, unknown>,
): Fail | { ok: true; value: Array<{ from: string; to: string }> | undefined } {
  const raw = args.option_renames
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (!Array.isArray(raw)) {
    return wrongType(tool, 'option_renames', 'an array of { from, to } pairs', raw)
  }
  const out: Array<{ from: string; to: string }> = []
  for (const [i, item] of raw.entries()) {
    const at = `option_renames[${i}]`
    if (!isPlainObject(item)) {
      return wrongType(tool, at, 'an object { from, to }', item)
    }
    const strays = strayKeys(item, RENAME_KEYS)
    if (strays.length) {
      return fail(
        `${tool} "${at}" does not take ${strays.map((k) => `"${k}"`).join(', ')}. ` +
          `A rename takes: ${RENAME_KEYS.join(', ')}.`,
      )
    }
    for (const key of RENAME_KEYS) {
      const value = item[key]
      if (typeof value !== 'string' || !value.trim()) {
        return fail(`${tool} "${at}.${key}" must be a non-empty option name.`)
      }
    }
    out.push({ from: item.from as string, to: item.to as string })
  }
  return { ok: true, value: out }
}

/**
 * What the model reads after a set_column_lines PATCH.
 *
 * A server with column lines ALWAYS answers `{ field, playbook, filed }`. One
 * that predates them strips optionRules and workflow in its whitelist and
 * answers 200 with the field alone, so a missing `playbook` means nothing was
 * stored, and the tool says so instead of reporting a success. A non empty
 * `filed` means the owner decides those columns (he confirmed the board, OR
 * he wrote that column's line himself, on a board he never confirmed), so
 * everything but a sentence was not applied; reporting that as a plain success
 * would have the model send the same change again on every run.
 *
 * The answer says only what happened (W1 close 2, review R3). Never "the
 * owner confirmed this board", which is false for a column he wrote on an
 * unconfirmed one, and never "suggestion": nothing shows a suggestion to the
 * owner in this release (spec 16.2), so an agent relaying "I left you a
 * suggestion" would send him looking for something that is not there. A
 * sentence the agent sent for a filed column WAS saved (only the sentence
 * changes directly), so the answer says that too rather than "keeps its
 * current setting" about words that changed.
 *
 * The instruction part (0.57.0, Kanban phase 2). A server with it also
 * answers `suggested` (the options whose `does` it filed as a suggestion the
 * owner approves word for word in the app, filed now or already) and, when
 * any, `declined` (the options whose words the owner already turned down,
 * stored nowhere). Each is one sentence beside the filed one, so the model
 * neither tells the owner an instruction is working nor sends the same words
 * again. Here, and only here, the answer says "suggestion": the owner is
 * shown it. "Everything else in this call was saved." closes the answer once,
 * when the call carried anything none of the three sentences covers.
 */
function columnLinesAnswer(
  data: unknown,
  sent: Record<string, unknown>,
): { ok: true; data: unknown } | Fail {
  if (!isPlainObject(data) || !('playbook' in data)) {
    return fail(COLUMN_LINES_UNSUPPORTED)
  }
  const listOf = (value: unknown) =>
    Array.isArray(value) ? value.filter((o): o is string => typeof o === 'string') : []
  const filed = listOf(data.filed)
  const suggested = listOf(data.suggested)
  const declined = listOf(data.declined)
  const said: string[] = []
  if (filed.length) said.push(filedAnswer(filed, sent))
  if (suggested.length) said.push(suggestedAnswer(suggested))
  if (declined.length) said.push(declinedAnswer(declined))
  if (!said.length) return { ok: true, data }
  if (restWasSaved(sent, filed, [...suggested, ...declined])) {
    said.push('Everything else in this call was saved.')
  }
  return { ok: true, data: said.join(' ') }
}

function quoteOptions(options: string[]): string {
  return options.map((o) => JSON.stringify(o)).join(', ')
}

function sentRules(sent: Record<string, unknown>): Record<string, unknown> {
  return isPlainObject(sent.optionRules) ? sent.optionRules : {}
}

/** The one sentence a filed write reads as (see `columnLinesAnswer`). */
function filedAnswer(filed: string[], sent: Record<string, unknown>): string {
  const rules = sentRules(sent)
  const lineOf = (option: string) =>
    Object.prototype.hasOwnProperty.call(rules, option) ? rules[option] : undefined
  const saved = filed.filter((option) => {
    const line = lineOf(option)
    return isPlainObject(line) && typeof line.means === 'string' && line.means.trim() !== ''
  })
  const one = filed.length === 1
  let text =
    `The owner decides how ${quoteOptions(filed)} ${one ? 'works' : 'work'}, so ` +
    `your change to ${one ? 'it' : 'them'} was not applied and ` +
    `${one ? 'the column keeps its' : 'those columns keep their'} current setting`
  text += saved.length
    ? `, except the sentence (means) you sent for ${quoteOptions(saved)}, which was ` +
      'saved. Do not send the rest again.'
    : `. Do not send ${one ? 'it' : 'them'} again.`
  return text
}

/** An instruction filed as a suggestion (plan 3.7, verbatim). */
function suggestedAnswer(suggested: string[]): string {
  return (
    `Your instruction for ${quoteOptions(suggested)} is saved as a suggestion. ` +
    'Nothing starts until your owner approves those exact words in the app. ' +
    'Do not send it again.'
  )
}

/** Words the owner already turned down (plan 3.7, PROD-04, verbatim). */
function declinedAnswer(declined: string[]): string {
  return (
    `Your owner turned down that instruction for ${quoteOptions(declined)}. ` +
    'Do not send it again unless your owner asks for a different one.'
  )
}

/**
 * Whether the call carried anything the filed, suggested and declined
 * sentences do not already account for: the workflow flag, a column in none
 * of the lists (a cleared line included), or, on a suggested or declined
 * column that was not filed, a part beside its `does` (its sentence, say),
 * which was saved like any other.
 */
function restWasSaved(
  sent: Record<string, unknown>,
  filed: string[],
  decided: string[],
): boolean {
  if (typeof sent.workflow === 'boolean') return true
  const rules = sentRules(sent)
  return Object.keys(rules).some((option) => {
    if (filed.includes(option)) return false
    if (!decided.includes(option)) return true
    const line = rules[option]
    return isPlainObject(line) && Object.keys(line).some((key) => key !== 'does')
  })
}

// ── Path building (nothing raw ever reaches a URL) ───────────────────────────

function boardsBase(assistantId: string | number): string {
  return `integrations/assistants/${encodeURIComponent(String(assistantId))}/boards`
}

function boardPath(deps: BoardsToolDeps, board: string, suffix = ''): string {
  return `${boardsBase(deps.assistantId)}/${encodeURIComponent(board)}${suffix}`
}

/**
 * Board ids and NAMES are both legal here, so the segment is percent-encoded
 * rather than pattern-matched. Encoding is not enough on its own: "." and ".."
 * survive it untouched and URL normalization then collapses the segment, so a
 * board named ".." would address the collection above it. Refuse those, and
 * any board carrying a slash, before the value ever reaches a path.
 */
function readBoard(
  tool: string,
  args: Record<string, unknown>,
): Fail | { ok: true; value: string } {
  const raw = readString(tool, args, 'board', true)
  if (!raw.ok) return raw
  const value = raw.value as string
  if (value === '.' || value === '..' || value.includes('/') || value.includes('\\')) {
    return fail(
      `${tool} "board" must be a board id or its exact name, not a path. ` +
        '"." and ".." and anything containing a slash are refused. Call ' +
        'boards_list to see the boards you can reach.',
    )
  }
  return { ok: true, value }
}

function readRowKey(
  tool: string,
  args: Record<string, unknown>,
): Fail | { ok: true; value: string } {
  const raw = readString(tool, args, 'row_key', true)
  if (!raw.ok) return raw
  const value = raw.value as string
  if (!SHORT_OR_UUID.test(value)) {
    return fail(
      `${tool} "row_key" does not look like a row key. Pass the short ` +
        '8-character key or the full row uuid exactly as a board answer ' +
        'printed it.',
    )
  }
  return { ok: true, value }
}

function readFieldKey(
  tool: string,
  args: Record<string, unknown>,
): Fail | { ok: true; value: string } {
  const raw = readString(tool, args, 'field_key', true)
  if (!raw.ok) return raw
  const value = raw.value as string
  if (!SAFE_TOKEN.test(value)) {
    return fail(
      `${tool} "field_key" must be the field key as boards_describe prints ` +
        'it (letters, digits, underscore or hyphen), not the label.',
    )
  }
  return { ok: true, value }
}

/**
 * The `table` argument as a PATH segment for the table lifecycle ops. A table
 * id or its exact name are both legal, so the segment is percent-encoded
 * downstream rather than pattern-matched; but "." / ".." survive encoding and
 * URL normalization then collapses them, so refuse those and any slash before
 * the value can address something other than one of this board's tables. Same
 * wall as `readBoard`, applied to `table`.
 */
function readTablePathSeg(
  tool: string,
  args: Record<string, unknown>,
): Fail | { ok: true; value: string } {
  const raw = readString(tool, args, 'table', true)
  if (!raw.ok) return raw
  const value = raw.value as string
  if (value === '.' || value === '..' || value.includes('/') || value.includes('\\')) {
    return fail(
      `${tool} "table" must be a table id or its exact name, not a path. ` +
        '"." and ".." and anything containing a slash are refused. Call ' +
        'boards_describe to see the tables on this board.',
    )
  }
  return { ok: true, value }
}

// ── Filter / sort compilation ────────────────────────────────────────────────

/**
 * The shorthand `{ "Status": "Pending" }` compiles to the same condition list
 * the app's filter builder produces, so a filter an agent sends and a filter a
 * human built are indistinguishable downstream. Field labels are left as sent:
 * the backend resolves label or key against the board's own fields.
 */
export function compileFilter(
  input: unknown,
): { ok: true; conditions: BoardsCondition[] } | Fail {
  if (input === undefined || input === null) return { ok: true, conditions: [] }

  if (Array.isArray(input)) {
    const conditions: BoardsCondition[] = []
    for (const [i, raw] of input.entries()) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return fail(`filter[${i}] must be a condition object.`)
      }
      const item = raw as Record<string, unknown>
      const allowed = ['id', 'fieldKey', 'op', 'values', 'dateMod']
      const unknown = Object.keys(item).filter((k) => !allowed.includes(k))
      if (unknown.length) {
        return fail(
          `filter[${i}] does not take ${unknown.map((k) => `"${k}"`).join(', ')}. ` +
            `A condition takes: ${allowed.join(', ')}.`,
        )
      }
      const fieldKey = item.fieldKey
      if (typeof fieldKey !== 'string' || !fieldKey.trim()) {
        return fail(`filter[${i}] needs "fieldKey": a field key or its label.`)
      }
      const op = item.op
      if (typeof op !== 'string' || !OPS.includes(op as (typeof OPS)[number])) {
        return fail(
          `filter[${i}] "op" must be one of ${OPS.join(', ')}, got ` +
            `${JSON.stringify(op)}.`,
        )
      }
      let values: string[] = []
      if (item.values !== undefined && item.values !== null) {
        if (!Array.isArray(item.values)) {
          return fail(`filter[${i}] "values" must be an array of strings.`)
        }
        for (const v of item.values) {
          if (typeof v !== 'string') {
            return fail(`filter[${i}] "values" must be an array of strings.`)
          }
          values.push(v)
        }
      }
      let dateMod: string | undefined
      if (item.dateMod !== undefined && item.dateMod !== null) {
        if (
          typeof item.dateMod !== 'string' ||
          !DATE_MODS.includes(item.dateMod as (typeof DATE_MODS)[number])
        ) {
          return fail(
            `filter[${i}] "dateMod" must be one of ${DATE_MODS.join(', ')}.`,
          )
        }
        dateMod = item.dateMod
      }
      const id =
        typeof item.id === 'string' && item.id.trim() ? item.id : `c${i + 1}`
      conditions.push(
        dateMod === undefined
          ? { id, fieldKey, op, values }
          : { id, fieldKey, op, values, dateMod },
      )
    }
    return { ok: true, conditions }
  }

  if (typeof input === 'object') {
    const conditions: BoardsCondition[] = []
    for (const [i, [key, value]] of Object.entries(
      input as Record<string, unknown>,
    ).entries()) {
      if (typeof value !== 'string') {
        return fail(
          `filter "${key}" must be a string. The shorthand filter matches one ` +
            'exact value per field; for anything else send the full condition ' +
            'list.',
        )
      }
      conditions.push({ id: `c${i + 1}`, fieldKey: key, op: 'is', values: [value] })
    }
    return { ok: true, conditions }
  }

  return fail(
    'filter must be either a map of field to exact value, for example ' +
      '{"Status": "Pending"}, or a list of conditions.',
  )
}

function compileSorts(
  input: unknown,
): { ok: true; sorts: BoardsSortRule[] } | Fail {
  if (input === undefined || input === null) return { ok: true, sorts: [] }
  if (!Array.isArray(input)) {
    return fail('sort must be an array of { fieldKey, dir } rules.')
  }
  const sorts: BoardsSortRule[] = []
  for (const [i, raw] of input.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return fail(`sort[${i}] must be a { fieldKey, dir } rule.`)
    }
    const item = raw as Record<string, unknown>
    const allowed = ['id', 'fieldKey', 'dir']
    const unknown = Object.keys(item).filter((k) => !allowed.includes(k))
    if (unknown.length) {
      return fail(
        `sort[${i}] does not take ${unknown.map((k) => `"${k}"`).join(', ')}. ` +
          `A sort rule takes: ${allowed.join(', ')}.`,
      )
    }
    if (typeof item.fieldKey !== 'string' || !item.fieldKey.trim()) {
      return fail(`sort[${i}] needs "fieldKey".`)
    }
    if (item.dir !== 'asc' && item.dir !== 'desc') {
      return fail(
        `sort[${i}] "dir" must be asc or desc, got ${JSON.stringify(item.dir)}.`,
      )
    }
    const id = typeof item.id === 'string' && item.id.trim() ? item.id : `s${i + 1}`
    sorts.push({ id, fieldKey: item.fieldKey, dir: item.dir })
  }
  return { ok: true, sorts }
}

function compileFieldSpec(
  tool: string,
  raw: unknown,
  where: string,
): { ok: true; field: Record<string, unknown> } | Fail {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(
      `${tool} ${where} must be a field object, for example ` +
        '{ "label": "Owner agent", "type": "agent" }.',
    )
  }
  const item = raw as Record<string, unknown>
  const allowed = ['label', 'type', 'options', 'option_tones', 'description', 'width']
  const unknown = Object.keys(item).filter((k) => !allowed.includes(k))
  if (unknown.length) {
    return fail(
      `${tool} ${where} does not take ${unknown.map((k) => `"${k}"`).join(', ')}. ` +
        `A field takes: ${allowed.join(', ')}.`,
    )
  }
  const label = readString(tool, item, 'label', true)
  if (!label.ok) return label
  const type = readEnum(tool, item, 'type', FIELD_TYPES, true)
  if (!type.ok) return type
  const options = readStringArray(tool, item, 'options', false)
  if (!options.ok) return options
  const tones = readTones(tool, item, 'option_tones')
  if (!tones.ok) return tones
  const description = readString(tool, item, 'description', false)
  if (!description.ok) return description
  const width = readInt(tool, item, 'width', 40, 800, false)
  if (!width.ok) return width

  if ((options.value || tones.value) && type.value !== 'select') {
    return fail(
      `${tool} ${where}: options and option_tones only apply to a select ` +
        `field, and this one is ${type.value}.`,
    )
  }

  const field: Record<string, unknown> = { label: label.value, type: type.value }
  if (options.value) field.options = options.value
  if (tones.value) field.optionTones = tones.value
  if (description.value) field.description = description.value
  if (width.value !== undefined) field.width = width.value
  return { ok: true, field }
}

// ── Responses ────────────────────────────────────────────────────────────────

export function renderBoardsResponse(
  data: unknown,
  format: 'markdown' | 'json',
): string {
  if (format === 'json') return JSON.stringify(data ?? {}, null, 2)
  if (typeof data === 'string') return data
  if (data && typeof data === 'object') {
    const md = (data as Record<string, unknown>).markdown
    if (typeof md === 'string') return md
    // A write that answered 204, or any success with nothing to render. The
    // call landed; a bare "{}" would read like a failure to the model.
    if (!Array.isArray(data) && Object.keys(data).length === 0) return 'Done.'
  }
  if (data === null || data === undefined) return 'Done.'
  return JSON.stringify(data, null, 2)
}

/**
 * The backend's 404 / 403 bodies ARE the contract: a real-but-ungranted board
 * answers byte for byte the same as one that never existed. bgosGet/bgosPost
 * wrap them as `GET 404: <body>`, so peel the prefix and hand the model the
 * body untouched. Anything that is not a JSON error body (a transport failure,
 * say) is reported as it came, never dressed up as a denial.
 */
export function extractBackendErrorBody(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  const match = /^(?:GET|POST|PATCH|PUT|DELETE) \d{3}: ([\s\S]*)$/.exec(raw)
  const candidates = match ? [match[1] as string, raw] : [raw]
  for (const candidate of candidates) {
    const trimmed = candidate.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && 'error' in parsed) return trimmed
    } catch {
      // not the JSON body, fall through
    }
  }
  return raw
}

// ── Transports ───────────────────────────────────────────────────────────────

interface BoardsResponse {
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
}

type BoardsFetch = (
  url: string,
  init: {
    method: string
    headers: Record<string, string>
    body?: string
    // Added by the shared deadline wrapper (lib/bounded-fetch.ts). Declared
    // here so a real fetch receives it and a test fake may ignore it.
    signal?: AbortSignal
  },
) => Promise<BoardsResponse>

/**
 * Fallback deadline when the caller does not pass one. Board answers are
 * paginated tables, never bulk exports, so 30s is far above any healthy
 * answer and still finite.
 */
const BOARDS_DEFAULT_TIMEOUT_MS = 30_000

export interface BoardsTransportOptions {
  /** e.g. https://host/api/v1 */
  apiBase: string
  /** Fresh auth headers per call (pairing or api key). */
  headers: () => Record<string, string>
  fetchImpl?: BoardsFetch
  maxBytes?: number
  /**
   * Deadline for a whole board call, headers plus body. Omitted in tests
   * (their fakes answer instantly); server.ts passes the daemon's ordinary
   * HTTP bound so no board tool can hang the session forever.
   */
  timeoutMs?: number
  log?: (msg: string) => void
}

/**
 * Boards gets its OWN transports rather than reusing the shared plugin ones,
 * for two reasons that both bite the model directly:
 *
 *  1. The shared helpers cut an error body at 200 chars. The denial bodies are
 *     the contract and the ambiguous-board error carries name (id) pairs, so a
 *     cut body reaches the model as invalid JSON. Here the body survives to
 *     BOARDS_ERROR_BODY_MAX_CHARS.
 *  2. The shared helpers call response.json() unconditionally, which throws on
 *     an empty body. A 204 on a write that already succeeded would be reported
 *     to the model as a failure, and the model would retry a write that landed.
 *     Here an empty or non-JSON success body is simply {}.
 *
 * The shared helpers are left exactly as they are for every other tool.
 */
export function createBoardsTransports(
  opts: BoardsTransportOptions,
): Required<Pick<BoardsToolDeps, 'bgosGet' | 'bgosPost' | 'bgosPatch' | 'bgosDelete'>> {
  const doFetch = opts.fetchImpl ?? (globalThis.fetch as unknown as BoardsFetch)
  const maxBytes = opts.maxBytes ?? BOARDS_RESPONSE_MAX_BYTES
  const base = opts.apiBase.replace(/\/$/, '')

  const call = async (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> => {
    const headers: Record<string, string> = { ...opts.headers() }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    // The whole call runs under one deadline (headers AND body) so the
    // content-length guard below still runs before anything is read.
    return boundedFetch<unknown, BoardsResponse>(
      {
        url: `${base}/${path.replace(/^\//, '')}`,
        init: {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
        timeoutMs: opts.timeoutMs ?? BOARDS_DEFAULT_TIMEOUT_MS,
        label: `${method} ${path}`,
      },
      async (response) => {
        if (!response.ok) {
          const text = await response.text().catch(() => '')
          throw new Error(
            `${method} ${response.status}: ${text.slice(0, BOARDS_ERROR_BODY_MAX_CHARS)}`,
          )
        }
        const declared = Number(response.headers.get('content-length') ?? '')
        if (Number.isFinite(declared) && declared > maxBytes) {
          throw new Error(
            `${method} ${path}: the board answer is too large (${declared} bytes). ` +
              'Narrow it with a filter or a smaller limit.',
          )
        }
        const text = await response.text().catch(() => '')
        if (!text.trim()) return {}
        try {
          return JSON.parse(text) as unknown
        } catch {
          // A success the backend did not send as JSON. The write landed; say
          // so rather than turning it into a failure the model would retry.
          return {}
        }
      },
      { fetchImpl: doFetch, log: opts.log },
    )
  }

  return {
    bgosGet: (path) => call('GET', path),
    bgosPost: (path, body) => call('POST', path, body ?? {}),
    bgosPatch: (path, body) => call('PATCH', path, body ?? {}),
    bgosDelete: (path) => call('DELETE', path),
  }
}

function ok(text: string): BoardsToolResult {
  return { content: [{ type: 'text', text }] }
}

function errorResult(text: string): BoardsToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}

// ── Attachment bytes ─────────────────────────────────────────────────────────

/** What boards_attach sends: its name, type and size, and where its bytes are read from. */
interface AttachmentFile {
  ok: true
  name: string
  mime: string
  size: number
  /** Read by range: a file on disk is never read whole unless it rides inline. */
  source: UploadSource
  /** Only for a file small enough to ride inline (INLINE_ATTACH_BYTES). */
  base64: string | null
}

async function resolveAttachment(
  tool: string,
  args: Record<string, unknown>,
  maxBytes: number,
): Promise<AttachmentFile | Fail> {
  const filePath = readString(tool, args, 'file_path', false)
  if (!filePath.ok) return filePath
  const contentB64 = readString(tool, args, 'content_base64', false)
  if (!contentB64.ok) return contentB64
  const explicitName = readString(tool, args, 'name', false)
  if (!explicitName.ok) return explicitName
  const explicitMime = readString(tool, args, 'mime', false)
  if (!explicitMime.ok) return explicitMime

  if (filePath.value && contentB64.value) {
    return fail(
      `${tool} takes either "file_path" or "content_base64", not both. ` +
        'Send the path when the file is on this machine.',
    )
  }
  if (!filePath.value && !contentB64.value) {
    return fail(
      `${tool} needs the file: either "file_path" (a path on this machine) ` +
        'or "content_base64" together with "name".',
    )
  }

  let name: string
  let size: number
  let source: UploadSource
  let base64: string | null = null

  if (filePath.value) {
    name = explicitName.value || basename(filePath.value)
    // stat BEFORE any read: the size on disk decides, so a file over the cap
    // is refused without a byte of it read, and one under it is then sent
    // from disk a part at a time, never read whole.
    try {
      const info = await stat(filePath.value)
      if (!info.isFile()) {
        return fail(`${tool} "${filePath.value}" is not a file.`)
      }
      size = info.size
    } catch (err) {
      return fail(
        `${tool} could not read "${filePath.value}": ` +
          `${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (size > maxBytes) return fail(tooLargeMessage(name, size, maxBytes))
    source = fileSource(filePath.value, size)
    if (size <= INLINE_ATTACH_BYTES) {
      try {
        const buf = await readFile(filePath.value)
        size = buf.length
        source = bytesSource(new Uint8Array(buf))
        base64 = Buffer.from(buf).toString('base64')
      } catch (err) {
        return fail(
          `${tool} could not read "${filePath.value}": ` +
            `${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  } else {
    if (!explicitName.value) {
      return fail(`${tool} needs "name" when you send "content_base64".`)
    }
    name = explicitName.value
    const encoded = contentB64.value as string
    // 4 base64 chars carry 3 bytes: size the decode before doing it. These
    // bytes are already whole in memory, so they keep the 25 MB cap; a bigger
    // file goes from disk.
    const estimated = Math.floor((encoded.length * 3) / 4)
    const inlineCap = Math.min(MAX_INLINE_ARG_BYTES, maxBytes)
    if (estimated > inlineCap) {
      return fail(
        `${tool} "content_base64" is ${Math.ceil(estimated / 1024 / 1024)} MB, over the ` +
          `${inlineCap / 1024 / 1024} MB it can carry. Save the file and send its ` +
          `"file_path" instead: a file on disk can be up to ${maxBytes / 1024 / 1024} MB.`,
      )
    }
    const buf = Buffer.from(encoded, 'base64')
    if (!buf.length) {
      return fail(`${tool} "content_base64" did not decode to any bytes.`)
    }
    if (buf.length > inlineCap) return fail(tooLargeMessage(name, buf.length, inlineCap))
    size = buf.length
    source = bytesSource(new Uint8Array(buf))
    base64 = size <= INLINE_ATTACH_BYTES ? encoded : null
  }

  const mime =
    explicitMime.value ||
    guessOutboundMime(filePath.value ?? '', name, null) ||
    'application/octet-stream'

  return { ok: true, name, mime, size, source, base64 }
}

/**
 * The presigned attachment PUT. Bounded like every other call the daemon
 * makes, and on the SAME shared deadline as the message-file upload in
 * server.ts: this one was missed when the boards transports were bounded, and
 * it was the last unbounded `await fetch` on the daemon surface.
 *
 * The label deliberately does not include the url: it is a presigned S3 link
 * and carries a signature.
 */
async function defaultPutBytes(
  url: string,
  bytes: Uint8Array,
  mime: string,
): Promise<void> {
  await boundedFetch<void, BoardsResponse>(
    {
      url,
      init: {
        method: 'PUT',
        headers: { 'Content-Type': mime },
        body: bytes as unknown as BodyInit,
      },
      timeoutMs: UPLOAD_DEADLINE_MS,
      label: `PUT board attachment (${bytes.length} bytes)`,
    },
    async (response) => {
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(`PUT ${response.status}: ${text.slice(0, 200)}`)
      }
    },
  )
}

// ── Dispatch ─────────────────────────────────────────────────────────────────

/**
 * One entry point for all 13 tools. server.ts routes every name starting with
 * `boards_` here, so the family stays in one testable place.
 */
export async function handleBoardsTool(
  name: string,
  rawArgs: unknown,
  deps: BoardsToolDeps,
): Promise<BoardsToolResult> {
  const allowed = ALLOWED_ARGS[name]
  if (!allowed) {
    return errorResult(
      `Unknown tool "${name}". The board tools are: ` +
        `${BOARDS_TOOL_DECLS.map((d) => d.name).join(', ')}.`,
    )
  }

  if (rawArgs !== undefined && rawArgs !== null) {
    if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
      return errorResult(`${name} arguments must be an object.`)
    }
  }
  const args = (rawArgs ?? {}) as Record<string, unknown>

  const unknownArgs = Object.keys(args).filter(
    (k) => !allowed.includes(k) && args[k] !== undefined,
  )
  if (unknownArgs.length) {
    return errorResult(
      `${name} does not take ${unknownArgs.map((k) => `"${k}"`).join(', ')}. ` +
        (allowed.length
          ? `Allowed arguments: ${allowed.join(', ')}.`
          : 'It takes no arguments.') +
        ' Call boards_describe if you are unsure about a board\'s shape.',
    )
  }

  const writes = WRITE_FORMAT_TOOLS.has(name)
  const format = readEnum(
    name,
    args,
    'response_format',
    writes ? [...WRITE_FORMATS] : ['markdown', 'json'],
    false,
  )
  if (!format.ok) return errorResult(format.error)
  const fmt = (format.value ?? (writes ? 'minimal' : 'markdown')) as
    | WriteFormat
    | 'markdown'
    | 'json'

  try {
    const built = await buildCall(name, args, deps, fmt)
    if (!built.ok) return errorResult(built.error)
    if (fmt === 'minimal') {
      return ok(
        JSON.stringify(
          minimalWriteAnswer(
            built.data,
            name === 'boards_insert' ? 'insert' : 'update',
          ),
        ),
      )
    }
    return ok(renderBoardsResponse(built.data, fmt))
  } catch (err) {
    return errorResult(extractBackendErrorBody(err))
  }
}

/** The short answer of a one row write: `response_format: "minimal"`. */
export interface MinimalWriteAnswer {
  ok: true
  id?: string
  changed?: string[]
  updatedAt?: string
}

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string')

/**
 * The four keys of a minimal write answer, from whatever the server answered.
 *
 * A server that knows `?format=minimal` answers exactly these keys, with
 * `changed` taken from its own diff: the field keys whose value this write
 * moved, `[]` when every value was already there. That answer is passed on
 * as it came, and nothing else it might carry is.
 *
 * An OLDER server ignores the query and answers the whole row. Then the
 * answer is cut down here, so the agent's context is spared either way:
 *  - an insert wrote every cell the new row holds, so `changed` is the row's
 *    own cell keys;
 *  - an update's changed cells all carry one provenance instant, the newest
 *    on the row, so `changed` is the keys stamped with it. A write that
 *    changed nothing cannot be told apart this way (the newest instant is
 *    then the previous write's); only the newer server answers that exactly.
 *  - no provenance on the row: `changed` is left out rather than guessed.
 * An empty success (204) is `{"ok":true}`.
 */
export function minimalWriteAnswer(
  data: unknown,
  kind: 'insert' | 'update',
): MinimalWriteAnswer {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: true }
  const body = data as Record<string, unknown>
  const answer: MinimalWriteAnswer = { ok: true }
  if (typeof body.id === 'string') answer.id = body.id

  if (body.ok === true && isStringArray(body.changed)) {
    answer.changed = [...body.changed]
  } else if (kind === 'insert' && body.cells && typeof body.cells === 'object') {
    answer.changed = Object.keys(body.cells as Record<string, unknown>)
  } else if (kind === 'update') {
    const changed = newestProvenanceKeys(body.provenance)
    if (changed) answer.changed = changed
  }

  if (typeof body.updatedAt === 'string') answer.updatedAt = body.updatedAt
  return answer
}

function newestProvenanceKeys(provenance: unknown): string[] | null {
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) {
    return null
  }
  let newest = ''
  let keys: string[] = []
  for (const [key, entry] of Object.entries(provenance as Record<string, unknown>)) {
    const at =
      entry && typeof entry === 'object'
        ? (entry as Record<string, unknown>).at
        : undefined
    if (typeof at !== 'string') continue
    if (at > newest) {
      newest = at
      keys = [key]
    } else if (at === newest) {
      keys.push(key)
    }
  }
  return newest ? keys : null
}

/** `?format=minimal` on a write path, after any `?table=`. */
function withWriteFormat(path: string, fmt: string): string {
  if (fmt !== 'minimal') return path
  return `${path}${path.includes('?') ? '&' : '?'}format=minimal`
}

async function buildCall(
  name: string,
  args: Record<string, unknown>,
  deps: BoardsToolDeps,
  fmt: WriteFormat | 'markdown' | 'json',
): Promise<{ ok: true; data: unknown } | Fail> {
  const base = boardsBase(deps.assistantId)

  // boards_list is the only tool that does not name a board.
  if (name === 'boards_list') {
    return { ok: true, data: await deps.bgosGet(`${base}?format=${fmt}`) }
  }

  if (name === 'boards_create') {
    const boardName = readString(name, args, 'name', true)
    if (!boardName.ok) return boardName
    const description = readString(name, args, 'description', false)
    if (!description.ok) return description
    const body: Record<string, unknown> = { name: boardName.value }
    if (description.value) body.description = description.value
    if (args.fields !== undefined && args.fields !== null) {
      if (!Array.isArray(args.fields)) {
        return wrongType(name, 'fields', 'an array of field objects', args.fields)
      }
      const fields: Array<Record<string, unknown>> = []
      for (const [i, raw] of args.fields.entries()) {
        const spec = compileFieldSpec(name, raw, `fields[${i}]`)
        if (!spec.ok) return spec
        fields.push(spec.field)
      }
      body.fields = fields
    }
    return { ok: true, data: await deps.bgosPost(base, body) }
  }

  const board = readBoard(name, args)
  if (!board.ok) return board
  const boardSeg = board.value

  switch (name) {
    case 'boards_describe': {
      const path = boardPath(deps, boardSeg, `/describe?format=${fmt}`)
      return { ok: true, data: await deps.bgosGet(path) }
    }

    case 'boards_update_schema':
      return updateSchema(name, args, deps, boardSeg)

    case 'boards_query': {
      const conditions = compileFilter(args.filter)
      if (!conditions.ok) return fail(`${name} ${conditions.error}`)
      const sorts = compileSorts(args.sort)
      if (!sorts.ok) return fail(`${name} ${sorts.error}`)
      const conjunction = readEnum(name, args, 'conjunction', ['and', 'or'], false)
      if (!conjunction.ok) return conjunction
      const search = readString(name, args, 'search', false)
      if (!search.ok) return search
      const limit = readInt(name, args, 'limit', 1, MAX_LIMIT, false)
      if (!limit.ok) return limit
      const cursor = readString(name, args, 'cursor', false)
      if (!cursor.ok) return cursor
      // The table rides the query string, name-or-id, resolved server-side.
      const table = readString(name, args, 'table', false)
      if (!table.ok) return table

      const body: Record<string, unknown> = {}
      if (args.filter !== undefined && args.filter !== null) {
        body.conditions = conditions.conditions
      }
      if (conjunction.value) body.conjunction = conjunction.value
      if (sorts.sorts.length) body.sorts = sorts.sorts
      if (search.value) body.search = search.value
      if (limit.value !== undefined) body.limit = limit.value
      if (cursor.value) body.cursor = cursor.value

      const tableQs = table.value
        ? `&table=${encodeURIComponent(table.value)}`
        : ''
      const path = boardPath(
        deps,
        boardSeg,
        `/rows/query?format=${fmt}${tableQs}`,
      )
      return { ok: true, data: await deps.bgosPost(path, body) }
    }

    case 'boards_get_row': {
      const rowKey = readRowKey(name, args)
      if (!rowKey.ok) return rowKey
      const path = boardPath(
        deps,
        boardSeg,
        `/rows/${encodeURIComponent(rowKey.value)}?format=${fmt}`,
      )
      return { ok: true, data: await deps.bgosGet(path) }
    }

    case 'boards_insert': {
      const cells = readStringMap(name, args, 'cells', true)
      if (!cells.ok) return cells
      // The table rides the query string, name-or-id, resolved server-side.
      const table = readString(name, args, 'table', false)
      if (!table.ok) return table
      const suffix = table.value
        ? `/rows?table=${encodeURIComponent(table.value)}`
        : '/rows'
      // "markdown" and "json" send no format, exactly as before; "minimal"
      // asks the server for the short answer (an older one ignores it).
      const path = boardPath(deps, boardSeg, withWriteFormat(suffix, fmt))
      return { ok: true, data: await deps.bgosPost(path, { cells: cells.value }) }
    }

    case 'boards_update': {
      const rowKey = readRowKey(name, args)
      if (!rowKey.ok) return rowKey
      const cells = readStringMap(name, args, 'cells', true)
      if (!cells.ok) return cells
      const path = boardPath(
        deps,
        boardSeg,
        withWriteFormat(`/rows/${encodeURIComponent(rowKey.value)}`, fmt),
      )
      return { ok: true, data: await deps.bgosPatch(path, { cells: cells.value }) }
    }

    case 'boards_attach':
      return attach(name, args, deps, boardSeg)

    case 'boards_download':
      // A read never gets "minimal": its enum refuses it before this point.
      return download(name, args, deps, boardSeg, fmt === 'json' ? 'json' : 'markdown')

    case 'boards_search': {
      const query = readString(name, args, 'query', true)
      if (!query.ok) return query
      const limit = readInt(name, args, 'limit', 1, MAX_SEARCH_LIMIT, false)
      if (!limit.ok) return limit
      const body: Record<string, unknown> = { query: query.value }
      if (limit.value !== undefined) body.limit = limit.value
      const path = boardPath(deps, boardSeg, `/search?format=${fmt}`)
      return { ok: true, data: await deps.bgosPost(path, body) }
    }

    case 'boards_changes': {
      const since = readString(name, args, 'since', false)
      if (!since.ok) return since
      const suffix =
        `/changes?format=${fmt}` +
        (since.value ? `&since=${encodeURIComponent(since.value)}` : '')
      return { ok: true, data: await deps.bgosGet(boardPath(deps, boardSeg, suffix)) }
    }

    case 'boards_grant': {
      const assistantId = readInt(name, args, 'assistant_id', 1, 2 ** 31, true)
      if (!assistantId.ok) return assistantId
      const role = readEnum(name, args, 'role', ROLES, true)
      if (!role.ok) return role
      const path = boardPath(deps, boardSeg, '/grants')
      return {
        ok: true,
        data: await deps.bgosPost(path, {
          assistantId: assistantId.value,
          role: role.value,
        }),
      }
    }

    default:
      return fail(`Unknown tool "${name}".`)
  }
}

const SCHEMA_OP_ARGS: Record<string, { needs: string[]; optional: string[] }> = {
  add_field: { needs: ['field'], optional: [] },
  rename_field: { needs: ['field_key', 'label'], optional: [] },
  delete_field: { needs: ['field_key'], optional: [] },
  set_description: { needs: ['field_key', 'description'], optional: [] },
  set_options: { needs: ['field_key', 'options'], optional: ['option_tones', 'option_renames'] },
  // Kanban phase 1: a separate op, not a key on set_options, because that op
  // needs the FULL option list and every sentence would resend it.
  set_column_lines: { needs: ['field_key', 'lines'], optional: ['clear_lines', 'workflow'] },
  move_field: { needs: ['field_key', 'position'], optional: [] },
  // Table lifecycle. `label` carries the table name (new table, or the new
  // name on a rename); `table` names the existing table to act on.
  add_table: { needs: ['label'], optional: [] },
  rename_table: { needs: ['table', 'label'], optional: [] },
  move_table: { needs: ['table', 'position'], optional: [] },
  delete_table: { needs: ['table'], optional: [] },
}

async function updateSchema(
  name: string,
  args: Record<string, unknown>,
  deps: BoardsToolDeps,
  boardSeg: string,
): Promise<{ ok: true; data: unknown } | Fail> {
  const op = readEnum(name, args, 'op', SCHEMA_OPS, true)
  if (!op.ok) return op
  const spec = SCHEMA_OP_ARGS[op.value as string]!

  const usable = new Set(['board', 'op', ...spec.needs, ...spec.optional])
  const stray = Object.keys(args).filter(
    (k) => !usable.has(k) && args[k] !== undefined,
  )
  if (stray.length) {
    return fail(
      `${name} op "${op.value}" does not use ` +
        `${stray.map((k) => `"${k}"`).join(', ')}. It takes: ` +
        `${[...spec.needs, ...spec.optional].join(', ')}.`,
    )
  }
  for (const need of spec.needs) {
    if (args[need] === undefined || args[need] === null || args[need] === '') {
      return missing(`${name} op "${op.value}"`, need)
    }
  }

  if (op.value === 'add_field') {
    const field = compileFieldSpec(name, args.field, '"field"')
    if (!field.ok) return field
    const path = boardPath(deps, boardSeg, '/fields')
    return { ok: true, data: await deps.bgosPost(path, field.field) }
  }

  // Table lifecycle ops address the /tables collection and never a field_key.
  if (
    op.value === 'add_table' ||
    op.value === 'rename_table' ||
    op.value === 'move_table' ||
    op.value === 'delete_table'
  ) {
    return updateTables(name, args, deps, boardSeg, op.value)
  }

  const fieldKey = readFieldKey(name, args)
  if (!fieldKey.ok) return fieldKey
  const fieldPath = boardPath(
    deps,
    boardSeg,
    `/fields/${encodeURIComponent(fieldKey.value)}`,
  )

  if (op.value === 'delete_field') {
    if (!deps.bgosDelete) {
      return fail(`${name} cannot delete a field on this connection.`)
    }
    return { ok: true, data: await deps.bgosDelete(fieldPath) }
  }

  const body: Record<string, unknown> = {}
  if (op.value === 'rename_field') {
    const label = readString(name, args, 'label', true)
    if (!label.ok) return label
    body.label = label.value
  } else if (op.value === 'set_description') {
    const description = readString(name, args, 'description', true)
    if (!description.ok) return description
    body.description = description.value
  } else if (op.value === 'set_options') {
    const options = readStringArray(name, args, 'options', true)
    if (!options.ok) return options
    const tones = readTones(name, args, 'option_tones')
    if (!tones.ok) return tones
    const renames = readOptionRenames(name, args)
    if (!renames.ok) return renames
    body.options = options.value
    if (tones.value) body.optionTones = tones.value
    if (renames.value?.length) body.optionRenames = renames.value
  } else if (op.value === 'set_column_lines') {
    const lines = compileColumnLines(name, args)
    if (!lines.ok) return lines
    return columnLinesAnswer(await deps.bgosPatch(fieldPath, lines.body), lines.body)
  } else if (op.value === 'move_field') {
    const position = readInt(name, args, 'position', 0, 200, true)
    if (!position.ok) return position
    body.position = position.value
  }

  return { ok: true, data: await deps.bgosPatch(fieldPath, body) }
}

/**
 * The four table lifecycle ops (multi-table boards), folded under update_schema.
 * `add_table` names no existing table; the others resolve `table` server-side
 * (a table id, or a name that fails closed with the tables that DO exist).
 *
 * The per-op required arguments are already enforced by SCHEMA_OP_ARGS in
 * updateSchema, so a missing name or table is caught there before this runs.
 */
async function updateTables(
  name: string,
  args: Record<string, unknown>,
  deps: BoardsToolDeps,
  boardSeg: string,
  op: string,
): Promise<{ ok: true; data: unknown } | Fail> {
  // add_table creates a table; `label` carries its name. No table segment.
  if (op === 'add_table') {
    const label = readString(name, args, 'label', true)
    if (!label.ok) return label
    const path = boardPath(deps, boardSeg, '/tables')
    return { ok: true, data: await deps.bgosPost(path, { name: label.value }) }
  }

  const table = readTablePathSeg(name, args)
  if (!table.ok) return table
  const tablePath = boardPath(
    deps,
    boardSeg,
    `/tables/${encodeURIComponent(table.value)}`,
  )

  if (op === 'delete_table') {
    if (!deps.bgosDelete) {
      return fail(`${name} cannot delete a table on this connection.`)
    }
    return { ok: true, data: await deps.bgosDelete(tablePath) }
  }

  if (op === 'rename_table') {
    const label = readString(name, args, 'label', true)
    if (!label.ok) return label
    return { ok: true, data: await deps.bgosPatch(tablePath, { name: label.value }) }
  }

  // move_table
  const position = readInt(name, args, 'position', 0, 1000, true)
  if (!position.ok) return position
  return { ok: true, data: await deps.bgosPatch(tablePath, { position: position.value }) }
}

async function attach(
  name: string,
  args: Record<string, unknown>,
  deps: BoardsToolDeps,
  boardSeg: string,
): Promise<{ ok: true; data: unknown } | Fail> {
  const rowKey = readRowKey(name, args)
  if (!rowKey.ok) return rowKey
  const fieldKeyRaw = readString(name, args, 'field_key', false)
  if (!fieldKeyRaw.ok) return fieldKeyRaw
  if (fieldKeyRaw.value && !SAFE_TOKEN.test(fieldKeyRaw.value)) {
    return fail(
      `${name} "field_key" must be the attachment field key as ` +
        'boards_describe prints it.',
    )
  }

  const file = await resolveAttachment(name, args, deps.maxAttachBytes ?? PAIRED_AGENT_UPLOAD_MAX_BYTES)
  if (!file.ok) return file

  const attachPath = boardPath(
    deps,
    boardSeg,
    `/rows/${encodeURIComponent(rowKey.value)}/attachments`,
  )
  const meta: Record<string, unknown> = {
    name: file.name,
    mime: file.mime,
    size: file.size,
  }
  if (fieldKeyRaw.value) meta.field_key = fieldKeyRaw.value

  // Small files ride inline. Bigger ones take the presigned route so the
  // bytes never pass through the API process.
  if (file.base64 !== null) {
    meta.content_base64 = file.base64
    return { ok: true, data: await deps.bgosPost(attachPath, meta) }
  }

  const created = (await deps.bgosPost(attachPath, meta)) as {
    attachmentId?: string
    uploadUrl?: string
    upload?: unknown
  } | null
  const attachmentId = created?.attachmentId
  const completePath = (id: string) =>
    boardPath(deps, boardSeg, `/attachments/${encodeURIComponent(id)}/complete`)

  // Over 25 MB the server answers a direct upload session: the parts go
  // straight to storage from disk, the session is completed, then the row.
  if (attachmentId && created?.upload !== undefined && created.upload !== null) {
    const uploads: DirectUploadDeps = deps.uploads ?? {
      post: deps.bgosPost,
      ...(deps.bgosDelete ? { del: deps.bgosDelete } : {}),
    }
    const session = readUploadSession(created.upload, file.size)
    if (typeof session === 'string') {
      const id = (created.upload as { sessionId?: unknown }).sessionId
      if (typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)) await cancelSession(id, uploads)
      return fail(`${name} refused to upload "${file.name}": ${session}. Nothing was sent.`)
    }
    try {
      await sendAndComplete(session, file.source, uploads)
    } catch (err) {
      return fail(
        `${name} could not upload "${file.name}": ${uploadErrorText(err)}. ` +
          'The upload was cancelled; try again.',
      )
    }
    return { ok: true, data: await deps.bgosPost(completePath(attachmentId), {}) }
  }

  const uploadUrl = created?.uploadUrl
  if (!uploadUrl || !attachmentId) {
    return fail(
      `${name} did not get an upload url back for "${file.name}". ` +
        'Retry, or attach a file under 1 MB.',
    )
  }
  // The file bytes are about to leave this machine to whatever host that url
  // names. Only over TLS, and only over a scheme that is actually an upload:
  // a plaintext or file: url would leak the owner's data or read local disk.
  let parsedUpload: URL
  try {
    parsedUpload = new URL(uploadUrl)
  } catch {
    return fail(`${name} got an upload url it cannot parse. Nothing was sent.`)
  }
  if (parsedUpload.protocol !== 'https:') {
    return fail(
      `${name} refused to upload "${file.name}": the upload url is ` +
        `${parsedUpload.protocol}//, and file bytes only travel over https. ` +
        'Nothing was sent.',
    )
  }
  // One signed PUT is read whole, which the server answers only at or under
  // its 25 MB default; never read a larger file in for it.
  if (file.size > SINGLE_PUT_MAX_BYTES) {
    return fail(
      `${name} did not get an upload session for "${file.name}" ` +
        `(${Math.ceil(file.size / 1024 / 1024)} MB). Nothing was sent.`,
    )
  }
  const put = deps.putBytes ?? defaultPutBytes
  await put(uploadUrl, await file.source.read(0, file.size), file.mime)
  return { ok: true, data: await deps.bgosPost(completePath(attachmentId), {}) }
}

// ── boards_download (HOAI board rows 01a14840-19e0, 01a14840-27c2) ───────────
//
// Before this tool an agent granted a board read every file's name and id
// from boards_get_row and had no way to fetch one: the agent route that mints
// the link (GET .../attachments/:id/url) answered every grant, and no tool
// called it. The route decides who may have the file (the same tier as
// boards_get_row, and the same verbatim denial), so this side only has to
// keep three promises: the signed link is a credential (https, no BGOS
// header, no redirect, never echoed), what arrives is exactly the file
// (its recorded size, or nothing is kept), and the owner's file name never
// picks a folder (saveName, then `<downloadDir>/<attachment id>/<name>`).

/**
 * The folder a turn's board files are saved under. The owner's own turns use
 * `owner`; each person the agent is shared with gets `person-<16 hex of the
 * sha256 of their user id>`, so a file fetched from one person's board never
 * lands beside another's. The comparison is the one server.ts uses to decide
 * whether a call carries X-BGOS-Acting-User, so the folder always names the
 * principal the server answered for. The id never becomes a path segment.
 *
 * THIS ORGANISES, IT DOES NOT ISOLATE, until person lanes: today every turn
 * on a shared agent runs in one session in one folder, and Read or a shell
 * reaches any of these folders. That is why copies expire
 * (BOARD_FILE_KEEP_MS). Under lanes each person's daemon runs in that
 * person's own folder (LAUNCH_CWD), and the folder becomes the boundary.
 */
export function boardFilesFolder(
  root: string,
  actingUserId: string,
  ownerUserId: string,
): string {
  if (actingUserId === ownerUserId) return join(root, 'owner')
  const digest = createHash('sha256')
    .update(String(actingUserId), 'utf8')
    .digest('hex')
    .slice(0, 16)
  return join(root, `person-${digest}`)
}

interface DownloadResponse {
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  body: ReadableStream<Uint8Array> | null
  arrayBuffer?: () => Promise<ArrayBuffer>
}

type DownloadFetch = (
  url: string,
  init: {
    method: 'GET'
    redirect: 'error'
    headers: Record<string, string>
    signal?: AbortSignal
  },
) => Promise<DownloadResponse>

/**
 * The default fetch behind boards_download. A presigned link carries its own
 * authorization, so it is sent NO header of this daemon's (the pairing token
 * must never reach the storage host), follows no redirect (a 3xx is not the
 * file), and is read at most `maxBytes`: a declared length over it is refused
 * before the body is read, a body that runs past it is cut off. Errors name
 * the status, never the link, which is a credential until it expires.
 */
export function createBoardsDownloader(
  opts: { fetchImpl?: DownloadFetch; timeoutMs?: number; log?: (msg: string) => void } = {},
): (url: string, maxBytes: number) => Promise<{ bytes: Uint8Array }> {
  return (url, maxBytes) =>
    boundedFetch<{ bytes: Uint8Array }, DownloadResponse>(
      {
        url,
        init: { method: 'GET', redirect: 'error', headers: {} } as RequestInit,
        timeoutMs: opts.timeoutMs ?? UPLOAD_DEADLINE_MS,
        // Never the url: it is a signed link.
        label: `GET board attachment (up to ${maxBytes} bytes)`,
      },
      async (response) => {
        if (!response.ok) {
          throw new Error(`the storage server answered ${response.status}`)
        }
        const tooLarge = () =>
          new Error(`the file is larger than the ${maxBytes} bytes the board recorded`)
        const declared = Number(response.headers.get('content-length') ?? '')
        if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge()
        if (!response.body) {
          const whole = new Uint8Array(await (response.arrayBuffer?.() ?? Promise.resolve(new ArrayBuffer(0))))
          if (whole.byteLength > maxBytes) throw tooLarge()
          return { bytes: whole }
        }
        const reader = response.body.getReader()
        const chunks: Uint8Array[] = []
        let total = 0
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => {})
            throw tooLarge()
          }
          chunks.push(value)
        }
        const bytes = new Uint8Array(total)
        let at = 0
        for (const chunk of chunks) {
          bytes.set(chunk, at)
          at += chunk.byteLength
        }
        return { bytes }
      },
      { fetchImpl: opts.fetchImpl as never, log: opts.log },
    )
}

/** An error's message with any link in it replaced, so a signed url never reaches the model. */
function withoutLinks(err: unknown, url: string): string {
  const raw = err instanceof Error ? err.message : String(err)
  return (url ? raw.split(url).join('the link') : raw).replace(/https?:\/\/\S+/g, 'the link')
}

/**
 * The name a board file is saved under: saveName (one plain segment, no
 * control, direction or Windows reserved names), then an instruction file
 * name prefixed, then cut to BOARD_FILE_NAME_MAX_BYTES with its extension
 * kept, so a long non-ASCII name cannot make a file undownloadable.
 */
export function boardFileSaveName(raw: string): string {
  let name = saveName(raw)
  // Compared folded: a look-alike (the long s of `agent\u017f.md`) is the
  // same name to a case-insensitive file system.
  if (INSTRUCTION_FILE_NAME.test(name.normalize('NFKC').toLowerCase())) name = `board-file-${name}`
  if (Buffer.byteLength(name, 'utf8') <= BOARD_FILE_NAME_MAX_BYTES) return name
  const ext = /\.[A-Za-z0-9]{1,15}$/.exec(name)?.[0] ?? ''
  const chars = Array.from(name.slice(0, name.length - ext.length))
  while (chars.length > 1 && Buffer.byteLength(`${chars.join('')}\u2026${ext}`, 'utf8') > BOARD_FILE_NAME_MAX_BYTES) {
    chars.pop()
  }
  return `${chars.join('')}\u2026${ext}`
}

/** A folder this tool writes through must be a real folder, never a link to somewhere else. */
async function refuseLinkedFolder(path: string): Promise<void> {
  let info
  try {
    info = await lstat(path)
  } catch {
    return // not there yet: mkdir creates it as a real folder
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('the folder for board files is a link or not a folder, so nothing was written')
  }
}

/** A person folder this tool creates (boardFilesFolder): nothing else under the base is ever touched. */
const PERSON_FOLDER = /^(owner|person-[0-9a-f]{16})$/

/** A folder's entries, or none when it is missing, unreadable, or a link (never read through one). */
async function entriesOf(dir: string) {
  try {
    const info = await lstat(dir)
    if (info.isSymbolicLink() || !info.isDirectory()) return []
    return await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

/**
 * Deletes one person's saved board files older than BOARD_FILE_KEEP_MS
 * (`<personDir>/<attachment id>/<file>`), leftover partial writes included,
 * and the attachment folders they leave empty. Descends only into folders
 * named by a full attachment id, never follows a link (a link found there is
 * removed itself, whatever it points at is left alone). Best effort; answers
 * how many entries it removed.
 */
export async function sweepBoardFilesOf(
  personDir: string,
  now: number = Date.now(),
  keepMs: number = BOARD_FILE_KEEP_MS,
): Promise<number> {
  let removed = 0
  for (const folder of await entriesOf(personDir)) {
    if (!ATTACHMENT_ID.test(folder.name)) continue
    const folderPath = join(personDir, folder.name)
    if (!folder.isDirectory()) {
      if (folder.isSymbolicLink()) {
        await rm(folderPath, { force: true }).catch(() => {})
        removed++
      }
      continue
    }
    for (const entry of await entriesOf(folderPath)) {
      const path = join(folderPath, entry.name)
      try {
        const info = await lstat(path)
        if (info.isSymbolicLink() || (!info.isDirectory() && now - info.mtimeMs > keepMs)) {
          await rm(path, { force: true })
          removed++
        }
      } catch {
        /* gone already */
      }
    }
    await rmdir(folderPath).catch(() => {}) // only when empty
  }
  return removed
}

/**
 * The same sweep over every person folder under the board files base
 * (`<base>/<owner | person-hex>/...`), for the daemon's timer. Only folders
 * named the way boardFilesFolder names them are entered.
 */
export async function sweepBoardFiles(
  base: string,
  now: number = Date.now(),
  keepMs: number = BOARD_FILE_KEEP_MS,
): Promise<number> {
  let removed = 0
  for (const person of await entriesOf(base)) {
    if (!PERSON_FOLDER.test(person.name) || !person.isDirectory()) continue
    removed += await sweepBoardFilesOf(join(base, person.name), now, keepMs)
  }
  return removed
}

/** Writes the file beside nothing else of its own: a private folder per attachment id, then an atomic rename. */
async function saveBoardFile(
  root: string,
  attachmentId: string,
  fileName: string,
  bytes: Uint8Array,
): Promise<string> {
  // The three folders this tool owns (<person>, board-files, .hoai) and the
  // attachment's own folder must be real folders: a link planted at any of
  // them would carry the write, and the chmod, somewhere else.
  for (const own of [dirname(dirname(root)), dirname(root), root]) await refuseLinkedFolder(own)
  const folder = join(root, attachmentId)
  await refuseLinkedFolder(folder)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  if ((await realpath(folder)) !== join(await realpath(root), attachmentId)) {
    throw new Error('the folder for this file resolved somewhere else, so nothing was written')
  }
  // mkdir's mode only applies to folders it creates: tighten one that exists.
  if (process.platform !== 'win32') await chmod(folder, 0o700)
  const target = join(folder, fileName)
  const part = join(folder, `.${randomUUID()}.part`)
  try {
    await writeFile(part, bytes, { mode: 0o600 })
    await rename(part, target)
  } catch (err) {
    await rm(part, { force: true }).catch(() => {})
    throw err
  }
  return target
}

async function download(
  name: string,
  args: Record<string, unknown>,
  deps: BoardsToolDeps,
  boardSeg: string,
  fmt: 'markdown' | 'json',
): Promise<{ ok: true; data: unknown } | Fail> {
  const idRaw = readString(name, args, 'attachment_id', true)
  if (!idRaw.ok) return idRaw
  // Lower case: the folder is named by the id, and a case-insensitive disk
  // would otherwise answer the same folder under two spellings.
  const attachmentId = String(idRaw.value).trim().toLowerCase()
  if (!ATTACHMENT_ID.test(attachmentId)) {
    return fail(
      `${name} "attachment_id" must be the file's full id (a uuid) exactly ` +
        'as the Files line of boards_get_row prints it. Files have no short key.',
    )
  }
  if (!deps.downloadDir) {
    return fail(
      `${name} has no folder to save files into on this connection, so ` +
        'nothing was fetched.',
    )
  }

  // The server decides who may have the file. A refusal throws here and
  // reaches the model verbatim through handleBoardsTool.
  const minted = (await deps.bgosGet(
    boardPath(deps, boardSeg, `/attachments/${encodeURIComponent(attachmentId)}/url`),
  )) as { url?: unknown; name?: unknown; mime?: unknown; size?: unknown } | null

  const url = typeof minted?.url === 'string' ? minted.url : ''
  let parsed: URL | null = null
  try {
    parsed = new URL(url)
  } catch {
    parsed = null
  }
  if (!parsed || parsed.protocol !== 'https:') {
    return fail(
      `${name} refused to fetch that file: the download link is not https, ` +
        'and file bytes only travel over https. Nothing was saved.',
    )
  }

  const shownName = typeof minted?.name === 'string' && minted.name.trim() !== ''
    ? minted.name
    : `attachment-${attachmentId}`
  const fileName = boardFileSaveName(shownName)
  const size = typeof minted?.size === 'number' && Number.isSafeInteger(minted.size) && minted.size >= 0
    ? minted.size
    : null
  if (size !== null && size > MAX_DOWNLOAD_BYTES) {
    return fail(
      `${name} refused "${fileName}": it is ${size} bytes, over the ` +
        `${MAX_DOWNLOAD_BYTES} bytes this tool fetches. Nothing was saved.`,
    )
  }

  const get = deps.getBytes ?? createBoardsDownloader()
  let bytes: Uint8Array
  try {
    bytes = (await get(url, size ?? MAX_DOWNLOAD_BYTES)).bytes
  } catch (err) {
    return fail(
      `${name} could not fetch "${fileName}": ${withoutLinks(err, url)}. ` +
        'Nothing was saved; call it again for a fresh link.',
    )
  }
  if (size !== null && bytes.byteLength !== size) {
    return fail(
      `${name} got ${bytes.byteLength} bytes for "${fileName}" where the ` +
        `board records ${size}, so the file did not arrive whole. Nothing was saved.`,
    )
  }

  // The uploader's type is printed to the model, so only a plain type/subtype
  // is; anything else is guessed from the saved name.
  const sentMime = typeof minted?.mime === 'string' ? minted.mime.trim() : ''
  const mime = MIME_TYPE.test(sentMime)
    ? sentMime
    : guessOutboundMime('', fileName, null) || 'application/octet-stream'
  // This person's expired copies go first; the daemon's timer sweeps the rest.
  await sweepBoardFilesOf(deps.downloadDir).catch(() => 0)
  const path = await saveBoardFile(deps.downloadDir, attachmentId, fileName, bytes)

  const note =
    'This copy is deleted after an hour, and until then any turn on this ' +
    'machine can read it, so never open or show it while answering anyone ' +
    'but the person you fetched it for.'
  if (fmt === 'json') {
    return {
      ok: true,
      data: { attachmentId, name: fileName, mime, size: bytes.byteLength, path, note },
    }
  }
  return {
    ok: true,
    data: {
      markdown:
        `Saved "${fileName}" (${bytes.byteLength} bytes, ${mime}) to ${path}. ` +
        `Open it from there with your Read tool. ${note}`,
    },
  }
}
