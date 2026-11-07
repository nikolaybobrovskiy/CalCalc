// An explicit authenticated account fixture. Production has no test/auth bypass.
import { beforeEach } from 'vitest'
import { selectLocalAccount } from './data/db'
beforeEach(async () => {
  await selectLocalAccount({ id: '00000000-0000-4000-8000-000000000099', isLegacyOwner: false })
})
