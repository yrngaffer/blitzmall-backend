// Product photo links: sharper copies for big screens.
// The online photo finder is in photoFinder.js.

// ---- 4K / full-resolution product image upgrade (PC & desktop web only) ----
// Image sources hand out thumbnails as small as 600px. Rewriting known
// thumbnail URL patterns to their full-resolution original makes product
// photos crisp for customers on the shop PC and desktop browsers. The phone
// app deliberately keeps URLs exactly as stored — this feature is PC-only.
const upgradeImageUrl = (url) => {
  if (!url || typeof url !== 'string') return url;
  // Wikimedia Commons: .../thumb/a/ab/Foo.jpg/600px-Foo.jpg -> .../a/ab/Foo.jpg
  // (the original, full-resolution file — often 4K+). Only keep the rewrite
  // when the result is a real image file — a PDF-derived thumb would upgrade
  // to a .pdf URL that can't render in an <img>.
  const upgraded = url.replace(/\/thumb\/([^/]+\/[^/]+\/[^/]+)\/\d+px-[^/]+$/i, '/$1');
  return /\.(jpe?g|png|webp|gif|avif)$/i.test(upgraded) ? upgraded : url;
};
const isMobileUA = (ua) => /Mobile|Android|iP(hone|od|ad)|IEMobile|BlackBerry|Kindle|Silk-Accelerated|(hpw|web)OS|Opera M(obi|ini)/i.test(ua || '');
const upgradeImagesForClient = (list, isMobile) => {
  if (isMobile) return list; // mobile keeps stored URLs — feature is PC-only
  return (Array.isArray(list) ? list : []).map(p => {
    if (!p || !p.image) return p;
    const arr = Array.isArray(p.image) ? p.image : [p.image];
    const upgraded = arr.map(upgradeImageUrl);
    return { ...p, image: Array.isArray(p.image) ? upgraded : upgraded[0] };
  });
};

module.exports = { upgradeImageUrl, isMobileUA, upgradeImagesForClient };
