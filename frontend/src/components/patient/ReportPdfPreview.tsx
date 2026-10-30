/**
 * Embedded report preview: the generated PDF itself, rendered with PDF.js
 * (react-pdf). Only the Report Viewer route imports this, so react-pdf and
 * pdfjs-dist load with that route alone.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Document, Page, pdfjs } from 'react-pdf';
// The worker comes from the same installed pdfjs-dist as react-pdf's API, so
// the versions always match.
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { LightButton, Skeleton } from './ui';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const MAX_WIDTH = 820;

/** Fetch problems can be retried; a file PDF.js cannot parse cannot. */
function isRenderFailure(error: Error): boolean {
  return error.name === 'InvalidPDFException' || error.name === 'FormatError';
}

function PageSkeleton() {
  return (
    <div className="mx-auto w-full bg-white rounded-pk-row border border-[#D7E2F2] p-8 flex flex-col gap-4" style={{ maxWidth: MAX_WIDTH }}>
      <Skeleton className="h-8 w-40 mx-auto rounded-lg" />
      <Skeleton className="h-4 w-72 mx-auto rounded" />
      <Skeleton className="h-24 rounded-xl" />
      <div className="grid grid-cols-2 gap-4">
        <Skeleton className="h-[320px] rounded-xl" />
        <Skeleton className="h-[320px] rounded-xl" />
      </div>
    </div>
  );
}

export default function ReportPdfPreview({ url }: { url: string }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number>(0);
  const [pages, setPages] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<'load' | 'render' | null>(null);

  // Fit the page width to the panel (max 820px).
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => setWidth(Math.min(el.clientWidth, MAX_WIDTH));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // No eval: the production CSP does not allow it.
  const options = useMemo(() => ({ isEvalSupported: false }), []);

  const onError = (error: Error) => setFailure(isRenderFailure(error) ? 'render' : 'load');

  return (
    <div ref={boxRef} aria-busy={pages === 0 && !failure}>
      {failure === 'render' ? (
        <p role="alert" className="m-0 py-16 text-center text-[15px] font-medium text-pk-text2">
          Can't preview this report
        </p>
      ) : failure === 'load' ? (
        <div role="alert" className="py-16 flex flex-col items-center gap-4 text-[15px] text-pk-text2">
          <p className="m-0 font-medium">We couldn't load the report preview.</p>
          <LightButton
            onClick={() => {
              setFailure(null);
              setPages(0);
              setAttempt((n) => n + 1);
            }}
          >
            Retry
          </LightButton>
        </div>
      ) : (
        width > 0 && (
          <Document
            key={attempt}
            file={url}
            options={options}
            loading={<PageSkeleton />}
            error={<PageSkeleton />}
            onLoadSuccess={(doc) => setPages(doc.numPages)}
            onLoadError={onError}
            onSourceError={onError}
            className="flex flex-col gap-4"
          >
            {Array.from({ length: pages }, (_, i) => (
              <div
                key={i}
                className="mx-auto bg-white rounded-pk-row border border-[#D7E2F2] overflow-hidden"
                style={{ width }}
              >
                <Page
                  pageNumber={i + 1}
                  width={width - 2}
                  renderTextLayer={false}
                  renderAnnotationLayer={false}
                  loading={<div style={{ height: Math.round(width * 1.294) }} />}
                  onRenderError={() => setFailure('render')}
                />
              </div>
            ))}
          </Document>
        )
      )}
    </div>
  );
}
