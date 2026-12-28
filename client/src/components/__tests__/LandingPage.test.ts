import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssignmentSummary } from '../../types';
import LandingPage from '../LandingPage.vue';

const mockApi = vi.hoisted(() => ({
  updateAssignmentNote: vi.fn(),
}));

vi.mock('../../api/client', () => mockApi);

function makeSummary(overrides: Partial<AssignmentSummary> & { id: string; name: string }): AssignmentSummary {
  return {
    dueDate: '2026-12-10T16:59:00.000Z',
    maxScore: 10,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    studentCount: 10,
    checkedCount: 5,
    ...overrides,
  };
}

describe('LandingPage course filtering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('hides the course filter bar when no assignment has a courseName', () => {
    const wrapper = mount(LandingPage, {
      props: {
        assignments: [
          makeSummary({ id: 'a1', name: 'Lab 1' }),
          makeSummary({ id: 'a2', name: 'Lab 2' }),
        ],
      },
    });

    expect(wrapper.find('[data-testid="course-filter-bar"]').exists()).toBe(false);
    expect(wrapper.findAll('h2').map((h) => h.text())).toEqual(['Lab 1', 'Lab 2']);
  });

  it('shows All Courses, sorted course pills with counts, and No Course, and filters on click', async () => {
    const assignments: AssignmentSummary[] = [
      makeSummary({ id: 'a1', name: 'Lab 1', courseName: '953102 — OOP' }),
      makeSummary({ id: 'a2', name: 'Lab 2', courseName: '953102 — OOP' }),
      makeSummary({ id: 'a3', name: 'Homework 1', courseName: '204111 — Fundamentals' }),
      makeSummary({ id: 'a4', name: 'Standalone Quiz' }),
    ];

    const wrapper = mount(LandingPage, {
      props: { assignments },
    });

    expect(wrapper.find('[data-testid="course-filter-bar"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="course-filter-all"]').text()).toContain('All Courses');
    expect(wrapper.find('[data-testid="course-filter-all"]').text()).toContain('4');

    const optionPills = wrapper.findAll('[data-testid="course-filter-option"]');
    expect(optionPills).toHaveLength(2);
    expect(optionPills[0].text()).toContain('204111 — Fundamentals');
    expect(optionPills[0].text()).toContain('1');
    expect(optionPills[1].text()).toContain('953102 — OOP');
    expect(optionPills[1].text()).toContain('2');

    expect(wrapper.find('[data-testid="course-filter-none"]').text()).toContain('No Course');
    expect(wrapper.find('[data-testid="course-filter-none"]').text()).toContain('1');

    // Filter by 953102 — OOP
    await optionPills[1].trigger('click');
    expect(wrapper.findAll('h2').map((h) => h.text())).toEqual(['Lab 1', 'Lab 2']);

    // Filter by No Course
    await wrapper.find('[data-testid="course-filter-none"]').trigger('click');
    expect(wrapper.findAll('h2').map((h) => h.text())).toEqual(['Standalone Quiz']);

    // Restore All Courses
    await wrapper.find('[data-testid="course-filter-all"]').trigger('click');
    expect(wrapper.findAll('h2').map((h) => h.text())).toEqual([
      'Lab 1',
      'Lab 2',
      'Homework 1',
      'Standalone Quiz',
    ]);
  });

  it('toggles course filter when clicking a card course badge without emitting open-assignment', async () => {
    const wrapper = mount(LandingPage, {
      props: {
        assignments: [
          makeSummary({ id: 'a1', name: 'Lab 1', courseName: '953102 — OOP' }),
          makeSummary({ id: 'a2', name: 'Homework 1', courseName: '204111 — Fundamentals' }),
        ],
      },
    });

    const firstBadge = wrapper.findAll('[data-testid="card-course-badge"]')[0];
    await firstBadge.trigger('click');

    expect(wrapper.emitted('open-assignment')).toBeUndefined();
    expect(wrapper.findAll('h2').map((h) => h.text())).toEqual(['Lab 1']);

    // Clicking the badge again clears back to all courses
    await wrapper.find('[data-testid="card-course-badge"]').trigger('click');
    expect(wrapper.findAll('h2').map((h) => h.text())).toEqual(['Lab 1', 'Homework 1']);
  });

  it('combines course filter with search text and resets both via Clear filters', async () => {
    const wrapper = mount(LandingPage, {
      props: {
        assignments: [
          makeSummary({ id: 'a1', name: 'Lab 1', courseName: '953102 — OOP' }),
          makeSummary({ id: 'a2', name: 'Lab 2', courseName: '953102 — OOP' }),
          makeSummary({ id: 'a3', name: 'Homework 1', courseName: '204111 — Fundamentals' }),
        ],
      },
    });

    // Select 953102 — OOP
    await wrapper.findAll('[data-testid="course-filter-option"]')[1].trigger('click');
    const searchInput = wrapper.find('input[type="text"]');
    await searchInput.setValue('Lab 2');
    expect(wrapper.findAll('h2').map((h) => h.text())).toEqual(['Lab 2']);

    // Search for an assignment belonging to another course -> empty filter state
    await searchInput.setValue('Homework');
    expect(wrapper.findAll('h2')).toHaveLength(0);
    expect(wrapper.text()).toContain('No assignments match "Homework" in');
    expect(wrapper.text()).toContain('953102 — OOP');

    await wrapper.find('[data-testid="clear-filters-btn"]').trigger('click');
    expect((searchInput.element as HTMLInputElement).value).toBe('');
    expect(wrapper.findAll('h2').map((h) => h.text())).toEqual(['Lab 1', 'Lab 2', 'Homework 1']);
  });

  it('resets selectedCourse to All Courses when the last assignment of that course is removed', async () => {
    const lab1 = makeSummary({ id: 'a1', name: 'Lab 1', courseName: '953102 — OOP' });
    const hw1 = makeSummary({ id: 'a2', name: 'Homework 1', courseName: '204111 — Fundamentals' });

    const wrapper = mount(LandingPage, {
      props: {
        assignments: [lab1, hw1],
      },
    });

    // Filter to 953102 — OOP
    await wrapper.findAll('[data-testid="course-filter-option"]')[1].trigger('click');
    expect(wrapper.findAll('h2').map((h) => h.text())).toEqual(['Lab 1']);

    // Remove the only assignment in 953102 — OOP
    await wrapper.setProps({ assignments: [hw1] });
    expect(wrapper.findAll('h2').map((h) => h.text())).toEqual(['Homework 1']);
  });
});

describe('LandingPage editable assignment card notes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('adds, edits (Ctrl+Enter & Escape cancel), deletes inline, handles errors, and filters search by note without opening assignment', async () => {
    const lab1 = makeSummary({ id: 'a1', name: 'Lab 1' });
    const lab2 = makeSummary({ id: 'a2', name: 'Lab 2', note: 'Double-check Q3 rubric' });

    mockApi.updateAssignmentNote
      .mockResolvedValueOnce({
        assignment: { ...lab1, note: 'Line 1\nLine 2' },
        summary: { ...lab1, note: 'Line 1\nLine 2' },
      })
      .mockRejectedValueOnce(new Error('Disk write failed'))
      .mockResolvedValueOnce({
        assignment: { ...lab1, note: 'Updated note' },
        summary: { ...lab1, note: 'Updated note' },
      })
      .mockResolvedValueOnce({
        assignment: { ...lab1, note: undefined },
        summary: { ...lab1, note: undefined },
      });

    const wrapper = mount(LandingPage, {
      props: { assignments: [lab1, lab2] },
    });

    // Search matches assignment.note
    const searchInput = wrapper.find('input[type="text"]');
    await searchInput.setValue('Q3 rubric');
    expect(wrapper.findAll('h2').map((h) => h.text())).toEqual(['Lab 2']);
    await searchInput.setValue('');

    // Legacy card without note shows "+ Add note" button
    await wrapper.get('[data-testid="add-note-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.emitted('open-assignment')).toBeUndefined();

    // Save multi-line note via Save button
    await wrapper.get('[data-testid="note-textarea"]').setValue('Line 1\nLine 2');
    await wrapper.get('[data-testid="note-save-btn"]').trigger('click');
    await flushPromises();

    expect(mockApi.updateAssignmentNote).toHaveBeenNthCalledWith(1, 'a1', 'Line 1\nLine 2');
    expect(wrapper.emitted('open-assignment')).toBeUndefined();
    const updated1 = wrapper.emitted('note-updated')![0][0] as AssignmentSummary;
    await wrapper.setProps({ assignments: [updated1, lab2] });
    expect(wrapper.findAll('[data-testid="card-note-display"]')[0].text()).toContain(
      'Line 1\nLine 2'
    );

    // Edit and cancel via Escape (does not call API or open assignment)
    await wrapper.findAll('[data-testid="edit-note-btn"]')[0].trigger('click');
    await wrapper.get('[data-testid="note-textarea"]').setValue('Discard me');
    await wrapper.get('[data-testid="note-textarea"]').trigger('keydown', { key: 'Escape' });
    expect(wrapper.find('[data-testid="note-textarea"]').exists()).toBe(false);
    expect(mockApi.updateAssignmentNote).toHaveBeenCalledTimes(1);

    // API failure shows inline error banner
    await wrapper.findAll('[data-testid="edit-note-btn"]')[0].trigger('click');
    await wrapper.get('[data-testid="note-textarea"]').setValue('Fail save');
    await wrapper.get('[data-testid="note-save-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="note-error"]').text()).toContain('Disk write failed');

    // Save via Ctrl+Enter succeeds
    await wrapper.get('[data-testid="note-textarea"]').setValue('Updated note');
    await wrapper
      .get('[data-testid="note-textarea"]')
      .trigger('keydown', { key: 'Enter', ctrlKey: true });
    await flushPromises();
    expect(mockApi.updateAssignmentNote).toHaveBeenNthCalledWith(3, 'a1', 'Updated note');
    const updated2 = wrapper.emitted('note-updated')![1][0] as AssignmentSummary;
    await wrapper.setProps({ assignments: [updated2, lab2] });
    expect(wrapper.findAll('[data-testid="card-note-display"]')[0].text()).toContain(
      'Updated note'
    );

    // Inline delete confirmation (Cancel keeps note, Confirm clears it)
    await wrapper.findAll('[data-testid="delete-note-btn"]')[0].trigger('click');
    expect(wrapper.text()).toContain('Delete note?');
    await wrapper.get('[data-testid="cancel-delete-note-btn"]').trigger('click');
    expect(mockApi.updateAssignmentNote).toHaveBeenCalledTimes(3);

    await wrapper.findAll('[data-testid="delete-note-btn"]')[0].trigger('click');
    await wrapper.get('[data-testid="confirm-delete-note-btn"]').trigger('click');
    await flushPromises();
    expect(mockApi.updateAssignmentNote).toHaveBeenNthCalledWith(4, 'a1', '');
    const cleared = wrapper.emitted('note-updated')![2][0] as AssignmentSummary;
    await wrapper.setProps({ assignments: [cleared, lab2] });
    expect(wrapper.find('[data-testid="add-note-btn"]').exists()).toBe(true);
    expect(wrapper.emitted('open-assignment')).toBeUndefined();
  });
});
