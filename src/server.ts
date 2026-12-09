import cors from '@fastify/cors'
import websocket from '@fastify/websocket'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import type { WebSocket } from 'ws'
import { ZodError, type ZodType } from 'zod'
import { acceptBody, clientMsg, createHomeBody, deviceMsg, inviteBody, putStateBody, roleBody } from './schemas.js'
import { publicMember, Store, type Home, type Member } from './store.js'

export interface Options {
  store?: Store
  corsOrigin?: string
  logger?: boolean
}

type Params = { id: string; mid?: string; code?: string }

export async function buildServer({ store = new Store(), corsOrigin = '*', logger = false }: Options = {}) {
  const app = Fastify({ logger, bodyLimit: 256 * 1024, trustProxy: true })

  const origins = corsOrigin === '*' ? true : corsOrigin.split(',').map((o) => o.trim())
  await app.register(cors, { origin: origins, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] })
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } })

  // conexiones en vivo por casa
  const clients = new Map<string, Set<WebSocket>>()
  const devices = new Map<string, Set<WebSocket>>()
  const memberOf = new WeakMap<WebSocket, string>()
  /** Corta las conexiones en vivo de un miembro (cuando lo sacan de la casa). */
  const kick = (homeId: string, memberId: string) => {
    for (const ws of clients.get(homeId) ?? []) if (memberOf.get(ws) === memberId) ws.close(4401, 'Sin acceso')
  }
  const join = (map: Map<string, Set<WebSocket>>, id: string, ws: WebSocket) => {
    if (!map.has(id)) map.set(id, new Set())
    map.get(id)!.add(ws)
    ws.on('close', () => map.get(id)?.delete(ws))
  }
  const send = (map: Map<string, Set<WebSocket>>, id: string, msg: unknown, except?: WebSocket) => {
    const data = JSON.stringify(msg)
    for (const ws of map.get(id) ?? []) if (ws !== except && ws.readyState === ws.OPEN) ws.send(data)
  }

  const parse = <T>(schema: ZodType<T>, data: unknown) => schema.parse(data ?? {})

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'Datos inválidos', issues: err.issues.map((i) => i.message) })
    const status = err.statusCode ?? 500
    if (status >= 500) app.log.error(err)
    return reply.code(status).send({ error: status >= 500 ? 'Error interno' : err.message })
  })

  const bearer = (req: FastifyRequest) => req.headers.authorization?.replace(/^Bearer\s+/i, '')

  /** Verifica el token del miembro y, opcionalmente, el permiso mínimo. */
  const guard = (req: FastifyRequest<{ Params: Params }>, reply: FastifyReply, need: 'view' | 'control' | 'owner' = 'view'): { home: Home; member: Member } | undefined => {
    const auth = store.auth(req.params.id, bearer(req))
    if (!auth) {
      void reply.code(401).send({ error: 'No autorizado' })
      return undefined
    }
    const rank = { view: 0, control: 1, owner: 2 }
    if (rank[auth.member.role] < rank[need]) {
      void reply.code(403).send({ error: 'Tu permiso no alcanza para esto' })
      return undefined
    }
    return auth
  }

  /* ---------------- REST ---------------- */

  app.get('/health', async () => ({ ok: true, uptime: Math.round(process.uptime()), homes: store.size }))

  app.post('/api/homes', async (req, reply) => {
    const { ownerName } = parse(createHomeBody, req.body)
    const { home, owner } = store.createHome(ownerName)
    return reply.code(201).send({ home: { id: home.id }, member: { id: owner.id, role: owner.role, token: owner.token }, deviceKey: home.deviceKey })
  })

  app.get<{ Params: Params }>('/api/homes/:id', async (req, reply) => {
    const a = guard(req, reply)
    if (!a) return
    return { state: a.home.state, version: a.home.version, me: publicMember(a.member), members: a.home.members.map(publicMember) }
  })

  app.put<{ Params: Params }>('/api/homes/:id/state', async (req, reply) => {
    const a = guard(req, reply, 'control')
    if (!a) return
    const body = parse(putStateBody, req.body)
    if (body.baseVersion !== undefined && body.baseVersion !== a.home.version)
      return reply.code(409).send({ error: 'Hay cambios más nuevos', version: a.home.version, state: a.home.state })
    const version = store.setState(a.home, body.state)
    send(clients, a.home.id, { type: 'state', state: body.state, version, by: a.member.id })
    return { version }
  })

  app.get<{ Params: Params }>('/api/homes/:id/members', async (req, reply) => {
    const a = guard(req, reply)
    if (!a) return
    return { members: a.home.members.map(publicMember), invites: a.member.role === 'owner' ? a.home.invites : [] }
  })

  app.post<{ Params: Params }>('/api/homes/:id/invites', async (req, reply) => {
    const a = guard(req, reply, 'owner')
    if (!a) return
    const { name, role } = parse(inviteBody, req.body)
    const invite = store.createInvite(a.home, name, role)
    return reply.code(201).send(invite)
  })

  app.delete<{ Params: Params }>('/api/homes/:id/invites/:code', async (req, reply) => {
    const a = guard(req, reply, 'owner')
    if (!a) return
    if (!store.cancelInvite(a.home, req.params.code ?? '')) return reply.code(404).send({ error: 'Invitación no encontrada' })
    return reply.code(204).send()
  })

  app.post<{ Params: Params }>('/api/invites/:code/accept', async (req, reply) => {
    const { name } = parse(acceptBody, req.body)
    const res = store.acceptInvite(req.params.code ?? '', name)
    if (!res) return reply.code(404).send({ error: 'La invitación no existe o venció' })
    send(clients, res.home.id, { type: 'members', members: res.home.members.map(publicMember) })
    return reply.code(201).send({ home: { id: res.home.id }, member: { id: res.member.id, role: res.member.role, token: res.member.token }, state: res.home.state, version: res.home.version })
  })

  app.patch<{ Params: Params }>('/api/homes/:id/members/:mid', async (req, reply) => {
    const a = guard(req, reply, 'owner')
    if (!a) return
    const { role } = parse(roleBody, req.body)
    const m = store.setRole(a.home, req.params.mid ?? '', role)
    if (!m) return reply.code(404).send({ error: 'Miembro no encontrado' })
    send(clients, a.home.id, { type: 'members', members: a.home.members.map(publicMember) })
    return publicMember(m)
  })

  app.delete<{ Params: Params }>('/api/homes/:id/members/:mid', async (req, reply) => {
    const a = guard(req, reply, 'owner')
    if (!a) return
    if (!store.removeMember(a.home, req.params.mid ?? '')) return reply.code(404).send({ error: 'Miembro no encontrado' })
    kick(a.home.id, req.params.mid ?? '')
    send(clients, a.home.id, { type: 'members', members: a.home.members.map(publicMember) })
    return reply.code(204).send()
  })

  /* ---------------- WebSocket: app ---------------- */
  // ws://…/ws?home=ID&token=TOKEN  → recibe {type:'state'|'members'|'reading'} y manda {type:'command'}
  app.get<{ Querystring: { home?: string; token?: string } }>('/ws', { websocket: true }, (socket, req) => {
    const a = store.auth(req.query.home ?? '', req.query.token)
    if (!a) return socket.close(4401, 'No autorizado')
    join(clients, a.home.id, socket)
    memberOf.set(socket, a.member.id)
    socket.send(JSON.stringify({ type: 'hello', version: a.home.version, role: a.member.role, devices: devices.get(a.home.id)?.size ?? 0 }))
    socket.on('message', (raw) => {
      let msg
      try {
        msg = clientMsg.parse(JSON.parse(String(raw)))
      } catch {
        return socket.send(JSON.stringify({ type: 'error', error: 'Mensaje inválido' }))
      }
      if (msg.type === 'ping') return socket.send(JSON.stringify({ type: 'pong' }))
      if (a.member.role === 'view') return socket.send(JSON.stringify({ type: 'error', error: 'Solo podés ver' }))
      const delivered = devices.get(a.home.id)?.size ?? 0
      send(devices, a.home.id, { type: 'command', roomId: msg.roomId, command: msg.command })
      socket.send(JSON.stringify({ type: 'sent', roomId: msg.roomId, delivered }))
    })
  })

  /* ---------------- WebSocket: ESP32 ---------------- */
  // ws://…/device?home=ID&key=DEVICE_KEY  → recibe {type:'command'} y manda {type:'reading'}
  app.get<{ Querystring: { home?: string; key?: string } }>('/device', { websocket: true }, (socket, req) => {
    const home = store.get(req.query.home ?? '')
    if (!home || home.deviceKey !== req.query.key) return socket.close(4401, 'No autorizado')
    join(devices, home.id, socket)
    send(clients, home.id, { type: 'device', online: true })
    socket.on('close', () => send(clients, home.id, { type: 'device', online: (devices.get(home.id)?.size ?? 0) > 0 }))
    socket.on('message', (raw) => {
      try {
        const msg = deviceMsg.parse(JSON.parse(String(raw)))
        if (msg.type === 'ping') return socket.send(JSON.stringify({ type: 'pong' }))
        send(clients, home.id, msg)
      } catch {
        socket.send(JSON.stringify({ type: 'error', error: 'Mensaje inválido' }))
      }
    })
  })

  app.addHook('onClose', async () => store.flush())
  return app
}
