// The authenticator QR code, drawn in the page from the otpauth address (no image service, no request). The address
// carries the secret, so it is never put in a URL, a title, storage or a log; it lives in the sign-in page's memory
// until the enrolment is confirmed. Dark modules on a white field in both themes: authenticator cameras read dark on light.
import { useMemo } from 'react';
import { encode } from 'uqr';

export function QrCode({ value, label, size = 192 }: { value: string; label: string; size?: number }) {
  const { path, n } = useMemo(() => {
    const qr = encode(value, { ecc: 'M', border: 4 });
    let d = '';
    qr.data.forEach((row, y) => {
      row.forEach((on, x) => {
        if (on) d += `M${x} ${y}h1v1h-1z`;
      });
    });
    return { path: d, n: qr.size };
  }, [value]);
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${n} ${n}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      className="rounded-[var(--radius-control)] border border-[var(--color-line)]"
    >
      <rect width={n} height={n} fill="#ffffff" />
      <path d={path} fill="#000000" />
    </svg>
  );
}
