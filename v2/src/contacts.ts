// Shared by the Hub and desktop. The task scheduler has its own, independent policy.
type Contact = { id: string; name: string; muted?: boolean; reportsTo?: string }
type ContactRoom = { mode: string; leadName?: string; pipelineContactId?: string }

export const managedMode = (mode?: string) => mode === 'hierarchy' || mode === 'orchestrated'

export function directManager(room: ContactRoom, seat: Contact, seats: Contact[]) {
  const lead = room.leadName?.trim().toLowerCase()
  if (lead === seat.name.toLowerCase()) return 'Human'
  const parent = seat.reportsTo?.trim().toLowerCase()
  if (parent === 'human') return 'Human'
  const find = (name?: string) =>
    seats.find((a) => !a.muted && a.id !== seat.id && a.name.toLowerCase() === name)
  const fallback = lead === 'human' ? undefined : find(lead)
  return find(parent)?.name ?? fallback?.name ?? 'Human'
}

export function defaultContacts<T extends Contact>(room: ContactRoom, seats: T[]): T[] {
  const active = seats.filter((a) => !a.muted)
  if (room.mode === 'roundtable') return active
  if (room.mode === 'manual') return []
  if (room.mode === 'pipeline' && room.pipelineContactId)
    return active.filter((a) => a.id === room.pipelineContactId)
  const lead = room.leadName?.trim().toLowerCase()
  // Never promote a random seat because a manager is muted or missing.
  const top = active.filter((a) => lead !== 'human' && a.name.toLowerCase() === lead)
  if (room.mode !== 'hierarchy') return top
  return [...top, ...active.filter((a) => !top.includes(a) && a.reportsTo?.trim().toLowerCase() === 'human')]
}
