// Style Family registry. A family is the named art recipe every generated asset belongs to: how to prompt it,
// which references anchor its look, the SDXL-native generation size, and the post-process chain that turns the
// raw generation into game-ready art. Agents only ever supply the subject (content); everything here is style.
//
// Per family:
//   engine      'zimage' => Z-Image draws it from the text alone (default: SDXL). Such a family takes no control, source,
//               reference strength or negative (ZIMAGE_UNSUPPORTED); its references only show the style on the sheet
//   backdrop    zimage only: the flat colour the prompt asks for and the `key` post step cuts out
//   checkpoint  installed SDXL checkpoint (the diffusion model for engine 'zimage')
//   stylePrompt appended to the subject; negative is the negative prompt
//   references  repo paths conditioning the IP-Adapter (style transfer)
//   gen         [w, h] SDXL-native generation size
//   target      [w, h] final asset size (must match FAMILY_TARGETS)
//   pixel       true => pixel-art family: nearest-neighbour refs/sheet scaling
//   refBackground [r, g, b] refs are flattened onto; match the prompted keyout background so style transfer keeps it flat
//   tiers       size-tier table (enemy-pixel): `target` is then the 256 cap and post params may use the tokens
//               $tier (longer side px), $factor (px per art pixel), $grid (art pixels on the longer side), $inner (grid minus outline)
//   alpha       true => transparent asset, false => fully opaque
//   post        ordered [step, params] list, see lib/postprocess.mjs
//   ipWeight    IP-Adapter strength; sampler overrides steps/cfg/sampler_name/scheduler
//   layer       true => LayerDiffuse generates real alpha (needs `lora: false`, a plain style prompt, and an `alpha` post step in place of `matte`)
//   lora        false => no Hyper-SDXL 8-step LoRA (full-step sampling)

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ZIMAGE_UNET } from './lib/zimage.mjs'

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** The agreed final size per family. Registry validation fails if an entry drifts from this table. */
export const FAMILY_TARGETS = {
    'item-pixel': [48, 48],
    'zone-pixel': [832, 1664], // zone Scene size (docs/systems/scene.md)
    'town-painterly': [1376, 566], // building Scene size (docs/systems/scene.md)
    'portrait-pixel': [256, 256],
    'skill-icon': [256, 256],
    'map-painterly': [1344, 752], // a 672×376 map window drawn at 2× (map-window.mjs scales it back)
    'enemy-pixel': [256, 256], // hard cap on the longer side; the real size comes from the Size tier
    'enemy-sdxl': [256, 256],
}

/** Size tier -> longer side in px (CONTEXT.md: Size tier). 256 is the hard cap. */
export const SIZE_TIERS = { tiny: 96, small: 144, medium: 192, large: 256 }
export const DEFAULT_TIER = 'medium'

// The user-approved sprites, frozen as copies: a reference must never point at a live src/assets file, because
// regenerating overwrites it and one bad sprite (the troll's grey slab) would then leak into every later generation.
const ENEMY_REFS = ['goat', 'gnollScout', 'giantEagle', 'deer', 'canopyBandit', 'bandit', 'wolf'].map((n) => `scripts/asset-gen/refs/enemy/${n}.png`)

const ANATOMY_NEGATIVE = 'extra limbs, extra legs, extra arms, missing limbs, bad anatomy, deformed, mutated, disfigured, duplicate, two heads, multiple heads, floating body parts, fused bodies, cropped, character sheet, turnaround, multiple views, collage, ground, floor, platform, pedestal'
// A weapon should be one rigid object in one hand: SDXL otherwise doubles it or merges two (a blade that turns into a bow)
const WEAPON_NEGATIVE = 'two weapons, double weapon, merged weapons, bent blade, broken weapon'
// SDXL tends to draw the subject twice (a second rat under the first) unless it is told it is alone
const SINGLE_NEGATIVE = 'two animals, pair of animals, group of creatures, several creatures, second creature, duplicate creature, two of the same creature'
// The sprite stands alone: no mound, grass, soil or puddle under it (moss and roots in a prompt became a dirt mound)
const ENVIRONMENT_NEGATIVE = 'grass, dirt mound, soil, rocks at the feet, puddle, ground patch, base under the feet, scenery'
const GRITTY_NEGATIVE = 'cute, chibi, kawaii, plush toy, cartoon, mascot, big round eyes, childish, cheerful'
const NEGATIVE_BASE = 'text, watermark, signature, frame, border, ui, blurry, photo, 3d render'

const ITEM_REFS = ['cheese', 'machete', 'vialOfWater', 'stone', 'fish', 'wolfFangs'].map((n) => `scripts/asset-gen/refs/item/${n}.png`)
/** Every family reference must be a frozen copy under this folder (registry validation enforces it). */
export const REFS_DIR = 'scripts/asset-gen/refs/'

export const FAMILIES = {
    'item-pixel': {
        description: '48×48 transparent pixel-art item icon',
        checkpoint: 'zavychromaxl_v80.safetensors',
        stylePrompt:
            'pixel art game item icon, single object centred, dark outline, limited colour palette, crisp hard pixels, ' +
            'plain flat solid light grey background',
        negative: `${NEGATIVE_BASE}, realistic, multiple objects, ground shadow, gradient background, anti-aliased, smooth shading`,
        references: ITEM_REFS,
        gen: [1024, 1024],
        target: [48, 48],
        pixel: true,
        alpha: true,
        refBackground: [200, 200, 200],
        // Grid 46 inside a 48 canvas leaves the 1px outline room; outline runs before quantize so its colour
        // is part of the palette and the colour budget holds for the finished asset.
        post: [
            ['matte'],
            ['trim'],
            ['pixelate', { grid: 46, width: 48, height: 48 }],
            ['outline', { px: 1 }],
            ['quantize', { colors: 24 }],
        ],
        ipWeight: 0.5,
        sampler: { steps: 8, cfg: 5.5, sampler_name: 'euler', scheduler: 'sgm_uniform' },
    },
}

export const ENEMY_ART_PIXEL = 2

// Art-pixel size is fixed (2 output px, matching the legacy ~69×113 sprites shown at half size), so a smaller
// tier simply has fewer art pixels. Outline and palette are applied on the cell grid, then blocks are scaled up.
const ENEMY_PIXELS = [
    ['trim'],
    ['pixelate', { grid: '$inner', pad: 1 }],
    ['outline', { px: 1 }],
    ['quantize', { colors: 32 }],
    ['upscale', { factor: '$factor' }],
]

FAMILIES['enemy-pixel'] = {
    description: 'transparent pixel-art enemy sprite drawn by Z-Image, ≤256 on the longer side by Size tier, natural aspect',
    engine: 'zimage',
    checkpoint: ZIMAGE_UNET,
    // "16-bit" or "retro" gives blocky cartoon figures; asking for fine pixels and realistic proportions matches the shipped set
    stylePrompt:
        'Highly detailed pixel art enemy sprite for a gritty dark fantasy RPG, fine pixels, realistic proportions, rich shading, ' +
        'muted natural colours, dark outline. Whole body visible with margin.',
    negative: '', // cfg 1: the model has no negative prompt
    references: ENEMY_REFS,
    backdrop: 'magenta',
    gen: [1024, 1024],
    target: [256, 256],
    tiers: SIZE_TIERS,
    artPixel: ENEMY_ART_PIXEL,
    pixel: true,
    alpha: true,
    refBackground: [200, 200, 200],
    post: [['key', { backdrop: 'magenta' }], ...ENEMY_PIXELS],
    sampler: { steps: 8 },
}

FAMILIES['enemy-sdxl'] = {
    description: 'enemy sprite by SDXL + LayerDiffuse: for jobs that need a control image, a weapon overlay or a source repaint (spiders, crabs)',
    checkpoint: 'zavychromaxl_v80.safetensors',
    // LayerDiffuse was trained against the plain SDXL model: with the Hyper LoRA, or with setting words such as "dark
    // fantasy" or a prompted background, its alpha comes out as garbage. Keep this prompt plain.
    stylePrompt: 'clean bright pixel art game sprite, flat colours, bold dark outline, simple shading with highlights, limited colour palette, isolated, no background',
    negative: `${NEGATIVE_BASE}, realistic, multiple characters, ground shadow, gradient background, anti-aliased, smooth shading, ${GRITTY_NEGATIVE}, ${ANATOMY_NEGATIVE}, ${WEAPON_NEGATIVE}, ${SINGLE_NEGATIVE}, ${ENVIRONMENT_NEGATIVE}`,
    references: ENEMY_REFS,
    gen: [1024, 1024],
    target: [256, 256],
    tiers: SIZE_TIERS,
    artPixel: ENEMY_ART_PIXEL,
    pixel: true,
    alpha: true,
    layer: true,
    lora: false,
    refBackground: [200, 200, 200],
    // `alpha` cleans the LayerDiffuse alpha; a job without `layer` (a `source` repaint) swaps it back to `matte`.
    // `unshadow` drops the opaque grey ground shadow LayerDiffuse paints under the feet.
    post: [
        ['alpha'],
        ['unshadow'],
        ...ENEMY_PIXELS,
    ],
    // 0.5 left about half of the troll candidates with an opaque backdrop slab (LayerDiffuse alpha fails when the
    // references pull too little); 0.8 and 1.0 gave none in 16. 0.8 keeps more of the subject's own colour.
    ipWeight: 0.8,
    sampler: { steps: 25, cfg: 6, sampler_name: 'dpmpp_2m', scheduler: 'sgm_uniform' },
}

FAMILIES['zone-pixel'] = {
    description: '832×1664 opaque pixel-art zone landscape (vertical battle background)',
    checkpoint: 'zavychromaxl_v80.safetensors',
    stylePrompt:
        'pixel art game background, side-view landscape scene, no characters, no text, detailed environment, ' +
        'limited colour palette, crisp hard pixels, atmospheric depth',
    negative: `${NEGATIVE_BASE}, realistic, characters, people, creatures, ui, anti-aliased, smooth gradient, photograph`,
    references: ['plains-vertical', 'horseshoeBeach-vertical', 'the-long-path-vertical'].map((n) => `scripts/asset-gen/refs/zone/${n}.png`),
    gen: [704, 1408],
    target: [832, 1664],
    pixel: true,
    alpha: false,
    // Generate at the nearest SDXL-native size, cover up to the exact asset size, then 4×4 blocks = one art pixel.
    post: [
        ['cover', { width: 832, height: 1664 }],
        ['pixelate', { block: 4 }],
        ['quantize', { colors: 48 }],
    ],
    ipWeight: 0.7,
    sampler: { steps: 8, cfg: 5.5, sampler_name: 'euler', scheduler: 'sgm_uniform' },
}

FAMILIES['town-painterly'] = {
    description: '1376×566 opaque inked cartoon illustration (town / building background, laHarpar look)',
    checkpoint: 'zavychromaxl_v80.safetensors',
    stylePrompt:
        'hand-drawn fantasy town illustration, bold dark ink outlines, flat cel colouring with soft shading, muted earthy palette, ' +
        'elevated three-quarter view looking down on the scene, weathered wooden buildings, no text, wide composition',
    negative: `${NEGATIVE_BASE}, realistic, people, figures, characters, pixel art, low detail, ui, painterly, photorealistic, dramatic god rays, volumetric light, neon, oversaturated`,
    // frozen copies of the approved backgrounds (laHarpar's inked look, Mawood's dark twilight); never live src/assets files
    references: ['laHarpar', 'mawood'].map((n) => `scripts/asset-gen/refs/background/${n}.png`),
    gen: [1536, 640],
    target: [1376, 566],
    pixel: false,
    alpha: false,
    // Generate at the nearest SDXL-native size and cover to the exact asset size (a downscale and 7px crop, no distortion).
    post: [['cover', { width: 1376, height: 566 }], ['shave', { px: 4 }]],
    ipWeight: 0.7,
    sampler: { steps: 8, cfg: 5.5, sampler_name: 'euler', scheduler: 'sgm_uniform' },
}

FAMILIES['portrait-pixel'] = {
    description: '256×256 transparent pixel-art character bust (2× chunky pixels, not the Corwin ink style)',
    checkpoint: 'zavychromaxl_v80.safetensors',
    stylePrompt:
        'dark fantasy pixel art character portrait, realistic proportions, medieval clothing, head and shoulders bust, facing the viewer, dark outline, limited colour palette, ' +
        'crisp hard pixels, plain flat solid light grey background',
    negative: `${NEGATIVE_BASE}, full body, multiple characters, gradient background, anti-aliased, smooth shading, ink drawing, sketch, ${GRITTY_NEGATIVE}, modern clothing, hoodie, zipper, t-shirt, sneakers, ${ANATOMY_NEGATIVE}`,
    // frozen copies of six shipped busts in one consistent gritty look (Elara's anime face is left out on purpose)
    references: ['laHarparJosh', 'laHarparMarvin', 'laHarparTrader', 'mawoodBrenn', 'mawoodElarion', 'mawoodFinn'].map((n) => `scripts/asset-gen/refs/portrait/${n}.png`),
    gen: [1024, 1024],
    target: [256, 256],
    pixel: true,
    alpha: true,
    refBackground: [200, 200, 200],
    // 128-cell square canvas (126 art pixels + 1-cell outline room each side), scaled 2× so pixels are chunky.
    post: [
        ['matte', { pad: 96 }],
        ['trim'],
        ['pixelate', { grid: 126, pad: 1, width: 128, height: 128 }],
        ['outline', { px: 1 }],
        ['quantize', { colors: 32 }],
        ['upscale', { factor: 2 }],
    ],
    ipWeight: 0.5,
    sampler: { steps: 8, cfg: 5.5, sampler_name: 'euler', scheduler: 'sgm_uniform' },
}

FAMILIES['skill-icon'] = {
    description: '256×256 inked cartoon skill-tree tile: full-frame scene, rounded corners, dark rim',
    checkpoint: 'zavychromaxl_v80.safetensors',
    stylePrompt:
        'hand-drawn game skill icon, one bold subject filling the frame, close-up, thick dark ink outlines, flat cel colouring with scratchy hatching, ' +
        'thin pale glow around the subject, textured single-colour painted background, no text',
    negative: `${NEGATIVE_BASE}, realistic, pixel art, multiple subjects, busy scene, landscape, tiny subject, photorealistic, smooth gradient, vignette, dark border, ${ANATOMY_NEGATIVE}`,
    // frozen copies of the hand-made 256px skill icons (the 512px ones are a different, painterly set); never live src/assets files
    references: ['attackPower', 'attackSpeed', 'knowledge', 'critChance', 'weaknesses', 'autoWaveProgression', 'overkill'].map((n) => `scripts/asset-gen/refs/skill/${n}.png`),
    gen: [1024, 1024],
    target: [256, 256],
    pixel: false,
    // the corners are cut transparent by `tile`, but the frame is otherwise opaque: no cutout QC
    alpha: false,
    // The model paints its own dark vignette ~40-60px into the 1024 frame: shave it off, then add the refs' faint rim (outer 8px at ~0.7).
    post: [['shave', { px: 48 }], ['cover', { width: 256, height: 256 }], ['tile', { radius: 20, rim: 8, shade: 0.7 }]],
    ipWeight: 0.7,
    sampler: { steps: 8, cfg: 5.5, sampler_name: 'euler', scheduler: 'sgm_uniform' },
}

FAMILIES['map-painterly'] = {
    description: 'world-map window: a 672×376 part of the map drawn at 2× (1344×752) as an inpaint of its edge (map-window.mjs prep/compose)',
    checkpoint: 'zavychromaxl_v80.safetensors',
    // Without "directly overhead" and the horizon negatives SDXL paints a valley landscape with mountains on a horizon.
    // Ground colour goes in the subject ("lush green grassland", "dark burnt forest"): the style prompt is shared by every region.
    stylePrompt:
        'fantasy world map seen from directly overhead, orthographic top-down map view, flat map with no horizon, thick black ink outlines, ' +
        'large dense forests made of many tiny inked trees packed together, small grey mountains with ink hatching seen from above, ' +
        'clear blue water with darker ink-lined shores, thin pale dirt roads, soft watercolour shading, no text, no labels',
    negative: `${NEGATIVE_BASE}, realistic, pixel art, lettering, labels, place names, compass rose, map legend, parchment border, parchment edges, torn paper, grid lines, horizon, sky, clouds, distant mountains, landscape painting, panorama, valley view, side view, characters, people, photorealistic, satellite image, neon, sparse scattered trees`,
    // frozen 336² crops of the map at its own scale (never the live source.png): CLIP sees 224 px, so trees and peaks
    // reach it at about the size the 2× window draws them. 752² crops showed it a whole region and the trees came out wrong.
    references: ['forest', 'mountains', 'mixed'].map((n) => `scripts/asset-gen/refs/map/${n}.png`),
    ipWeightType: 'style transfer',
    ipWeight: 0.7,
    // The window is drawn at 2×: at 1× SDXL's VAE (8 px per latent cell) smears the map's 2-4 px ink strokes. The 1344×752
    // frame is exactly the family target, so no post step moves or rescales a pixel the compositor lines up with the map.
    gen: [1344, 752],
    target: [1344, 752],
    pixel: false,
    alpha: false,
    post: [],
    // no Hyper-SDXL LoRA: the Fooocus inpaint patch and 25 full steps keep the ink detail the 8-step LoRA flattened
    lora: false,
    sampler: { steps: 25, cfg: 5.5, sampler_name: 'dpmpp_2m', scheduler: 'karras' },
}

/** Job fields that only mean something to SDXL: a `zimage` family rejects them instead of ignoring them. */
export const ZIMAGE_UNSUPPORTED = ['control', 'weapon', 'controlStrength', 'controlEnd', 'source', 'mask', 'regions', 'blockout', 'denoise', 'refs', 'ipWeight', 'ipWeightType', 'ipCombine', 'negative', 'layer', 'lora', 'cfg', 'sampler']

/** Substitutes the tier tokens in a family's post list. Families without `tiers` pass through unchanged. */
export function resolvePost(family, tier) {
    if (!family.tiers) return family.post
    const px = family.tiers[tier]
    if (!px) throw new Error(`Unknown Size tier "${tier}". Known: ${Object.keys(family.tiers).join(', ')}`)
    const grid = px / family.artPixel
    const tokens = { $tier: px, $factor: family.artPixel, $grid: grid, $inner: grid - 2 }
    return family.post.map(([name, params]) => [name, Object.fromEntries(Object.entries(params ?? {}).map(([k, v]) => [k, tokens[v] ?? v]))])
}

/** Returns the registry problems (empty when valid): missing refs, target drift, malformed post steps. */
export function validateRegistry(families = FAMILIES, root = REPO_ROOT) {
    const problems = []
    for (const [id, f] of Object.entries(families)) {
        const expected = FAMILY_TARGETS[id]
        if (!expected) problems.push(`${id}: not in FAMILY_TARGETS`)
        else if (f.target[0] !== expected[0] || f.target[1] !== expected[1]) problems.push(`${id}: target ${f.target} != planned ${expected}`)
        for (const key of ['checkpoint', 'stylePrompt', 'negative', 'gen', 'target', 'post', 'references']) {
            if (f[key] === undefined) problems.push(`${id}: missing "${key}"`)
        }
        for (const ref of f.references ?? []) {
            if (!existsSync(join(root, ref))) problems.push(`${id}: reference not found: ${ref}`)
            // a live src/assets file changes when it is regenerated, and one bad sprite then leaks into every later job
            if (!ref.startsWith(REFS_DIR)) problems.push(`${id}: reference is not a frozen copy under ${REFS_DIR}: ${ref}`)
        }
        for (const step of f.post ?? []) {
            if (!Array.isArray(step) || typeof step[0] !== 'string') problems.push(`${id}: malformed post step ${JSON.stringify(step)}`)
        }
    }
    return problems
}

/** Throws on an invalid registry so a bad entry fails loudly at load rather than mid-generation. */
export function assertRegistry(families = FAMILIES, root = REPO_ROOT) {
    const problems = validateRegistry(families, root)
    if (problems.length) throw new Error(`Invalid Style Family registry:\n - ${problems.join('\n - ')}`)
}

export function getFamily(id) {
    const family = FAMILIES[id]
    if (!family) throw new Error(`Unknown family "${id}". Known: ${Object.keys(FAMILIES).join(', ')}`)
    return family
}
