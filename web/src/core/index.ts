import wasmUrl from './generated/calcalcCore.wasm?url'
import {
  Ak0Error,
  Ak0Status,
  initKernel,
  initKernelSync,
  isKernelReady,
  Kernel,
  MODULE_REVISION,
  WASM_SHA256,
} from './generated/calcalcCore.g'

let bootPromise: Promise<void> | null = null

export function initCalCalcCore(): Promise<void> {
  if (isKernelReady()) return Promise.resolve()
  if (!bootPromise) {
    bootPromise = initKernel(fetch(wasmUrl)).catch((err) => {
      bootPromise = null
      throw err
    })
  }
  return bootPromise
}

export {
  Ak0Error,
  Ak0Status,
  initKernelSync,
  isKernelReady,
  Kernel,
  MODULE_REVISION,
  WASM_SHA256,
}
export type {
  GoalBalance,
  NutritionValues as CoreNutritionValues,
  WeekdayPlanInput,
} from './generated/calcalcCore.g'
