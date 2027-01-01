/**
 * A question about one mission: the number an agent names (mission_id) goes out
 * on the row it posts, and the server then shows that question on the owner's
 * open task. A row that names none is what it was.
 */

/** mission_id on ask_user_input, reply and propose_plan. */
export const JOB_MISSION_FIELD = {
  type: 'integer',
  description: 'The mission this is about, when the feed gave you its number. Your owner then finds the question on that task.',
}

/** A mission number as the server reads one, or null. */
export function askedMission(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

/**
 * The row's eventMeta, to spread into a body. The title is always the same
 * word: the server refuses some titles, and a mission's own could be one.
 */
export function jobQuestionMeta(missionId: number | null | undefined) {
  return missionId ? { eventMeta: { source: 'job-question', title: 'Question', payload: { missionId } } } : {}
}

type Turn = { turnId?: string; cliTurn?: string | null; missionId?: number } | null | undefined

/** The missions each of the latest turns named, for an approval card, which has no field of its own to name one. */
export class TurnMissions {
  turns = new Map<string, Set<number>>()

  note(turn: Turn, missionId: number): void {
    const key = turn?.cliTurn ?? turn?.turnId
    if (!key) return
    const named = this.turns.get(key) ?? new Set<number>()
    named.add(missionId)
    this.turns.delete(key)
    this.turns.set(key, named)
    while (this.turns.size > 8) this.turns.delete(this.turns.keys().next().value!)
  }

  /** The one mission this turn works on: the one its wake names and its calls named, or undefined for none or more. */
  single(turn: Turn): number | undefined {
    if (turn?.missionId) this.note(turn, turn.missionId)
    const named = this.turns.get(turn?.cliTurn ?? turn?.turnId ?? '')
    return named?.size === 1 ? [...named][0] : undefined
  }
}
