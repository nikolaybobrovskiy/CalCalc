// An explicit authenticated account fixture. Production has no test/auth bypass.
import { beforeEach } from 'vitest'
import { initKernelSync } from './core'
import { WASM_BASE64 } from './core/generated/calcalcCore.inline'
import { selectLocalAccount } from './data/db'

const binary = atob(WASM_BASE64)
const bytes = new Uint8Array(binary.length)
for (let i = 0; i < binary.length; i += 1) {
  bytes[i] = binary.charCodeAt(i)
}
initKernelSync(bytes)

beforeEach(async () => {
  await selectLocalAccount({ id: '00000000-0000-4000-8000-000000000099', isLegacyOwner: false })
})
