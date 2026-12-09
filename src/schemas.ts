import { z } from 'zod'

export const createHomeBody = z.object({ ownerName: z.string().trim().min(1).max(40).default('Dueño') })
export const putStateBody = z.object({
  /** el estado de la app; se guarda tal cual (máx. ~256 KB por el límite del body) */
  state: z.record(z.string(), z.unknown()),
  /** versión sobre la que se hizo el cambio; si no coincide se devuelve 409 */
  baseVersion: z.number().int().nonnegative().optional(),
})
export const inviteBody = z.object({
  name: z.string().trim().max(40).default(''),
  role: z.enum(['control', 'view']).default('control'),
})
export const acceptBody = z.object({ name: z.string().trim().max(40).default('') })
export const roleBody = z.object({ role: z.enum(['control', 'view']) })

/** Mensajes que manda la app por WebSocket */
export const clientMsg = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ping') }),
  z.object({ type: z.literal('command'), roomId: z.string().max(64), command: z.record(z.string(), z.unknown()) }),
])

/** Mensajes que manda el ESP32 */
export const deviceMsg = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ping') }),
  z.object({
    type: z.literal('reading'),
    roomId: z.string().max(64),
    temp: z.number().min(-30).max(70),
    hum: z.number().min(0).max(100).optional(),
    power: z.boolean().optional(),
  }),
  z.object({ type: z.literal('ack'), id: z.string().max(64) }),
])
