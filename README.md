# Polygons OTG

**A quick-and-dirty but competent low → medium poly 3D modeller for Android tablets and phones.**

Polygons OTG is built around **vertex editing** rather than sculpting. It works with fingers, active styluses and mouse/keyboard alike. It has five workspaces modelled on Blender's, each with a smaller scope: **Object**, **Edit**, **Sculpt**, **UV** and **Paint**. Paint includes a full layered image editor for textures, for both pixel art and painterly work. The interface is terminal-style and monochrome, in a hue you choose.

It runs as an Android app (Capacitor) and, from the same code, in any modern browser as an installable offline PWA.

---

## Features

### Object mode
- **Primitives:** cube, plane, grid, circle, UV sphere, ico sphere, quad sphere, cylinder, cone, torus, capsule, pyramid, tube/pipe, stairs and single vertex.
- **Reference images:** Add mesh → Reference image places an unlit image plane you can model over. Its opacity is set in the material.
- **Orientation gizmo:** the X/Y/Z axes in the corner of the 3D view follow the camera. Tap an axis to look along it, tap the one facing you to flip to the opposite side, and drag the gizmo to orbit.
- **Transforms:** move, rotate and scale with a gizmo or a drag-anywhere tool. There are X/Y/Z axis locks, typed values and snapping.
- **Object tools:** duplicate, delete, join, apply transform, set origin, and flat/smooth shading.
- **Booleans / CAD:** union, difference (minus) and intersect between objects. Select the cutters, then the object to cut last; the cutters can be deleted, hidden or kept as wireframes. A **Boolean modifier** keeps the operation live, so moving, rotating or editing a cutter re-cuts the object straight away. Results are watertight and tidy: fragments of each original face are merged back into quads and n-gons, collinear points are dissolved, and UVs and vertex weights carry over. The cost follows the size of the intersection, so a hole through an 8k-face sphere takes about half a second.
- **Sketch & extrude:** the Draw shape button on the Object rail opens a grease-pencil style Pencil. Sketch as many strokes as you like on the ground, on a plane facing the view (it snaps to the world axes in front, side and top views) or on the face of an object. Pen pressure sets the width, a loop that ends near its start is filled, and the eraser cuts strokes apart. Orbit to see the sketch sitting on its plane in 3D. Tap ✓ and the whole sketch becomes one solid: overlapping strokes merge, enclosed gaps become holes, and Depth, Thickness, Smooth and Both sides adjust it live. Polygon, Rectangle (with rounded corners) and Circle tools extrude straight away, with taper down to a point for cones and pyramids. On a surface, Result can also cut the shape into the object as a hole or pocket, or union it on as a boss. With snapping on, corners snap to the grid, and live dimensions show while you draw.
- **Slice, parts and measuring:** slice an object with an X/Y/Z plane at any position, keep either half or both, and cap the cut. Separate parts splits loose pieces into objects. Measure reports the world size, surface area and volume (and whether the mesh is watertight). The panel's Size row sets exact dimensions, and wireframe display turns any object into a see-through helper that default exports leave out.
- **Properties panel:** an outliner, numeric location, rotation and scale fields, a modifier stack and a material. The material has a Respite-style colour picker, roughness, metalness, opacity, unlit shading and an image texture (a loaded file or a painted texture).
- **Modifiers:** Mirror, Subdivision Surface, Array, Solidify, Simple Deform (twist, bend, taper, stretch), Smooth, Wave, Boolean, Armature, Remesh and Decimate. The light ones update live while you drag their sliders. They can be reordered and applied.

### Edit mode (vertex / edge / face)
- **Selecting:** tap, box, edge loop, edge ring, linked, grow, shrink, invert and all/none. You can drag vertices directly, and X-ray lets you select through the mesh.
- **Modelling:** extrude (region, edges or a lone vertex), inset, loop cut and slide (multiple cuts), bevel (edges or vertices, rounded with segments) and knife. Also subdivide, connect vertices, merge (at centre or by distance), fill, bridge edge loops, and delete or dissolve.
- **Mesh tools:** duplicate, separate, split, smooth, spin (lathe), poke faces, shrink/fatten, randomize, triangulate, flip and recalculate normals, snap to X = 0, slice, and boolean with selection (the selected faces cut or merge with the rest of the mesh).
- **Editing aids:** proportional editing (smooth, sphere, linear, sharp or constant falloff, with the radius adjustable live), X-mirror editing and snapping.

### Sculpt mode
- **Brushes:** draw, clay, inflate, smooth, flatten, pinch, crease and grab.
- **Pen pressure** can drive strength and/or radius. There's X symmetry and four falloff curves.
- **Dynamic topology** splits long edges under the brush, so a low-poly base gains detail exactly where you sculpt. You set the detail size in screen pixels.
- **Remesh in one step** (voxel or isotropic) to even out a sculpt afterwards.

### UV editing
- **Split view:** the 3D edit view next to a 2D UV editor.
- **Unwrapping:** seam-based LSCM conformal unwrap, smart UV project, and projection from view, cube, cylinder or sphere, plus island packing.
- **UV editing:** move, rotate and scale (with axis lock), flip, rotate 90°, weld, align, fit to 0–1, and island selection.
- **Pins & live unwrap:** pin UV points (red squares). Unwrap then solves each island around its pins and leaves it in place instead of repacking it: 2+ pins shape the island, 1 pin anchors it. With Live unwrap on, dragging pinned points re-solves their island every frame, and marking or clearing seams in Edit mode re-unwraps the affected islands where they are.
- **Stretch display:** colours UV faces by distortion, blue (none) to red. Angle shows shape distortion (how far each face is from a conformal map); Area shows faces that got more or less than their share of the texture. The mean is shown with a legend.
- **Textures:** a checker preview and image textures.
- **UV layout export (texture guide):** Menu → Export → UV layout, or the image menu in UV mode. It saves the 0–1 UV square as PNG (512 to 4K) or SVG, so you can paint a texture over it in any image editor. A live preview shows the options: transparent, white or black background; black, white or grey lines in three widths; faces filled grey or one colour per island; seams in red; an optional 8×8 grid. It warns when a layout makes a poor guide: no UVs yet, faces outside the square, overlapping islands or faces with no UV area. It also notes Mirror modifiers that share UVs and how much of the square the islands use.

### Rigging & weights
- **Auto-rig (premade rigs, Rigify-style):** select a character and choose Rig → Auto-rig. Pick Human (fingers optional), Quadruped, Bird, Snake/fish, Tail/tentacle/rope or Prop. The skeleton is fitted to the mesh: its height, hip width and shoulders, and T-pose or A-pose arms are measured from the vertices. Control bones are generated and the mesh is bound with automatic weights, all in one step. Rig → Premade rig adds a template without the dialog.
- **Generated controls:** a root bone, IK hand and foot controls (hands and feet follow their control's rotation) and pole targets for elbows and knees. Controls are coloured: root white, IK yellow, poles purple with a line to their joint. As in Rigify, tag the first bone of any three-bone limb as Arm or Leg in the bone panel, then run Rig → Generate controls to rig your own skeletons. Re-running it after you move joints refreshes the controls without losing their animation.
- **IK / FK switching:** Pose mode → Rig controls has an IK/FK switch per limb. It snaps both ways, so the pose doesn't jump. Controls of FK limbs are dimmed.
- **Posing helpers:** mirror posing (posing a .L bone poses its .R partner), copy / paste / paste-flipped pose (Ctrl+C, Ctrl+V, Ctrl+Shift+V), select mirror bones (Shift+M) and key the whole rig (Shift+K).
- **Animation presets:** one tap creates an editable action. Humans get walk, run, idle/breathing, jump and wave. Quadrupeds get a four-legged walk and an idle with a tail wag, birds a wing flap, snakes a slither, tails and tentacles a sway, and props a squash-and-stretch bounce and a turntable spin. Motions are computed from each rig's own proportions, and T-posed arms are relaxed automatically.
- **Armatures:** Add → Armature. In Edit mode, bone joints act like vertices (tap, box select, drag, move/rotate/scale). Extrude (E) grows a child bone from the selected joint. You can also add, subdivide and delete bones, and symmetrize from +X to −X (Name.L → Name.R). The panel lists the bone hierarchy and edits each bone's name, parent, roll and whether it deforms the mesh.
- **Binding:** select the mesh and the armature, then use Rig → Bind. It adds an Armature modifier and, optionally, automatic weights (distance to the bones, smoothed across the surface). Rig → Bind with empty groups leaves the weights for you to paint.
- **Pose mode:** tap a bone to select it, or drag a bone to rotate it about its joint. R/G/S work too, with axis locks and typed values. Clear the pose of selected bones or the whole rig. Bound meshes deform live in Object and Pose mode.
- **Weight mode:** paint one bone's group (blue 0 → red 1) with draw, add, subtract and smooth brushes, with pen pressure and .L/.R X symmetry. Also: automatic weights, assign or remove the Edit-mode selection, mirror, normalize, and clear group.
- **Inverse kinematics:** in the bone panel, "Add IK + target bone" creates a control bone at the tip. Moving it bends the chain (choose its length, or up to the root). An optional pole bone sets which way the chain bends, with an extra pole angle. IK is solved with FABRIK and only changes bone rotations.
- **Animation:** the Pose-mode timeline scrubs, plays (looping) and steps between keys. ◆ keys the selected bones at the current frame (all bones when none are selected), and auto-key keys every confirmed pose change. Keys ease in and out by default; linear and constant (stepped) are available per key. Each armature can hold several actions (clips) with their own frame range and fps: create, duplicate, rename, switch and delete them from the film button.
- **Weights follow edits:** extrude, inset, loop cut, bevel, subdivide, knife and the rest interpolate weights for new vertices. Mirror and Subdivision modifiers carry them through, and remesh and decimate transfer them to the new mesh.

### Paint (texture painting and image editor)
- **Views:** paint on the 3D model, on the flat texture, or both side by side. The 2D view has a UV wireframe overlay, a pixel grid, a tiled preview and a tile grid.
- **Textures:** create one from the panel (16 px to 2048 px, pixel art or smooth, with a chosen background), load an image as a texture, or convert an existing image texture into an editable one. Objects with no UVs get a smart projection first.
- **Layers:** up to 24 layers with normal, multiply, screen, overlay, add, darken and lighten blending, plus opacity, visibility, alpha lock, duplicate, merge down and flatten.
- **Tools:** soft brush, pixel pencil (pixel-perfect corners, ordered dithering), eraser, smudge, blur, flood fill (tolerance, contiguous, sample merged), colour picker, line, rectangle, ellipse, gradient, rectangle select and move pixels.
- **3D painting:** brush, pencil, eraser, picker and per-face fill work directly on the model. The brush size is measured in texels, so it matches the 2D view.
- **Pixel-art workflow:** nearest-neighbour display, a palette extracted from the image, palette reduction with optional dithering, an outline tool, alpha threshold and seamless wrap painting for tiles.
- **Painterly workflow:** pressure for size and opacity, hardness, flow and spacing, opacity that does not build up within a stroke, and mirror painting on X/Y.
- **Adjust:** invert, desaturate, hue/saturation/lightness, brightness/contrast and posterize, with a live preview. The image can be flipped, rotated, resized (nearest, bilinear or box), cropped to the selection or given a new canvas size.
- **Undo and saving:** each stroke is a compact undo step. Layers are autosaved on the device, stored in `.potg` projects as PNG, and exported in GLB files as the object's texture. PNG export flattens the visible layers.

### Remesh & decimate
Use these as modifiers or as one-step actions (the globe button in the Object and Sculpt toolbars, or Edit → Mesh tools). The modes follow Blender's Remesh and Decimate modifiers and are implemented from the published algorithms:

| Mode | Method | Use it for |
|---|---|---|
| Remesh · Voxel | Distance field on a grid → naive Surface Nets, Taubin smoothing, optional projection back onto the original | Even, closed all-quad mesh after sculpting. It also closes holes and fuses overlapping parts |
| Remesh · Blocks | The same field, emitted as cubes | Voxel-art look |
| Remesh · Isotropic | Botsch & Kobbelt: split, collapse, valence flips, tangential relaxation, projection | Uniform triangles that keep open borders, optionally paired into quads |
| Decimate · Collapse | Garland & Heckbert quadric error metrics | Cutting the face count by a ratio while keeping the shape |
| Decimate · Un-subdivide | Labels each corner as original, edge or face-centre, then rebuilds the coarse faces | Undoing subdivision on quad grids |
| Decimate · Planar | Merges faces within an angle limit into n-gons and dissolves collinear vertices | Hard-surface and CAD-style cleanup |

### Performance
Settings → Performance caps the 3D render resolution and turns anti-aliasing on or off (this takes effect after a restart). Devices with few CPU cores or little memory start with a lower cap and no anti-aliasing. Heavy modifiers (Remesh, Decimate) are skipped in edit mode and while dragging.

### Files
- **Import:** OBJ, glTF/GLB and STL.
- **Export:** OBJ (with UVs and normals), GLB (with materials and textures, skinned meshes, the skeleton and every action as an animation clip), STL and PNG screenshots. OBJ and STL use the current pose.
- **Export check:** before saving, the app lists what the chosen format would lose or change (rigs and colours in OBJ/STL, wire edges, unweighted vertices, more than 4 bone influences, a pose that isn't keyed) and asks before going ahead.
- **Projects:** saved as `.potg` files, with autosave on the device.
- **On Android**, exports open the share sheet: choose "Save to Files" or any app.

---

## Using it

### Input

| | Finger | Active stylus | Mouse / keyboard |
|---|---|---|---|
| Select | Tap. The replace / add / remove chips choose how a tap changes the selection | Tap | Click. Shift adds, Ctrl removes |
| Box select | Hold, then drag | Drag on empty space | Drag on empty space |
| Move an element | Drag it | Drag it | Drag it |
| Orbit | One-finger drag on empty space, or the orbit button | Drag with the barrel button held | Middle drag |
| Pan / zoom | Two-finger drag / pinch | Nav buttons | Right or Shift + middle drag / wheel |
| Undo / redo | Two-finger tap / three-finger tap | Toolbar | Ctrl+Z / Ctrl+Shift+Z |
| Sculpt | Drag on the mesh | Pressure-sensitive strokes with a hover cursor | Drag. Hold Ctrl to invert |

- **Transform tools** work without a keyboard. Tap Move, Rotate, Scale or Extrude, then drag anywhere; repeated drags add up. Lock to an axis with the X/Y/Z chips (or N for the face normal), type an exact value, then tap ✓.
- **Parametric tools** (inset, bevel, loop cut, subdivide, remesh and others) show −/+ steppers. You can also drag in the view to adjust them.
- **Long-press any icon** to see its name. A long-press never runs the tool. Hovering with a pen or mouse also shows the name.
- **Palm rejection (Auto):** once a pen is seen, fingers only move the view and the pen does all the editing. It only applies inside the 3D and UV views: toolbar buttons, menus and the panel take finger taps even while a palm rests on the screen or the pen is down.
- **Touch acts like a pen:** this toggle is for styluses the system reports as a finger. With it on, one touch edits exactly like a pen and two fingers navigate.
- **Menu → Stylus & touch test** shows live what your pen and fingers report: type, pressure, tilt, buttons and contact size.
- **Blender keys** work with a keyboard attached: Tab, G/R/S then X/Y/Z, E, I, Ctrl+B, K, O, Ctrl+R, M, F, J, L, U, A, X, Shift+D, 1/2/3 and Numpad 1/3/5/7.

### Appearance
Go to *Menu → Settings → Appearance* and pick a hue and tint (tint 0 gives neutral grey). Functional colours stay fixed: the X/Y/Z axes, red for destructive actions and seams, and the orange viewport selection.

### Android shell
The Android app is a stock Capacitor project. Some stylus drivers stop delivering pen input to a customised, maximised WebView while still working in the stock Capacitor activity, so **keep the `android/` project close to the Capacitor template** if you change it.

---

## Building

Requirements: Node 20+. For the Android APK you also need JDK 21 and the Android SDK (platform 36), with `android/local.properties` containing `sdk.dir=...`.

```bash
npm install
npm run dev        # dev server, reachable from a phone on the same network
npm test           # geometry kernel tests (vitest)
npm run build      # production web build -> dist/
npm run apk        # web build + cap sync + ./gradlew assembleDebug
                   # -> android/app/build/outputs/apk/debug/app-debug.apk
```

The app's package name is `com.graphicmismatch.polygonsotg`. The debug APK installs directly by sideloading or with `adb install`.

### Continuous builds and releases

- `.github/workflows/android.yml` runs on every branch push and pull request: tests, web build and a debug APK, uploaded as build artifacts.
- `.github/workflows/release.yml` runs when a `v*` tag is pushed (or by hand for an existing tag). It builds a release APK and a Play Store app bundle, sets `versionName` from the tag and `versionCode` as MAJOR×10000 + MINOR×100 + PATCH (v2.0.0 → 20000), and publishes a GitHub release with the APK, the bundle, a zip of the web build and checksums. Tags with a suffix (`v2.1.0-beta.1`) become pre-releases.

```bash
git tag v2.0.1 && git push origin v2.0.1
```

To sign releases with your own key, add these repository secrets: `ANDROID_KEYSTORE_BASE64` (output of `base64 -w0 release.jks`), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. Without them, release builds are signed with a debug key: they install fine, but can't go to Google Play, and a build signed with the real key won't install over them.

## Project layout

```
src/
  core/      mesh (n-gons, wire edges, seams, selection), edit ops, bevel, primitives,
             modifiers, booleans / slicing (csg), remesh, decimate, dynamic topology, UV unwrap/packing, scene, undo,
             armatures (bones, pose evaluation) and skinning (weights, auto weights)
  render/    three.js viewport, GPU geometry builder, edit overlays, picking, gizmo
  modes/     transform sessions, sculpt brushes, weight paint, UV editor, texture painter
  paint/     layered image documents, brush engine, fills/shapes/gradients,
             adjustments, 3D dab projection, canvas texture store, 2D texture editor
  input.ts   unified pointer gestures for touch / pen / mouse
  app.ts     application controller (modes, tools, selection, actions, keyboard)
  ui/        DOM UI: toolbars, chips, transform bar, properties panel, colour picker,
             theme, stylus test
  io/        OBJ / GLB / STL import and export, file access (Capacitor or browser)
android/     Capacitor 8 Android project (stock BridgeActivity)
tests/       vitest tests for the geometry kernel, modifiers, booleans, bevel, remesh, decimate, rigging and painting
```

The modelling kernel is plain TypeScript with no rendering dependency. three.js is used for display, and its matrix maths for bone transforms.

## Limitations
- Remeshing discards UVs and seams, so re-unwrap afterwards. The voxel grid is capped at about 3M points.
- Dynamic topology only adds detail and never collapses edges. It pauses above 400k faces.
- LSCM unwrapping needs seams on closed shapes. Closed parts without seams fall back to smart projection.
- Bevel needs edges with faces on both sides. Corners where three or more bevelled edges meet get a flat patch.
- The knife cuts in straight lines from edge to edge.
- GLB export keeps the 4 strongest bones per vertex (glTF's limit). Vertices without weights are bound to the root bone. Animations are sampled at every frame (which bakes IK and easing), so files grow with clip length.
- Only armatures are animated: object transforms, shape keys and materials can't be keyed yet.
- Automatic weights use distance to the bones, not heat diffusion: check thin parts that sit close to other bones (fingers, arms near the torso) and touch them up in Weight mode.
- Meshes follow an armature through the Armature modifier, not object parenting: moving the armature object doesn't move a bound mesh in rest pose.
- Edit mode stays responsive up to a few tens of thousands of faces on current tablets.
- 3D painting tests the brush against every front-facing triangle near it, so very dense meshes (hundreds of thousands of faces) paint slowly. Paint a lower-resolution mesh, or paint in the 2D view.
- Textures are limited to 4096 px on a side and 24 layers. Very large layered textures use a lot of memory on phones.
- Spin uses the object origin as its pivot.
- Auto-rig expects the character to stand on the ground, face +Z and be roughly symmetric about X = 0. Automatic weights are distance-based, so tight spots (armpits, fingers) may need touching up in Weight mode.
- There is no foot-roll or spline-spine rig, and the IK chains are two bones long.
- Booleans expect closed (watertight) operands; open meshes give a result with holes, and the app warns when an operand isn't closed. Solids that touch only along an edge give a non-manifold edge there, as in other modellers. Where coplanar faces of the two operands merge, the n-gon keeps each side's UVs at its corners, so re-unwrap if the texture matters there.

## References
- Botsch & Kobbelt, *A Remeshing Approach to Multiresolution Modeling* (2004): isotropic remeshing.
- Garland & Heckbert, *Surface Simplification Using Quadric Error Metrics* (1997): collapse decimation.
- Lévy et al., *Least Squares Conformal Maps* (2002): UV unwrapping.
- Naive Surface Nets, as described by M. Lysenko: voxel remesh extraction.
- Blender manual: Remesh and Decimate modifier modes.
