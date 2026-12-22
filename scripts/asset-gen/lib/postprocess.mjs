// Pure Buffer -> Buffer post-process steps for generated art (sharp only).
// Every step takes and returns an encoded PNG buffer so family `post` lists can compose them freely.

import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { resolveMattingPaths } from './server-path.mjs'

const run = promisify(execFile)
const mattingPaths = resolveMattingPaths()
export const MATTE_PYTHON = mattingPaths.python
export const MATTE_MODEL = mattingPaths.model
const MATTE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'py', 'matte.py')

const raw = async (buf) => {
    const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    return { data, width: info.width, height: info.height }
}
const png = (data, width, height) => sharp(data, { raw: { width, height, channels: 4 } }).png().toBuffer()

const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 }

/** In-bounds 4-neighbourhood of (x, y) as `[nx, ny]` pairs. */
const neighbours4 = (x, y, width, height) =>
    [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]].filter(([nx, ny]) => nx >= 0 && ny >= 0 && nx < width && ny < height)

/**
 * Corner-seeded BFS flood-fill background remover. Only pixels contiguously connected to a corner by colour
 * similarity become transparent, so a subject colour close to the background is safe unless it touches the frame.
 * Feathering is a box blur on the alpha plane only — never sharp `.blur()` on a raw buffer, which silently
 * promotes it to 3 channels and corrupts alpha byte alignment.
 */
export async function keyout(buf, { threshold = 40, feather = 1 } = {}) {
    const { data, width, height } = await raw(buf)
    const idx = (x, y) => (y * width + x) * 4
    const cornerIdx = idx(0, 0)
    const colourDistance = (i) =>
        Math.hypot(data[i] - data[cornerIdx], data[i + 1] - data[cornerIdx + 1], data[i + 2] - data[cornerIdx + 2])

    const isBg = new Uint8Array(width * height)
    const visited = new Uint8Array(width * height)
    const queue = []
    for (const [x, y] of [[0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1]]) {
        if (!visited[y * width + x]) {
            visited[y * width + x] = 1
            queue.push(x, y)
        }
    }
    for (let qi = 0; qi < queue.length;) {
        const x = queue[qi++]
        const y = queue[qi++]
        isBg[y * width + x] = 1
        for (const [nx, ny] of neighbours4(x, y, width, height)) {
            const np = ny * width + nx
            if (visited[np] || colourDistance(idx(nx, ny)) >= threshold) continue
            visited[np] = 1
            queue.push(nx, ny)
        }
    }

    let alpha = Uint8Array.from(isBg, (v) => (v ? 0 : 255))
    for (let pass = 0; pass < feather; pass++) {
        const next = new Uint8Array(alpha)
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                let sum = 0
                let count = 0
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        const nx = x + dx, ny = y + dy
                        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
                        sum += alpha[ny * width + nx]
                        count++
                    }
                }
                next[y * width + x] = Math.round(sum / count)
            }
        }
        alpha = next
    }
    for (let p = 0; p < width * height; p++) data[p * 4 + 3] = alpha[p]
    return png(data, width, height)
}

/**
 * Cleans a binary mask (1 = subject): drops subject specks smaller than `minArea` pixels and fills background
 * holes (not connected to the border) smaller than `holeArea` pixels, drops subject parts smaller than
 * `keepRatio` × the largest part, then erodes `erode` px so no background-coloured
 * fringe survives. Pure function over a Uint8Array, 8-connected for subject, 4-connected for background.
 */
export function cleanMask(mask, width, height, { minArea, holeArea, erode = 0, keepRatio = 0 }) {
    const label = (value, neighbours, keep) => {
        // returns components of `value` pixels as arrays of indices that satisfy keep(size, touchesBorder)
        const seen = new Uint8Array(width * height)
        for (let start = 0; start < mask.length; start++) {
            if (seen[start] || mask[start] !== value) continue
            const stack = [start]
            const pixels = []
            let border = false
            seen[start] = 1
            while (stack.length) {
                const p = stack.pop()
                pixels.push(p)
                const x = p % width, y = (p - x) / width
                if (x === 0 || y === 0 || x === width - 1 || y === height - 1) border = true
                for (const [dx, dy] of neighbours) {
                    const nx = x + dx, ny = y + dy
                    if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
                    const np = ny * width + nx
                    if (!seen[np] && mask[np] === value) {
                        seen[np] = 1
                        stack.push(np)
                    }
                }
            }
            if (keep(pixels.length, border)) for (const p of pixels) mask[p] = 1 - value
        }
    }
    const four = [[1, 0], [-1, 0], [0, 1], [0, -1]]
    const eight = [...four, [1, 1], [-1, -1], [1, -1], [-1, 1]]
    let largest = 0
    if (keepRatio) label(1, eight, (size) => ((largest = Math.max(largest, size)), false))
    // detached fragments (a floating second head, stray cubs) smaller than keepRatio × the main body are dropped too
    label(1, eight, (size) => size < Math.max(minArea, keepRatio * largest))
    label(0, four, (size, border) => !border && size < holeArea)
    for (let pass = 0; pass < erode; pass++) {
        const next = Uint8Array.from(mask)
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const p = y * width + x
                if (!mask[p]) continue
                if (x === 0 || y === 0 || x === width - 1 || y === height - 1 || four.some(([dx, dy]) => !mask[p + dy * width + dx])) next[p] = 0
            }
        }
        mask.set(next)
    }
    return mask
}

/**
 * Grows the background into the subject mask through pixels whose colour is within `distance` of the background
 * colour (the median colour of everything already masked out). The matting model tends to keep the flat ground
 * shadow / backdrop attached to a subject as part of it; this removes exactly the patches that are bounded by the
 * real background and look like it, and leaves enclosed same-coloured parts (a grey loincloth) alone.
 * `data` is RGBA; `mask` is edited in place.
 */
export function eatAttachedBackground(mask, data, width, height, distance) {
    const channel = (c) => {
        const samples = []
        for (let p = 0; p < mask.length; p += 7) if (!mask[p]) samples.push(data[p * 4 + c])
        samples.sort((x, y) => x - y)
        return samples.length > mask.length / 70 ? samples[samples.length >> 1] : null
    }
    const bg = [channel(0), channel(1), channel(2)]
    if (bg.includes(null)) return mask
    const near = (p) => Math.hypot(data[p * 4] - bg[0], data[p * 4 + 1] - bg[1], data[p * 4 + 2] - bg[2]) < distance
    const stack = []
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const p = y * width + x
            if (mask[p]) continue
            if ((x > 0 && mask[p - 1]) || (x < width - 1 && mask[p + 1]) || (y > 0 && mask[p - width]) || (y < height - 1 && mask[p + width])) stack.push(p)
        }
    }
    while (stack.length) {
        const p = stack.pop()
        const x = p % width, y = (p - x) / width
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const nx = x + dx, ny = y + dy
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
            const np = ny * width + nx
            if (mask[np] && near(np)) {
                mask[np] = 0
                stack.push(np)
            }
        }
    }
    return mask
}

/**
 * Removes the background with a matting model (ISNet via onnxruntime in the ComfyUI venv), which handles pockets
 * between limbs, light subjects on a light background, and ground shadows that colour keying cannot. The mask is
 * thresholded, attached backdrop is eaten (`bgDistance`, 0 = off) and the result cleaned (see cleanMask);
 * area thresholds are fractions of the image area. `pad` replicates the image edge by that many px before matting
 * so a bust cropped by the frame is not mistaken for background along the cut.
 */
export async function matte(buf, { threshold = 128, minArea = 0.001, holeArea = 0.03, keepRatio = 0.2, erode = 1, bgDistance = 34, pad = 0 } = {}) {
    if (!existsSync(MATTE_MODEL)) {
        throw new Error(`Matting model not found at ${MATTE_MODEL}. Download it once: curl -L -o "${MATTE_MODEL}" https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx`)
    }
    const { data, width, height } = await raw(buf)
    const dir = mkdtempSync(join(tmpdir(), 'matte-'))
    try {
        const input = join(dir, 'in.png'), output = join(dir, 'mask.png')
        const padded = pad ? await sharp(buf).extend({ top: pad, bottom: pad, left: pad, right: pad, extendWith: 'copy' }).png().toBuffer() : buf
        writeFileSync(input, padded)
        await run(MATTE_PYTHON, [MATTE_SCRIPT, MATTE_MODEL, input, output], { windowsHide: true, maxBuffer: 1 << 24 })
        let softImage = sharp(readFileSync(output)).greyscale()
        if (pad) softImage = softImage.extract({ left: pad, top: pad, width, height })
        const soft = await softImage.raw().toBuffer()
        const mask = Uint8Array.from(soft, (v) => (v >= threshold ? 1 : 0))
        if (bgDistance) eatAttachedBackground(mask, data, width, height, bgDistance)
        const area = width * height
        cleanMask(mask, width, height, { minArea: Math.round(minArea * area), holeArea: Math.round(holeArea * area), keepRatio, erode })
        for (let p = 0; p < mask.length; p++) data[p * 4 + 3] = mask[p] ? 255 : 0
        return png(data, width, height)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

/**
 * Cleans an alpha channel the generator already produced (LayerDiffuse): thresholds it to 0/255 and runs cleanMask.
 * The replacement for `matte` on transparent generations; no hole fill by default, since a real gap between limbs
 * is transparent in the generation and must stay so.
 */
export async function alpha(buf, { threshold = 128, minArea = 0.001, holeArea = 0, keepRatio = 0.2, erode = 0 } = {}) {
    const { data, width, height } = await raw(buf)
    const mask = new Uint8Array(width * height)
    for (let p = 0; p < mask.length; p++) mask[p] = data[p * 4 + 3] >= threshold ? 1 : 0
    const area = width * height
    cleanMask(mask, width, height, { minArea: Math.round(minArea * area), holeArea: Math.round(holeArea * area), keepRatio, erode })
    for (let p = 0; p < mask.length; p++) data[p * 4 + 3] = mask[p] ? 255 : 0
    return png(data, width, height)
}

/**
 * Removes the cast shadow under the feet. LayerDiffuse paints it as an opaque, flat, grey patch (raw alpha ≥ 224,
 * so no alpha threshold separates it from the body). Seeds are grey pixels in the bottom `seedBand` of the sprite;
 * a flood fill grows through pixels close to the seeds' mean colour, inside the bottom `band` of the sprite. A patch
 * is removed only when it spans at least `minWidth` of the sprite's width, so a grey paw or boot on the bottom row stays.
 * Then specks left at the patch edge are dropped (see cleanMask).
 */
export async function unshadow(buf, { band = 0.14, seedBand = 0.02, tolerance = 30, maxSaturation = 0.3, minWidth = 0.3, minArea = 0.001, keepRatio = 0.2 } = {}) {
    const { data, width, height } = await raw(buf)
    let top = height, bottom = -1, left = width, right = -1
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (data[(y * width + x) * 4 + 3] < 128) continue
            top = Math.min(top, y), bottom = Math.max(bottom, y), left = Math.min(left, x), right = Math.max(right, x)
        }
    }
    if (bottom < 0) return buf
    const h = bottom - top + 1
    const bandTop = bottom - Math.round(h * band)
    const greyAt = (p) => {
        const r = data[p * 4], g = data[p * 4 + 1], b = data[p * 4 + 2]
        const mx = Math.max(r, g, b), luma = 0.3 * r + 0.59 * g + 0.11 * b
        // near-black is the outline, not shadow
        return data[p * 4 + 3] >= 128 && luma > 25 && luma < 160 && (mx - Math.min(r, g, b)) / mx <= maxSaturation
    }
    const seeds = []
    for (let y = bottom - Math.round(h * seedBand); y <= bottom; y++) {
        for (let x = left; x <= right; x++) if (greyAt(y * width + x)) seeds.push(y * width + x)
    }
    if (!seeds.length) return buf
    const mean = [0, 1, 2].map((c) => seeds.reduce((s, p) => s + data[p * 4 + c], 0) / seeds.length)
    const near = (p) => greyAt(p) && Math.hypot(data[p * 4] - mean[0], data[p * 4 + 1] - mean[1], data[p * 4 + 2] - mean[2]) <= tolerance

    const seen = new Uint8Array(width * height)
    const mask = new Uint8Array(width * height)
    for (let p = 0; p < mask.length; p++) mask[p] = data[p * 4 + 3] >= 128 ? 1 : 0
    let removed = false
    for (const seed of seeds) {
        if (seen[seed] || !near(seed)) continue
        const patch = [seed]
        seen[seed] = 1
        let minX = width, maxX = -1
        for (let i = 0; i < patch.length; i++) {
            const p = patch[i], x = p % width, y = (p - x) / width
            minX = Math.min(minX, x), maxX = Math.max(maxX, x)
            for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
                if (nx < 0 || nx >= width || ny < bandTop || ny > bottom) continue
                const q = ny * width + nx
                if (!seen[q] && near(q)) {
                    seen[q] = 1
                    patch.push(q)
                }
            }
        }
        if (maxX - minX + 1 < minWidth * (right - left + 1)) continue
        for (const p of patch) mask[p] = 0
        removed = true
    }
    if (!removed) return buf
    cleanMask(mask, width, height, { minArea: Math.round(minArea * width * height), holeArea: 0, keepRatio, erode: 0 })
    for (let p = 0; p < mask.length; p++) data[p * 4 + 3] = mask[p] ? 255 : 0
    return png(data, width, height)
}

/** Flat backdrops a prompt can ask for, so the subject is cut out by colour (`key`). Green is for purple, pink or magenta subjects. */
export const BACKDROPS = { magenta: { rgb: [255, 0, 255], prompt: 'pure magenta colour #FF00FF' }, green: { rgb: [0, 255, 0], prompt: 'pure green colour #00FF00' } }

/** Hue as a 2D vector (red and blue against green, relative to brightness): a shadow on the backdrop keeps the backdrop's vector. */
const hueVector = (r, g, b) => {
    const max = Math.max(r, g, b) || 1
    return [(r - g) / max, (b - g) / max]
}
const cosine = ([ax, ay], [bx, by]) => (ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by) || 1)

/** Share of the image's solid pixels whose hue would be keyed out with `backdrop`. */
export async function backdropClash(buf, backdrop) {
    const { data } = await raw(buf)
    const nominal = hueVector(...BACKDROPS[backdrop].rgb)
    let solid = 0, clash = 0
    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 128) continue
        solid++
        const hue = hueVector(data[i], data[i + 1], data[i + 2])
        if (Math.hypot(...hue) > 0.35 && cosine(hue, nominal) > 0.9) clash++
    }
    return solid ? clash / solid : 0
}

/**
 * Cuts out a subject drawn on a flat `backdrop`. The model drifts from the asked colour (magenta comes out as pink or
 * purple), so the real hue is sampled from a band near the edges and every pixel of that hue goes, at any brightness:
 * the cast shadow and enclosed pockets (inside a bow, under an arm) with it. A frame the model painted along the edge
 * is dropped too. An image without that backdrop is returned unchanged, which QC then flags as a slab.
 */
export async function key(buf, { backdrop = 'magenta', erode = 2, minArea = 0.0005, keepRatio = 0.02, holeArea = 0 } = {}) {
    const { data, width, height } = await raw(buf)
    const nominal = hueVector(...BACKDROPS[backdrop].rgb)
    const hueAt = (p) => hueVector(data[p * 4], data[p * 4 + 1], data[p * 4 + 2])

    const near = Math.round(Math.min(width, height) * 0.035), far = near * 2
    const band = []
    let bandSize = 0
    for (let y = near; y < height - near; y += 2) {
        for (let x = near; x < width - near; x += 2) {
            if (x >= far && x < width - far && y >= far && y < height - far) continue
            bandSize++
            const hue = hueAt(y * width + x)
            if (Math.hypot(...hue) > 0.35 && cosine(hue, nominal) > 0.7) band.push(hue)
        }
    }
    if (band.length < bandSize / 4) return buf
    const median = (axis) => band.map((hue) => hue[axis]).sort((a, b) => a - b)[band.length >> 1]
    const sampled = [median(0), median(1)]
    const strength = Math.hypot(...sampled)

    const mask = new Uint8Array(width * height)
    for (let p = 0; p < mask.length; p++) {
        const hue = hueAt(p)
        // the hue of a near-black pixel is noise: it is the subject's outline, never backdrop
        const dark = Math.max(data[p * 4], data[p * 4 + 1], data[p * 4 + 2]) < 40
        mask[p] = !dark && cosine(hue, sampled) > 0.965 && Math.hypot(...hue) > strength * 0.55 ? 0 : 1
    }
    dropFrame(mask, width, height)
    cleanMask(mask, width, height, { minArea: 0, holeArea: Math.round(holeArea * mask.length), erode })
    cleanMask(mask, width, height, { minArea: Math.round(minArea * mask.length), holeArea: 0, keepRatio })
    for (let p = 0; p < mask.length; p++) data[p * 4 + 3] = mask[p] ? 255 : 0
    return png(data, width, height)
}

/**
 * Clears a painted frame (a line along the edges, with or without a pale mat outside it) from `mask`: on each side,
 * everything outside the innermost row or column that is solid over nearly its whole length. The subject may touch the
 * frame, so this cuts at the line instead of dropping the connected part.
 */
function dropFrame(mask, width, height) {
    const reach = Math.round(Math.min(width, height) * 0.08)
    /** Rows (or columns) to clear from one side; `at(depth, i)` is the pixel i along the line at that depth. */
    const depthOf = (length, at) => {
        let depth = 0
        for (let d = 0; d < reach; d++) {
            let solid = 0
            for (let i = 0; i < length; i++) solid += mask[at(d, i)]
            if (solid > length * 0.8) depth = d + 1
        }
        return depth
    }
    const top = depthOf(width, (d, i) => d * width + i)
    const bottom = depthOf(width, (d, i) => (height - 1 - d) * width + i)
    const left = depthOf(height, (d, i) => i * width + d)
    const right = depthOf(height, (d, i) => i * width + width - 1 - d)
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (y < top || y >= height - bottom || x < left || x >= width - right) mask[y * width + x] = 0
        }
    }
}

/** Crops to the bounding box of pixels with alpha above `alphaMin`, plus `pad` transparent pixels. */
export async function trim(buf, { alphaMin = 8, pad = 0 } = {}) {
    const { data, width, height } = await raw(buf)
    let minX = width, minY = height, maxX = -1, maxY = -1
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (data[(y * width + x) * 4 + 3] <= alphaMin) continue
            if (x < minX) minX = x
            if (x > maxX) maxX = x
            if (y < minY) minY = y
            if (y > maxY) maxY = y
        }
    }
    if (maxX < 0) return buf
    const cropped = await sharp(buf).extract({ left: minX, top: minY, width: maxX - minX + 1, height: maxY - minY + 1 }).png().toBuffer()
    return pad
        ? sharp(cropped).extend({ top: pad, bottom: pad, left: pad, right: pad, background: TRANSPARENT }).png().toBuffer()
        : cropped
}

/**
 * Area-averages the image down to an art-pixel grid, then scales back up with nearest-neighbour so every art pixel
 * is a crisp block. Two modes:
 *  - `grid`: the longer side becomes `grid` art pixels (aspect kept), plus `pad` transparent cells on every side
 *    (room for the outline). With `width`/`height` the result is exactly that size (subject contained and centred on
 *    transparent); otherwise the cell grid itself is returned.
 *  - `block`: each `block`×`block` output square is one art pixel; dimensions are unchanged.
 * Colour is alpha-weighted so transparent pixels never bleed into the subject; alpha snaps to 0/255 at `alphaCut`.
 */
export async function pixelate(buf, { grid, block, width, height, pad = 0, alphaCut = 128 }) {
    const src = await raw(buf)
    let cellsWide, cellsHigh
    if (block) {
        cellsWide = Math.ceil(src.width / block)
        cellsHigh = Math.ceil(src.height / block)
    } else {
        const scale = grid / Math.max(src.width, src.height)
        cellsWide = Math.max(1, Math.round(src.width * scale))
        cellsHigh = Math.max(1, Math.round(src.height * scale))
    }
    const cells = Buffer.alloc(cellsWide * cellsHigh * 4)
    for (let cy = 0; cy < cellsHigh; cy++) {
        const top = Math.floor((cy * src.height) / cellsHigh)
        const bottom = Math.max(top + 1, Math.floor(((cy + 1) * src.height) / cellsHigh))
        for (let cx = 0; cx < cellsWide; cx++) {
            const left = Math.floor((cx * src.width) / cellsWide)
            const right = Math.max(left + 1, Math.floor(((cx + 1) * src.width) / cellsWide))
            let redSum = 0
            let greenSum = 0
            let blueSum = 0
            let alphaSum = 0
            let pixelCount = 0
            for (let y = top; y < bottom; y++) {
                for (let x = left; x < right; x++) {
                    const i = (y * src.width + x) * 4
                    const weight = src.data[i + 3]
                    redSum += src.data[i] * weight
                    greenSum += src.data[i + 1] * weight
                    blueSum += src.data[i + 2] * weight
                    alphaSum += weight
                    pixelCount++
                }
            }
            const o = (cy * cellsWide + cx) * 4
            if (alphaSum > 0) {
                cells[o] = Math.round(redSum / alphaSum)
                cells[o + 1] = Math.round(greenSum / alphaSum)
                cells[o + 2] = Math.round(blueSum / alphaSum)
            }
            cells[o + 3] = alphaSum / pixelCount >= alphaCut ? 255 : 0
        }
    }
    let small = await png(cells, cellsWide, cellsHigh)
    if (pad) small = await sharp(small).extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer()
    if (block) {
        return sharp(small).resize(src.width, src.height, { kernel: 'nearest', fit: 'fill' }).png().toBuffer()
    }
    if (!width || !height) return small
    return fit(small, { width, height })
}

/** Nearest-neighbour integer up-scale: every art pixel becomes a `factor`×`factor` block. */
export async function upscale(buf, { factor }) {
    const meta = await sharp(buf).metadata()
    return sharp(buf).resize(meta.width * factor, meta.height * factor, { kernel: 'nearest' }).png().toBuffer()
}

/** Reduces to at most `colors` palette entries (no dithering, so pixel art stays flat). */
export function quantize(buf, { colors = 16 } = {}) {
    return sharp(buf).png({ palette: true, colours: colors, dither: 0 }).toBuffer()
}

/**
 * Paints a `color` border on transparent pixels that touch an opaque pixel (4-neighbourhood), `thickness` times.
 * Opaque pixels are never modified, so the silhouette stays intact.
 */
export async function outline(buf, { thickness = 1, color = [24, 16, 32] } = {}) {
    const { data, width, height } = await raw(buf)
    const [red, green, blue] = color
    for (let pass = 0; pass < thickness; pass++) {
        const edge = []
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                if (data[(y * width + x) * 4 + 3] !== 0) continue
                const touchesSubject = neighbours4(x, y, width, height).some(([nx, ny]) => data[(ny * width + nx) * 4 + 3] > 0)
                if (touchesSubject) edge.push((y * width + x) * 4)
            }
        }
        for (const i of edge) {
            data[i] = red
            data[i + 1] = green
            data[i + 2] = blue
            data[i + 3] = 255
        }
    }
    return png(data, width, height)
}

/** Resizes to fill exactly `width`×`height`, cropping the overflow (never distorts). */
export function cover(buf, { width, height }) {
    return sharp(buf).resize(width, height, { fit: 'cover', kernel: 'lanczos3' }).png().toBuffer()
}

/** Drops a `px` border on every side and scales back to the original size: the generator leaves a bright edge row at the top (and a faint one at the bottom) of full-frame images. */
export async function shave(buf, { px = 4 }) {
    const { width, height } = await sharp(buf).metadata()
    return sharp(buf)
        .extract({ left: px, top: px, width: width - 2 * px, height: height - 2 * px })
        .resize(width, height, { kernel: 'lanczos3' })
        .png()
        .toBuffer()
}

/** Scales to fit inside `width`×`height` (nearest, to keep pixel art crisp) and pads with transparency. */
export function fit(buf, { width, height }) {
    return sharp(buf)
        .resize(width, height, { fit: 'contain', kernel: 'nearest', background: TRANSPARENT })
        .png()
        .toBuffer()
}

/**
 * Cuts a full-frame image into the skill-tree tile: anti-aliased rounded corners of `radius` and a `rim` px band
 * along the edge darkened by `shade`, matching the hand-made 256px skill icons (radius 20, ~8px dark rim).
 */
export async function tile(buf, { radius = 20, rim = 8, shade = 0.55 } = {}) {
    const { data, width, height } = await raw(buf)
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4
            // distance inside the rounded rectangle's edge (negative outside)
            const cx = Math.min(Math.max(x + 0.5, radius), width - radius)
            const cy = Math.min(Math.max(y + 0.5, radius), height - radius)
            const inCorner = (x + 0.5 < radius || x + 0.5 > width - radius) && (y + 0.5 < radius || y + 0.5 > height - radius)
            const edge = inCorner
                ? radius - Math.hypot(x + 0.5 - cx, y + 0.5 - cy)
                : Math.min(x + 0.5, y + 0.5, width - x - 0.5, height - y - 0.5)
            data[i + 3] = Math.round(data[i + 3] * Math.min(1, Math.max(0, edge + 0.5)))
            if (edge < rim) for (let c = 0; c < 3; c++) data[i + c] = Math.round(data[i + c] * shade)
        }
    }
    return png(data, width, height)
}

export const STEPS = { matte, alpha, key, unshadow, keyout, trim, pixelate, upscale, quantize, outline, cover, shave, fit, tile }

/** Runs a family `post` list: `[['keyout', {…}], ['trim'], …]`. */
export async function runPipeline(buf, steps) {
    let out = buf
    for (const [name, params] of steps) {
        const step = STEPS[name]
        if (!step) throw new Error(`Unknown post-process step "${name}"`)
        out = await step(out, params)
    }
    return out
}
