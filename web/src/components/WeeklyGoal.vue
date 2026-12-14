<script setup lang="ts">
import { ref } from 'vue'
import { ApiError, request } from '@/api/client'
import type { CalorieGoal, GoalBalance } from '@/api/types'
import { formatAmount } from '@/lib/nutrition'
import { t } from '@/locale'

defineProps<{ balance?: GoalBalance | null }>()
const emit = defineEmits<{ changed: [] }>()
const editing = ref(false)
const configured = ref(false)
const busy = ref(false)
const error = ref('')
const weeklyKcal = ref<number | ''>('')
const startDate = ref('')

async function run(method: 'GET' | 'PUT' | 'DELETE') {
  busy.value = true
  error.value = ''
  try {
    const body = method === 'PUT' ? { weeklyKcal: weeklyKcal.value, startDate: startDate.value } : undefined
    const { data } = await request<{ goal: CalorieGoal | null }>(method, '/api/calorie-goal', body)
    if (method === 'GET') {
      configured.value = !!data.goal
      weeklyKcal.value = data.goal?.weeklyKcal ?? ''
      startDate.value = data.goal?.startDate ?? ''
      editing.value = true
    } else {
      editing.value = false
      emit('changed')
    }
  } catch (e) {
    const fields = e instanceof ApiError ? e.fieldErrors : {}
    error.value = fields.startDate ? 'Choose a Monday.' : fields.weeklyKcal
      ? 'Enter 0.1 to 70000 kcal, with at most one decimal place.' : 'Cannot access goal. Please try again.'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="goal">
    <div v-if="balance" data-test="balance">
      <strong>{{ balance.deltaKcal > 0 ? t('Over plan') : balance.deltaKcal < 0 ? t('Under plan') : t('On plan') }}:
        {{ formatAmount(Math.abs(balance.deltaKcal)) }} {{ t('kcal') }}</strong>
      <div>
        {{ t('Synced since') }} {{ balance.startDate }} · {{ t('Actual') }}: {{ formatAmount(balance.actualKcal) }} {{ t('kcal') }}
        · {{ t('Planned') }}: {{ formatAmount(balance.plannedKcal) }} {{ t('kcal') }}
      </div>
    </div>
    <button v-if="!editing" type="button" :disabled="busy" @click="run('GET')">{{ t('Weekly calorie goal') }}</button>
    <form v-else @submit.prevent="run('PUT')">
      <label>{{ t('Weekly calorie goal') }} ({{ t('kcal') }})
        <input v-model="weeklyKcal" type="number" required min="0.1" max="70000" step="0.1" />
      </label>
      <label>{{ t('Start date (Monday)') }}
        <input v-model="startDate" type="date" required min="0001-01-01" step="7" />
      </label>
      <button type="submit" :disabled="busy">{{ t('Save') }}</button>
      <button v-if="configured" type="button" :disabled="busy" @click="run('DELETE')">{{ t('Disable goal') }}</button>
      <button type="button" :disabled="busy" @click="editing = false; error = ''">{{ t('Cancel') }}</button>
    </form>
    <p v-if="error" role="alert">{{ t(error) }}</p>
  </section>
</template>

<style scoped>
.goal, label { display: grid; gap: .4rem; justify-items: start; }
form { display: flex; flex-wrap: wrap; align-items: end; gap: .6rem; }
input { max-width: 100%; }
</style>
