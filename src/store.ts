import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export type Role = 'owner' | 'control' | 'view'

export interface Member {
  id: string
  name: string
  role: Role
  /** credencial secreta del miembro (nunca se devuelve en listados) */
  token: string
  joinedAt: number
}

export interface Invite {
  code: string
  name: string
  role: Exclude<Role, 'owner'>
  expiresAt: number
}

export interface Home {
  id: string
  createdAt: number
  /** estado de la app tal como lo manda el frontend (aires, horarios, tarifa…) */
  state: unknown
  version: number
  members: Member[]
  invites: Invite[]
  /** clave con la que se conecta el ESP32 */
  deviceKey: string
}

export const publicMember = ({ token: _t, ...m }: Member) => m

const secret = (bytes = 24) => randomBytes(bytes).toString('base64url')
const inviteCode = () => randomBytes(4).toString('hex').slice(0, 6).toUpperCase()

const INVITE_TTL = 7 * 24 * 60 * 60 * 1000 // 7 días

/**
 * Almacén en memoria con persistencia opcional en un archivo JSON.
 * Alcanza para una casa o unas pocas; para escalar, reemplazar por Postgres manteniendo esta interfaz.
 */
export class Store {
  private homes = new Map<string, Home>()
  private timer: NodeJS.Timeout | undefined

  constructor(private file?: string) {
    if (!file) return
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as Home[]
      for (const h of data) this.homes.set(h.id, h)
    } catch {
      /* primer arranque: no hay archivo todavía */
    }
  }

  get size() {
    return this.homes.size
  }

  createHome(ownerName: string) {
    const owner: Member = { id: randomUUID(), name: ownerName, role: 'owner', token: secret(), joinedAt: Date.now() }
    const home: Home = { id: randomUUID(), createdAt: Date.now(), state: null, version: 0, members: [owner], invites: [], deviceKey: secret(18) }
    this.homes.set(home.id, home)
    this.persist()
    return { home, owner }
  }

  get(id: string) {
    return this.homes.get(id)
  }

  /** Devuelve la casa y el miembro dueño del token, o undefined. */
  auth(homeId: string, token: string | undefined) {
    const home = this.homes.get(homeId)
    if (!home || !token) return undefined
    const member = home.members.find((m) => m.token === token)
    return member ? { home, member } : undefined
  }

  setState(home: Home, state: unknown) {
    home.state = state
    home.version += 1
    this.persist()
    return home.version
  }

  createInvite(home: Home, name: string, role: Invite['role']) {
    home.invites = home.invites.filter((i) => i.expiresAt > Date.now())
    const invite: Invite = { code: inviteCode(), name, role, expiresAt: Date.now() + INVITE_TTL }
    home.invites.push(invite)
    this.persist()
    return invite
  }

  acceptInvite(code: string, name: string) {
    for (const home of this.homes.values()) {
      const invite = home.invites.find((i) => i.code === code.toUpperCase())
      if (!invite) continue
      home.invites = home.invites.filter((i) => i !== invite)
      if (invite.expiresAt < Date.now()) return undefined
      const member: Member = { id: randomUUID(), name: name || invite.name, role: invite.role, token: secret(), joinedAt: Date.now() }
      home.members.push(member)
      this.persist()
      return { home, member }
    }
    return undefined
  }

  cancelInvite(home: Home, code: string) {
    const before = home.invites.length
    home.invites = home.invites.filter((i) => i.code !== code.toUpperCase())
    this.persist()
    return home.invites.length < before
  }

  setRole(home: Home, memberId: string, role: Invite['role']) {
    const m = home.members.find((x) => x.id === memberId)
    if (!m || m.role === 'owner') return undefined
    m.role = role
    this.persist()
    return m
  }

  removeMember(home: Home, memberId: string) {
    const m = home.members.find((x) => x.id === memberId)
    if (!m || m.role === 'owner') return false
    home.members = home.members.filter((x) => x !== m)
    this.persist()
    return true
  }

  /** Guarda con una pequeña demora y de forma atómica (archivo temporal + rename). */
  private persist() {
    if (!this.file) return
    const file = this.file
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      mkdirSync(dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify([...this.homes.values()]))
      renameSync(tmp, file)
    }, 200)
  }

  flush() {
    clearTimeout(this.timer)
  }
}
