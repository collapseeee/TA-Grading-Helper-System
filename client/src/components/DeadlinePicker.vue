<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Calendar, Clock } from 'lucide-vue-next';
import {
  combineLocalDateAndTime24,
  isValidTime24,
  toLocalDatePart,
  toLocalTime24Part,
} from '../utils/deadline';

const props = defineProps<{
  modelValue: string;
  compact?: boolean;
  direction?: 'future' | 'past';
}>();

const dayOffsets = computed(() =>
  props.direction === 'past' ? [-1, -2, -3, -7] : [1, 2, 3]
);

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void;
}>();

const datePart = ref(toLocalDatePart(new Date()));
const timePart = ref('23:59');

watch(
  () => props.modelValue,
  (iso) => {
    if (!iso) return;
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return;
    const nextDate = toLocalDatePart(dt);
    const nextTime = toLocalTime24Part(dt);
    if (nextDate !== datePart.value) datePart.value = nextDate;
    if (nextTime !== timePart.value) timePart.value = nextTime;
  },
  { immediate: true }
);

const timeValid = computed(() => isValidTime24(timePart.value));

function emitCombined() {
  const iso = combineLocalDateAndTime24(datePart.value, timePart.value);
  emit('update:modelValue', iso ?? '');
}

function onDateInput(event: Event) {
  datePart.value = (event.target as HTMLInputElement).value;
  emitCombined();
}

function onTimeInput(event: Event) {
  timePart.value = (event.target as HTMLInputElement).value;
  if (isValidTime24(timePart.value)) {
    emitCombined();
  } else {
    emit('update:modelValue', '');
  }
}

function normalizeTimeOnBlur() {
  const raw = timePart.value.trim();
  const compactMatch = raw.match(/^(\d{2})(\d{2})$/);
  if (compactMatch) {
    const candidate = `${compactMatch[1]}:${compactMatch[2]}`;
    if (isValidTime24(candidate)) {
      timePart.value = candidate;
      emitCombined();
      return;
    }
  }
  const singleHourMatch = raw.match(/^(\d):([0-5]\d)$/);
  if (singleHourMatch) {
    const candidate = `0${singleHourMatch[1]}:${singleHourMatch[2]}`;
    if (isValidTime24(candidate)) {
      timePart.value = candidate;
      emitCombined();
    }
  }
}

function setToday() {
  datePart.value = toLocalDatePart(new Date());
  if (!isValidTime24(timePart.value)) {
    timePart.value = '23:59';
  }
  emitCombined();
}

function shiftDays(days: number) {
  const match = datePart.value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const dt = match
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    : new Date();
  dt.setDate(dt.getDate() + days);
  datePart.value = toLocalDatePart(dt);
  if (!isValidTime24(timePart.value)) {
    timePart.value = '23:59';
  }
  emitCombined();
}

function setBeforeMidnight() {
  timePart.value = '23:59';
  if (!datePart.value) {
    datePart.value = toLocalDatePart(new Date());
  }
  emitCombined();
}
</script>

<template>
  <div class="space-y-1.5">
    <div class="flex flex-wrap items-center gap-1">
      <button
        type="button"
        class="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] font-medium text-slate-300 hover:bg-slate-800"
        @click="setToday"
      >
        Today
      </button>
      <button
        v-for="offset in dayOffsets"
        :key="offset"
        type="button"
        class="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] font-medium text-slate-300 hover:bg-slate-800"
        @click="shiftDays(offset)"
      >
        {{ offset > 0 ? `+${offset}d` : `${offset}d` }}
      </button>
      <button
        type="button"
        class="ml-auto rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300 hover:bg-amber-500/25"
        title="Set time to 23:59 (before midnight)"
        @click="setBeforeMidnight"
      >
        23:59 (Midnight)
      </button>
    </div>

    <div :class="compact ? 'grid grid-cols-5 gap-1.5' : 'grid grid-cols-5 gap-2'">
      <div class="relative col-span-3">
        <Calendar class="pointer-events-none absolute top-2 left-2 h-3.5 w-3.5 text-slate-500" />
        <input
          :value="datePart"
          type="date"
          class="w-full rounded-md border border-slate-700 bg-slate-950 py-1.5 pr-2 pl-7 text-xs text-slate-100 focus:border-amber-500 focus:outline-none"
          @input="onDateInput"
        />
      </div>

      <div class="relative col-span-2">
        <Clock class="pointer-events-none absolute top-2 left-2 h-3.5 w-3.5 text-slate-500" />
        <input
          :value="timePart"
          type="text"
          inputmode="numeric"
          maxlength="5"
          placeholder="23:59"
          title="24-hour format (HH:MM, 00:00 - 23:59)"
          class="w-full rounded-md border bg-slate-950 py-1.5 pr-2 pl-7 font-mono text-xs text-slate-100 focus:outline-none"
          :class="
            timeValid
              ? 'border-slate-700 focus:border-amber-500'
              : 'border-rose-500 focus:border-rose-400'
          "
          @input="onTimeInput"
          @blur="normalizeTimeOnBlur"
        />
      </div>
    </div>

    <p v-if="!timeValid" class="text-[10px] text-rose-400">
      Enter time in 24-hour HH:MM format (00:00 – 23:59).
    </p>
  </div>
</template>
