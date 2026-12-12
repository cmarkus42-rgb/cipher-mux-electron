/**
 * git in einem Projekt aufrufen, ohne dass dessen Konfiguration Programme startet.
 *
 * `.git/config` gehört zum Projektordner und kommt mit einem entpackten Archiv oder einem geteilten Ordner von
 * fremder Hand. git startet daraus Programme schon beim Nachsehen: `core.fsmonitor`, Filter und eingetragene Hooks
 * (`hook.<name>.command`) bei `status`, textconv bei `diff`, das Programm des Remotes, wenn einem Teilklon ein
 * Objekt fehlt, gpg beim Commit. Diese Aufrufe brauchen nichts davon.
 *
 * Außer Kraft gesetzt wird, was das Projekt selbst festlegt; die Konfiguration des Nutzers gilt weiter, ebenso Git
 * LFS. Lässt sich die Konfiguration nicht sicher lesen oder nennt ein Submodul eigene Programme, läuft der Aufruf
 * gar nicht: Ein Fehler ist hier besser als ein halber Schutz.
 */
import { execFile } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { promisify } from 'util'
import { getEnhancedPath } from './exec-util'

const execFileP = promisify(execFile)

/** Gilt für jeden Aufruf. Reist auch in die git-Prozesse, die git für Submodule startet. */
const FEST: readonly [string, string][] = [
  ['core.fsmonitor', 'false'],
  ['core.untrackedCache', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['submodule.recurse', 'false'],
  // Submodule nur als Commit-Zeile: Sonst startet git dort einen Vergleich mit deren eigenen Programmen.
  ['diff.submodule', 'short'],
  ['status.submoduleSummary', 'false'],
  // Keine Wartung im Hintergrund: Sie startet eigene Programme (`gc.recentObjectsHook`).
  ['maintenance.auto', 'false'],
  ['gc.auto', '0'],
]

/** Die Filter, die `git lfs install --local` einträgt. Ohne sie landeten Inhalte statt Zeiger im Commit. */
const LFS_FILTER = /^(?:git-lfs (?:clean|smudge)(?: --skip)? -- %f|git-lfs filter-process(?: --skip)?)$/

interface Eintrag { bereich: string; schluessel: string; wert: string }

/** `abschnitt.unter.abschnitt.name`: Der mittlere Teil darf Punkte, `=` und Steuerzeichen enthalten. */
function zerlegt(schluessel: string): { abschnitt: string; unter: string | null; name: string } {
  const a = schluessel.indexOf('.')
  const b = schluessel.lastIndexOf('.')
  return {
    abschnitt: schluessel.slice(0, a).toLowerCase(),
    unter: a === b ? null : schluessel.slice(a + 1, b),
    name: schluessel.slice(b + 1).toLowerCase(),
  }
}

/**
 * Womit ein Eintrag des Projekts überschrieben wird, wenn er ein Programm nennt; sonst nichts. Vergleichsprogramme
 * (`diff.external`, textconv) fehlen hier, weil `gitSafeArgs` sie je Aufruf abschaltet.
 */
function ersatz({ schluessel, wert }: Eintrag): [string, string][] {
  const { abschnitt, unter, name } = zerlegt(schluessel)
  const leer: [string, string][] = [[schluessel, '']]
  switch (abschnitt) {
    case 'filter':
      if (!['clean', 'smudge', 'process'].includes(name) || LFS_FILTER.test(wert)) return []
      // Ein Pflichtfilter ohne Befehl wäre sonst ein Fehler.
      return [[schluessel, ''], [`filter.${unter}.required`, 'false']]
    case 'hook':
      return unter === null ? [] : [[`hook.${unter}.enabled`, 'false']]
    case 'gpg':
      if (name === 'program') return [[schluessel, unter === 'ssh' ? 'ssh-keygen' : unter === 'x509' ? 'gpgsm' : 'gpg']]
      return name === 'defaultkeycommand' ? leer : []
    case 'core':
      return ['sshcommand', 'askpass', 'gitproxy', 'alternaterefscommand', 'editor', 'pager'].includes(name) ? leer : []
    case 'credential':
      return name === 'helper' ? leer : []
    case 'merge':
      return name === 'driver' ? leer : []
    case 'gc':
      return name === 'recentobjectshook' ? leer : []
    case 'lfs':
      // Git LFS startet seinerseits Programme.
      if (unter === null) return name === 'standalonetransferagent' ? leer : []
      return ['clean', 'smudge', 'path', 'standalonetransferagent'].includes(name) ? leer : []
    default:
      return []
  }
}

function grundumgebung(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: getEnhancedPath(),
    // Kein Transport: nichts nachladen, und die leere Liste geht jeder `protocol.*`-Angabe des Projekts vor.
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    // Nachsehen schreibt den Index nicht neu.
    GIT_OPTIONAL_LOCKS: '0',
  }
}

/** Umgebung mit Konfigurationswerten. Nicht als `-c`: Das trennte einen Schlüssel mit `=` an der falschen Stelle. */
function mitWerten(basis: NodeJS.ProcessEnv, werte: readonly (readonly [string, string])[]): NodeJS.ProcessEnv {
  const env = { ...basis }
  const ab = Number(env.GIT_CONFIG_COUNT) || 0
  werte.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${ab + i}`] = k
    env[`GIT_CONFIG_VALUE_${ab + i}`] = v
  })
  env.GIT_CONFIG_COUNT = String(ab + werte.length)
  return env
}

/**
 * Was das Projekt selbst festlegt, aus der wirksamen Konfiguration samt Einbindungen: Nur so gelten für
 * `includeIf` dieselben Bedingungen wie beim eigentlichen Aufruf. Lesen startet kein Programm. Wirft, wenn git
 * scheitert; außerhalb eines Repositorys ist die Liste leer.
 */
async function projektEintraege(ordner: string): Promise<Eintrag[]> {
  const { stdout } = await execFileP('git', ['-C', ordner, 'config', '--includes', '-z', '--show-scope', '--list'], {
    env: grundumgebung(), maxBuffer: 16 * 1024 * 1024, timeout: 10_000, encoding: 'buffer',
  })
  const text = stdout.toString('utf-8')
  // Node reicht Umgebungswerte nur als UTF-8 weiter. Andere Bytes träfen den Schlüssel nicht.
  if (!Buffer.from(text, 'utf-8').equals(stdout)) throw new Error(`git-Konfiguration in ${ordner} ist nicht als UTF-8 lesbar`)
  const teile = text.split('\0')
  if (teile.pop() !== '' || teile.length % 2) throw new Error(`git-Konfiguration in ${ordner} ist nicht lesbar`)
  const out: Eintrag[] = []
  for (let i = 0; i < teile.length; i += 2) {
    if (teile[i] !== 'local' && teile[i] !== 'worktree') continue
    const e = teile[i + 1]
    // Der erste Zeilenumbruch trennt: Im Schlüssel erlaubt git keinen.
    const nl = e.indexOf('\n')
    out.push({ bereich: teile[i], schluessel: nl < 0 ? e : e.slice(0, nl), wert: nl < 0 ? '' : e.slice(nl + 1) })
  }
  return out
}

/** Befehle, für die git in Submodulen nachsieht; es startet dort eigene Prozesse mit deren Konfiguration. */
const SIEHT_IN_SUBMODULE = new Set(['status', 'diff', 'add', 'commit'])
/** Befehle, die Vergleiche ausgeben können: nie mit den Vergleichsprogrammen des Projekts. */
const MIT_VERGLEICH = new Set(['diff', 'show', 'log'])

/** Stelle des Unterbefehls hinter vorangestellten `-c name=wert`. */
function unterbefehl(args: readonly string[]): number {
  let i = 0
  while (args[i] === '-c') i += 2
  return i
}

/** Nennt der Eintrag ein Programm? Im Submodul zählen auch Vergleichsprogramme: Dort greifen keine Schalter. */
function eigenesProgramm(e: Eintrag): boolean {
  const { abschnitt, name } = zerlegt(e.schluessel)
  return ersatz(e).length > 0 || (abschnitt === 'diff' && ['external', 'command', 'textconv'].includes(name))
}

/** Ein Submodul mit eigenen Programmen lässt sich von außen nicht entschärfen: Dann lieber gar nicht. */
async function pruefeSubmodule(ordner: string, env: NodeJS.ProcessEnv, tiefe = 0): Promise<void> {
  if (tiefe > 10) throw new Error(`Submodule in ${ordner} sind zu tief verschachtelt`)
  let roh: Buffer
  try {
    ({ stdout: roh } = await execFileP('git', ['-C', ordner, 'ls-files', '-s', '-z', '--full-name', ':/'], { env, maxBuffer: 256 * 1024 * 1024, encoding: 'buffer' }))
  } catch (err) {
    // Außerhalb eines Repositorys gibt es keine Submodule; der eigentliche Aufruf meldet es.
    if (await istRepo(ordner, env)) throw err
    return
  }
  // Als Bytefolge gelesen: Ein Pfad, der kein UTF-8 ist, zeigte sonst auf einen Ordner, den es nicht gibt.
  const links = roh.toString('latin1').split('\0').filter((z) => z.startsWith('160000 ')).map((z) => {
    const bytes = Buffer.from(z.slice(z.indexOf('\t') + 1), 'latin1')
    const text = bytes.toString('utf-8')
    if (!Buffer.from(text, 'utf-8').equals(bytes)) throw new Error(`Ein Submodul in ${ordner} hat einen Namen, der nicht als UTF-8 lesbar ist`)
    return text
  })
  if (!links.length) return
  const { stdout: oben } = await execFileP('git', ['-C', ordner, 'rev-parse', '--show-toplevel'], { env })
  const wurzel = oben.replace(/\n$/, '')
  const gitOrdner = (wo: string): Promise<string> => execFileP('git', ['-C', wo, 'rev-parse', '--absolute-git-dir'], { env }).then((r) => r.stdout)
  const hier = await gitOrdner(ordner)
  for (const link of links) {
    const sub = path.join(wurzel, link)
    // Nicht ausgecheckt: Dort liegt kein eigenes Repository, und git sieht nicht hinein. Alles andere muss lesbar sein.
    if (!liegtDort(path.join(sub, '.git'))) continue
    // Verglichen wird der Git-Ordner: Den Arbeitsordner kann das Submodul mit `core.worktree` fälschen.
    const dort = await gitOrdner(sub).catch(() => '')
    if (!dort || dort === hier) throw new Error(`Das Submodul ${link} lässt sich nicht prüfen. git läuft dort nicht.`)
    const fund = (await projektEintraege(sub)).find(eigenesProgramm)
    if (fund) throw new Error(`Das Submodul ${link} nennt in seiner git-Konfiguration ein eigenes Programm (${fund.schluessel}). git läuft dort nicht.`)
    await pruefeSubmodule(sub, env, tiefe + 1)
  }
}

/** Nur ein sicheres Nein zählt als Nein; jeder andere Fehler geht weiter nach oben. */
function liegtDort(pfad: string): boolean {
  try { fs.lstatSync(pfad); return true } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw err
  }
}

async function istRepo(ordner: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  try { await execFileP('git', ['-C', ordner, 'rev-parse', '--git-dir'], { env }); return true } catch { return false }
}

/** Argumente mit `--no-ext-diff --no-textconv --submodule=short` hinter dem Unterbefehl, wo es ihn betrifft. */
export function gitSafeArgs(args: readonly string[]): string[] {
  const i = unterbefehl(args)
  if (!MIT_VERGLEICH.has(args[i] ?? '')) return [...args]
  return [...args.slice(0, i + 1), '--no-ext-diff', '--no-textconv', '--submodule=short', ...args.slice(i + 1)]
}

/** Argumente und Umgebung für `git <args>` in `projekt`. Wirft, wenn sich der Aufruf nicht absichern lässt. */
export async function gitSafe(projekt: string, args: readonly string[]): Promise<{ args: string[]; env: NodeJS.ProcessEnv }> {
  const env = mitWerten(grundumgebung(), [...FEST, ...(await projektEintraege(projekt)).flatMap(ersatz)])
  if (SIEHT_IN_SUBMODULE.has(args[unterbefehl(args)] ?? '')) await pruefeSubmodule(projekt, env)
  return { args: gitSafeArgs(args), env }
}
