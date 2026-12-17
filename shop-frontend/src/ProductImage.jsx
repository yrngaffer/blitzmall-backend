// A product's main photo. Photos are links the phone fetches as they come on
// screen, so one can fail while offline: the item then shows `empty`, like an
// item with no photo, and the photo is tried again once the connection is back.
import React, { useEffect, useState } from 'react';

export default function ProductImage({ image, alt, className, empty = '🛍️' }) {
  const src = Array.isArray(image) ? image[0] : image;
  const [failed, setFailed] = useState('');
  const broken = !!src && failed === src;

  useEffect(() => {
    if (!broken) return undefined;
    const retry = () => setFailed('');
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [broken]);

  if (!src || broken) return empty;
  return <img src={src} alt={alt} className={className} loading="lazy" decoding="async" onError={() => setFailed(src)} />;
}
