/** Side of the square the cutout network works at. */
export const SIDE = 1024

/** Average over a (2r+1) square, using running sums so the radius doesn't affect speed. */
function blur(src: Float32Array, r: number) {
  const N = SIDE, tmp = new Float32Array(N * N), out = new Float32Array(N * N)
  for (const [a, b, step, line] of [[src, tmp, 1, N], [tmp, out, N, 1]] as const) {
    for (let l = 0; l < N; l++) {
      const o = l * line
      let sum = 0
      for (let i = 0; i <= Math.min(r, N - 1); i++) sum += a[o + i * step]
      for (let i = 0; i < N; i++) {
        b[o + i * step] = sum / (Math.min(N - 1, i + r) - Math.max(0, i - r) + 1)
        if (i + r + 1 < N) sum += a[o + (i + r + 1) * step]
        if (i - r >= 0) sum -= a[o + (i - r) * step]
      }
    }
  }
  return out
}

/**
 * Hair and soft edges are a mix of the subject and what was behind it. Left alone, they show as a
 * coloured fringe on a new background. This estimates both colours (blur fusion, Forte 2021) and
 * takes the old background out of the full-size photo, in place. Tidies `alpha` in place too.
 */
export function cleanEdges(px: Uint8ClampedArray, w: number, h: number, small: Uint8ClampedArray, alpha: Float32Array) {
  const n = SIDE * SIDE
  for (let i = 0; i < n; i++) alpha[i] = Math.min(1, Math.max(0, (alpha[i] - .03) / .94))
  const F = [0, 1, 2].map(c => Float32Array.from({ length: n }, (_, i) => small[i * 4 + c] / 255))
  const B = F.map(f => f.slice()), I = F.map(f => f.slice())
  for (const r of [90, 6]) {
    const A = blur(alpha, r)
    for (let c = 0; c < 3; c++) {
      const f = F[c], b = B[c], im = I[c]
      const fa = blur(f.map((v, i) => v * alpha[i]), r), ba = blur(b.map((v, i) => v * (1 - alpha[i])), r)
      for (let i = 0; i < n; i++) {
        const bf = fa[i] / (A[i] + 1e-5), bb = ba[i] / (1 - A[i] + 1e-5), a = alpha[i]
        f[i] = Math.min(1, Math.max(0, bf + a * (im[i] - a * bf - (1 - a) * bb)))
        b[i] = bb
      }
    }
  }
  // Apply at full size: exact where the subject is solid, estimated only along soft edges
  const at = (m: Float32Array, i: number, dx: number, dy: number, fx: number, fy: number) =>
    (m[i] * (1 - fx) + m[i + dx] * fx) * (1 - fy) + (m[i + dy] * (1 - fx) + m[i + dy + dx] * fx) * fy
  for (let y = 0; y < h; y++) {
    const sy = Math.min(SIDE - 1, Math.max(0, (y + .5) * SIDE / h - .5)), y0 = sy | 0, fy = sy - y0, dy = y0 < SIDE - 1 ? SIDE : 0
    for (let x = 0; x < w; x++) {
      const sx = Math.min(SIDE - 1, Math.max(0, (x + .5) * SIDE / w - .5)), x0 = sx | 0, fx = sx - x0, dx = x0 < SIDE - 1 ? 1 : 0
      const i = y0 * SIDE + x0, a = at(alpha, i, dx, dy, fx, fy)
      if (a > .995) continue
      const o = (y * w + x) * 4, t = Math.min(1, Math.max(0, (a - .3) / .5)) // trust the photo more where it is more solid
      for (let c = 0; c < 3; c++) {
        const f = at(F[c], i, dx, dy, fx, fy)
        if (!t) { px[o + c] = f * 255; continue }
        const exact = Math.min(1, Math.max(0, (px[o + c] / 255 - (1 - a) * at(B[c], i, dx, dy, fx, fy)) / a))
        px[o + c] = (f + (exact - f) * t) * 255
      }
    }
  }
}

/** Stretches the 1024 × 1024 mask over the full photo. */
export function enlargeMask(alpha: Float32Array, w: number, h: number) {
  const out = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    const sy = Math.min(SIDE - 1, Math.max(0, (y + .5) * SIDE / h - .5)), y0 = sy | 0, fy = sy - y0, dy = y0 < SIDE - 1 ? SIDE : 0
    for (let x = 0; x < w; x++) {
      const sx = Math.min(SIDE - 1, Math.max(0, (x + .5) * SIDE / w - .5)), x0 = sx | 0, fx = sx - x0, dx = x0 < SIDE - 1 ? 1 : 0, i = y0 * SIDE + x0
      out[y * w + x] = Math.round(255 * ((alpha[i] * (1 - fx) + alpha[i + dx] * fx) * (1 - fy) + (alpha[i + dy] * (1 - fx) + alpha[i + dy + dx] * fx) * fy))
    }
  }
  return out
}
