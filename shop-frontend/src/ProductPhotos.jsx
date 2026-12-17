// Photos part of the Add stock form: upload one, or pick from the photos the
// server finds online for this name, category and barcode.
import React, { useCallback, useEffect, useRef, useState } from 'react';

// The finder only works on a PC: the PC app and desktop browsers. Phones and
// tablets never search, so it can't slow them down. There, staff just upload.
const isPc = (() => {
  try {
    const ua = (navigator.userAgent || '').toLowerCase();
    const isNative = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
    const isPhone = /android|iphone|ipad|ipod|mobile/.test(ua);
    // a phone showing the "desktop site" still has only a finger to point with
    const touchOnly = !!window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    return /electron/.test(ua) || (!isNative && !isPhone && !touchOnly);
  } catch (e) {
    return false;
  }
})();

const MIN_SIDE = 200;
const LABELS = { exact: 'Match', likely: 'Check', size: 'Other size' };
const isPhoto = (v) => typeof v === 'string' && /^(https?:|data:)/.test(v);
const asList = (image) => (Array.isArray(image) ? image : [image]).filter(isPhoto);
const searchKey = (f) => [f.name, f.barcode, f.category].map(v => String(v || '').trim().toLowerCase()).join('|');

// The rest of what the form knows. It decides between photos of the same brand,
// so a change here looks again quietly, without clearing what is on screen.
const detailsOf = (item) => ({
  description: String(item.description || '').trim(),
  supplier: String(item.supplier || '').trim(),
  price: item.price || item.buyingPrice || '',
  unit: item.unit || 'pcs'
});

export default function ProductPhotos({ name, barcode, category, item, image, startedWith, search, onChange }) {
  const [results, setResults] = useState([]);
  const [shown, setShown] = useState({}); // url: 'ok' or 'bad' once the browser has tried it
  const [searching, setSearching] = useState(false);
  const [note, setNote] = useState('');
  const turn = useRef(0);      // only the latest search may fill the form
  const autoPick = useRef(''); // the photo the finder chose, until staff choose
  const touched = useRef(false); // staff chose or removed one from these results
  const retried = useRef(new Set()); // photos that failed to load once

  const picked = asList(image);
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  const key = searchKey({ name, barcode, category });
  const startKey = searchKey(startedWith || {});
  const named = name.trim().length > 2;
  const ready = barcode.trim().length > 7 || (named && category.trim().length > 2);

  const choose = useCallback((list) => {
    onChange({ image: list.length ? list : null, noPhotoSearch: !list.length });
  }, [onChange]);

  const reset = useCallback(() => {
    turn.current += 1;
    touched.current = false;
    retried.current.clear();
    setResults([]);
    setShown({});
    setSearching(false);
    setNote('');
  }, []);

  // another item was opened in the form
  useEffect(() => {
    autoPick.current = '';
    reset();
  }, [startedWith, reset]);

  const onlyAuto = () => pickedRef.current.length === 1 && pickedRef.current[0] === autoPick.current;

  const details = detailsOf(item);
  const detailsKey = JSON.stringify(details);

  const findPhotos = async (quiet) => {
    const query = { name: name.trim(), barcode: barcode.trim(), category: category.trim(), ...details };
    if (!query.name && !query.barcode) return;
    if (quiet === true) turn.current += 1;
    else reset();
    const mine = turn.current;
    setSearching(true);
    try {
      const data = await search(query);
      if (mine !== turn.current) return;
      if (data.error) {
        if (quiet !== true) setNote(data.error);
        return;
      }
      const found = Array.isArray(data.results) ? data.results : [];
      if (quiet === true) {
        if (!found.length || touched.current) return;
        const best = found.find(r => r.match === 'exact');
        if (onlyAuto() && !(best && best.url === autoPick.current)) {
          autoPick.current = '';
          onChange({ image: null, noPhotoSearch: false });
        }
      }
      setNote('');
      setResults(found);
      if (!found.length) setNote('No matching photo found. Scan the barcode, add the brand and size to the name, or upload one.');
    } catch (e) {
      if (mine === turn.current) setNote('Could not search for photos right now. Please upload one.');
    } finally {
      if (mine === turn.current) setSearching(false);
    }
  };
  const findRef = useRef(findPhotos);
  findRef.current = findPhotos;

  // Search by itself once typing stops. Never for an item that already has a
  // photo staff chose, so opening one to edit can't swap its picture.
  useEffect(() => {
    if (!isPc || key === startKey) return undefined;
    if (pickedRef.current.length && !onlyAuto()) return undefined;
    if (onlyAuto()) {
      autoPick.current = '';
      onChange({ image: null, noPhotoSearch: false });
    }
    reset();
    // a name needs its category, or a Nivea lotion finds the shower gel
    if (!ready) return undefined;
    const t = setTimeout(() => findRef.current(), 1000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, startKey]);

  // The description, price or supplier changed after the photos were found.
  const lastDetails = useRef(detailsKey);
  useEffect(() => {
    if (lastDetails.current === detailsKey) return undefined;
    if (!isPc || key === startKey || !ready || touched.current || (pickedRef.current.length && !onlyAuto())) {
      lastDetails.current = detailsKey;
      return undefined;
    }
    const t = setTimeout(() => {
      lastDetails.current = detailsKey;
      findRef.current(true);
    }, 1500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailsKey, key, startKey, ready]);

  // Pick the best certain match by itself, once it has really loaded.
  useEffect(() => {
    if (touched.current || pickedRef.current.length) return;
    const best = results.find(r => r.match === 'exact' && shown[r.url] !== 'bad');
    if (!best || shown[best.url] !== 'ok') return;
    autoPick.current = best.url;
    choose([best.url]);
  }, [results, shown, choose]);

  const toggle = (url) => {
    const wasAuto = picked.length === 1 && picked[0] === autoPick.current;
    if (picked.includes(url)) choose(picked.filter(u => u !== url));
    else choose(wasAuto ? [url] : [...picked, url]);
    autoPick.current = '';
    touched.current = true;
  };

  const upload = (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onloadend = () => {
      autoPick.current = '';
      reset();
      choose([reader.result]);
    };
    reader.readAsDataURL(file);
  };

  const usable = results.filter(r => shown[r.url] !== 'bad');
  const own = picked.filter(url => !results.some(r => r.url === url)).map(url => ({ url, title: 'Current photo' }));
  const tiles = [...own, ...usable];
  const status = searching ? 'Looking for photos…'
    : note || (results.length && !usable.length ? 'No matching photo found. Please upload one.' : '')
    || (isPc && named && !ready && !tiles.length ? 'Pick the category too, so the right kind of product is found.' : '')
    || (usable.length && !picked.length ? 'Tap the photo that matches your item.' : '')
    || (picked.length ? `${picked.length} photo${picked.length > 1 ? 's' : ''} selected. Check it is the right one, or tap another.` : '');

  return (
    <div className="blitz-admin-full photo-finder">
      <div className="photo-finder-title">
        Product photos <span>{isPc ? 'Scan the barcode, or type the brand, flavour and size, then pick the category. The description and price help too' : 'Upload a photo'}</span>
      </div>
      <div className="photo-finder-buttons">
        {isPc && (
          <button type="button" className="blitz-admin-btn small" onClick={() => findPhotos()} disabled={searching || (!name.trim() && !barcode.trim())}>
            {searching ? 'Searching…' : '🔍 Find photos online'}
          </button>
        )}
        <label className="photo-finder-upload">
          📁 Upload
          <input type="file" accept="image/*" onChange={upload} />
        </label>
        {picked.length > 0 && (
          <button type="button" className="photo-finder-clear" onClick={() => { autoPick.current = ''; reset(); choose([]); }}>✕ Clear</button>
        )}
      </div>
      {tiles.length > 0 && (
        <div className="photo-finder-grid">
          {tiles.map(r => (
            <button type="button" key={r.url} title={r.title} aria-pressed={picked.includes(r.url)} onClick={() => toggle(r.url)}
              className={`photo-tile${picked.includes(r.url) ? ' on' : ''}`}>
              <img key={retried.current.has(r.url) ? 'again' : 'first'} src={r.url} alt={r.title || 'Product'}
                onLoad={e => {
                  const { naturalWidth: w, naturalHeight: h } = e.target;
                  const ok = !r.match || Math.min(w, h) >= MIN_SIDE;
                  setShown(s => ({ ...s, [r.url]: ok ? 'ok' : 'bad' }));
                }}
                // a weak connection drops one now and then, so load it once more
                onError={() => {
                  const again = !retried.current.has(r.url);
                  retried.current.add(r.url);
                  setShown(s => ({ ...s, [r.url]: again ? 'again' : 'bad' }));
                }} />
              {r.match && <span className={`photo-tile-tag ${r.match}`}>{LABELS[r.match]}</span>}
              {picked.includes(r.url) && <span className="photo-tile-tick">✓</span>}
              {r.source && <small>{r.source}</small>}
            </button>
          ))}
        </div>
      )}
      <div className="photo-finder-status" aria-live="polite">{status}</div>
    </div>
  );
}
