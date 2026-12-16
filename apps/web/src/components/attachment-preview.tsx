'use client';

import type { StagedAttachmentDto } from '@ai-harness/shared';
import { useQuery } from '@tanstack/react-query';
import { Download, Loader2, Paperclip } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { api } from '@/lib/api';

/** Shared by pending uploads, sent requirements, and the new-project wizard. */
export function AttachmentPreview({
  attachment,
  projectId = null,
}: {
  attachment: StagedAttachmentDto;
  projectId?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const preview = useQuery({
    queryKey: ['attachment-preview', projectId, attachment.id],
    queryFn: () => api.attachments.preview(projectId, attachment.id),
    enabled: open,
  });
  const contentUrl = api.attachments.url(projectId, attachment.id);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <button
          type="button"
          aria-label={`Preview ${attachment.name}`}
          className="inline-flex min-w-0 max-w-full items-center gap-1 text-left hover:underline"
        >
          <Paperclip className="size-3 shrink-0" />
          <span className="truncate">{attachment.name}</span>
        </button>
      </DialogTrigger>
      <DialogContent className="flex max-h-[90dvh] w-[calc(100%_-_2rem)] flex-col sm:max-w-4xl">
        <DialogHeader className="min-w-0 pr-5 text-left">
          <DialogTitle className="break-all">{attachment.name}</DialogTitle>
          <DialogDescription>{attachment.size.toLocaleString()} bytes</DialogDescription>
        </DialogHeader>
        <div className="min-h-24 min-w-0 overflow-auto rounded-md border bg-muted/30">
          {preview.isPending && (
            <p role="status" className="flex items-center justify-center gap-2 p-8 text-sm">
              <Loader2 className="size-4 animate-spin" /> Loading preview…
            </p>
          )}
          {preview.isError && (
            <div role="alert" className="space-y-3 p-4 text-sm">
              <p>{preview.error.message}</p>
              <Button variant="outline" size="sm" onClick={() => preview.refetch()}>
                Retry preview
              </Button>
            </div>
          )}
          {preview.isSuccess && preview.data.kind === 'text' && (
            <pre
              className="max-h-[60dvh] whitespace-pre-wrap break-words p-4 font-mono text-xs leading-relaxed"
              data-testid="attachment-text"
            >
              {preview.data.text || 'Empty file.'}
            </pre>
          )}
          {preview.isSuccess && preview.data.kind === 'image' && (
            <img
              src={contentUrl}
              alt={attachment.name}
              className="mx-auto max-h-[60dvh] max-w-full object-contain"
            />
          )}
          {preview.isSuccess && preview.data.kind === 'pdf' && (
            <iframe
              src={contentUrl}
              title={`Preview of ${attachment.name}`}
              className="h-[60dvh] w-full border-0"
            />
          )}
          {preview.isSuccess && preview.data.kind === 'unsupported' && (
            <p className="p-8 text-center text-sm text-muted-foreground">
              Download this file to view it.
            </p>
          )}
        </div>
        {preview.data?.truncated && (
          <p className="text-xs text-muted-foreground">
            Showing a partial preview. Download for the full content.
          </p>
        )}
        <DialogFooter>
          <Button asChild>
            <a
              href={api.attachments.url(projectId, attachment.id, true)}
              download
              aria-label={`Download ${attachment.name}`}
            >
              <Download className="size-4" /> Download
            </a>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
