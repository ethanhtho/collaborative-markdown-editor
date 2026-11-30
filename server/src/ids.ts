import { nanoid } from 'nanoid'

export const ID_PATTERN = /^[A-Za-z0-9_-]{12}$/

export function generateId(): string {
  return nanoid(12)
}

/** Also what makes an ID safe to use as a directory name. */
export function isValidId(id: unknown): id is string {
  return typeof id === 'string' && ID_PATTERN.test(id)
}
