// Tracked manifest: repo-relative target path -> how the accepted asset was made, so a redo is "same entry, new seed
// or edited subject". `--pick` writes the entry. Entries keep unknown fields (e.g. a shiny hue angle) across updates.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { REPO_ROOT } from '../styles.mjs'

export const MANIFEST_PATH = join(REPO_ROOT, 'scripts', 'asset-gen', 'manifest.json')

export function readManifest(path = MANIFEST_PATH) {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
}

/** Writes with sorted keys so the tracked file diffs cleanly. */
export function writeManifest(manifest, path = MANIFEST_PATH) {
    const sorted = Object.fromEntries(Object.keys(manifest).sort().map((k) => [k, manifest[k]]))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(sorted, null, 2) + '\n')
}

const today = () => new Date().toISOString().slice(0, 10)

/** Creates or updates the entry for `target`, preserving fields this call does not own. A new image has no `edits` yet. */
export function recordEntry(target, { family, tier = null, subject, seed, date = today(), recipe }, path = MANIFEST_PATH) {
    const manifest = readManifest(path)
    const { edits, recipe: _old, ...kept } = manifest[target] ?? {}
    manifest[target] = { ...kept, family, tier, subject, seed, date, ...(recipe && { recipe }) }
    writeManifest(manifest, path)
    return manifest[target]
}

/** Appends a `--edit` to `target`'s entry. `from` names the edited sprite when the result went to another file. */
export function recordEdit(target, { source, instruction, seed, date = today() }, path = MANIFEST_PATH) {
    const manifest = readManifest(path)
    const edit = { instruction, seed, date, ...(source !== target && { from: source }) }
    manifest[target] = { ...manifest[target], edits: [...(manifest[target]?.edits ?? []), edit] }
    writeManifest(manifest, path)
    return manifest[target]
}

/** Sets one field on `target`'s entry, creating a partial entry if none exists yet (a later `--pick` fills the rest). */
export function setField(target, field, value, path = MANIFEST_PATH) {
    const manifest = readManifest(path)
    manifest[target] = { ...manifest[target], [field]: value }
    writeManifest(manifest, path)
    return manifest[target]
}
