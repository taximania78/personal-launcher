// Veille mensuelle des dépendances, lancée par .github/workflows/veille-dependances.yml.
// Écrit un rapport Markdown dans le fichier passé en argument (vide s'il n'y a rien à signaler).
// Aucune dépendance : le workflow l'exécute sans `pnpm install`. Seul `pnpm` doit être dans le PATH.
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const MOIS_DE_PREAVIS = 6
// Délai laissé à Dependabot pour proposer une majeure avant de la signaler.
const JOURS_AVANT_SIGNALEMENT = 30
// Registre injoignable : pnpm réessaie pendant plusieurs minutes. Sans cette limite, le
// workflow serait coupé avant d'écrire le rapport.
const DELAI_COMMANDE = 90_000

const versionMajeure = (version) => version.split('.')[0]

const enFrancais = (date) =>
  new Date(date).toLocaleDateString('fr-FR', { dateStyle: 'long', timeZone: 'UTC' })

// --- Overrides (pnpm-workspace.yaml) ---

// Node n'a pas d'analyseur YAML : on lit le bloc ligne à ligne, et on échoue sur
// toute ligne inattendue plutôt que d'oublier un override en silence.
function lignesOverrides(workspace) {
  const lignes = workspace.split('\n')
  const entete = lignes.findIndex((ligne) => /^overrides:\s*$/.test(ligne))
  const entrees = []
  if (entete === -1) return { lignes, entete, entrees }

  for (let i = entete + 1; i < lignes.length; i++) {
    if (/^\s*(#.*)?$/.test(lignes[i])) continue
    if (/^\S/.test(lignes[i])) break
    const cle = lignes[i].match(/^\s+(?:"([^"]+)"|'([^']+)'|([\w@./>-]+)):\s+\S/)
    if (!cle) throw new Error(`Ligne illisible dans les overrides : ${lignes[i].trim()}`)
    entrees.push({ index: i, nom: cle[1] ?? cle[2] ?? cle[3] })
  }
  return { lignes, entete, entrees }
}

export function lireOverrides(workspace) {
  return lignesOverrides(workspace).entrees.map(({ nom }) => nom)
}

// Un override `parent>paquet:peer` élargit la plage déclarée par le parent, sans rien installer.
const estDeCompatibilite = (nom) => nom.endsWith(':peer')

export function overridesDeCompatibilite(workspace) {
  return lireOverrides(workspace).filter(estDeCompatibilite)
}

// Les overrides @types/* alignent des versions entre elles, ils ne corrigent pas de faille.
export function overridesDeSecurite(workspace) {
  return lireOverrides(workspace).filter((nom) => !nom.startsWith('@types/') && !estDeCompatibilite(nom))
}

export function sansOverride(workspace, nom) {
  const { lignes, entete, entrees } = lignesOverrides(workspace)
  const cible = entrees.find((entree) => entree.nom === nom)
  if (!cible) throw new Error(`Override ${nom} introuvable`)
  const aRetirer = entrees.length === 1 ? [entete, cible.index] : [cible.index]
  return lignes.filter((_, i) => !aRetirer.includes(i)).join('\n')
}

export function lireFailles(audit) {
  if (!audit.advisories) {
    throw new Error(`pnpm audit n'a pas abouti : ${audit.error?.message ?? 'réponse inattendue'}`)
  }
  return new Set(
    Object.values(audit.advisories).map((avis) => `${avis.module_name} ${avis.github_advisory_id}`),
  )
}

export function constatOverride(nom, faillesAvant, faillesApres) {
  if ([...faillesApres].some((faille) => !faillesAvant.has(faille))) return null
  return `**Override \`${nom}\`** : peut être retiré de \`pnpm-workspace.yaml\`, aucune faille ne réapparaît sans lui.`
}

// Faux si au moins un paquet refuse la version de `nom`.
function estAccepte(nom, peers) {
  const projet = peers['.']
  if (!projet?.bad) throw new Error(`pnpm peers check n'a pas abouti pour ${nom}`)
  return !projet.bad[nom]?.length
}

export function constatCompatibilite(override, peers) {
  const cible = override.split('>').at(-1).replace(/:peer$/, '')
  if (!estAccepte(cible, peers)) return null
  return `**Override \`${override}\`** : peut être retiré de \`pnpm-workspace.yaml\`, la version installée est acceptée sans lui.`
}

// --- Fin de support ---

export function lireVersion(texte, motif, outil) {
  const version = texte.match(motif)?.[1]
  if (!version) throw new Error(`Version de ${outil} introuvable`)
  return version
}

export function versionPnpm({ packageManager }) {
  return lireVersion(packageManager ?? '', /^pnpm@(\d+\.\d+\.\d+)/, 'pnpm')
}

export function constatFinDeSupport(outil, version, releases, aujourdhui) {
  const nom = `${outil} ${versionMajeure(version)}`
  const release = releases.find(({ name }) => name === versionMajeure(version))
  if (!release) throw new Error(`${nom} est introuvable sur endoflife.date`)

  if (!release.eolFrom) {
    // React n'annonce pas de date de fin : la fin du support actif est le seul signal disponible.
    return release.isEoas ? `**${nom}** : support actif terminé, aucune date de fin annoncée.` : null
  }
  const fin = new Date(release.eolFrom)
  const alerte = new Date(fin)
  alerte.setUTCMonth(alerte.getUTCMonth() - MOIS_DE_PREAVIS)
  if (aujourdhui < alerte) return null
  return aujourdhui > fin
    ? `**${nom}** : plus maintenu depuis le ${enFrancais(fin)}.`
    : `**${nom}** : fin de support le ${enFrancais(fin)}.`
}

// --- Blocages (`ignore` de dependabot.yml) ---

export function lireIgnores(dependabot) {
  return dependabot
    .split(/^\s*- dependency-name:/m)
    .slice(1)
    .map((bloc) => {
      const nom = bloc.match(/^\s*["']?([^"'\s]+)/)?.[1]
      const plage = bloc.match(/^\s*versions:\s*\[\s*["']([^"']+)["']\s*\]/m)?.[1]
      if (!nom || !plage) {
        throw new Error(`ignore ${nom} : plage \`versions\` attendue, sinon la veille ne peut pas le contrôler`)
      }
      return { nom, plage }
    })
}

export function avecVersion(pkg, nom, plage) {
  const section = ['dependencies', 'devDependencies'].find((cle) => pkg[cle]?.[nom])
  if (!section) throw new Error(`${nom} est ignoré par Dependabot mais absent de package.json`)
  return { ...pkg, [section]: { ...pkg[section], [nom]: plage } }
}

export function constatBlocage({ nom, plage }, peers) {
  if (!estAccepte(nom, peers)) return null
  return `**Blocage levé** : plus aucun paquet ne refuse \`${nom}\` ${plage}, la mise à jour peut être testée. Retirer alors son \`ignore\` de \`.github/dependabot.yml\`.`
}

export function constatTypesNode(versionTypes, versionNode) {
  const [types, node] = [versionMajeure(versionTypes), versionMajeure(versionNode)]
  if (types === node) return null
  return `**@types/node** : en version ${types} alors que Node.js est en version ${node}. Aligner le paquet et son \`ignore\` dans \`.github/dependabot.yml\`.`
}

// --- Majeures que Dependabot ne propose pas ---

// Dependabot abandonne sans PR ni erreur une majeure qui échoue à `pnpm peers check`.
export function constatMajeure(installee, { name, time }, aujourdhui) {
  if (!time) throw new Error(`Dates de publication de ${name} introuvables`)
  const limite = new Date(aujourdhui)
  limite.setUTCDate(limite.getUTCDate() - JOURS_AVANT_SIGNALEMENT)

  const publiees = Object.entries(time)
    .filter(([version, date]) => /^\d+\.\d+\.\d+$/.test(version) && new Date(date) <= limite)
    .map(([version, date]) => ({ majeure: Number(versionMajeure(version)), date }))
  const derniere = Math.max(...publiees.map(({ majeure }) => majeure))
  if (!(derniere > Number(versionMajeure(installee)))) return null

  const sortie = publiees
    .filter(({ majeure }) => majeure === derniere)
    .map(({ date }) => date)
    .sort()[0]
  return `**\`${name}\` ${derniere}** : disponible depuis le ${enFrancais(sortie)}, version installée : ${installee}. Mettre à jour, ou ajouter un \`ignore\` justifié.`
}

// --- Rapport ---

// Un contrôle en panne ne doit ni masquer les autres, ni passer pour « rien à signaler ».
export async function executerControles(controles) {
  const constats = []
  const erreurs = []
  for (const controle of controles) {
    try {
      constats.push(await controle())
    } catch (erreur) {
      erreurs.push(erreur)
    }
  }
  return { constats: constats.flat().filter(Boolean), erreurs }
}

export function redigerRapport(constats, nombreErreurs) {
  if (constats.length === 0) return ''
  const liste = constats.map((constat) => `- ${constat}\n`).join('')
  const panne = nombreErreurs
    ? `\n⚠️ Rapport incomplet, contrôles en panne : ${nombreErreurs}. Voir le log du workflow.\n`
    : ''
  return `Points à examiner, relevés par la veille mensuelle :\n\n${liste}${panne}\nCe texte est remplacé à chaque passage. Fermer l'issue une fois les points traités.\n`
}

// --- Accès au réseau et à pnpm ---

// `jsonMalgreEchec` : `audit` et `peers check` sortent en code 1 dès qu'ils trouvent
// un problème, leur JSON reste exploitable.
export function lancer(commande, args, { cwd, delai = DELAI_COMMANDE, jsonMalgreEchec = false } = {}) {
  return new Promise((resolve, reject) => {
    const options = { cwd, timeout: delai, maxBuffer: 64 * 1024 * 1024 }
    execFile(commande, args, options, (erreur, stdout, stderr) => {
      const nom = `${commande} ${args[0]}`
      if (erreur?.killed) {
        reject(new Error(`${nom} : délai de ${delai / 1000} s dépassé`))
      } else if (erreur && !(jsonMalgreEchec && stdout.trim())) {
        reject(new Error(`${nom} a échoué : ${(stderr || stdout || erreur.message).trim()}`))
      } else {
        resolve(stdout)
      }
    })
  })
}

async function lireJson(url) {
  const reponse = await fetch(url, { signal: AbortSignal.timeout(30_000) }).catch((erreur) => {
    throw new Error(`${url} est injoignable : ${erreur.cause?.message ?? erreur.message}`)
  })
  if (!reponse.ok) throw new Error(`${url} a répondu ${reponse.status}`)
  return reponse.json()
}

// Recalcule le lockfile dans un dossier temporaire, puis y lance une commande pnpm.
async function dansUneCopie({ pkg, workspace, lock }, commande) {
  const dossier = await mkdtemp(join(tmpdir(), 'veille-'))
  try {
    await writeFile(join(dossier, 'package.json'), JSON.stringify(pkg))
    await writeFile(join(dossier, 'pnpm-workspace.yaml'), workspace)
    if (lock) await writeFile(join(dossier, 'pnpm-lock.yaml'), lock)
    // En CI, pnpm fige le lockfile par défaut et refuserait tout changement.
    const options = { cwd: dossier }
    await lancer('pnpm', ['install', '--lockfile-only', '--ignore-scripts', '--no-frozen-lockfile'], options)
    return JSON.parse(await lancer('pnpm', commande, { ...options, jsonMalgreEchec: true }))
  } finally {
    await rm(dossier, { recursive: true, force: true })
  }
}

async function verifierOverrides({ pkg, workspace, lock }) {
  const auditer = async (contenu) =>
    lireFailles(await dansUneCopie({ pkg, workspace: contenu, lock }, ['audit', '--json']))

  const reference = await auditer(workspace)
  const constats = []
  for (const nom of overridesDeSecurite(workspace)) {
    constats.push(constatOverride(nom, reference, await auditer(sansOverride(workspace, nom))))
  }
  return constats
}

// Sans lockfile : les paquets qui bloquent sont pris dans leur version la plus récente.
const verifierPeers = ({ pkg, workspace }) => dansUneCopie({ pkg, workspace }, ['peers', 'check', '--json'])

async function verifierBlocage(ignore, { pkg, workspace }) {
  const essai = { pkg: avecVersion(pkg, ignore.nom, ignore.plage), workspace }
  return constatBlocage(ignore, await verifierPeers(essai))
}

async function verifierCompatibilite(nom, { pkg, workspace }) {
  const essai = { pkg, workspace: sansOverride(workspace, nom) }
  return constatCompatibilite(nom, await verifierPeers(essai))
}

async function main(fichierRapport) {
  const lire = (fichier) => readFile(fichier, 'utf8')
  const projet = {
    pkg: JSON.parse(await lire('package.json')),
    workspace: await lire('pnpm-workspace.yaml'),
    lock: await lire('pnpm-lock.yaml'),
  }
  const [liste] = JSON.parse(await lancer('pnpm', ['ls', '--lockfile-only', '--json', '--depth', '0']))
  const installees = { ...liste.dependencies, ...liste.devDependencies }
  const installee = (nom) => {
    if (!installees[nom]) throw new Error(`${nom} n'est pas installé`)
    return installees[nom].version
  }
  const ignores = lireIgnores(await lire('.github/dependabot.yml'))
  const aujourdhui = new Date()

  const versionNode = async () => lireVersion(await lire('Dockerfile'), /^FROM node:(\d+)/m, 'Node.js')
  const versionPostgres = async () =>
    lireVersion(await lire('docker-compose.yml'), /image:\s*postgres:(\d+)/, 'PostgreSQL')

  const finDeSupport = (outil, produit, version) => async () => {
    const { result } = await lireJson(`https://endoflife.date/api/v1/products/${produit}/`)
    return constatFinDeSupport(outil, await version(), result.releases, aujourdhui)
  }

  const { constats, erreurs } = await executerControles([
    finDeSupport('Node.js', 'nodejs', versionNode),
    finDeSupport('pnpm', 'pnpm', () => versionPnpm(projet.pkg)),
    finDeSupport('PostgreSQL', 'postgresql', versionPostgres),
    finDeSupport('Next.js', 'nextjs', () => installee('next')),
    finDeSupport('React', 'react', () => installee('react')),
    finDeSupport('ESLint', 'eslint', () => installee('eslint')),
    // @types/node est bloqué sur la version de Node exécutée, pas par un autre paquet.
    async () => constatTypesNode(installee('@types/node'), await versionNode()),
    ...ignores
      .filter(({ nom }) => nom !== '@types/node')
      .map((ignore) => () => verifierBlocage(ignore, projet)),
    ...Object.keys(installees)
      .filter((nom) => !ignores.some((ignore) => ignore.nom === nom))
      .map((nom) => async () =>
        constatMajeure(installee(nom), await lireJson(`https://registry.npmjs.org/${nom}`), aujourdhui),
      ),
    ...overridesDeCompatibilite(projet.workspace).map((nom) => () => verifierCompatibilite(nom, projet)),
    () => verifierOverrides(projet),
  ])

  for (const { message } of erreurs) console.error(`::error::${message.replaceAll('\n', ' ')}`)
  if (erreurs.length > 0) process.exitCode = 1

  const rapport = redigerRapport(constats, erreurs.length)
  await writeFile(fichierRapport, rapport)
  console.log(rapport || (erreurs.length ? 'Aucun constat, mais des contrôles sont en panne.' : 'Rien à signaler.'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv[2] ?? 'rapport.md')
}
