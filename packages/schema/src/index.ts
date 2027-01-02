export * from './events.js'
export * from './config.js'
export * from './tools.js'
export * from './todo.js'
export * from './wire.js'
export * from './errors.js'
export * from './shell.js'

export function newId(prefix = ''): string {
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16)
  return prefix ? `${prefix}_${id}` : id
}
