const REST_DISTANCE=Math.hypot(.18,.5,11.1);
const finitePositive=value=>Number.isFinite(value)&&value>0;
const round=value=>Math.round(value*1000)/1000;

/**
 * Report camera scale, not ambient geometry movement. Hysteresis lets the shared
 * workspace retract panels without flickering while a trackpad settles.
 */
export function createOrbViewReporter({restDistance=REST_DISTANCE,initialZoomed=false,interval=120}={}) {
  const rest=finitePositive(restDistance)?restDistance:REST_DISTANCE;
  const cadence=Number.isFinite(interval)?Math.max(0,interval):120;
  let zoomed=Boolean(initialZoomed),lastTime=-Infinity,lastDistance=null,lastView=null;
  return {
    update(distance,now,reason='camera') {
      if(!finitePositive(distance)||!Number.isFinite(now))return null;
      const ratio=rest/distance;
      const nextZoomed=zoomed?ratio>1.06:ratio>=1.12;
      const crossed=nextZoomed!==zoomed;
      zoomed=nextZoomed;
      if(lastView&&!crossed&&(Math.abs(distance-lastDistance)<.025||now-lastTime<cadence))return null;
      lastTime=now;lastDistance=distance;
      lastView={distance:round(distance),zoomRatio:round(ratio),zoomed,reason};
      return {...lastView};
    },
    snapshot() {
      return lastView?{...lastView}:{distance:round(rest),zoomRatio:1,zoomed,reason:'initial'};
    },
  };
}

/** Fade the render at the physical window edge, rather than ending a glowing
 * trace on a conspicuous inset rectangular canvas. Inspectors remain unmasked.
 */
export const ORB_EDGE_MASK='linear-gradient(to bottom, transparent 0, #000 48px, #000 calc(100% - 48px), transparent 100%)';
