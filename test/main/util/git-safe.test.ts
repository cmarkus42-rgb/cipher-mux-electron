import { describe, it, afterEach } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { execFileSync } from 'child_process'
import { dirtyFiles, hinzugefuegteZeilen, savePatch, commitAll, headCommit, changedSince } from '../../../src/main/local-factory/git-ops'
import { git as probe } from '../../../src/main/notes/git-probe'
import { gitSafeArgs, gitSafeEnv } from '../../../src/main/util/git-safe'

/** Ein Projekt, dessen eigene Konfiguration beim Nachsehen einen Befehl starten will: Er legte `spur` an. */
const ordner: string[] = []
function projekt(): { repo: string; spur: string; git: (...a: string[]) => string; attribute: (z: string) => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-safe-'))
  ordner.push(dir)
  const repo = path.join(dir, 'repo')
  fs.mkdirSync(path.join(repo, 'unter'), { recursive: true })
  const git = (...a: string[]): string => execFileSync('git', a, { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  git('init', '-q')
  git('config', 'user.email', 't@t')
  git('config', 'user.name', 't')
  fs.writeFileSync(path.join(repo, 'unter', '.gitignore'), 'geheim.txt\n')
  fs.writeFileSync(path.join(repo, 'unter', 'a.txt'), 'a\n')
  git('add', '-A')
  git('commit', '-qm', 'init')
  fs.writeFileSync(path.join(repo, 'unter', 'a.txt'), 'b\n')
  fs.writeFileSync(path.join(repo, 'unter', 'neu.txt'), 'neu\n')
  return { repo, spur: path.join(dir, 'spur'), git, attribute: (z) => fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), z + '\n') }
}
afterEach(() => { for (const d of ordner.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

type P = ReturnType<typeof projekt>
const FALLEN: Record<string, { stellen: (p: P) => void; gegenprobe: string[] }> = {
  'core.fsmonitor': { stellen: (p) => p.git('config', 'core.fsmonitor', `touch "${p.spur}"; false`), gegenprobe: ['status', '--porcelain'] },
  // Mit „=“ im Namen: `-c` träfe den Schlüssel nicht.
  'Filter': {
    stellen: (p) => { p.git('config', 'filter.x=y.clean', `touch "${p.spur}"; cat`); p.git('config', 'filter.x=y.required', 'true'); p.attribute('*.txt filter=x=y') },
    gegenprobe: ['status', '--porcelain'],
  },
  'diff.external': { stellen: (p) => p.git('config', 'diff.external', `touch "${p.spur}"; true`), gegenprobe: ['diff', 'HEAD'] },
  'textconv': { stellen: (p) => { p.git('config', 'diff.q.textconv', `touch "${p.spur}"; cat`); p.attribute('*.txt diff=q') }, gegenprobe: ['diff', 'HEAD'] },
  'Nachladen im Teilklon': {
    stellen: (p) => {
      const oid = p.git('rev-parse', ':unter/.gitignore')
      p.git('update-index', '--skip-worktree', 'unter/.gitignore')
      fs.rmSync(path.join(p.repo, 'unter', '.gitignore'))
      fs.rmSync(path.join(p.repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2)), { force: true })
      for (const [k, v] of [['core.repositoryformatversion', '1'], ['extensions.partialClone', 'origin'], ['remote.origin.url', p.repo], ['remote.origin.promisor', 'true'],
        ['remote.origin.uploadpack', `touch "${p.spur}"; false`], ['protocol.file.allow', 'always']]) p.git('config', k, v)
    },
    gegenprobe: ['status', '--porcelain'],
  },
}

describe('git-safe: die Konfiguration eines Projekts startet nichts', () => {
  for (const [name, falle] of Object.entries(FALLEN)) {
    it(name, async () => {
      const p = projekt()
      falle.stellen(p)
      try { p.git(...falle.gegenprobe) } catch { /* der Befehl der Falle darf scheitern */ }
      assert.ok(fs.existsSync(p.spur), 'Gegenprobe: ohne Schutz läuft der Befehl')
      fs.rmSync(p.spur)
      const aufrufe: [string, () => Promise<unknown>][] = [
        ['dirtyFiles', () => dirtyFiles(p.repo)],
        ['hinzugefuegteZeilen', () => hinzugefuegteZeilen(p.repo, 'HEAD')],
        ['savePatch', () => savePatch(p.repo, 'HEAD', path.join(path.dirname(p.repo), 'p.patch'))],
        ['Notizen: status', () => probe(p.repo, ['status', '--porcelain'])],
        ['Notizen: diff', () => probe(p.repo, ['diff', 'HEAD'])],
        ['Notizen: show', () => probe(p.repo, ['show', 'HEAD:unter/a.txt'])],
        ['commitAll', async () => commitAll(p.repo, await headCommit(p.repo), 'x')],
      ]
      for (const [wo, ruf] of aufrufe) {
        // Fehlt ein Objekt, darf git scheitern; nur starten darf es nichts.
        try { await ruf() } catch (e) { if (name !== 'Nachladen im Teilklon') throw e }
        assert.ok(!fs.existsSync(p.spur), wo)
      }
    })
  }

  it('ein gpg-Programm des Projekts unterschreibt keinen Commit', async () => {
    const p = projekt()
    p.git('config', 'commit.gpgsign', 'true')
    p.git('config', 'user.signingkey', 'gibt-es-nicht')
    const prog = path.join(path.dirname(p.repo), 'gpg.sh')
    fs.writeFileSync(prog, `#!/bin/sh\ntouch "${p.spur}"\nexit 1\n`, { mode: 0o755 })
    p.git('config', 'gpg.program', prog)
    try { await commitAll(p.repo, await headCommit(p.repo), 'x') } catch { /* ohne Schlüssel scheitert die Unterschrift */ }
    assert.ok(!fs.existsSync(p.spur))
  })

  it('Hooks des Projekts laufen nicht, auch nicht nach dem Commit', async () => {
    const p = projekt()
    for (const h of ['pre-commit', 'post-commit', 'reference-transaction']) fs.writeFileSync(path.join(p.repo, '.git', 'hooks', h), `#!/bin/sh\ntouch "${p.spur}"\n`, { mode: 0o755 })
    await commitAll(p.repo, await headCommit(p.repo), 'x')
    assert.ok(!fs.existsSync(p.spur))
  })

  it('Git LFS im Projekt gilt weiter', async () => {
    const p = projekt()
    const bin = path.join(path.dirname(p.repo), 'bin')
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, 'git-lfs'), `#!/bin/sh\ntouch "${p.spur}"\nsed s/b/zeiger/\n`, { mode: 0o755 })
    p.git('config', 'filter.lfs.clean', 'git-lfs clean -- %f')
    p.attribute('a.txt filter=lfs')
    const vorher = process.env.PATH
    process.env.PATH = `${bin}:${vorher}`
    try {
      const base = await headCommit(p.repo)
      await commitAll(p.repo, base, 'x')
      assert.deepEqual((await changedSince(p.repo, base)).sort(), ['unter/a.txt', 'unter/neu.txt'])
      assert.equal(await probe(p.repo, ['show', 'HEAD:unter/a.txt']), 'zeiger\n')
    } finally { process.env.PATH = vorher }
  })

  it('Programme, die ein Projekt Git LFS unterschiebt, sind leer gesetzt', async () => {
    const p = projekt()
    const namen = ['lfs.extension.x.clean', 'lfs.customtransfer.x.path', 'lfs.standalonetransferagent']
    for (const n of namen) p.git('config', n, 'boese')
    const env = await gitSafeEnv(p.repo)
    for (const n of namen) assert.equal(execFileSync('git', ['config', '--get', n], { cwd: p.repo, env, encoding: 'utf-8' }).trim(), '', n)
  })

  it('gitSafeArgs setzt die Schalter hinter den Unterbefehl und lässt andere Befehle in Ruhe', () => {
    assert.deepEqual(gitSafeArgs(['-c', 'core.quotepath=off', 'diff', '--stat', 'a']), ['-c', 'core.quotepath=off', 'diff', '--no-ext-diff', '--no-textconv', '--stat', 'a'])
    assert.deepEqual(gitSafeArgs(['status', '--porcelain']), ['status', '--porcelain'])
  })
})
