import { spawnSync } from 'node:child_process'
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { expect, it, onTestFinished } from 'vitest'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const browser = {
  valibot: `import {defineTable, column} from '@stratom/orm/schema'
 import {string, pipe, boolean} from 'valibot'
 export const Rows = defineTable('rows', {id:string(), active:pipe(boolean(),column({name:'is_active'}))}, {primaryKey:'id'})`,
  zod: `import {defineTable, column} from '@stratom/orm/zod'
 import {z} from 'zod'
 const flag = z.codec(z.enum(['y','n']),z.boolean(),{encode:b=>b?'y':'n',decode:s=>s==='y'})
 export const Rows = defineTable('rows', {id:z.string(), active:column(z.boolean(),{name:'is_active',storage:flag})}, {primaryKey:'id'})`,
}

const server = `import {createDatabase} from '@stratom/orm'
import sqlite from 'db0/connectors/node-sqlite'
import {Rows} from './schema.js'

const db = createDatabase({connector:sqlite({name:':memory:'}),schemas:[Rows]})
try {
 await db.migrate().execute()
 await db.insert(Rows).values({id:'a',active:true}).execute()
 const rows: {id:string,active:boolean}[] = await db.from(Rows).execute()
 if (rows.length !== 1 || rows[0].active !== true || rows[0].id !== 'a') throw Error('unexpected row')
} finally {
 await db.close()
}`

async function consumer(provider: keyof typeof browser) {
  const project = await mkdtemp(join(tmpdir(), 'stratom-consumer-'))
  onTestFinished(() => rm(project, { recursive: true, force: true }))
  const modules = join(project, 'node_modules')
  const orm = join(modules, '@stratom', 'orm')
  await mkdir(join(orm, 'node_modules'), { recursive: true })
  await copyFile(join(root, 'package.json'), join(orm, 'package.json'))

  await cp(join(root, 'dist'), join(orm, 'dist'), {
    recursive: true,
    filter: (path) => !path.includes('packageConsumer.'),
  })

  // The Zod app has no direct Valibot dependency. The package still owns one.
  for (const name of ['db0', 'valibot', ...(provider === 'zod' ? ['zod'] : [])]) {
    const directory =
      name === 'valibot' && provider === 'zod' ? join(orm, 'node_modules') : modules

    const installed = await realpath(join(root, 'node_modules', name))
    await symlink(installed, join(directory, name), 'junction')
  }

  await writeFile(join(project, 'package.json'), JSON.stringify({ type: 'module' }))
  await writeFile(join(project, 'schema.ts'), browser[provider])
  await writeFile(join(project, 'server.ts'), server)
  return project
}

function run(project: string, ...args: string[]) {
  const result = spawnSync(process.execPath, args, { cwd: project, encoding: 'utf8' })

  if (result.error) throw result.error

  expect(result.status, result.stdout + result.stderr).toBe(0)
}

it.each(['valibot', 'zod'] as const)(
  'should bundle browser authoring and run SQLite in an isolated %s consumer',
  async (provider) => {
    const project = await consumer(provider)
    const absent = provider === 'valibot' ? 'zod' : 'valibot'
    run(
      project,
      '--input-type=module',
      '--eval',
      `import assert from 'node:assert/strict'
 assert.throws(()=>import.meta.resolve('${absent}'),{code:'ERR_MODULE_NOT_FOUND'})`,
    )

    const output = await build({
      root: project,
      configFile: false,
      logLevel: 'silent',
      plugins: [
        {
          name: 'forbid-node',
          enforce: 'pre',
          resolveId(id) {
            if (isBuiltin(id)) throw new Error('Unexpected Node dependency ' + id)
          },
        },
      ],
      build: {
        write: false,
        lib: { entry: join(project, 'schema.ts'), formats: ['es'] },
      },
    })

    expect(output).toBeDefined()
    const tsc = new URL('./bin/tsc', import.meta.resolve('typescript/package.json'))
    run(
      project,
      fileURLToPath(tsc),
      '--ignoreConfig',
      '--strict',
      '--skipLibCheck',
      '--module',
      'NodeNext',
      '--target',
      'ES2022',
      'server.ts',
    )

    run(project, 'server.js')
  },
)
