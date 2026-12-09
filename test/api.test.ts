import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { buildServer } from '../src/server.js'
import { Store } from '../src/store.js'

let app: FastifyInstance
let base: string

beforeEach(async () => {
  app = await buildServer()
  await app.listen({ port: 0, host: '127.0.0.1' })
  const addr = app.server.address()
  base = typeof addr === 'object' && addr ? `127.0.0.1:${addr.port}` : ''
})
afterEach(() => app.close())

const api = async (method: string, url: string, body?: unknown, token?: string) => {
  const res = await app.inject({ method: method as 'GET', url, payload: body as object, headers: token ? { authorization: `Bearer ${token}` } : {} })
  return { status: res.statusCode, body: res.body ? res.json() : undefined }
}

const createHome = () => api('POST', '/api/homes', { ownerName: 'Luciano' })

/** Abre un WebSocket y junta los mensajes que llegan. */
const openWs = (path: string) =>
  new Promise<{ ws: WebSocket; msgs: any[]; next: (type: string) => Promise<any> }>((resolve, reject) => {
    const ws = new WebSocket(`ws://${base}${path}`)
    const msgs: any[] = []
    const waiters: [string, (m: any) => void][] = []
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw))
      msgs.push(m)
      for (const [i, [t, fn]] of waiters.entries()) if (t === m.type) { waiters.splice(i, 1); fn(m); break }
    })
    const next = (type: string) => {
      const found = msgs.find((m) => m.type === type)
      if (found) { msgs.splice(msgs.indexOf(found), 1); return Promise.resolve(found) }
      return new Promise((r) => waiters.push([type, (m) => { msgs.splice(msgs.indexOf(m), 1); r(m) }]))
    }
    ws.on('open', () => resolve({ ws, msgs, next }))
    ws.on('error', reject)
  })

describe('salud', () => {
  it('responde /health', async () => {
    const r = await api('GET', '/health')
    expect(r.status).toBe(200)
    expect(r.body.ok).toBe(true)
  })
})

describe('casas y estado', () => {
  it('crea una casa con dueño y token', async () => {
    const r = await createHome()
    expect(r.status).toBe(201)
    expect(r.body.home.id).toBeTruthy()
    expect(r.body.member.role).toBe('owner')
    expect(r.body.member.token.length).toBeGreaterThan(20)
    expect(r.body.deviceKey).toBeTruthy()
  })

  it('pide token para leer la casa', async () => {
    const { body } = await createHome()
    expect((await api('GET', `/api/homes/${body.home.id}`)).status).toBe(401)
    expect((await api('GET', `/api/homes/${body.home.id}`, undefined, 'malo')).status).toBe(401)
    const ok = await api('GET', `/api/homes/${body.home.id}`, undefined, body.member.token)
    expect(ok.status).toBe(200)
    expect(ok.body.me.name).toBe('Luciano')
    expect(ok.body.me.token).toBeUndefined()
  })

  it('guarda el estado y sube la versión', async () => {
    const { body } = await createHome()
    const t = body.member.token
    const put = await api('PUT', `/api/homes/${body.home.id}/state`, { state: { rooms: [{ id: 'r1' }] } }, t)
    expect(put.body.version).toBe(1)
    const get = await api('GET', `/api/homes/${body.home.id}`, undefined, t)
    expect(get.body.state.rooms[0].id).toBe('r1')
    expect(get.body.version).toBe(1)
  })

  it('rechaza con 409 si la versión base quedó vieja', async () => {
    const { body } = await createHome()
    const t = body.member.token
    await api('PUT', `/api/homes/${body.home.id}/state`, { state: { a: 1 } }, t)
    const r = await api('PUT', `/api/homes/${body.home.id}/state`, { state: { a: 2 }, baseVersion: 0 }, t)
    expect(r.status).toBe(409)
    expect(r.body.state.a).toBe(1)
  })

  it('valida el cuerpo', async () => {
    const { body } = await createHome()
    const r = await api('PUT', `/api/homes/${body.home.id}/state`, { state: 'no' }, body.member.token)
    expect(r.status).toBe(400)
  })
})

describe('compartir la casa', () => {
  it('invita, acepta, ve la casa y edita', async () => {
    const owner = (await createHome()).body
    const id = owner.home.id
    await api('PUT', `/api/homes/${id}/state`, { state: { tariff: { kwhPrice: 129 } } }, owner.member.token)

    const inv = await api('POST', `/api/homes/${id}/invites`, { name: 'Sofi', role: 'control' }, owner.member.token)
    expect(inv.status).toBe(201)
    expect(inv.body.code).toMatch(/^[0-9A-F]{6}$/)

    const join = await api('POST', `/api/invites/${inv.body.code.toLowerCase()}/accept`, { name: 'Sofi' })
    expect(join.status).toBe(201)
    expect(join.body.home.id).toBe(id)
    expect(join.body.member.role).toBe('control')
    expect(join.body.state.tariff.kwhPrice).toBe(129)

    // el código se usa una sola vez
    expect((await api('POST', `/api/invites/${inv.body.code}/accept`, {})).status).toBe(404)

    // el invitado puede editar
    const put = await api('PUT', `/api/homes/${id}/state`, { state: { tariff: { kwhPrice: 150 } } }, join.body.member.token)
    expect(put.status).toBe(200)
    const seen = await api('GET', `/api/homes/${id}`, undefined, owner.member.token)
    expect(seen.body.state.tariff.kwhPrice).toBe(150)
    expect(seen.body.members.map((m: any) => m.name)).toEqual(['Luciano', 'Sofi'])
  })

  it('"solo ver" no puede editar ni invitar', async () => {
    const owner = (await createHome()).body
    const id = owner.home.id
    const inv = await api('POST', `/api/homes/${id}/invites`, { role: 'view' }, owner.member.token)
    const v = (await api('POST', `/api/invites/${inv.body.code}/accept`, { name: 'Abu' })).body
    expect((await api('GET', `/api/homes/${id}`, undefined, v.member.token)).status).toBe(200)
    expect((await api('PUT', `/api/homes/${id}/state`, { state: {} }, v.member.token)).status).toBe(403)
    expect((await api('POST', `/api/homes/${id}/invites`, {}, v.member.token)).status).toBe(403)
  })

  it('el dueño cambia permisos y saca gente', async () => {
    const owner = (await createHome()).body
    const id = owner.home.id
    const inv = await api('POST', `/api/homes/${id}/invites`, {}, owner.member.token)
    const m = (await api('POST', `/api/invites/${inv.body.code}/accept`, { name: 'Sofi' })).body
    const patched = await api('PATCH', `/api/homes/${id}/members/${m.member.id}`, { role: 'view' }, owner.member.token)
    expect(patched.body.role).toBe('view')
    expect((await api('PATCH', `/api/homes/${id}/members/${owner.member.id}`, { role: 'view' }, owner.member.token)).status).toBe(404)
    expect((await api('DELETE', `/api/homes/${id}/members/${m.member.id}`, undefined, owner.member.token)).status).toBe(204)
    expect((await api('GET', `/api/homes/${id}`, undefined, m.member.token)).status).toBe(401)
  })

  it('el dueño cancela una invitación', async () => {
    const owner = (await createHome()).body
    const id = owner.home.id
    const inv = await api('POST', `/api/homes/${id}/invites`, { name: 'Tío' }, owner.member.token)
    expect((await api('GET', `/api/homes/${id}/members`, undefined, owner.member.token)).body.invites).toHaveLength(1)
    expect((await api('DELETE', `/api/homes/${id}/invites/${inv.body.code}`, undefined, owner.member.token)).status).toBe(204)
    expect((await api('POST', `/api/invites/${inv.body.code}/accept`, {})).status).toBe(404)
  })

  it('una invitación inexistente da 404', async () => {
    expect((await api('POST', '/api/invites/ZZZZZZ/accept', {})).status).toBe(404)
  })
})

describe('tiempo real', () => {
  it('avisa a los demás cuando cambia el estado', async () => {
    const owner = (await createHome()).body
    const id = owner.home.id
    const a = await openWs(`/ws?home=${id}&token=${owner.member.token}`)
    expect((await a.next('hello')).role).toBe('owner')
    await api('PUT', `/api/homes/${id}/state`, { state: { x: 1 } }, owner.member.token)
    const msg = await a.next('state')
    expect(msg.state.x).toBe(1)
    expect(msg.by).toBe(owner.member.id)
    a.ws.close()
  })

  it('desconecta al miembro que sacan de la casa', async () => {
    const owner = (await createHome()).body
    const id = owner.home.id
    const inv = await api('POST', `/api/homes/${id}/invites`, {}, owner.member.token)
    const m = (await api('POST', `/api/invites/${inv.body.code}/accept`, { name: 'Sofi' })).body
    const sofi = await openWs(`/ws?home=${id}&token=${m.member.token}`)
    await sofi.next('hello')
    const closed = new Promise((r) => sofi.ws.on('close', r))
    await api('DELETE', `/api/homes/${id}/members/${m.member.id}`, undefined, owner.member.token)
    expect(await closed).toBe(4401)
  })

  it('rechaza un WebSocket sin token válido', async () => {
    const owner = (await createHome()).body
    const ws = new WebSocket(`ws://${base}/ws?home=${owner.home.id}&token=x`)
    const code = await new Promise((r) => ws.on('close', r))
    expect(code).toBe(4401)
  })

  it('pasa comandos de la app al ESP32 y lecturas del ESP32 a la app', async () => {
    const owner = (await createHome()).body
    const id = owner.home.id
    const app1 = await openWs(`/ws?home=${id}&token=${owner.member.token}`)
    await app1.next('hello')
    const dev = await openWs(`/device?home=${id}&key=${owner.deviceKey}`)
    expect((await app1.next('device')).online).toBe(true)

    app1.ws.send(JSON.stringify({ type: 'command', roomId: 'r1', command: { power: true, target: 23 } }))
    const cmd = await dev.next('command')
    expect(cmd.command.target).toBe(23)
    expect((await app1.next('sent')).delivered).toBe(1)

    dev.ws.send(JSON.stringify({ type: 'reading', roomId: 'r1', temp: 24.5, hum: 51 }))
    expect((await app1.next('reading')).temp).toBe(24.5)

    dev.ws.close()
    expect((await app1.next('device')).online).toBe(false)
    app1.ws.close()
  })
})

describe('persistencia', () => {
  it('guarda en archivo y lo vuelve a leer', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'frio-')), 'homes.json')
    const s1 = new Store(file)
    const { home } = s1.createHome('Lu')
    s1.setState(home, { a: 1 })
    await new Promise((r) => setTimeout(r, 300))
    expect(JSON.parse(readFileSync(file, 'utf8'))[0].id).toBe(home.id)
    const s2 = new Store(file)
    expect(s2.get(home.id)?.state).toEqual({ a: 1 })
  })
})
