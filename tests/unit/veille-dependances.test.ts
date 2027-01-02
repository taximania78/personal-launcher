import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as veille from '../../scripts/veille-dependances.mjs'

const AUJOURDHUI = new Date('2027-01-02T00:00:00Z')

const WORKSPACE = `onlyBuiltDependencies:
  - sharp
# Un commentaire
overrides:
  "postcss@<8.5.10": ">=8.5.10"
  # commentaire interne
  'brace-expansion@>=4 <5.0.12': "^5.0.12"
  "@types/react": "19.3.4"
  glob: ^15.0.14
autreCle: true
`

describe('lireOverrides', () => {
  it('lit les clés du bloc overrides, quel que soit leur style de guillemets', () => {
    expect(veille.lireOverrides(WORKSPACE)).toEqual([
      'postcss@<8.5.10',
      'brace-expansion@>=4 <5.0.12',
      '@types/react',
      'glob',
    ])
  })

  it('accepte un fichier sans overrides', () => {
    expect(veille.lireOverrides('onlyBuiltDependencies:\n  - sharp\n')).toEqual([])
  })

  it('échoue sur une ligne du bloc qu’il ne comprend pas', () => {
    expect(() => veille.lireOverrides('overrides:\n  ? cle complexe\n')).toThrow(/overrides/)
  })
})

describe('overridesDeSecurite', () => {
  it('écarte les overrides d’alignement @types/*', () => {
    expect(veille.overridesDeSecurite(WORKSPACE)).not.toContain('@types/react')
    expect(veille.overridesDeSecurite(WORKSPACE)).toContain('glob')
  })
})

describe('overrides de compatibilité (:peer)', () => {
  const workspace = 'overrides:\n  "a>glob": "^15"\n  "eslint-plugin-react>eslint:peer": "^10"\n'
  const nom = 'eslint-plugin-react>eslint:peer'
  const peers = (bad: object) => ({ '.': { bad, missing: {}, conflicts: [] } })

  it('ne les compte pas parmi les overrides de sécurité', () => {
    expect(veille.overridesDeSecurite(workspace)).toEqual(['a>glob'])
  })

  it('les liste à part', () => {
    expect(veille.overridesDeCompatibilite(workspace)).toEqual([nom])
  })

  it('se tait tant que le paquet refuse la version sans l’override', () => {
    expect(veille.constatCompatibilite(nom, peers({ eslint: [{ wantedRange: '^9' }] }))).toBeNull()
  })

  it('signale un override que le paquet rend inutile', () => {
    expect(veille.constatCompatibilite(nom, peers({}))).toMatch(/eslint-plugin-react>eslint:peer.*peut être retiré/)
  })

  it('échoue si pnpm peers check n’a pas répondu', () => {
    expect(() => veille.constatCompatibilite(nom, { error: {} })).toThrow(/eslint/)
  })
})

describe('sansOverride', () => {
  it('retire uniquement l’override demandé', () => {
    const resultat = veille.sansOverride(WORKSPACE, 'glob')
    expect(resultat).toBe(WORKSPACE.replace('  glob: ^15.0.14\n', ''))
  })

  it('retire aussi l’en-tête quand le dernier override disparaît', () => {
    const resultat = veille.sansOverride('a: 1\noverrides:\n  glob: ^15\n', 'glob')
    expect(resultat).toBe('a: 1\n')
  })

  it('échoue si l’override est introuvable', () => {
    expect(() => veille.sansOverride(WORKSPACE, 'absent')).toThrow(/absent/)
  })
})

describe('lireFailles', () => {
  it('identifie chaque faille par son paquet et son avis', () => {
    const failles = veille.lireFailles({
      advisories: { 1: { module_name: 'glob', github_advisory_id: 'GHSA-1' } },
    })
    expect([...failles]).toEqual(['glob GHSA-1'])
  })

  it('accepte un audit sans faille', () => {
    expect(veille.lireFailles({ advisories: {} }).size).toBe(0)
  })

  it('échoue si pnpm audit n’a pas pu répondre', () => {
    const panne = { error: { code: 'pnpm', message: 'fetch failed' } }
    expect(() => veille.lireFailles(panne)).toThrow(/fetch failed/)
  })
})

describe('constatOverride', () => {
  it('ne signale rien si une faille réapparaît sans l’override', () => {
    expect(veille.constatOverride('glob', new Set(), new Set(['glob GHSA-1']))).toBeNull()
  })

  it('signale un override dont le retrait ne fait réapparaître aucune faille', () => {
    const connues = new Set(['vitest GHSA-2'])
    expect(veille.constatOverride('glob', connues, new Set(connues))).toMatch(/`glob`.*peut être retiré/)
  })
})

describe('lireVersion', () => {
  it('extrait une version d’un fichier', () => {
    expect(veille.lireVersion('FROM node:22-alpine AS base', /node:(\d+)/, 'Node.js')).toBe('22')
  })

  it('échoue si la version est introuvable', () => {
    expect(() => veille.lireVersion('FROM scratch', /node:(\d+)/, 'Node.js')).toThrow(/Node\.js/)
  })
})

describe('versionPnpm', () => {
  it('lit la version figée par packageManager', () => {
    expect(veille.versionPnpm({ packageManager: 'pnpm@12.31.0+sha512.abc' })).toBe('12.31.0')
  })

  it('échoue si pnpm n’est pas figé', () => {
    expect(() => veille.versionPnpm({ packageManager: undefined })).toThrow(/pnpm/)
  })

  it('trouve la version figée par ce dépôt', () => {
    expect(veille.versionPnpm(JSON.parse(readFileSync('package.json', 'utf8')))).toMatch(/^\d+\.\d+\.\d+$/)
  })
})

describe('constatFinDeSupport', () => {
  const constat = (release: object) =>
    veille.constatFinDeSupport('Node.js', '22.4.1', [{ name: '22', ...release }], AUJOURDHUI)

  it('se tait à plus de 6 mois de l’échéance', () => {
    expect(constat({ eolFrom: '2027-07-03' })).toBeNull()
  })

  it('alerte à 6 mois de l’échéance', () => {
    expect(constat({ eolFrom: '2027-07-02' })).toMatch(/Node\.js 22.*fin de support le 2 juillet 2027/)
  })

  it('signale une version déjà hors support', () => {
    expect(constat({ eolFrom: '2026-08-06' })).toMatch(/plus maintenu depuis le 6 août 2026/)
  })

  it('se rabat sur la fin du support actif quand aucune date n’est annoncée', () => {
    expect(constat({ eolFrom: null, isEoas: false })).toBeNull()
    expect(constat({ eolFrom: null, isEoas: true })).toMatch(/support actif terminé/)
  })

  it('échoue si la version est inconnue d’endoflife.date', () => {
    expect(() => veille.constatFinDeSupport('Node.js', '99', [], AUJOURDHUI)).toThrow(/Node\.js 99/)
  })
})

describe('lireIgnores', () => {
  it('lit le nom et la plage de chaque ignore', () => {
    const yaml = `    ignore:
      # raison
      - dependency-name: "eslint"
        versions: [">=10.0.0"]
      - dependency-name: "@types/node"
        # commentaire
        versions: [">=23"]
`
    expect(veille.lireIgnores(yaml)).toEqual([
      { nom: 'eslint', plage: '>=10.0.0' },
      { nom: '@types/node', plage: '>=23' },
    ])
  })

  it('échoue sur un ignore sans plage de versions, que la veille ne saurait pas contrôler', () => {
    const yaml = `      - dependency-name: "eslint"
        update-types: ["version-update:semver-major"]
      - dependency-name: "typescript"
        versions: [">=6.1.0"]
`
    expect(() => veille.lireIgnores(yaml)).toThrow(/eslint/)
  })

  it('sait contrôler tous les ignore du dépôt', () => {
    const ignores = veille.lireIgnores(readFileSync('.github/dependabot.yml', 'utf8'))
    expect(ignores.map(({ nom }: { nom: string }) => nom)).toEqual(['@types/node', 'typescript'])
  })
})

describe('avecVersion', () => {
  it('remplace la plage du paquet sans modifier l’original', () => {
    const pkg = { dependencies: { next: '16' }, devDependencies: { eslint: '^9' } }
    expect(veille.avecVersion(pkg, 'eslint', '>=10')).toEqual({
      dependencies: { next: '16' },
      devDependencies: { eslint: '>=10' },
    })
    expect(pkg.devDependencies.eslint).toBe('^9')
  })

  it('échoue si le paquet n’est plus une dépendance directe', () => {
    expect(() => veille.avecVersion({ dependencies: {} }, 'eslint', '>=10')).toThrow(/eslint/)
  })
})

describe('constatBlocage', () => {
  const ignore = { nom: 'eslint', plage: '>=10.0.0' }
  const peers = (contenu: object) => ({ '.': { bad: {}, missing: {}, conflicts: [], ...contenu } })

  it('se tait tant qu’un paquet refuse la version bloquée', () => {
    expect(veille.constatBlocage(ignore, peers({ bad: { eslint: [{ wantedRange: '^9' }] } }))).toBeNull()
  })

  it('signale un blocage levé', () => {
    expect(veille.constatBlocage(ignore, peers({}))).toMatch(/`eslint` >=10\.0\.0.*dependabot\.yml/)
  })

  it('ne tient pas compte des conflits d’un autre paquet', () => {
    expect(veille.constatBlocage(ignore, peers({ bad: { react: [{}] } }))).toMatch(/eslint/)
  })

  it('échoue si pnpm peers check n’a pas répondu', () => {
    expect(() => veille.constatBlocage(ignore, { error: { message: 'panne' } })).toThrow(/eslint/)
  })
})

describe('constatTypesNode', () => {
  it('se tait quand @types/node suit la version de Node exécutée', () => {
    expect(veille.constatTypesNode('22.20.8', '22')).toBeNull()
  })

  it('signale un écart de majeure', () => {
    expect(veille.constatTypesNode('22.20.8', '26')).toMatch(/@types\/node.*22.*26/)
  })
})

describe('constatMajeure', () => {
  const paquet = (time: Record<string, string>) => ({ name: 'vitest', time })
  const constat = (time: Record<string, string>) =>
    veille.constatMajeure('4.1.11', paquet(time), AUJOURDHUI)

  it('signale une majeure stable publiée depuis plus de 30 jours', () => {
    expect(
      constat({ '4.1.12': '2026-10-15T00:00:00Z', '5.0.0': '2026-09-03T00:00:00Z', '5.1.2': '2026-11-25T00:00:00Z' }),
    ).toMatch(/`vitest` 5.*3 septembre 2026.*4\.1\.11/)
  })

  it('laisse 30 jours à Dependabot pour proposer la majeure', () => {
    expect(constat({ '5.0.0': '2026-12-20T00:00:00Z' })).toBeNull()
  })

  it('ignore les préversions et les entrées qui ne sont pas des versions', () => {
    expect(
      constat({ created: '2020-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z', '5.0.0-rc.1': '2026-08-11T00:00:00Z' }),
    ).toBeNull()
  })

  it('ne signale qu’une ligne, pour la majeure la plus récente', () => {
    const resultat = constat({ '5.0.0': '2025-01-01T00:00:00Z', '10.0.0': '2026-01-01T00:00:00Z' })
    expect(resultat).toMatch(/`vitest` 10/)
  })

  it('échoue si le registre ne donne pas les dates de publication', () => {
    expect(() => veille.constatMajeure('4.1.11', { name: 'vitest', time: undefined }, AUJOURDHUI)).toThrow(/vitest/)
  })
})

describe('lancer', () => {
  const node = (code: string, options = {}) => veille.lancer('node', ['-e', code], options)

  it('coupe une commande trop longue, même si elle a commencé à répondre', async () => {
    const lente = 'console.log("{}"); setTimeout(() => {}, 5000)'
    await expect(node(lente, { delai: 300, jsonMalgreEchec: true })).rejects.toThrow(/délai/)
  })

  it('rend la sortie d’une commande en échec quand elle est attendue', async () => {
    const echec = 'console.log("{}"); process.exitCode = 1'
    await expect(node(echec, { jsonMalgreEchec: true })).resolves.toBe('{}\n')
    await expect(node(echec)).rejects.toThrow(/node/)
  })
})

describe('executerControles', () => {
  it('poursuit après un contrôle en panne et conserve son erreur', async () => {
    const resultat = await veille.executerControles([
      () => 'a',
      () => Promise.reject(new Error('panne')),
      async () => ['b', null],
      () => null,
    ])
    expect(resultat.constats).toEqual(['a', 'b'])
    expect(resultat.erreurs).toEqual([new Error('panne')])
  })
})

describe('redigerRapport', () => {
  it('est vide quand il n’y a rien à signaler', () => {
    expect(veille.redigerRapport([], 0)).toBe('')
  })

  it('liste les constats', () => {
    expect(veille.redigerRapport(['un', 'deux'], 0)).toMatch(/- un\n- deux\n/)
    expect(veille.redigerRapport(['un'], 0)).not.toMatch(/incomplet/)
  })

  it('prévient que le rapport est incomplet quand un contrôle est en panne', () => {
    expect(veille.redigerRapport(['un'], 2)).toMatch(/incomplet.*2/)
  })

  it('n’ouvre pas d’issue pour une panne seule : l’échec du workflow suffit', () => {
    expect(veille.redigerRapport([], 1)).toBe('')
  })
})
