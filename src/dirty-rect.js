// Changed-region detection on raw BGRA/RGBA bitmaps (Electron
// nativeImage.toBitmap()). Tile grid compare, merge dirty tiles into
// row rects + one bounding rect. Pure, no deps, cheap at feed size.
function dirtyRects(prev,cur,width,height,{tile=32,threshold=24}={}){
  if(!prev||!cur||prev.length!==cur.length||width<=0||height<=0)
    return {changed:true,full:true,rects:[{x:0,y:0,w:width,h:height}],
      bounds:{x:0,y:0,w:width,h:height},ratio:1};
  const cols=Math.ceil(width/tile),rows=Math.ceil(height/tile);
  const dirty=new Uint8Array(cols*rows); let dirtyTiles=0;
  for(let ty=0;ty<rows;ty++)for(let tx=0;tx<cols;tx++){
    let hit=false;
    const y1=Math.min(height,(ty+1)*tile),x1=Math.min(width,(tx+1)*tile);
    outer:for(let y=ty*tile;y<y1;y+=2)for(let x=tx*tile;x<x1;x+=2){
      const i=(y*width+x)*4;
      if(Math.abs(prev[i]-cur[i])+Math.abs(prev[i+1]-cur[i+1])+
         Math.abs(prev[i+2]-cur[i+2])>threshold){hit=true;break outer;} }
    if(hit){dirty[ty*cols+tx]=1;dirtyTiles++;} }
  if(!dirtyTiles)return {changed:false,full:false,rects:[],bounds:null,ratio:0};
  const rects=[]; let minX=width,minY=height,maxX=0,maxY=0;
  for(let ty=0;ty<rows;ty++){ let run=-1;
    for(let tx=0;tx<=cols;tx++){ const on=tx<cols&&dirty[ty*cols+tx];
      if(on&&run<0)run=tx;
      if(!on&&run>=0){ const r={x:run*tile,y:ty*tile,
          w:Math.min(width,tx*tile)-run*tile,h:Math.min(height,(ty+1)*tile)-ty*tile};
        rects.push(r); run=-1;
        minX=Math.min(minX,r.x);minY=Math.min(minY,r.y);
        maxX=Math.max(maxX,r.x+r.w);maxY=Math.max(maxY,r.y+r.h); } } }
  const ratio=dirtyTiles/(cols*rows);
  return {changed:true,full:ratio>0.6,rects:rects.slice(0,64),
    bounds:{x:minX,y:minY,w:maxX-minX,h:maxY-minY},ratio:Math.round(ratio*1000)/1000};
}
module.exports={dirtyRects};
