// A link for another device: scan it, copy it, or send it.
import { useMemo, useState } from 'react';
import { qr } from './qr';
import { isLocal } from './ui';

export function Share({ link, what }: { link: string; what: string }) {
  const [copied, setCopied] = useState(false);
  const { size, path } = useMemo(() => {
    const rows = qr(link);
    return { size: rows.length, path: rows.flatMap((r, y) => r.flatMap((on, x) => (on ? [`M${x} ${y}h1v1h-1z`] : []))).join('') };
  }, [link]);
  return (
    <div className="share">
      <svg viewBox={`-4 -4 ${size + 8} ${size + 8}`} role="img" aria-label={`QR code: ${what}`} shapeRendering="crispEdges">
        <rect x="-4" y="-4" width={size + 8} height={size + 8} fill="#fff" />
        <path d={path} />
      </svg>
      <div>
        <button type="button" onClick={() => void navigator.clipboard.writeText(link).then(() => setCopied(true))}>
          {copied ? 'Copied' : 'Copy link'}
        </button>{' '}
        {'share' in navigator && (
          <button type="button" onClick={() => void navigator.share({ title: 'Lanyard', text: what, url: link }).catch(() => {})}>
            Send
          </button>
        )}
      </div>
      <p className="small">
        No phone at hand?{' '}
        <a href={link} target="_blank" rel="noreferrer">
          Open it in a new tab
        </a>
        .{isLocal && ' This page runs on your computer, so the link only works there.'}
      </p>
    </div>
  );
}
