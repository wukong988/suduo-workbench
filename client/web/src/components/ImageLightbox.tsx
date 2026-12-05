import { DownloadIcon, FolderOpenIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { isRemote } from "../app/remote.js";
import { useT } from "../i18n/provider.js";

export function ImageLightboxDialog({
  open,
  onOpenChange,
  title,
  src,
  downloadUrl,
  downloadName,
  onReveal,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  src: string;
  downloadUrl?: string;
  downloadName?: string;
  onReveal?: () => void;
}) {
  const t = useT();
  return (
    <AdaptiveDialog open={open} onOpenChange={onOpenChange}>
      <AdaptiveDialogContent size="lg" className="md:max-w-[min(1100px,calc(100vw-32px))]" data-testid="image-lightbox">
        <AdaptiveDialogHeader>
          <AdaptiveDialogTitle className="truncate">{title}</AdaptiveDialogTitle>
          <AdaptiveDialogDescription className="sr-only">{t.rooms.files.imagePreview}</AdaptiveDialogDescription>
        </AdaptiveDialogHeader>
        {open ? (
          <ImageLightboxBody
            key={src}
            title={title}
            src={src}
            {...(downloadUrl === undefined ? {} : { downloadUrl })}
            {...(downloadName === undefined ? {} : { downloadName })}
            {...(onReveal === undefined ? {} : { onReveal })}
          />
        ) : null}
      </AdaptiveDialogContent>
    </AdaptiveDialog>
  );
}

function ImageLightboxBody({
  title,
  src,
  downloadUrl,
  downloadName,
  onReveal,
}: {
  title: string;
  src: string;
  downloadUrl?: string;
  downloadName?: string;
  onReveal?: () => void;
}) {
  const t = useT();
  const [broken, setBroken] = useState(false);
  const href = downloadUrl ?? src;
  const fileName = downloadName ?? title;
  const showReveal = onReveal !== undefined && !isRemote();

  if (broken) {
    return (
      <div className="flex flex-col items-center gap-3 rounded-md bg-muted px-6 py-10 text-center">
        <p className="m-0 text-small text-muted-foreground">{t.rooms.files.previewUnavailable}</p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {!showReveal ? null : (
            <Button size="sm" variant="secondary" onClick={onReveal} data-testid="lightbox-reveal">
              <FolderOpenIcon />
              {t.workbench.openMenu.targets.reveal}
            </Button>
          )}
          <Button asChild variant="secondary">
            <a href={href} download={fileName} target="_blank" rel="noreferrer">
              <DownloadIcon />
              {t.rooms.files.downloadAction}
            </a>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <img
        src={src}
        alt={title}
        className="max-h-[72vh] w-full rounded-md bg-muted object-contain"
        data-testid="image-lightbox-img"
        onError={() => setBroken(true)}
      />
      <div className="flex flex-wrap justify-end gap-2">
        {!showReveal ? null : (
          <Button size="sm" variant="secondary" onClick={onReveal} data-testid="lightbox-reveal">
            <FolderOpenIcon />
            {t.workbench.openMenu.targets.reveal}
          </Button>
        )}
        <Button asChild size="sm" variant="secondary">
          <a href={href} download={fileName} target="_blank" rel="noreferrer" data-testid="lightbox-download">
            <DownloadIcon />
            {t.rooms.files.downloadOriginal}
          </a>
        </Button>
      </div>
    </div>
  );
}
