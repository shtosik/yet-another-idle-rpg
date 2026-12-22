// Z-Image-Turbo. SDXL cannot count limbs (its CLIP text encoder reads prompts as a bag of words); Z-Image reads them
// with a language model and gets body plans, claws and weapons right. Two uses:
//   - a family with `engine: 'zimage'` (enemy-pixel) is drawn by it directly, on a flat backdrop the `key` step cuts out
//   - `--zimage` draws a structure source on white; a person checks it once and freezes it in refs/control, and SDXL
//     repaints it (see `source` in workflow.mjs) or follows its silhouette
// It cannot reliably count many identical thin limbs (spider legs), so check those.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BACKDROPS } from './postprocess.mjs'
import { makeSheet } from './sheet.mjs'

export const ZIMAGE_UNET = 'z_image_turbo_bf16.safetensors'
export const ZIMAGE_CLIP = 'qwen_3_4b_fp8_mixed.safetensors'
export const ZIMAGE_VAE = 'ae.safetensors'
const SIZE = 1024
const SUFFIX = 'Pixel art game sprite, no shadow, plain white background.'

/** Where a frozen structure source lives; `--pick` copies the chosen candidate here. */
export const sourcePathFor = (name) => `scripts/asset-gen/refs/control/${name}-source.png`

/** The full text prompt of a `zimage` family job: subject, family style, and the backdrop its `key` step cuts out. */
export function zimagePrompt({ subject, stylePrompt, backdrop }) {
    return `${subject.replace(/[.\s]+$/, '')}. ${stylePrompt} The background is one flat solid ${BACKDROPS[backdrop].prompt}, no shadow, no ground.`
}

/** Graph for one 1024² image: 8 steps, cfg 1 (distilled model), fp8 weights so it fits next to SDXL. */
export function buildZImageGraph({ prompt, seed, steps = 8 }) {
    return {
        unet: { class_type: 'UNETLoader', inputs: { unet_name: ZIMAGE_UNET, weight_dtype: 'fp8_e4m3fn' } },
        shift: { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['unet', 0], shift: 3 } },
        clip: { class_type: 'CLIPLoader', inputs: { clip_name: ZIMAGE_CLIP, type: 'lumina2', device: 'default' } },
        vae: { class_type: 'VAELoader', inputs: { vae_name: ZIMAGE_VAE } },
        positive: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['clip', 0] } },
        negative: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['positive', 0] } },
        latent: { class_type: 'EmptySD3LatentImage', inputs: { width: SIZE, height: SIZE, batch_size: 1 } },
        sampler: {
            class_type: 'KSampler',
            inputs: {
                seed, steps, cfg: 1, sampler_name: 'res_multistep', scheduler: 'simple', denoise: 1,
                model: ['shift', 0], positive: ['positive', 0], negative: ['negative', 0], latent_image: ['latent', 0],
            },
        },
        decode: { class_type: 'VAEDecode', inputs: { samples: ['sampler', 0], vae: ['vae', 0] } },
        save: { class_type: 'PreviewImage', inputs: { images: ['decode', 0] } },
    }
}

/**
 * Draws `count` structure candidates (one per seed, seed + i) into `.tmp-gen/zimage-<name>/`, with a numbered
 * sheet and a meta.json whose target is the frozen-source path, so `--pick N --slug zimage-<name>` freezes one.
 * @returns {Promise<object>} the JSON result printed on stdout
 */
export async function generateStructure({ comfy, prompt, name, seed, count = 8, tmpDir }) {
    const slug = `zimage-${name}`
    const dir = join(tmpDir, slug)
    mkdirSync(dir, { recursive: true })
    const started = Date.now()
    const candidates = []
    for (let i = 0; i < count; i++) {
        const [image] = await comfy.run(buildZImageGraph({ prompt: `${prompt} ${SUFFIX}`, seed: seed + i }))
        candidates.push(image)
        writeFileSync(join(dir, `candidate-${i + 1}.png`), image)
    }
    const sheet = join(dir, 'sheet.png')
    writeFileSync(sheet, await makeSheet({ refs: [], candidates, target: [SIZE, SIZE], pixel: false }))
    const seconds = Math.round((Date.now() - started) / 100) / 10
    const meta = { slug, kind: 'zimage', family: 'zimage', target: sourcePathFor(name), subject: prompt, seed, count, tier: null, seconds }
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2))
    return { ...meta, candidates: candidates.map((_, i) => join(dir, `candidate-${i + 1}.png`)), sheet }
}
