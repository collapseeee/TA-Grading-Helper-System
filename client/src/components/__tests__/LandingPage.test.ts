import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { AssignmentSummary } from '../../types';
import LandingPage from '../LandingPage.vue';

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
