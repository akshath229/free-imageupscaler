import { viewer } from './viewer'
import { isSaved } from './files'
import { SIDE } from './cutout'
import type { FromWorker, Job, ModelName, Scale, ToWorker } from './types'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const before = $<HTMLCanvasElement>('before'), result = $<HTMLCanvasElement>('result'), texture = $<HTMLCanvasElement>('texture')
const form = $<HTMLFormElement>('controls'), fileInput = $<HTMLInputElement>('file')
const grain = $<HTMLInputElement>('grain'), blend = $<HTMLInputElement>('blend'), bar = $<HTMLProgressElement>('bar')
const go = $<HTMLButtonElement>('go'), download = $<HTMLButtonElement>('download')

// Largest finished photo, in pixels. Phones, iPhones above all, refuse bigger canvases.
const iPhone = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const LIMIT = iPhone ? 16.7e6 : matchMedia('(pointer: coarse)').matches ? 32e6 : 64e6

type Stroke = { restore: boolean; size: number; points: [number, number][] }
type Cutout = {
  mask: HTMLCanvasElement; clean: HTMLCanvasElement
  /** As first found, so brush strokes can be undone. */
  first: { mask: HTMLCanvasElement; clean: HTMLCanvasElement }
  strokes: Stroke[]; plain: boolean; byColour: boolean
}
let photo: { name: string; w: number; h: number } | null = null
let running: { id: number; kind: 'up' | 'cut'; quiet?: boolean; scale: Scale; first: number; masked: boolean; key: string } | null = null
let finished: { kind: 'up' | 'cut'; scale: Scale; masked: boolean; key: string } | null = null
/** The subject on its own, once the background has been removed or if the file came with transparency. */
let cutout: Cutout | null = null
let nextId = 1
const show = (id: string, on: boolean) => { $(id).hidden = !on }
const dims = (w: number, h: number) => `${w} × ${h}`
const caption = (id: string, label = '', w = 0, h = 0) => {
  const size = document.createElement('span'); size.textContent = w ? dims(w, h) : ''
  $(id).replaceChildren(label + ' ', size)
}
const say = (t: string) => { $('live').textContent = t }

/* The sample shown before a photo is chosen */
const stage = $('photo')
viewer.cover(true); viewer.size(Number(stage.dataset.w), Number(stage.dataset.h)); viewer.compare(true)
form.querySelector<HTMLInputElement>(`[name=model][value=${document.body.dataset.preset}]`)!.checked = true
for (const c of document.querySelectorAll<HTMLElement>('.cmp')) {
  const r = c.querySelector('input')!
  r.addEventListener('input', () => c.style.setProperty('--at', r.value + '%'))
}

form.querySelector<HTMLInputElement>(`[name=task][value=${document.body.dataset.task}]`)!.checked = true

/* Settings */
const picked = (name: string) => (form.querySelector(`[name=${name}]:checked`) as HTMLInputElement).value
const task = () => picked('task') as 'up' | 'cut'
const keepCut = $<HTMLInputElement>('keep-cut'), nameBox = $<HTMLInputElement>('name'), format = $<HTMLSelectElement>('format')
const useCut = () => !!cutout && keepCut.checked
const model = () => picked('model') as ModelName
const scale = () => Number(picked('scale')) as Scale
const key = () => task() === 'cut' ? 'cut' : `${model()}/${scale()}/${model() === 'fast' ? grain.value : ''}/${useCut()}`

function refresh() {
  if (!photo) return
  const up = task() === 'up', m = model(), s = scale(), busy = !!running, current = finished?.key === key()
  show('quality', up); show('size', up); show('cut-info', !up && !cutout); show('keep-row', up && !!cutout)
  show('grain-row', up && m === 'fast')
  const cm = (px: number) => Math.round(px / 300 * 2.54)
  $('print').textContent = `Prints sharply up to ${cm(photo.w * s)} × ${cm(photo.h * s)} cm (300 DPI).`
  $('grain-out').textContent = grain.value + '%'
  $('blend-out').textContent = blend.value + '%'
  texture.style.opacity = String(Number(blend.value) / 100)
  for (const id of ['tasks', 'quality', 'size']) ($(id) as HTMLFieldSetElement).disabled = busy
  grain.disabled = keepCut.disabled = busy
  show('progress', busy)
  show('go', !busy && !current)
  show('save', !busy && !!finished); show('name-row', !busy && !!finished)
  show('texture-row', !busy && finished?.kind === 'up')
  go.textContent = !up ? 'Remove background' : finished?.kind === 'up' ? 'Apply new settings' : s === 1 ? 'Clean photo' : 'Upscale photo'
  go.classList.toggle('again', !!finished)

  // Background behind a cut-out subject
  const masked = finished?.masked ?? false, back = picked('back')
  show('back-row', !busy && masked)
  const after = $('after'), subject = $('subject')
  after.classList.toggle('checks', masked && back === 'none')
  after.style.backgroundColor = masked ? fill() ?? '' : ''
  subject.style.maskImage = (running ? running.kind === 'up' && running.masked : masked && finished!.kind === 'up') ? `url(${maskUrl})` : ''
  const canFix = !busy && !up && finished?.kind === 'cut'
  show('fix-row', canFix); show('colour-row', canFix && cutout!.plain)
  $<HTMLInputElement>('by-colour').checked = cutout?.byColour ?? false
  $<HTMLButtonElement>('undo').disabled = !cutout?.strokes.length
  if (!canFix) stopBrush()
  const jpeg = format.options[0]
  jpeg.disabled = masked && back === 'none'
  if (jpeg.disabled && format.value === jpeg.value) format.value = 'image/png'
  $('ext').textContent = '.' + extension(format.value)
}
/** The chosen background colour, or null for transparent. */
const fill = () => ({ none: null, white: '#ffffff', color: $<HTMLInputElement>('color').value })[picked('back') as 'none']
const extension = (type: string) => type === 'image/jpeg' ? 'jpg' : type.split('/')[1]

function setUpSizes() {
  const { w, h } = photo!
  let largest = 0
  for (const input of form.querySelectorAll<HTMLInputElement>('[name=scale]')) {
    const s = Number(input.value), ok = w * h * s * s <= LIMIT
    input.disabled = !ok
    input.parentElement!.querySelector('small')!.textContent = ok ? dims(w * s, h * s) : 'Too big'
    if (ok) largest = s
  }
  form.querySelector<HTMLInputElement>(`[name=scale][value="${largest}"]`)!.checked = true
  show('size-note', largest < 4)
  $('size-note').textContent = `This photo is already large, so ${largest === 1 ? 'it can be cleaned but not upscaled' : '4× would be too big'} on this device.`
}

/* Opening a photo */
async function open(file: File | Blob | null | undefined, name = 'photo') {
  if (!file) return
  const fail = (t: string) => { const id = photo ? 'error' : 'intro-error'; $(id).textContent = t; show(id, true) }
  show('error', false); show('intro-error', false)
  let bmp: ImageBitmap
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }) }
  catch { return fail('This file could not be opened as a photo. Try a JPEG, PNG or WebP. For iPhone HEIC photos, export as JPEG first.') }
  if (bmp.width * bmp.height > LIMIT)
    return fail(`This photo is ${dims(bmp.width, bmp.height)}, which is larger than this device can process here.`)
  stop()
  photo = { name: (file instanceof File ? file.name : name).replace(/\.[^.]+$/, '') || 'photo', w: bmp.width, h: bmp.height }
  before.width = bmp.width; before.height = bmp.height
  const g = before.getContext('2d', { willReadFrequently: true })!
  g.drawImage(bmp, 0, 0)
  const see = /png|webp|avif|gif/.test(file.type) ? transparency(g) : null
  g.globalCompositeOperation = 'destination-over'; g.fillStyle = '#fff'; g.fillRect(0, 0, bmp.width, bmp.height)
  g.globalCompositeOperation = 'source-over'
  bmp.close()
  result.width = result.height = 1
  finished = null; blend.value = '0'; nameBox.value = ''; nameBox.dataset.edited = ''; keepCut.checked = true
  cutout = null; stopBrush()
  $('file-name').textContent = photo.name
  caption('cap-before', 'Original', photo.w, photo.h); caption('cap-after')
  show('intro', false); show('controls', true)
  document.body.classList.add('working'); viewer.cover(false)
  if (matchMedia('(max-width: 860px)').matches) scrollTo({ top: 0 })
  viewer.compare(false); viewer.size(photo.w, photo.h); viewer.reset()
  setUpSizes(); refresh()
  if (see) startCut(see)
  else if (task() === 'up') send({ type: 'warm' })
}

/** The file's own transparency as a mask, or null if it is solid. */
function transparency(g: CanvasRenderingContext2D) {
  const { width: w, height: h } = g.canvas, px = g.getImageData(0, 0, w, h).data
  let solid = true
  for (let i = 3; i < px.length; i += 4) if (px[i] < 250) { solid = false; break }
  if (solid) return null
  const c = document.createElement('canvas'); c.width = w; c.height = h
  c.getContext('2d')!.drawImage(g.canvas, 0, 0)
  return c
}

/** Finds the subject, or tidies the edges of transparency the file already has. */
let ownMask: HTMLCanvasElement | null = null
function startCut(own: HTMLCanvasElement | null = null, byColour?: boolean) {
  const { w, h } = photo!, c = document.createElement('canvas'); c.width = c.height = SIDE
  const g = c.getContext('2d', { willReadFrequently: true })!; g.imageSmoothingQuality = 'high'
  const shrink = (from: HTMLCanvasElement) => { g.clearRect(0, 0, SIDE, SIDE); g.drawImage(from, 0, 0, SIDE, SIDE); return g.getImageData(0, 0, SIDE, SIDE).data }
  const small = shrink(before).buffer as ArrayBuffer
  const pixels = before.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, w, h).data.buffer as ArrayBuffer
  ownMask = own
  const alpha = own ? Float32Array.from({ length: SIDE * SIDE }, ((d, i) => (_: unknown, k: number) => d[k * 4 + i] / 255)(shrink(own), 3)).buffer : undefined
  running = { id: nextId++, kind: 'cut', quiet: !!own, scale: 1, first: 0, masked: true, key: 'cut' }
  $('status').textContent = own ? 'Reading transparency' : 'Finding the subject'; bar.removeAttribute('value')
  send({ type: 'cut', job: { id: running.id, pixels, width: w, height: h, small, alpha, byColour } }, [pixels, small])
  refresh()
}

const pick = () => { fileInput.value = ''; fileInput.click() }
$('choose').onclick = pick; $('change').onclick = pick
fileInput.onchange = () => open(fileInput.files?.[0])
$('color').addEventListener('input', () => { form.querySelector<HTMLInputElement>('[name=back][value=color]')!.checked = true; refresh() })
addEventListener('paste', e => {
  const f = [...e.clipboardData?.files ?? []].find(f => f.type.startsWith('image/'))
  if (f) { e.preventDefault(); open(f) }
})
let depth = 0
const hasFile = (e: DragEvent) => e.dataTransfer?.types.includes('Files')
addEventListener('dragenter', e => { if (hasFile(e)) { depth++; show('drop', true) } })
addEventListener('dragleave', e => { if (hasFile(e) && --depth <= 0) { depth = 0; show('drop', false) } })
addEventListener('dragover', e => { if (hasFile(e)) e.preventDefault() })
addEventListener('drop', e => { if (!hasFile(e)) return; e.preventDefault(); depth = 0; show('drop', false); open(e.dataTransfer!.files[0]) })

/* Doing the work */
let worker: Worker | null = null
function send(m: ToWorker, t: Transferable[] = []) {
  if (!worker) {
    worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = e => receive(e.data)
    worker.onerror = () => failed('The software could not start in this browser. Update the browser or try Chrome or Edge.')
  }
  worker.postMessage(m, t)
}
function stop() {
  if (!running) return
  // Before the first tile the worker may be busy inside a graphics driver and unable to listen
  if (running.first) send({ type: 'cancel' })
  else { worker?.terminate(); worker = null }
  running = null
}
function failed(text: string) {
  running = null; finished = null; result.width = result.height = 1
  worker?.terminate(); worker = null
  viewer.compare(false)
  caption('cap-after')
  $('error').textContent = text; show('error', true); refresh()
}
const mb = (n: number) => (n / 1e6).toFixed(n < 1e7 ? 1 : 0)
function duration(s: number) {
  if (s < 10) return 'a few seconds left'
  if (s < 50) return `about ${Math.ceil(s / 10) * 10} seconds left`
  const m = Math.round(s / 60)
  return m <= 1 ? 'about a minute left' : m < 90 ? `about ${m} minutes left` : `about ${Math.round(m / 60)} hours left`
}

let maskUrl = ''
form.onsubmit = async e => {
  e.preventDefault()
  if (!photo || running) return
  show('error', false)
  finished = null
  if (task() === 'cut') {
    result.width = result.height = 1
    viewer.compare(false); viewer.size(photo.w, photo.h); caption('cap-after')
    if (cutout) return showCut()
    startCut(); say('Started'); $('cancel').focus({ preventScroll: true })
    return
  }
  if (useCut()) {
    // The page shows an upscaled cutout by laying this mask over it
    const blob = await new Promise<Blob | null>(r => cutout!.mask.toBlob(r))
    URL.revokeObjectURL(maskUrl); maskUrl = blob ? URL.createObjectURL(blob) : ''
    if (running || !photo) return
  }
  const { w, h } = photo, s = scale(), source = useCut() ? cutout!.clean : before
  running = { id: nextId++, kind: 'up', scale: s, first: 0, masked: useCut(), key: key() }
  texture.width = w; texture.height = h; texture.getContext('2d')!.drawImage(source, 0, 0)
  result.width = w * s; result.height = h * s
  viewer.compare(false); viewer.size(w * s, h * s)
  caption('cap-after')
  bar.value = 0; $('status').textContent = 'Getting ready'
  const pixels = source.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, w, h).data.buffer as ArrayBuffer
  const job: Job = { id: running.id, pixels, width: w, height: h, model: model(), scale: s, grain: Number(grain.value) / 100 }
  send({ type: 'run', job }, [pixels])
  refresh(); say('Started')
  $('cancel').focus({ preventScroll: true })
}
$('cancel').onclick = () => {
  stop(); result.width = result.height = 1
  viewer.size(photo!.w, photo!.h); refresh(); say('Cancelled'); go.focus({ preventScroll: true })
}

/** Shows the subject at the photo's own size. */
function showCut() {
  result.width = photo!.w; result.height = photo!.h; drawCut()
  texture.width = texture.height = 1
  finish({ kind: 'cut', scale: 1, masked: true, key: 'cut' }, 'Cutout')
}
function drawCut() {
  const g = result.getContext('2d')!
  g.globalCompositeOperation = 'copy'; g.drawImage(cutout!.clean, 0, 0)
  g.globalCompositeOperation = 'destination-in'; g.drawImage(cutout!.mask, 0, 0)
  g.globalCompositeOperation = 'source-over'
}

/* Fixing a cutout by hand */
const copy = (from: HTMLCanvasElement) => {
  const c = document.createElement('canvas'); c.width = from.width; c.height = from.height
  c.getContext('2d', { willReadFrequently: true })!.drawImage(from, 0, 0)
  return c
}
let brush: 'erase' | 'restore' | null = null
const brushSize = $<HTMLInputElement>('brush-size'), ring = $('ring')
function setBrush(b: typeof brush) {
  brush = b
  for (const n of ['erase', 'restore'] as const) $(n).setAttribute('aria-pressed', String(b === n))
  document.body.classList.toggle('brushing', !!b)
  show('brush-row', !!b); ring.hidden = true
  if (finished) viewer.compare(!b)
  viewer.onPaint = b ? paint : null
}
const stopBrush = () => { if (brush) setBrush(null) }
for (const n of ['erase', 'restore'] as const) $(n).onclick = () => setBrush(brush === n ? null : n)

const tip = document.createElement('canvas')
/** Puts one soft-edged dab on the cutout. */
function dab(c: Cutout, restore: boolean, x: number, y: number, size: number) {
  const r = Math.max(1, size / 2), d = Math.ceil(size) + 2, left = Math.round(x - d / 2), top = Math.round(y - d / 2)
  tip.width = tip.height = d
  const t = tip.getContext('2d')!, soft = t.createRadialGradient(d / 2, d / 2, r * .7, d / 2, d / 2, r)
  soft.addColorStop(0, '#000'); soft.addColorStop(1, 'transparent')
  t.fillStyle = soft; t.fillRect(0, 0, d, d)
  const on = (canvas: HTMLCanvasElement, op: GlobalCompositeOperation) => {
    const g = canvas.getContext('2d')!; g.globalCompositeOperation = op; g.drawImage(tip, left, top); g.globalCompositeOperation = 'source-over'
  }
  if (!restore) { on(c.mask, 'destination-out'); on(result, 'destination-out'); return }
  on(c.mask, 'source-over')
  t.globalCompositeOperation = 'source-in'; t.drawImage(before, -left, -top)
  on(c.clean, 'source-over'); on(result, 'source-over')
}
function line(c: Cutout, s: Stroke, from: number) {
  for (let i = Math.max(from, 0); i < s.points.length; i++) {
    const [x, y] = s.points[i], [px, py] = s.points[Math.max(0, i - 1)]
    const steps = Math.max(1, Math.ceil(Math.hypot(x - px, y - py) / Math.max(1, s.size / 6)))
    for (let k = 1; k <= steps; k++) dab(c, s.restore, px + (x - px) * k / steps, py + (y - py) * k / steps, s.size)
  }
}
/** Called with positions in photo pixels. `perPixel` is how many photo pixels one screen pixel covers. */
function paint(phase: 'start' | 'move' | 'end' | 'hover' | 'leave', x: number, y: number, perPixel: number, sx: number, sy: number) {
  const size = Number(brushSize.value)
  ring.hidden = phase === 'leave'
  ring.style.width = ring.style.height = size + 'px'; ring.style.left = sx + 'px'; ring.style.top = sy + 'px'
  const c = cutout!
  if (phase === 'start') c.strokes.push({ restore: brush === 'restore', size: size * perPixel, points: [[x, y]] })
  else if (phase === 'move') c.strokes.at(-1)!.points.push([x, y])
  else { if (phase === 'end') refresh(); return }
  const s = c.strokes.at(-1)!
  line(c, s, s.points.length - 1)
}
$('undo').onclick = () => {
  const c = cutout!
  c.strokes.pop()
  c.mask = copy(c.first.mask); c.clean = copy(c.first.clean); drawCut()
  for (const s of c.strokes) line(c, s, 0)
  refresh()
}
$('by-colour').onchange = () => { const on = $<HTMLInputElement>('by-colour').checked; cutout = null; finished = null; startCut(null, on) }

function finish(f: NonNullable<typeof finished>, label: string) {
  finished = f; running = null
  if (!nameBox.dataset.edited) nameBox.value = defaultName()
  caption('cap-after', label, result.width, result.height)
  viewer.size(result.width, result.height); viewer.reset(); viewer.compare(true)
  refresh(); say('Finished'); updateSaved(); if (!matchMedia('(pointer: coarse)').matches) download.focus({ preventScroll: true })
}

function receiveCut(m: Extract<FromWorker, { type: 'cutout' }>) {
  const { w, h } = photo!, clean = document.createElement('canvas'); clean.width = w; clean.height = h
  clean.getContext('2d', { willReadFrequently: true })!.putImageData(new ImageData(new Uint8ClampedArray(m.pixels), w, h), 0, 0)
  let mask = ownMask
  if (!mask) {
    mask = document.createElement('canvas'); mask.width = w; mask.height = h
    const a = new Uint8Array(m.alpha), d = new ImageData(w, h)
    for (let i = 0; i < a.length; i++) d.data[i * 4 + 3] = a[i]
    mask.getContext('2d', { willReadFrequently: true })!.putImageData(d, 0, 0)
  }
  if (m.id !== running?.id) return
  cutout = { mask, clean, first: { mask: copy(mask), clean: copy(clean) }, strokes: [], plain: m.plain, byColour: m.byColour }
  if (running.quiet) { running = null; refresh() } else showCut()
}

function receive(m: FromWorker) {
  if (m.type === 'backend')
    $('device').textContent = m.backend === 'gpu' ? '' : 'This browser can’t use the graphics chip, so photos take longer. Chrome or Edge on a computer is usually fastest.'
  if (m.type === 'preparing' && running) { $('status').textContent = running.kind === 'cut' ? 'Finding the subject' : 'Preparing'; bar.removeAttribute('value') }
  if (!('id' in m) || m.id !== running?.id) return
  if (m.type === 'download') { bar.value = m.loaded / m.total; $('status').textContent = `Loading software, ${mb(m.loaded)} of ${mb(m.total)} MB` }
  if (m.type === 'tile') {
    result.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(m.pixels), m.w, m.h), m.x, m.y)
    const now = performance.now()
    // The first part includes one-off setup, so timing starts after it
    if (m.done === 1) running.first = now
    const each = m.done > 1 ? (now - running.first) / (m.done - 1) : 0
    bar.value = m.done / m.total
    $('status').textContent = `${Math.floor(m.done / m.total * 100)}% done` + (each ? `, ${duration(each * (m.total - m.done) / 1000)}` : '')
  }
  if (m.type === 'cutout') receiveCut(m)
  if (m.type === 'error') failed(m.offline
    ? 'This needs one download before it works offline. Connect to the internet and try again.'
    : running.kind === 'cut' ? 'The background could not be removed. This step needs a lot of memory, so close other tabs or use a computer.'
    : 'The photo could not be finished. Try a smaller size or close other tabs, then try again.')
  if (m.type === 'done') {
    const { kind, scale, masked, key } = running
    finish({ kind, scale, masked, key }, scale === 1 ? 'Cleaned' : 'Upscaled')
  }
}
form.addEventListener('input', refresh)

/* Naming and saving */
const defaultName = () => photo!.name + (finished!.kind === 'cut' ? '' : finished!.scale === 1 ? '-clean' : `-${finished!.scale}x`) + (finished!.masked ? '-no-background' : '')
// Selecting everything on the first tap makes it quick to type a new name
nameBox.addEventListener('focus', () => nameBox.select())
nameBox.addEventListener('input', () => { nameBox.dataset.edited = nameBox.value.trim() ? '1' : '' })
nameBox.addEventListener('blur', () => { if (finished) nameBox.value = cleanName() || defaultName() })
nameBox.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); download.click() } })
/** Drops characters that Windows, macOS or phones refuse, and an ending the person may have typed. */
const cleanName = () => nameBox.value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\.(jpe?g|png|webp)$/i, '').replace(/\s+/g, ' ').replace(/^[ .]+|[ .]+$/g, '')
const fileName = (type: string) => `${cleanName() || defaultName()}.${extension(type)}`

download.onclick = async () => {
  const type = format.value, a = Number(blend.value) / 100
  const c = document.createElement('canvas'); c.width = result.width; c.height = result.height
  const g = c.getContext('2d')!
  g.drawImage(result, 0, 0)
  if (a && finished!.kind === 'up') { g.globalAlpha = a; g.imageSmoothingQuality = 'high'; g.drawImage(texture, 0, 0, c.width, c.height) }
  if (finished!.masked) {
    g.globalAlpha = 1; g.imageSmoothingQuality = 'high'
    g.globalCompositeOperation = 'destination-in'; g.drawImage(cutout!.mask, 0, 0, c.width, c.height)
    const colour = fill()
    if (colour) { g.globalCompositeOperation = 'destination-over'; g.fillStyle = colour; g.fillRect(0, 0, c.width, c.height) }
  }
  const blob = await new Promise<Blob | null>(r => c.toBlob(r, type, .93))
  c.width = c.height = 0
  if (!blob) { $('error').textContent = 'The file could not be created. Try JPEG, or a smaller size.'; return show('error', true) }
  const name = fileName(blob.type)
  if (iPhone) {
    // The share sheet is the only way to save straight to Photos on iPhone
    const file = new File([blob], name, { type: blob.type })
    if (navigator.canShare?.({ files: [file] })) {
      try { return await navigator.share({ files: [file] }) }
      catch (e) { if ((e as Error).name === 'AbortError') return }
    }
  }
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
}

const updateSaved = async () => {
  if (await isSaved(['/models/max.0.bin', '/models/max.1.bin'])) $('max-note').textContent = 'Saved on this device.'
  if (await isSaved(['/models/art.0.bin'])) $('art-note').textContent = 'Saved on this device.'
  if (await isSaved(['/models/cut.0.bin', '/models/cut.1.bin'])) $('cut-note').textContent = 'The software is saved on this device.'
}

updateSaved()
show('cut-phone', matchMedia('(pointer: coarse)').matches)
if (iPhone) download.textContent = 'Save or share'
if (import.meta.env.PROD && 'serviceWorker' in navigator) addEventListener('load', () => navigator.serviceWorker.register('/sw.js'))
