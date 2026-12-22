"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { geoArea, geoCentroid, geoContains, geoDistance, geoGraticule10, geoInterpolate, geoOrthographic, geoPath } from "d3-geo";
import type { GeoProjection } from "d3-geo";
import type { Feature, FeatureCollection, MultiPolygon, Polygon } from "geojson";
import { getFeatureIso2, getHuntLabels, getHuntMapPosition } from "@/lib/globeGeo";
import { HUNT_COUNTRIES_BY_CODE } from "@/lib/huntingCountries";
import type { Country } from "@/lib/countries";
import type { HeidiGuess } from "@/stores/huntingHeidiStore";
import type { LabelMode } from "./HeidiWorldView";

type MapFeature = Feature<Polygon | MultiPolygon>;
type Position = [number, number];
type Meta = { feature: MapFeature; code: string; area: number; centroid: Position; detail?: MapFeature; country?: Country };
type Pin = { country: Country; x: number; y: number };
type CityPoint = { code: string; name: string; lat: number; lng: number };
type Props = {
  guesses: HeidiGuess[];
  labelMode: LabelMode;
  foundCountry?: Country | null;
  roundLocked?: boolean;
  onPick?: (country: Country) => void;
  cityPoints?: CityPoint[];
  foundCity?: CityPoint | null;
};

const MAX_ZOOM = 64;
const MIN_ZOOM = .65;
const HOME: Position = [12, 20];
// Verified GeoNames country reference points; generalized maps distort these microstates.
const PRECISE_PINS: Record<string, Position> = { va: [12.45330, 41.90225], mc: [7.41903, 43.73141] };
const GRATICULE = geoGraticule10();
const heat = (d: number) => d > 12500 ? "#8dc5e5" : d > 8500 ? "#aacfe6" : d > 5200 ? "#ecd45d" : d > 2500 ? "#f5a347" : d > 800 ? "#ef7441" : "#ce354b";
const featureKey = (f: MapFeature) => `${getFeatureIso2(f)}|${f.properties?.NAME}`;
const isTiny = (m: Meta) => !!m.country && m.area * 6371 ** 2 < 600 && !!getHuntLabels(m.feature).length;
const clamp = (z: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
const priority = (m: Meta) => m.code.startsWith("gb-") ? 3 : m.code === "my" ? 2.9 : m.code === "fr" ? 2.8 : 0;
function anchor(m: Meta): Position {
  if (PRECISE_PINS[m.code]) return PRECISE_PINS[m.code];
  const l = getHuntLabels(m.feature)[0];
  return l ? [l.lng, l.lat] : m.centroid;
}
function focusFor(c: Country, meta: Meta[]): {center: Position; zoom: number} {
  const m = meta.find(x => x.code === c.code);
  const pos = m ? getHuntMapPosition(c, [m.feature]) : c;
  return {center: m && PRECISE_PINS[m.code] ? anchor(m) : [pos.lng,pos.lat], zoom: m && isTiny(m) ? 24 : c.code === "my" ? 3.7 : c.code.startsWith("gb-") ? 5.5 : 1.35};
}

export default function ExplorerGlobe(props: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [low, setLow] = useState<FeatureCollection<Polygon|MultiPolygon> | null>(null);
  const [detail, setDetail] = useState<FeatureCollection<Polygon|MultiPolygon> | null>(null);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState<Country|null>(null);
  const [zoomLevel, setZoomLevel] = useState(1);
  const [mapStatus, setMapStatus] = useState("Spin, zoom and explore.");
  const propsRef = useRef(props);
  const selectedRef = useRef<Country|null>(null);
  const engine = useRef<{redraw:()=>void; zoomBy:(factor:number)=>void; turn:(dx:number,dy?:number)=>void; reset:()=>void; focus:(c:Country,city?:CityPoint)=>void} | null>(null);
  const lastFocus = useRef("");
  const prevCount = useRef(0);
  const viewRef = useRef<{center:Position;zoom:number}>({center:[...HOME],zoom:1});

  useEffect(() => {
    const controller = new AbortController();
    const load = async (url: string) => {
      const r = await fetch(url, {signal:controller.signal}); if(!r.ok) throw new Error("Map data unavailable");
      return r.json() as Promise<FeatureCollection<Polygon|MultiPolygon>>;
    };
    load("/geo/explorer-countries.geojson").then(setLow).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    load("/geo/explorer-countries-detail.geojson").then(setDetail).catch(() => {});
    return () => controller.abort();
  }, []);

  const meta = useMemo<Meta[]>(() => {
    const highs = new Map(detail?.features.map(f=>[featureKey(f),f]));
    return (low?.features ?? []).flatMap(feature => {
      const code = getFeatureIso2(feature);
      // Draw Antarctica and disputed area outlines as neutral land, without inventing guesses.
      return [{feature,code:code??"",area:geoArea(feature),centroid:geoCentroid(feature),detail:highs.get(featureKey(feature)),country:code?HUNT_COUNTRIES_BY_CODE[code]:undefined}];
    });
  }, [low,detail]);

  useEffect(() => {
    propsRef.current = props;
    const last = props.guesses.at(-1)?.country;
    const focus = props.foundCountry ?? last;
    const city = props.foundCity ?? props.cityPoints?.at(-1);
    const key = focus ? `${props.guesses.length}-${focus.code}-${!!props.foundCountry}-${city?.name??""}` : "";
    if (props.guesses.length !== prevCount.current || props.roundLocked) {
      selectedRef.current = null; setSelected(null);
    }
    if (!focus && lastFocus.current) engine.current?.reset();
    else if (focus && key !== lastFocus.current && engine.current) engine.current.focus(focus,city);
    prevCount.current = props.guesses.length;
    lastFocus.current = key;
    engine.current?.redraw();
  }, [props.guesses,props.foundCountry,props.foundCity,props.cityPoints,props.labelMode,props.roundLocked,props.onPick]);

  useEffect(() => {
    const element=canvasRef.current;
    if(!element||!meta.length) return;
    const canvas:HTMLCanvasElement=element;
    const ctx=canvas.getContext("2d"); if(!ctx)return;
    let W=0,H=0,zoom=viewRef.current.zoom,center:Position=[...viewRef.current.center],projection:GeoProjection|null=null,radius=0,hover:string|null=null,pins:Pin[]=[];
    let frame=0,disposed=false;
    const sortedByArea=[...meta].sort((a,b)=>b.area-a.area);
    const sorted=[...meta].sort((a,b)=>priority(b)-priority(a)||b.area-a.area);
    const tiny=meta.filter(isTiny);
    const shape=(m:Meta)=>zoom>=2.4&&m.detail&&geoDistance(m.centroid,center)<Math.max(.6,2/zoom)?m.detail:m.feature;
    function draw() {
      frame=0;if(disposed||!W||!H||!ctx)return;
      const {guesses,foundCountry,foundCity,cityPoints,labelMode}=propsRef.current;
      const selectedCode=selectedRef.current?.code;
      const guessed=new Map(guesses.map(g=>[g.country.code,g.distanceKm]));
      radius=Math.min(W*.43,H*.40)*zoom;
      const x=W/2,y=H*.46;
      projection=geoOrthographic().translate([x,y]).scale(radius).rotate([-center[0],-center[1]]).clipAngle(90).precision(.5);
      const path=geoPath(projection,ctx);
      canvas.dataset.longitude=String(center[0]);canvas.dataset.latitude=String(center[1]);canvas.dataset.zoom=String(zoom);
      ctx.clearRect(0,0,W,H);
      const ocean=ctx.createRadialGradient(x-radius*.38,y-radius*.44,0,x,y,radius*1.1);
      ocean.addColorStop(0,"#69d1f5");ocean.addColorStop(.56,"#158bc8");ocean.addColorStop(1,"#10609c");
      ctx.save();ctx.beginPath();ctx.arc(x,y,radius,0,Math.PI*2);ctx.shadowColor="#78e4ff";ctx.shadowBlur=18;ctx.fillStyle=ocean;ctx.fill();ctx.restore();
      ctx.save();ctx.beginPath();ctx.arc(x,y,radius,0,Math.PI*2);ctx.clip();
      ctx.beginPath();path(GRATICULE);ctx.strokeStyle="#b1dcf24b";ctx.lineWidth=.5;ctx.stroke();
      const color=(code:string)=>foundCountry?.code===code?"#44b970":selectedCode===code?"#f2c34b":guessed.has(code)?heat(guessed.get(code)!):hover===code?"#fff4b7":"#e8e5ca";
      for(const m of sortedByArea){
        if(zoom>=4&&PRECISE_PINS[m.code])continue;
        ctx.beginPath();path(shape(m));ctx.fillStyle=color(m.code);ctx.fill();ctx.strokeStyle=selectedCode===m.code?"#bd711d":"#698994";ctx.lineWidth=selectedCode===m.code?2:zoom>2?.85:.6;ctx.stroke();
      }
      const projected=(loc:Position)=>{
        if(!projection||geoDistance(loc,center)>Math.PI/2)return null;
        const p=projection(loc);return p&&p[0]>=10&&p[0]<=W-10&&p[1]>=55&&p[1]<=H-56?p:null;
      };
      pins=[];
      if(zoom>=4)for(const m of tiny){const p=projected(anchor(m));if(p&&m.country)pins.push({country:m.country,x:p[0],y:p[1]});}
      canvas.dataset.visiblePins=String(pins.length);
      if(labelMode!=="hard"&&(labelMode==="easy"||zoom>1.6)){
        ctx.font=(zoom>2?"bold 12":"11")+"px Arial";ctx.textAlign="center";
        const positions:{x:number;y:number;w:number}[]=[];
        const order=[...sorted].sort((a,b)=>zoom>=4?Number(isTiny(b))-Number(isTiny(a)):0);
        for(const m of order){
          if(!m.country)continue;
          const small=zoom>=4&&isTiny(m),important=priority(m)>0||small;
          const minArea=zoom<1.6?.008:zoom<3?.001:zoom<6?.00012:.000001;
          if(!important&&m.area<minArea)continue;
          if(m.code.startsWith("gb-")&&zoom<2.5)continue;
          const labels=small&&PRECISE_PINS[m.code]?[{name:m.country.name,lng:anchor(m)[0],lat:anchor(m)[1]}]:getHuntLabels(m.feature);
          for(const label of labels){
            const pt=projected([label.lng,label.lat]);if(!pt)continue;
            const name=small?m.country.name:label.name,width=ctx.measureText(name).width+6;
            const offsets=small?[[0,-15],[0,18],[32,-15],[-32,18],[48,0],[-48,0]]:important?[[0,0],[0,-15],[0,15],[-25,0],[25,0],[-32,-14],[32,14],[-40,18],[40,-18]]:[[0,0],[0,-12],[0,12]];
            let placed:{x:number;y:number;w:number}|null=null;
            for(const [ox,oy] of offsets){
              const px=pt[0]+ox,py=pt[1]+oy;
              if(px-width/2<6||px+width/2>W-6||py<55||py>H-52||positions.some(p=>Math.abs(px-p.x)<(width+p.w)/2&&Math.abs(py-p.y)<15))continue;
              placed={x:px,y:py,w:width};break;
            }
            if(!placed)continue;positions.push(placed);
            if(Math.hypot(placed.x-pt[0],placed.y-pt[1])>5){ctx.beginPath();ctx.moveTo(pt[0],pt[1]);ctx.lineTo(placed.x,placed.y-4);ctx.lineWidth=.8;ctx.strokeStyle="#28475fbb";ctx.stroke();}
            ctx.lineWidth=2.3;ctx.lineJoin="round";ctx.strokeStyle="#f9f6e2d9";ctx.fillStyle="#153f55";ctx.strokeText(name,placed.x,placed.y);ctx.fillText(name,placed.x,placed.y);
          }
        }
      }
      for(const p of pins){
        ctx.beginPath();ctx.arc(p.x,p.y,7,0,Math.PI*2);ctx.fillStyle=foundCountry?.code===p.country.code||guessed.has(p.country.code)||selectedCode===p.country.code?color(p.country.code):"#fff";ctx.fill();ctx.lineWidth=2;ctx.strokeStyle="#123d64";ctx.stroke();ctx.beginPath();ctx.arc(p.x,p.y,2,0,Math.PI*2);ctx.fillStyle="#123d64";ctx.fill();
      }
      // Only guessed/revealed cities, never the hidden target, are marked in the capitals game.
      const visibleCities = [...(cityPoints??[]),...(foundCity?[foundCity]:[])];
      for(const c of visibleCities){
        const p=projected([c.lng,c.lat]);if(!p)continue;
        ctx.beginPath();ctx.arc(p[0],p[1],5,0,Math.PI*2);ctx.fillStyle=foundCity?.code===c.code?"#44b970":"#fff";ctx.fill();ctx.strokeStyle="#123d64";ctx.lineWidth=2;ctx.stroke();
        ctx.font="bold 12px Arial";ctx.textAlign="center";ctx.strokeStyle="#fff";ctx.lineWidth=3;ctx.strokeText(c.name,p[0],p[1]-9);ctx.fillStyle="#173b56";ctx.fillText(c.name,p[0],p[1]-9);
      }
      const shade=ctx.createRadialGradient(x-radius*.24,y-radius*.28,radius*.35,x,y,radius);shade.addColorStop(0,"#ffffff00");shade.addColorStop(.82,"#ffffff00");shade.addColorStop(1,"#09294866");ctx.fillStyle=shade;ctx.fillRect(x-radius,y-radius,radius*2,radius*2);ctx.restore();
    }
    const redraw=()=>{viewRef.current={center:[...center],zoom};if(!frame)frame=requestAnimationFrame(draw);};
    const resize=()=>{const rect=canvas.getBoundingClientRect();W=rect.width;H=rect.height;const dpr=Math.min(2,window.devicePixelRatio||1);canvas.width=Math.round(W*dpr);canvas.height=Math.round(H*dpr);ctx.setTransform(dpr,0,0,dpr,0,0);redraw();};
    const setZoom=(z:number)=>{zoom=clamp(z);setZoomLevel(Math.round(zoom*10)/10);redraw();};
    const turn=(dx:number,dy=0)=>{center=[((center[0]+dx+540)%360)-180,Math.max(-89,Math.min(89,center[1]+dy))];redraw();};
    const reset=()=>{center=[...HOME];setZoom(1);};
    const focus=(c:Country,city?:CityPoint)=>{const view=focusFor(c,meta);center=city?[city.lng,city.lat]:view.center;setZoom(city?Math.max(3,view.zoom):view.zoom);setMapStatus(`Centred on ${city?.name??c.name}.`);};
    engine.current={redraw,zoomBy:f=>setZoom(zoom*f),turn,reset,focus};
    // Preserve the current user's view across detail-loading / resize where possible.
    if(zoom===1&&center[0]===HOME[0]&&center[1]===HOME[1]&&(propsRef.current.foundCountry||propsRef.current.guesses.length)) {
      const c=propsRef.current.foundCountry??propsRef.current.guesses.at(-1)!.country;
      focus(c,propsRef.current.foundCity??propsRef.current.cityPoints?.at(-1));
    }
    const coord=(e:MouseEvent):Position=>{const b=canvas.getBoundingClientRect();return[e.clientX-b.left,e.clientY-b.top];};
    const countryAt=(pt:Position)=>{
      if(!projection?.invert||Math.hypot(pt[0]-W/2,pt[1]-H*.46)>radius)return null;
      const pin=[...pins].map(p=>({p,d:Math.hypot(p.x-pt[0],p.y-pt[1])})).sort((a,b)=>a.d-b.d)[0];
      if(pin&&pin.d<13)return pin.p.country;
      const ll=projection.invert(pt);if(!ll)return null;
      // The smallest containing country takes precedence at shared boundaries.
      return meta.filter(m=>m.country&&!(zoom>=4&&PRECISE_PINS[m.code])&&geoContains(shape(m),ll)).sort((a,b)=>a.area-b.area)[0]?.country??null;
    };
    const pointers=new Map<number,Position>();let moved=false,startGap=0,startZoom=1,down:Position|null=null,last:Position|null=null;
    const pointerDown=(e:PointerEvent)=>{canvas.setPointerCapture(e.pointerId);const p=coord(e);pointers.set(e.pointerId,p);if(pointers.size===1){down=p;last=p;moved=false;}else if(pointers.size===2){const [a,b]=[...pointers.values()];startGap=Math.hypot(a[0]-b[0],a[1]-b[1]);startZoom=zoom;moved=true;}};
    const pointerMove=(e:PointerEvent)=>{const p=coord(e);if(pointers.has(e.pointerId)){pointers.set(e.pointerId,p);if(pointers.size===2){const [a,b]=[...pointers.values()];setZoom(startZoom*Math.hypot(a[0]-b[0],a[1]-b[1])/Math.max(1,startGap));}else{if(last&&down){if(Math.hypot(p[0]-down[0],p[1]-down[1])>4)moved=true;if(moved)turn(-(p[0]-last[0])*.4/zoom,(p[1]-last[1])*.4/zoom);}last=p;}}else if(propsRef.current.onPick&&!propsRef.current.roundLocked){const c=countryAt(p),code=c?.code??null;if(code!==hover){hover=code;redraw();}}};
    const pointerUp=(e:PointerEvent)=>{const p=coord(e);pointers.delete(e.pointerId);if(!moved&&!pointers.size&&propsRef.current.onPick&&!propsRef.current.roundLocked){const c=countryAt(p);if(c&&!propsRef.current.guesses.some(g=>g.country.code===c.code)){selectedRef.current=c;setSelected(c);setMapStatus(`Selected ${c.name}.`);redraw();}}if(!pointers.size)last=null;else last=[...pointers.values()][0];};
    const cancel=(e:PointerEvent)=>{pointers.delete(e.pointerId);moved=true;last=null;};
    const leave=()=>{hover=null;redraw();};
    const wheel=(e:WheelEvent)=>{e.preventDefault();const pt=coord(e),old=zoom,next=clamp(zoom*Math.exp(-e.deltaY*.001));if(next>old&&projection?.invert&&Math.hypot(pt[0]-W/2,pt[1]-H*.46)<radius){const ll=projection.invert(pt);if(ll)center=geoInterpolate(center,ll)(1-old/next);}setZoom(next);};
    const keyboard=(e:KeyboardEvent)=>{if(["ArrowLeft","ArrowRight","ArrowUp","ArrowDown","+","-","="].includes(e.key))e.preventDefault();if(e.key==="ArrowLeft")turn(-30/Math.sqrt(zoom));if(e.key==="ArrowRight")turn(30/Math.sqrt(zoom));if(e.key==="ArrowUp")turn(0,20/Math.sqrt(zoom));if(e.key==="ArrowDown")turn(0,-20/Math.sqrt(zoom));if(e.key==="+"||e.key==="=")setZoom(zoom*1.25);if(e.key==="-")setZoom(zoom/1.25);};
    canvas.addEventListener("pointerdown",pointerDown);canvas.addEventListener("pointermove",pointerMove);canvas.addEventListener("pointerup",pointerUp);canvas.addEventListener("pointercancel",cancel);canvas.addEventListener("pointerleave",leave);canvas.addEventListener("wheel",wheel,{passive:false});canvas.addEventListener("keydown",keyboard);
    const ro=new ResizeObserver(resize);ro.observe(canvas);resize();
    return()=>{disposed=true;cancelAnimationFrame(frame);ro.disconnect();canvas.removeEventListener("pointerdown",pointerDown);canvas.removeEventListener("pointermove",pointerMove);canvas.removeEventListener("pointerup",pointerUp);canvas.removeEventListener("pointercancel",cancel);canvas.removeEventListener("pointerleave",leave);canvas.removeEventListener("wheel",wheel);canvas.removeEventListener("keydown",keyboard);engine.current=null;};
  },[meta]);

  const select = selected && props.onPick && !props.roundLocked;
  const control = "flex h-11 w-11 items-center justify-center rounded-full bg-white text-xl font-bold text-slate-800 shadow-md hover:bg-sky-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white";
  return <div>
    <div className="relative overflow-hidden" style={{background:"radial-gradient(ellipse at 50% 48%,#255e8c,#0e284d 61%,#081b36)"}}>
      <div className="absolute left-3 top-3 z-10 flex gap-2">
        <button className={control} type="button" aria-label="Zoom in" onClick={()=>engine.current?.zoomBy(1.25)}>+</button>
        <button className={control} type="button" aria-label="Zoom out" onClick={()=>engine.current?.zoomBy(.8)}>−</button>
        <button className={control} type="button" aria-label="Reset globe" onClick={()=>engine.current?.reset()}>↻</button>
      </div>
      <div className="absolute right-3 top-3 z-10 flex gap-2">
        <button className={control} type="button" aria-label="Rotate west" onClick={()=>engine.current?.turn(-45/Math.sqrt(zoomLevel))}>←</button>
        <button className={control} type="button" aria-label="Rotate east" onClick={()=>engine.current?.turn(45/Math.sqrt(zoomLevel))}>→</button>
      </div>
      <canvas ref={canvasRef} tabIndex={0} aria-label="Interactive world globe. Drag to rotate, scroll or pinch to zoom, use arrow keys to rotate." className="block w-full touch-none cursor-grab active:cursor-grabbing focus-visible:outline focus-visible:outline-2 focus-visible:outline-white" style={{height:"clamp(390px, 62vw, 610px)"}} />
      {!low&&<div className="pointer-events-none absolute inset-0 flex items-center justify-center text-white">{failed?"Globe unavailable. Try the world map or search.":"Loading globe…"}</div>}
      <div aria-label="Globe zoom" className="absolute bottom-3 left-3 rounded-full bg-slate-950/70 px-3 py-1 text-sm font-bold text-white">{zoomLevel}×</div>
      {zoomLevel>=4&&<div className="absolute bottom-3 right-3 rounded-full bg-slate-950/70 px-3 py-1 text-xs text-white">Small-country dots</div>}
    </div>
    {props.onPick&&<div className="flex min-h-16 flex-wrap items-center justify-between gap-2 bg-white p-3">
      <span aria-live="polite" className="font-display text-base text-explorer-deep">{props.roundLocked?"Round complete!":select?`📍 ${selected.name}`:"👆 Tap a country to choose it"}</span>
      {select&&<button type="button" onClick={()=>{props.onPick?.(selected);selectedRef.current=null;setSelected(null);engine.current?.redraw();}} className="rounded-xl bg-discovery-green px-4 py-3 font-bold text-white hover:brightness-95">Guess here!</button>}
    </div>}
    <p role="status" className="sr-only">{mapStatus}</p>
  </div>;
}
