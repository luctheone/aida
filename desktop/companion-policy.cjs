'use strict';

const ACCESSORY_IDS = Object.freeze([
  'fedora', 'top-hat', 'crown', 'nightcap', 'cat-ears',
  'headphones', 'halo', 'bow', 'monocle'
]);
const MODES = new Set(['idle', 'working', 'speaking', 'listening', 'locked', 'error']);
const SIZE = Object.freeze({width:248, height:278});
const clamp = (value, minimum, maximum, fallback) =>
  Number.isFinite(value) ? Math.max(minimum, Math.min(maximum, value)) : fallback;

function sanitizeAppearance(value) {
  const seen = new Set();
  const items = [];
  if (value && typeof value === 'object' && Array.isArray(value.items)) {
    for (const item of value.items.slice(0, 6)) {
      if (!item || typeof item !== 'object' || !ACCESSORY_IDS.includes(item.id) || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push({id:item.id, x:clamp(item.x,-1.2,1.2,0), y:clamp(item.y,-1.2,1.2,0),
        scale:clamp(item.scale,.55,1.7,1), rotation:clamp(item.rotation,-180,180,0)});
    }
  }
  return {version:1, items};
}

function publicUpdate(value, previous = {}) {
  const source = value && typeof value === 'object' ? value : {};
  return {
    mode:MODES.has(source.mode) ? source.mode : MODES.has(previous.mode) ? previous.mode : 'idle',
    appearance:sanitizeAppearance(Object.hasOwn(source,'appearance') ? source.appearance : previous.appearance)
  };
}

function clampBounds(value, displays) {
  const areas = displays.map(display => display.workArea).filter(area =>
    area && ['x','y','width','height'].every(key => Number.isFinite(area[key])) && area.width>0 && area.height>0);
  if (!areas.length) throw new Error('No display work area is available.');
  const candidate = value && Number.isFinite(value.x) && Number.isFinite(value.y) ? value : null;
  let area = areas[0];
  if (candidate) {
    const cx=candidate.x+SIZE.width/2, cy=candidate.y+SIZE.height/2;
    area=areas.reduce((nearest,current) => {
      const distance=a=>Math.max(a.x-cx,0,cx-a.x-a.width)**2+Math.max(a.y-cy,0,cy-a.y-a.height)**2;
      return distance(current)<distance(nearest) ? current : nearest;
    });
  }
  const width=Math.min(SIZE.width,area.width), height=Math.min(SIZE.height,area.height);
  const x=candidate ? candidate.x : area.x+area.width-width-24;
  const y=candidate ? candidate.y : area.y+area.height-height-32;
  return {x:Math.round(clamp(x,area.x,area.x+area.width-width,area.x)),
    y:Math.round(clamp(y,area.y,area.y+area.height-height,area.y)), width, height};
}

function staticRequestAllowed(rawUrl, origin) {
  try {
    const url=new URL(rawUrl);
    if (url.origin!==origin || url.username || url.password || url.search) return false;
    const pathname=decodeURIComponent(url.pathname);
    if (pathname.includes('..') || pathname.includes('%') || pathname.includes('\\') || pathname.includes('\0')) return false;
    return pathname==='/companion.html' || pathname==='/favicon.ico' ||
      ['/assets/','/fonts/','/orb-accessories/'].some(prefix=>pathname.startsWith(prefix));
  } catch { return false; }
}

function isCompanionSender(event, target, entryUrl) {
  return !!target && !target.isDestroyed() && event.sender===target.webContents &&
    event.senderFrame?.url===entryUrl && !event.senderFrame?.parent;
}

function readPreferences(value, displays) {
  const source=value && typeof value==='object' ? value : {};
  return {enabled:source.enabled===true, paused:source.paused===true,
    bounds:clampBounds(source.bounds,displays), appearance:sanitizeAppearance(source.appearance)};
}

module.exports={ACCESSORY_IDS,SIZE,sanitizeAppearance,publicUpdate,clampBounds,
  staticRequestAllowed,isCompanionSender,readPreferences};
