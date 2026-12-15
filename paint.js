/* Local-space brush stamps. The caller owns pointer capture, transforms and history. */
function point(value) {
  if (!value || !Number.isFinite(value.x) || !Number.isFinite(value.y)) throw new Error('Некорректные координаты кисти.');
  return {x:value.x,y:value.y};
}
function clamp(value, fallback) { return Math.max(0,Math.min(1,Number.isFinite(value)?value:fallback)); }

function clipSegment(from,to,left,top,right,bottom) {
  const dx=to.x-from.x,dy=to.y-from.y;
  let start=0,end=1;
  for(const [p,q] of [[-dx,from.x-left],[dx,right-from.x],[-dy,from.y-top],[dy,bottom-from.y]]) {
    if(p===0){if(q<0)return null;continue;}
    const ratio=q/p;
    if(p<0){if(ratio>end)return null;start=Math.max(start,ratio);}
    else{if(ratio<start)return null;end=Math.min(end,ratio);}
  }
  return {start,end};
}

/** One state per completed/cancelled pointer stroke; never share it with history. */
export function createBrushStroke() {
  return {last:null,pressure:1,phase:0,distance:0,lastStamp:null,ended:false};
}
// Older callers already chain the returned point as `from`. Preserve that small
// API while allowing explicit ownership by the editor/review pointer controller.
const pointStates=new WeakMap();

// Integrate distance / spacing exactly when pressure varies linearly along a
// segment. This avoids resetting the spacing or pressure interpolation at every
// pointer event. Minimum spacing is the existing 0.25 raster px; normal spacing
// is 13% of the pressure-scaled diameter, including light pen pressure.
function density(length,size,p0,p1) {
  const k=size*.13,min=.25,dp=p1-p0,threshold=min/k;
  if(Math.abs(dp)<1e-9||threshold>=1){
    const spacing=Math.max(min,k*(p0+p1)/2),total=length/spacing;
    return {at:t=>total*t,inverse:u=>total?u/total:0,total};
  }
  const primitive=p=>p<=threshold?p/min:threshold/min+Math.log(p/threshold)/k;
  const inverse=value=>value<=threshold/min?value*min:threshold*Math.exp(k*(value-threshold/min));
  const start=primitive(p0),factor=length/dp;
  const at=t=>factor*(primitive(p0+dp*t)-start);
  return {at,inverse:u=>(inverse(start+u/factor)-p0)/dp,total:at(1)};
}

/**
 * Draw the next pointer sample in raster coordinates. `stroke` carries fractional
 * distance to the next dab across ALL samples. `final:true` adds the release
 * endpoint once; pointercancel simply discards the caller's uncommitted canvas.
 * A stationary click makes one stamp, and repeated positions make none.
 */
export function drawBrushSegment(ctx,{from=null,to,size,pressure=1,hardness=1,opacity=1,color='#22252C',erase=false,stroke=null,final=false}={}) {
  const destination=point(to),providedOrigin=from==null?null:point(from);
  if(!Number.isFinite(size)||size<=0)throw new Error('Размер кисти должен быть положительным.');
  if(!/^#[0-9a-f]{6}$/iu.test(color))throw new Error('Цвет кисти должен быть записан как #RRGGBB.');
  const width=ctx?.canvas?.width,height=ctx?.canvas?.height;
  if(!Number.isFinite(width)||!Number.isFinite(height)||width<1||height<1)throw new Error('Растр кисти недоступен.');
  pressure=clamp(pressure,1);hardness=clamp(hardness,1);opacity=clamp(opacity,1);
  const state=stroke||(from&&pointStates.get(from))||createBrushStroke();
  if(state.ended)throw new Error('Штрих уже завершён. Начните новый штрих.');
  const origin=state.last||providedOrigin,p0=state.last?state.pressure:pressure;
  const previousFill=ctx.fillStyle;
  ctx.save();
  try{
    ctx.globalCompositeOperation=erase?'destination-out':'source-over';
    if(hardness===1)ctx.fillStyle=color;
    const stamp=(x,y,p)=>{
      const radius=Math.max(1e-6,size*p/2);
      state.lastStamp={x,y};
      if(!p||!opacity||x < -radius||x > width+radius||y < -radius||y > height+radius)return;
      ctx.globalAlpha=opacity*p;
      if(hardness<1){
        const gradient=ctx.createRadialGradient(x,y,radius*hardness,x,y,radius);
        gradient.addColorStop(0,color);gradient.addColorStop(1,`${color}00`);ctx.fillStyle=gradient;
      }
      ctx.beginPath();ctx.arc(x,y,radius,0,Math.PI*2);ctx.fill();
    };
    if(!origin){
      state.phase=0;state.distance=0;stamp(destination.x,destination.y,pressure);
    }else{
      const dx=destination.x-origin.x,dy=destination.y-origin.y,length=Math.hypot(dx,dy);
      if(!Number.isFinite(length))throw new Error('Сегмент кисти слишком длинный для допустимого растра.');
      if(length>1e-10){
        const rate=density(length,size,p0,pressure),phase=state.phase||0;
        if(!Number.isFinite(rate.total)||rate.total>Number.MAX_SAFE_INTEGER)throw new Error('Сегмент кисти слишком длинный для допустимого растра.');
        const radius=Math.max(1e-6,size*Math.max(p0,pressure)/2);
        const visible=clipSegment(origin,destination,-radius,-radius,width+radius,height+radius);
        if(visible&&opacity&&(p0||pressure)){
          // Jump over off-canvas dabs analytically; never loop over the invisible
          // billion-pixel part of a pointer segment. A 4096² raster needs <24k.
          const first=Math.max(1,Math.ceil(phase+rate.at(visible.start)-1e-9));
          const last=Math.floor(phase+rate.at(visible.end)+1e-9);
          if(last-first+1>65536)throw new Error('Сегмент кисти слишком длинный для допустимого растра.');
          for(let index=first;index<=last;index++){
            const t=Math.max(0,Math.min(1,rate.inverse(index-phase)));
            stamp(origin.x+dx*t,origin.y+dy*t,p0+(pressure-p0)*t);
          }
        }
        const total=phase+rate.total,nearest=Math.round(total);
        state.phase=Math.abs(total-nearest)<1e-9?0:total-Math.floor(total);
        state.distance=(state.distance||0)+length;
      }
    }
    if(final&&(!state.lastStamp||Math.hypot(destination.x-state.lastStamp.x,destination.y-state.lastStamp.y)>1e-8)){
      stamp(destination.x,destination.y,pressure);
    }
    state.last=destination;state.pressure=pressure;state.ended=Boolean(final);
  }finally{ctx.restore();ctx.fillStyle=previousFill;}
  pointStates.set(destination,state);
  return destination;
}
