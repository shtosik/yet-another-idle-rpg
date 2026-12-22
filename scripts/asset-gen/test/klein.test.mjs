import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { pickCandidate } from '../generate.mjs'
import { buildKleinGraph, editSprite, finishEdit, prepareEdit } from '../lib/klein.mjs'
import { readManifest } from '../lib/manifest.mjs'

const rect = (width, height, background) => ({ create: { width, height, channels: 4, background } })
/** A 40×60 sprite of 2 px art pixels: a green body with a brown stick on its right. */
const sprite = () =>
    sharp(rect(40, 60, { r: 0, g: 0, b: 0, alpha: 0 }))
        .composite([{ input: rect(24, 60, '#3f8f3a'), left: 0, top: 0 }, { input: rect(8, 40, '#7a4a20'), left: 32, top: 0 }, { input: rect(8, 4, '#3f8f3a'), left: 24, top: 20 }])
        .png()
        .toBuffer()
const pixels = async (buf) => {
    const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    return { data, ...info, at: (x, y) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)] }
}

test('klein graph: the sprite conditions both sides, 4 steps at cfg 1, all links valid', () => {
    const g = buildKleinGraph({ prompt: 'remove the shadow', image: 'QUJD', seed: 7 })
    assert.equal(g.image.inputs.image, 'QUJD')
    assert.deepEqual([g.sigmas.inputs.steps, g.guider.inputs.cfg, g.noise.inputs.noise_seed], [4, 1, 7])
    for (const [id, node] of Object.entries(g)) for (const v of Object.values(node.inputs)) if (Array.isArray(v)) assert.ok(g[v[0]], `${id} links to missing ${v[0]}`)
})

test('an edit that changes nothing but the shades returns the sprite pixel for pixel', async () => {
    const original = await sprite()
    const layout = await prepareEdit(original)
    assert.equal(layout.artPixel, 2)
    const shifted = await sharp(layout.canvas).modulate({ brightness: 1.05 }).png().toBuffer()
    const out = await pixels(await finishEdit(shifted, layout))
    const before = await pixels(original)
    assert.deepEqual([out.width, out.height], [40, 60])
    assert.ok(out.data.equals(before.data))
})

test('an edit keeps the rest and shows only the change: a part removed, a part added outside the old box', async () => {
    const layout = await prepareEdit(await sprite())
    const { scale, left, top } = layout
    const cell = (x, y, w, h, colour) => ({ input: rect(w * scale, h * scale, colour), left: (left + x) * scale, top: (top + y) * scale })
    // the stick goes, a blue hat of 6×2 art pixels comes on top of the body
    const edited = await sharp(layout.canvas).composite([cell(12, 0, 8, 30, '#ff00ff'), cell(3, -2, 6, 2, '#3050c0')]).png().toBuffer()
    const out = await pixels(await finishEdit(edited, layout))
    assert.deepEqual([out.width, out.height], [24, 64])
    assert.deepEqual(out.at(10, 2), [0x30, 0x50, 0xc0, 255])
    assert.deepEqual(out.at(10, 30), [0x3f, 0x8f, 0x3a, 255])
})

test('a purple sprite is laid on green, and an opaque image is refused', async () => {
    const purple = await sharp(rect(20, 20, { r: 0, g: 0, b: 0, alpha: 0 })).composite([{ input: rect(10, 10, '#c030c8'), left: 4, top: 4 }]).png().toBuffer()
    assert.equal((await prepareEdit(purple)).backdrop, 'green')
    await assert.rejects(prepareEdit(await sharp(rect(20, 20, '#c030c8')).png().toBuffer()), /transparent background/)
})

test('editSprite writes candidates and a sheet, leaves the sprite alone until --pick, and the pick is recorded', async () => {
    const root = mkdtempSync(join(tmpdir(), 'asset-gen-'))
    const tmpDir = join(root, '.tmp-gen')
    const manifestPath = join(root, 'manifest.json')
    const original = await sprite()
    writeFileSync(join(root, 'goblin.png'), original)
    const seeds = []
    const comfy = {
        run: async (graph) => {
            seeds.push(graph.noise.inputs.noise_seed)
            return [Buffer.from(graph.image.inputs.image, 'base64')]
        },
    }
    const result = await editSprite({ comfy, sprite: 'goblin.png', instruction: 'Remove the shadow.', seed: 3, count: 2, tmpDir, root })
    assert.deepEqual(seeds, [3, 4])
    assert.equal(result.slug, 'edit-goblin')
    assert.ok(existsSync(result.sheet))
    assert.ok(readFileSync(join(root, 'goblin.png')).equals(original))
    pickCandidate({ slug: 'edit-goblin', n: 2, tmpDir, root, manifestPath, date: '2026-05-01' })
    assert.deepEqual(readManifest(manifestPath)['goblin.png'], { edits: [{ instruction: 'Remove the shadow.', seed: 4, date: '2026-05-01' }] })
    await assert.rejects(editSprite({ comfy, sprite: 'none.png', instruction: 'x', seed: 1, tmpDir, root }), /Sprite not found/)
})
