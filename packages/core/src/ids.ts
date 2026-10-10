import { v7 as uuidV7 } from 'uuid'

export const newUid = (): string => uuidV7()

export function looksLikeUidPrefix(s: string): boolean {
  return /^[0-9a-f-]{4,36}$/i.test(s)
}
