# Rocket logo

**Concept:** a two-stage rocket where a rounded capsule (the VM) rides on a launcher, split by one clean gap.

**Geometry** (viewBox `0 0 512 512`, centred on x=256)
- Capsule: `M243.4 83.5 A16 16 0 0 1 268.6 83.5 A240 240 0 0 1 319.2 212` then flat base at y=212 with 12px corners, mirrored on the left.
- Gap: y=212 to y=240.
- Body: rectangle x=192–320, y=240–416. Top corners r=12, bottom corners r=28.
- Right fin: polygon `320,288 404,372 404,436 320,392`, mirrored for the left. Outer corners r=20, joins to the body r=12.

**Palette:** light `#0A0A0A` on `#FFFFFF`; dark `#FFFFFF` on `#0A0A0A`.

**Rules:** one flat fill, no stroke. Bake every radius into the path. At 16px the gap may soften, and the shape still reads as a rocket.

**Change from v1:** a curved nose replaces straight triangle edges, the outline fits no triangle, every corner is rounded, and the stage split is new.
