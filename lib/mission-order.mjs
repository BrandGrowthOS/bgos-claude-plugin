// Missing ownerOrder means a legacy server. An explicit null means use the slot.
export function missionPlaceFields(row) {
  const { ownerOrder, slot } = row ?? {}
  return {
    ...(ownerOrder === null || (Number.isSafeInteger(ownerOrder) && ownerOrder > 0) ? { ownerOrder } : {}),
    ...(Number.isSafeInteger(slot) && slot > 0 ? { slot } : {}),
  }
}

/**
 * Sort the array after reading the state file. Integer keys in JSON objects
 * would undo this order. Old servers sent slots before they sent ownerOrder.
 * @template {{ownerOrder?: number | null, slot?: number}} T
 * @param {readonly T[]} rows
 * @param {(row: T) => number} id
 * @returns {T[]}
 */
export function inMissionOrder(rows, id) {
  const ordered = rows.some((row) => row.ownerOrder !== undefined)
  const place = (row) => row.ownerOrder ?? row.slot ?? 1
  return [...rows].sort((a, b) => {
    if (!ordered) return id(a) - id(b)
    return place(a) - place(b) || (a.slot ?? 1) - (b.slot ?? 1) || id(a) - id(b)
  })
}
