// The pencil next to the food form's manufacturer picker (design item 76): shown only for an
// existing manufacturer, renames through the device's store, mirrors the server's name rules,
// changes nothing on Cancel or Escape, leaves the food draft otherwise alone, and shows a rename
// the server refused.
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref, type Ref } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { ManufacturerView } from '@/api/types'
import { appSync } from '@/data/appSync'
import { closeLocalDb } from '@/data/db'
import { notifyDataChanged } from '@/data/changes'
import { createManufacturer, getManufacturer, listOutbox, renameManufacturer, searchManufacturers } from '@/data/repo'
import type { RejectedChange } from '@/data/sync'
import { emptyDraft, type FoodDraft } from '@/lib/foodDraft'
import FoodForm from './FoodForm.vue'

vi.mock('@/data/appSync', async () => {
  const { reactive } = await import('vue')
  return { appSync: { state: reactive({ rejected: [] as RejectedChange[], marks: {} as Record<string, string> }), discardRejected: vi.fn() } }
})

let wrapper: VueWrapper | null = null
let draft: Ref<FoodDraft>

function mountForm(manufacturer: ManufacturerView | null): void {
  draft = ref({ ...emptyDraft('Kefir 2.5%'), kcal: '53', protein: '2.9', fat: '2.5', carbs: '4', manufacturer }) as Ref<FoodDraft>
  const Host = defineComponent({
    setup: () => () => h(FoodForm, {
      modelValue: draft.value,
      'onUpdate:modelValue': (value: FoodDraft) => { draft.value = value },
      mode: 'edit',
    }),
  })
  wrapper = mount(Host, { attachTo: document.body })
}

const pencil = () => wrapper!.find('[data-test="manufacturer-rename"]')

/** Lets the store's IndexedDB work (fake-indexeddb answers on later macrotasks) and the re-render finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
    await flushPromises()
  }
}
const editorInput = () => wrapper!.find<HTMLInputElement>('[data-test="manufacturer-rename-input"]')
const pickerText = () => wrapper!.find<HTMLInputElement>('[data-test="manufacturer-input"]').element.value

async function openEditor(): Promise<void> {
  await pencil().trigger('click')
  await settle()
}

async function typeName(name: string): Promise<void> {
  await editorInput().setValue(name)
}

describe('FoodForm manufacturer rename', () => {
  let maker: ManufacturerView

  beforeEach(async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    await closeLocalDb()
    appSync.state.rejected = []
    appSync.state.marks = {}
    maker = await createManufacturer('Prostokvashino')
  })

  afterEach(async () => {
    wrapper?.unmount()
    wrapper = null
    await closeLocalDb()
    vi.unstubAllGlobals()
  })

  it('shows the pencil only for a chosen manufacturer', async () => {
    mountForm(null)
    expect(pencil().exists()).toBe(false)

    // Typed text that is not a manufacturer yet offers "Create", not a rename.
    await wrapper!.find('[data-test="manufacturer-input"]').setValue('Vkusvill')
    expect(pencil().exists()).toBe(false)
    wrapper!.unmount()

    mountForm(maker)
    expect(pencil().attributes('aria-label')).toBe('Edit manufacturer name')
  })

  it('opens an editor with the current name and focus, saying the name is shared', async () => {
    mountForm(maker)
    await openEditor()

    expect(editorInput().element.value).toBe('Prostokvashino')
    expect(document.activeElement).toBe(editorInput().element)
    expect(wrapper!.find('[data-test="manufacturer-rename-editor"]').text()).toContain('It applies to all foods of this manufacturer.')
  })

  it('saves with Enter: the store, the outbox, the picker and the draft get the new name', async () => {
    mountForm(maker)
    const before = JSON.stringify({ ...draft.value, manufacturer: null })
    await openEditor()
    await typeName('Простоквашино')
    await editorInput().trigger('keydown', { key: 'Enter' })
    await settle()

    expect(wrapper!.find('[data-test="manufacturer-rename-editor"]').exists()).toBe(false)
    expect(await getManufacturer(maker.id)).toEqual({ id: maker.id, name: 'Простоквашино' })
    expect((await listOutbox()).at(-1)?.op).toMatchObject({ type: 'UpsertManufacturer', manufacturer: { uid: maker.id, name: 'Простоквашино' } })
    expect(pickerText()).toBe('Простоквашино')
    expect(draft.value.manufacturer).toEqual({ id: maker.id, name: 'Простоквашино' })
    // Nothing else in the food changed, and the food's Save is not involved.
    expect(JSON.stringify({ ...draft.value, manufacturer: null })).toBe(before)
    expect(wrapper!.findComponent(FoodForm).emitted('save')).toBeUndefined()
  })

  it('saves with the Save button', async () => {
    mountForm(maker)
    await openEditor()
    await typeName('Prostokvashino Dairy')
    await wrapper!.find('[data-test="manufacturer-rename-save"]').trigger('click')
    await settle()

    expect(await searchManufacturers('dairy')).toEqual([{ id: maker.id, name: 'Prostokvashino Dairy' }])
  })

  it('rejects an empty name and keeps the editor open', async () => {
    mountForm(maker)
    await openEditor()
    await typeName('  ')
    await wrapper!.find('[data-test="manufacturer-rename-save"]').trigger('click')
    await settle()

    expect(wrapper!.find('[data-test="manufacturer-rename-error"]').text()).toBe('Required.')
    expect(await getManufacturer(maker.id)).toEqual(maker)
    expect(draft.value.manufacturer).toEqual(maker)
  })

  it('rejects a name another manufacturer has', async () => {
    await createManufacturer('Vkusvill')
    mountForm(maker)
    await openEditor()
    await typeName('vkusvill')
    await editorInput().trigger('keydown', { key: 'Enter' })
    await settle()

    expect(wrapper!.find('[data-test="manufacturer-rename-error"]').text()).toBe('A manufacturer with this name already exists.')
    expect(await getManufacturer(maker.id)).toEqual(maker)
    expect(pickerText()).toBe('Prostokvashino')
  })

  it('changes nothing on Cancel or Escape', async () => {
    mountForm(maker)
    const outbox = (await listOutbox()).length

    await openEditor()
    await typeName('Простоквашино')
    await wrapper!.find('[data-test="manufacturer-rename-cancel"]').trigger('click')
    await settle()
    expect(wrapper!.find('[data-test="manufacturer-rename-editor"]').exists()).toBe(false)

    await openEditor()
    expect(editorInput().element.value).toBe('Prostokvashino')
    await typeName('Простоквашино')
    await editorInput().trigger('keydown', { key: 'Escape' })
    await settle()
    expect(wrapper!.find('[data-test="manufacturer-rename-editor"]').exists()).toBe(false)

    expect(await getManufacturer(maker.id)).toEqual(maker)
    expect(await listOutbox()).toHaveLength(outbox)
    expect(draft.value.manufacturer).toEqual(maker)
  })

  it('shows a rename the server refused, and discarding it shows the server name again', async () => {
    mountForm({ id: maker.id, name: 'Простоквашино' })
    appSync.state.rejected = [{
      opId: 'op-1', itemKey: `manufacturer:${maker.id}`, name: 'Простоквашино', type: 'UpsertManufacturer', date: null, kind: null,
      errors: { 'manufacturer.name': ['A manufacturer with this name already exists.'] },
    }]
    await nextTick()

    const notice = wrapper!.find('[data-test="manufacturer-rename-rejected"]')
    expect(notice.text()).toContain('Your change to Простоквашино was not accepted: A manufacturer with this name already exists.')

    vi.mocked(appSync.discardRejected).mockImplementation(async () => { appSync.state.rejected = []; notifyDataChanged() })
    await wrapper!.find('[data-test="manufacturer-rename-discard"]').trigger('click')
    await settle()

    expect(appSync.discardRejected).toHaveBeenCalledWith('op-1')
    expect(wrapper!.find('[data-test="manufacturer-rename-rejected"]').exists()).toBe(false)
    expect(draft.value.manufacturer).toEqual(maker)
  })

  it('follows a name change of the store made elsewhere, such as a discard in the sync list', async () => {
    mountForm(maker)
    const before = JSON.stringify({ ...draft.value, manufacturer: null })

    await renameManufacturer(maker.id, 'Простоквашино')
    await settle()

    expect(draft.value.manufacturer).toEqual({ id: maker.id, name: 'Простоквашино' })
    expect(pickerText()).toBe('Простоквашино')
    expect(JSON.stringify({ ...draft.value, manufacturer: null })).toBe(before)
  })

  it('shows the new name in the picker suggestions after a rename', async () => {
    mountForm(null)
    const picker = wrapper!.find('[data-test="manufacturer-input"]')
    await picker.setValue('Prost')
    await new Promise((resolve) => setTimeout(resolve, 200))
    await settle()
    await wrapper!.findAll('.option').find((o) => o.text() === 'Prostokvashino')!.trigger('click')
    await settle()

    await openEditor()
    await typeName('Простоквашино')
    await editorInput().trigger('keydown', { key: 'Enter' })
    await settle()
    await picker.trigger('focus')

    expect(wrapper!.findAll('.option').map((o) => o.text())).toEqual(['Простоквашино'])
  })
})
