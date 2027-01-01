import { useCallback, useState, type ReactNode } from "react";
import { RefreshCw, TriangleAlert } from "lucide-react";
import { Button, ConfirmDialog } from "./ui";
import { tr } from "../i18n";

/**
 * Shown in place of a list whose request failed. Without it a failed load looks
 * exactly like "nothing here yet", and the user concludes their data is gone.
 */
export function LoadError({ onRetry, className }: { onRetry?: () => void; className?: string }) {
  return (
    <div role="alert" className={`flex flex-wrap items-center gap-3 p-4 text-sm text-[var(--text)] ${className ?? ""}`}>
      <TriangleAlert size={18} aria-hidden className="shrink-0 text-[var(--danger,#dc2626)]" />
      <span>{tr("Could not load this list. Check the connection and try again.")}</span>
      {onRetry ? (
        <Button type="button" onClick={onRetry}>
          <RefreshCw size={14} aria-hidden /> {tr("Try again")}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * One confirmation step in front of every delete. `confirmDelete("queue 300", run)`
 * opens the dialog; `run` is called only after the user confirms. Render `dialog`
 * once anywhere in the page.
 */
export function useConfirmDelete(): {
  confirmDelete: (what: string, run: () => void | Promise<void>) => void;
  dialog: ReactNode;
} {
  const [pending, setPending] = useState<{ what: string; run: () => void | Promise<void> } | null>(null);
  const confirmDelete = useCallback((what: string, run: () => void | Promise<void>) => setPending({ what, run }), []);
  const dialog = (
    <ConfirmDialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) setPending(null);
      }}
      title={tr("Delete")}
      description={tr("Delete {{what}}? This cannot be undone.", { what: pending?.what ?? "" })}
      confirmLabel={tr("Delete")}
      cancelLabel={tr("Cancel")}
      onConfirm={() => {
        const run = pending?.run;
        setPending(null);
        void run?.();
      }}
    />
  );
  return { confirmDelete, dialog };
}
