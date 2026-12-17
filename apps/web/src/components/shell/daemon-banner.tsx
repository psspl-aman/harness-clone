'use client';

import { useQuery } from '@tanstack/react-query';
import { AnimatePresence, motion } from 'motion/react';
import { ServerCrash } from 'lucide-react';
import { api, ApiClientError, DAEMON_URL, qk } from '@/lib/api';
import { useConnection } from '@/lib/stores';

/** Shown when the daemon is unreachable or couldn't start; disappears as soon as it's back. */
export function DaemonBanner() {
  const status = useConnection((s) => s.status);
  const system = useQuery({
    queryKey: qk.system,
    queryFn: api.system,
    retry: false,
    refetchInterval: (q) => (q.state.error || status === 'reconnecting' ? 3000 : false),
  });
  const error = system.error instanceof ApiClientError ? system.error : null;
  const failure = error?.startupFailure;
  const show = status === 'reconnecting' || !!error?.isUnreachable || !!failure;

  return (
    <AnimatePresence>
      {show && (
        <motion.div
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          className="overflow-hidden"
        >
          <div
            role="alert"
            className="bg-destructive/10 text-destructive border-destructive/20 flex items-center gap-3 border-b px-6 py-2.5 text-sm"
          >
            <ServerCrash className="size-4 shrink-0" />
            {failure ? (
              <div className="min-w-0 space-y-1">
                <p className="font-medium">The AI Harness daemon couldn’t start</p>
                <p className="font-mono text-xs break-words">{failure.message}</p>
                <p className="text-xs break-words">
                  Nothing is running and your data hasn’t been changed. Database:{' '}
                  <code className="font-mono">{failure.dbPath}</code>
                  {failure.backup && (
                    <>
                      {' '}
                      · Backup: <code className="font-mono">{failure.backup}</code>
                    </>
                  )}
                  . Fix the problem and restart the daemon.
                </p>
              </div>
            ) : (
              <span>
                Can’t reach the AI Harness daemon at <code className="font-mono">{DAEMON_URL}</code>
                . Start it with{' '}
                <code className="bg-destructive/10 rounded px-1 font-mono">pnpm dev:daemon</code> —
                reconnecting automatically.
              </span>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
