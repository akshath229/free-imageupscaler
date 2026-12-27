export type ModelName = 'fast' | 'max' | 'art'
export type Scale = 1 | 2 | 4
export type Job = {
  id: number; pixels: ArrayBuffer; width: number; height: number
  model: ModelName; scale: Scale
  /** 1 removes all grain, 0 keeps most of it. Only the fast model uses this. */
  grain: number
}
export type ToWorker = { type: 'warm' } | { type: 'cancel' } | { type: 'run'; job: Job }
export type FromWorker =
  | { type: 'backend'; backend: 'gpu' | 'cpu' }
  | { type: 'download'; id: number; loaded: number; total: number }
  | { type: 'preparing' }
  | { type: 'tile'; id: number; x: number; y: number; w: number; h: number; pixels: ArrayBuffer; done: number; total: number; backend: 'gpu' | 'cpu' }
  | { type: 'done'; id: number }
  | { type: 'error'; id: number; offline: boolean }
