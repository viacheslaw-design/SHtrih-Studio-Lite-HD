/* Retouch geometry is expressed only in frozen document coordinates. */
import {makeCanvas,maskBounds,featherMask,blendMasked} from './core.js';
const ratios=['1:1','3:2','2:3','4:3','3:4','16:9','9:16'];
export function closestAspect(w,h){return ratios.reduce((best,r)=>{const err=s=>{const [a,b]=s.split(':').map(Number);return Math.abs(Math.log(w/h/(a/b)));};return err(r)<err(best)?r:best;},ratios[0]);}
export function exactAspect(w,h,aspect){const [a,b]=aspect.split(':').map(Number);return Math.abs(w/h/(a/b)-1)<.005;}
export async function alphaBounds(canvas,{signal}={}){
  const {width:w,height:h}=canvas,ctx=canvas.getContext('2d',{willReadFrequently:true});let x0=w,y0=h,x1=-1,y1=-1;
  for(let y=0;y<h;y+=128){signal?.throwIfAborted();const n=Math.min(128,h-y),d=ctx.getImageData(0,y,w,n).data;
    for(let j=0;j<n;j++)for(let x=0;x<w;x++)if(d[(j*w+x)*4+3]){x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y+j);y1=Math.max(y1,y+j);}
    await new Promise(r=>setTimeout(r,0));}
  return x1<0?null:{x:x0,y:y0,width:x1-x0+1,height:y1-y0+1};
}
export function retouchRegion(w,h,bounds,content,local=true){
  if(!bounds)throw new Error('Пустая маска.');
  if(!local)return {x:0,y:0,width:w,height:h};
  // Include every selected pixel and nearby context. Do not add transparent margins
  // when a mask is entirely inside the actual image. Outpainting remains possible.
  const inside=content&&bounds.x>=content.x&&bounds.y>=content.y&&bounds.x+bounds.width<=content.x+content.width&&bounds.y+bounds.height<=content.y+content.height;
  const limit=inside?content:{x:0,y:0,width:w,height:h};
  const pad=Math.max(64,Math.ceil(Math.max(bounds.width,bounds.height)*.30));
  const x=Math.max(limit.x,bounds.x-pad),y=Math.max(limit.y,bounds.y-pad);
  const right=Math.min(limit.x+limit.width,bounds.x+bounds.width+pad),bottom=Math.min(limit.y+limit.height,bounds.y+bounds.height+pad);
  return {x,y,width:right-x,height:bottom-y};
}
export function cropFrame(source,r){const c=makeCanvas(r.width,r.height),ctx=c.getContext('2d');ctx.imageSmoothingEnabled=false;ctx.drawImage(source,r.x,r.y,r.width,r.height,0,0,r.width,r.height);return c;}
// Coarse shape guidance, not a raster mask and not an undocumented API parameter.
export function maskGrid(mask,w,h,r,n=12){
  const counts=new Uint32Array(n*n),sums=new Uint32Array(n*n);
  for(let y=r.y;y<r.y+r.height;y++)for(let x=r.x;x<r.x+r.width;x++){
    const i=Math.min(n-1,Math.floor((y-r.y)*n/r.height))*n+Math.min(n-1,Math.floor((x-r.x)*n/r.width));counts[i]++;sums[i]+=mask[y*w+x];
  }
  return Array.from({length:n},(_,y)=>Array.from({length:n},(_,x)=>{const i=y*n+x;return !sums[i]?'.':sums[i]>=counts[i]*255*.5?'#':'+';}).join('')).join('\n');
}
export function fitRect(source,r,mode){
  if(!['contain','cover','stretch'].includes(mode))throw new Error('Неизвестное совмещение.');
  if(mode==='stretch')return {...r};
  const s=(mode==='contain'?Math.min:Math.max)(r.width/source.width,r.height/source.height),width=source.width*s,height=source.height*s;
  return {x:r.x+(r.width-width)/2,y:r.y+(r.height-height)/2,width,height};
}
export function alignmentRegion(context,mode){return mode==='content'&&context.contentBounds&&!context.localRegion?context.contentBounds:context.region||{x:0,y:0,width:context.w,height:context.h};}
export function alignRetouch(source,context,mode='contain'){
  const region=alignmentRegion(context,mode),r=fitRect(source,region,mode==='content'?'contain':mode);
  const canvas=makeCanvas(context.w,context.h),ctx=canvas.getContext('2d');
  // Preserve the original in every portion not covered by the returned frame.
  ctx.imageSmoothingEnabled=false;ctx.drawImage(context.source,0,0);
  ctx.save();ctx.beginPath();ctx.rect(region.x,region.y,region.width,region.height);ctx.clip();
  ctx.clearRect(r.x,r.y,r.width,r.height);ctx.imageSmoothingEnabled=!(source.width===r.width&&source.height===r.height&&Number.isInteger(r.x)&&Number.isInteger(r.y));ctx.imageSmoothingQuality='high';
  ctx.drawImage(source,r.x,r.y,r.width,r.height);ctx.restore();return canvas;
}
export function maskDiff(before,after,mask){
  let inside=0,outside=0,selected=0;
  for(let p=0;p<mask.length;p++){
    const i=p*4,a=before[i+3],b=after[i+3];if(mask[p])selected++;
    const changed=Math.abs(a-b)>16||Math.max(Math.abs(before[i]*a-after[i]*b),Math.abs(before[i+1]*a-after[i+1]*b),Math.abs(before[i+2]*a-after[i+2]*b))>16*255;
    if(changed){if(mask[p])inside++;else outside++;}
  }
  return {inside,outside,selected};
}
export async function strictFrame(source,context,mode,mask=context.mask,{signal}={}){
  const canvas=alignRetouch(source,context,mode);
  try{
    const before=context.source.getContext('2d',{willReadFrequently:true}).getImageData(0,0,context.w,context.h).data;
    const after=canvas.getContext('2d',{willReadFrequently:true}).getImageData(0,0,context.w,context.h).data;
    const coverage=await featherMask(mask,context.w,context.h,context.feather,{signal});
    const pixels=await blendMasked(before,after,coverage,context.w,context.h,{signal});
    const stats=maskDiff(before,pixels,coverage);canvas.getContext('2d').putImageData(new ImageData(pixels,context.w,context.h),0,0);return {canvas,stats};
  }catch(error){canvas.width=canvas.height=1;throw error;}
}
export function expandedMask(old,next){return next.some((v,i)=>v>old[i]);}
