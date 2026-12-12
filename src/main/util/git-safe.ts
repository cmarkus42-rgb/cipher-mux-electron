/**
 * git in einem Projekt aufrufen, ohne dass dessen Konfiguration Programme startet.
 *
 * `.git/config` gehört zum Projektordner und kommt mit einem entpackten Archiv oder einem geteilten Ordner von
 * fremder Hand. git startet daraus Programme schon beim Nachsehen: `core.fsmonitor` und Filter bei `status` und
 * `diff`, `diff.external` und textconv bei `diff`, das Programm des Remotes, wenn einem Teilklon ein Objekt
 * fehlt, gpg beim Commit. Diese Aufrufe brauchen nichts davon.
 *
 * Außer Kraft gesetzt wird nur, was das Projekt selbst festlegt. Was in der Konfiguration des Nutzers steht
 * (etwa Git LFS aus `git lfs install`), gilt weiter.
 */
import { execFile } from 'child_process'
import { promisify } from 'util'
import { getEnhancedPath } from './exec-util'

const execFileP = promisify(execFile)

/** Die Filter, die `git lfs install --local` einträgt. Ohne sie landeten Inhalte statt Zeiger im Commit. */
const LFS_FILTER = /^git-lfs (clean|smudge)( --skip)? -- %f$|^git-lfs filter-process( --skip)?$/

/** Welchen Wert ein Eintrag des Projekts stattdessen bekommt; `null`: Er startet nichts und bleibt. */
function ersatz(schluessel: string, wert: string): string | null {
  const k = schluessel.toLowerCase()
  if (/^filter\..*\.(clean|smudge|process)$/.test(k)) return LFS_FILTER.test(wert) ? null : ''
  if (/^gpg\.(.*\.)?program$/.test(k)) return k === 'gpg.ssh.program' ? 'ssh-keygen' : k === 'gpg.x509.program' ? 'gpgsm' : 'gpg'
  if (k === 'gpg.ssh.defaultkeycommand') return ''
  // Git LFS startet seinerseits Programme, die ein Projekt eintragen kann.
  if (/^lfs\.(extension\..*\.(clean|smudge)|customtransfer\..*\.path|standalonetransferagent)$/.test(k)) return ''
  return null
}

/** Einträge aus `git config -z --list`: Schlüssel, Zeilenumbruch, Wert; ein Schlüssel ohne Wert steht allein. */
function eintraege(roh: string): [string, string][] {
  return roh.split('\0').filter(Boolean).map((e) => {
    const nl = e.indexOf('\n')
    return nl < 0 ? [e, ''] : [e.slice(0, nl), e.slice(nl + 1)]
  })
}

/**
 * Umgebung für einen git-Aufruf in `projekt`. Die Werte reisen als Umgebung und nicht als `-c`: Ein Filtername
 * darf ein `=` enthalten, und `-c` trennte dort an der falschen Stelle.
 */
export async function gitSafeEnv(projekt: string): Promise<NodeJS.ProcessEnv> {
  const basis: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: getEnhancedPath(),
    // Kein Transport: nichts nachladen, und die leere Liste geht jeder `protocol.*`-Angabe des Projekts vor.
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
  }
  const fest: [string, string][] = [
    ['core.fsmonitor', 'false'],
    ['core.untrackedCache', 'false'],
    ['core.hooksPath', '/dev/null'],
  ]
  const lies = async (bereich: string): Promise<[string, string][]> => {
    try {
      // Lesen startet nichts. Beide Bereiche einzeln: `--show-scope` fehlt älteren Versionen.
      const { stdout } = await execFileP('git', ['-C', projekt, 'config', bereich, '--includes', '-z', '--list'], { env: basis, maxBuffer: 4 * 1024 * 1024 })
      return eintraege(stdout)
    } catch {
      return [] // kein Repository: Der eigentliche Aufruf meldet es.
    }
  }
  for (const [schluessel, wert] of [...await lies('--local'), ...await lies('--worktree')]) {
    const neu = ersatz(schluessel, wert)
    if (neu === null) continue
    fest.push([schluessel, neu])
    // Ein Pflichtfilter ohne Befehl wäre sonst ein Fehler.
    const filter = /^(filter\..*)\.(clean|smudge|process)$/i.exec(schluessel)
    if (filter) fest.push([`${filter[1]}.required`, 'false'])
  }
  const vorhanden = Number(basis.GIT_CONFIG_COUNT) || 0
  fest.forEach(([k, v], i) => {
    basis[`GIT_CONFIG_KEY_${vorhanden + i}`] = k
    basis[`GIT_CONFIG_VALUE_${vorhanden + i}`] = v
  })
  basis.GIT_CONFIG_COUNT = String(vorhanden + fest.length)
  return basis
}

/** Befehle, die Vergleiche ausgeben können, nie mit den Vergleichsprogrammen des Projekts. */
const MIT_VERGLEICH = new Set(['diff', 'show', 'log'])

/**
 * Argumente mit `--no-ext-diff --no-textconv` hinter dem Unterbefehl, wo es ihn betrifft. Vorangestellte
 * `-c name=wert` bleiben stehen.
 */
export function gitSafeArgs(args: readonly string[]): string[] {
  let i = 0
  while (args[i] === '-c' || args[i] === '-C') i += 2
  if (!MIT_VERGLEICH.has(args[i] ?? '')) return [...args]
  return [...args.slice(0, i + 1), '--no-ext-diff', '--no-textconv', ...args.slice(i + 1)]
}
