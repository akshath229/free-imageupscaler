/**
 * Exact cutouts for pictures on one plain colour, such as logos.
 * The network works at 1024 × 1024 and leaves thin traces of the background there. When the
 * background is a single known colour, every edge pixel can be worked out instead.
 */
type Flat = { colour: [number, number, number]; noise: number; graphic: boolean }

/** Looks for one colour all round the edge of the picture, and whether it is a drawing or a photo. */
export function findFlat(px: Uint8ClampedArray, w: number, h: number): Flat | null {
  const at: number[] = [], step = Math.max(1, Math.floor((w + h) / 2000))
  for (let x = 0; x < w; x += step) at.push(x, w + x, (h - 1) * w + x, (h - 2) * w + x)
  for (let y = 0; y < h; y += step) at.push(y * w, y * w + 1, y * w + w - 1, y * w + w - 2)
  const colour = [0, 1, 2].map(c => at.map(i => px[i * 4 + c]).sort((a, b) => a - b)[at.length >> 1]) as Flat['colour']
  const away = at.map(i => Math.hypot(px[i * 4] - colour[0], px[i * 4 + 1] - colour[1], px[i * 4 + 2] - colour[2])).sort((a, b) => a - b)
  if (away[Math.floor(away.length * .85)] > 22) return null
  // Drawings use a handful of colours over and over. Photos spread across many.
  const bins = new Map<number, number>(), jump = Math.max(1, Math.floor(Math.sqrt(w * h / 60000)))
  let n = 0
  for (let y = 0; y < h; y += jump) for (let x = 0; x < w; x += jump) {
    const i = (y * w + x) * 4
    if (Math.hypot(px[i] - colour[0], px[i + 1] - colour[1], px[i + 2] - colour[2]) < 26) continue
    const k = (px[i] >> 4) << 8 | (px[i + 1] >> 4) << 4 | px[i + 2] >> 4
    bins.set(k, (bins.get(k) ?? 0) + 1); n++
  }
  const top = [...bins.values()].sort((a, b) => b - a).slice(0, 10).reduce((a, b) => a + b, 0)
  return { colour, noise: Math.max(9, Math.min(24, away[Math.floor(away.length * .8)] * 1.8)), graphic: n > 0 && top / n > .72 }
}

/** Removes the colour everywhere. Changes `px` to clean edge colours and returns a full-size mask. */
export function keyOut(px: Uint8ClampedArray, w: number, h: number, { colour: B, noise }: Flat) {
  const n = w * h, R = 3, src = px.slice(), mask = new Uint8Array(n)
  const dist = new Uint8Array(n) // distance from the background colour, capped at 255
  for (let i = 0; i < n; i++) dist[i] = Math.min(255, Math.hypot(src[i * 4] - B[0], src[i * 4 + 1] - B[1], src[i * 4 + 2] - B[2]))
  const close = (a: number, b: number) =>
    Math.abs(src[a * 4] - src[b * 4]) + Math.abs(src[a * 4 + 1] - src[b * 4 + 1]) + Math.abs(src[a * 4 + 2] - src[b * 4 + 2]) < 40
  // "Solid" pixels sit in an even area of the drawing, so their colour is a true one and not a blend
  const solid = new Uint8Array(n), least = Math.max(34, noise * 2)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x
    if (dist[i] < least) continue
    if ((x === 0 || close(i, i - 1)) && (x === w - 1 || close(i, i + 1)) && (y === 0 || close(i, i - w)) && (y === h - 1 || close(i, i + w))) solid[i] = 1
  }
  // JPEG compression leaves small dark smudges between shapes. They are not part of the drawing.
  const stack = new Int32Array(n), seen = new Uint8Array(n)
  for (let s = 0; s < n; s++) {
    if (!solid[s] || seen[s]) continue
    let size = 1, sum = 0
    stack[0] = s; seen[s] = 1
    for (let k = 0; k < size; k++) {
      const i = stack[k], x = i % w; sum += dist[i]
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w])
        if (j >= 0 && j < n && solid[j] && !seen[j]) { seen[j] = 1; stack[size++] = j }
    }
    if (size < 60 && sum / size < 130) for (let k = 0; k < size; k++) solid[stack[k]] = 0
  }
  // The drawing's main colours, for hairlines and small lettering that never reach full strength
  const tally = new Map<number, [number, number, number, number]>()
  for (let i = 0; i < n; i++) if (solid[i]) {
    const k = (src[i * 4] >> 4) << 8 | (src[i * 4 + 1] >> 4) << 4 | src[i * 4 + 2] >> 4, t = tally.get(k) ?? [0, 0, 0, 0]
    t[0]++; for (let c = 0; c < 3; c++) t[c + 1] += src[i * 4 + c]
    tally.set(k, t)
  }
  const palette = [...tally.values()].sort((a, b) => b[0] - a[0]).slice(0, 8).filter(t => t[0] > 30).map(t => [t[1] / t[0], t[2] / t[0], t[3] / t[0]])
  /** The palette colour that this pixel is most likely a faded version of. */
  const trueColour = (i: number) => {
    let best = 40, found: number[] | null = null
    const v = [0, 1, 2].map(c => src[i * 4 + c] - B[c])
    for (const p of palette) {
      const f = p.map((q, c) => q - B[c]), a = (v[0] * f[0] + v[1] * f[1] + v[2] * f[2]) / (f[0] ** 2 + f[1] ** 2 + f[2] ** 2)
      const miss = Math.hypot(v[0] - a * f[0], v[1] - a * f[1], v[2] - a * f[2])
      if (a < 1.1 && miss < best) { best = miss; found = p }
    }
    return found
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x
    if (solid[i]) { mask[i] = 255; continue }
    if (dist[i] <= noise * .6) continue
    const o = i * 4, r = src[o] - B[0], g = src[o + 1] - B[1], b = src[o + 2] - B[2]
    // An edge pixel is background mixed with a nearby true colour. Find the colour that explains it best.
    let best = 1e9, alpha = 0, from = -1, touches = false, far = -1, any = false
    for (let v = Math.max(0, y - R); v <= Math.min(h - 1, y + R); v++) for (let u = Math.max(0, x - R); u <= Math.min(w - 1, x + R); u++) {
      const j = v * w + u
      if (dist[j] <= noise) { touches = true; continue }
      if (far < 0 || dist[j] > dist[far]) far = j
      if (!solid[j]) continue
      any = true
      const q = j * 4, fr = src[q] - B[0], fg = src[q + 1] - B[1], fb = src[q + 2] - B[2]
      const a = Math.min(1, Math.max(0, (r * fr + g * fg + b * fb) / (fr * fr + fg * fg + fb * fb)))
      const miss = Math.hypot(r - a * fr, g - a * fg, b - a * fb) + (Math.abs(u - x) + Math.abs(v - y)) * .4
      if (miss < best) { best = miss; alpha = a; from = j }
    }
    // `alpha` is well below half only when the pixel is mostly background, as in a narrow gap
    if (!touches && (alpha > .6 || !any || best > 48)) { if (any || dist[i] > 130) mask[i] = 255; continue } // inside the drawing: a blend of two of its own colours
    let edge: ArrayLike<number> = src.subarray(Math.max(0, from) * 4, Math.max(0, from) * 4 + 3)
    if (!any) { // hairlines have no solid middle
      if (far < 0 || dist[far] < 90) continue
      edge = trueColour(far) ?? src.subarray(far * 4, far * 4 + 3)
    }
    // Compression can shift an edge pixel's tint, so strength is what counts next to the background
    if (any && best > 24) { // two of the drawing's own colours meeting close to the edge
      let beside = false
      for (const j of [x > 0 ? i - 1 : i, x < w - 1 ? i + 1 : i, y > 0 ? i - w : i, y < h - 1 ? i + w : i]) if (dist[j] < dist[i] * .6) beside = true
      if (!beside) { mask[i] = 255; continue }
    }
    if (!any || best > 24) alpha = Math.min(1, dist[i] / Math.min(255, Math.hypot(edge[0] - B[0], edge[1] - B[1], edge[2] - B[2])))
    const a = Math.min(1, Math.max(0, (alpha - .1) / .82))
    mask[i] = Math.round(a * 255)
    if (a > 0) for (let c = 0; c < 3; c++) px[o + c] = edge[c]
  }
  // Compression leaves faint specks around lettering. Drop marks that aren't attached to anything solid.
  for (let i = 0; i < n; i++) if (mask[i] && mask[i] < 90 && !solid[i]) {
    const x = i % w, y = (i / w) | 0
    let held = false
    for (let v = Math.max(0, y - 2); v <= Math.min(h - 1, y + 2) && !held; v++) for (let u = Math.max(0, x - 2); u <= Math.min(w - 1, x + 2); u++) if (mask[v * w + u] > 200) { held = true; break }
    if (!held) mask[i] = 0
  }
  return mask
}
