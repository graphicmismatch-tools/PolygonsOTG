import { describe, it, expect } from 'vitest';
import { ImageDoc, applyPatch, compositeLayers, hexToRGBA, rgbaToHex } from '../src/paint/imageDoc';
import { FreehandStroke, Stroke, defaultToolOpts, floodFill, drawShape, drawGradient, moveLayerPixels } from '../src/paint/brush';
import { adjustLayer, resizeDoc, rotateDoc, canvasSizeDoc, extractPalette } from '../src/paint/adjust';
import { buildPaintTris, dab3D, fillFace3D, hasUVs } from '../src/paint/paint3d';
import { createPrimitive } from '../src/core/primitives';

const px = (d: ImageDoc, x: number, y: number, merged = false) => d.sample(x, y, merged);

describe('image document', () => {
  it('composites normal layers with opacity', () => {
    const d = new ImageDoc(4, 4, { fill: [255, 0, 0, 255] });
    const l = d.addLayer('top');
    l.data.set([0, 0, 255, 255], 0);
    l.opacity = 0.5;
    const c = px(d, 0, 0, true);
    expect(c[0]).toBeGreaterThan(120); expect(c[0]).toBeLessThan(135);
    expect(c[2]).toBeGreaterThan(120); expect(c[3]).toBe(255);
    expect(px(d, 1, 0, true)).toEqual([255, 0, 0, 255]);
  });

  it('multiply blend darkens', () => {
    const d = new ImageDoc(1, 1, { fill: [200, 200, 200, 255] });
    const l = d.addLayer('m');
    l.blend = 'multiply';
    l.data.set([128, 128, 128, 255]);
    const out = new Uint8ClampedArray(4);
    compositeLayers(d.layers, 1, { x: 0, y: 0, w: 1, h: 1 }, out);
    expect(out[0]).toBe(100);
  });

  it('merge down and flatten keep the look', () => {
    const d = new ImageDoc(2, 2, { fill: [10, 20, 30, 255] });
    const l = d.addLayer('x');
    l.data.set([250, 0, 0, 255], 4);
    const before = d.composite();
    d.mergeDown();
    expect(d.layers.length).toBe(1);
    expect([...d.composite()]).toEqual([...before]);
  });

  it('hex helpers round-trip', () => {
    expect(rgbaToHex(hexToRGBA('#12ab9f'))).toBe('#12ab9f');
    expect(hexToRGBA('#fff')).toEqual([255, 255, 255, 255]);
  });
});

describe('strokes', () => {
  it('pencil paints exact pixels and undo restores them', () => {
    const d = new ImageDoc(16, 16, { pixelArt: true });
    const o = { ...defaultToolOpts(), size: 1, pressureSize: false };
    const s = new FreehandStroke(d, 'pencil', o, [255, 0, 0, 255]);
    s.add({ x: 1.5, y: 1.5, p: 1 });
    s.add({ x: 8.5, y: 1.5, p: 1 });
    const patch = s.finish()!;
    for (let x = 1; x <= 8; x++) expect(px(d, x, 1)).toEqual([255, 0, 0, 255]);
    expect(px(d, 9, 1)[3]).toBe(0);
    applyPatch(d, patch, 'before');
    expect(px(d, 4, 1)[3]).toBe(0);
    applyPatch(d, patch, 'after');
    expect(px(d, 4, 1)).toEqual([255, 0, 0, 255]);
  });

  it('pixel-perfect removes L corners on diagonal lines', () => {
    const d = new ImageDoc(16, 16, { pixelArt: true });
    const o = { ...defaultToolOpts(), size: 1, pressureSize: false, pixelPerfect: true };
    const s = new FreehandStroke(d, 'pencil', o, [0, 0, 0, 255]);
    // a staircase path that would produce L-corners
    for (const [x, y] of [[1, 1], [2, 1], [2, 2], [3, 2], [3, 3]]) s.add({ x: x + 0.5, y: y + 0.5, p: 1 });
    s.finish();
    // the corners (2,1) and (3,2) are dropped
    expect(px(d, 2, 1)[3]).toBe(0);
    expect(px(d, 1, 1)[3]).toBe(255);
    expect(px(d, 2, 2)[3]).toBe(255);
  });

  it('opacity does not build up within one stroke', () => {
    const d = new ImageDoc(32, 32);
    const o = { ...defaultToolOpts(), size: 10, hardness: 1, opacity: 0.5, flow: 1, spacing: 0.05, pressureSize: false };
    const s = new FreehandStroke(d, 'brush', o, [0, 0, 255, 255]);
    for (let i = 0; i < 20; i++) s.add({ x: 16 + (i % 2) * 0.3, y: 16, p: 1 });
    s.finish();
    const a = px(d, 16, 16)[3];
    expect(a).toBeGreaterThan(120); expect(a).toBeLessThan(135);
  });

  it('eraser and lock alpha', () => {
    const d = new ImageDoc(8, 8, { fill: [0, 255, 0, 255] });
    const o = { ...defaultToolOpts(), size: 2, hardness: 1, pressureSize: false };
    const e = new FreehandStroke(d, 'eraser', o, [0, 0, 0, 255]);
    e.add({ x: 4, y: 4, p: 1 }); e.finish();
    expect(px(d, 3, 3)[3]).toBe(0);
    d.layer.lockAlpha = true;
    const b = new FreehandStroke(d, 'brush', { ...o, size: 8 }, [255, 0, 0, 255]);
    b.add({ x: 4, y: 4, p: 1 }); b.finish();
    expect(px(d, 3, 3)[3]).toBe(0); // stayed transparent
    expect(px(d, 5, 5)[0]).toBeGreaterThan(200); // painted over opaque
  });

  it('wrap mode paints across edges', () => {
    const d = new ImageDoc(8, 8);
    d.wrap = true;
    const o = { ...defaultToolOpts(), size: 1, pressureSize: false, pixelPerfect: false };
    const s = new FreehandStroke(d, 'pencil', o, [9, 9, 9, 255]);
    s.add({ x: -0.5, y: 2.5, p: 1 }); s.finish();
    expect(px(d, 7, 2)[3]).toBe(255);
  });

  it('selection limits painting', () => {
    const d = new ImageDoc(8, 8);
    d.selection = { x: 0, y: 0, w: 4, h: 8 };
    const s = new FreehandStroke(d, 'brush', { ...defaultToolOpts(), size: 20, hardness: 1, pressureSize: false }, [1, 2, 3, 255]);
    s.add({ x: 4, y: 4, p: 1 }); s.finish();
    expect(px(d, 2, 2)[3]).toBe(255);
    expect(px(d, 6, 2)[3]).toBe(0);
  });
});

describe('fill, shapes, gradient, move', () => {
  it('flood fill respects borders and tolerance', () => {
    const d = new ImageDoc(8, 8, { fill: [255, 255, 255, 255] });
    for (let y = 0; y < 8; y++) d.layer.data.set([0, 0, 0, 255], (y * 8 + 4) * 4);
    floodFill(d, 1, 1, [255, 0, 0, 255], { ...defaultToolOpts(), tolerance: 0, sampleMerged: false });
    expect(px(d, 0, 7)).toEqual([255, 0, 0, 255]);
    expect(px(d, 6, 6)).toEqual([255, 255, 255, 255]);
    floodFill(d, 6, 6, [0, 0, 255, 255], { ...defaultToolOpts(), contiguous: false, tolerance: 0, sampleMerged: false });
    expect(px(d, 5, 0)).toEqual([0, 0, 255, 255]);
  });

  it('pixel rectangle outline and filled ellipse', () => {
    const d = new ImageDoc(16, 16, { pixelArt: true });
    const s = new Stroke(d, { mode: 'paint', color: [255, 255, 0, 255] });
    drawShape(s, 'rect', 2, 2, 6, 5, { ...defaultToolOpts(), size: 1 }, true);
    s.finish();
    expect(px(d, 2, 2)[3]).toBe(255); expect(px(d, 6, 5)[3]).toBe(255); expect(px(d, 4, 3)[3]).toBe(0);
    const s2 = new Stroke(d, { mode: 'paint', color: [0, 255, 255, 255] });
    drawShape(s2, 'ellipse', 8, 8, 15, 15, { ...defaultToolOpts(), filled: true }, true);
    s2.finish();
    expect(px(d, 12, 12)).toEqual([0, 255, 255, 255]);
    expect(px(d, 8, 8)[3]).toBe(0);
  });

  it('gradient goes from one colour to the other', () => {
    const d = new ImageDoc(10, 1);
    const s = new Stroke(d, { mode: 'paint' });
    drawGradient(s, 0, 0, 10, 0, [0, 0, 0, 255], [255, 255, 255, 255], 1, 0);
    s.finish();
    expect(px(d, 0, 0)[0]).toBeLessThan(20);
    expect(px(d, 9, 0)[0]).toBeGreaterThan(235);
  });

  it('move shifts the layer by whole pixels', () => {
    const d = new ImageDoc(8, 8);
    d.layer.data.set([1, 2, 3, 255], (1 * 8 + 1) * 4);
    const s = new Stroke(d, { mode: 'direct' });
    moveLayerPixels(s, 2, 3);
    s.finish();
    expect(px(d, 1, 1)[3]).toBe(0);
    expect(px(d, 3, 4)).toEqual([1, 2, 3, 255]);
  });
});

describe('adjustments and transforms', () => {
  it('invert / posterize / outline / palette', () => {
    const d = new ImageDoc(4, 4);
    d.layer.data.set([10, 20, 30, 255], (1 * 4 + 1) * 4);
    adjustLayer(d, { kind: 'outline', color: [0, 0, 0, 255], diagonal: false });
    expect(px(d, 1, 0)[3]).toBe(255);
    expect(px(d, 0, 0)[3]).toBe(0);
    adjustLayer(d, { kind: 'invert' });
    expect(px(d, 1, 1)).toEqual([245, 235, 225, 255]);
    adjustLayer(d, { kind: 'palette', colors: ['#ffffff', '#000000'], dither: false });
    expect(px(d, 1, 1)).toEqual([255, 255, 255, 255]);
    expect(extractPalette(d)).toContain('#ffffff');
  });

  it('resize, rotate and canvas size', () => {
    const d = new ImageDoc(4, 2);
    d.layer.data.set([255, 0, 0, 255], 0);
    rotateDoc(d, 1);
    expect([d.width, d.height]).toEqual([2, 4]);
    expect(px(d, 1, 0)).toEqual([255, 0, 0, 255]);
    resizeDoc(d, 4, 8, false);
    expect(px(d, 2, 0)).toEqual([255, 0, 0, 255]);
    expect(px(d, 3, 1)).toEqual([255, 0, 0, 255]);
    canvasSizeDoc(d, 6, 8, 0, 0);
    expect(d.width).toBe(6);
    expect(px(d, 3, 1)).toEqual([255, 0, 0, 255]);
  });
});

describe('3D painting', () => {
  it('a dab on a plane paints texels around the UV of the hit point', () => {
    const m = createPrimitive('plane'); // 2x2, UV 0..1, y-up normal
    expect(hasUVs(m)).toBe(true);
    const T = buildPaintTris(m);
    const d = new ImageDoc(64, 64);
    const s = new Stroke(d, { mode: 'paint', color: [255, 0, 0, 255] });
    const n = dab3D(s, T, [0, 0, 0], 0.25, { hardness: 1, flow: 1, cap: 1, aliased: false, dither: 1, camPos: [0, 5, 0], viewDir: null });
    s.finish();
    expect(n).toBeGreaterThan(50);
    expect(px(d, 32, 32)[3]).toBe(255);
    expect(px(d, 2, 2)[3]).toBe(0);
  });

  it('back faces are skipped', () => {
    const m = createPrimitive('plane');
    const T = buildPaintTris(m);
    const d = new ImageDoc(32, 32);
    const s = new Stroke(d, { mode: 'paint', color: [255, 0, 0, 255] });
    const n = dab3D(s, T, [0, 0, 0], 0.5, { hardness: 1, flow: 1, cap: 1, aliased: false, dither: 1, camPos: [0, -5, 0], viewDir: null });
    expect(n).toBe(0);
  });

  it('face fill covers the whole face footprint', () => {
    const m = createPrimitive('plane');
    const T = buildPaintTris(m);
    const d = new ImageDoc(16, 16);
    const s = new Stroke(d, { mode: 'paint', color: [0, 255, 0, 255] });
    fillFace3D(s, T, 0);
    s.finish();
    expect(px(d, 0, 0)[3]).toBe(255);
    expect(px(d, 15, 15)[3]).toBe(255);
  });
});
