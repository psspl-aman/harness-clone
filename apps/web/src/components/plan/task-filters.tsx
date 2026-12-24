'use client';

import { PRIORITIES, TASK_STATUSES, type TaskDto } from '@ai-harness/shared';
import { Search, X } from 'lucide-react';
import { useState } from 'react';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { PriorityLabel, STATUS } from './badges';

const schema = z.object({
  query: z.string().catch(''),
  status: z.enum(['all', ...TASK_STATUSES]).catch('all'),
  priority: z.enum(['all', ...PRIORITIES]).catch('all'),
});
type Filters = z.infer<typeof schema>;
const empty: Filters = { query: '', status: 'all', priority: 'all' };

export function useTaskFilters(projectId: string) {
  const key = `ai-harness.task-filters.${projectId}`;
  const [filters, setFilters] = useState<Filters>(() => {
    try {
      return schema.parse(JSON.parse(localStorage.getItem(key) ?? '{}'));
    } catch {
      return empty;
    }
  });
  const change = (next: Filters) => {
    setFilters(next);
    try {
      if (next === empty) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Filters still work in memory when browser storage is unavailable.
    }
  };
  const query = filters.query.trim().toLowerCase();
  const active = !!query || filters.status !== 'all' || filters.priority !== 'all';
  const matches = (task: TaskDto) =>
    (filters.status === 'all' || task.status === filters.status) &&
    (filters.priority === 'all' || task.priority === filters.priority) &&
    (!query || task.key.toLowerCase().includes(query) || task.title.toLowerCase().includes(query));
  return { filters, change, matches, active };
}

export function TaskFilterBar({
  filters,
  onChange,
  matching,
  total,
  reorderDisabled,
}: {
  filters: Filters;
  onChange: (next: Filters) => void;
  matching: number;
  total: number;
  reorderDisabled: boolean;
}) {
  return (
    <div role="search" aria-label="Filter tasks" className="@container space-y-2">
      <div className="grid grid-cols-2 gap-2 @2xl:grid-cols-[minmax(0,1fr)_10rem_9rem_auto]">
        <div className="relative col-span-2 min-w-0 @2xl:col-span-1">
          <Search
            className="text-muted-foreground pointer-events-none absolute top-2.5 left-3 size-4"
            aria-hidden
          />
          <Input
            type="search"
            aria-label="Search tasks"
            placeholder="Search title or task key…"
            className="pl-9"
            value={filters.query}
            onChange={(event) => onChange({ ...filters, query: event.target.value })}
          />
        </div>
        <Select
          value={filters.status}
          onValueChange={(value) =>
            onChange({ ...filters, status: schema.shape.status.parse(value) })
          }
        >
          <SelectTrigger className="w-full min-w-0" aria-label="Filter by task status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem>
            {TASK_STATUSES.map((status) => (
              <SelectItem key={status} value={status}>
                {STATUS[status].label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={filters.priority}
          onValueChange={(value) =>
            onChange({ ...filters, priority: schema.shape.priority.parse(value) })
          }
        >
          <SelectTrigger className="w-full min-w-0" aria-label="Filter by task priority">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All priorities</SelectItem>
            {PRIORITIES.map((priority) => (
              <SelectItem key={priority} value={priority}>
                <PriorityLabel priority={priority} />
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          variant="ghost"
          className="col-span-2 justify-self-start @2xl:col-span-1"
          disabled={!filters.query && filters.status === 'all' && filters.priority === 'all'}
          onClick={() => onChange(empty)}
        >
          <X /> Clear filters
        </Button>
      </div>
      <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-2 text-xs">
        <p role="status" aria-label="Task matches">
          Showing {matching} of {total} tasks
        </p>
        {reorderDisabled && <p>Clear filters to reorder tasks.</p>}
      </div>
    </div>
  );
}
