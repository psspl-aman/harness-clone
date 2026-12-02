'use client';

import {
  ArrowUpRight,
  BookOpen,
  CircleHelp,
  Compass,
  FolderKanban,
  Keyboard,
  Menu,
  Search,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useTour } from '@/components/help/tours';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useUi } from '@/lib/stores';
import { isActivePath, isProjectPath, NAV_ITEMS } from './nav';
import { ThemeToggle } from './theme-toggle';

export function Topbar() {
  const setPaletteOpen = useUi((s) => s.setPaletteOpen);
  const pathname = usePathname();
  const current = NAV_ITEMS.find((item) => isActivePath(pathname, item.href));
  const router = useRouter();
  const startTour = useTour((s) => s.start);
  const inProject = isProjectPath(pathname);

  return (
    <header className="bg-card flex h-14 shrink-0 items-center gap-2 border-b px-[var(--portal-gutter)] md:gap-4">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" className="md:hidden" aria-label="Open navigation">
            <Menu />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {NAV_ITEMS.map((item) => (
            <DropdownMenuItem key={item.href} asChild>
              <Link href={item.href} aria-current={item === current ? 'page' : undefined}>
                <item.icon /> {item.label}
              </Link>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {current && (
        <span className="text-foreground hidden shrink-0 text-[13px] font-semibold md:block">
          {current.label}
        </span>
      )}
      <div className="ml-auto flex min-w-0 items-center gap-1.5">
        <Button
          variant="outline"
          onClick={() => setPaletteOpen(true)}
          aria-label="Search or jump to"
          data-tour="search"
          className="bg-card text-muted-foreground h-8 min-w-0 shrink justify-start gap-2 px-2.5 text-xs font-normal shadow-none sm:w-64"
        >
          <Search className="size-3.5" />
          <span className="truncate">Search or jump to</span>
          <kbd className="bg-muted ml-auto hidden rounded border px-1.5 font-mono text-[10px] sm:inline">
            Ctrl / ⌘ K
          </kbd>
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground px-2 text-xs"
              aria-label="Help"
              data-tour="help"
            >
              <CircleHelp className="size-4" />
              <span className="hidden sm:inline">Help</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem asChild>
              <Link href="/help">
                <BookOpen /> Help center
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                router.push('/');
                startTour('app');
              }}
            >
              <Compass /> Welcome tour
            </DropdownMenuItem>
            {inProject && (
              <DropdownMenuItem onSelect={() => startTour('project')}>
                <FolderKanban /> Tour this project
              </DropdownMenuItem>
            )}
            <DropdownMenuItem asChild>
              <Link href="/help#shortcuts">
                <Keyboard /> Keyboard shortcuts
              </Link>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild>
              <a href="/welcome">
                <ArrowUpRight /> About AI Harness
              </a>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <ThemeToggle />
      </div>
    </header>
  );
}
