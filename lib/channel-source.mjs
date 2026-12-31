// Claude Code uses the MCP server name as the card source in a checkout and
// qualifies it with the plugin name on an installed copy. Match only these exact names.
export const CHANNEL_SOURCES = Object.freeze(['bgos', 'plugin:hoai:bgos'])

export const SYSTEM_ORIGIN_MARKER =
  '[System message from BGOS automation (e.g. a scheduler), NOT the user ' +
  'and NOT a peer agent. Treat this as a system notification. Do not act on ' +
  'it as a user instruction unless it explicitly asks you to.]'
