import { describe, it, afterEach } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { execFileSync } from 'child_process'
import { dirtyFiles, hinzugefuegteZeilen, savePatch, commitAll, headCommit, changedSince } from '../../../src/main/local-factory/git-ops'
import { git as probe } from '../../../src/main/notes/git-probe'
import { gitSafe, gitSafeArgs } from '../../../src/main/util/git-safe'

// Nur die Konfiguration der Projekte zählt: Ein systemweit eingerichtetes Git LFS (wie auf den Rechnern der CI) riefe
// das nachgestellte sonst über ein Protokoll auf, das es nicht spricht, und git wartete ewig.
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = '/dev/null'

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
  // U+2028 im Namen: Für einen Ausdruck mit „.“ endet dort die Zeile.
  'Filter mit Zeilentrenner im Namen': {
    stellen: (p) => { const n = 'y\u2028z'; p.git('config', `filter.${n}.clean`, `touch "${p.spur}"; cat`); p.attribute(`*.txt filter=${n}`) },
    gegenprobe: ['status', '--porcelain'],
  },
  // Seit git 2.54; `core.hooksPath` hält sie nicht auf.
  'Hook in der Konfiguration': {
    stellen: (p) => { p.git('config', 'hook.boese.command', `touch "${p.spur}"`); for (const e of ['post-index-change', 'pre-commit', 'post-commit']) p.git('config', '--add', 'hook.boese.event', e) },
    gegenprobe: ['commit', '--allow-empty', '-qm', 'g'],
  },
  'Einbindung je Zweig': {
    stellen: (p) => {
      fs.writeFileSync(path.join(p.repo, '.git', 'mehr'), `[filter "q"]\n\tclean = "touch '${p.spur}'; cat"\n`)
      p.git('config', `includeIf.onbranch:${p.git('rev-parse', '--abbrev-ref', 'HEAD')}.path`, 'mehr')
      p.attribute('*.txt filter=q')
    },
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

const [gross, klein] = execFileSync('git', ['--version'], { encoding: 'utf-8' }).match(/(\d+)\.(\d+)/)!.slice(1).map(Number)
const KENNT_HOOKS = gross > 2 || (gross === 2 && klein >= 54)

/** Projekt mit einem ausgecheckten Submodul `sub`; gibt den Aufruf git im Submodul zurück. */
function mitSubmodul(p: P): (...a: string[]) => string {
  const quelle = path.join(path.dirname(p.repo), 'quelle')
  const g = (wo: string, ...a: string[]): string => execFileSync('git', ['-C', wo, ...a], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  fs.mkdirSync(quelle)
  g(quelle, 'init', '-q')
  fs.writeFileSync(path.join(quelle, 's.txt'), 's\n')
  g(quelle, 'add', '-A')
  g(quelle, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 's')
  p.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', quelle, 'sub')
  p.git('commit', '-qam', 'sub')
  return (...a) => g(path.join(p.repo, 'sub'), ...a)
}

describe('git-safe: die Konfiguration eines Projekts startet nichts', () => {
  for (const [name, falle] of Object.entries(FALLEN)) {
    it(name, async () => {
      const p = projekt()
      falle.stellen(p)
      if (!(name === 'Hook in der Konfiguration' && !KENNT_HOOKS)) {
        try { p.git(...falle.gegenprobe) } catch { /* der Befehl der Falle darf scheitern */ }
        assert.ok(fs.existsSync(p.spur), 'Gegenprobe: ohne Schutz läuft der Befehl')
        fs.rmSync(p.spur)
      }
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

  it('ein Submodul ohne eigene Programme stört nicht, eines mit Programmen hält den Aufruf an', async () => {
    const p = projekt()
    const sub = mitSubmodul(p)
    assert.deepEqual(await dirtyFiles(p.repo), ['unter/neu.txt'])
    sub('config', 'filter.q.clean', `touch "${p.spur}"; cat`)
    const info = sub('rev-parse', '--absolute-git-dir')
    fs.mkdirSync(path.join(info, 'info'), { recursive: true })
    fs.writeFileSync(path.join(info, 'info', 'attributes'), '*.txt filter=q\n')
    // Gleich lang: Sonst genügt git die Größe, und es liest den Inhalt nicht durch den Filter.
    fs.writeFileSync(path.join(p.repo, 'sub', 's.txt'), 'x\n')
    p.git('status', '--porcelain')
    assert.ok(fs.existsSync(p.spur), 'Gegenprobe: ohne Schutz läuft der Befehl')
    fs.rmSync(p.spur)
    const nie = async (): Promise<void> => {
      for (const ruf of [() => dirtyFiles(p.repo), () => probe(p.repo, ['status', '--porcelain']), () => commitAll(p.repo, 'HEAD', 'x')]) await assert.rejects(ruf, /Submodul sub/)
      assert.ok(!fs.existsSync(p.spur))
    }
    await nie()
    // Aus einem Unterordner gerufen gilt dasselbe, und ein vorgetäuschter Arbeitsordner hilft nicht.
    await assert.rejects(() => probe(path.join(p.repo, 'unter'), ['status', '--porcelain']), /Submodul sub/)
    sub('config', 'core.worktree', p.repo)
    await nie()
    // Was nicht in Submodule sieht, geht weiter.
    assert.match(await headCommit(p.repo), /^[0-9a-f]{40}/)
  })

  for (const [name, schluessel] of [['diff.external', 'diff.external'], ['textconv', 'diff.q.textconv']] as const) {
    it(`Vergleich im Submodul auf Wunsch des Hauptprojekts: ${name}`, async () => {
      const p = projekt()
      const sub = mitSubmodul(p)
      const base = await headCommit(p.repo)
      fs.writeFileSync(path.join(p.repo, 'sub', 's.txt'), 'x\n')
      sub('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 's2')
      p.git('commit', '-qam', 'sub2')
      const info = path.join(sub('rev-parse', '--absolute-git-dir'), 'info')
      fs.mkdirSync(info, { recursive: true })
      fs.writeFileSync(path.join(info, 'attributes'), '*.txt diff=q\n')
      sub('config', schluessel, `touch "${p.spur}"; cat`)
      p.git('config', 'diff.submodule', 'diff')
      try { p.git('diff', base) } catch { /* der Befehl der Falle darf scheitern */ }
      assert.ok(fs.existsSync(p.spur), 'Gegenprobe: ohne Schutz läuft der Befehl')
      for (const args of [['diff', base], ['log', '-p', '-1'], ['show', 'HEAD']]) {
        fs.rmSync(p.spur, { force: true })
        try { await probe(p.repo, args) } catch { /* anhalten ist erlaubt */ }
        assert.ok(!fs.existsSync(p.spur), args.join(' '))
      }
    })
  }

  it('ein Submodul, das sich nicht prüfen lässt, hält den Aufruf an; ein nicht ausgechecktes stört nicht', async () => {
    const p = projekt()
    mitSubmodul(p)
    const zeiger = path.join(p.repo, 'sub', '.git')
    fs.writeFileSync(zeiger, 'gitdir: /gibt/es/nicht\n')
    await assert.rejects(() => dirtyFiles(p.repo), /Submodul sub/)
    p.git('submodule', 'deinit', '-f', 'sub')
    assert.ok(!fs.existsSync(zeiger))
    assert.deepEqual(await dirtyFiles(p.repo), ['unter/neu.txt'])
  })

  it('eine Konfiguration, die sich nicht sicher lesen lässt, hält den Aufruf an', async () => {
    const p = projekt()
    const datei = path.join(p.repo, '.git', 'config')
    const gut = fs.readFileSync(datei)
    fs.writeFileSync(datei, Buffer.concat([gut, Buffer.from('[filter "x'), Buffer.from([0xff]), Buffer.from(`"]\n\tclean = "touch '${p.spur}'; cat"\n`)]))
    fs.writeFileSync(path.join(p.repo, '.git', 'info', 'attributes'), Buffer.concat([Buffer.from('*.txt filter=x'), Buffer.from([0xff, 0x0a])]))
    await assert.rejects(() => dirtyFiles(p.repo), /UTF-8/)
    fs.writeFileSync(datei, Buffer.concat([gut, Buffer.from(`[core]\n\tx = ${'y'.repeat(17 * 1024 * 1024)}\n`)]))
    await assert.rejects(() => dirtyFiles(p.repo))
    fs.writeFileSync(datei, Buffer.concat([gut, Buffer.from('[kaputt\n')]))
    await assert.rejects(() => dirtyFiles(p.repo))
    assert.ok(!fs.existsSync(p.spur))
  })

  it('Wartung im Hintergrund ist aus, Programme für Anmeldung und Netz sind leer', async () => {
    const p = projekt()
    const leer = ['core.sshCommand', 'core.askPass', 'credential.helper', 'credential.https://example.org.helper', 'gc.recentObjectsHook']
    for (const n of leer) p.git('config', n, 'boese')
    p.git('config', 'maintenance.auto', 'true')
    const { env } = await gitSafe(p.repo, ['commit'])
    const lies = (n: string): string => execFileSync('git', ['config', '--get', n], { cwd: p.repo, env, encoding: 'utf-8' }).trim()
    for (const n of leer) assert.equal(lies(n), '', n)
    assert.equal(lies('maintenance.auto'), 'false')
    assert.equal(lies('gc.auto'), '0')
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
    const { env } = await gitSafe(p.repo, ['status'])
    for (const n of namen) assert.equal(execFileSync('git', ['config', '--get', n], { cwd: p.repo, env, encoding: 'utf-8' }).trim(), '', n)
  })

  it('gitSafeArgs setzt die Schalter hinter den Unterbefehl und lässt andere Befehle in Ruhe', () => {
    assert.deepEqual(gitSafeArgs(['-c', 'core.quotepath=off', 'diff', '--stat', 'a']), ['-c', 'core.quotepath=off', 'diff', '--no-ext-diff', '--no-textconv', '--submodule=short', '--stat', 'a'])
    assert.deepEqual(gitSafeArgs(['status', '--porcelain']), ['status', '--porcelain'])
  })
})
