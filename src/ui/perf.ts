/* ======================================================================
 * Performance settings (device specific, stored outside projects).
 * Mid-range phones are mostly fill-rate bound: rendering the 3D view at
 * a lower pixel ratio is the single biggest win.
 * ==================================================================== */
export interface PerfSettings {
  /** Upper bound for the 3D view's device pixel ratio. */
  maxDpr: number;
  /** Multisample anti-aliasing (needs a restart to change). */
  antialias: boolean;
}

const KEY = 'polygons-otg-perf';

export function defaultPerf(): PerfSettings {
  // phones with very high-density screens: cap lower by default
  const lowEnd = (navigator.hardwareConcurrency || 8) <= 4 || ((navigator as any).deviceMemory ?? 8) <= 3;
  return { maxDpr: lowEnd ? 1.25 : 2, antialias: !lowEnd };
}

export function loadPerf(): PerfSettings {
  try {
    const j = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (j && typeof j.maxDpr === 'number') return { ...defaultPerf(), ...j };
  } catch { /* ignore */ }
  return defaultPerf();
}

export function savePerf(p: PerfSettings) { try { localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* ignore */ } }
