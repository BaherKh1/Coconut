// Screen-space layout: every pose and UI anchor for the current viewport.
// The design canvas is 1440x900; "mobile" means width < 820 and portrait,
// using its own 390x844 unit (uM).

export const GLB_ASPECT_FALLBACK = 0.735;
export const HERO_BODY_WIDTH = 0.209;
export const HERO_CENTRE_X = 0.4995;
export const HERO_BOTTOM = 0.800;

export function isMobileViewport(VW, VH) {
  return VW < 820 && VH > VW;
}

export function computeLayout(VW, VH, mobile, jarAspect = GLB_ASPECT_FALLBACK) {
  const U = Math.min(VW / 1440, VH / 900);
  const uM = mobile ? Math.min(VW / 390, VH / 844) : 0;

  // Hero frame fit. Desktop = cover; mobile = fit inside 1.9vw x 1.15vh with
  // its centre at 46% of the viewport height.
  let heroS, frameX, frameY, frameW, frameH;
  if (mobile) {
    heroS = Math.min(1.9 * VW, 1.15 * VH) / 1920;
    frameW = 1920 * heroS;
    frameH = 1080 * heroS;
    frameX = (VW - frameW) / 2;
    frameY = 0.46 * VH - frameH / 2;
  } else {
    heroS = Math.max(VW / 1920, VH / 1080);
    frameW = 1920 * heroS;
    frameH = 1080 * heroS;
    frameX = (VW - frameW) / 2;
    frameY = (VH - frameH) / 2;
  }
  const bodyW = HERO_BODY_WIDTH * frameW;
  const heroH = bodyW / jarAspect;
  const hero = {
    x: frameX + HERO_CENTRE_X * frameW,
    y: frameY + HERO_BOTTOM * frameH - heroH / 2,
    h: heroH,
    rz: 0,
  };

  const orbit = mobile
    ? { x: VW / 2, y: 0.4 * VH, h: 210 * uM, rz: -15 }
    : { x: VW / 2, y: 0.455 * VH, h: 420 * U, rz: -15 };
  const car = mobile
    ? { x: VW / 2, y: 0.43 * VH, h: 230 * uM, rz: 0 }
    : { x: VW / 2, y: 0.45 * VH, h: 340 * U, rz: 0 };
  const ringR = orbit.h * (mobile ? 0.66 : 0.64);

  return { VW, VH, mobile, U, uM, heroS, frameX, frameY, frameW, frameH, hero, orbit, car, ringR, jarAspect };
}
