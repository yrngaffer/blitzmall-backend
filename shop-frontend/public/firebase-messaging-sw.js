/* BlitzMall — legacy service worker URL (web/PC only).
 *
 * The app now has ONE service worker at scope '/': /sw.js (offline caching +
 * Firebase push). Older cached pages may still register this file at '/', so it
 * simply loads the same code — whichever URL gets registered, the worker is
 * identical and the two no longer replace each other.
 */
importScripts('/sw.js');
