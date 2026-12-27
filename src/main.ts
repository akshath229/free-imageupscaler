import { viewer } from './viewer'
import { isSaved } from './files'
import type { FromWorker, Job, ModelName, Scale, ToWorker } from './types'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const before = $<HTMLCanvasElement>('before'), result = $<HTMLCanvasElement>('result'), texture = $<HTMLCanvasElement>('texture')
const form = $<HTMLFormElement>('controls'), fileInput = $<HTMLInputElement>('file')
const grain = $<HTMLInputElement>('grain'), blend = $<HTMLInputElement>('blend'), bar = $<HTMLProgressElement>('bar')
const go = $<HTMLButtonElement>('go'), download = $<HTMLButtonElement>('download')

// Largest finished photo, in pixels. Phones, iPhones above all, refuse bigger canvases.
const iPhone = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const LIMIT = iPhone ? 16.7e6 : matchMedia('(pointer: coarse)').matches ? 32e6 : 64e6

let photo: { name: string; w: number; h: number } | null = null
let running: { id: number; scale: Scale; model: ModelName; start: number; first: number } | null = null
let finished: { scale: Scale; key: string } | null = null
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

/* Settings */
const model = () => (form.querySelector('[name=model]:checked') as HTMLInputElement).value as ModelName
const scale = () => Number((form.querySelector('[name=scale]:checked') as HTMLInputElement).value) as Scale
const key = () => `${model()}/${scale()}/${model() === 'fast' ? grain.value : ''}`

function refresh() {
  if (!photo) return
  const m = model(), s = scale(), busy = !!running, current = finished?.key === key()
  show('grain-row', m === 'fast')
  const cm = (px: number) => Math.round(px / 300 * 2.54)
  $('print').textContent = `Prints sharply up to ${cm(photo.w * s)} × ${cm(photo.h * s)} cm (300 DPI).`
  $('grain-out').textContent = grain.value + '%'
  $('blend-out').textContent = blend.value + '%'
  texture.style.opacity = String(Number(blend.value) / 100)
  for (const id of ['quality', 'size']) ($(id) as HTMLFieldSetElement).disabled = busy
  grain.disabled = busy
  show('progress', busy)
  show('go', !busy && !current)
  show('save', !busy && !!finished); show('texture-row', !busy && !!finished)
  go.textContent = finished ? 'Apply new settings' : s === 1 ? 'Clean photo' : 'Upscale photo'
  go.classList.toggle('again', !!finished)
}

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
  for (const c of [before, texture]) {
    c.width = bmp.width; c.height = bmp.height
    const g = c.getContext('2d', { willReadFrequently: c === before })!
    // Photos have no transparency. See-through pictures get a white background.
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0)
  }
  bmp.close()
  result.width = result.height = 1
  finished = null; blend.value = '0'
  $('file-name').textContent = photo.name
  caption('cap-before', 'Original', photo.w, photo.h); caption('cap-after')
  show('intro', false); show('controls', true)
  document.body.classList.add('working'); viewer.cover(false)
  if (matchMedia('(max-width: 860px)').matches) scrollTo({ top: 0 })
  viewer.compare(false); viewer.size(photo.w, photo.h); viewer.reset()
  setUpSizes(); refresh()
  send({ type: 'warm' })
}

const pick = () => { fileInput.value = ''; fileInput.click() }
$('choose').onclick = pick; $('change').onclick = pick
fileInput.onchange = () => open(fileInput.files?.[0])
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

form.onsubmit = e => {
  e.preventDefault()
  if (!photo || running) return
  const { w, h } = photo, s = scale()
  running = { id: nextId++, scale: s, model: model(), start: 0, first: 0 }
  finished = null
  result.width = w * s; result.height = h * s
  viewer.compare(false); viewer.size(w * s, h * s)
  caption('cap-after')
  show('error', false); bar.value = 0; $('status').textContent = 'Getting ready'
  const pixels = before.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, w, h).data.buffer as ArrayBuffer
  const job: Job = { id: running.id, pixels, width: w, height: h, model: running.model, scale: s, grain: Number(grain.value) / 100 }
  send({ type: 'run', job }, [pixels])
  refresh(); say('Started')
  $('cancel').focus({ preventScroll: true })
}
$('cancel').onclick = () => {
  stop(); result.width = result.height = 1
  viewer.size(photo!.w, photo!.h); refresh(); say('Cancelled'); go.focus({ preventScroll: true })
}

function receive(m: FromWorker) {
  if (m.type === 'backend')
    $('device').textContent = m.backend === 'gpu' ? '' : 'This browser can’t use the graphics chip, so photos take longer. Chrome or Edge on a computer is usually fastest.'
  if (m.type === 'preparing' && running) { $('status').textContent = 'Preparing'; bar.removeAttribute('value') }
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
  if (m.type === 'error') failed(m.offline
    ? 'This quality setting needs one download before it works offline. Connect to the internet and try again.'
    : 'The photo could not be finished. Try a smaller size or close other tabs, then try again.')
  if (m.type === 'done') {
    finished = { scale: running.scale, key: key() }; running = null
    caption('cap-after', finished.scale === 1 ? 'Cleaned' : 'Upscaled', result.width, result.height)
    viewer.reset(); viewer.compare(true); refresh(); say('Finished'); updateSaved()
    download.focus({ preventScroll: true })
  }
}
form.addEventListener('input', refresh)

download.onclick = async () => {
  const type = $<HTMLSelectElement>('format').value, a = Number(blend.value) / 100
  const c = document.createElement('canvas'); c.width = result.width; c.height = result.height
  const g = c.getContext('2d')!
  g.drawImage(result, 0, 0)
  if (a) { g.globalAlpha = a; g.imageSmoothingQuality = 'high'; g.drawImage(texture, 0, 0, c.width, c.height) }
  const blob = await new Promise<Blob | null>(r => c.toBlob(r, type, .93))
  c.width = c.height = 0
  if (!blob) { $('error').textContent = 'The file could not be created. Try JPEG, or a smaller size.'; return show('error', true) }
  const ext = blob.type === 'image/jpeg' ? 'jpg' : blob.type.split('/')[1]
  const name = `${photo!.name}-${finished!.scale === 1 ? 'clean' : finished!.scale + 'x'}.${ext}`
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
}

updateSaved()
if (iPhone) download.textContent = 'Save or share'
if (import.meta.env.PROD && 'serviceWorker' in navigator) addEventListener('load', () => navigator.serviceWorker.register('/sw.js'))
