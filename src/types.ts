export type ModelName = 'fast' | 'max' | 'art'
export type Scale = 1 | 2 | 4
export type Job = {
  id: number; pixels: ArrayBuffer; width: number; height: number
  model: ModelName; scale: Scale
  /** 1 removes all grain, 0 keeps most of it. Only the fast model uses this. */
  grain: number
}
/** `small` is the whole photo squeezed into 1024 × 1024, the size the cutout network works at. */
export type CutJob = { id: number; pixels: ArrayBuffer; width: number; height: number; small: ArrayBuffer
  /** Transparency that came with the file. Given this, only the edges are cleaned. */
  alpha?: ArrayBufferLike
  /** Remove a plain background by its colour. Left out, this is decided from the picture. */
  byColour?: boolean }
export type ToWorker = { type: 'warm' } | { type: 'cancel' } | { type: 'run'; job: Job } | { type: 'cut'; job: CutJob }
export type FromWorker =
  | { type: 'backend'; backend: 'gpu' | 'cpu' }
  | { type: 'download'; id: number; loaded: number; total: number }
  | { type: 'preparing' }
  | { type: 'tile'; id: number; x: number; y: number; w: number; h: number; pixels: ArrayBuffer; done: number; total: number; backend: 'gpu' | 'cpu' }
  | { type: 'done'; id: number }
  /** `alpha` is a full-size mask, 0 for background. `plain` says the background is one colour. `pixels` is the photo with background colour cleaned off the edges. */
  | { type: 'cutout'; id: number; alpha: ArrayBuffer; pixels: ArrayBuffer; plain: boolean; byColour: boolean }
  | { type: 'error'; id: number; offline: boolean }
