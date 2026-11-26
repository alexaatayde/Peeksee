import { useEffect, useRef, useState, type PointerEvent } from 'react';

/**
 * Touch / pen / mouse signature box for staff-assisted consent. Emits a PNG
 * data URL after each stroke (null when cleared). The image lives only in
 * memory until the consent form is submitted; it is never logged or stored
 * in the browser.
 */
export function SignaturePad({
  onChange,
  labelledBy,
  disabled,
}: {
  onChange: (png: string | null) => void;
  labelledBy?: string;
  disabled?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawing = useRef(false);
  const [signed, setSigned] = useState(false);

  // Crisp lines on high-density touchscreens.
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const ratio = window.devicePixelRatio || 1;
    const { width, height } = canvas.getBoundingClientRect();
    if (width === 0 || height === 0) return;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.scale(ratio, ratio);
  }, []);

  const point = (e: PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const start = (e: PointerEvent<HTMLCanvasElement>) => {
    if (disabled) return;
    const ctx = e.currentTarget.getContext('2d');
    if (!ctx) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drawing.current = true;
    const { x, y } = point(e);
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#0B2545';
    ctx.beginPath();
    ctx.moveTo(x, y);
  };

  const move = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    const ctx = e.currentTarget.getContext('2d');
    if (!ctx) return;
    const { x, y } = point(e);
    ctx.lineTo(x, y);
    ctx.stroke();
  };

  const end = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    drawing.current = false;
    setSigned(true);
    onChange(e.currentTarget.toDataURL('image/png'));
  };

  const clear = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (canvas && ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    setSigned(false);
    onChange(null);
  };

  return (
    <div>
      <canvas
        ref={canvasRef}
        role="img"
        aria-labelledby={labelledBy}
        aria-label={labelledBy ? undefined : 'Signature box'}
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={end}
        onPointerLeave={end}
        style={{
          width: '100%',
          height: 160,
          touchAction: 'none',
          border: '1.5px dashed #9FB3CC',
          borderRadius: 12,
          background: '#fff',
          cursor: disabled ? 'not-allowed' : 'crosshair',
          display: 'block',
        }}
      />
      <div className="acts-row" style={{ justifyContent: 'space-between', marginTop: 6 }}>
        <span className="t2" style={{ fontSize: 13 }}>
          {signed ? 'Signature captured.' : 'Ask the signer to sign inside the box with a finger or stylus.'}
        </span>
        <button type="button" className="btn2 sm" onClick={clear} disabled={!signed || disabled}>
          Clear
        </button>
      </div>
    </div>
  );
}
