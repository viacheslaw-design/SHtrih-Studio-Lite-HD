/* Bounded, cooperative lexical preflight before constructing a legacy object
 * graph. Not a general JSON parser: JSON.parse still checks exact syntax. */
const preflightError=message=>Object.assign(new Error(message),{code:'LEGACY_PREFLIGHT'});
export async function readLegacyJSON(blob,{maxBytes=96*1048576,signal}={}) {
  if(!(blob instanceof Blob)||!blob.size||blob.size>maxBytes)throw preflightError('Старый проект пуст или больше 96 МиБ.');
  const decoder=new TextDecoder('utf-8',{fatal:true}),pieces=[];
  let quoted=false,escaped=false,depth=0,tokens=0,stringLength=0;
  const scan=text=>{
    for(let i=0;i<text.length;i++){
      const c=text[i];
      if(quoted){
        if(++stringLength>Math.ceil(32*1048576/3)*4+128)throw preflightError('Слишком длинная строка в старом проекте.');
        if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')quoted=false;
      }else if(c==='"'){quoted=true;stringLength=0;tokens++;}
      else if(c==='{'||c==='['){if(++depth>32)throw preflightError('Слишком большая вложенность старого проекта.');tokens++;}
      else if(c==='}'||c===']'){if(--depth<0)throw preflightError('Неверная структура старого проекта.');}
      else if(c===','||c===':')tokens++;
      if(tokens>1500000)throw preflightError('Старый проект слишком сложен для безопасного разбора.');
    }
  };
  for(let at=0;at<blob.size;at+=262144){
    signal?.throwIfAborted();const text=decoder.decode(await blob.slice(at,at+262144).arrayBuffer(),{stream:true});scan(text);pieces.push(text);
    await new Promise(resolve=>setTimeout(resolve,0));
  }
  const tail=decoder.decode();scan(tail);pieces.push(tail);signal?.throwIfAborted();
  if(quoted||depth)throw preflightError('Старый JSON усечён.');
  return JSON.parse(pieces.join(''));
}
