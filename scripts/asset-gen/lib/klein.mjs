// FLUX.2 klein 4B as a sprite editor: it redraws a finished sprite with one change ("remove the ground shadow", "a club
// instead of the sword") and leaves the rest nearly as it was. It is not a generator here: from text it doubles weapons
// and loses spider legs, and with our sprites as style references it copies their content (docs/systems/asset-pipeline.md).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import sharp from 'sharp'
import { backdropClash, BACKDROPS, key, pixelate, quantize, trim, upscale } from './postprocess.mjs'
import { qcCandidate } from './qc.mjs'
import { makeSheet } from './sheet.mjs'
import { ZIMAGE_CLIP } from './zimage.mjs'

export const KLEIN_UNET = 'flux-2-klein-4b-fp8.safetensors'
export const KLEIN_VAE = 'flux2-vae.safetensors'
const SIZE = 1024
const MARGIN = 48 // px of backdrop kept free around the sprite, room for a longer weapon
const KEEP_DISTANCE = 60 // RGB distance under which an art pixel counts as unchanged and keeps its original colour
const MAX_COLORS = 32

/** Graph for one 1024² edit of `image` (base64 PNG): 4 steps at cfg 1 (distilled model). */
export function buildKleinGraph({ prompt, image, seed }) {
    return {
        unet: { class_type: 'UNETLoader', inputs: { unet_name: KLEIN_UNET, weight_dtype: 'default' } },
        clip: { class_type: 'CLIPLoader', inputs: { clip_name: ZIMAGE_CLIP, type: 'flux2', device: 'default' } },
        vae: { class_type: 'VAELoader', inputs: { vae_name: KLEIN_VAE } },
        image: { class_type: 'ETN_LoadImageBase64', inputs: { image } },
        imageLatent: { class_type: 'VAEEncode', inputs: { pixels: ['image', 0], vae: ['vae', 0] } },
        prompt: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['clip', 0] } },
        noPrompt: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['prompt', 0] } },
        positive: { class_type: 'ReferenceLatent', inputs: { conditioning: ['prompt', 0], latent: ['imageLatent', 0] } },
        negative: { class_type: 'ReferenceLatent', inputs: { conditioning: ['noPrompt', 0], latent: ['imageLatent', 0] } },
        guider: { class_type: 'CFGGuider', inputs: { model: ['unet', 0], positive: ['positive', 0], negative: ['negative', 0], cfg: 1 } },
        noise: { class_type: 'RandomNoise', inputs: { noise_seed: seed } },
        solver: { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
        sigmas: { class_type: 'Flux2Scheduler', inputs: { steps: 4, width: SIZE, height: SIZE } },
        latent: { class_type: 'EmptyFlux2LatentImage', inputs: { width: SIZE, height: SIZE, batch_size: 1 } },
        sampler: { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['noise', 0], guider: ['guider', 0], sampler: ['solver', 0], sigmas: ['sigmas', 0], latent_image: ['latent', 0] } },
        decode: { class_type: 'VAEDecode', inputs: { samples: ['sampler', 0], vae: ['vae', 0] } },
        save: { class_type: 'PreviewImage', inputs: { images: ['decode', 0] } },
    }
}

const rgba = async (buf) => {
    const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    return { data, width: info.width, height: info.height }
}

/** Output px per art pixel: 2 when the image is made of uniform 2×2 blocks (enemies, portraits), else 1 (items). */
function artPixelOf({ data, width, height }) {
    if (width % 2 || height % 2) return 1
    for (let y = 0; y < height; y += 2) {
        for (let x = 0; x < width; x += 2) {
            const at = (px, py) => data.readUInt32LE((py * width + px) * 4)
            if (at(x, y) !== at(x + 1, y) || at(x, y) !== at(x, y + 1) || at(x, y) !== at(x + 1, y + 1)) return 1
        }
    }
    return 2
}

/**
 * Lays a sprite out for the editor: every art pixel becomes a `scale`² block on a flat 1024² backdrop, and the block
 * grid is remembered, so `finishEdit` can read the result back art pixel by art pixel.
 */
export async function prepareEdit(sprite) {
    const full = await rgba(sprite)
    let transparent = false
    for (let i = 3; i < full.data.length && !transparent; i += 4) transparent = full.data[i] < 128
    if (!transparent) throw new Error('--edit needs a sprite with a transparent background (backgrounds are repaired with edit.mjs)')
    const artPixel = artPixelOf(full)
    const cells = await sharp(sprite).ensureAlpha().resize(full.width / artPixel, full.height / artPixel, { kernel: 'nearest' }).png().toBuffer()
    const width = full.width / artPixel, height = full.height / artPixel
    const scale = Math.floor((SIZE - 2 * MARGIN) / Math.max(width, height))
    if (scale < 1) throw new Error(`--edit: the sprite is ${full.width}×${full.height}, larger than the ${SIZE} px canvas`)
    // whole blocks left of and above the sprite, so the grid covers new parts outside its box too
    const columns = Math.floor(SIZE / scale), rows = columns
    const left = Math.floor((columns - width) / 2), top = Math.floor((rows - height) / 2)
    const clash = { magenta: await backdropClash(cells, 'magenta'), green: await backdropClash(cells, 'green') }
    const backdrop = clash.magenta <= clash.green ? 'magenta' : 'green'
    const [r, g, b] = BACKDROPS[backdrop].rgb
    const block = await sharp(cells).resize(width * scale, height * scale, { kernel: 'nearest' }).png().toBuffer()
    const canvas = await sharp({ create: { width: SIZE, height: SIZE, channels: 3, background: { r, g, b } } })
        .composite([{ input: block, left: left * scale, top: top * scale }])
        .png()
        .toBuffer()
    return { canvas, cells, artPixel, scale, columns, rows, left, top, backdrop }
}

/** Marks the parts of `mask` that are a real change: within one cell of a full 2×2 block. A one-cell rim is resampling noise. */
function solidParts(mask, width, height) {
    const solid = new Uint8Array(mask.length)
    for (let y = 0; y < height - 1; y++) {
        for (let x = 0; x < width - 1; x++) {
            const p = y * width + x
            if (!(mask[p] && mask[p + 1] && mask[p + width] && mask[p + width + 1])) continue
            for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 2); ny++) {
                for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 2); nx++) {
                    if (mask[ny * width + nx]) solid[ny * width + nx] = 1
                }
            }
        }
    }
    return solid
}

/**
 * Turns the editor's 1024² output back into a sprite on the original's art-pixel grid. The model shifts colours a
 * little everywhere, so art pixels it barely changed keep their original colour, and a one-cell rim that came or went
 * is ignored: only the asked change differs from the original.
 */
export async function finishEdit(raw, { cells, artPixel, scale, columns, rows, left, top, backdrop }) {
    const cut = await key(raw, { backdrop, erode: 1 })
    const grid = await sharp(cut).extract({ left: 0, top: 0, width: columns * scale, height: rows * scale }).png().toBuffer()
    const edited = await rgba(await quantize(await pixelate(grid, { grid: columns }), { colors: MAX_COLORS }))
    const original = await rgba(
        await sharp({ create: { width: columns, height: rows, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
            .composite([{ input: cells, left, top }])
            .png()
            .toBuffer(),
    )
    const count = columns * rows
    const was = (p) => original.data[p * 4 + 3] >= 128, is = (p) => edited.data[p * 4 + 3] >= 128
    const removed = solidParts(Uint8Array.from({ length: count }, (_, p) => (was(p) && !is(p) ? 1 : 0)), columns, rows)
    const added = solidParts(Uint8Array.from({ length: count }, (_, p) => (!was(p) && is(p) ? 1 : 0)), columns, rows)
    const out = Buffer.alloc(count * 4)
    for (let p = 0; p < count; p++) {
        const i = p * 4
        let source = null
        if (was(p) && is(p)) {
            const distance = Math.hypot(...[0, 1, 2].map((c) => original.data[i + c] - edited.data[i + c]))
            source = distance < KEEP_DISTANCE ? original : edited
        } else if (was(p) && !removed[p]) source = original
        else if (added[p]) source = edited
        if (source) source.data.copy(out, i, i, i + 3), (out[i + 3] = 255)
    }
    const png = await sharp(out, { raw: { width: columns, height: rows, channels: 4 } }).png().toBuffer()
    return upscale(await trim(png), { factor: artPixel })
}

/**
 * Draws `count` edits of `sprite` (one per seed, seed + i) into `.tmp-gen/edit-<name>/` with a sheet (the original on
 * top) and a meta.json, so `--pick N --slug edit-<name>` writes one to `target`.
 * @returns {Promise<object>} the JSON result printed on stdout
 */
export async function editSprite({ comfy, sprite, instruction, target = sprite, seed, count = 3, tag, tmpDir, root }) {
    const file = resolve(root, sprite)
    if (!existsSync(file)) throw new Error(`Sprite not found: ${sprite}`)
    const original = readFileSync(file)
    const layout = await prepareEdit(original)
    const slug = `edit-${basename(target, extname(target))}${tag ? `-${tag}` : ''}`
    const dir = join(tmpDir, slug)
    mkdirSync(dir, { recursive: true })
    const started = Date.now()
    const change = instruction.replaceAll('{backdrop}', layout.backdrop).replace(/[.\s]+$/, '')
    const prompt = `${change}. Keep everything else exactly the same: same subject, pose, colours, pixel art style and flat ${layout.backdrop} background.`
    const candidates = []
    const qc = []
    for (let i = 0; i < count; i++) {
        const [raw] = await comfy.run(buildKleinGraph({ prompt, image: layout.canvas.toString('base64'), seed: seed + i }))
        const candidate = await finishEdit(raw, layout)
        writeFileSync(join(dir, `raw-${i + 1}.png`), raw)
        writeFileSync(join(dir, `candidate-${i + 1}.png`), candidate)
        candidates.push(candidate)
        qc.push({ n: i + 1, ...(await qcCandidate({ raw: candidate, candidate })) })
    }
    const { width, height } = await sharp(original).metadata()
    const sheet = join(dir, 'sheet.png')
    writeFileSync(sheet, await makeSheet({ refs: [original], candidates, target: [width, height], pixel: true, flagged: qc.filter((c) => c.flags.length).map((c) => c.n) }))
    const seconds = Math.round((Date.now() - started) / 100) / 10
    const meta = { slug, kind: 'edit', source: sprite, target, instruction, seed, count, backdrop: layout.backdrop, seconds, qc }
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2))
    return { ...meta, candidates: candidates.map((_, i) => join(dir, `candidate-${i + 1}.png`)), sheet }
}
