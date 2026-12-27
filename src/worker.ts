import type * as Ort from 'onnxruntime-web'
import { getFile, gunzip, OfflineError } from './files'
import { cleanEdges, enlargeMask, SIDE } from './cutout'
import { findFlat, keyOut } from './flat'
import type { Job, CutJob, FromWorker, ToWorker, ModelName } from './types'

declare const __ORT_VERSION__: string
type Weights = { parts: string[]; bytes: number }
type Manifest = Record<ModelName, { graph: string; weights: Weights; keepGrain?: Weights }>
type Backend = 'gpu' | 'cpu'

const post = (m: FromWorker, t: Transferable[] = []) => (self as unknown as Worker).postMessage(m, t)
const MODELS = '/models/'
const UP = 4 // both networks enlarge 4 times
// `core` is the part of each tile that is kept, `pad` the surroundings the network gets to see
const TILE = {
  gpu: { fast: { core: 208, pad: 24 }, max: { core: 160, pad: 16 }, art: { core: 160, pad: 16 } },
  cpu: { fast: { core: 208, pad: 24 }, max: { core: 96, pad: 16 }, art: { core: 160, pad: 16 } },
}

let current = 0
let backend: Backend | null = null
const runtimes: Partial<Record<Backend, Promise<typeof Ort>>> = {}
let session: { key: string; s: Ort.InferenceSession } | null = null
class Cancelled extends Error {}

async function pickBackend(): Promise<Backend> {
  try {
    const gpu = (navigator as any).gpu
    if (gpu && await gpu.requestAdapter({ powerPreference: 'high-performance' })) return 'gpu'
  } catch {}
  return 'cpu'
}

const runtimeFile = (b: Backend) => `/ort/${b}-${__ORT_VERSION__}.bin`

function runtime(b: Backend, onBytes?: (n: number) => void) {
  return runtimes[b] ??= (async () => {
    const zipped = await getFile(runtimeFile(b), onBytes)
    const url = b === 'gpu' ? '/ort/ort.webgpu.min.mjs' : '/ort/ort.wasm.min.mjs'
    const ort: typeof Ort = await import(/* @vite-ignore */ new URL(url, self.location.origin).href)
    ort.env.wasm.wasmBinary = (await gunzip(zipped)).buffer
    const glue = b === 'gpu' ? 'ort-wasm-simd-threaded.asyncify.mjs' : 'ort-wasm-simd-threaded.mjs'
    ort.env.wasm.wasmPaths = { mjs: new URL('/ort/' + glue, self.location.origin).href }
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 2) : 1
    ort.env.logLevel = 'error'
    return ort
  })().catch(e => { delete runtimes[b]; throw e })
}

let halfTable: Float32Array | null = null
/** Weights travel as 16-bit numbers and are expanded to 32-bit here. */
function expand(parts: Uint8Array<ArrayBuffer>[]) {
  if (!halfTable) {
    halfTable = new Float32Array(65536)
    for (let i = 0; i < 65536; i++) {
      const sign = i & 0x8000 ? -1 : 1, e = (i >> 10) & 31, f = i & 1023
      halfTable[i] = sign * (e === 0 ? f * 2 ** -24 : e === 31 ? (f ? NaN : Infinity) : (1 + f / 1024) * 2 ** (e - 15))
    }
  }
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0) / 2)
  let at = 0
  for (const p of parts) {
    const half = new Uint16Array(p.buffer, 0, p.length / 2)
    for (let i = 0; i < half.length; i++) out[at++] = halfTable[half[i]]
  }
  return out
}

let manifest: Promise<Manifest> | null = null
const getManifest = () => manifest ??= getFile(MODELS + 'models.json')
  .then(d => JSON.parse(new TextDecoder().decode(d)) as Manifest)
  .catch(e => { manifest = null; throw e })

async function getSession(job: Pick<Job, 'model' | 'grain'>, b: Backend, onProgress: (loaded: number, total: number) => void) {
  const key = `${b}/${job.model}/${job.model === 'fast' ? job.grain : ''}`
  if (session?.key === key) return { ort: await runtime(b), s: session.s }
  const m = (await getManifest())[job.model]
  const mix = job.model === 'fast' ? 1 - job.grain : 0
  const sets = mix > 0 && m.keepGrain ? [m.weights, m.keepGrain] : [m.weights]
  const needRuntime = !runtimes[b]
  const total = sets.reduce((n, s) => n + s.bytes, 0) + (needRuntime ? (b === 'gpu' ? 7.1e6 : 3.8e6) : 0)
  let loaded = 0
  const add = (n: number) => onProgress(Math.min(loaded += n, total), total)
  const [ort, graph, ...data] = await Promise.all([
    runtime(b, add), getFile(MODELS + m.graph),
    ...sets.map(s => Promise.all(s.parts.map(p => getFile(MODELS + p, add)))),
  ])
  post({ type: 'preparing' })
  const weights = expand(data[0])
  if (data[1]) {
    // Mixing the two trained networks gives every step between "remove grain" and "keep it"
    const keep = expand(data[1])
    for (let i = 0; i < weights.length; i++) weights[i] += (keep[i] - weights[i]) * mix
  }
  await session?.s.release().catch(() => {})
  session = null
  const s = await ort.InferenceSession.create(graph, {
    executionProviders: [b === 'gpu' ? 'webgpu' : 'wasm'],
    externalData: [{ path: 'weights', data: new Uint8Array(weights.buffer) }],
    graphOptimizationLevel: 'all',
  })
  session = { key, s }
  return { ort, s }
}

/** Mirrors a position that falls outside 0..n-1. Mirroring avoids the streaks that repeated edge pixels cause. */
function mirror(i: number, n: number) {
  if (n === 1) return 0
  const p = 2 * (n - 1)
  i = ((i % p) + p) % p
  return i < n ? i : p - i
}

type CutFile = { graph: string; parts: string[]; bytes: number; layout: [channels: number, count: number][] }

async function cutSession(b: Backend, onProgress: (loaded: number, total: number) => void) {
  if (session?.key === b + '/cut') return { ort: await runtime(b), s: session.s }
  const m = JSON.parse(new TextDecoder().decode(await getFile(MODELS + 'cut.json'))) as CutFile
  const total = m.bytes + (runtimes[b] ? 0 : b === 'gpu' ? 7.1e6 : 3.8e6)
  let loaded = 0
  const add = (n: number) => onProgress(Math.min(loaded += n, total), total)
  const [ort, graph, ...parts] = await Promise.all([
    runtime(b, add), getFile(MODELS + m.graph, add).then(gunzip), ...m.parts.map(p => getFile(MODELS + p, add))])
  post({ type: 'preparing' })
  const raw = new Uint8Array(await new Blob(parts).arrayBuffer())
  const weights = new Float32Array(m.layout.reduce((n, [, c]) => n + c, 0))
  let at = 0, from = 0
  for (const [channels, count] of m.layout) {
    if (!channels) {
      weights.set(new Float32Array(raw.slice(from, from + count * 4).buffer), at); from += count * 4
    } else {
      const scale = new Float32Array(raw.slice(from, from + channels * 4).buffer); from += channels * 4
      const q = new Int8Array(raw.buffer, from, count), each = count / channels; from += count
      for (let c = 0, i = 0; c < channels; c++) for (let j = 0; j < each; j++, i++) weights[at + i] = q[i] * scale[c]
    }
    at += count
  }
  await session?.s.release().catch(() => {})
  session = null
  const s = await ort.InferenceSession.create(graph, {
    executionProviders: [b === 'gpu' ? 'webgpu' : 'wasm'],
    externalData: [{ path: 'weights', data: new Uint8Array(weights.buffer) }],
    graphOptimizationLevel: 'all',
    // Reusing buffers less keeps the peak memory within what a browser tab may use
    enableCpuMemArena: false, enableMemPattern: false,
  })
  session = { key: b + '/cut', s }
  return { ort, s }
}

async function cut(job: CutJob) {
  const check = () => { if (current !== job.id) throw new Cancelled() }
  const progress = (loaded: number, total: number) => { if (current === job.id) post({ type: 'download', id: job.id, loaded, total }) }
  const small = new Uint8ClampedArray(job.small)
  let flat: ReturnType<typeof findFlat> = null
  if (job.alpha) return done(new Float32Array(job.alpha))
  const full = new Uint8ClampedArray(job.pixels)
  flat = findFlat(full, job.width, job.height)
  if (flat && (job.byColour ?? flat.graphic)) {
    const mask = keyOut(full, job.width, job.height, flat)
    post({ type: 'cutout', id: job.id, alpha: mask.buffer, pixels: job.pixels, plain: true, byColour: true }, [mask.buffer, job.pixels])
    return
  }
  backend ??= await pickBackend()
  const n = SIDE * SIDE, input = new Float32Array(3 * n)
  const mean = [.485, .456, .406], std = [.229, .224, .225]
  for (let c = 0; c < 3; c++) for (let i = 0; i < n; i++) input[c * n + i] = (small[i * 4 + c] / 255 - mean[c]) / std[c]

  const attempt = async (b: Backend) => {
    const { ort, s } = await cutSession(b, progress)
    check()
    const result = await s.run({ image: new ort.Tensor('float32', input, [1, 3, SIDE, SIDE]) })
    const alpha = Float32Array.from(result.alpha.data as Float32Array)
    result.alpha.dispose()
    if (!alpha.every(v => v >= 0 && v <= 1)) throw new Error('Wrong cutout')
    return alpha
  }
  let r
  try { r = await attempt(backend) } catch (e) {
    if (backend !== 'gpu' || e instanceof Cancelled || e instanceof OfflineError) throw e
    console.warn('GPU failed, continuing on the processor', e)
    backend = 'cpu'; session = null
    check()
    r = await attempt('cpu')
  }
  await new Promise(f => setTimeout(f))
  check()
  done(r)

  function done(found: Float32Array) {
    cleanEdges(new Uint8ClampedArray(job.pixels), job.width, job.height, small, found)
    const alpha = enlargeMask(found, job.width, job.height)
    post({ type: 'cutout', id: job.id, alpha: alpha.buffer, pixels: job.pixels, plain: !!flat, byColour: false }, [alpha.buffer, job.pixels])
  }
}

/** Cuts a square out of the photo, mirroring it where the square runs over the side. */
function crop(px: Uint8ClampedArray, w: number, h: number, x0: number, y0: number, size: number) {
  const out = new Float32Array(3 * size * size), plane = size * size
  const cols = Array.from({ length: size }, (_, x) => mirror(x0 + x, w))
  for (let y = 0, o = 0; y < size; y++) {
    const row = mirror(y0 + y, h) * w
    for (let x = 0; x < size; x++, o++) {
      const i = (row + cols[x]) * 4
      out[o] = px[i] / 255; out[o + plane] = px[i + 1] / 255; out[o + 2 * plane] = px[i + 2] / 255
    }
  }
  return out
}

/** The networks drift slightly in colour. This nudges broad areas back to the original's colour, in place. */
function matchColour(out: Float32Array, input: Float32Array, size: number) {
  const plane = size * size, big = size * UP, R = 8
  const diff = new Float32Array(plane), sum = new Float64Array((size + 1) * (size + 1)), soft = new Float32Array(plane)
  for (let c = 0; c < 3; c++) {
    const O = c * big * big, I = c * plane
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      let s = 0
      for (let j = 0; j < UP; j++) { const r = O + (y * UP + j) * big + x * UP; s += out[r] + out[r + 1] + out[r + 2] + out[r + 3] }
      diff[y * size + x] = input[I + y * size + x] - s / 16
    }
    const W = size + 1
    for (let y = 0; y < size; y++) for (let x = 0, run = 0; x < size; x++) {
      run += diff[y * size + x]; sum[(y + 1) * W + x + 1] = sum[y * W + x + 1] + run
    }
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const a = Math.max(0, x - R), b = Math.min(size, x + R + 1), t = Math.max(0, y - R), d = Math.min(size, y + R + 1)
      soft[y * size + x] = (sum[d * W + b] - sum[t * W + b] - sum[d * W + a] + sum[t * W + a]) / ((b - a) * (d - t))
    }
    for (let y = 0; y < big; y++) {
      const fy = Math.min(size - 1, Math.max(0, (y + .5) / UP - .5)), y0 = fy | 0, y1 = Math.min(size - 1, y0 + 1), ty = fy - y0
      for (let x = 0; x < big; x++) {
        const fx = Math.min(size - 1, Math.max(0, (x + .5) / UP - .5)), x0 = fx | 0, x1 = Math.min(size - 1, x0 + 1), tx = fx - x0
        const p = soft[y0 * size + x0] * (1 - tx) + soft[y0 * size + x1] * tx
        const q = soft[y1 * size + x0] * (1 - tx) + soft[y1 * size + x1] * tx
        out[O + y * big + x] += p * (1 - ty) + q * ty
      }
    }
  }
}

/** Takes the kept part of a tile at the wanted size, averaging down from 4 times. */
function keep(out: Float32Array, size: number, pad: number, w: number, h: number, scale: number) {
  const big = size * UP, plane = big * big, step = UP / scale, n = step * step
  const W = w * scale, H = h * scale, px = new Uint8ClampedArray(W * H * 4)
  for (let y = 0, o = 0; y < H; y++) for (let x = 0; x < W; x++, o += 4) {
    let r = 0, g = 0, b = 0
    for (let j = 0; j < step; j++) for (let i = 0; i < step; i++) {
      const k = (pad * UP + y * step + j) * big + pad * UP + x * step + i
      r += out[k]; g += out[k + plane]; b += out[k + 2 * plane]
    }
    px[o] = r / n * 255; px[o + 1] = g / n * 255; px[o + 2] = b / n * 255; px[o + 3] = 255
  }
  return px
}

async function run(job: Job) {
  const check = () => { if (current !== job.id) throw new Cancelled() }
  const progress = (loaded: number, total: number) => { if (current === job.id) post({ type: 'download', id: job.id, loaded, total }) }
  const px = new Uint8ClampedArray(job.pixels), { width: w, height: h } = job
  backend ??= await pickBackend()

  const attempt = async (b: Backend) => {
    const { ort, s } = await getSession(job, b, progress)
    check()
    const { core, pad } = TILE[b][job.model], size = core + pad * 2
    const cols = Math.ceil(w / core), rows = Math.ceil(h / core)
    for (let r = 0, done = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const x = c * core, y = r * core
      const input = crop(px, w, h, x - pad, y - pad, size)
      const result = await s.run({ input: new ort.Tensor('float32', input, [1, 3, size, size]) })
      const out = result.output.data as Float32Array
      // Some graphics drivers return garbage without reporting an error
      if (b === 'gpu' && done === 0) {
        let a = 0, z = 0
        for (let i = 0; i < input.length; i++) a += input[i]
        for (let i = 0; i < out.length; i++) z += out[i]
        if (!(Math.abs(a / input.length - z / out.length) < 0.15)) throw new Error('GPU returned a wrong picture')
      }
      matchColour(out, input, size)
      const tw = Math.min(core, w - x), th = Math.min(core, h - y)
      const tile = keep(out, size, pad, tw, th, job.scale)
      result.output.dispose()
      await new Promise(f => setTimeout(f)) // let a cancel message through
      check()
      post({ type: 'tile', id: job.id, x: x * job.scale, y: y * job.scale, w: tw * job.scale, h: th * job.scale,
        pixels: tile.buffer, done: ++done, total: cols * rows, backend: b }, [tile.buffer])
    }
  }

  try {
    await attempt(backend)
  } catch (e) {
    if (backend !== 'gpu' || e instanceof Cancelled || e instanceof OfflineError) throw e
    console.warn('GPU failed, continuing on the processor', e)
    backend = 'cpu'; session = null
    check()
    await attempt('cpu')
  }
  post({ type: 'done', id: job.id })
}

let queue: Promise<unknown> = Promise.resolve()
self.onmessage = (e: MessageEvent<ToWorker>) => {
  const m = e.data
  if (m.type === 'cancel') current = 0
  else if (m.type === 'warm') {
    queue = queue.then(async () => { backend ??= await pickBackend(); post({ type: 'backend', backend }); await runtime(backend) }).catch(() => {})
  } else {
    current = m.job.id
    queue = queue.then(() => m.type === 'cut' ? cut(m.job) : run(m.job)).catch(err => {
      if (err instanceof Cancelled) return
      console.error(err)
      post({ type: 'error', id: m.job.id, offline: err instanceof OfflineError })
    })
  }
}
