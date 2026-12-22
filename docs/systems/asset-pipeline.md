# Asset pipeline (`scripts/asset-gen/`)

Generated art comes from one CLI, `scripts/asset-gen/generate.mjs`. You give it a **Style Family**, a target path and a **subject** (what is depicted); the family owns everything about style. See `docs/adr/0001-pixel-art-via-ip-adapter-and-downscale.md` for why pixel art is IP-Adapter + downscale rather than a pixel LoRA.

## How a family works

A family (an entry in `styles.mjs`) is a named art recipe: checkpoint, style prompt, negative prompt, reference images, generation size, final target size and a post-process chain. **`enemy-pixel` is drawn by Z-Image-Turbo** (see Enemy recipe); every other family, and `enemy-sdxl` for enemies that need a control image, by SDXL. An SDXL generation runs:

1. **References** (`lib/refs.mjs`): the family's reference images are flattened onto the family's `refBackground`, nearest-upscaled (pixel families) to 512² and fed to CLIP vision.
2. **Graph** (`lib/workflow.mjs`): checkpoint → Hyper-SDXL 8-step LoRA → IP-Adapter (style transfer from the refs, strength `ipWeight`) → KSampler (8 steps, euler, sgm_uniform) → decode → save. `--no-ref` drops the IP-Adapter branch. Options change the graph: `control` adds a union ControlNet, `source` starts from a frozen image instead of noise (img2img), `layer` adds LayerDiffuse (real transparency), and `lora: false` drops the Hyper LoRA. `enemy-sdxl` has `layer: true, lora: false` and 25 dpmpp_2m steps built in (see SDXL enemy recipe); the other families still use the 8-step Hyper LoRA graph above.
3. **ComfyUI** (`lib/comfy.mjs`): the server is booted if it is not running (detached with `pythonw`, so no console window; pid in `.tmp-gen/comfy.pid`, log in `.tmp-gen/comfy.log`) with `--reserve-vram 2` (2 GB stay free for the desktop; models that do not fit offload to RAM) and left running between calls. `--stop` kills only the process this tool started. A job that runs into the 10-minute timeout is cancelled on the server. Images go to ComfyUI's temp folder, which it empties at start; the kept copies are the raws in `.tmp-gen/<slug>/`.
4. **Post-process** (`lib/postprocess.mjs`): the family's `post` list, e.g. `matte → trim → pixelate → outline → quantize` (`enemy-pixel`: `key → trim → …`; `enemy-sdxl`: `alpha → unshadow → trim → …`). `matte` removes the background with an ISNet matting model (`py/matte.py`, onnxruntime from the ComfyUI venv, ~2 s for 4 images), then thresholds the mask, drops specks, fills small holes and erodes 1 px. With `layer` the generation already has real alpha, so `matte` becomes `alpha` (snap to 0/255, drop specks). `key` cuts out a subject drawn on a flat magenta or green backdrop (see Enemy recipe). The older `keyout` step is not used by any family: it keys whatever colour the corners have, so a background the same colour as the subject (grey on grey, cream fur) leaks into the subject, and pockets between limbs survive.
5. **Sheet** (`lib/sheet.mjs`): `.tmp-gen/<slug>/sheet.png` shows the references on top and the numbered candidates below (4× nearest for pixel families). Read it to choose.

| Family | Target | Style | Alpha |
|---|---|---|---|
| `item-pixel` | 48×48 | pixel art, like `items/cheese.png` | transparent |
| `enemy-pixel` | longer side by Size tier, natural aspect | pixel-art sprite drawn by Z-Image, cut out by colour | transparent |
| `enemy-sdxl` | as `enemy-pixel` | the SDXL + LayerDiffuse sprite, for `control`, `weapon` and `source` jobs (spiders, crabs) | transparent |
| `portrait-pixel` | 256×256 | pixel-art bust, 2× chunky pixels | transparent |
| `zone-pixel` | 832×1664 | pixel-art landscape | opaque |
| `town-painterly` | 1376×566 | inked cartoon illustration (laHarpar look) | opaque |
| `skill-icon` | 256×256 | inked cartoon tile like `skills/attackPower.png`, full-frame scene | opaque, rounded corners cut by `tile` |
| `map-painterly` | 1344×752 | top-down inked world map: a 672×376 window at 2×, inpainted (`map-window.mjs`) | opaque |

**Skill and spell icons** (`skill-icon`): the standard for every new skill node and spell icon (owner decision 2026-10-25; the elemental spells and Mastery icons are good examples, `skills/waterMastery.png` the cleanest emblem). Older icons in `skills/` that don't match (`fireStrike.png` 128 px, `magicDamage.png` and `spellCooldown.png` 512 px painterly) are legacy; don't match new art to them. A matching set (one per element) reads best with the same subject wording and seed, changing only the element.

**Size tier** (enemies): `tiny` 96, `small` 144, `medium` 192, `large` 256 px on the longer side. Pixel density is constant (2 output px per art pixel), so a smaller tier has fewer art pixels. Omitting `--tier` means `medium`, reported as `sizeGuessed: true`.

**Town and building backgrounds** (`town-painterly`): references are frozen copies in `scripts/asset-gen/refs/background/` (`laHarpar`, `mawood`), and a `shave` post step drops the 4 px border because the generator leaves a bright top row. Lessons from the Mawood set: the references pull every result bright, so a dark scene needs the prompt, the negatives and, for a dark exterior, a darkened source repaint (`--source`, denoise about 0.55-0.7, ipWeight 0.4); denoise below about 0.5 keeps the source's values and colours, so recolouring needs more. Prompt wording alone does not remove a lake, sky or pale trunks. No people in backgrounds. Procedural edits (recolouring trunks, darkening haze, clone-patching figures) were done with throwaway sharp scripts after generation.

**Lattice items** (a spider web): the `item-pixel` `matte` step fills enclosed holes, so a web comes out as a slab. SDXL also does not draw one. The web icon was drawn in code (spokes and sagging rings at 48 px, dark outline) and is recorded in the manifest as `procedural`.

## UI diagrams

The equipment paper doll uses `src/assets/img/icons/equipment-body.svg`, a code-drawn decorative silhouette with baked-in panel colors, loaded with `img ngSrc`. It is a layout guide behind the equipment slots rather than generated character art.

The Forge workbench uses a `town-painterly` backdrop under `src/assets/img/ui/`, shipped as PNG like the town backgrounds. Its accepted 1376×768 candidate (made before the family moved to the 1376×566 building Scene size; a regeneration needs a 16:9 run) is resized with Sharp to 960×536 and compressed with a 256-colour palette (`dither: 0.6`, `effort: 10`), reducing it to about 332 KiB for the desktop panel. These export settings are recorded in its manifest entry; darkening and the vignette are CSS layers on the workbench. The plaque's `item-pixel` anvil stays a native 48×48 transparent PNG, displayed at an integer scale with `image-rendering: pixelated`.

## One-time setup

None of this is in git. The server is the one Krita AI Diffusion manages, in `%APPDATA%\krita\ai_diffusion\server\ComfyUI` (below: `<comfy>`).

`matte` needs the model once. From the repo root in PowerShell, download to the path the pipeline actually resolves (including overrides):

```powershell
$matteTarget = node --input-type=module -e "import { resolveMattingPaths } from './scripts/asset-gen/lib/server-path.mjs'; console.log(resolveMattingPaths().model)"
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $matteTarget) | Out-Null
curl.exe -fL -o $matteTarget https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx
```

Server discovery (`lib/server-path.mjs`) checks the standard `%APPDATA%/krita/ai_diffusion/server` then the relocated `D:/AppData/krita/ai_diffusion/server`, requiring ComfyUI and its Python launcher. Set `ASSET_GEN_SERVER_DIR` to select another installation explicitly.

Matting resolves `python.exe` and its model independently: existing roaming files take priority, then relocated files, without requiring ComfyUI or `pythonw.exe`. Missing files default to the selected server directory, so the download command above installs the model where it will be used. `ASSET_GEN_SERVER_DIR` restricts this lookup to the explicit installation; `ASSET_GEN_PYTHON` and `ASSET_GEN_MATTE_MODEL` override the individual paths.

**LayerDiffuse** (transparent generation, `layer`): `git clone https://github.com/huchenlei/ComfyUI-layerdiffuse` into `<comfy>\custom_nodes`, and install its `requirements.txt` into the server venv (the venv is uv-managed). The two models (`layer_xl_transparent_attn` 743 MB, `vae_transparent_decoder` 208 MB) download into `<comfy>\models\layer_model` on first use. A Krita AI Diffusion update can wipe `custom_nodes`; if a job fails with a missing `LayeredDiffusionApply` node, reinstall. The node's own `LayeredDiffusionDecodeRGBA` is broken on current ComfyUI (it calls a `JoinImageWithAlpha` method that no longer exists), so the graph decodes with `LayeredDiffusionDecode`, `InvertMask` and the core `JoinImageWithAlpha` instead.

**Z-Image-Turbo** (`enemy-pixel` and `--zimage`; Apache-2.0), from `https://huggingface.co/Comfy-Org/z_image_turbo/resolve/main/split_files/`:

| File | Into `<comfy>\models\` | Size |
|---|---|---|
| `diffusion_models/z_image_turbo_bf16.safetensors` | `diffusion_models` | 12.3 GB |
| `text_encoders/qwen_3_4b_fp8_mixed.safetensors` | `text_encoders` | 5.6 GB |
| `vae/ae.safetensors` | `vae` | 0.34 GB |

The graph loads the bf16 model with fp8 weights, so it fits a 12 GB card next to SDXL (models swap through system RAM). A 6.2 GB `z_image_turbo_int8_convrot` file exists and its quantisation is one the installed ComfyUI knows; it has not been tried here.

**FLUX.2 klein 4B** (`--edit`; Apache-2.0); it shares the Z-Image text encoder:

| File | Into `<comfy>\models\` | Size |
|---|---|---|
| [`flux-2-klein-4b-fp8.safetensors`](https://huggingface.co/black-forest-labs/FLUX.2-klein-4b-fp8/resolve/main/flux-2-klein-4b-fp8.safetensors) | `diffusion_models` | 4.1 GB |
| [`flux2-vae.safetensors`](https://huggingface.co/Comfy-Org/flux2-dev/resolve/main/split_files/vae/flux2-vae.safetensors) | `vae` | 0.34 GB |

## CLI reference

```
generate --family <id> --target <path> --subject "<text>" [--count 4] [--seed N] [--no-ref] [--tier tiny|small|medium|large] [--control spider|crabFront|quadruped|bipedLean|bipedBulky|…] [--weapon knife|sword|club|axe|spear|staff] [--control-strength X] [--control-end X] [--source <image> [--mask <image>] [--denoise 0.45] --no-layer] [--layer]
generate --make-control <name> --from <image> [--thicken N] [--hand x,y [--grip-angle D] [--weapon-scale S]]
                                             freeze a checked structure image and its silhouette as a control; --hand stores
                                             the weapon anchor (control px) in refs/control/<name>.json
generate --edit <sprite> --instruction "<one change>" [--target <path>] [--count 3] [--seed N] [--tag T]
                                             FLUX.2 klein edits of a finished sprite into .tmp-gen/edit-<name>/ (see Editing a sprite)
generate --zimage "<what to draw>" --name <creature> [--count 8] [--seed N]   Z-Image structure candidates into .tmp-gen/zimage-<creature>/
generate --pick <n> --slug <slug>            copy candidate n to its target and record it in manifest.json (a Z-Image slug freezes
                                             the candidate as refs/control/<creature>-source.png, no manifest entry)
generate --batch jobs.json                   [{family,target,subject,count?,seed?,tier?,tag?,noRef?}], one server boot
generate --estimate-hue <base target>        estimate shinyHue from the existing base + -shiny pair (run BEFORE regenerating)
generate --shiny-of <base target> [--hue N] [--saturation X] [--brightness X]  write <name>-shiny.png beside the base (hue-shifted;
                                             saturation/brightness for low-colour creatures, stored in the manifest)
generate --reprocess --slug <slug>           re-run post-process + sheet over the saved raw-N.png (no GPU)
generate --list-families | --stop
enemy-pixel: takes --count, --seed, --tier, --tag, --style, --steps, --grid, --colors, --erode, --fill-holes and --backdrop magenta|green;
         control, weapon, source, ref, ip-*, negative, layer, cfg and sampler need enemy-sdxl (rejected otherwise)
tuning:  --steps --cfg --sampler --ip-weight --ip-type "<IP-Adapter weight type>" --ip-combine average|concat --grid --colors --tag <suffix>
per job: --ref <repo path> (repeatable; replaces the family references) --style "<prompt>" (replaces the style prompt) --negative "<terms>" (added to the family negative prompt)
         batch fields: refs, style, negative, ipWeight, ipWeightType, ipCombine, control, weapon, controlStrength, controlEnd, source, denoise, layer, lora (false = no Hyper LoRA), steps, cfg, sampler, backdrop
```

Run as `node scripts/asset-gen/generate.mjs …`. Progress goes to stderr, a JSON result to stdout (`slug`, `seed`, `candidates`, `sheet`, `seconds`, `tier`, `sizeGuessed`, `qc`; see Automatic QC). Candidates are written to `.tmp-gen/<slug>/` (gitignored); `--pick` writes the final file. Redo = same target with a new `--seed` or an edited subject; `--pick` overwrites the manifest entry.

`scripts/asset-gen/manifest.json` (tracked) maps target → `{family, tier, subject, seed, date, recipe}` plus `shinyHue` for enemies. `recipe` is what a redo needs besides those: the model and every setting that differs from the family's (control, source, weights, style, …); an SDXL batch shares one seed, so it also has `count` and `pick`. `edits` lists the `--edit` instructions applied since. Entries from before 2026-12-22 have no `recipe`, and their `enemy-pixel` means today's `enemy-sdxl`. Targets under `.tmp-gen/` are never recorded.

## Anatomy and controls

SDXL cannot count limbs. The root cause is its CLIP text encoder, which reads a prompt like a bag of words, so "four legs per side" arrives as a soft hint (research and sources: `docs/analysis/crab-anatomy-generation.md`). Models that read prompts with a language model (Gemini, Z-Image, FLUX.2, Qwen-Image) get body plans right, but SDXL does give correct anatomy when the structure is handed to it. There are two ways to hand it over, both keep SDXL, the golden references and the post-process chain for style:

- **Control image** (`--control <name>`, `lib/controls.mjs`): the union ControlNet fixes the layout while the family still sets the style. Controls are either SVG drawings or frozen images from `refs/control/`, and `CONTROL_TYPES` says which ControlNet mode a control uses (scribble unless listed). Controls: `spider` (frozen silhouette of a checked Z-Image spider, 3/4 front view, four legs per side plus palps), `spiderSketch` and `spiderTop` (hand-drawn skeletons), `crabFront` (frozen line art of a Z-Image crab, line-art mode), `crabFrontSketch` and `crab` (hand-drawn, front and top view), `quadruped` (side view, four legs), `bipedLean` and `bipedBulky` (frozen silhouettes of checked Z-Image figures facing the viewer with empty fists: a wiry goblin-sized humanoid with pointed ears and a hulking troll; both have a hand anchor for `--weapon`, see Weapons), `bulkyAxe` (a hulking ogre gripping an axe on its shoulder, the weapon part of the silhouette), `goblinSack` (a goblin under a sack bigger than itself, club in the free hand) and `goblinPacks` (a goblin under a heap of strapped packs, a stone-sack in one hand; the weapon is part of the silhouette). **A silhouette fixes only the outline**, so colour, markings and texture follow the subject; **line art copies the interior lines too**, so every result is a repaint of that one source (and its plate-like double edges gave crab shells a metallic look). Prefer silhouettes. Top-down views were rejected for spiders (the camera looked wrong in the game); a spider outlined instead of filled reads as extra legs.
- **Source image** (`--source <image> [--denoise 0.45]`): SDXL repaints a frozen image (img2img) instead of starting from noise. At 0.45 the shapes survive and the style comes in; around 0.55 outlines get ragged, above ~0.65 faces and metal return. Z-Image draws the source (`--zimage`), you check its anatomy once, and `--pick` freezes it as `refs/control/<name>-source.png`. The repaint keeps whatever is on the source, so pick one with no face or marks on the shell.

Z-Image gets claws, eye stalks and body plans right but cannot reliably count many identical thin limbs: all 16 spiders of the first test had the wrong leg count (usually 9-10); in a later one 5 of 8 had eight. So spiders use the control image, crabs the source image. For everything else, state the counts in the subject, use `--count 6` (4 is enough for `enemy-pixel`), and reject bad candidates when picking. `matte` also removes backdrop attached to the subject (`bgDistance`), detached fragments and enclosed holes; portraits are edge-padded (`pad: 96`) so a bust cropped by the frame is not masked out along the cut. Raw generations are saved (`raw-<n>.png`), so post-process changes can be applied with `--reprocess`.

## Species recipes

Per-job overrides keep species tuning out of the registry.

**Enemy recipe** (`enemy-pixel`, since 2026-12-22): Z-Image draws the sprite from the text alone, on a flat magenta backdrop (8 steps, about 10 s per candidate, one seed per candidate). It reads the prompt with a language model, so weapons, hands and limb counts mostly come out right: on the same goblin archer and ogre, 4 candidates each, about 3 and 4 were usable against 1 and 1 from SDXL (without a control image). The `key` step then cuts by colour:

- The model drifts from the asked colour (pink, purple), so the backdrop hue is sampled from a band near the edges, not assumed.
- Every pixel of that hue goes, at any brightness, so the cast shadow and enclosed pockets (inside a bow, under an arm) go with it. Near-black pixels stay: they are the outline. A frame painted along the edge is dropped.
- A purple, pink or magenta creature would be eaten: use `--backdrop green`. Lines about as thin as a bowstring are lost.

Known habits: "club" comes out as a mace or hammer (fix it with `--edit`), and two candidates of one prompt look alike, so change the subject rather than the seed for variety. The references are not used for drawing; they are on the sheet to compare the style with. Use `enemy-sdxl` for spiders, crabs and anything that needs a fixed pose.

**References.** `enemy-sdxl` uses the 7 user-approved golden sprites in `scripts/asset-gen/refs/enemy/` (goat, gnollScout, giantEagle, deer, canopyBandit, bandit, wolf); the accepted `forestSpider.png`, `forestSpider-alt.png` and `elderSpider.png` sit beside them, unused until a job lists them. They are **frozen copies**: a reference must never point at a live `src/assets` file, because regenerating overwrites it and one bad sprite (the troll's grey slab) then leaks into every later generation. Registry validation rejects any family reference outside `scripts/asset-gen/refs/`. The other families: `refs/item/` (6 icons), `refs/zone/` (3 backgrounds), `refs/portrait/` (6 shipped busts: laHarparJosh, laHarparMarvin, laHarparTrader, mawoodBrenn, mawoodElarion, mawoodFinn; Elara's anime face is left out), `refs/background/`, `refs/skill/`.

**IP-Adapter mode.** The graph uses the `style transfer` weight type (references go into SDXL's style block only) with `average` combine. An A/B on a troll, a goblin archer and the spider recipe (same seeds, 4 candidates each, 2026-10-23) found nothing better: `concat` looked the same as `average`, `style transfer precise` the same or with more holes, and `strong style transfer` washed colours out and cut holes into bodies. The modes stay tunable per job (`--ip-type`, `--ip-combine`) for later tests. The old bright `legacy-crab` / `legacy-gangsterCrab` references are not used any more: they teach eyes on the shell front.

**SDXL enemy recipe** (the `enemy-sdxl` defaults): `layer: true, lora: false`, 25 steps, cfg 6, `dpmpp_2m`, `ipWeight: 0.8`, the 7 golden refs, `style: "clean bright pixel art game sprite, flat colours, bold dark outline, simple shading with highlights, limited colour palette, isolated, no background"`. LayerDiffuse generates real transparency, which removes the grey backdrop noise matting could not (enclosed backdrop pockets, cast shadows, a backdrop the same colour as the subject). It was trained against the plain SDXL model, so it needs the Hyper LoRA off, 25 steps, and a plain style prompt without setting words ("dark fantasy"): with the LoRA or such words the alpha comes out as garbage.

It is also sensitive to how hard the references pull. On a troll prompt `ipWeight` 0.5 left about half of the candidates with an opaque pale backdrop slab, and with no references or 0.3 most did; 0.8 and 1.0 gave none in 16 candidates (the same prompts at 0.5: 2 of 8 slabs). Higher weights also wash out the subject's own colours (a green-striped spider turned pale grey at 0.8), hence the per-species values below. A slab shows as raw alpha ≥ 128 covering most of the frame (a normal subject covers 0.15-0.4; slabs 0.6-1.0; the QC `slab` flag), and raw alpha with no fully transparent pixel is not a failure by itself, because `alpha` snaps the faint haze to 0. Still look at every candidate on a magenta backdrop.

- **Spiders** (`enemy-sdxl`): the SDXL recipe plus `ipWeight: 0.5`, `control: "spider"`, `controlStrength: 0.75`, `controlEnd: 0.8`, `negative: "extra legs, merged legs, extra eyes"`. The control makes the alpha reliable at the weaker reference weight. Subject: body plan, colours and markings in plain words ("a forest spider seen from the front and slightly above, brown head with small fangs, a big round abdomen striped moss green and brown behind the head, eight brown hairy legs with green bands, four on each side"). Different species differ through the subject; a new pose needs a new checked source (generate with `--zimage`, count all eight legs, cut its silhouette to white on black 1024²) saved next to the spider control.
- **Crab / gangsterCrab** (`enemy-sdxl`): `layer: false` (a source repaint is matted; the batch is rejected without it), `ipWeight: 0.5`: `--zimage` draws the crab (`pixel art of a red crab … two big claws raised with open pincers, two eyes on short stalks on top, a plain smooth shell with no face, walking legs on both sides`), freeze the best, then job `source: "scripts/asset-gen/refs/control/crab-source.png"`, `denoise: 0.45`, the enemy defaults for lora/steps/cfg/sampler/refs, `style: "detailed pixel art game enemy sprite, painterly shading, natural organic creature, dark outline, limited colour palette, plain white background"`, `negative: "face on the shell, eyes on the shell, mouth, smile, metal shell, metallic, armour, chrome, robot, glossy, shadow"`. The family's `matte` step cuts out the white. The crab is the plain two-claw crab; the gangster crab (`gangsterCrab-source.png`) has a kitchen-knife blade in place of one claw and no gangster wording in the prompt (the model took the label literally).
- **Quadrupeds**: `enemy-pixel` (4 of 4 bears had four legs and one head); `enemy-sdxl` with `control: "quadruped"` for the fixed side view.
- **Humanoids with a weapon**: `enemy-pixel`. For a fixed pose, `enemy-sdxl` with `control: "bipedLean"` with `weapon` (goblins, skeletons; its pointed ears turned a skeleton's helmet into a wide brim, which was accepted) or `"bulkyAxe"` without `weapon` (trolls, ogres with an axe; the `bipedBulky` overlay looked pasted on), `controlStrength: 0.75`, `controlEnd: 0.8`; the subject still names the weapon and its hand. See Weapons for the test. Every candidate takes the control's pose, so a set of humanoids looks alike until more poses are frozen.

## Writing a subject

Content only: the thing, its pose or scene, distinguishing features. Never style words (pixel art, outline, palette, background colour). Avoid naming creatures when you want an object (`gnoll` made the model draw gnolls; describe the object). Describe the **body plan and what is physically visible**, not a setting or a role: setting words ("mossy", "ancient forest", "dark") and role labels ("gangster") get drawn literally, and a "skull-like pattern" produces real skulls (a second skull as the head), a "face" or "eyes" pattern a face on a shell. State the counts the model gets wrong and describe ONE subject (words like "side view" or "turnaround" draw several copies).

## No environment

The sprite stands alone on transparency. In `enemy-pixel` the `key` step removes a cast shadow; the rest of this section applies to both families. SDXL adds scenery the prompt did not ask for: a dirt mound under a skeleton whose prompt said "moss and tangled roots", a puddle under a slime that was "melting", a forest behind a treant, a grass patch under a bear. Rules:

1. **No environment unless prompted**: do not describe anything that sits on the floor (moss, roots, grass, puddles, mounds, rocks, a base) as part of the creature. Put moss or roots on the body ("moss growing on its ribs"), never "at its feet".
2. The `enemy-sdxl` negative prompt has `grass, dirt mound, soil, rocks at the feet, puddle, ground patch, base under the feet, scenery` next to the existing `ground, floor, platform, pedestal, ground shadow`. LayerDiffuse still paints a cast shadow under most standing figures as an opaque flat grey patch (raw alpha ≥ 224, so no alpha threshold separates it: at 200 a spider got a hole and the goblin shadows stayed). The `unshadow` post step removes it: it flood-fills grey from the bottom 2% of the sprite, within the bottom 14%, and removes a patch only if it is at least 30% of the sprite wide, so a grey paw or boot stays. It misses near-black and tinted shadows, and about a dozen shipped enemies still have one (forestBear, giantRat, arenaYad, gnollWarchief, goblinScavenger, harpyMatriarch, rat, treantSprout, troll, greenSlime, arenaArcanist, and a ground patch under arenaBurrower). `--edit` removes most of them (see Editing a sprite).
3. A candidate that stands on a mound, a patch or a shadow is rejected, even if the figure is good; reroll with the wording changed.

## One creature per image

SDXL often draws the subject twice (a second rat or bear under the first). It happened on 1 of 6 bears and bats, 1 of 6 rats and 4 of 6 giant rats; the QC `fragment` flag catches most of these. Rules:

1. **Start the subject with "a single …" or "one …"** and write the species once. Say "alone" for animals that come in groups (rats, bats, gulls).
2. **No view words** ("side view", "front view", "three-quarter view", "turnaround") unless a control fixes the pose: they read as "show several views" and draw several copies. The giant rat prompt that said "in side view" gave duplicates on 4 of 6 candidates.
3. The `enemy-sdxl` negative prompt has `two animals, pair of animals, group of creatures, several creatures, second creature, duplicate creature, two of the same creature`.
4. A duplicate is never a pick; reroll or tighten the subject.

## Weapons

This section is about `enemy-sdxl`; Z-Image (`enemy-pixel`) draws most weapons right, bows included, but rules 1-4 still help. SDXL draws weapons badly: blades that turn into a bow halfway, doubled or merged weapons, a weapon that passes through the body. Rules that came out of a test on the goblins (same seeds, 6 candidates each; the bandit's sword in the reference set was suspected of leaking into every humanoid, so references were also tried without it):

1. **One weapon per creature, named once**, with the hand: "one short straight rusty knife in its right hand, nothing in the left hand". Say the other hand is empty.
2. **Plain shape and material**: "short straight knife", "plain wooden club", "single-bladed axe on a long straight wooden handle", "straight rusted sword". No decorative adjectives (ornate, jagged, serrated, curved, glowing).
3. **Nothing attached to the weapon and at most one other carried item**: no quiver, arrows, sheath, scabbard, bandolier. In the test, dropping the sack and naming one knife turned a mixed set of malformed weapons into 6 of 6 clean straight knives.
4. **State the proportions of a weapon**: "a long blade with a short hilt and a small crossguard", "an axe head on a long straight handle". Without them the hilt or handle comes out as long as the blade (a skeleton's sword). Negative prompt for the other way round: `long handle, long hilt`.
5. **Prefer rigid straight weapons** (knife, sword, club, axe, spear, staff). Bows, slings, whips, chains and flails are error-prone: expect about half of the candidates to be unusable, generate 8 instead of 6, and look at the bow, the string and the hand on each. A different weapon for the creature is cheaper than a bow.
6. The `enemy-sdxl` negative prompt already has `two weapons, double weapon, merged weapons, bent blade, broken weapon`. Add per-job negatives for the weapons the creature does not carry (a bow archer: `sword, quiver, arrows`).

**Weapon drawn by code** (`--control <pose> --weapon <type>`, `WEAPONS` in `lib/controls.mjs`): the strongest fix. The weapon is a straight white shape (knife, sword, club, axe, spear, staff) drawn into the pose's silhouette at the hand anchor stored in `refs/control/<pose>.json`, so SDXL only paints it. Knife, sword, club and axe follow the pose's grip angle (`bipedLean` hangs them down and outward at 200°, `bipedBulky` at 195° and scale 0.8, because a raised weapon merged into its arm); spear and staff always stand upright, gripped mid-shaft. A new pose: draw it with `--zimage` (empty fists held away from the body, feet apart, no shadow), check it, then `--make-control <name> --from <candidate> --hand x,y --grip-angle D`; read the hand position off the silhouette (a 64 px grid overlay helps). Test (same seeds, 6 candidates each, 2026-10-23):

| Job | Without control | With pose + weapon |
|---|---|---|
| troll, "one plain wooden club in its right hand" | 0 of 16 clubs (staffs, axes, hammers) | 6 of 6 one club in the right hand |
| goblin, "one short straight rusty knife in its right hand" | swords instead of knives, either hand, cute big heads | 6 of 6 one knife in the right hand, adult proportions |
| goblin with a spear | not run | 6 of 6 one straight spear |

There is no bow: a bow needs its string and the drawing hand, and should get a pose of its own.

**A weapon held in the pose itself** (`bulkyAxe`): on the bulky troll pose the overlay looked pasted on (the fist does not close around it, it dangles from the bottom of the fist, and the axe head was cut off at the frame edge). Z-Image draws a creature gripping a weapon correctly, so for that pose the weapon is part of the frozen silhouette: `--zimage "… its right hand firmly gripping the long wooden handle of one big single-bladed axe that rests on its right shoulder …"`, then `--make-control bulkyAxe` (no hand anchor, no `--weapon`). Ogre test (6 candidates): 6 of 6 grip the axe properly and match the house style (the heads came out double-bladed). Repainting the same Z-Image drawing (`--source`, denoise 0.5) instead kept Z-Image's cartoon look and gave 6 near-identical copies. Z-Image draws a "club" as a mallet (8 of 8), so a club pose needs other words. Use the overlay for poses where it looks held (`bipedLean`), and a pose with the weapon in it where it does not.

What did **not** help: restricting the references to animals only (no sword leakage to remove, and the colours went duller), and drawing the structure with Z-Image then repainting it. Z-Image draws bows and knives correctly, but its goblins are cute and round, the repaint keeps those proportions, and the matte cuts holes in pale bellies and leaves white background inside the loop of a bow. Use the Z-Image source route for crabs, not humanoids. (`enemy-pixel` avoids both: its style prompt asks for realistic proportions, and the backdrop is a colour.)

When reviewing: reject a weapon that changes shape along its length, is doubled, floats away from the hand, passes through the body, or is held in the wrong number of hands. QC cannot see any of this.

## World-map pieces

The map grows one **window** at a time: a 672×376 part of a canvas, drawn at 2× (1344×752) by `map-painterly` as an inpaint of the map's edge, then scaled back and blended in (plan: `docs/design/southern-map-expansion.md`). `scripts/asset-gen/map-window.mjs` does the canvas work:

1. `init --from src/assets/img/world/source.png --size <W>x<H> --canvas .tmp-gen/map/canvas.png`: an RGBA canvas at the new size; transparent = not drawn yet.
2. `prep --canvas … --left X --top Y --out <dir> [--ramp 40] [--layer name=<png>]…`: writes `<dir>/source.png` and `<dir>/mask.png` at 2×. The mask is white where nothing is drawn and fades into the drawn map over about `--ramp` map px, so the seam falls inside the blend. A window should overlap the drawn map by 100+ px so the model has context to continue. Each `--layer` is a canvas-size image (a region mask, a ControlNet scribble) cropped and scaled the same way. `--blockout <png>` (canvas size) shows that image under the drawn map, so the hole holds rough terrain instead of transparency; the job then needs `"blockout": true`, which keeps those pixels and repaints them at denoise 0.75 by default (must stay below 1, or the blockout is replaced by noise).
3. A `--batch` job with `source`, `mask` and optional `regions` (below), 4 candidates.
4. `compose --canvas … --left X --top Y --piece <candidate.png> --mask <dir>/mask.png`: scales the pick to 1× (lanczos), keeps the canvas pixels where the mask is black, blends only in the ramp. No colour matching.

Next windows read the updated canvas, so they continue the new art too.

**Regions** (batch only): `"regions": [{ "mask", "prompt", "control"?, "controlType"?: "lineart", "controlStrength"?, "controlEnd"? }]`, images at the gen size (from `prep --layer`). Inside each mask the subject is the region's prompt and its ControlNet image applies there only; the job's subject covers the rest. Regions must not overlap. A mountain range needs one: a peaks scribble (outline, ridge, hatching, white on black) at 0.5 / 0.5 with a mountain prompt. Without it the model turns a range into plains or a river.

**The inpaint graph** (`lib/workflow.mjs`, any job with `mask`): DifferentialDiffusion (grey mask = partial denoise), the hole filled from its surroundings (Navier-Stokes, then blurred) so no placeholder colour reaches the latent, and the Fooocus inpaint patch (`fooocus_inpaint_head.pth`, `inpaint_v26.fooocus.patch`, from the Krita AI Diffusion server) so the model continues the context instead of painting a new picture. Denoise defaults to 1 with a mask. An inpaint's source, mask and region images must be exactly the gen size (no letterbox).

**Family settings and why** (review 2026-10-30, south-west window):
- **2× windows.** SDXL's VAE works in 8 px cells; at 1× it smears the map's 2–4 px ink strokes and trees come out as blobs. At 2× the trees and hatching match.
- **References at map scale.** Three 336² crops (`refs/map/forest`, `mountains`, `mixed`), `style transfer` 0.7. CLIP sees 224 px, so a 336 crop shows it trees at the size the window draws them; 752² crops showed it whole regions. `--ref` swaps them for crops near the window's terrain (swamp, coast).
- **No Hyper-SDXL LoRA, 25 steps dpmpp_2m karras.** The 8-step LoRA flattened the ink detail.
- **The camera.** "Seen from directly overhead, orthographic top-down map view" and negatives for horizon, sky and valley views; without them SDXL paints a landscape with mountains on a horizon. Put the ground colour in the subject ("green grassland with dense dark green pine forests").
- **What failed before:** a latent noise mask at 1× with an 8-step LoRA (style off, visible smudge at the seam), a global colour match while stitching (shifted the whole piece), `cover`/`shave` post steps (moved the piece off the map by a few px), and squeezing the whole 2794×1504 map into one frame (trees 2–3 px).
- Still open: peaks drawn from the scribble come out a little larger than the map's; the coast, gulf and fen windows are untested.

## Add or tune a family

1. Add the family to `FAMILIES` in `styles.mjs` and its final size to `FAMILY_TARGETS` (validated at load: refs must exist, target must match).
2. Pick 3–6 references that are real, distinct art. Exclude placeholder duplicates: `items/` files byte-identical to `apple.png`, and the 13 enemy sprites that are copies of one placeholder.
3. Run a live sheet into a scratch target (e.g. `.tmp-gen/scratch/<name>.png`) and compare against the references. Use `--tag` for A/B variants (`--no-ref`, `--ip-weight`, `--steps`) and `--keep-raw` to see the unprocessed generation.
4. Tune in the registry entry. Known levers: `ipWeight` (higher pulls colour toward the reference background), `refBackground` (refs are flattened onto it; keep it neutral grey, since saturated colours tint subjects), `grid`/`colors` in `post`, `sampler`.
5. Add a test in `scripts/asset-gen/test/` for any new post-process step or sizing rule.

## Shinies

Shiny sprites are separate hue-shifted files at `<name>-shiny.png` (the runtime derives the path with `toShinyUrl`). Before regenerating a legacy enemy run `--estimate-hue` on it (the legacy base/shiny pair is the only source of the angle); afterwards `--shiny-of` applies the stored angle, or `--hue N` overrides it.

## Tests

`npm run test:assets` (node:test, no GPU needed): post-process steps (including `alpha` and `unshadow`), graph builder (LayerDiffuse, no-LoRA, control and source graphs, IP-Adapter mode), Z-Image graph and structure job, klein graph and sprite edits, QC checks (synthetic shapes), ComfyUI adapter against a fake http/ws server, registry validation (including frozen references), tiers, batch and manifest, controls and weapons, shiny.

## Editing a sprite (`--edit`)

FLUX.2 klein redraws a finished transparent sprite with one change, about 5 s per candidate:

```
node scripts/asset-gen/generate.mjs --edit src/assets/img/enemies/forestBear.png --instruction "Remove the grey shadow on the ground under the bear, so its feet stand on plain {backdrop}"
node scripts/asset-gen/generate.mjs --pick 1 --slug edit-forestBear
```

- **Say what goes and how it looks afterwards.** "Remove the shadow" alone made the model draw a new one (0 of 9); with the end state it worked on 8 of 12 (bear and troll 3 of 3, goblinScavenger 2 of 3, greenSlime 0 of 3, whose shadow is part of its rim). `{backdrop}` becomes the colour behind the sprite.
- **Weapon swaps**: "Replace the round metal mace in his hand with a thick rough wooden club made from a tree branch" (3 of 3). A longer weapon must fit in the free margin, about 9 art pixels on a `large` sprite.
- **Only the change differs.** The sprite is laid out as whole blocks on magenta or green (the colour it has less of), the result is read back on the same art-pixel grid, and art pixels the model barely changed keep their original colour. The size can change by the removed or added part. A recolour of everything works, but small colour changes are ignored; use `--shiny-of` for a hue shift.
- Nothing is written to the sprite until `--pick`. A shiny is a separate file: rerun `--shiny-of` after editing the base.
- klein is **not** used to generate: from text it doubled clubs, broke bows and drew six-legged spiders, and with our sprites as references it copied their content (a goblin got the gnoll's snout and spear).

## Editing a finished image (`edit.mjs`)

For repairs of opaque images after generation, use `node scripts/asset-gen/edit.mjs <command>` (`lib/edit.mjs`, tested) instead of writing a script: `stats` (luminance, edge strips, flags), `darken` (a darker, teal-tinted source with a dark top gradient, for a repaint), `haze` (darkens pale haze behind a foreground), `trunks` (brown trunks toward pale silver-grey), `trim` (drops an edge strip), `patch --box x0,y0,x1,y1,dx,dy` (clones pixels from an offset over a box, e.g. to remove a small figure) and `montage` (numbered grid with each image's luminance, for the user to review). The sheet's reference row shows what the model sees: a centre square crop (`cover`) of each reference at 512 px, so a wide background reference is cropped; check that crop matches the style you want before a batch.

## Reviewing candidates

### Automatic QC (`lib/qc.mjs`)

Every job for a transparent family gets a `qc` list in its JSON result and `.tmp-gen/<slug>/meta.json`: per candidate `{n, flags: [{code, detail}], metrics}`. A flagged candidate has a **red number badge** on the sheet. **Flags only point at where to look; nothing is blocked**, and `--pick` still works and echoes the picked candidate's `qcFlags`. `--reprocess` recomputes QC from the saved raws.

| Flag | Meaning | Rule |
|---|---|---|
| `slab` | the cutout is a backdrop rectangle | raw alpha covers ≥ 55% of the frame, or the silhouette fills ≥ 88% of its bounding box |
| `fragment` | detached pieces | an opaque piece apart from the main body, ≥ 2% of the sprite |
| `hole` | an empty patch deep inside the body | an enclosed hole ≥ 1.5% of the sprite with ≥ 10% of the sprite's longer side of body around it; gaps between limbs, or between an arm and the torso, have thinner walls and are not flagged |
| `hollow` | a see-through shell instead of a solid body | enclosed empty space ≥ 30% of the filled silhouette (translucent slimes drew as empty arches at 38-50%; skeletons reach 24%, everything else stays under 18%; thick-walled arches at about 22% are missed) |
| `skeleton` | the shape strays from its control | needs a `control` and a LayerDiffuse raw: under 60% of the skeleton covered, over 30% of the shape outside it, and for a silhouette control more than 5% of its body core empty, or more limbs than the control on at least 2 of 6 rings around the body |
| `empty` | nothing left after cutout | |
| `edge` | opaque images only: a bright or black strip on one side | the outer 3 px differ from the band 8-16 px inside by ≥ 45 (clean generations by under 15). The generator leaves a bright top row; the family's `shave` step removes it |
| `tone` | opaque images only: nearly black or washed out | mean luminance under 12 or over 215 |

Opaque families (backgrounds) get `edge` and `tone` instead of the cutout checks, and `metrics.luminance` holds the mean (0-255; the dark Mawood forest is about 40-65 by the greyscale mean, the interiors 70-100). Check a finished file with `node scripts/asset-gen/generate.mjs --qc <image>`.

Calibration: the 31 shipped enemy sprites give no flags. On 12 real spider generations (a fixed seed, silhouette control) it flagged 4: the two with extra or doubled legs, one with a notch cut into the abdomen, and one with its head and abdomen stacked in the wrong place, and it passed the 3 candidates the user had accepted. It missed one candidate with a single doubled leg. The `hole` rule was first tuned on spiders and then flagged 12 of 24 troll, goblin and gnoll candidates for the gap between an arm and the torso; it was retightened on those (now only a troll with several torso patches is flagged). `fragment` and `slab` were only checked on synthetic images and the shipped sprites. Treat a pass as "nothing obvious", not as approval. The `skeleton` body and limb checks only run with a silhouette control (spider).

QC cannot see a face painted on a shell, a metallic or plated surface, grey halo residue, or a wrong limb count without a control, and matted (`layer: false`) and `enemy-pixel` jobs have no raw alpha, so they skip the slab-by-raw and `skeleton` checks. Still judge transparency on a **magenta** backdrop, not the sheet's dark grey: grey residue and backdrop pockets disappear against grey. Count limbs, eyes and claws against the creature, and reject empty patches in the body, a face painted on a shell, a metallic or plated look on an organic creature, and several copies of the subject.

Volley uses `skill-icon` with three projectiles and golden motion trails against teal; its selected candidate is recorded in the manifest and shared by the spell and damage-branch node.
`skills/volley.png` was repainted from the frozen `refs/control/volley-source.svg` layout at denoise 0.6 and IP weight 0.5. This keeps three plain triangular steel heads; text-only generations repeatedly turned the tips into feathers.
